import { useCallback, useEffect, useRef, useState } from 'react'

import { listBilibiliDownloads } from '@/lib/api'
import { useApp } from '@/lib/app-context'
import { showToast } from '@/lib/platforms'
import type {
  BilibiliDownloadSummary,
  BilibiliDownloadTask,
  BiliSubView,
} from '@/lib/types'

import { BiliActiveQueueView } from './BiliActiveQueueView'
import { BiliCompletedArchiveView } from './BiliCompletedArchiveView'
import { BiliDefaultsPanel } from './BiliDefaultsPanel'
import {
  computeActiveTaskCount,
  isActiveDownloadStatus,
  isSameDownloadSummary,
} from './bili-helpers'
import { BiliParseStage } from './BiliParseStage'

const ACTIVE_QUEUE_POLL_MS = 1500
const BACKGROUND_QUEUE_POLL_MS = 4500

const EMPTY_SUMMARY: BilibiliDownloadSummary = {
  total: 0,
  queued: 0,
  active: 0,
  paused: 0,
  completed: 0,
  failed: 0,
}

export function BilibiliWorkspace() {
  const {
    route,
    biliDownloadEnabled,
    biliConfigLoaded,
    biliConfigError,
    activeDownloadsCount: contextActiveCount,
    setBiliDownloadSummary,
    refreshBilibiliDownloadConfig,
  } = useApp()

  const activeSubView: BiliSubView =
    route.view === 'bili' ? route.sub : 'parser'
  const isBiliActiveQueueVisible =
    route.view === 'bili' && route.sub === 'active'
  const isBiliCompletedVisible =
    route.view === 'bili' && route.sub === 'completed'

  const [tasks, setTasks] = useState<BilibiliDownloadTask[]>([])
  const [summary, setSummary] =
    useState<BilibiliDownloadSummary>(EMPTY_SUMMARY)
  const [manualRefreshing, setManualRefreshing] = useState(false)
  const [isDocumentHidden, setIsDocumentHidden] = useState<boolean>(() =>
    typeof document !== 'undefined' ? document.hidden : false,
  )

  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const inFlightRefreshRef = useRef<Promise<void> | null>(null)
  const queuedRefreshRef = useRef(false)
  const queuedNonSilentRef = useRef(false)
  const mountedRef = useRef(true)

  const latestSummaryRef = useRef<BilibiliDownloadSummary>(summary)
  const latestTasksRef = useRef<BilibiliDownloadTask[]>(tasks)
  const latestStateRef = useRef({
    isBiliActiveQueueVisible,
    biliDownloadEnabled,
    biliConfigLoaded,
    biliConfigError,
    isDocumentHidden,
  })
  const refreshTasksRef = useRef<
    ((options?: { silent?: boolean }) => Promise<void>) | null
  >(null)

  useEffect(() => {
    latestSummaryRef.current = summary
    latestTasksRef.current = tasks
    latestStateRef.current = {
      isBiliActiveQueueVisible,
      biliDownloadEnabled,
      biliConfigLoaded,
      biliConfigError,
      isDocumentHidden,
    }
  }, [
    biliConfigError,
    biliConfigLoaded,
    biliDownloadEnabled,
    isBiliActiveQueueVisible,
    isDocumentHidden,
    summary,
    tasks,
  ])

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current) {
      clearTimeout(pollTimerRef.current)
      pollTimerRef.current = null
    }
  }, [])

  const applySummaryUpdate = useCallback(
    (next: BilibiliDownloadSummary) => {
      setSummary((prev) => (isSameDownloadSummary(prev, next) ? prev : next))
      if (!isSameDownloadSummary(latestSummaryRef.current, next)) {
        latestSummaryRef.current = next
        setBiliDownloadSummary(next)
      }
    },
    [setBiliDownloadSummary],
  )

  const scheduleNextPoll = useCallback(() => {
    stopPolling()
    const st = latestStateRef.current
    if (
      !mountedRef.current ||
      !st.biliDownloadEnabled ||
      Boolean(st.biliConfigError) ||
      st.isDocumentHidden
    ) {
      return
    }
    const activeCount = computeActiveTaskCount(
      latestSummaryRef.current,
      latestTasksRef.current,
    )
    if (activeCount <= 0) {
      return
    }
    const delay = st.isBiliActiveQueueVisible
      ? ACTIVE_QUEUE_POLL_MS
      : BACKGROUND_QUEUE_POLL_MS
    pollTimerRef.current = setTimeout(() => {
      void refreshTasksRef.current?.({ silent: true })
    }, delay)
  }, [stopPolling])

  const performSingleRefresh = useCallback(
    async ({ silent = false }: { silent?: boolean } = {}) => {
      let enabledNow = latestStateRef.current.biliDownloadEnabled
      if (!latestStateRef.current.biliConfigLoaded) {
        const cfg = await refreshBilibiliDownloadConfig()
        enabledNow = Boolean(cfg.enabled)
      }

      if (!mountedRef.current) return

      if (!enabledNow || Boolean(latestStateRef.current.biliConfigError)) {
        stopPolling()
        setTasks([])
        latestTasksRef.current = []
        applySummaryUpdate(EMPTY_SUMMARY)
        return
      }

      if (!silent) {
        setManualRefreshing(true)
      }

      try {
        const res = await listBilibiliDownloads()
        if (!mountedRef.current) return

        if (!res.ok) {
          if (!silent) {
            showToast(res.msg || '获取下载队列列表失败', 'error')
          }
          return
        }

        const nextTasks = Array.isArray(res.data?.tasks) ? res.data.tasks : []
        const nextSummary: BilibiliDownloadSummary =
          res.data?.summary && typeof res.data.summary === 'object'
            ? res.data.summary
            : {
                total: nextTasks.length,
                queued: nextTasks.filter((t) => t.status === 'queued').length,
                active: nextTasks.filter(
                  (t) =>
                    isActiveDownloadStatus(t.status) && t.status !== 'queued',
                ).length,
                paused: nextTasks.filter((t) => t.status === 'paused').length,
                completed: nextTasks.filter((t) => t.status === 'completed')
                  .length,
                failed: nextTasks.filter((t) => t.status === 'failed').length,
              }

        latestTasksRef.current = nextTasks
        setTasks(nextTasks)
        applySummaryUpdate(nextSummary)
      } catch (err) {
        if (!silent && mountedRef.current) {
          showToast(
            err instanceof Error ? err.message : '获取下载队列失败',
            'error',
          )
        }
      } finally {
        if (mountedRef.current) {
          setManualRefreshing(false)
          scheduleNextPoll()
        }
      }
    },
    [
      applySummaryUpdate,
      refreshBilibiliDownloadConfig,
      scheduleNextPoll,
      stopPolling,
    ],
  )

  const refreshTasks = useCallback(
    async ({ silent = false }: { silent?: boolean } = {}) => {
      if (inFlightRefreshRef.current) {
        queuedRefreshRef.current = true
        if (!silent) queuedNonSilentRef.current = true
        return inFlightRefreshRef.current
      }

      let firstSilent = Boolean(silent)
      const promise = (async () => {
        do {
          const runSilent = firstSilent && !queuedNonSilentRef.current
          firstSilent = true
          queuedRefreshRef.current = false
          queuedNonSilentRef.current = false
          await performSingleRefresh({ silent: runSilent })
        } while (queuedRefreshRef.current && mountedRef.current)
      })()

      inFlightRefreshRef.current = promise
      try {
        await promise
      } finally {
        inFlightRefreshRef.current = null
      }
    },
    [performSingleRefresh],
  )

  useEffect(() => {
    refreshTasksRef.current = refreshTasks
  }, [refreshTasks])

  useEffect(() => {
    mountedRef.current = true
    void refreshTasks({ silent: true })
    return () => {
      mountedRef.current = false
      stopPolling()
    }
  }, [refreshTasks, stopPolling])

  // Refresh immediately when entering `bili/active` or `bili/completed`, adjust cadence otherwise
  useEffect(() => {
    if (isBiliActiveQueueVisible || isBiliCompletedVisible) {
      void refreshTasks({ silent: true })
    } else {
      scheduleNextPoll()
    }
  }, [
    isBiliActiveQueueVisible,
    isBiliCompletedVisible,
    refreshTasks,
    scheduleNextPoll,
  ])

  // Wake polling if external summary reported active tasks while local snapshot was idle
  const localActiveCount = computeActiveTaskCount(summary, tasks)
  useEffect(() => {
    if (
      contextActiveCount > 0 &&
      localActiveCount === 0 &&
      biliDownloadEnabled &&
      !biliConfigError
    ) {
      void refreshTasks({ silent: true })
    }
  }, [
    biliConfigError,
    biliDownloadEnabled,
    contextActiveCount,
    localActiveCount,
    refreshTasks,
  ])

  // Pause polling when `document.hidden`, resume on `visibilitychange`
  useEffect(() => {
    const handleVisibility = () => {
      const hidden = document.hidden
      setIsDocumentHidden(hidden)
      latestStateRef.current.isDocumentHidden = hidden
      if (hidden) {
        stopPolling()
      } else if (
        latestStateRef.current.biliDownloadEnabled &&
        !latestStateRef.current.biliConfigError &&
        (latestStateRef.current.isBiliActiveQueueVisible ||
          computeActiveTaskCount(
            latestSummaryRef.current,
            latestTasksRef.current,
          ) > 0)
      ) {
        void refreshTasks({ silent: true })
      }
    }

    document.addEventListener('visibilitychange', handleVisibility)
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  }, [refreshTasks, stopPolling])

  const handleManualRefresh = useCallback(async () => {
    setManualRefreshing(true)
    try {
      const cfg = await refreshBilibiliDownloadConfig()
      if (!cfg.enabled) {
        showToast(
          '服务端高速下载引擎仍处于关闭状态 (BILIBILI_DOWNLOAD_DIR=off)',
          'info',
        )
        return
      }
      if (latestStateRef.current.biliConfigError) {
        showToast(latestStateRef.current.biliConfigError, 'error')
        return
      }
      await refreshTasks({ silent: false })
    } finally {
      if (mountedRef.current) {
        setManualRefreshing(false)
      }
    }
  }, [refreshBilibiliDownloadConfig, refreshTasks])

  return (
    <section
      id="panel-bili"
      aria-label="B 站下载工作站"
      className="flex flex-col"
    >
      {/* Subview 1: 链接解析与选集 (kept mounted so parsed episode tables & selections persist!) */}
      <div
        id="subpanel-bili-parser"
        role="tabpanel"
        aria-label="链接解析与选集"
        hidden={activeSubView !== 'parser'}
        className={activeSubView !== 'parser' ? 'hidden' : undefined}
      >
        <BiliParseStage
          onEnqueuedSuccess={() => refreshTasks({ silent: true })}
        />
      </div>

      {/* Subview 2: 正在下载 */}
      <div
        id="subpanel-bili-active"
        role="tabpanel"
        aria-label="正在下载"
        hidden={activeSubView !== 'active'}
        className={activeSubView !== 'active' ? 'hidden' : undefined}
      >
        <BiliActiveQueueView
          tasks={tasks}
          isViewVisible={isBiliActiveQueueVisible}
          isDocumentHidden={isDocumentHidden}
          manualRefreshing={manualRefreshing}
          onManualRefresh={handleManualRefresh}
          onSilentRefresh={() => refreshTasks({ silent: true })}
          onStopPolling={stopPolling}
        />
      </div>

      {/* Subview 3: 下载完成 */}
      <div
        id="subpanel-bili-completed"
        role="tabpanel"
        aria-label="下载完成"
        hidden={activeSubView !== 'completed'}
        className={activeSubView !== 'completed' ? 'hidden' : undefined}
      >
        <BiliCompletedArchiveView
          tasks={tasks}
          isViewVisible={isBiliCompletedVisible}
          manualRefreshing={manualRefreshing}
          onManualRefresh={handleManualRefresh}
          onSilentRefresh={() => refreshTasks({ silent: true })}
          onStopPolling={stopPolling}
        />
      </div>

      {/* Subview 4: 默认偏好与引擎 */}
      <div
        id="subpanel-bili-defaults"
        role="tabpanel"
        aria-label="默认偏好与引擎"
        hidden={activeSubView !== 'defaults'}
        className={activeSubView !== 'defaults' ? 'hidden' : undefined}
      >
        <BiliDefaultsPanel />
      </div>
    </section>
  )
}

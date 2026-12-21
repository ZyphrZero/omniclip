import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Trash2,
  Zap,
} from 'lucide-react'

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import type { ToastVariant } from '@/components/ui/toast'
import {
  deleteBilibiliDownload,
  listBilibiliDownloads,
  pauseBilibiliDownload,
  resumeBilibiliDownload,
} from '@/lib/api'
import { useApp } from '@/lib/app-context'
import { showToast } from '@/lib/platforms'
import type {
  ApiResult,
  BilibiliDownloadFilter,
  BilibiliDownloadSummary,
  BilibiliDownloadTask,
} from '@/lib/types'
import { cn } from '@/lib/utils'

import { BilibiliQuickEnqueueCard } from './BilibiliQuickEnqueueCard'
import {
  BilibiliTaskCard,
  isActiveDownloadStatus,
} from './BilibiliTaskCard'

const ACTIVE_POLL_MS = 1500
const BACKGROUND_POLL_MS = 4500
const BATCH_MUTATION_CONCURRENCY = 4

const EMPTY_SUMMARY: BilibiliDownloadSummary = {
  total: 0,
  queued: 0,
  active: 0,
  paused: 0,
  completed: 0,
  failed: 0,
}

type BatchActionKind = '' | 'pause' | 'resume' | 'retry' | 'clear'

interface BatchExecutionState {
  running: boolean
  kind: BatchActionKind
  done: number
  total: number
}

interface BoundedBatchOutcome {
  total: number
  okCount: number
  failCount: number
  lastErrMsg: string
}

async function runBoundedBatch<T>(
  items: readonly string[],
  concurrency: number,
  workerFn: (id: string) => Promise<ApiResult<T>>,
  onProgress?: (done: number, total: number) => void,
): Promise<BoundedBatchOutcome> {
  const total = items.length
  let nextIdx = 0
  let done = 0
  let okCount = 0
  let failCount = 0
  let lastErrMsg = ''

  const workerCount = Math.min(Math.max(1, concurrency), total)
  const workers: Array<Promise<void>> = []

  for (let w = 0; w < workerCount; w++) {
    workers.push(
      (async () => {
        while (true) {
          const idx = nextIdx++
          if (idx >= total) break
          const id = items[idx]
          if (!id) continue
          try {
            const res = await workerFn(id)
            if (res.ok) {
              okCount++
            } else {
              failCount++
              if (res.msg) lastErrMsg = res.msg
            }
          } catch (err) {
            failCount++
            if (err instanceof Error && err.message) {
              lastErrMsg = err.message
            }
          } finally {
            done++
            onProgress?.(done, total)
          }
        }
      })(),
    )
  }

  await Promise.all(workers)
  return { total, okCount, failCount, lastErrMsg }
}

function isSameSummary(
  a: BilibiliDownloadSummary,
  b: BilibiliDownloadSummary,
): boolean {
  return (
    a.total === b.total &&
    a.queued === b.queued &&
    a.active === b.active &&
    a.paused === b.paused &&
    a.completed === b.completed &&
    a.failed === b.failed
  )
}

function computeActiveCount(
  sum: BilibiliDownloadSummary,
  list: BilibiliDownloadTask[],
): number {
  const fromSummary = (Number(sum.queued) || 0) + (Number(sum.active) || 0)
  if (fromSummary > 0) return fromSummary
  return list.filter((t) => isActiveDownloadStatus(t.status)).length
}

const FILTER_TABS: ReadonlyArray<{
  id: BilibiliDownloadFilter
  label: string
}> = [
  { id: 'all', label: '全部' },
  { id: 'active', label: '进行中' },
  { id: 'paused', label: '已暂停' },
  { id: 'completed', label: '已完成' },
  { id: 'failed', label: '失败' },
]

export function BilibiliDownloadsPanel() {
  const {
    activeTab,
    switchTab,
    biliDownloadConfig,
    biliDownloadEnabled,
    biliConfigLoaded,
    biliConfigError,
    activeDownloadsCount: contextActiveCount,
    setBiliDownloadSummary,
    refreshBilibiliDownloadConfig,
    credentialsModalOpen,
    detailModal,
    lightbox,
  } = useApp()

  const isTabActive = activeTab === 'downloads'

  const [tasks, setTasks] = useState<BilibiliDownloadTask[]>([])
  const [summary, setSummary] =
    useState<BilibiliDownloadSummary>(EMPTY_SUMMARY)
  const [activeFilter, setActiveFilter] =
    useState<BilibiliDownloadFilter>('all')
  const [manualRefreshing, setManualRefreshing] = useState(false)
  const [isDocumentHidden, setIsDocumentHidden] = useState<boolean>(() =>
    typeof document !== 'undefined' ? document.hidden : false,
  )

  // Preserved transient card states across 1.5s polls
  const [expandedWarningIds, setExpandedWarningIds] = useState<Set<string>>(
    () => new Set(),
  )
  const [busyTaskIds, setBusyTaskIds] = useState<Set<string>>(() => new Set())
  const [confirmingDeleteTaskId, setConfirmingDeleteTaskId] = useState('')
  const [confirmingBatchClear, setConfirmingBatchClear] = useState(false)
  const [batchState, setBatchState] = useState<BatchExecutionState>({
    running: false,
    kind: '',
    done: 0,
    total: 0,
  })

  const batchClearBtnRef = useRef<HTMLButtonElement | null>(null)
  const batchRecordOnlyBtnRef = useRef<HTMLButtonElement | null>(null)

  // Single-flight polling coordination refs
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const inFlightRefreshRef = useRef<Promise<void> | null>(null)
  const queuedRefreshRef = useRef(false)
  const queuedNonSilentRef = useRef(false)
  const mountedRef = useRef(true)

  const latestSummaryRef = useRef<BilibiliDownloadSummary>(summary)
  const latestTasksRef = useRef<BilibiliDownloadTask[]>(tasks)
  const latestStateRef = useRef({
    isTabActive,
    biliDownloadEnabled,
    biliConfigLoaded,
    biliConfigError,
    batchRunning: batchState.running,
    isDocumentHidden,
  })
  const refreshTasksRef = useRef<
    ((options?: { silent?: boolean }) => Promise<void>) | null
  >(null)

  useEffect(() => {
    latestSummaryRef.current = summary
    latestTasksRef.current = tasks
    latestStateRef.current = {
      isTabActive,
      biliDownloadEnabled,
      biliConfigLoaded,
      biliConfigError,
      batchRunning: batchState.running,
      isDocumentHidden,
    }
  }, [
    batchState.running,
    biliConfigError,
    biliConfigLoaded,
    biliDownloadEnabled,
    isDocumentHidden,
    isTabActive,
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
      setSummary((prev) => (isSameSummary(prev, next) ? prev : next))
      if (!isSameSummary(latestSummaryRef.current, next)) {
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
      st.batchRunning ||
      st.isDocumentHidden
    ) {
      return
    }
    const activeCount = computeActiveCount(
      latestSummaryRef.current,
      latestTasksRef.current,
    )
    if (activeCount <= 0) {
      return
    }
    const delay = st.isTabActive ? ACTIVE_POLL_MS : BACKGROUND_POLL_MS
    pollTimerRef.current = setTimeout(() => {
      void refreshTasksRef.current?.({ silent: true })
    }, delay)
  }, [stopPolling])

  const performSingleRefresh = useCallback(
    async ({ silent = false }: { silent?: boolean } = {}) => {
      // Disabled-engine guard: always await `/config` before hitting `/api/v1/bilibili/downloads`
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
            showToast(res.msg || '获取下载任务列表失败', 'error')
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

        setConfirmingDeleteTaskId((prevId) =>
          prevId && !nextTasks.some((t) => t.id === prevId) ? '' : prevId,
        )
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

  // Lifecycle mount / unmount
  useEffect(() => {
    mountedRef.current = true
    void refreshTasks({ silent: true })
    return () => {
      mountedRef.current = false
      stopPolling()
    }
  }, [refreshTasks, stopPolling])

  // Refresh immediately when switching into `downloads` tab; adjust cadence when switching away
  useEffect(() => {
    if (isTabActive) {
      void refreshTasks({ silent: true })
    } else {
      scheduleNextPoll()
    }
  }, [isTabActive, refreshTasks, scheduleNextPoll])

  // Wake background polling when tasks are enqueued externally from Single / Batch tabs
  const localActiveCount = computeActiveCount(summary, tasks)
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

  // Pause polling on `document.hidden`, resume on `visibilitychange`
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
        (latestStateRef.current.isTabActive ||
          computeActiveCount(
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

  // Focus batch confirmation primary button when opened
  useEffect(() => {
    if (confirmingBatchClear) {
      batchRecordOnlyBtnRef.current?.focus({ preventScroll: true })
    }
  }, [confirmingBatchClear])

  // `Escape` cancels inline batch clear confirmation or per-card delete confirmation
  useEffect(() => {
    if (!isTabActive) return
    const hasOpenModal =
      credentialsModalOpen || detailModal.open || lightbox.open
    if (hasOpenModal) return
    if (!confirmingBatchClear && !confirmingDeleteTaskId) return

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (confirmingBatchClear && !batchState.running) {
        e.preventDefault()
        setConfirmingBatchClear(false)
        requestAnimationFrame(() => {
          batchClearBtnRef.current?.focus({ preventScroll: true })
        })
        return
      }
      if (
        confirmingDeleteTaskId &&
        !busyTaskIds.has(confirmingDeleteTaskId) &&
        !batchState.running
      ) {
        e.preventDefault()
        setConfirmingDeleteTaskId('')
      }
    }

    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [
    batchState.running,
    busyTaskIds,
    confirmingBatchClear,
    confirmingDeleteTaskId,
    credentialsModalOpen,
    detailModal.open,
    isTabActive,
    lightbox.open,
  ])

  const handleManualRefresh = async () => {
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
  }

  // ==================== Single Task Mutations ====================
  const markTaskBusy = useCallback((taskId: string, busy: boolean) => {
    setBusyTaskIds((prev) => {
      const next = new Set(prev)
      if (busy) next.add(taskId)
      else next.delete(taskId)
      return next
    })
  }, [])

  const handlePauseTask = useCallback(
    async (taskId: string) => {
      markTaskBusy(taskId, true)
      try {
        const res = await pauseBilibiliDownload(taskId)
        if (!res.ok) {
          showToast(res.msg || '暂停任务失败', 'error')
          return
        }
        showToast('已暂停下载任务', 'info')
      } catch (err) {
        showToast(err instanceof Error ? err.message : '暂停请求异常', 'error')
      } finally {
        markTaskBusy(taskId, false)
        await refreshTasks({ silent: true })
      }
    },
    [markTaskBusy, refreshTasks],
  )

  const handleResumeOrRetryTask = useCallback(
    async (taskId: string) => {
      markTaskBusy(taskId, true)
      try {
        const res = await resumeBilibiliDownload(taskId)
        if (!res.ok) {
          showToast(res.msg || '恢复任务失败', 'error')
          return
        }
        showToast('已恢复 / 重新入队下载任务', 'success')
      } catch (err) {
        showToast(err instanceof Error ? err.message : '恢复请求异常', 'error')
      } finally {
        markTaskBusy(taskId, false)
        await refreshTasks({ silent: true })
      }
    },
    [markTaskBusy, refreshTasks],
  )

  const handleDeleteTask = useCallback(
    async (taskId: string, deleteFiles: boolean) => {
      markTaskBusy(taskId, true)
      try {
        const res = await deleteBilibiliDownload(taskId, deleteFiles)
        if (!res.ok) {
          showToast(res.msg || '删除任务失败', 'error')
          return
        }
        setConfirmingDeleteTaskId((prev) => (prev === taskId ? '' : prev))
        setExpandedWarningIds((prev) => {
          if (!prev.has(taskId)) return prev
          const next = new Set(prev)
          next.delete(taskId)
          return next
        })
        const removed = Boolean(res.data?.files_removed)
        showToast(
          deleteFiles
            ? removed
              ? '已删除任务并清理本地文件'
              : '已删除任务记录'
            : '已移除任务记录',
          'success',
        )
      } catch (err) {
        showToast(err instanceof Error ? err.message : '删除请求异常', 'error')
      } finally {
        markTaskBusy(taskId, false)
        await refreshTasks({ silent: true })
      }
    },
    [markTaskBusy, refreshTasks],
  )

  const handleToggleWarnings = useCallback((taskId: string, open: boolean) => {
    setExpandedWarningIds((prev) => {
      const next = new Set(prev)
      if (open) next.add(taskId)
      else next.delete(taskId)
      return next
    })
  }, [])

  // ==================== Batch Queue Toolbar (Concurrency 4) ====================
  const batchTargets = useMemo(() => {
    const pausable: BilibiliDownloadTask[] = []
    const paused: BilibiliDownloadTask[] = []
    const failed: BilibiliDownloadTask[] = []
    const completed: BilibiliDownloadTask[] = []

    for (const t of tasks) {
      const st = String(t.status || '').toLowerCase()
      if (isActiveDownloadStatus(st)) pausable.push(t)
      else if (st === 'paused') paused.push(t)
      else if (st === 'failed') failed.push(t)
      else if (st === 'completed') completed.push(t)
    }

    return { pausable, paused, failed, completed }
  }, [tasks])

  const executeBatchQueueAction = useCallback(
    async <T,>(
      kind: Exclude<BatchActionKind, ''>,
      targetTasks: BilibiliDownloadTask[],
      workerFn: (id: string) => Promise<ApiResult<T>>,
      buildToast: (outcome: BoundedBatchOutcome) => {
        msg: string
        variant: ToastVariant
      },
    ) => {
      if (batchState.running || targetTasks.length === 0) return

      stopPolling()
      const ids = targetTasks.map((t) => t.id).filter(Boolean)
      setBusyTaskIds((prev) => {
        const next = new Set(prev)
        for (const id of ids) next.add(id)
        return next
      })
      setBatchState({
        running: true,
        kind,
        done: 0,
        total: ids.length,
      })

      try {
        const outcome = await runBoundedBatch(
          ids,
          BATCH_MUTATION_CONCURRENCY,
          workerFn,
          (done, total) => {
            setBatchState((prev) => ({ ...prev, done, total }))
          },
        )
        const { msg, variant } = buildToast(outcome)
        showToast(msg, variant)
      } finally {
        setBusyTaskIds((prev) => {
          const next = new Set(prev)
          for (const id of ids) next.delete(id)
          return next
        })
        setBatchState({ running: false, kind: '', done: 0, total: 0 })
        setConfirmingBatchClear(false)
        await refreshTasks({ silent: true })
      }
    },
    [batchState.running, refreshTasks, stopPolling],
  )

  const handleBatchPause = () => {
    void executeBatchQueueAction(
      'pause',
      batchTargets.pausable,
      (id) => pauseBilibiliDownload(id),
      ({ okCount, failCount, lastErrMsg }) =>
        failCount === 0
          ? { msg: `已批量暂停 ${okCount} 个下载任务`, variant: 'info' }
          : {
              msg: `批量暂停：成功 ${okCount} 个，失败 ${failCount} 个${lastErrMsg ? `（${lastErrMsg}）` : ''}`,
              variant: 'error',
            },
    )
  }

  const handleBatchResume = () => {
    void executeBatchQueueAction(
      'resume',
      batchTargets.paused,
      (id) => resumeBilibiliDownload(id),
      ({ okCount, failCount, lastErrMsg }) =>
        failCount === 0
          ? { msg: `已批量恢复 ${okCount} 个下载任务`, variant: 'success' }
          : {
              msg: `批量恢复：成功 ${okCount} 个，失败 ${failCount} 个${lastErrMsg ? `（${lastErrMsg}）` : ''}`,
              variant: 'error',
            },
    )
  }

  const handleBatchRetry = () => {
    void executeBatchQueueAction(
      'retry',
      batchTargets.failed,
      (id) => resumeBilibiliDownload(id),
      ({ okCount, failCount, lastErrMsg }) =>
        failCount === 0
          ? { msg: `已重新入队 ${okCount} 个失败任务`, variant: 'success' }
          : {
              msg: `批量重试：成功 ${okCount} 个，失败 ${failCount} 个${lastErrMsg ? `（${lastErrMsg}）` : ''}`,
              variant: 'error',
            },
    )
  }

  const handleBatchClearConfirmed = (deleteFiles: boolean) => {
    void executeBatchQueueAction(
      'clear',
      batchTargets.completed,
      async (id) => {
        const res = await deleteBilibiliDownload(id, deleteFiles)
        if (res.ok) {
          setExpandedWarningIds((prev) => {
            if (!prev.has(id)) return prev
            const next = new Set(prev)
            next.delete(id)
            return next
          })
          setConfirmingDeleteTaskId((prev) => (prev === id ? '' : prev))
        }
        return res
      },
      ({ okCount, failCount, lastErrMsg }) =>
        failCount === 0
          ? {
              msg: deleteFiles
                ? `已清空 ${okCount} 个已完成任务并清理本地文件`
                : `已移除 ${okCount} 个已完成任务记录`,
              variant: 'success',
            }
          : {
              msg: `清空已完成：成功 ${okCount} 个，失败 ${failCount} 个${lastErrMsg ? `（${lastErrMsg}）` : ''}`,
              variant: 'error',
            },
    )
  }

  // ==================== Filter Counts & Visible Tasks ====================
  const filterCounts: Record<BilibiliDownloadFilter, number> = useMemo(
    () => ({
      all: Number(summary.total) || tasks.length,
      active: (Number(summary.queued) || 0) + (Number(summary.active) || 0),
      paused: Number(summary.paused) || 0,
      completed: Number(summary.completed) || 0,
      failed: Number(summary.failed) || 0,
    }),
    [summary, tasks.length],
  )

  const filteredTasks = useMemo(() => {
    if (activeFilter === 'all') return tasks
    if (activeFilter === 'active') {
      return tasks.filter((t) => isActiveDownloadStatus(t.status))
    }
    return tasks.filter(
      (t) => String(t.status || '').toLowerCase() === activeFilter,
    )
  }, [activeFilter, tasks])

  // Poll status badge presentation
  let pollBadgeVariant: 'warn' | 'accent' | 'neutral' = 'neutral'
  let pollBadgeText = '空闲 · 无活动任务'
  let pollBadgeLive = false
  if (!biliDownloadEnabled || Boolean(biliConfigError)) {
    pollBadgeVariant = 'warn'
    pollBadgeText = '下载引擎未启用'
  } else if (isDocumentHidden) {
    pollBadgeVariant = 'neutral'
    pollBadgeText = '页面隐藏 · 已暂停轮询'
  } else if (localActiveCount > 0) {
    pollBadgeVariant = 'accent'
    pollBadgeLive = true
    pollBadgeText = isTabActive
      ? '实时同步中 · 1.5s'
      : '后台同步中 · 4.5s'
  }

  const showBatchToolbar =
    tasks.length > 0 && biliDownloadEnabled && !biliConfigError
  const batchProgressText = `处理中 ${batchState.done}/${batchState.total}...`
  const showBatchConfirm =
    (confirmingBatchClear && batchTargets.completed.length > 0) ||
    (batchState.running && batchState.kind === 'clear')

  return (
    <section
      id="panel-downloads"
      role="tabpanel"
      aria-labelledby="tab-downloads"
      aria-label="B 站高速下载队列"
      className="flex flex-col gap-5"
    >
      {/* Page Header */}
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0 flex-1 basis-[420px]">
          <span className="mb-2 inline-flex items-center gap-1.5 text-[0.72rem] font-bold tracking-[0.08em] text-[var(--accent-text)]">
            <Zap className="size-3.5" />
            <span>高速下载引擎</span>
          </span>
          <h1 className="m-0 text-[1.35rem] leading-tight font-extrabold tracking-tight sm:text-[1.62rem]">
            B 站多线程高速下载队列
          </h1>
          <p className="mt-2 mb-0 max-w-[760px] text-[0.9rem] text-[var(--text-secondary)]">
            服务端分片并发拉取、断点续传、智能 CDN 镜像回退、FFmpeg / 纯 Go fMP4 封装混流，并支持封面、字幕、弹幕、章节与元数据打包保存。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Badge
            variant={pollBadgeVariant}
            className={cn(pollBadgeLive && 'is-live-pill')}
          >
            {pollBadgeText}
          </Badge>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={manualRefreshing}
            onClick={() => void handleManualRefresh()}
          >
            <RefreshCw
              className={cn('size-3.75', manualRefreshing && 'animate-spin')}
            />
            <span>手动刷新</span>
          </Button>
        </div>
      </header>

      {/* Server Capability Strip */}
      <div>
        {biliConfigError || !biliDownloadEnabled ? (
          <Alert variant="warning">
            <div className="flex min-w-0 flex-1 items-center gap-3">
              <span className="grid size-9 shrink-0 place-items-center rounded-[10px] bg-[var(--warning-soft)] text-[var(--warning)]">
                <AlertCircle className="size-4.5" />
              </span>
              <div className="min-w-0 flex-1">
                <AlertTitle>
                  {!biliDownloadEnabled
                    ? '服务端 B 站高速下载引擎当前已关闭 (BILIBILI_DOWNLOAD_DIR=off)'
                    : '无法获取 B 站高速下载引擎配置'}
                </AlertTitle>
                <AlertDescription className="mt-0.5">
                  {biliConfigError ||
                    '当前服务端已禁用本地磁盘下载队列；如需无需落盘的即时下载，可前往单作品解析使用反防盗链流式直下。'}
                </AlertDescription>
              </div>
            </div>

            {!biliDownloadEnabled && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => switchTab('single')}
              >
                前往单作品解析使用流式直下 →
              </Button>
            )}
          </Alert>
        ) : (
          <div className="flex flex-wrap items-center gap-2 rounded-[16px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2.5">
            {biliDownloadConfig.ffmpeg_available ? (
              <Badge
                variant="success"
                title="支持 MP4/MKV 混流、MP3 转码、内嵌封面与章节元数据"
              >
                ✓ FFmpeg
                {biliDownloadConfig.ffmpeg_version
                  ? ` ${biliDownloadConfig.ffmpeg_version}`
                  : ''}{' '}
                · 全功能封装
              </Badge>
            ) : (
              <Badge
                variant="warn"
                title="未检测到 FFmpeg：MP4 音视频混流由内置纯 Go fMP4 引擎完成；MKV、MP3 转码与内嵌封面需服务端安装 FFmpeg"
              >
                ⚡ 纯 Go fMP4 降级模式
              </Badge>
            )}

            <Badge variant="neutral">
              并发下载 {biliDownloadConfig.max_concurrency || 2}
            </Badge>
            <Badge variant="neutral">
              并发混流 {biliDownloadConfig.merge_concurrency || 1}
            </Badge>
            <Badge variant="neutral">
              默认线程 {biliDownloadConfig.default_threads || 4} (上限{' '}
              {biliDownloadConfig.max_threads || 10})
            </Badge>
            <Badge variant="neutral">
              分片 {biliDownloadConfig.chunk_size_mb || 4} MB
            </Badge>
            <Badge variant="neutral">
              {biliDownloadConfig.speed_limit_kb > 0
                ? `默认限速 ${biliDownloadConfig.speed_limit_kb} KB/s`
                : '默认不限速'}
            </Badge>
            <Badge variant="neutral">
              CDN 镜像回退:{' '}
              {biliDownloadConfig.cdn_mirror_fallback ? '已开启' : '已关闭'}
            </Badge>
          </div>
        )}
      </div>

      {/* Quick Enqueue Card */}
      <BilibiliQuickEnqueueCard
        config={biliDownloadConfig}
        enabled={biliDownloadEnabled}
        isTabActive={isTabActive}
        onAfterEnqueue={() => refreshTasks({ silent: true })}
      />

      {/* 5 Status Filter Tabs */}
      <div
        role="tablist"
        aria-label="任务状态筛选"
        className="flex flex-wrap items-center gap-2"
      >
        {FILTER_TABS.map((tab) => {
          const isSelected = activeFilter === tab.id
          const count = filterCounts[tab.id]
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={isSelected}
              disabled={!biliDownloadEnabled}
              onClick={() => setActiveFilter(tab.id)}
              className={cn(
                'inline-flex cursor-pointer items-center gap-1.75 rounded-full border px-3.25 py-1.5 text-[0.82rem] font-semibold transition-all outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)] disabled:cursor-not-allowed disabled:opacity-50',
                isSelected
                  ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--text-primary)]',
              )}
            >
              <span>{tab.label}</span>
              <span
                className={cn(
                  'rounded-full border px-1.5 py-0 text-[0.72rem] font-bold tabular-nums',
                  isSelected
                    ? 'border-transparent bg-[var(--accent)] text-white'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-secondary)]',
                )}
              >
                {count}
              </span>
            </button>
          )
        })}
      </div>

      {/* Batch Queue Toolbar */}
      {showBatchToolbar && (
        <div className="studio-glass-card flex flex-wrap items-center justify-between gap-2.5 rounded-[16px] px-3.5 py-2.5">
          <span className="text-xs font-semibold text-[var(--text-secondary)]">
            {batchState.running ? batchProgressText : '批量队列操作'}
          </span>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={batchState.running || batchTargets.pausable.length === 0}
              onClick={handleBatchPause}
            >
              <Pause className="size-3.5" />
              <span>
                {batchState.running && batchState.kind === 'pause'
                  ? batchProgressText
                  : `全部暂停 (${batchTargets.pausable.length})`}
              </span>
            </Button>

            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={batchState.running || batchTargets.paused.length === 0}
              onClick={handleBatchResume}
            >
              <Play className="size-3.5" />
              <span>
                {batchState.running && batchState.kind === 'resume'
                  ? batchProgressText
                  : `全部恢复 (${batchTargets.paused.length})`}
              </span>
            </Button>

            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={batchState.running || batchTargets.failed.length === 0}
              onClick={handleBatchRetry}
            >
              <RotateCcw className="size-3.5" />
              <span>
                {batchState.running && batchState.kind === 'retry'
                  ? batchProgressText
                  : `重试失败 (${batchTargets.failed.length})`}
              </span>
            </Button>

            {!showBatchConfirm ? (
              <Button
                ref={batchClearBtnRef}
                type="button"
                variant="destructive-ghost"
                size="sm"
                disabled={
                  batchState.running || batchTargets.completed.length === 0
                }
                onClick={() => setConfirmingBatchClear(true)}
              >
                <Trash2 className="size-3.5" />
                <span>清空已完成 ({batchTargets.completed.length})</span>
              </Button>
            ) : (
              <div className="inline-flex flex-wrap items-center gap-1.5 rounded-[9px] border border-[var(--danger-border)] bg-[var(--danger-soft)] px-2.5 py-1 text-xs">
                <span className="font-semibold text-[var(--danger)]">
                  {batchState.running && batchState.kind === 'clear'
                    ? batchProgressText
                    : `清空 ${batchTargets.completed.length} 项已完成：`}
                </span>
                <Button
                  ref={batchRecordOnlyBtnRef}
                  type="button"
                  variant="secondary"
                  size="xs"
                  disabled={batchState.running}
                  onClick={() => handleBatchClearConfirmed(false)}
                >
                  仅删记录
                </Button>
                <Button
                  type="button"
                  variant="destructive-ghost"
                  size="xs"
                  disabled={batchState.running}
                  onClick={() => handleBatchClearConfirmed(true)}
                >
                  删除并清文件
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={batchState.running}
                  onClick={() => {
                    setConfirmingBatchClear(false)
                    requestAnimationFrame(() => {
                      batchClearBtnRef.current?.focus({ preventScroll: true })
                    })
                  }}
                >
                  取消
                </Button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Task Cards List & Empty States */}
      {!biliDownloadEnabled ? (
        <div className="rounded-[20px] border border-dashed border-[var(--border-strong)] px-6 py-8 text-center">
          <p className="m-0 text-[0.98rem] font-bold">
            服务端本地落盘下载队列未启用
          </p>
          <p className="mt-1 mb-0 text-[0.82rem] text-[var(--text-muted)]">
            服务端已通过 BILIBILI_DOWNLOAD_DIR 关闭多线程磁盘下载，当前页面处于零轮询只读状态。你可前往「单作品解析」直接在线预览并流式直下有声 MP4。
          </p>
          <div className="mt-3.5">
            <Button
              type="button"
              variant="primary"
              size="sm"
              onClick={() => switchTab('single')}
            >
              前往单作品解析使用流式直下 →
            </Button>
          </div>
        </div>
      ) : filteredTasks.length === 0 ? (
        <div className="rounded-[20px] border border-dashed border-[var(--border-strong)] px-6 py-8 text-center">
          <p className="m-0 text-[0.98rem] font-bold">
            当前筛选条件下暂无下载任务
          </p>
          <p className="mt-1 mb-0 text-[0.82rem] text-[var(--text-muted)]">
            可在上方快速粘贴任意 B 站链接入队，或在「单作品解析」中选定画质、音轨与分集后一键提交高速下载。
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-3.5">
          {filteredTasks.map((task) => (
            <BilibiliTaskCard
              key={task.id}
              task={task}
              isBusy={busyTaskIds.has(task.id) || batchState.running}
              isConfirmingDelete={confirmingDeleteTaskId === task.id}
              warningsExpanded={expandedWarningIds.has(task.id)}
              onToggleWarnings={handleToggleWarnings}
              onPause={(id) => void handlePauseTask(id)}
              onResumeOrRetry={(id) => void handleResumeOrRetryTask(id)}
              onRequestDeleteConfirm={(id) => setConfirmingDeleteTaskId(id)}
              onCancelDeleteConfirm={(id) =>
                setConfirmingDeleteTaskId((prev) => (prev === id ? '' : prev))
              }
              onConfirmDelete={(id, deleteFiles) =>
                void handleDeleteTask(id, deleteFiles)
              }
            />
          ))}
        </div>
      )}
    </section>
  )
}

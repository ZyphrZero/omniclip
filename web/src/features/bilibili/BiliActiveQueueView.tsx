import { useEffect, useMemo, useState } from 'react'
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  X,
} from 'lucide-react'

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import type { ToastVariant } from '@/components/ui/toast'
import {
  deleteBilibiliDownload,
  pauseBilibiliDownload,
  resumeBilibiliDownload,
} from '@/lib/api'
import { useApp } from '@/lib/app-context'
import { showToast } from '@/lib/platforms'
import type { ApiResult, BilibiliDownloadTask } from '@/lib/types'
import { cn } from '@/lib/utils'

import {
  isActiveDownloadStatus,
  matchesTaskKeyword,
  runBoundedQueueBatch,
  type BoundedBatchOutcome,
} from './bili-helpers'
import { BiliTaskCard } from './BiliTaskCard'

const BATCH_CONCURRENCY = 4

type ActiveSubFilter = 'all' | 'transferring' | 'queued' | 'paused' | 'failed'
type ActiveBatchKind = '' | 'pause' | 'resume' | 'retry'

const ACTIVE_SUB_FILTERS: ReadonlyArray<{
  id: ActiveSubFilter
  label: string
}> = [
  { id: 'all', label: '全部未完成' },
  { id: 'transferring', label: '传输 / 混流中' },
  { id: 'queued', label: '排队中' },
  { id: 'paused', label: '已暂停' },
  { id: 'failed', label: '失败' },
]

export interface BiliActiveQueueViewProps {
  tasks: readonly BilibiliDownloadTask[]
  isViewVisible: boolean
  isDocumentHidden: boolean
  manualRefreshing: boolean
  onManualRefresh: () => Promise<void>
  onSilentRefresh: () => Promise<void>
  onStopPolling: () => void
}

export function BiliActiveQueueView({
  tasks,
  isViewVisible,
  isDocumentHidden,
  manualRefreshing,
  onManualRefresh,
  onSilentRefresh,
  onStopPolling,
}: BiliActiveQueueViewProps) {
  const {
    navigate,
    biliDownloadEnabled,
    biliConfigError,
    completedDownloadsCount,
    apiKeyPromptOpen,
    detailModal,
    lightbox,
  } = useApp()

  const [subFilter, setSubFilter] = useState<ActiveSubFilter>('all')
  const [searchQuery, setSearchQuery] = useState('')
  const [expandedWarningIds, setExpandedWarningIds] = useState<Set<string>>(
    () => new Set(),
  )
  const [busyTaskIds, setBusyTaskIds] = useState<Set<string>>(() => new Set())
  const [confirmingDeleteTaskId, setConfirmingDeleteTaskId] = useState('')
  const [batchState, setBatchState] = useState<{
    running: boolean
    kind: ActiveBatchKind
    done: number
    total: number
  }>({
    running: false,
    kind: '',
    done: 0,
    total: 0,
  })

  const unfinishedTasks = useMemo(
    () =>
      tasks.filter(
        (t) => String(t.status || '').toLowerCase() !== 'completed',
      ),
    [tasks],
  )

  const counts = useMemo(() => {
    let transferring = 0
    let queued = 0
    let paused = 0
    let failed = 0

    for (const t of unfinishedTasks) {
      const st = String(t.status || '').toLowerCase()
      if (st === 'queued') queued++
      else if (isActiveDownloadStatus(st)) transferring++
      else if (st === 'paused') paused++
      else if (st === 'failed') failed++
    }

    return {
      all: unfinishedTasks.length,
      transferring,
      queued,
      paused,
      failed,
    }
  }, [unfinishedTasks])

  const batchTargets = useMemo(() => {
    const pausable: BilibiliDownloadTask[] = []
    const paused: BilibiliDownloadTask[] = []
    const failed: BilibiliDownloadTask[] = []

    for (const t of unfinishedTasks) {
      const st = String(t.status || '').toLowerCase()
      if (isActiveDownloadStatus(st)) pausable.push(t)
      else if (st === 'paused') paused.push(t)
      else if (st === 'failed') failed.push(t)
    }
    return { pausable, paused, failed }
  }, [unfinishedTasks])

  const visibleTasks = useMemo(() => {
    return unfinishedTasks.filter((t) => {
      const st = String(t.status || '').toLowerCase()
      if (subFilter === 'transferring') {
        if (!isActiveDownloadStatus(st) || st === 'queued') return false
      } else if (subFilter !== 'all' && st !== subFilter) {
        return false
      }
      return matchesTaskKeyword(t, searchQuery)
    })
  }, [searchQuery, subFilter, unfinishedTasks])

  // Escape cancels active per-card delete confirmation
  useEffect(() => {
    if (!isViewVisible || !confirmingDeleteTaskId) return
    if (apiKeyPromptOpen || detailModal.open || lightbox.open) return

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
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
    apiKeyPromptOpen,
    batchState.running,
    busyTaskIds,
    confirmingDeleteTaskId,
    detailModal.open,
    isViewVisible,
    lightbox.open,
  ])

  const markTaskBusy = (taskId: string, busy: boolean) => {
    setBusyTaskIds((prev) => {
      const next = new Set(prev)
      if (busy) next.add(taskId)
      else next.delete(taskId)
      return next
    })
  }

  const handlePauseTask = async (taskId: string) => {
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
      await onSilentRefresh()
    }
  }

  const handleResumeOrRetryTask = async (taskId: string) => {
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
      await onSilentRefresh()
    }
  }

  const handleDeleteTask = async (taskId: string, deleteFiles: boolean) => {
    markTaskBusy(taskId, true)
    try {
      const res = await deleteBilibiliDownload(taskId, deleteFiles)
      if (!res.ok) {
        showToast(res.msg || '取消/删除任务失败', 'error')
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
            ? '已取消任务并清理本地文件'
            : '已移除任务记录'
          : '已移除任务记录',
        'success',
      )
    } catch (err) {
      showToast(err instanceof Error ? err.message : '删除请求异常', 'error')
    } finally {
      markTaskBusy(taskId, false)
      await onSilentRefresh()
    }
  }

  const runBatchAction = async <T,>(
    kind: Exclude<ActiveBatchKind, ''>,
    targetTasks: BilibiliDownloadTask[],
    workerFn: (id: string) => Promise<ApiResult<T>>,
    buildToast: (outcome: BoundedBatchOutcome) => {
      msg: string
      variant: ToastVariant
    },
  ) => {
    if (batchState.running || targetTasks.length === 0) return

    onStopPolling()
    const ids = targetTasks.map((t) => t.id).filter(Boolean)
    setBusyTaskIds((prev) => {
      const next = new Set(prev)
      for (const id of ids) next.add(id)
      return next
    })
    setBatchState({ running: true, kind, done: 0, total: ids.length })

    try {
      const outcome = await runBoundedQueueBatch(
        ids,
        BATCH_CONCURRENCY,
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
      await onSilentRefresh()
    }
  }

  const activeRunningCount = counts.transferring + counts.queued
  let pollBadgeVariant: 'warn' | 'accent' | 'neutral' = 'neutral'
  let pollBadgeText = '空闲 · 无活动传输'
  let pollBadgeLive = false
  if (!biliDownloadEnabled || Boolean(biliConfigError)) {
    pollBadgeVariant = 'warn'
    pollBadgeText = '下载引擎未启用'
  } else if (isDocumentHidden) {
    pollBadgeVariant = 'neutral'
    pollBadgeText = '页面隐藏 · 已暂停轮询'
  } else if (activeRunningCount > 0) {
    pollBadgeVariant = 'accent'
    pollBadgeLive = true
    pollBadgeText = '实时同步中 · 1.5s'
  }

  const batchProgressText = `处理中 ${batchState.done}/${batchState.total}...`

  return (
    <div className="flex flex-col gap-4">
      {/* Disabled / Config Error Alert */}
      {(biliConfigError || !biliDownloadEnabled) && (
        <Alert variant="warning">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <span className="grid size-9 shrink-0 place-items-center rounded-[10px] bg-[var(--warning-soft)] text-[var(--warning)]">
              <AlertCircle className="size-4.5" />
            </span>
            <div className="min-w-0 flex-1">
              <AlertTitle>
                {!biliDownloadEnabled
                  ? '服务端 B 站本地落盘引擎已关闭 (BILIBILI_DOWNLOAD_DIR=off)'
                  : '无法获取 B 站下载引擎配置'}
              </AlertTitle>
              <AlertDescription className="mt-0.5">
                {biliConfigError ||
                  '当前实例处于零轮询只读模式，请在服务端启用 BILIBILI_DOWNLOAD_DIR 后使用多线程高速下载队列。'}
              </AlertDescription>
            </div>
          </div>
        </Alert>
      )}

      {/* Top Queue Controls Bar: Sub-Filter Pills, Search, Polling Status & Refresh */}
      <div className="studio-glass-card flex flex-col gap-3 rounded-[18px] p-4">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div
            role="tablist"
            aria-label="进行中队列状态筛选"
            className="flex flex-wrap items-center gap-1.5"
          >
            {ACTIVE_SUB_FILTERS.map((f) => {
              const selected = subFilter === f.id
              const count = counts[f.id]
              return (
                <button
                  key={f.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  disabled={!biliDownloadEnabled}
                  onClick={() => setSubFilter(f.id)}
                  className={cn(
                    'inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-semibold transition-all outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)] disabled:cursor-not-allowed disabled:opacity-50',
                    selected
                      ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--text-primary)]',
                  )}
                >
                  <span>{f.label}</span>
                  <span
                    className={cn(
                      'rounded-full px-1.5 py-0 text-[0.68rem] font-bold tabular-nums',
                      selected
                        ? 'bg-[var(--accent)] text-white'
                        : 'bg-[var(--bg-surface-solid)] text-[var(--text-secondary)]',
                    )}
                  >
                    {count}
                  </span>
                </button>
              )
            })}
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
              onClick={() => void onManualRefresh()}
            >
              <RefreshCw
                className={cn('size-3.5', manualRefreshing && 'animate-spin')}
              />
              <span>手动刷新</span>
            </Button>
          </div>
        </div>

        {/* Search + Bounded Batch Toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-2.5 border-t border-[var(--border-subtle)] pt-3">
          <div className="relative min-w-[220px] flex-1 sm:max-w-[360px]">
            <Search className="pointer-events-none absolute top-1/2 left-3 size-3.75 -translate-y-1/2 text-[var(--text-muted)]" />
            <Input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              disabled={!biliDownloadEnabled}
              placeholder="搜索标题、分P、UP主、BV号..."
              className="h-8.5 pr-8 pl-8.5 text-xs"
            />
            {searchQuery && (
              <button
                type="button"
                aria-label="清空搜索"
                onClick={() => setSearchQuery('')}
                className="absolute top-1/2 right-2 grid size-5 -translate-y-1/2 cursor-pointer place-items-center rounded text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                <X className="size-3.5" />
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={
                !biliDownloadEnabled ||
                batchState.running ||
                batchTargets.pausable.length === 0
              }
              onClick={() =>
                void runBatchAction(
                  'pause',
                  batchTargets.pausable,
                  (id) => pauseBilibiliDownload(id),
                  ({ okCount, failCount, lastErrMsg }) =>
                    failCount === 0
                      ? {
                          msg: `已批量暂停 ${okCount} 个下载任务`,
                          variant: 'info',
                        }
                      : {
                          msg: `批量暂停：成功 ${okCount}，失败 ${failCount}${lastErrMsg ? `（${lastErrMsg}）` : ''}`,
                          variant: 'error',
                        },
                )
              }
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
              disabled={
                !biliDownloadEnabled ||
                batchState.running ||
                batchTargets.paused.length === 0
              }
              onClick={() =>
                void runBatchAction(
                  'resume',
                  batchTargets.paused,
                  (id) => resumeBilibiliDownload(id),
                  ({ okCount, failCount, lastErrMsg }) =>
                    failCount === 0
                      ? {
                          msg: `已批量恢复 ${okCount} 个下载任务`,
                          variant: 'success',
                        }
                      : {
                          msg: `批量恢复：成功 ${okCount}，失败 ${failCount}${lastErrMsg ? `（${lastErrMsg}）` : ''}`,
                          variant: 'error',
                        },
                )
              }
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
              disabled={
                !biliDownloadEnabled ||
                batchState.running ||
                batchTargets.failed.length === 0
              }
              onClick={() =>
                void runBatchAction(
                  'retry',
                  batchTargets.failed,
                  (id) => resumeBilibiliDownload(id),
                  ({ okCount, failCount, lastErrMsg }) =>
                    failCount === 0
                      ? {
                          msg: `已重新入队 ${okCount} 个失败任务`,
                          variant: 'success',
                        }
                      : {
                          msg: `批量重试：成功 ${okCount}，失败 ${failCount}${lastErrMsg ? `（${lastErrMsg}）` : ''}`,
                          variant: 'error',
                        },
                )
              }
            >
              <RotateCcw className="size-3.5" />
              <span>
                {batchState.running && batchState.kind === 'retry'
                  ? batchProgressText
                  : `重试失败 (${batchTargets.failed.length})`}
              </span>
            </Button>
          </div>
        </div>
      </div>

      {/* Task Cards or Empty State */}
      {visibleTasks.length === 0 ? (
        <div className="rounded-[20px] border border-dashed border-[var(--border-strong)] px-6 py-10 text-center">
          <p className="m-0 text-[0.98rem] font-bold">
            {unfinishedTasks.length === 0
              ? '当前没有正在进行或排队的下载任务'
              : '未找到匹配筛选条件的下载任务'}
          </p>
          <p className="mt-1.5 mb-0 text-[0.82rem] text-[var(--text-muted)]">
            {unfinishedTasks.length === 0
              ? '请先在「链接解析与选集」中解析 B 站链接、勾选目标分集并配置画质参数后显式加入队列。'
              : '可尝试清空关键词或切换上方状态标签。'}
          </p>
          <div className="mt-4 flex flex-wrap items-center justify-center gap-2.5">
            <Button
              type="button"
              variant="primary"
              size="sm"
              onClick={() => navigate('bili', 'parser')}
            >
              <span>前往链接解析与选集</span>
              <ArrowRight className="size-3.5" />
            </Button>

            {completedDownloadsCount > 0 && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => navigate('bili', 'completed')}
              >
                <CheckCircle2 className="size-3.5 text-[var(--success)]" />
                <span>查看已完成归档 ({completedDownloadsCount})</span>
              </Button>
            )}
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {visibleTasks.map((task) => (
            <BiliTaskCard
              key={task.id}
              task={task}
              variant="active"
              isBusy={busyTaskIds.has(task.id) || batchState.running}
              isConfirmingDelete={confirmingDeleteTaskId === task.id}
              warningsExpanded={expandedWarningIds.has(task.id)}
              onToggleWarnings={(id, open) => {
                setExpandedWarningIds((prev) => {
                  const next = new Set(prev)
                  if (open) next.add(id)
                  else next.delete(id)
                  return next
                })
              }}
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
    </div>
  )
}

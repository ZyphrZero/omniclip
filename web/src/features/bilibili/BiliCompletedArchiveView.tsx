import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowRight,
  CheckCircle2,
  RefreshCw,
  Search,
  Trash2,
  X,
} from 'lucide-react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { deleteBilibiliDownload } from '@/lib/api'
import { useApp } from '@/lib/app-context'
import { formatBytes, showToast } from '@/lib/platforms'
import type { BilibiliDownloadTask } from '@/lib/types'
import { cn } from '@/lib/utils'

import { matchesTaskKeyword, runBoundedQueueBatch } from './bili-helpers'
import { BiliTaskCard } from './BiliTaskCard'

const BATCH_CLEAR_CONCURRENCY = 4

export interface BiliCompletedArchiveViewProps {
  tasks: readonly BilibiliDownloadTask[]
  isViewVisible: boolean
  manualRefreshing: boolean
  onManualRefresh: () => Promise<void>
  onSilentRefresh: () => Promise<void>
  onStopPolling: () => void
}

export function BiliCompletedArchiveView({
  tasks,
  isViewVisible,
  manualRefreshing,
  onManualRefresh,
  onSilentRefresh,
  onStopPolling,
}: BiliCompletedArchiveViewProps) {
  const {
    navigate,
    biliDownloadEnabled,
    unfinishedDownloadsCount,
    apiKeyPromptOpen,
    detailModal,
    lightbox,
  } = useApp()

  const [searchQuery, setSearchQuery] = useState('')
  const [expandedWarningIds, setExpandedWarningIds] = useState<Set<string>>(
    () => new Set(),
  )
  const [busyTaskIds, setBusyTaskIds] = useState<Set<string>>(() => new Set())
  const [confirmingDeleteTaskId, setConfirmingDeleteTaskId] = useState('')
  const [confirmingBatchClear, setConfirmingBatchClear] = useState(false)
  const [clearingState, setClearingState] = useState<{
    running: boolean
    done: number
    total: number
  }>({
    running: false,
    done: 0,
    total: 0,
  })

  const batchClearBtnRef = useRef<HTMLButtonElement | null>(null)
  const batchRecordOnlyBtnRef = useRef<HTMLButtonElement | null>(null)

  const completedTasks = useMemo(
    () =>
      tasks.filter(
        (t) => String(t.status || '').toLowerCase() === 'completed',
      ),
    [tasks],
  )

  const totalOutputBytes = useMemo(
    () =>
      completedTasks.reduce(
        (acc, t) => acc + (Number(t.output_size) > 0 ? Number(t.output_size) : 0),
        0,
      ),
    [completedTasks],
  )

  const visibleTasks = useMemo(
    () => completedTasks.filter((t) => matchesTaskKeyword(t, searchQuery)),
    [completedTasks, searchQuery],
  )

  useEffect(() => {
    if (confirmingBatchClear) {
      batchRecordOnlyBtnRef.current?.focus({ preventScroll: true })
    }
  }, [confirmingBatchClear])

  // Escape cancels inline batch clear confirmation or per-card delete confirmation
  useEffect(() => {
    if (!isViewVisible) return
    if (apiKeyPromptOpen || detailModal.open || lightbox.open) return
    if (!confirmingBatchClear && !confirmingDeleteTaskId) return

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (confirmingBatchClear && !clearingState.running) {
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
        !clearingState.running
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
    busyTaskIds,
    clearingState.running,
    confirmingBatchClear,
    confirmingDeleteTaskId,
    detailModal.open,
    isViewVisible,
    lightbox.open,
  ])

  const handleDeleteSingle = async (taskId: string, deleteFiles: boolean) => {
    setBusyTaskIds((prev) => new Set(prev).add(taskId))
    try {
      const res = await deleteBilibiliDownload(taskId, deleteFiles)
      if (!res.ok) {
        showToast(res.msg || '删除任务记录失败', 'error')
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
            ? '已删除已完成记录并清理磁盘文件'
            : '已移除已完成记录'
          : '已移除已完成记录',
        'success',
      )
    } catch (err) {
      showToast(err instanceof Error ? err.message : '删除请求异常', 'error')
    } finally {
      setBusyTaskIds((prev) => {
        const next = new Set(prev)
        next.delete(taskId)
        return next
      })
      await onSilentRefresh()
    }
  }

  const handleBatchClearConfirmed = async (deleteFiles: boolean) => {
    if (clearingState.running || completedTasks.length === 0) return

    onStopPolling()
    const ids = completedTasks.map((t) => t.id).filter(Boolean)
    setBusyTaskIds((prev) => {
      const next = new Set(prev)
      for (const id of ids) next.add(id)
      return next
    })
    setClearingState({ running: true, done: 0, total: ids.length })

    try {
      const outcome = await runBoundedQueueBatch(
        ids,
        BATCH_CLEAR_CONCURRENCY,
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
        (done, total) => {
          setClearingState({ running: true, done, total })
        },
      )

      if (outcome.failCount === 0) {
        showToast(
          deleteFiles
            ? `已清空 ${outcome.okCount} 项已完成任务并清理磁盘文件`
            : `已清空 ${outcome.okCount} 项已完成记录`,
          'success',
        )
      } else {
        showToast(
          `清理已完成：成功 ${outcome.okCount}，失败 ${outcome.failCount}${outcome.lastErrMsg ? `（${outcome.lastErrMsg}）` : ''}`,
          'error',
        )
      }
    } finally {
      setBusyTaskIds((prev) => {
        const next = new Set(prev)
        for (const id of ids) next.delete(id)
        return next
      })
      setClearingState({ running: false, done: 0, total: 0 })
      setConfirmingBatchClear(false)
      await onSilentRefresh()
    }
  }

  const showBatchConfirm =
    (confirmingBatchClear && completedTasks.length > 0) || clearingState.running
  const progressLabel = `清理中 ${clearingState.done}/${clearingState.total}...`

  return (
    <div className="flex flex-col gap-4">
      {/* Archive Header & Cleanup Toolbar */}
      <div className="studio-glass-card flex flex-col gap-3 rounded-[18px] p-4">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="success">
              <CheckCircle2 className="size-3" />
              <span>已完成 {completedTasks.length} 项</span>
            </Badge>
            {totalOutputBytes > 0 && (
              <Badge variant="neutral">
                累计成品体积 {formatBytes(totalOutputBytes)}
              </Badge>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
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
              <span>刷新列表</span>
            </Button>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2.5 border-t border-[var(--border-subtle)] pt-3">
          <div className="relative min-w-[220px] flex-1 sm:max-w-[360px]">
            <Search className="pointer-events-none absolute top-1/2 left-3 size-3.75 -translate-y-1/2 text-[var(--text-muted)]" />
            <Input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              disabled={!biliDownloadEnabled}
              placeholder="搜索已完成作品标题、BV号、UP主或文件名..."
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
            {!showBatchConfirm ? (
              <Button
                ref={batchClearBtnRef}
                type="button"
                variant="destructive-ghost"
                size="sm"
                disabled={
                  !biliDownloadEnabled ||
                  clearingState.running ||
                  completedTasks.length === 0
                }
                onClick={() => setConfirmingBatchClear(true)}
              >
                <Trash2 className="size-3.5" />
                <span>清空已完成 ({completedTasks.length})</span>
              </Button>
            ) : (
              <div className="inline-flex flex-wrap items-center gap-1.5 rounded-[9px] border border-[var(--danger-border)] bg-[var(--danger-soft)] px-2.5 py-1 text-xs">
                <span className="font-semibold text-[var(--danger)]">
                  {clearingState.running
                    ? progressLabel
                    : `清空 ${completedTasks.length} 项已完成：`}
                </span>
                <Button
                  ref={batchRecordOnlyBtnRef}
                  type="button"
                  variant="secondary"
                  size="xs"
                  disabled={clearingState.running}
                  onClick={() => void handleBatchClearConfirmed(false)}
                >
                  仅删记录
                </Button>
                <Button
                  type="button"
                  variant="destructive-ghost"
                  size="xs"
                  disabled={clearingState.running}
                  onClick={() => void handleBatchClearConfirmed(true)}
                >
                  删除并清文件
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={clearingState.running}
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
      </div>

      {/* Completed Archive List or Empty State */}
      {visibleTasks.length === 0 ? (
        <div className="rounded-[20px] border border-dashed border-[var(--border-strong)] px-6 py-10 text-center">
          <p className="m-0 text-[0.98rem] font-bold">
            {completedTasks.length === 0
              ? '暂无已完成的下载归档'
              : '未找到匹配的已完成作品'}
          </p>
          <p className="mt-1.5 mb-0 text-[0.82rem] text-[var(--text-muted)]">
            {completedTasks.length === 0
              ? '任务完成混流封装后将自动归档至此处，支持一键保存成品媒体与弹幕、字幕、封面、NFO 等附属文件。'
              : '可尝试清空搜索关键词查看全部已完成任务。'}
          </p>
          <div className="mt-4 flex flex-wrap items-center justify-center gap-2.5">
            {unfinishedDownloadsCount > 0 && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => navigate('bili', 'active')}
              >
                <span>查看正在下载 ({unfinishedDownloadsCount})</span>
              </Button>
            )}
            <Button
              type="button"
              variant="primary"
              size="sm"
              onClick={() => navigate('bili', 'parser')}
            >
              <span>前往链接解析与选集</span>
              <ArrowRight className="size-3.5" />
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {visibleTasks.map((task) => (
            <BiliTaskCard
              key={task.id}
              task={task}
              variant="completed"
              isBusy={busyTaskIds.has(task.id) || clearingState.running}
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
              onRequestDeleteConfirm={(id) => setConfirmingDeleteTaskId(id)}
              onCancelDeleteConfirm={(id) =>
                setConfirmingDeleteTaskId((prev) => (prev === id ? '' : prev))
              }
              onConfirmDelete={(id, deleteFiles) =>
                void handleDeleteSingle(id, deleteFiles)
              }
            />
          ))}
        </div>
      )}
    </div>
  )
}

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Calendar,
  Check,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  ExternalLink,
  GitBranch,
  GitCommitHorizontal,
  Search,
  User,
  X,
} from 'lucide-react'

import { GitHubMarkIcon } from '@/components/icons/github-link'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { useApp } from '@/lib/app-context'
import {
  COMMIT_FILTER_TABS,
  COMMIT_LOG_ITEMS,
  COMMIT_LOG_META,
  COMMIT_TYPE_META,
  filterCommits,
  formatRelativeDateBadge,
  getCommitFilterCounts,
  groupCommitsByDate,
  type CommitFilterGroup,
  type ParsedCommitEntry,
} from '@/lib/commit-log'
import { copyTextToClipboard } from '@/lib/platforms'
import { cn } from '@/lib/utils'

const FILTER_COUNTS = getCommitFilterCounts(COMMIT_LOG_ITEMS)

interface CommitTimelineItemProps {
  commit: ParsedCommitEntry
  copiedHash: string | null
  onCopyHash: (commit: ParsedCommitEntry) => void
  onDetailsToggle: (hash: string, isOpen: boolean) => void
}

function CommitTimelineItem({
  commit,
  copiedHash,
  onCopyHash,
  onDetailsToggle,
}: CommitTimelineItemProps) {
  const typeMeta = COMMIT_TYPE_META[commit.type]
  const isCopied = copiedHash === commit.hash
  const hasDetails = commit.bodyBlocks.length > 0

  return (
    <li className="relative pl-6">
      {/* Timeline Node Dot */}
      <span
        aria-hidden="true"
        className={cn(
          'absolute top-4 left-[3px] z-1 size-2.5 rounded-full ring-4 ring-[var(--bg-surface-solid)]',
          typeMeta.dotClass,
        )}
      />

      <article className="group rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3.75 py-3 transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]">
        {/* Top Metadata & Action Row */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span
              className={cn(
                'inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-[0.68rem] leading-tight font-semibold',
                typeMeta.badgeClass,
              )}
            >
              {typeMeta.label}
            </span>

            {commit.scope && (
              <code className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[0.68rem] leading-tight text-[var(--text-secondary)]">
                {commit.scope}
              </code>
            )}

            {commit.breaking && (
              <Badge
                variant="danger"
                className="px-1.5 py-0 text-[0.64rem] leading-4"
              >
                破坏性变更
              </Badge>
            )}

            {commit.author && (
              <span className="inline-flex items-center gap-1 text-[0.72rem] text-[var(--text-muted)]">
                <User className="size-3 shrink-0 opacity-75" aria-hidden="true" />
                <span>{commit.author}</span>
              </span>
            )}

            {commit.timeLabel && (
              <time
                dateTime={commit.date}
                title={commit.fullTimeLabel || commit.date}
                className="text-[0.72rem] text-[var(--text-muted)] tabular-nums"
              >
                {commit.timeLabel}
              </time>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => onCopyHash(commit)}
              aria-label={`复制提交哈希 ${commit.shortHash}`}
              title={`点击复制完整哈希 (${commit.shortHash})`}
              className={cn(
                'inline-flex min-h-7 cursor-pointer items-center gap-1 rounded-[8px] border px-2 py-0.5 font-mono text-[0.71rem] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]',
                isCopied
                  ? 'border-[var(--success-border)] bg-[var(--success-soft)] text-[var(--success)]'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--accent-text)]',
              )}
            >
              <span>{commit.shortHash}</span>
              {isCopied ? (
                <Check className="size-3 shrink-0" aria-hidden="true" />
              ) : (
                <Copy className="size-3 shrink-0 opacity-70" aria-hidden="true" />
              )}
            </button>

            <a
              href={commit.commitUrl}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={`在 GitHub 查看提交 ${commit.shortHash}`}
              title={`在 GitHub 查看提交 ${commit.shortHash}`}
              className="inline-flex size-7 items-center justify-center rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] transition-colors outline-none hover:border-[var(--accent-border)] hover:text-[var(--accent-text)] focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]"
            >
              <ExternalLink className="size-3.5" aria-hidden="true" />
            </a>
          </div>
        </div>

        {/* Commit Headline */}
        <p className="mt-2 mb-0 text-[0.88rem] leading-snug font-semibold break-words text-[var(--text-primary)]">
          {commit.emoji && (
            <span className="mr-1.5 select-none" aria-hidden="true">
              {commit.emoji}
            </span>
          )}
          <span>{commit.summary}</span>
        </p>

        {/* Expandable Commit Body Details (native <details> for keyboard & find-in-page support) */}
        {hasDetails && (
          <details
            data-commit-details={commit.hash}
            onToggle={(e) => onDetailsToggle(commit.hash, e.currentTarget.open)}
            className="commit-details mt-2.5"
          >
            <summary className="commit-details-summary inline-flex min-h-7 cursor-pointer items-center gap-1.5 rounded-[8px] px-1.5 py-0.5 text-xs font-medium text-[var(--text-secondary)] transition-colors select-none hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--border-focus)] focus-visible:outline-none">
              <ChevronRight
                className="commit-details-chevron size-3.5 shrink-0 text-[var(--text-muted)]"
                aria-hidden="true"
              />
              <span>
                {commit.bodyBlocks.some((b) => b.kind === 'list')
                  ? `查看改动详情（${commit.detailItemCount} 项）`
                  : '查看提交说明'}
              </span>
            </summary>

            <div className="commit-details-body mt-2 space-y-2 rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.25 py-2.5 text-xs leading-relaxed text-[var(--text-secondary)]">
              {commit.bodyBlocks.map((block, idx) =>
                block.kind === 'list' ? (
                  <ul
                    key={idx}
                    className="m-0 list-disc space-y-1 pl-4 marker:text-[var(--accent-text)]"
                  >
                    {block.items.map((item, itemIdx) => (
                      <li key={itemIdx} className="break-words">
                        {item}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p key={idx} className="m-0 break-words">
                    {block.text}
                  </p>
                ),
              )}
            </div>
          </details>
        )}
      </article>
    </li>
  )
}

export function CommitLogDialog() {
  const { commitLogOpen, closeCommitLog, showToast } = useApp()
  const [activeFilter, setActiveFilter] = useState<CommitFilterGroup>('all')
  const [searchQuery, setSearchQuery] = useState('')
  const [copiedHash, setCopiedHash] = useState<string | null>(null)
  const [openDetailHashes, setOpenDetailHashes] = useState<Set<string>>(
    () => new Set(),
  )

  const listContainerRef = useRef<HTMLDivElement | null>(null)
  const copyTimerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
      }
    }
  }, [])

  const filteredCommits = useMemo(
    () => filterCommits(COMMIT_LOG_ITEMS, activeFilter, searchQuery),
    [activeFilter, searchQuery],
  )

  const dateGroups = useMemo(
    () => groupCommitsByDate(filteredCommits),
    [filteredCommits],
  )

  const expandableCommits = useMemo(
    () => filteredCommits.filter((c) => c.bodyBlocks.length > 0),
    [filteredCommits],
  )
  const expandableCount = expandableCommits.length

  const allDetailsExpanded = useMemo(
    () =>
      expandableCommits.length > 0 &&
      expandableCommits.every((c) => openDetailHashes.has(c.hash)),
    [expandableCommits, openDetailHashes],
  )

  const pruneOpenHashes = useCallback(
    (nextFilter: CommitFilterGroup, nextQuery: string) => {
      const nextVisible = new Set(
        filterCommits(COMMIT_LOG_ITEMS, nextFilter, nextQuery).map(
          (c) => c.hash,
        ),
      )
      setOpenDetailHashes((prev) => {
        if (prev.size === 0) return prev
        const pruned = new Set<string>()
        for (const h of prev) {
          if (nextVisible.has(h)) {
            pruned.add(h)
          }
        }
        return pruned.size === prev.size ? prev : pruned
      })
    },
    [],
  )

  const handleFilterChange = (nextFilter: CommitFilterGroup) => {
    setActiveFilter(nextFilter)
    pruneOpenHashes(nextFilter, searchQuery)
  }

  const handleSearchChange = (nextQuery: string) => {
    setSearchQuery(nextQuery)
    pruneOpenHashes(activeFilter, nextQuery)
  }

  const handleDetailsToggle = useCallback((hash: string, isOpen: boolean) => {
    setOpenDetailHashes((prev) => {
      const has = prev.has(hash)
      if (isOpen === has) return prev
      const next = new Set(prev)
      if (isOpen) {
        next.add(hash)
      } else {
        next.delete(hash)
      }
      return next
    })
  }, [])

  const handleToggleAllDetails = () => {
    const container = listContainerRef.current
    if (!container) return
    const nodes = container.querySelectorAll<HTMLDetailsElement>(
      'details[data-commit-details]',
    )
    if (nodes.length === 0) return
    const nextOpen = !allDetailsExpanded
    const nextHashes = new Set<string>()
    for (const node of nodes) {
      node.open = nextOpen
      const h = node.dataset.commitDetails
      if (nextOpen && h) {
        nextHashes.add(h)
      }
    }
    setOpenDetailHashes(nextHashes)
  }

  const handleCopyHash = useCallback(
    async (commit: ParsedCommitEntry) => {
      const ok = await copyTextToClipboard(commit.shortHash)
      if (ok) {
        setCopiedHash(commit.hash)
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current)
        }
        copyTimerRef.current = window.setTimeout(() => {
          setCopiedHash(null)
        }, 1600)
        showToast(`已复制提交哈希 ${commit.shortHash}`, 'success')
      } else {
        showToast('剪贴板写入失败，请手动复制', 'warning')
      }
    },
    [showToast],
  )

  const handleResetFilters = () => {
    setActiveFilter('all')
    setSearchQuery('')
    pruneOpenHashes('all', '')
  }

  const hasActiveFilter = activeFilter !== 'all' || searchQuery.trim() !== ''
  const latestCommit = COMMIT_LOG_META.latestCommit

  return (
    <Dialog
      open={commitLogOpen}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          setOpenDetailHashes(new Set())
          closeCommitLog()
        }
      }}
    >
      <DialogContent className="flex max-h-[88vh] w-full max-w-[calc(100%-1.5rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-3xl">
        {/* Header */}
        <DialogHeader className="border-b border-[var(--border-subtle)] px-5 py-4 pr-12">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex min-w-0 items-start gap-3">
              <span
                aria-hidden="true"
                className="bg-gradient-brand grid size-9.5 shrink-0 place-items-center rounded-[11px] text-white shadow-[0_8px_18px_-8px_var(--accent-glow)]"
              >
                <GitCommitHorizontal className="size-4.5" />
              </span>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <DialogTitle className="text-[1.06rem]">
                    Commit 更新记录
                  </DialogTitle>
                  <Badge variant="accent" className="tabular-nums">
                    共 {COMMIT_LOG_META.totalCount} 次提交
                  </Badge>
                  {latestCommit && (
                    <code className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2 py-0.5 font-mono text-[0.7rem] text-[var(--text-secondary)]">
                      HEAD {latestCommit.shortHash}
                    </code>
                  )}
                </div>
                <DialogDescription className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
                  <span>构建期内置 Git 提交日志</span>
                  {COMMIT_LOG_META.branch && (
                    <span className="inline-flex items-center gap-1 font-mono text-[0.71rem] text-[var(--text-secondary)]">
                      <GitBranch className="size-3" aria-hidden="true" />
                      <span>{COMMIT_LOG_META.branch}</span>
                    </span>
                  )}
                  {latestCommit?.fullTimeLabel && (
                    <span className="tabular-nums">
                      最近更新 {latestCommit.dateKey} {latestCommit.timeLabel}
                    </span>
                  )}
                </DialogDescription>
              </div>
            </div>

            <Button asChild variant="subtle" size="xs" className="shrink-0">
              <a
                href={COMMIT_LOG_META.historyUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                <GitHubMarkIcon className="size-3.5" />
                <span>GitHub 完整历史</span>
                <ExternalLink className="size-3 opacity-75" aria-hidden="true" />
              </a>
            </Button>
          </div>
        </DialogHeader>

        {/* Search & Category Filter Toolbar */}
        {COMMIT_LOG_ITEMS.length > 0 && (
          <div className="flex flex-col gap-2.5 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-5 py-3">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-[200px] flex-1">
                <label htmlFor="commit-log-search" className="sr-only">
                  搜索 Commit 更新记录
                </label>
                <Search
                  aria-hidden="true"
                  className="pointer-events-none absolute top-1/2 left-3 size-3.75 -translate-y-1/2 text-[var(--text-muted)]"
                />
                <Input
                  id="commit-log-search"
                  type="search"
                  value={searchQuery}
                  onChange={(e) => handleSearchChange(e.target.value)}
                  placeholder="搜索标题、改动详情、模块范围、作者或哈希…"
                  autoComplete="off"
                  spellCheck={false}
                  className="h-8.5 pr-8 pl-8.5 text-xs [&::-webkit-search-cancel-button]:appearance-none [&::-webkit-search-decoration]:appearance-none"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => handleSearchChange('')}
                    aria-label="清空搜索关键词"
                    className="absolute top-1/2 right-1.5 inline-flex size-6 -translate-y-1/2 cursor-pointer items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--border-focus)] focus-visible:outline-none"
                  >
                    <X className="size-3.5" aria-hidden="true" />
                  </button>
                )}
              </div>

              {expandableCount > 0 && (
                <Button
                  type="button"
                  variant="subtle"
                  size="xs"
                  aria-expanded={allDetailsExpanded}
                  onClick={handleToggleAllDetails}
                  className="h-8.5 shrink-0"
                >
                  {allDetailsExpanded ? (
                    <>
                      <ChevronsDownUp className="size-3.5" aria-hidden="true" />
                      <span>收起全部详情</span>
                    </>
                  ) : (
                    <>
                      <ChevronsUpDown className="size-3.5" aria-hidden="true" />
                      <span>展开全部详情</span>
                    </>
                  )}
                </Button>
              )}
            </div>

            <div
              role="group"
              aria-label="按提交类型筛选"
              className="flex flex-wrap items-center gap-1.5"
            >
              {COMMIT_FILTER_TABS.map((tab) => {
                const count = FILTER_COUNTS[tab.id]
                const isSelected = activeFilter === tab.id
                return (
                  <button
                    key={tab.id}
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() => handleFilterChange(tab.id)}
                    className={cn(
                      'inline-flex min-h-7 cursor-pointer items-center gap-1.5 rounded-full border px-2.75 py-0.5 text-xs font-semibold transition-all outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]',
                      isSelected
                        ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]',
                    )}
                  >
                    <span>{tab.label}</span>
                    <span
                      className={cn(
                        'rounded-full px-1.5 py-px text-[0.65rem] leading-tight tabular-nums',
                        isSelected
                          ? 'bg-[var(--accent)]/20 text-[var(--accent-text)]'
                          : 'bg-[var(--bg-subtle)] text-[var(--text-muted)]',
                      )}
                    >
                      {count}
                    </span>
                  </button>
                )
              })}
            </div>
          </div>
        )}

        {/* Scrollable Commit Timeline Body */}
        <div
          ref={listContainerRef}
          className="flex-1 overflow-y-auto overscroll-contain px-5 py-4.5"
        >
          {COMMIT_LOG_ITEMS.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-3 rounded-[16px] border border-dashed border-[var(--border-strong)] bg-[var(--bg-subtle)] px-6 py-12 text-center">
              <span className="grid size-11 place-items-center rounded-[14px] bg-[var(--accent-soft)] text-[var(--accent-text)]">
                <GitCommitHorizontal className="size-5" aria-hidden="true" />
              </span>
              <div className="space-y-1">
                <p className="m-0 text-sm font-semibold text-[var(--text-primary)]">
                  当前构建未包含本地 Git 提交记录
                </p>
                <p className="m-0 text-xs text-[var(--text-muted)]">
                  可直接访问 GitHub 仓库查看完整提交与版本迭代历史。
                </p>
              </div>
              <Button asChild variant="secondary" size="sm">
                <a
                  href={COMMIT_LOG_META.historyUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <GitHubMarkIcon className="size-3.5" />
                  <span>前往 GitHub 查看提交记录</span>
                  <ExternalLink className="size-3.5" aria-hidden="true" />
                </a>
              </Button>
            </div>
          ) : dateGroups.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-3 rounded-[16px] border border-dashed border-[var(--border-strong)] bg-[var(--bg-subtle)] px-6 py-10 text-center">
              <p className="m-0 text-sm font-semibold text-[var(--text-primary)]">
                未找到匹配的 Commit 记录
              </p>
              <p className="m-0 text-xs text-[var(--text-muted)]">
                请尝试更换关键词，或切换回“全部”分类查看完整历史。
              </p>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={handleResetFilters}
              >
                重置筛选条件
              </Button>
            </div>
          ) : (
            <div className="flex flex-col gap-5">
              {dateGroups.map((group) => {
                const relBadge = formatRelativeDateBadge(group.dateKey)
                return (
                  <div key={group.dateKey} className="flex flex-col gap-2.5">
                    {/* Date Group Header */}
                    <div className="flex items-center gap-2">
                      <Calendar
                        className="size-3.5 shrink-0 text-[var(--accent-text)]"
                        aria-hidden="true"
                      />
                      <h3 className="m-0 text-xs font-bold tracking-wide text-[var(--text-primary)] tabular-nums">
                        {group.dateKey}
                      </h3>
                      {relBadge && (
                        <span className="rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] px-1.75 py-px text-[0.65rem] font-semibold text-[var(--accent-text)]">
                          {relBadge}
                        </span>
                      )}
                      <span className="text-[0.7rem] text-[var(--text-muted)] tabular-nums">
                        {group.commits.length} 条提交
                      </span>
                      <span
                        aria-hidden="true"
                        className="h-px flex-1 bg-[var(--border-subtle)]"
                      />
                    </div>

                    {/* Vertical Timeline List */}
                    <ol
                      role="list"
                      className="relative m-0 flex list-none flex-col gap-2.5 p-0 before:pointer-events-none before:absolute before:top-4 before:bottom-4 before:left-[7px] before:w-px before:bg-[var(--border-strong)]"
                    >
                      {group.commits.map((commit) => (
                        <CommitTimelineItem
                          key={commit.hash}
                          commit={commit}
                          copiedHash={copiedHash}
                          onCopyHash={(c) => void handleCopyHash(c)}
                          onDetailsToggle={handleDetailsToggle}
                        />
                      ))}
                    </ol>
                  </div>
                )
              })}
            </div>
          )}
        </div>

        {/* Footer Status Bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-5 py-2.75 text-xs text-[var(--text-muted)]">
          <span aria-live="polite" className="tabular-nums">
            {hasActiveFilter
              ? `已筛选显示 ${filteredCommits.length} / ${COMMIT_LOG_META.includedCount} 条提交`
              : COMMIT_LOG_META.totalCount > COMMIT_LOG_META.includedCount
                ? `已展示最近 ${COMMIT_LOG_META.includedCount} 条（仓库累计 ${COMMIT_LOG_META.totalCount} 条）`
                : `共 ${COMMIT_LOG_META.includedCount} 条提交记录`}
          </span>

          <div className="flex items-center gap-2">
            {hasActiveFilter && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={handleResetFilters}
              >
                清空筛选
              </Button>
            )}
            <Button
              type="button"
              variant="secondary"
              size="xs"
              onClick={closeCommitLog}
            >
              关闭
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}

import { useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react'
import {
  CheckSquare,
  ChevronDown,
  Eye,
  Filter,
  Loader2,
  Lock,
  Search,
  SlidersHorizontal,
  Square,
  StopCircle,
  X,
} from 'lucide-react'

import { QRPlatformLogo } from '@/components/icons/qr-platform-logos'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { buildProxyUrl, isSafeHttpUrl, parseBilibili } from '@/lib/api'
import { useApp } from '@/lib/app-context'
import { getBilibiliContentTypeLabel, showToast } from '@/lib/platforms'
import { cn } from '@/lib/utils'

import {
  formatTotalDurationHMS,
  parseEpisodeRangeExpression,
  type ParsedEpisodeRow,
  type ParsedWorkGroup,
} from './bili-helpers'

export interface BiliEpisodeTableProps {
  workGroups: readonly ParsedWorkGroup[]
  selectedUids: ReadonlySet<string>
  onChangeSelectedUids: (next: Set<string>) => void
  onLoadNextPage: (groupId: string) => Promise<boolean>
  onRemoveGroup: (groupId: string) => void
  onOpenOptionsDialog: () => void
}

const MAX_CONTINUOUS_PAGES = 50

function isVipBadgeText(badge: string): boolean {
  return /会员|付费|专享|抢先/.test(badge)
}

export function BiliEpisodeTable({
  workGroups,
  selectedUids,
  onChangeSelectedUids,
  onLoadNextPage,
  onRemoveGroup,
  onOpenOptionsDialog,
}: BiliEpisodeTableProps) {
  const { openWorkDetail, openAuthForPlatform } = useApp()

  const [activeGroupFilter, setActiveGroupFilter] = useState<string>('all')
  const [activeSectionFilter, setActiveSectionFilter] = useState<string>('all')
  const [searchQuery, setSearchQuery] = useState('')
  const [rangeExpr, setRangeExpr] = useState('')
  const [failedCovers, setFailedCovers] = useState<Record<string, string>>({})
  const [previewingUid, setPreviewingUid] = useState<string>('')
  const [loadingPageGroupId, setLoadingPageGroupId] = useState<string>('')
  const [continuousLoadingGroupId, setContinuousLoadingGroupId] =
    useState<string>('')

  const stopContinuousRef = useRef(false)
  const lastClickedVisibleIndexRef = useRef<number>(-1)

  const effectiveGroupId = useMemo(() => {
    if (
      activeGroupFilter !== 'all' &&
      workGroups.some((g) => g.id === activeGroupFilter)
    ) {
      return activeGroupFilter
    }
    return 'all'
  }, [activeGroupFilter, workGroups])

  const scopedGroups = useMemo(
    () =>
      effectiveGroupId === 'all'
        ? workGroups
        : workGroups.filter((g) => g.id === effectiveGroupId),
    [effectiveGroupId, workGroups],
  )

  const allEpisodes = useMemo(
    () => workGroups.flatMap((g) => g.episodes),
    [workGroups],
  )

  const scopedEpisodes = useMemo(
    () => scopedGroups.flatMap((g) => g.episodes),
    [scopedGroups],
  )

  // Distinct non-empty sections in current scope (e.g. 正片 / PV / 花絮)
  const sectionCounts = useMemo(() => {
    const map = new Map<string, number>()
    for (const ep of scopedEpisodes) {
      if (ep.section) {
        map.set(ep.section, (map.get(ep.section) || 0) + 1)
      }
    }
    return [...map.entries()]
  }, [scopedEpisodes])

  const effectiveSection = useMemo(() => {
    if (
      activeSectionFilter !== 'all' &&
      sectionCounts.some(([sec]) => sec === activeSectionFilter)
    ) {
      return activeSectionFilter
    }
    return 'all'
  }, [activeSectionFilter, sectionCounts])

  // Filtered visible episodes with 1-based global row numbers when multi-group
  const visibleEpisodes = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    return scopedEpisodes.filter((ep) => {
      if (effectiveSection !== 'all' && ep.section !== effectiveSection) {
        return false
      }
      if (!q) return true
      const haystack = [
        `#${ep.index}`,
        `p${ep.page}`,
        ep.title,
        ep.part,
        ep.section,
        ep.bvid,
        ep.epId ? `ep${ep.epId}` : '',
        ep.author,
        ep.groupTitle,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
      return haystack.includes(q)
    })
  }, [effectiveSection, scopedEpisodes, searchQuery])

  // Selection aggregates
  const selectedEpisodes = useMemo(
    () => allEpisodes.filter((ep) => selectedUids.has(ep.uid)),
    [allEpisodes, selectedUids],
  )

  const totalSelectedDuration = useMemo(
    () =>
      selectedEpisodes.reduce(
        (sum, ep) => sum + (Number(ep.durationSec) || 0),
        0,
      ),
    [selectedEpisodes],
  )

  const visibleSelectedCount = useMemo(
    () => visibleEpisodes.filter((ep) => selectedUids.has(ep.uid)).length,
    [selectedUids, visibleEpisodes],
  )

  const allVisibleSelected =
    visibleEpisodes.length > 0 &&
    visibleSelectedCount === visibleEpisodes.length
  const someVisibleSelected =
    visibleSelectedCount > 0 && !allVisibleSelected

  // ==================== Selection Actions ====================

  const handleSelectAllVisible = () => {
    const next = new Set(selectedUids)
    for (const ep of visibleEpisodes) {
      next.add(ep.uid)
    }
    onChangeSelectedUids(next)
  }

  const handleDeselectAllVisible = () => {
    const next = new Set(selectedUids)
    for (const ep of visibleEpisodes) {
      next.delete(ep.uid)
    }
    onChangeSelectedUids(next)
  }

  const handleInvertVisible = () => {
    const next = new Set(selectedUids)
    for (const ep of visibleEpisodes) {
      if (next.has(ep.uid)) next.delete(ep.uid)
      else next.add(ep.uid)
    }
    onChangeSelectedUids(next)
  }

  const handleClearAllSelection = () => {
    onChangeSelectedUids(new Set())
  }

  const handleApplyRange = () => {
    if (!rangeExpr.trim()) {
      showToast('请先输入分集区间，例如 1-12, 15, 20-24', 'info')
      return
    }
    const maxIdx = scopedEpisodes.reduce(
      (max, ep) => Math.max(max, ep.index),
      scopedEpisodes.length,
    )
    const matchedIndices = parseEpisodeRangeExpression(rangeExpr, maxIdx)
    if (matchedIndices.size === 0) {
      showToast(`未匹配到有效分集序号（当前范围 1-${maxIdx}）`, 'warning')
      return
    }

    const next = new Set(selectedUids)
    let hitCount = 0
    for (const ep of scopedEpisodes) {
      if (matchedIndices.has(ep.index)) {
        next.add(ep.uid)
        hitCount++
      }
    }
    onChangeSelectedUids(next)
    showToast(`已按区间勾选 ${hitCount} 个分集`, 'success')
  }

  const handleRangeInputKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      handleApplyRange()
    }
  }

  const handleToggleEpisodeRow = (
    ep: ParsedEpisodeRow,
    visibleIdx: number,
    shiftKey: boolean,
  ) => {
    const next = new Set(selectedUids)
    const willCheck = !next.has(ep.uid)

    if (
      shiftKey &&
      lastClickedVisibleIndexRef.current >= 0 &&
      lastClickedVisibleIndexRef.current < visibleEpisodes.length
    ) {
      const lo = Math.min(lastClickedVisibleIndexRef.current, visibleIdx)
      const hi = Math.max(lastClickedVisibleIndexRef.current, visibleIdx)
      for (let i = lo; i <= hi; i++) {
        const row = visibleEpisodes[i]
        if (!row) continue
        if (willCheck) next.add(row.uid)
        else next.delete(row.uid)
      }
    } else if (willCheck) {
      next.add(ep.uid)
    } else {
      next.delete(ep.uid)
    }

    lastClickedVisibleIndexRef.current = visibleIdx
    onChangeSelectedUids(next)
  }

  // ==================== Online Preview (Never Auto-Downloads) ====================

  const handlePreviewEpisode = async (
    e: MouseEvent<HTMLButtonElement>,
    ep: ParsedEpisodeRow,
  ) => {
    e.stopPropagation()
    if (previewingUid) return

    const parentGroup = workGroups.find((g) => g.id === ep.groupId)
    // Reuse seedMedia immediately when single-episode or matching bvid/ep_id/page
    if (parentGroup) {
      const seedExtra = parentGroup.seedMedia.extra || {}
      const matchesSeed =
        parentGroup.episodes.length === 1 ||
        (ep.epId && String(seedExtra.ep_id || '') === ep.epId) ||
        (ep.bvid &&
          String(seedExtra.bvid || '') === ep.bvid &&
          ep.page === (Number(seedExtra.page) || 1))

      if (matchesSeed && parentGroup.seedMedia.url) {
        openWorkDetail(parentGroup.seedMedia, {
          platform: 'bilibili',
          sourceUrl: ep.canonicalUrl,
          rawResponse: parentGroup.rawResponse,
          previewOnly: true,
        })
        return
      }
    }

    setPreviewingUid(ep.uid)
    try {
      const res = await parseBilibili({ url: ep.canonicalUrl })
      if (!res.ok) {
        showToast(res.msg || '分集在线预览解析失败', 'error')
        return
      }
      openWorkDetail(res.data, {
        platform: 'bilibili',
        sourceUrl: ep.canonicalUrl,
        rawResponse: res.raw,
        previewOnly: true,
      })
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : '分集在线预览请求异常',
        'error',
      )
    } finally {
      setPreviewingUid('')
    }
  }

  // ==================== Collection `pn`/`ps` Pagination ====================

  const handleSingleLoadMore = async (groupId: string) => {
    if (loadingPageGroupId || continuousLoadingGroupId) return
    setLoadingPageGroupId(groupId)
    try {
      await onLoadNextPage(groupId)
    } finally {
      setLoadingPageGroupId('')
    }
  }

  const handleContinuousLoadRemaining = async (groupId: string) => {
    if (loadingPageGroupId || continuousLoadingGroupId) return
    stopContinuousRef.current = false
    setContinuousLoadingGroupId(groupId)
    try {
      for (let step = 0; step < MAX_CONTINUOUS_PAGES; step++) {
        if (stopContinuousRef.current) break
        const stillHasMore = await onLoadNextPage(groupId)
        if (!stillHasMore) break
      }
    } finally {
      setContinuousLoadingGroupId('')
      stopContinuousRef.current = false
    }
  }

  const primaryBannerGroup =
    scopedGroups.length === 1 ? scopedGroups[0] : workGroups[0]
  const paginatedGroups = scopedGroups.filter((g) => g.hasMore)
  const anyVipRequired = scopedGroups.some((g) => g.isVipRequired)

  return (
    <div className="flex flex-col gap-4">
      {/* Multi-Work Group Switcher Pills (when >1 links were batch-parsed) */}
      {workGroups.length > 1 && (
        <div className="flex flex-wrap items-center gap-1.5 rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2.5">
          <span className="mr-1 text-xs font-semibold text-[var(--text-muted)]">
            已解析作品组:
          </span>
          <button
            type="button"
            onClick={() => setActiveGroupFilter('all')}
            className={cn(
              'inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.75 py-1 text-xs font-semibold transition-colors',
              effectiveGroupId === 'all'
                ? 'border-[#fb7299]/50 bg-[#fb7299]/12 text-[#fb7299]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
            )}
          >
            <span>全部作品 ({allEpisodes.length} 集)</span>
          </button>

          {workGroups.map((g) => {
            const active = effectiveGroupId === g.id
            return (
              <div
                key={g.id}
                className={cn(
                  'inline-flex items-center gap-1 rounded-full border py-0.75 pr-1.5 pl-2.75 text-xs transition-colors',
                  active
                    ? 'border-[#fb7299]/50 bg-[#fb7299]/12 text-[#fb7299]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-secondary)]',
                )}
              >
                <button
                  type="button"
                  onClick={() => setActiveGroupFilter(g.id)}
                  className="max-w-[200px] cursor-pointer truncate font-semibold"
                >
                  {g.title} ({g.episodes.length})
                </button>
                <button
                  type="button"
                  aria-label={`移除 ${g.title}`}
                  onClick={() => onRemoveGroup(g.id)}
                  className="grid size-4.5 cursor-pointer place-items-center rounded-full text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--danger)]"
                >
                  <X className="size-3" />
                </button>
              </div>
            )
          })}
        </div>
      )}

      {/* Work / Collection Metadata Banner */}
      {primaryBannerGroup && (
        <Card className="flex flex-col gap-3.5 p-4">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-[144px_minmax(0,1fr)]">
            {(() => {
              const proxyCover = isSafeHttpUrl(primaryBannerGroup.cover)
                ? buildProxyUrl(primaryBannerGroup.cover, {
                    platform: 'bilibili',
                    mediaType: 'image',
                  })
                : ''
              const showImg =
                Boolean(proxyCover) &&
                failedCovers[primaryBannerGroup.id] !== proxyCover

              return (
                <div className="relative aspect-[16/10] w-full max-w-[220px] overflow-hidden rounded-[11px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] sm:max-w-none">
                  {showImg ? (
                    <img
                      src={proxyCover}
                      alt=""
                      loading="lazy"
                      onError={() =>
                        setFailedCovers((prev) => ({
                          ...prev,
                          [primaryBannerGroup.id]: proxyCover,
                        }))
                      }
                      className="block size-full object-cover"
                    />
                  ) : (
                    <div className="plat-avatar-bilibili flex size-full items-center justify-center text-2xl font-extrabold text-white">
                      B
                    </div>
                  )}
                </div>
              )
            })()}

            <div className="flex min-w-0 flex-col justify-between gap-2">
              <div>
                <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
                  <Badge variant="bili">
                    {getBilibiliContentTypeLabel(
                      primaryBannerGroup.contentType,
                    ) || 'B站'}
                  </Badge>
                  {primaryBannerGroup.author && (
                    <Badge variant="neutral">
                      UP: {primaryBannerGroup.author}
                    </Badge>
                  )}
                  <Badge variant="accent">
                    {workGroups.length > 1 && effectiveGroupId === 'all'
                      ? `共 ${workGroups.length} 部作品 · 已展开 ${allEpisodes.length} 集`
                      : primaryBannerGroup.hasMore
                        ? `已加载 ${primaryBannerGroup.episodes.length} / 共 ${primaryBannerGroup.totalCount} 集`
                        : `共 ${primaryBannerGroup.episodes.length} 集`}
                  </Badge>
                  {primaryBannerGroup.bvid && (
                    <Badge variant="neutral" className="font-mono">
                      {primaryBannerGroup.bvid}
                    </Badge>
                  )}
                </div>

                <h2 className="m-0 line-clamp-2 text-[1.02rem] leading-snug font-bold text-[var(--text-primary)]">
                  {workGroups.length > 1 && effectiveGroupId === 'all'
                    ? `${primaryBannerGroup.title} 等 ${workGroups.length} 个解析目标`
                    : primaryBannerGroup.title}
                </h2>

                {primaryBannerGroup.description && (
                  <p className="mt-1 mb-0 line-clamp-2 text-xs leading-relaxed text-[var(--text-secondary)]">
                    {primaryBannerGroup.description}
                  </p>
                )}
              </div>

              {anyVipRequired && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-[10px] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3 py-1.75 text-xs">
                  <span className="inline-flex items-center gap-1.5 font-medium text-[var(--warning)]">
                    <Lock className="size-3.5 shrink-0" />
                    <span>
                      检测到高码率 / 会员专享画质或受限分集，建议确保已登录大会员账号后再排入队列
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      openAuthForPlatform('bilibili', {
                        returnRoute: { view: 'bili', sub: 'parser' },
                        autoStartQR: true,
                      })
                    }
                    className="inline-flex cursor-pointer items-center gap-1.25 font-bold text-[var(--warning)] underline-offset-2 hover:underline"
                  >
                    <QRPlatformLogo
                      platform="bilibili"
                      size="xs"
                      className="size-3.75 rounded-[4px]"
                    />
                    <span>扫码登录解锁 →</span>
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* Collection Pagination Bar (`pn`/`ps` for favlist / space / season / series) */}
          {paginatedGroups.map((pgGroup) => {
            const isLoadingOne = loadingPageGroupId === pgGroup.id
            const isLoadingAll = continuousLoadingGroupId === pgGroup.id
            return (
              <div
                key={pgGroup.id}
                className="flex flex-wrap items-center justify-between gap-2.5 rounded-[11px] border border-[var(--accent-border)] bg-[var(--accent-soft)]/55 px-3.5 py-2 text-xs"
              >
                <span className="font-medium text-[var(--text-primary)]">
                  <strong>{pgGroup.title}</strong>：当前已加载{' '}
                  <strong className="text-[var(--accent-text)] tabular-nums">
                    {pgGroup.episodes.length}
                  </strong>{' '}
                  / {pgGroup.totalCount || '?'} 项（第 {pgGroup.currentPage} 页）
                </span>

                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="secondary"
                    size="xs"
                    disabled={isLoadingOne || isLoadingAll}
                    onClick={() => void handleSingleLoadMore(pgGroup.id)}
                  >
                    {isLoadingOne ? (
                      <Loader2 className="size-3.5 animate-spin" />
                    ) : (
                      <ChevronDown className="size-3.5" />
                    )}
                    <span>加载下一页</span>
                  </Button>

                  {!isLoadingAll ? (
                    <Button
                      type="button"
                      variant="primary"
                      size="xs"
                      disabled={isLoadingOne}
                      onClick={() =>
                        void handleContinuousLoadRemaining(pgGroup.id)
                      }
                    >
                      <span>连续加载全部剩余</span>
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      variant="destructive-ghost"
                      size="xs"
                      onClick={() => {
                        stopContinuousRef.current = true
                      }}
                    >
                      <StopCircle className="size-3.5" />
                      <span>停止连续加载</span>
                    </Button>
                  )}
                </div>
              </div>
            )
          })}
        </Card>
      )}

      {/* Selection, Range & Search Toolbar */}
      <div className="studio-glass-card flex flex-col gap-3 rounded-[18px] p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          {/* Quick Selection Buttons */}
          <div className="flex flex-wrap items-center gap-1.75">
            <Button
              type="button"
              variant="secondary"
              size="xs"
              onClick={handleSelectAllVisible}
              disabled={visibleEpisodes.length === 0}
            >
              <CheckSquare className="size-3.5" />
              <span>全选当前可见 ({visibleEpisodes.length})</span>
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="xs"
              onClick={handleInvertVisible}
              disabled={visibleEpisodes.length === 0}
            >
              <span>反选</span>
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={handleClearAllSelection}
              disabled={selectedUids.size === 0}
            >
              <Square className="size-3.5" />
              <span>清空</span>
            </Button>
          </div>

          {/* Range Selector (`1-12, 15, 20-24`) */}
          <div className="flex flex-wrap items-center gap-1.5">
            <Input
              type="text"
              value={rangeExpr}
              onChange={(e) => setRangeExpr(e.target.value)}
              onKeyDown={handleRangeInputKeyDown}
              placeholder="区间勾选: 如 1-12, 15, 20-24"
              aria-label="分集区间勾选表达式"
              className="h-7.5 w-[205px] px-2.5 font-mono text-xs"
            />
            <Button
              type="button"
              variant="secondary"
              size="xs"
              onClick={handleApplyRange}
            >
              应用区间
            </Button>
          </div>

          {/* Keyword Search */}
          <div className="relative min-w-[200px] flex-1 sm:max-w-[280px]">
            <Search className="pointer-events-none absolute top-1/2 left-2.75 size-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
            <Input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="搜索集号、标题、BV/ep号..."
              className="h-7.5 pr-7 pl-8 text-xs"
            />
            {searchQuery && (
              <button
                type="button"
                aria-label="清空搜索"
                onClick={() => setSearchQuery('')}
                className="absolute top-1/2 right-2 grid size-4.5 -translate-y-1/2 cursor-pointer place-items-center rounded text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                <X className="size-3" />
              </button>
            )}
          </div>
        </div>

        {/* Section Filter Pills (`正片` / `PV` / `花絮`) when multiple sections exist */}
        {sectionCounts.length > 1 && (
          <div className="flex flex-wrap items-center gap-1.5 border-t border-[var(--border-subtle)] pt-2.5">
            <span className="inline-flex items-center gap-1 text-xs font-semibold text-[var(--text-muted)]">
              <Filter className="size-3" />
              <span>分区筛选:</span>
            </span>
            <button
              type="button"
              onClick={() => setActiveSectionFilter('all')}
              className={cn(
                'cursor-pointer rounded-full border px-2.5 py-0.5 text-xs font-semibold transition-colors',
                effectiveSection === 'all'
                  ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
              )}
            >
              全部分区 ({scopedEpisodes.length})
            </button>
            {sectionCounts.map(([sec, cnt]) => {
              const active = effectiveSection === sec
              return (
                <button
                  key={sec}
                  type="button"
                  onClick={() => setActiveSectionFilter(sec)}
                  className={cn(
                    'cursor-pointer rounded-full border px-2.5 py-0.5 text-xs font-semibold transition-colors',
                    active
                      ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                  )}
                >
                  {sec} ({cnt})
                </button>
              )
            })}
          </div>
        )}
      </div>

      {/* Structured Bilibili Episode Table */}
      <div className="studio-glass-card overflow-hidden rounded-[18px]">
        <div className="max-h-[540px] overflow-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead className="sticky top-0 z-10 border-b border-[var(--border-subtle)] bg-[var(--bg-surface-solid)] text-[var(--text-muted)]">
              <tr>
                <th className="w-11 px-3.5 py-2.75">
                  <Checkbox
                    aria-label="全选或取消全选当前可见分集"
                    checked={
                      allVisibleSelected
                        ? true
                        : someVisibleSelected
                          ? 'indeterminate'
                          : false
                    }
                    onCheckedChange={(checked) => {
                      if (checked === true) handleSelectAllVisible()
                      else handleDeselectAllVisible()
                    }}
                  />
                </th>
                <th className="w-20 px-2.5 py-2.75 font-semibold">序号</th>
                <th className="px-3 py-2.75 font-semibold">分集标题</th>
                <th className="hidden w-28 px-2.5 py-2.75 font-semibold sm:table-cell">
                  分区 / 类型
                </th>
                <th className="hidden w-24 px-2.5 py-2.75 font-semibold md:table-cell">
                  备注 / 角标
                </th>
                <th className="w-22 px-2.5 py-2.75 text-right font-semibold">
                  时长
                </th>
                <th className="w-24 px-3.5 py-2.75 text-right font-semibold">
                  操作
                </th>
              </tr>
            </thead>

            <tbody className="divide-y divide-[var(--border-subtle)]">
              {visibleEpisodes.length === 0 ? (
                <tr>
                  <td
                    colSpan={7}
                    className="px-4 py-10 text-center text-sm text-[var(--text-muted)]"
                  >
                    未找到匹配当前筛选条件的分集记录
                  </td>
                </tr>
              ) : (
                visibleEpisodes.map((ep, visibleIdx) => {
                  const checked = selectedUids.has(ep.uid)
                  const isPreviewLoading = previewingUid === ep.uid
                  const primaryTitle =
                    ep.part && ep.part !== ep.title ? ep.part : ep.title
                  const secondaryTitle =
                    workGroups.length > 1
                      ? ep.groupTitle
                      : ep.part && ep.part !== ep.title
                        ? ep.title
                        : ''
                  const idCode = ep.epId
                    ? `ep${ep.epId}`
                    : ep.bvid || (ep.aid ? `av${ep.aid}` : '')

                  return (
                    <tr
                      key={ep.uid}
                      onClick={(e) =>
                        handleToggleEpisodeRow(ep, visibleIdx, e.shiftKey)
                      }
                      className={cn(
                        'cursor-pointer transition-colors select-none',
                        checked
                          ? 'bg-[#fb7299]/9 hover:bg-[#fb7299]/14'
                          : 'hover:bg-[var(--bg-hover)]',
                      )}
                    >
                      <td
                        className="px-3.5 py-2.5"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <Checkbox
                          checked={checked}
                          aria-label={`选择第 ${ep.index} 集 ${primaryTitle}`}
                          onClick={(e) => {
                            e.stopPropagation()
                            handleToggleEpisodeRow(
                              ep,
                              visibleIdx,
                              e.shiftKey,
                            )
                          }}
                        />
                      </td>

                      <td className="px-2.5 py-2.5 font-mono font-semibold whitespace-nowrap text-[var(--text-secondary)] tabular-nums">
                        <span>#{ep.index}</span>
                        {ep.contentType === 'ugc' && ep.totalPages > 1 && (
                          <span className="ml-1 rounded bg-[var(--bg-subtle)] px-1 py-0.5 text-[0.66rem] text-[var(--text-muted)]">
                            P{ep.page}
                          </span>
                        )}
                      </td>

                      <td className="max-w-[380px] px-3 py-2.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="line-clamp-1 font-semibold text-[var(--text-primary)]">
                            {primaryTitle}
                          </span>
                          {idCode && (
                            <code className="shrink-0 rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-1.25 py-0 text-[0.67rem] text-[var(--text-muted)]">
                              {idCode}
                            </code>
                          )}
                        </div>
                        {secondaryTitle && (
                          <div className="mt-0.5 line-clamp-1 text-[0.7rem] text-[var(--text-muted)]">
                            {secondaryTitle}
                          </div>
                        )}
                      </td>

                      <td className="hidden px-2.5 py-2.5 whitespace-nowrap sm:table-cell">
                        <Badge
                          variant="neutral"
                          className="px-2 py-0 text-[0.68rem]"
                        >
                          {ep.section ||
                            getBilibiliContentTypeLabel(ep.contentType) ||
                            '视频'}
                        </Badge>
                      </td>

                      <td className="hidden px-2.5 py-2.5 whitespace-nowrap md:table-cell">
                        {ep.badge ? (
                          <Badge
                            variant={
                              isVipBadgeText(ep.badge) ? 'warn' : 'accent'
                            }
                            className="px-2 py-0 text-[0.68rem]"
                          >
                            {ep.badge}
                          </Badge>
                        ) : (
                          <span className="text-[var(--text-muted)]">—</span>
                        )}
                      </td>

                      <td className="px-2.5 py-2.5 text-right font-mono whitespace-nowrap text-[var(--text-secondary)] tabular-nums">
                        {ep.durationFormat || '--:--'}
                      </td>

                      <td className="px-3.5 py-2.5 text-right whitespace-nowrap">
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          disabled={Boolean(previewingUid)}
                          onClick={(e) => void handlePreviewEpisode(e, ep)}
                          title="在线预览流与查看 JSON 3.0 元数据（不触发下载）"
                        >
                          {isPreviewLoading ? (
                            <Loader2 className="size-3.5 animate-spin" />
                          ) : (
                            <Eye className="size-3.5" />
                          )}
                          <span>在线预览</span>
                        </Button>
                      </td>
                    </tr>
                  )
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Sticky Bottom Selection Summary & Next-Step Configurator CTA */}
      <div
        className={cn(
          'sticky bottom-3.5 z-20 flex flex-wrap items-center justify-between gap-3 rounded-[16px] border bg-[var(--bg-surface-solid)] px-4 py-3 shadow-[var(--shadow-pop)] transition-colors',
          selectedEpisodes.length > 0
            ? 'border-[#fb7299]/55'
            : 'border-[var(--border-strong)]',
        )}
      >
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="font-bold text-[var(--text-primary)] tabular-nums">
            已选{' '}
            <span className="text-[#fb7299]">{selectedEpisodes.length}</span> /
            共 {allEpisodes.length} 项
          </span>
          {totalSelectedDuration > 0 && (
            <span className="text-[var(--text-muted)] tabular-nums">
              · 预计总时长 {formatTotalDurationHMS(totalSelectedDuration)}
            </span>
          )}
          <span className="hidden text-[var(--text-muted)] lg:inline">
            （提示：按住 Shift 点击复选框可连选区间）
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {selectedEpisodes.length > 0 && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={handleClearAllSelection}
            >
              清空选择
            </Button>
          )}

          <Button
            type="button"
            variant="primary"
            size="default"
            disabled={selectedEpisodes.length === 0}
            onClick={onOpenOptionsDialog}
          >
            <SlidersHorizontal className="size-4" />
            <span>
              下一步：配置下载参数 ({selectedEpisodes.length} 项)
            </span>
          </Button>
        </div>
      </div>
    </div>
  )
}

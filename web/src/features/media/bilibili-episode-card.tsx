import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowRight,
  ListVideo,
  Loader2,
  Play,
  Search,
  Square,
} from 'lucide-react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { parseByPlatform } from '@/lib/api'
import { useApp } from '@/lib/app-context'
import { showToast } from '@/lib/platforms'
import type {
  MediaData,
  MediaExtra,
  NormalizedBilibiliEpisode,
} from '@/lib/types'
import { cn } from '@/lib/utils'
import {
  getEpisodeIdentityKeys,
  MAX_LOAD_ALL_ITEMS,
  MAX_LOAD_ALL_PAGES,
  normalizeBilibiliEpisodes,
  resolveCanonicalBilibiliUrl,
  resolveCollectionPaginationTarget,
} from './media-helpers'

export interface BilibiliEpisodeCardProps {
  media: MediaData
  initialEpisodes: NormalizedBilibiliEpisode[]
  extra: MediaExtra
  rawResponse?: unknown
  sourceUrl?: string
  previewOnly?: boolean
  onSelectEpisode?: (
    ep: NormalizedBilibiliEpisode,
    isMultiP: boolean,
  ) => void
}

export function BilibiliEpisodeCard({
  media,
  initialEpisodes,
  extra,
  rawResponse,
  sourceUrl,
  previewOnly = false,
  onSelectEpisode,
}: BilibiliEpisodeCardProps) {
  const { openApiKeyPrompt, setAuthRequired, stageToBiliDownloader } = useApp()

  const col =
    extra.collection && typeof extra.collection === 'object'
      ? extra.collection
      : null

  const [episodes, setEpisodes] = useState<NormalizedBilibiliEpisode[]>(() =>
    initialEpisodes.map((ep, idx) => ({ ...ep, index: ep.index || idx + 1 })),
  )
  const [searchQuery, setSearchQuery] = useState('')

  const [currentPage, setCurrentPage] = useState(() =>
    Math.max(1, Number(col?.page || extra.current_page) || 1),
  )
  const pageSize = Math.max(
    1,
    Math.min(40, Number(col?.page_size || extra.page_size) || 20),
  )
  const [totalCount, setTotalCount] = useState(() =>
    Math.max(
      initialEpisodes.length,
      Number(col?.total) ||
        Number(extra.total_episodes) ||
        Number(extra.total_count) ||
        initialEpisodes.length,
    ),
  )
  const [hasMore, setHasMore] = useState(() => {
    if (col && typeof col.has_more === 'boolean') return col.has_more
    if (typeof extra.has_more === 'boolean') return extra.has_more
    const reportedTotal =
      Number(col?.total) ||
      Number(extra.total_episodes) ||
      Number(extra.total_count) ||
      initialEpisodes.length
    return Boolean(col) && initialEpisodes.length < reportedTotal
  })

  const [isFetchingSingle, setIsFetchingSingle] = useState(false)
  const [isLoadingAll, setIsLoadingAll] = useState(false)

  const seenKeysRef = useRef<Set<string>>(new Set())
  const episodesRef = useRef(episodes)
  const currentPageRef = useRef(currentPage)
  const totalCountRef = useRef(totalCount)
  const hasMoreRef = useRef(hasMore)

  const stopLoadAllRef = useRef(false)
  const activeAbortRef = useRef<AbortController | null>(null)

  useEffect(() => {
    episodesRef.current = episodes
  }, [episodes])

  useEffect(() => {
    currentPageRef.current = currentPage
  }, [currentPage])

  useEffect(() => {
    totalCountRef.current = totalCount
  }, [totalCount])

  useEffect(() => {
    hasMoreRef.current = hasMore
  }, [hasMore])

  useEffect(() => {
    const keys = new Set<string>()
    for (const ep of episodesRef.current) {
      for (const k of getEpisodeIdentityKeys(ep)) {
        keys.add(k)
      }
    }
    seenKeysRef.current = keys

    return () => {
      stopLoadAllRef.current = true
      if (activeAbortRef.current) {
        try {
          activeAbortRef.current.abort()
        } catch {
          // ignore
        }
        activeAbortRef.current = null
      }
    }
  }, [])

  const showPaginationBar =
    hasMore ||
    (Boolean(col) && (currentPage > 1 || totalCount > episodes.length))

  const showSearchInput =
    episodes.length > 12 || totalCount > 12 || showPaginationBar

  const currentEpId = String(extra.ep_id || '')
  const currentBvid = String(extra.bvid || '')
  const currentVideoPage = Number(extra.page || 1)

  const isCurrentEpisode = (ep: NormalizedBilibiliEpisode): boolean => {
    if (currentEpId && ep.epId) {
      return String(ep.epId) === currentEpId
    }
    if (currentBvid && ep.bvid) {
      if (ep.bvid !== currentBvid) return false
      if (ep.page > 0) return ep.page === currentVideoPage
      return true
    }
    return !col && ep.page > 0 && ep.page === currentVideoPage
  }

  const normalizedQuery = searchQuery.trim().toLowerCase()

  const visibleEpisodes = useMemo(() => {
    if (!normalizedQuery) return episodes
    return episodes.filter((ep) => {
      const hay =
        `${ep.title} ${ep.part} ${ep.section} ${ep.bvid} ${ep.epId} ${ep.author}`.toLowerCase()
      return hay.includes(normalizedQuery)
    })
  }, [episodes, normalizedQuery])

  const handleStageCollectionToDownloader = () => {
    const canonicalUrl =
      sourceUrl?.trim() || resolveCanonicalBilibiliUrl(media, extra)
    stageToBiliDownloader({
      seedMedia: media,
      rawResponse,
      sourceUrl: canonicalUrl || undefined,
    })
  }

  const fetchNextCollectionPage = async (
    signal: AbortSignal,
  ): Promise<{ ok: boolean; added: number }> => {
    const targetBody = resolveCollectionPaginationTarget(extra, sourceUrl)
    if (!targetBody) {
      showToast('无法识别当前合集的原始链接，无法继续翻页', 'error')
      return { ok: false, added: 0 }
    }

    const nextPage = currentPageRef.current + 1
    const res = await parseByPlatform<MediaData>(
      'bilibili',
      {
        ...targetBody,
        pn: String(nextPage),
        ps: String(pageSize),
      },
      signal,
    )

    if (!res.ok) {
      if (res.isServerApiKeyUnauthorized) {
        setAuthRequired(true)
        openApiKeyPrompt()
      }
      showToast(res.msg || `加载第 ${nextPage} 页分集失败`, 'error')
      return { ok: false, added: 0 }
    }

    const nextMedia =
      res.data && !Array.isArray(res.data) ? res.data : ({} as MediaData)
    const nextExtra: MediaExtra =
      nextMedia.extra && typeof nextMedia.extra === 'object'
        ? nextMedia.extra
        : {}
    const nextCol =
      nextExtra.collection && typeof nextExtra.collection === 'object'
        ? nextExtra.collection
        : null
    const incoming = normalizeBilibiliEpisodes(nextExtra)

    const appended: NormalizedBilibiliEpisode[] = []
    let nextIndex = episodesRef.current.length + 1
    for (const ep of incoming) {
      const idKeys = getEpisodeIdentityKeys(ep)
      if (idKeys.some((k) => seenKeysRef.current.has(k))) {
        continue
      }
      for (const k of idKeys) {
        seenKeysRef.current.add(k)
      }
      appended.push({
        ...ep,
        index: nextIndex++,
      })
    }

    const combinedLength = episodesRef.current.length + appended.length
    const resolvedPage = Math.max(nextPage, Number(nextCol?.page) || nextPage)
    const reportedTotal =
      Number(nextCol?.total) ||
      Number(nextExtra.total_episodes) ||
      Number(nextExtra.total_count) ||
      0

    const resolvedTotal =
      reportedTotal > 0
        ? Math.max(combinedLength, reportedTotal)
        : Math.max(totalCountRef.current, combinedLength)

    let explicitNextMore: boolean | null = null
    if (nextCol && typeof nextCol.has_more === 'boolean') {
      explicitNextMore = nextCol.has_more
    } else if (typeof nextExtra.has_more === 'boolean') {
      explicitNextMore = nextExtra.has_more
    }

    let resolvedHasMore: boolean
    let finalTotal = resolvedTotal
    if (incoming.length === 0 || explicitNextMore === false) {
      resolvedHasMore = false
      finalTotal = combinedLength
    } else if (explicitNextMore === true) {
      resolvedHasMore = true
    } else {
      resolvedHasMore = combinedLength < resolvedTotal && appended.length > 0
    }

    if (appended.length > 0) {
      const nextList = [...episodesRef.current, ...appended]
      episodesRef.current = nextList
      setEpisodes(nextList)
    }

    currentPageRef.current = resolvedPage
    totalCountRef.current = finalTotal
    hasMoreRef.current = resolvedHasMore
    setCurrentPage(resolvedPage)
    setTotalCount(finalTotal)
    setHasMore(resolvedHasMore)

    return { ok: true, added: appended.length }
  }

  const handleLoadNextPage = async () => {
    if (isFetchingSingle || isLoadingAll || !hasMoreRef.current) return
    setIsFetchingSingle(true)
    const ctrl = new AbortController()
    activeAbortRef.current = ctrl
    try {
      await fetchNextCollectionPage(ctrl.signal)
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        showToast(
          err instanceof Error ? err.message : '翻页请求异常',
          'error',
        )
      }
    } finally {
      activeAbortRef.current = null
      setIsFetchingSingle(false)
    }
  }

  const handleLoadAllRemaining = async () => {
    if (isLoadingAll) {
      stopLoadAllRef.current = true
      if (activeAbortRef.current) {
        try {
          activeAbortRef.current.abort()
        } catch {
          // ignore
        }
      }
      return
    }
    if (isFetchingSingle || !hasMoreRef.current) return

    setIsLoadingAll(true)
    stopLoadAllRef.current = false
    let pagesLoaded = 0
    let itemsAdded = 0

    try {
      while (
        hasMoreRef.current &&
        !stopLoadAllRef.current &&
        pagesLoaded < MAX_LOAD_ALL_PAGES &&
        itemsAdded < MAX_LOAD_ALL_ITEMS
      ) {
        const ctrl = new AbortController()
        activeAbortRef.current = ctrl
        const result = await fetchNextCollectionPage(ctrl.signal)
        if (!result.ok) break
        pagesLoaded++
        itemsAdded += result.added
        if (result.added === 0 && !hasMoreRef.current) break
      }

      if (stopLoadAllRef.current) {
        showToast(
          `已停止连续加载（当前共 ${episodesRef.current.length} 项）`,
          'info',
        )
      } else if (!hasMoreRef.current) {
        showToast(
          `已加载全部 ${episodesRef.current.length} 项合集内容`,
          'success',
        )
      } else if (
        pagesLoaded >= MAX_LOAD_ALL_PAGES ||
        itemsAdded >= MAX_LOAD_ALL_ITEMS
      ) {
        showToast(
          `单次已连续加载 ${pagesLoaded} 页（新增 ${itemsAdded} 项），可继续点击加载剩余分集`,
          'info',
        )
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        showToast(
          `已停止连续加载（当前共 ${episodesRef.current.length} 项）`,
          'info',
        )
      } else {
        showToast(
          err instanceof Error ? err.message : '连续加载分集异常',
          'error',
        )
      }
    } finally {
      activeAbortRef.current = null
      setIsLoadingAll(false)
      stopLoadAllRef.current = false
    }
  }

  const colTitle =
    col?.title || extra.series_title || extra.season?.title || ''
  const displayTotalCount = Math.max(episodes.length, totalCount)
  const remainingItems = Math.max(0, totalCount - episodes.length)
  const remainingPages =
    remainingItems <= 0
      ? hasMore
        ? 1
        : 0
      : Math.ceil(remainingItems / pageSize)

  return (
    <section className="flex flex-col gap-3 rounded-[16px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-4">
      {/* Header: Online Episode Switcher & Staged Workstation Handoff */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <ListVideo className="size-4 shrink-0 text-[#fb7299]" />
          <strong className="text-[0.92rem] text-[var(--text-primary)]">
            {colTitle
              ? `在线选集切换 · 《${colTitle}》`
              : '在线选集切换'}
          </strong>
          <Badge variant="neutral">
            {hasMore || totalCount > episodes.length
              ? `当前 ${episodes.length} / 共 ${totalCount} 集`
              : `共 ${episodes.length} 集`}
          </Badge>
          <span className="text-xs text-[var(--text-muted)]">
            点击任意分集切换上方在线预览
          </span>
        </div>

        {!previewOnly && (
          <Button
            type="button"
            variant="bili"
            size="sm"
            onClick={handleStageCollectionToDownloader}
            title="前往 B 站下载工作站进行批量区间勾选、分节筛选与画质/弹幕/命名模板配置"
          >
            <span>
              在 B 站下载工作站中展开选集与下载配置 (共 {displayTotalCount} 集)
            </span>
            <ArrowRight className="size-3.5" />
          </Button>
        )}
      </div>

      {/* Filter Search Input */}
      {showSearchInput && (
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
          <Input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="筛选分集标题、分区或 BV 号..."
            className="h-8.5 pl-8.5 text-[0.83rem]"
          />
        </div>
      )}

      {/* Online Episode Switcher Grid (no direct download checkboxes inside parse/single) */}
      <div className="grid max-h-[300px] grid-cols-1 gap-2 overflow-y-auto pr-1 sm:grid-cols-2 lg:grid-cols-3">
        {visibleEpisodes.length === 0 ? (
          <p className="col-span-full my-3 text-center text-[0.84rem] text-[var(--text-muted)]">
            未找到匹配的分集条目
          </p>
        ) : (
          visibleEpisodes.map((ep) => {
            const active = isCurrentEpisode(ep)
            const isMultiP = Boolean(
              !col &&
                ep.part &&
                ep.bvid &&
                ep.bvid === currentBvid &&
                ep.page > 0,
            )
            const displayTitle = isMultiP
              ? `P${ep.page} ${ep.part}`
              : ep.title || ep.part || `第 ${ep.index} 集`

            const metaParts: string[] = []
            if (!isMultiP) metaParts.push(`#${ep.index}`)
            if (ep.section) metaParts.push(ep.section)
            if (ep.durationFormat && ep.durationFormat !== '00:00:00') {
              metaParts.push(ep.durationFormat)
            }
            if (ep.bvid && (Boolean(col) || ep.bvid !== currentBvid)) {
              metaParts.push(ep.bvid)
            }

            return (
              <button
                key={`ep-${ep.index}-${ep.bvid || ep.epId || ep.url}-${ep.page}`}
                type="button"
                onClick={() => onSelectEpisode?.(ep, isMultiP)}
                className={cn(
                  'flex min-w-0 cursor-pointer items-center justify-between gap-2 overflow-hidden rounded-[10px] border px-3 py-2 text-left transition-colors',
                  active
                    ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] shadow-[inset_3px_0_0_var(--accent)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-input)] hover:border-[var(--accent-border)]',
                )}
              >
                <div className="min-w-0 flex-1">
                  <div
                    className="truncate text-[0.81rem] font-semibold text-[var(--text-primary)]"
                    title={displayTitle}
                  >
                    {displayTitle}
                  </div>
                  <div className="truncate text-[0.71rem] text-[var(--text-muted)] tabular-nums">
                    {metaParts.join(' · ')}
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  {ep.badge && (
                    <Badge
                      variant="warn"
                      className="px-1.5 py-0 text-[0.66rem]"
                    >
                      {ep.badge}
                    </Badge>
                  )}
                  {active && (
                    <Play className="size-3.5 fill-current text-[var(--accent-text)]" />
                  )}
                </div>
              </button>
            )
          })
        )}
      </div>

      {/* Multi-Page Collection Pagination Bar */}
      {showPaginationBar && (
        <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2.5 text-xs text-[var(--text-secondary)] tabular-nums">
          <span>
            {hasMore
              ? `已加载 ${episodes.length} / 共 ${displayTotalCount} 项（第 ${currentPage} 页）`
              : `已加载全部 ${episodes.length} 项（共 ${currentPage} 页）`}
          </span>

          <div className="flex flex-wrap items-center gap-2">
            {hasMore && (
              <Button
                type="button"
                variant="secondary"
                size="xs"
                disabled={isFetchingSingle || isLoadingAll || !hasMore}
                onClick={handleLoadNextPage}
              >
                {isFetchingSingle && (
                  <Loader2 className="size-3.5 animate-spin" />
                )}
                <span>
                  {isFetchingSingle
                    ? `加载第 ${currentPage + 1} 页...`
                    : '加载下一页'}
                </span>
              </Button>
            )}

            {(isLoadingAll || (hasMore && remainingPages > 1)) && (
              <Button
                type="button"
                variant={isLoadingAll ? 'destructive-ghost' : 'subtle'}
                size="xs"
                disabled={!isLoadingAll && (isFetchingSingle || !hasMore)}
                onClick={handleLoadAllRemaining}
              >
                {isLoadingAll ? (
                  <>
                    <Square className="size-3" />
                    <span>停止加载</span>
                  </>
                ) : (
                  <span>加载全部剩余</span>
                )}
              </Button>
            )}
          </div>
        </div>
      )}
    </section>
  )
}

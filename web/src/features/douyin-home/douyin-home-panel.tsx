import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft,
  Calendar,
  Check,
  CheckCircle2,
  ChevronDown,
  Code2,
  Copy,
  Download,
  ExternalLink,
  Eye,
  Filter,
  Hash,
  Heart,
  Image as ImageIcon,
  KeyRound,
  LayoutGrid,
  Link2,
  Loader2,
  Maximize2,
  Play,
  QrCode,
  RefreshCw,
  Repeat2,
  Search,
  Smartphone,
  Sparkles,
  Square,
  User,
  X,
} from 'lucide-react'

import { PlatformLogo } from '@/components/icons/platform-logos'
import { QRPlatformLogo } from '@/components/icons/qr-platform-logos'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  ImmersiveFeedModal,
  type ImmersiveFeedEntry,
} from '@/features/media/immersive-feed-modal'
import {
  extractWorkMediaSlides,
  isCoarseOrMobileViewport,
  resolveDouyinAuthorTarget,
  resolveTwitterAuthorTarget,
  resolveWorkPageUrl,
} from '@/features/media/media-helpers'
import {
  buildProxyUrl,
  collectDirectUrlsFromMedia,
  isSafeHttpUrl,
  parseDouyinHome,
  parseTwitterTimeline,
} from '@/lib/api'
import { useApp } from '@/lib/app-context'
import {
  dispatchMediaDownloads,
  getFormatShortLabel,
  IMAGE_DOWNLOAD_FORMAT_OPTIONS,
  useImageDownloadFormat,
  type ImageDownloadFormat,
  type MediaDownloadItem,
} from '@/lib/image-download'
import { validatePlatformCookie } from '@/lib/platform-cookies'
import {
  buildSanitizedFilename,
  copyTextToClipboard,
  detectPlatformHint,
  downloadBlobFile,
  formatCount,
} from '@/lib/platforms'
import type {
  DouyinHomeRequestParams,
  LightboxInputItem,
  MediaData,
  StudioRoute,
  TwitterTimelineRequestParams,
  TwitterUserProfile,
} from '@/lib/types'
import { cn } from '@/lib/utils'

const DOWNLOAD_STAGGER_MS = 280
const DOWNLOAD_CONFIRM_THRESHOLD = 40
const MAX_PREVIEW_GRID_TILES = 4
const MAX_IMAGE_RETRY_ROUNDS = 2
const AUTHOR_COLLECTION_ROUTE: StudioRoute = { view: 'parse', sub: 'author' }

type AuthorCollectionPlatform = 'douyin' | 'twitter'
type TwitterUiCategory = 'media' | 'retweet' | 'highlights' | 'likes' | 'search'
type TwitterSearchOrder = 'search' | 'media_latest'

interface LoadedAuthorWork {
  uid: string
  media: MediaData
  platform: AuthorCollectionPlatform
}

interface AuthorCollectionErrorState {
  code: number
  msg: string
  platform: AuthorCollectionPlatform
  isServerApiKeyUnauthorized: boolean
}

interface ParsedPrefillTarget {
  platform: AuthorCollectionPlatform
  query: string
  twitterCategory: TwitterUiCategory
  twitterSearchOrder: TwitterSearchOrder
}

interface AuthorCollectionSnapshot {
  bucketKey: string
  label: string
  platform: AuthorCollectionPlatform
  twitterCategory: TwitterUiCategory
  twitterSearchOrder: TwitterSearchOrder
  twitterFilter: string
  startDate: string
  endDate: string
  inputValue: string
  activeQuery: string
  secUid: string
  nextDouyinCursor: number | string
  nextTwitterCursor: string
  twitterScreenName: string
  twitterUserId: string
  twitterProfile: TwitterUserProfile | null
  hasMore: boolean
  hasFetchedOnce: boolean
  loadedWorks: LoadedAuthorWork[]
  selectedIndices: number[]
}

function normalizeTwitterAuthorBucketTarget(raw: string): string {
  const s = raw.trim()
  if (!s || /^@?(?:self|me)$/i.test(s)) return 'self'
  if (
    /(?:x\.com|twitter\.com)\/(?:i\/(?:history\/)?likes|likes|favorites)\b/i.test(
      s,
    )
  ) {
    return 'self'
  }
  const urlMatch = /(?:x\.com|twitter\.com)\/([A-Za-z0-9_]{1,15})\b/i.exec(s)
  if (urlMatch && urlMatch[1]) {
    return urlMatch[1].toLowerCase()
  }
  return s.replace(/^@/, '').toLowerCase()
}

function computeCollectionBucketKey(opts: {
  platform: AuthorCollectionPlatform
  query: string
  twitterCategory: TwitterUiCategory
  twitterSearchOrder: TwitterSearchOrder
  twitterFilter: string
  startDate: string
  endDate: string
}): string {
  if (opts.platform === 'douyin') {
    const q = opts.query.trim().toLowerCase()
    return q ? `douyin:${q}` : ''
  }
  if (opts.twitterCategory === 'likes') {
    return 'twitter:likes:self'
  }
  if (opts.twitterCategory === 'search') {
    const q = opts.query.trim().toLowerCase()
    if (!q) return ''
    return `twitter:search:${opts.twitterSearchOrder}:${q}:${opts.twitterFilter.trim().toLowerCase()}:${opts.startDate}:${opts.endDate}`
  }
  const target = normalizeTwitterAuthorBucketTarget(opts.query)
  if (!target) return ''
  return `twitter:${opts.twitterCategory}:${target}:${opts.startDate}:${opts.endDate}`
}

function buildSnapshotDisplayLabel(opts: {
  platform: AuthorCollectionPlatform
  twitterCategory: TwitterUiCategory
  activeQuery: string
  twitterProfile: TwitterUserProfile | null
  twitterScreenName: string
  loadedWorks: readonly LoadedAuthorWork[]
  douyinNickname?: string
}): string {
  if (opts.platform === 'douyin') {
    const firstAuthorName = opts.loadedWorks[0]?.media?.author?.name
    if (opts.activeQuery === 'self') {
      return opts.douyinNickname
        ? `我的抖音主页 (${opts.douyinNickname})`
        : '我的抖音主页'
    }
    return firstAuthorName
      ? `${firstAuthorName} 的抖音主页`
      : `抖音主页 (${opts.activeQuery})`
  }

  if (opts.twitterCategory === 'likes') {
    return opts.twitterProfile?.screen_name
      ? `个人喜欢列表 (@${opts.twitterProfile.screen_name})`
      : '个人喜欢列表'
  }
  if (opts.twitterCategory === 'search') {
    return `搜索「${opts.activeQuery}」`
  }

  const handle =
    opts.twitterProfile?.name ||
    (opts.twitterProfile?.screen_name
      ? `@${opts.twitterProfile.screen_name}`
      : opts.twitterScreenName
        ? `@${opts.twitterScreenName}`
        : opts.activeQuery || '创作者')

  if (opts.twitterCategory === 'highlights') {
    return `${handle} 的亮点精选`
  }
  if (opts.twitterCategory === 'retweet') {
    return `${handle} 的主页(含转推)`
  }
  return `${handle} 的作者主页`
}

const TWITTER_CATEGORY_TABS: ReadonlyArray<{
  id: TwitterUiCategory
  label: string
  shortHint: string
  icon: typeof ImageIcon
}> = [
  {
    id: 'media',
    label: '仅本人媒体',
    shortHint: '推主原创视频 / 图集 / GIF',
    icon: ImageIcon,
  },
  {
    id: 'retweet',
    label: '含转推媒体',
    shortHint: '包含转发他人的媒体推文',
    icon: Repeat2,
  },
  {
    id: 'highlights',
    label: '亮点精选',
    shortHint: '主页 Highlights 精选栏目',
    icon: Sparkles,
  },
  {
    id: 'likes',
    label: '喜欢列表',
    shortHint: '仅限当前 Cookie 本人账号',
    icon: Heart,
  },
  {
    id: 'search',
    label: '标签 / 高级搜索',
    shortHint: '#话题标签或高级搜索语法',
    icon: Hash,
  },
]

function parseIncomingAuthorPrefill(rawInput: string): ParsedPrefillTarget {
  const s = rawInput.trim()
  const isTwitterLike =
    detectPlatformHint(s) === 'twitter' ||
    /^@[A-Za-z0-9_]{1,15}$/.test(s) ||
    /^#[^\s#]+$/.test(s)

  if (!isTwitterLike) {
    return {
      platform: 'douyin',
      query: s,
      twitterCategory: 'media',
      twitterSearchOrder: 'search',
    }
  }

  let twitterCategory: TwitterUiCategory = 'media'
  let twitterSearchOrder: TwitterSearchOrder = 'search'

  if (
    /^#[^\s#]+$/.test(s) ||
    /(?:x\.com|twitter\.com)\/hashtag\//i.test(s) ||
    /(?:x\.com|twitter\.com)\/search\b/i.test(s)
  ) {
    twitterCategory = 'search'
    if (/[?&]f=live\b/i.test(s)) {
      twitterSearchOrder = 'media_latest'
    }
  } else if (
    /(?:x\.com|twitter\.com)\/[A-Za-z0-9_]{1,15}\/highlights\b/i.test(s)
  ) {
    twitterCategory = 'highlights'
  } else if (
    /(?:x\.com|twitter\.com)\/(?:i\/(?:history\/)?likes|likes|favorites|[A-Za-z0-9_]{1,15}\/(?:likes|favorites))\b/i.test(
      s,
    )
  ) {
    twitterCategory = 'likes'
  } else if (
    /(?:x\.com|twitter\.com)\/[A-Za-z0-9_]{1,15}\/with_replies\b/i.test(s)
  ) {
    twitterCategory = 'retweet'
  }

  return {
    platform: 'twitter',
    query: s,
    twitterCategory,
    twitterSearchOrder,
  }
}

function formatLocalISODate(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function buildDouyinHomeParams(
  query: string,
  isLoadMore: boolean,
  count: number,
  currentSecUid: string,
  currentCursor: number | string,
  imageFormat: ImageDownloadFormat,
): DouyinHomeRequestParams {
  const params: DouyinHomeRequestParams = {
    count,
    image_format: imageFormat === 'webp' ? 'webp' : 'jpg',
  }
  const isUrlLike = /https?:\/\//i.test(query) || /douyin\.com/i.test(query)

  if (isLoadMore && currentSecUid) {
    params.sec_uid = currentSecUid
    params.max_cursor = String(currentCursor)
  } else if (isUrlLike) {
    params.url = query
    if (isLoadMore) {
      params.max_cursor = String(currentCursor)
    }
  } else {
    params.id = query
    if (isLoadMore) {
      params.max_cursor = String(currentCursor)
    }
  }
  return params
}

interface BuildTwitterParamsInput {
  query: string
  category: TwitterUiCategory
  searchOrder: TwitterSearchOrder
  searchFilter: string
  startDate: string
  endDate: string
  isLoadMore: boolean
  count: number
  currentCursor: string
  cachedScreenName: string
  cachedUserId: string
  imageFormat: ImageDownloadFormat
}

function buildTwitterTimelineParams(
  opts: BuildTwitterParamsInput,
): TwitterTimelineRequestParams {
  const imgFmt =
    opts.imageFormat === 'original'
      ? 'orig'
      : opts.imageFormat === 'png'
        ? 'png'
        : 'jpg'

  const effectiveMode =
    opts.category === 'search' ? opts.searchOrder : opts.category

  const params: TwitterTimelineRequestParams = {
    count: opts.count,
    mode: effectiveMode,
    image_format: imgFmt,
  }

  const trimmedQuery = opts.query.trim()
  const isUrlLike =
    /https?:\/\//i.test(trimmedQuery) ||
    /(?:^|[^A-Za-z0-9-])(?:www\.|mobile\.|m\.)?(?:x\.com|twitter\.com)\//i.test(
      trimmedQuery,
    )

  if (opts.category === 'search') {
    if (isUrlLike) {
      params.url = trimmedQuery
    } else {
      params.query = trimmedQuery
    }

    const filterTokens: string[] = []
    const cleanFilter = opts.searchFilter.trim()
    if (cleanFilter) {
      filterTokens.push(cleanFilter)
    }
    if (opts.startDate && !/\bsince:\S+/i.test(cleanFilter)) {
      filterTokens.push(`since:${opts.startDate}`)
    }
    if (opts.endDate && !/\buntil:\S+/i.test(cleanFilter)) {
      filterTokens.push(`until:${opts.endDate}`)
    }
    if (filterTokens.length > 0) {
      params.filter = filterTokens.join(' ')
    }
    if (opts.isLoadMore && opts.currentCursor) {
      params.cursor = opts.currentCursor
    }
    return params
  }

  // User timeline modes: media | retweet | highlights | likes
  if (opts.category === 'likes') {
    if (opts.isLoadMore && opts.currentCursor) {
      params.cursor = opts.currentCursor
      params.screen_name = opts.cachedScreenName || 'self'
      if (opts.cachedUserId) {
        params.user_id = opts.cachedUserId
      }
    } else {
      params.screen_name = 'self'
    }
    return params
  }

  if (opts.isLoadMore && opts.currentCursor) {
    params.cursor = opts.currentCursor
    if (opts.cachedScreenName) {
      params.screen_name = opts.cachedScreenName
      if (opts.cachedUserId) {
        params.user_id = opts.cachedUserId
      }
    } else if (!trimmedQuery || /^@?(?:self|me)$/i.test(trimmedQuery)) {
      params.screen_name = 'self'
    } else if (isUrlLike) {
      params.url = trimmedQuery
    } else {
      params.screen_name = trimmedQuery.replace(/^@/, '')
    }
  } else if (!trimmedQuery || /^@?(?:self|me)$/i.test(trimmedQuery)) {
    params.screen_name = 'self'
  } else if (isUrlLike) {
    params.url = trimmedQuery
  } else {
    params.screen_name = trimmedQuery.replace(/^@/, '')
  }

  if (opts.startDate || opts.endDate) {
    params.time_range = `${opts.startDate}:${opts.endDate}`
  }

  return params
}

function collectWorkDownloadTasks(
  work: MediaData,
  platform: AuthorCollectionPlatform,
): MediaDownloadItem[] {
  const tasks: MediaDownloadItem[] = []
  const fallbackPrefix = platform === 'twitter' ? 'x_tweet' : 'douyin_work'
  const titleLabel = work.title || work.desc || fallbackPrefix
  const slides = extractWorkMediaSlides(work)

  if (slides.length > 0) {
    slides.forEach((slide, idx) => {
      const seq = slides.length > 1 ? idx + 1 : undefined
      if (slide.kind === 'live') {
        if (isSafeHttpUrl(slide.imageUrl)) {
          tasks.push({
            url: slide.imageUrl,
            platform,
            mediaType: 'image',
            filename: buildSanitizedFilename(
              [titleLabel, `live_${idx + 1}_photo`],
              'live_photo',
            ),
          })
        }
        if (isSafeHttpUrl(slide.videoUrl)) {
          tasks.push({
            url: slide.videoUrl,
            platform,
            mediaType: 'video',
            filename: buildSanitizedFilename(
              [titleLabel, `live_${idx + 1}_video`],
              'live_video',
            ),
          })
        }
        return
      }

      if (slide.kind === 'video' && isSafeHttpUrl(slide.videoUrl)) {
        tasks.push({
          url: slide.videoUrl,
          platform,
          mediaType: 'video',
          filename: buildSanitizedFilename([titleLabel, seq], 'video'),
        })
        return
      }

      if (isSafeHttpUrl(slide.imageUrl)) {
        tasks.push({
          url: slide.imageUrl,
          platform,
          mediaType: 'image',
          filename: buildSanitizedFilename([titleLabel, seq], 'image'),
        })
      }
    })
    return tasks
  }

  if (isSafeHttpUrl(work.url)) {
    tasks.push({
      url: work.url,
      platform,
      mediaType: 'video',
      filename: buildSanitizedFilename([titleLabel], 'video'),
    })
  }
  return tasks
}

function formatWorkTypeBadge(work: MediaData): string {
  const contentType = String(work.extra?.content_type || '').toLowerCase()
  if (contentType === 'animated_gif') {
    return 'GIF 动图'
  }
  const slides = extractWorkMediaSlides(work)
  if (work.type === 'live' || (slides.length > 0 && slides.every((s) => s.kind === 'live'))) {
    return `◉ 实况 (${slides.length || work.live_photo?.length || 1})`
  }
  if (slides.length > 1) {
    const vidCnt = slides.filter((s) => s.kind === 'video').length
    const imgCnt = slides.length - vidCnt
    if (vidCnt > 0 && imgCnt > 0) {
      return `混合媒体 (${slides.length})`
    }
    if (vidCnt > 1) {
      return `多视频 (${vidCnt})`
    }
    return `图集 (${slides.length})`
  }
  if (work.type === 'image') {
    return `图集 (${work.images?.length || 1})`
  }
  return `视频${work.quality ? ` · ${work.quality}` : ''}`
}

function getWorkDedupeKey(media: MediaData): string {
  const tweetId = media.extra?.tweet_id
  if (typeof tweetId === 'string' && tweetId.trim()) {
    return `tweet:${tweetId.trim()}`
  }
  const awemeId = media.extra?.aweme_id
  if (typeof awemeId === 'string' && awemeId.trim()) {
    return `aweme:${awemeId.trim()}`
  }
  const primary =
    media.url ||
    media.images?.[0] ||
    media.live_photo?.[0]?.image ||
    media.cover ||
    ''
  if (primary) {
    return `url:${primary}`
  }
  return ''
}

function expandTwitterImageFallbacks(rawUrl: string): string[] {
  if (!isSafeHttpUrl(rawUrl)) return []
  if (!/pbs\.twimg\.com\/media\//i.test(rawUrl)) {
    return [rawUrl]
  }
  const out = [rawUrl]
  if (/[?&]name=orig\b/i.test(rawUrl)) {
    out.push(rawUrl.replace(/([?&]name=)orig\b/i, '$14096x4096'))
    out.push(rawUrl.replace(/([?&]name=)orig\b/i, '$1large'))
  }
  return out
}

interface WorkPreviewTile {
  candidates: string[]
  kind: 'video' | 'image' | 'live'
}

function buildWorkPreviewTiles(work: MediaData): WorkPreviewTile[] {
  const slides = extractWorkMediaSlides(work)
  if (slides.length > 0) {
    return slides
      .map((s) => ({
        candidates: s.imageFallbacks,
        kind: s.kind,
      }))
      .filter((t) => t.candidates.length > 0)
  }
  const coverUrl = isSafeHttpUrl(work.cover) ? work.cover : ''
  return coverUrl
    ? [{ candidates: expandTwitterImageFallbacks(coverUrl), kind: 'image' }]
    : []
}

function ProxiedMediaThumb({
  candidates,
  platform,
  alt,
  eager = false,
  className,
}: {
  candidates: readonly string[]
  platform: AuthorCollectionPlatform
  alt: string
  eager?: boolean
  className?: string
}) {
  const validUrls = useMemo(() => {
    const seen = new Set<string>()
    const out: string[] = []
    for (const raw of candidates) {
      if (isSafeHttpUrl(raw) && !seen.has(raw)) {
        seen.add(raw)
        out.push(raw)
      }
    }
    return out
  }, [candidates])

  const [attempt, setAttempt] = useState<{
    candidateIndex: number
    retryRound: number
    retrying: boolean
    exhausted: boolean
  }>({
    candidateIndex: 0,
    retryRound: 0,
    retrying: false,
    exhausted: false,
  })

  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current)
      }
    }
  }, [])

  const activeRawUrl = validUrls[attempt.candidateIndex] || ''
  const proxiedSrc = useMemo(() => {
    if (!activeRawUrl) return ''
    const base = buildProxyUrl(activeRawUrl, {
      platform,
      mediaType: 'image',
    })
    if (!base || attempt.retryRound === 0) return base
    return `${base}&_r=${attempt.retryRound}`
  }, [activeRawUrl, attempt.retryRound, platform])

  const handleError = useCallback(() => {
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current)
      retryTimerRef.current = null
    }

    if (attempt.candidateIndex + 1 < validUrls.length) {
      setAttempt((prev) => ({
        ...prev,
        candidateIndex: prev.candidateIndex + 1,
        retrying: false,
      }))
      return
    }

    if (attempt.retryRound < MAX_IMAGE_RETRY_ROUNDS && validUrls.length > 0) {
      setAttempt((prev) => ({ ...prev, retrying: true }))
      const delayMs =
        700 * (attempt.retryRound + 1) + Math.floor(Math.random() * 450)
      retryTimerRef.current = setTimeout(() => {
        retryTimerRef.current = null
        setAttempt((prev) => ({
          candidateIndex: 0,
          retryRound: prev.retryRound + 1,
          retrying: false,
          exhausted: false,
        }))
      }, delayMs)
      return
    }

    setAttempt((prev) => ({ ...prev, retrying: false, exhausted: true }))
  }, [attempt.candidateIndex, attempt.retryRound, validUrls.length])

  if (attempt.retrying) {
    return (
      <div
        aria-hidden="true"
        className="absolute inset-0 block size-full animate-pulse bg-[var(--bg-elevated)]"
      />
    )
  }

  if (!proxiedSrc || attempt.exhausted) {
    return (
      <div
        aria-hidden="true"
        className="img-fallback-placeholder absolute inset-0 block size-full"
      />
    )
  }

  return (
    <img
      key={proxiedSrc}
      src={proxiedSrc}
      alt={alt}
      loading={eager ? undefined : 'lazy'}
      decoding="async"
      onError={handleError}
      className={cn(
        'absolute inset-0 block size-full object-cover transition-transform duration-300',
        className,
      )}
    />
  )
}

function WorkCardMediaStage({
  work,
  platform,
  titleText,
  eagerFirstTile,
  onInspectImmersiveTile,
}: {
  work: MediaData
  platform: AuthorCollectionPlatform
  titleText: string
  eagerFirstTile: boolean
  onInspectImmersiveTile: (mediaIndex: number) => void
}) {
  const tiles = useMemo(() => buildWorkPreviewTiles(work), [work])

  const totalTiles = tiles.length
  if (totalTiles <= 1) {
    const single = tiles[0]
    return (
      <div className="absolute inset-0">
        <ProxiedMediaThumb
          candidates={single?.candidates || []}
          platform={platform}
          alt={titleText}
          eager={eagerFirstTile}
          className="group-hover:scale-104"
        />
        <button
          type="button"
          title="进入沉浸式上下滑动全屏浏览"
          aria-label={`沉浸全屏预览：${titleText}`}
          onClick={(e) => {
            e.stopPropagation()
            onInspectImmersiveTile(0)
          }}
          className="absolute right-2 bottom-2 z-20 inline-flex size-7 cursor-pointer items-center justify-center rounded-full border border-white/18 bg-slate-950/68 text-white opacity-0 backdrop-blur-xs transition-all group-hover:opacity-100 hover:scale-108 hover:bg-slate-900/90 focus-visible:opacity-100"
        >
          <Maximize2 className="size-3.25" />
        </button>
      </div>
    )
  }

  const visibleTiles = tiles.slice(0, MAX_PREVIEW_GRID_TILES)
  const extraCount = totalTiles - visibleTiles.length
  const isThreeTileLayout = totalTiles === 3

  return (
    <div
      className={cn(
        'absolute inset-0 grid gap-[2px] bg-slate-950/95',
        totalTiles === 2 ? 'grid-cols-2 grid-rows-1' : 'grid-cols-2 grid-rows-2',
      )}
    >
      {visibleTiles.map((tile, tileIdx) => {
        const isOverflowTile =
          tileIdx === MAX_PREVIEW_GRID_TILES - 1 && extraCount > 0

        return (
          <div
            key={`tile-${tileIdx}-${tile.candidates[0] || tileIdx}`}
            onClick={(e) => {
              if (isCoarseOrMobileViewport()) {
                e.stopPropagation()
                onInspectImmersiveTile(tileIdx)
              }
            }}
            className={cn(
              'group/tile relative min-h-0 min-w-0 overflow-clip bg-[#0b0f17]',
              isThreeTileLayout && tileIdx === 0 && 'row-span-2',
            )}
          >
            <ProxiedMediaThumb
              candidates={tile.candidates}
              platform={platform}
              alt={`${titleText} - 第 ${tileIdx + 1} 项`}
              eager={eagerFirstTile && tileIdx === 0}
              className="group-hover/tile:scale-105"
            />

            {tile.kind === 'video' && !isOverflowTile && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute top-1/2 left-1/2 z-10 grid size-7 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full border border-white/25 bg-slate-950/65 text-white backdrop-blur-xs"
              >
                <Play className="ml-0.5 size-3.25 fill-current" />
              </span>
            )}

            {isOverflowTile ? (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center bg-slate-950/58 text-white backdrop-blur-[1.5px] transition-colors group-hover/tile:bg-slate-950/45"
              >
                <span className="text-base leading-none font-extrabold tracking-tight tabular-nums drop-shadow-xs sm:text-lg">
                  +{extraCount}
                </span>
                <span className="mt-1 text-[0.65rem] font-medium text-white/85">
                  共 {totalTiles} 项
                </span>
              </div>
            ) : (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute bottom-1.5 left-1.5 z-10 rounded-full bg-slate-950/62 px-1.5 py-0.25 text-[0.62rem] leading-tight font-semibold text-white/92 tabular-nums backdrop-blur-xs"
              >
                {tileIdx + 1}
              </span>
            )}

            {!isOverflowTile && (
              <button
                type="button"
                title={`从第 ${tileIdx + 1} 项进入沉浸上下滑浏览`}
                aria-label={`全屏沉浸查看第 ${tileIdx + 1} 项：${titleText}`}
                onClick={(e) => {
                  e.stopPropagation()
                  onInspectImmersiveTile(tileIdx)
                }}
                className="absolute right-1.5 bottom-1.5 z-20 inline-flex size-6.5 cursor-pointer items-center justify-center rounded-full border border-white/18 bg-slate-950/68 text-white opacity-0 backdrop-blur-xs transition-all group-hover/tile:opacity-100 hover:scale-108 hover:bg-slate-900/90 focus-visible:opacity-100"
              >
                <Maximize2 className="size-3" />
              </button>
            )}
          </div>
        )
      })}
    </div>
  )
}

function ProxiedAvatar({
  src,
  name,
  platform,
  sizeClass = 'size-6',
}: {
  src?: string
  name: string
  platform: AuthorCollectionPlatform
  sizeClass?: string
}) {
  const [failed, setFailed] = useState(false)
  const proxied = isSafeHttpUrl(src)
    ? buildProxyUrl(src, { platform, mediaType: 'image' })
    : ''

  if (!proxied || failed) {
    return (
      <span
        className={cn(
          platform === 'twitter'
            ? 'plat-avatar-twitter'
            : 'plat-avatar-douyin',
          'grid shrink-0 place-items-center rounded-full text-[0.7rem] font-bold text-white',
          sizeClass,
        )}
      >
        {(name || (platform === 'twitter' ? 'X' : '抖')).slice(0, 1).toUpperCase()}
      </span>
    )
  }

  return (
    <img
      src={proxied}
      alt=""
      loading="lazy"
      onError={() => setFailed(true)}
      className={cn(
        'shrink-0 rounded-full border border-[var(--border-subtle)] object-cover',
        sizeClass,
      )}
    />
  )
}

function TwitterProfileCard({
  profile,
  onInspectMedia,
}: {
  profile: TwitterUserProfile
  onInspectMedia: (items: LightboxInputItem[], startIndex: number) => void
}) {
  const profileImages = useMemo(() => {
    const out: string[] = []
    if (isSafeHttpUrl(profile.avatar_url)) out.push(profile.avatar_url)
    if (isSafeHttpUrl(profile.banner_url)) out.push(profile.banner_url)
    return out
  }, [profile.avatar_url, profile.banner_url])

  const statusesText = formatCount(profile.statuses_count)
  const mediaCountText = formatCount(profile.media_count)
  const homeUrl = profile.screen_name
    ? `https://x.com/${profile.screen_name}`
    : ''

  return (
    <Card className="gap-0 overflow-clip p-0">
      <div className="relative h-24 w-full overflow-clip bg-[linear-gradient(135deg,#181c24_0%,#0c0f15_55%,#050608_100%)] sm:h-28">
        {isSafeHttpUrl(profile.banner_url) && (
          <ProxiedMediaThumb
            key={profile.banner_url}
            candidates={[profile.banner_url]}
            platform="twitter"
            alt={`${profile.name || profile.screen_name} 主页横幅`}
            eager
          />
        )}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/55 via-black/15 to-transparent"
        />

        <div className="absolute top-2.5 right-3 z-10 flex items-center gap-1.5">
          {profileImages.length > 0 && (
            <Button
              type="button"
              variant="subtle"
              size="xs"
              onClick={() => onInspectMedia(profileImages, 0)}
              className="border-white/20 bg-slate-950/65 text-white backdrop-blur-sm hover:bg-slate-900/85 hover:text-white"
            >
              <Maximize2 className="size-3" />
              <span>预览头像 / 横幅</span>
            </Button>
          )}
          {homeUrl && (
            <Button
              asChild
              variant="subtle"
              size="xs"
              className="border-white/20 bg-slate-950/65 text-white backdrop-blur-sm hover:bg-slate-900/85 hover:text-white"
            >
              <a href={homeUrl} target="_blank" rel="noopener noreferrer">
                <ExternalLink className="size-3" />
                <span>X 主页</span>
              </a>
            </Button>
          )}
        </div>
      </div>

      <div className="flex flex-col gap-2.5 px-4 pt-2.5 pb-4 sm:px-5">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="flex min-w-0 items-end gap-3">
            <button
              type="button"
              disabled={!isSafeHttpUrl(profile.avatar_url)}
              title={
                isSafeHttpUrl(profile.avatar_url)
                  ? '点击放大查看高清头像原图'
                  : undefined
              }
              onClick={() => {
                if (profileImages.length > 0) {
                  onInspectMedia(profileImages, 0)
                }
              }}
              className="-mt-9 shrink-0 cursor-pointer rounded-full ring-4 ring-[var(--bg-surface)] transition-transform hover:scale-103 disabled:cursor-default"
            >
              <ProxiedAvatar
                key={profile.avatar_url || profile.screen_name}
                src={profile.avatar_url}
                name={profile.name || profile.screen_name}
                platform="twitter"
                sizeClass="size-15 text-base"
              />
            </button>

            <div className="min-w-0 pb-0.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <h2 className="m-0 truncate text-base font-bold text-[var(--text-primary)]">
                  {profile.name || `@${profile.screen_name}`}
                </h2>
                <Badge platform="twitter" className="px-2 py-0 text-[0.68rem]">
                  X (Twitter)
                </Badge>
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-[var(--text-muted)]">
                {profile.screen_name && (
                  <span className="font-medium text-[var(--text-secondary)]">
                    @{profile.screen_name}
                  </span>
                )}
                {profile.rest_id && (
                  <code className="rounded bg-[var(--bg-subtle)] px-1.5 py-px text-[0.68rem]">
                    UID: {profile.rest_id}
                  </code>
                )}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            {statusesText !== null && (
              <span className="inline-flex items-center gap-1.5 rounded-[9px] bg-[var(--bg-subtle)] px-2.75 py-1">
                <span className="text-[var(--text-muted)]">总推文</span>
                <strong className="font-bold text-[var(--text-primary)] tabular-nums">
                  {statusesText}
                </strong>
              </span>
            )}
            {mediaCountText !== null && (
              <span className="inline-flex items-center gap-1.5 rounded-[9px] bg-[var(--bg-subtle)] px-2.75 py-1">
                <span className="text-[var(--text-muted)]">媒体推文</span>
                <strong className="font-bold text-[var(--text-primary)] tabular-nums">
                  {mediaCountText}
                </strong>
              </span>
            )}
          </div>
        </div>

        {profile.description && (
          <p className="m-0 line-clamp-3 text-xs leading-relaxed whitespace-pre-wrap text-[var(--text-secondary)]">
            {profile.description}
          </p>
        )}
      </div>
    </Card>
  )
}

const DOUYIN_GUIDE_TILES = [
  {
    title: '抖音号',
    desc: '如 123456789',
    icon: User,
    iconTone: 'bg-indigo-500/15 text-indigo-400',
  },
  {
    title: '主页分享口令 / 链接',
    desc: '抖音 App「分享主页」',
    icon: Link2,
    iconTone: 'bg-sky-500/15 text-sky-400',
  },
  {
    title: 'sec_uid',
    desc: '作者唯一标识',
    icon: Code2,
    iconTone: 'bg-amber-500/15 text-amber-400',
  },
  {
    title: '当前登录账号',
    desc: '需先完成抖音扫码会话',
    icon: QrCode,
    iconTone: 'bg-emerald-500/15 text-emerald-400',
  },
] as const

const TWITTER_GUIDE_TILES = [
  {
    title: '@用户名 或 主页链接',
    desc: '如 @NASA 或 x.com/NASA，支持仅媒体与含转推',
    icon: User,
    iconTone: 'bg-sky-500/15 text-sky-400',
  },
  {
    title: '亮点与喜欢列表',
    desc: '支持 Highlights 精选及本人账号 Likes 媒体',
    icon: Sparkles,
    iconTone: 'bg-amber-500/15 text-amber-400',
  },
  {
    title: '#话题标签与高级搜索',
    desc: '如 #AI + min_faves:100，支持热门 / 最新切换',
    icon: Search,
    iconTone: 'bg-indigo-500/15 text-indigo-400',
  },
  {
    title: 'Cookie / cookies.txt',
    desc: '填入 auth_token + ct0 或一键导入 cookies.txt',
    icon: KeyRound,
    iconTone: 'bg-emerald-500/15 text-emerald-400',
  },
] as const

export function DouyinHomePanel() {
  const {
    theme,
    credentials,
    authSessions,
    douyinHomePrefill,
    clearDouyinHomePrefill,
    navigateToDouyinHome,
    openAuthForPlatform,
    openApiKeyPrompt,
    openCredentialsSettings,
    openLightbox,
    openWorkDetail,
    setAuthRequired,
    showToast,
  } = useApp()

  const douyinSession = authSessions.douyin
  const isDouyinLoggedIn = Boolean(douyinSession?.logged_in)
  const twitterCookieValidation = useMemo(
    () =>
      validatePlatformCookie(
        'twitter',
        credentials.platformCookies.twitter || '',
      ),
    [credentials.platformCookies.twitter],
  )
  const isTwitterCookieReady = twitterCookieValidation.status === 'ok'

  const [imageDownloadFormat, setImageDownloadFormat] =
    useImageDownloadFormat('author')

  const [activePlatform, setActivePlatform] =
    useState<AuthorCollectionPlatform>('douyin')
  const [inputValue, setInputValue] = useState('')
  const [pageSize, setPageSize] = useState<number>(18)

  // X (Twitter) specific timeline & search controls
  const [twitterCategory, setTwitterCategory] =
    useState<TwitterUiCategory>('media')
  const [twitterSearchOrder, setTwitterSearchOrder] =
    useState<TwitterSearchOrder>('search')
  const [twitterFilter, setTwitterFilter] = useState('')
  const [startDate, setStartDate] = useState('')
  const [endDate, setEndDate] = useState('')

  // Active pagination & result state
  const [activeQuery, setActiveQuery] = useState('')
  const [secUid, setSecUid] = useState('')
  const [nextDouyinCursor, setNextDouyinCursor] = useState<number | string>(0)
  const [nextTwitterCursor, setNextTwitterCursor] = useState('')
  const [twitterScreenName, setTwitterScreenName] = useState('')
  const [twitterUserId, setTwitterUserId] = useState('')
  const [twitterProfile, setTwitterProfile] =
    useState<TwitterUserProfile | null>(null)
  const [hasMore, setHasMore] = useState(false)
  const [hasFetchedOnce, setHasFetchedOnce] = useState(false)
  const [loadedWorks, setLoadedWorks] = useState<LoadedAuthorWork[]>([])

  const [isLoadingInitial, setIsLoadingInitial] = useState(false)
  const [isLoadingMore, setIsLoadingMore] = useState(false)
  const [errorState, setErrorState] =
    useState<AuthorCollectionErrorState | null>(null)

  const [selectedIndices, setSelectedIndices] = useState<Set<number>>(
    () => new Set(),
  )
  const [isDispatchingDownload, setIsDispatchingDownload] = useState(false)
  const [lastPrefill, setLastPrefill] = useState('')
  const [activeBucketKey, setActiveBucketKey] = useState('')
  const [snapshotCache, setSnapshotCache] = useState<
    Record<string, AuthorCollectionSnapshot>
  >(() => ({}))
  const [returnStack, setReturnStack] = useState<AuthorCollectionSnapshot[]>([])
  const [immersiveState, setImmersiveState] = useState<{
    open: boolean
    workIndex: number
    mediaIndex: number
  }>({
    open: false,
    workIndex: 0,
    mediaIndex: 0,
  })
  const [autoFetchTarget, setAutoFetchTarget] = useState<{
    parsed: ParsedPrefillTarget
    count: number
    imageFormat: ImageDownloadFormat
    seq: number
  } | null>(null)

  const lastToggledIndexRef = useRef<number>(-1)
  const workSeqCounterRef = useRef<number>(0)
  const abortControllerRef = useRef<AbortController | null>(null)
  const dispatchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const latestRetryRef = useRef<() => void>(() => {})

  const resetResultsState = useCallback(() => {
    setSecUid('')
    setNextDouyinCursor(0)
    setNextTwitterCursor('')
    setTwitterScreenName('')
    setTwitterUserId('')
    setTwitterProfile(null)
    setHasMore(false)
    setHasFetchedOnce(false)
    setLoadedWorks([])
    setSelectedIndices(new Set())
    lastToggledIndexRef.current = -1
    setErrorState(null)
  }, [])

  const buildCurrentSnapshot = (): AuthorCollectionSnapshot | null => {
    if ((!hasFetchedOnce && loadedWorks.length === 0) || !activeBucketKey) {
      return null
    }
    return {
      bucketKey: activeBucketKey,
      label: buildSnapshotDisplayLabel({
        platform: activePlatform,
        twitterCategory,
        activeQuery,
        twitterProfile,
        twitterScreenName,
        loadedWorks,
        douyinNickname: douyinSession?.user?.nickname,
      }),
      platform: activePlatform,
      twitterCategory,
      twitterSearchOrder,
      twitterFilter,
      startDate,
      endDate,
      inputValue:
        activePlatform === 'twitter' && twitterCategory === 'likes'
          ? ''
          : activeQuery || inputValue,
      activeQuery,
      secUid,
      nextDouyinCursor,
      nextTwitterCursor,
      twitterScreenName,
      twitterUserId,
      twitterProfile,
      hasMore,
      hasFetchedOnce,
      loadedWorks,
      selectedIndices: [...selectedIndices],
    }
  }

  // Adjust state during render when a cross-view Author Collection prefill arrives
  const incomingPrefill = douyinHomePrefill.trim()
  if (incomingPrefill && incomingPrefill !== lastPrefill) {
    const parsed = parseIncomingAuthorPrefill(incomingPrefill)
    const nextBucketKey = computeCollectionBucketKey({
      platform: parsed.platform,
      query:
        parsed.platform === 'twitter' && parsed.twitterCategory === 'likes'
          ? 'self'
          : parsed.query,
      twitterCategory: parsed.twitterCategory,
      twitterSearchOrder: parsed.twitterSearchOrder,
      twitterFilter: '',
      startDate: '',
      endDate: '',
    })

    const currentSnap = buildCurrentSnapshot()
    if (currentSnap && currentSnap.bucketKey !== nextBucketKey) {
      setSnapshotCache((prev) => ({
        ...prev,
        [currentSnap.bucketKey]: currentSnap,
      }))
      setReturnStack((prev) =>
        [
          ...prev.filter((s) => s.bucketKey !== currentSnap.bucketKey),
          currentSnap,
        ].slice(-8),
      )
    }

    setLastPrefill(incomingPrefill)
    setActivePlatform(parsed.platform)
    if (parsed.platform === 'twitter') {
      setTwitterCategory(parsed.twitterCategory)
      setTwitterSearchOrder(parsed.twitterSearchOrder)
    }
    setInputValue(
      parsed.platform === 'twitter' && parsed.twitterCategory === 'likes'
        ? ''
        : parsed.query,
    )
    setActiveQuery(
      parsed.platform === 'twitter' && parsed.twitterCategory === 'likes'
        ? 'self'
        : parsed.query,
    )
    setActiveBucketKey(nextBucketKey)
    setSecUid('')
    setNextDouyinCursor(0)
    setNextTwitterCursor('')
    setTwitterScreenName('')
    setTwitterUserId('')
    setTwitterProfile(null)
    setHasMore(false)
    setHasFetchedOnce(false)
    setLoadedWorks([])
    setSelectedIndices(new Set())
    setErrorState(null)
    setImmersiveState((prev) => (prev.open ? { ...prev, open: false } : prev))
    setIsLoadingInitial(true)
    setAutoFetchTarget((prev) => ({
      parsed,
      count: pageSize,
      imageFormat: imageDownloadFormat,
      seq: (prev?.seq ?? 0) + 1,
    }))
  } else if (!incomingPrefill && lastPrefill !== '') {
    setLastPrefill('')
  }

  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort()
      if (dispatchTimerRef.current) {
        clearTimeout(dispatchTimerRef.current)
      }
    }
  }, [])

  const applyRestoredSnapshot = useCallback(
    (snap: AuthorCollectionSnapshot, preserveOtherInput = false) => {
      setActivePlatform(snap.platform)
      if (snap.platform === 'twitter') {
        setTwitterCategory(snap.twitterCategory)
        setTwitterSearchOrder(snap.twitterSearchOrder)
        setTwitterFilter(snap.twitterFilter)
        setStartDate(snap.startDate)
        setEndDate(snap.endDate)
      }
      if (!preserveOtherInput && snap.inputValue) {
        setInputValue(snap.inputValue)
      }
      setActiveBucketKey(snap.bucketKey)
      setActiveQuery(snap.activeQuery)
      setSecUid(snap.secUid)
      setNextDouyinCursor(snap.nextDouyinCursor)
      setNextTwitterCursor(snap.nextTwitterCursor)
      setTwitterScreenName(snap.twitterScreenName)
      setTwitterUserId(snap.twitterUserId)
      setTwitterProfile(snap.twitterProfile)
      setHasMore(snap.hasMore)
      setHasFetchedOnce(snap.hasFetchedOnce)
      setLoadedWorks(snap.loadedWorks)
      setSelectedIndices(new Set(snap.selectedIndices))
      lastToggledIndexRef.current = -1
      setErrorState(null)
    },
    [],
  )

  const handleSwitchTwitterCategory = useCallback(
    (nextCat: TwitterUiCategory) => {
      if (nextCat === twitterCategory) return
      abortControllerRef.current?.abort()
      abortControllerRef.current = null
      setIsLoadingInitial(false)
      setIsLoadingMore(false)

      let nextCache = snapshotCache
      if ((hasFetchedOnce || loadedWorks.length > 0) && activeBucketKey) {
        const snap: AuthorCollectionSnapshot = {
          bucketKey: activeBucketKey,
          label: buildSnapshotDisplayLabel({
            platform: activePlatform,
            twitterCategory,
            activeQuery,
            twitterProfile,
            twitterScreenName,
            loadedWorks,
            douyinNickname: douyinSession?.user?.nickname,
          }),
          platform: activePlatform,
          twitterCategory,
          twitterSearchOrder,
          twitterFilter,
          startDate,
          endDate,
          inputValue:
            twitterCategory === 'likes' ? '' : activeQuery || inputValue,
          activeQuery,
          secUid,
          nextDouyinCursor,
          nextTwitterCursor,
          twitterScreenName,
          twitterUserId,
          twitterProfile,
          hasMore,
          hasFetchedOnce,
          loadedWorks,
          selectedIndices: [...selectedIndices],
        }
        nextCache = { ...snapshotCache, [activeBucketKey]: snap }
        setSnapshotCache(nextCache)
      }

      const candidateKey = computeCollectionBucketKey({
        platform: 'twitter',
        query: nextCat === 'likes' ? 'self' : inputValue,
        twitterCategory: nextCat,
        twitterSearchOrder,
        twitterFilter,
        startDate,
        endDate,
      })

      const cached = candidateKey ? nextCache[candidateKey] : undefined
      if (cached) {
        applyRestoredSnapshot(cached, nextCat === 'likes')
        setReturnStack((prev) =>
          prev.filter((s) => s.bucketKey !== cached.bucketKey),
        )
        return
      }

      setTwitterCategory(nextCat)
      setActiveBucketKey('')
      setActiveQuery('')
      resetResultsState()
    },
    [
      activeBucketKey,
      activePlatform,
      activeQuery,
      applyRestoredSnapshot,
      douyinSession?.user?.nickname,
      endDate,
      hasFetchedOnce,
      hasMore,
      inputValue,
      loadedWorks,
      nextDouyinCursor,
      nextTwitterCursor,
      resetResultsState,
      secUid,
      selectedIndices,
      snapshotCache,
      startDate,
      twitterCategory,
      twitterFilter,
      twitterProfile,
      twitterScreenName,
      twitterSearchOrder,
      twitterUserId,
    ],
  )

  const handlePopReturnStack = useCallback(() => {
    if (returnStack.length === 0) return
    abortControllerRef.current?.abort()
    abortControllerRef.current = null
    setIsLoadingInitial(false)
    setIsLoadingMore(false)

    if ((hasFetchedOnce || loadedWorks.length > 0) && activeBucketKey) {
      const snap: AuthorCollectionSnapshot = {
        bucketKey: activeBucketKey,
        label: buildSnapshotDisplayLabel({
          platform: activePlatform,
          twitterCategory,
          activeQuery,
          twitterProfile,
          twitterScreenName,
          loadedWorks,
          douyinNickname: douyinSession?.user?.nickname,
        }),
        platform: activePlatform,
        twitterCategory,
        twitterSearchOrder,
        twitterFilter,
        startDate,
        endDate,
        inputValue:
          activePlatform === 'twitter' && twitterCategory === 'likes'
            ? ''
            : activeQuery || inputValue,
        activeQuery,
        secUid,
        nextDouyinCursor,
        nextTwitterCursor,
        twitterScreenName,
        twitterUserId,
        twitterProfile,
        hasMore,
        hasFetchedOnce,
        loadedWorks,
        selectedIndices: [...selectedIndices],
      }
      setSnapshotCache((prev) => ({ ...prev, [activeBucketKey]: snap }))
    }

    const target = returnStack[returnStack.length - 1]
    setReturnStack((prev) => prev.slice(0, -1))
    applyRestoredSnapshot(
      target,
      target.platform === 'twitter' && target.twitterCategory === 'likes',
    )
  }, [
    activeBucketKey,
    activePlatform,
    activeQuery,
    applyRestoredSnapshot,
    douyinSession?.user?.nickname,
    endDate,
    hasFetchedOnce,
    hasMore,
    inputValue,
    loadedWorks,
    nextDouyinCursor,
    nextTwitterCursor,
    returnStack,
    secUid,
    selectedIndices,
    startDate,
    twitterCategory,
    twitterFilter,
    twitterProfile,
    twitterScreenName,
    twitterSearchOrder,
    twitterUserId,
  ])

  const handleSwitchPlatform = useCallback(
    (nextPlat: AuthorCollectionPlatform) => {
      if (nextPlat === activePlatform) return
      abortControllerRef.current?.abort()
      abortControllerRef.current = null
      setIsLoadingInitial(false)
      setIsLoadingMore(false)

      let nextCache = snapshotCache
      if ((hasFetchedOnce || loadedWorks.length > 0) && activeBucketKey) {
        const snap: AuthorCollectionSnapshot = {
          bucketKey: activeBucketKey,
          label: buildSnapshotDisplayLabel({
            platform: activePlatform,
            twitterCategory,
            activeQuery,
            twitterProfile,
            twitterScreenName,
            loadedWorks,
            douyinNickname: douyinSession?.user?.nickname,
          }),
          platform: activePlatform,
          twitterCategory,
          twitterSearchOrder,
          twitterFilter,
          startDate,
          endDate,
          inputValue:
            activePlatform === 'twitter' && twitterCategory === 'likes'
              ? ''
              : activeQuery || inputValue,
          activeQuery,
          secUid,
          nextDouyinCursor,
          nextTwitterCursor,
          twitterScreenName,
          twitterUserId,
          twitterProfile,
          hasMore,
          hasFetchedOnce,
          loadedWorks,
          selectedIndices: [...selectedIndices],
        }
        nextCache = { ...snapshotCache, [activeBucketKey]: snap }
        setSnapshotCache(nextCache)
      }

      // Clear cross-platform leftover input so user isn't left with e.g. `self` or `douyin.com` in Twitter mode
      let cleanedInput = inputValue
      const trimmed = inputValue.trim()
      if (trimmed) {
        const detected = detectPlatformHint(trimmed)
        if (
          nextPlat === 'twitter' &&
          (trimmed === 'self' ||
            detected === 'douyin' ||
            detected === 'douyinhome')
        ) {
          cleanedInput = ''
          setInputValue('')
        } else if (
          nextPlat === 'douyin' &&
          (detected === 'twitter' ||
            trimmed.startsWith('@') ||
            trimmed.startsWith('#'))
        ) {
          cleanedInput = ''
          setInputValue('')
        }
      }

      const candidateKey = computeCollectionBucketKey({
        platform: nextPlat,
        query:
          nextPlat === 'twitter' && twitterCategory === 'likes'
            ? 'self'
            : cleanedInput,
        twitterCategory,
        twitterSearchOrder,
        twitterFilter,
        startDate,
        endDate,
      })
      const cached = candidateKey ? nextCache[candidateKey] : undefined
      if (cached) {
        applyRestoredSnapshot(
          cached,
          nextPlat === 'twitter' && cached.twitterCategory === 'likes',
        )
        return
      }

      setActivePlatform(nextPlat)
      setActiveBucketKey('')
      setActiveQuery('')
      resetResultsState()
    },
    [
      activeBucketKey,
      activePlatform,
      activeQuery,
      applyRestoredSnapshot,
      douyinSession?.user?.nickname,
      endDate,
      hasFetchedOnce,
      hasMore,
      inputValue,
      loadedWorks,
      nextDouyinCursor,
      nextTwitterCursor,
      resetResultsState,
      secUid,
      selectedIndices,
      snapshotCache,
      startDate,
      twitterCategory,
      twitterFilter,
      twitterProfile,
      twitterScreenName,
      twitterSearchOrder,
      twitterUserId,
    ],
  )

  const applyQuickDatePreset = useCallback((days: number | null) => {
    if (days === null) {
      setStartDate('')
      setEndDate('')
      return
    }
    const end = new Date()
    const start = new Date(end.getTime() - (days - 1) * 86_400_000)
    setStartDate(formatLocalISODate(start))
    setEndDate(formatLocalISODate(end))
  }, [])

  const applyCollectionResponse = useCallback(
    (
      res: Awaited<ReturnType<typeof parseDouyinHome>>,
      targetPlatform: AuthorCollectionPlatform,
      isLoadMore: boolean,
    ) => {
      if (!res.ok) {
        if (res.isServerApiKeyUnauthorized) {
          setAuthRequired(true)
          openApiKeyPrompt()
        }
        showToast(res.msg || '主页作品采集失败', 'error')
        if (!isLoadMore) {
          setErrorState({
            code: res.code,
            msg: res.msg || '主页作品采集失败',
            platform: targetPlatform,
            isServerApiKeyUnauthorized: res.isServerApiKeyUnauthorized,
          })
        }
        return
      }

      const items = Array.isArray(res.data) ? res.data : []
      const pagination = res.pagination || {}

      setHasFetchedOnce(true)
      setHasMore(Boolean(pagination.has_more))

      if (targetPlatform === 'douyin') {
        setNextDouyinCursor(pagination.max_cursor ?? 0)
        if (pagination.sec_uid) {
          setSecUid(pagination.sec_uid)
        }
      } else {
        setNextTwitterCursor(pagination.cursor || '')
        if (pagination.screen_name) {
          setTwitterScreenName(pagination.screen_name)
        }
        if (pagination.user_id) {
          setTwitterUserId(pagination.user_id)
        }
        if (pagination.profile) {
          const incomingProf = pagination.profile
          setTwitterProfile((prev) => {
            if (!isLoadMore || !prev) return incomingProf
            // Pagination requests pass `user_id` to skip re-fetching `UserByScreenName`; preserve rich first-page profile fields
            if (!incomingProf.avatar_url && prev.avatar_url) {
              return prev
            }
            return incomingProf
          })
        }
      }

      const wrapped: LoadedAuthorWork[] = items.map((media) => {
        workSeqCounterRef.current += 1
        return {
          uid: `${targetPlatform}_work_${workSeqCounterRef.current}_${media.create_time || 0}`,
          media,
          platform: targetPlatform,
        }
      })

      setLoadedWorks((prev) => {
        if (!isLoadMore) return wrapped
        const existingKeys = new Set<string>()
        for (const entry of prev) {
          const k = getWorkDedupeKey(entry.media)
          if (k) existingKeys.add(k)
        }
        const dedupedNext = wrapped.filter((entry) => {
          const k = getWorkDedupeKey(entry.media)
          if (!k) return true
          if (existingKeys.has(k)) return false
          existingKeys.add(k)
          return true
        })
        return [...prev, ...dedupedNext]
      })
    },
    [openApiKeyPrompt, setAuthRequired, showToast],
  )

  const applyCollectionException = useCallback(
    (
      err: unknown,
      targetPlatform: AuthorCollectionPlatform,
      isLoadMore: boolean,
    ) => {
      const msg = err instanceof Error ? err.message : '主页采集请求失败'
      showToast(msg, 'error')
      if (!isLoadMore) {
        setErrorState({
          code: 500,
          msg,
          platform: targetPlatform,
          isServerApiKeyUnauthorized: false,
        })
      }
    },
    [showToast],
  )

  const executeDouyinRequest = useCallback(
    async (
      query: string,
      isLoadMore: boolean,
      currentPageSize: number,
      currentSecUid: string,
      currentCursor: number | string,
    ) => {
      abortControllerRef.current?.abort()
      const controller = new AbortController()
      abortControllerRef.current = controller

      const params = buildDouyinHomeParams(
        query,
        isLoadMore,
        currentPageSize,
        currentSecUid,
        currentCursor,
        imageDownloadFormat,
      )

      try {
        const res = await parseDouyinHome(params, controller.signal)
        if (controller.signal.aborted) return
        applyCollectionResponse(res, 'douyin', isLoadMore)
      } catch (err) {
        if (
          controller.signal.aborted ||
          (err instanceof DOMException && err.name === 'AbortError')
        ) {
          return
        }
        applyCollectionException(err, 'douyin', isLoadMore)
      } finally {
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null
        }
        if (!controller.signal.aborted) {
          setIsLoadingInitial(false)
          setIsLoadingMore(false)
        }
      }
    },
    [applyCollectionException, applyCollectionResponse, imageDownloadFormat],
  )

  const executeTwitterRequest = useCallback(
    async (opts: BuildTwitterParamsInput) => {
      abortControllerRef.current?.abort()
      const controller = new AbortController()
      abortControllerRef.current = controller

      const params = buildTwitterTimelineParams(opts)

      try {
        const res = await parseTwitterTimeline(params, controller.signal)
        if (controller.signal.aborted) return
        applyCollectionResponse(res, 'twitter', opts.isLoadMore)
      } catch (err) {
        if (
          controller.signal.aborted ||
          (err instanceof DOMException && err.name === 'AbortError')
        ) {
          return
        }
        applyCollectionException(err, 'twitter', opts.isLoadMore)
      } finally {
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null
        }
        if (!controller.signal.aborted) {
          setIsLoadingInitial(false)
          setIsLoadingMore(false)
        }
      }
    },
    [applyCollectionException, applyCollectionResponse],
  )

  const fetchCollectionPage = useCallback(
    async (isLoadMore = false, overrideQuery?: string) => {
      const query = (
        overrideQuery !== undefined
          ? overrideQuery
          : isLoadMore
            ? activeQuery || inputValue
            : inputValue
      ).trim()

      if (activePlatform === 'douyin') {
        if (!isLoadMore && !query) {
          showToast(
            '请输入抖音号、抖音用户主页分享文案/链接或 sec_uid',
            'error',
          )
          return
        }
        if (!isLoadMore) {
          const nextBucket = computeCollectionBucketKey({
            platform: 'douyin',
            query,
            twitterCategory,
            twitterSearchOrder,
            twitterFilter,
            startDate,
            endDate,
          })
          if (
            (hasFetchedOnce || loadedWorks.length > 0) &&
            activeBucketKey &&
            activeBucketKey !== nextBucket
          ) {
            const snap: AuthorCollectionSnapshot = {
              bucketKey: activeBucketKey,
              label: buildSnapshotDisplayLabel({
                platform: activePlatform,
                twitterCategory,
                activeQuery,
                twitterProfile,
                twitterScreenName,
                loadedWorks,
                douyinNickname: douyinSession?.user?.nickname,
              }),
              platform: activePlatform,
              twitterCategory,
              twitterSearchOrder,
              twitterFilter,
              startDate,
              endDate,
              inputValue: activeQuery || inputValue,
              activeQuery,
              secUid,
              nextDouyinCursor,
              nextTwitterCursor,
              twitterScreenName,
              twitterUserId,
              twitterProfile,
              hasMore,
              hasFetchedOnce,
              loadedWorks,
              selectedIndices: [...selectedIndices],
            }
            setSnapshotCache((prev) => ({ ...prev, [activeBucketKey]: snap }))
          }
          if (overrideQuery !== undefined) {
            setInputValue(query)
          }
          setActiveBucketKey(nextBucket)
          setActiveQuery(query)
          resetResultsState()
          setIsLoadingInitial(true)
          await executeDouyinRequest(query, false, pageSize, '', 0)
        } else {
          setIsLoadingMore(true)
          await executeDouyinRequest(
            query,
            true,
            pageSize,
            secUid,
            nextDouyinCursor,
          )
        }
        return
      }

      // X (Twitter) mode validation (`likes` auto-resolves current Cookie account without requiring a username)
      const effectiveTwitterQuery =
        twitterCategory === 'likes' ? 'self' : query

      if (!isLoadMore && !effectiveTwitterQuery) {
        showToast(
          twitterCategory === 'search'
            ? '请输入 X #话题标签、搜索关键词或粘贴 x.com/search 链接'
            : '请输入 X @用户名（如 @NASA）、粘贴主页链接，或点击下方「拉取当前账号」',
          'error',
        )
        return
      }

      if (
        twitterCategory !== 'likes' &&
        startDate &&
        endDate &&
        startDate > endDate
      ) {
        showToast('时间范围起始日期不能晚于结束日期', 'error')
        return
      }

      if (!isLoadMore) {
        const nextBucket = computeCollectionBucketKey({
          platform: 'twitter',
          query: effectiveTwitterQuery,
          twitterCategory,
          twitterSearchOrder,
          twitterFilter,
          startDate,
          endDate,
        })
        if (
          (hasFetchedOnce || loadedWorks.length > 0) &&
          activeBucketKey &&
          activeBucketKey !== nextBucket
        ) {
          const snap: AuthorCollectionSnapshot = {
            bucketKey: activeBucketKey,
            label: buildSnapshotDisplayLabel({
              platform: activePlatform,
              twitterCategory,
              activeQuery,
              twitterProfile,
              twitterScreenName,
              loadedWorks,
              douyinNickname: douyinSession?.user?.nickname,
            }),
            platform: activePlatform,
            twitterCategory,
            twitterSearchOrder,
            twitterFilter,
            startDate,
            endDate,
            inputValue:
              twitterCategory === 'likes' ? '' : activeQuery || inputValue,
            activeQuery,
            secUid,
            nextDouyinCursor,
            nextTwitterCursor,
            twitterScreenName,
            twitterUserId,
            twitterProfile,
            hasMore,
            hasFetchedOnce,
            loadedWorks,
            selectedIndices: [...selectedIndices],
          }
          setSnapshotCache((prev) => ({ ...prev, [activeBucketKey]: snap }))
        }
        if (overrideQuery !== undefined && twitterCategory !== 'likes') {
          setInputValue(query)
        }
        setActiveBucketKey(nextBucket)
        setActiveQuery(effectiveTwitterQuery)
        resetResultsState()
        setIsLoadingInitial(true)
        await executeTwitterRequest({
          query: effectiveTwitterQuery,
          category: twitterCategory,
          searchOrder: twitterSearchOrder,
          searchFilter: twitterFilter,
          startDate,
          endDate,
          isLoadMore: false,
          count: pageSize,
          currentCursor: '',
          cachedScreenName: '',
          cachedUserId: '',
          imageFormat: imageDownloadFormat,
        })
      } else {
        setIsLoadingMore(true)
        await executeTwitterRequest({
          query: effectiveTwitterQuery,
          category: twitterCategory,
          searchOrder: twitterSearchOrder,
          searchFilter: twitterFilter,
          startDate,
          endDate,
          isLoadMore: true,
          count: pageSize,
          currentCursor: nextTwitterCursor,
          cachedScreenName: twitterScreenName,
          cachedUserId: twitterUserId,
          imageFormat: imageDownloadFormat,
        })
      }
    },
    [
      activeBucketKey,
      activePlatform,
      activeQuery,
      douyinSession?.user?.nickname,
      endDate,
      executeDouyinRequest,
      executeTwitterRequest,
      hasFetchedOnce,
      hasMore,
      imageDownloadFormat,
      inputValue,
      loadedWorks,
      nextDouyinCursor,
      nextTwitterCursor,
      pageSize,
      resetResultsState,
      secUid,
      selectedIndices,
      showToast,
      startDate,
      twitterCategory,
      twitterFilter,
      twitterProfile,
      twitterScreenName,
      twitterSearchOrder,
      twitterUserId,
    ],
  )

  useEffect(() => {
    latestRetryRef.current = () => {
      void fetchCollectionPage(false, activeQuery || inputValue)
    }
  }, [fetchCollectionPage, activeQuery, inputValue])

  // Synchronize external network fetch when cross-view prefill target arrives
  useEffect(() => {
    if (!autoFetchTarget) return
    lastToggledIndexRef.current = -1
    clearDouyinHomePrefill()

    abortControllerRef.current?.abort()
    const controller = new AbortController()
    abortControllerRef.current = controller

    const { parsed, count, imageFormat } = autoFetchTarget
    const requestPromise =
      parsed.platform === 'twitter'
        ? parseTwitterTimeline(
            buildTwitterTimelineParams({
              query: parsed.query,
              category: parsed.twitterCategory,
              searchOrder: parsed.twitterSearchOrder,
              searchFilter: '',
              startDate: '',
              endDate: '',
              isLoadMore: false,
              count,
              currentCursor: '',
              cachedScreenName: '',
              cachedUserId: '',
              imageFormat,
            }),
            controller.signal,
          )
        : parseDouyinHome(
            buildDouyinHomeParams(parsed.query, false, count, '', 0, imageFormat),
            controller.signal,
          )

    requestPromise
      .then((res) => {
        if (controller.signal.aborted) return
        applyCollectionResponse(res, parsed.platform, false)
      })
      .catch((err: unknown) => {
        if (
          controller.signal.aborted ||
          (err instanceof DOMException && err.name === 'AbortError')
        ) {
          return
        }
        applyCollectionException(err, parsed.platform, false)
      })
      .finally(() => {
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null
        }
        if (!controller.signal.aborted) {
          setIsLoadingInitial(false)
          setIsLoadingMore(false)
        }
      })

    return () => {
      controller.abort()
    }
  }, [
    autoFetchTarget,
    clearDouyinHomePrefill,
    applyCollectionResponse,
    applyCollectionException,
  ])

  const handleCancelFetch = useCallback(() => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort()
      abortControllerRef.current = null
      setIsLoadingInitial(false)
      setIsLoadingMore(false)
      showToast('已取消主页采集请求', 'info')
    }
  }, [showToast])

  const handleFetchSelf = useCallback(() => {
    setInputValue('self')
    void fetchCollectionPage(false, 'self')
  }, [fetchCollectionPage])

  // Shift+Click range multi-select
  const handleToggleWorkSelection = useCallback(
    (index: number, nextChecked: boolean, shiftKey: boolean) => {
      const last = lastToggledIndexRef.current
      setSelectedIndices((prev) => {
        const next = new Set(prev)
        if (
          shiftKey &&
          last >= 0 &&
          last !== index &&
          last < loadedWorks.length
        ) {
          const [from, to] = last < index ? [last, index] : [index, last]
          for (let i = from; i <= to; i++) {
            if (nextChecked) next.add(i)
            else next.delete(i)
          }
        } else if (nextChecked) {
          next.add(index)
        } else {
          next.delete(index)
        }
        return next
      })
      lastToggledIndexRef.current = index
    },
    [loadedWorks.length],
  )

  const handleSelectAllChange = useCallback(
    (checked: boolean) => {
      if (checked) {
        setSelectedIndices(new Set(loadedWorks.map((_, i) => i)))
      } else {
        setSelectedIndices(new Set())
      }
      lastToggledIndexRef.current = -1
    },
    [loadedWorks],
  )

  const handleClearSelection = useCallback(() => {
    setSelectedIndices(new Set())
    lastToggledIndexRef.current = -1
  }, [])

  const selectedEntries = useMemo(
    () =>
      [...selectedIndices]
        .toSorted((a, b) => a - b)
        .map((idx) => loadedWorks[idx])
        .filter((entry): entry is LoadedAuthorWork => Boolean(entry)),
    [selectedIndices, loadedWorks],
  )

  const selectedWorks = useMemo(
    () => selectedEntries.map((e) => e.media),
    [selectedEntries],
  )

  const selectedDownloadTasks = useMemo(() => {
    const seen = new Set<string>()
    const out: MediaDownloadItem[] = []
    for (const entry of selectedEntries) {
      for (const task of collectWorkDownloadTasks(
        entry.media,
        entry.platform,
      )) {
        const key = `${task.mediaType}:${task.url}`
        if (!seen.has(key)) {
          seen.add(key)
          out.push(task)
        }
      }
    }
    return out
  }, [selectedEntries])

  const handleCopySingleWorkLink = useCallback(
    async (work: MediaData) => {
      const link = resolveWorkPageUrl(work)
      if (!link) {
        showToast('当前作品暂无可复制的作品链接', 'info')
        return
      }
      const ok = await copyTextToClipboard(link)
      showToast(
        ok ? '已复制作品链接' : '复制失败',
        ok ? 'success' : 'error',
      )
    },
    [showToast],
  )

  const handleCopyAllLoadedWorkLinks = useCallback(async () => {
    const links = [
      ...new Set(
        loadedWorks
          .map((item) => resolveWorkPageUrl(item.media))
          .filter(Boolean),
      ),
    ]
    if (links.length === 0) {
      showToast('已加载作品暂无可复制的作品链接', 'info')
      return
    }
    const ok = await copyTextToClipboard(links.join('\n'))
    showToast(
      ok ? `已复制全部 ${links.length} 条作品链接` : '复制失败',
      ok ? 'success' : 'error',
    )
  }, [loadedWorks, showToast])

  const handleCopyAllLoadedUrls = useCallback(async () => {
    const urls = [
      ...new Set(
        loadedWorks.flatMap((item) => collectDirectUrlsFromMedia(item.media)),
      ),
    ]
    if (urls.length === 0) {
      showToast('已加载作品暂无可复制的媒体直链', 'info')
      return
    }
    const ok = await copyTextToClipboard(urls.join('\n'))
    showToast(
      ok ? `已复制 ${urls.length} 条媒体文件直链` : '复制失败',
      ok ? 'success' : 'error',
    )
  }, [loadedWorks, showToast])

  const handleExportLoadedJson = useCallback(() => {
    const isTwitter = activePlatform === 'twitter'
    const payload = isTwitter
      ? {
          code: 200,
          msg: 'X (Twitter) 媒体采集导出',
          platform: 'twitter',
          mode:
            twitterCategory === 'search' ? twitterSearchOrder : twitterCategory,
          screen_name: twitterScreenName || undefined,
          query: activeQuery || undefined,
          profile: twitterProfile || undefined,
          count: loadedWorks.length,
          data: loadedWorks.map((item) => item.media),
        }
      : {
          code: 200,
          msg: '抖音作者主页采集作品导出',
          platform: 'douyinhome',
          sec_uid: secUid,
          count: loadedWorks.length,
          data: loadedWorks.map((item) => item.media),
        }

    const filePrefix = isTwitter
      ? `twitter_${twitterScreenName || twitterCategory}`
      : 'douyinhome'

    downloadBlobFile(
      JSON.stringify(payload, null, 2),
      `${filePrefix}_${Date.now()}.json`,
      'application/json;charset=utf-8',
    )
  }, [
    activePlatform,
    activeQuery,
    loadedWorks,
    secUid,
    twitterCategory,
    twitterProfile,
    twitterScreenName,
    twitterSearchOrder,
  ])

  const handleCopySelectedWorkLinks = useCallback(async () => {
    const links = [
      ...new Set(
        selectedWorks.map((work) => resolveWorkPageUrl(work)).filter(Boolean),
      ),
    ]
    if (links.length === 0) {
      showToast('所选作品没有可复制的作品链接', 'info')
      return
    }
    const ok = await copyTextToClipboard(links.join('\n'))
    showToast(
      ok
        ? links.length === 1
          ? '已复制所选作品链接'
          : `已复制所选 ${links.length} 条作品链接`
        : '复制失败',
      ok ? 'success' : 'error',
    )
  }, [selectedWorks, showToast])

  const handleCopySelectedUrls = useCallback(async () => {
    const urls = [
      ...new Set(selectedWorks.flatMap(collectDirectUrlsFromMedia)),
    ]
    if (urls.length === 0) {
      showToast('所选作品没有可复制的媒体直链', 'info')
      return
    }
    const ok = await copyTextToClipboard(urls.join('\n'))
    showToast(
      ok ? `已复制所选作品 ${urls.length} 条媒体文件直链` : '复制失败',
      ok ? 'success' : 'error',
    )
  }, [selectedWorks, showToast])

  const handleDownloadSelected = useCallback(async () => {
    if (selectedWorks.length === 0) {
      showToast('请先勾选需要下载的作品', 'info')
      return
    }
    if (selectedDownloadTasks.length === 0) {
      showToast('所选作品没有可下载的媒体文件', 'info')
      return
    }

    const etaSec = Math.ceil(
      (selectedDownloadTasks.length * DOWNLOAD_STAGGER_MS) / 1000,
    )
    if (
      selectedDownloadTasks.length > DOWNLOAD_CONFIRM_THRESHOLD &&
      !window.confirm(
        `即将依次下载 ${selectedWorks.length} 个作品共 ${selectedDownloadTasks.length} 个文件（图片格式：${getFormatShortLabel(imageDownloadFormat)}，约 ${etaSec} 秒内触发完毕），确定继续？`,
      )
    ) {
      return
    }

    const fmtLabel = getFormatShortLabel(imageDownloadFormat)
    showToast(
      `已开始下载 ${selectedWorks.length} 个作品共 ${selectedDownloadTasks.length} 个文件（图片以 ${fmtLabel} 保存）；如浏览器询问“下载多个文件”，请选择允许`,
      'success',
    )

    setIsDispatchingDownload(true)
    if (dispatchTimerRef.current) {
      clearTimeout(dispatchTimerRef.current)
      dispatchTimerRef.current = null
    }
    try {
      const res = await dispatchMediaDownloads(
        selectedDownloadTasks,
        imageDownloadFormat,
        DOWNLOAD_STAGGER_MS,
      )
      const waitMs =
        res.transcodedCount > 0
          ? 350
          : selectedDownloadTasks.length * DOWNLOAD_STAGGER_MS + 400
      dispatchTimerRef.current = setTimeout(() => {
        setIsDispatchingDownload(false)
        dispatchTimerRef.current = null
      }, waitMs)
    } catch {
      setIsDispatchingDownload(false)
    }
  }, [selectedWorks, selectedDownloadTasks, imageDownloadFormat, showToast])

  const immersiveEntries = useMemo<ImmersiveFeedEntry[]>(
    () =>
      loadedWorks.map((entry) => ({
        uid: entry.uid,
        media: entry.media,
        platform: entry.platform,
        sourceUrl: resolveWorkPageUrl(entry.media) || undefined,
        rawResponse: { code: 200, msg: '解析成功', data: entry.media },
      })),
    [loadedWorks],
  )

  const openImmersiveAt = useCallback((workIndex: number, mediaIndex = 0) => {
    setImmersiveState({
      open: true,
      workIndex,
      mediaIndex,
    })
  }, [])

  const topReturnSnapshot =
    returnStack.length > 0 ? returnStack[returnStack.length - 1] : null
  const totalCount = loadedWorks.length
  const selectedCount = selectedIndices.size
  const allSelected = totalCount > 0 && selectedCount === totalCount

  const someSelected = selectedCount > 0 && selectedCount < totalCount
  const firstAuthor = loadedWorks[0]?.media?.author
  const summaryDisplayName = useMemo(() => {
    if (activePlatform === 'twitter') {
      if (twitterCategory === 'search') {
        return `搜索「${activeQuery || '媒体'}」`
      }
      if (twitterProfile?.name) {
        return `${twitterProfile.name} (@${twitterProfile.screen_name})`
      }
      if (twitterScreenName) {
        return `@${twitterScreenName}`
      }
      return firstAuthor?.name || activeQuery || 'X 创作者'
    }
    return (
      firstAuthor?.name ||
      (activeQuery === 'self'
        ? douyinSession?.user?.nickname || '当前登录账号'
        : secUid || '抖音作者')
    )
  }, [

    activePlatform,
    activeQuery,
    douyinSession?.user?.nickname,
    firstAuthor?.name,
    secUid,
    twitterCategory,
    twitterProfile,
    twitterScreenName,
  ])

  const showEmptyState =
    !isLoadingInitial &&
    !errorState &&
    loadedWorks.length === 0 &&
    !hasFetchedOnce
  const isTwitterMode = activePlatform === 'twitter'
  const isTwitterSearch = isTwitterMode && twitterCategory === 'search'
  const isTwitterLikes = isTwitterMode && twitterCategory === 'likes'

  const dateColorSchemeClass =
    theme === 'dark' ? '[color-scheme:dark]' : '[color-scheme:light]'
  const inputPlaceholder = !isTwitterMode

    ? '输入抖音号（如 123456789）、粘贴抖音主页分享口令/链接 或 sec_uid'
    : isTwitterSearch
      ? '输入 #话题标签（如 #AI）、搜索关键词 或粘贴 x.com/search?q=... 链接'
      : '输入 X @用户名（如 @NASA）、主页链接，或点击下方「拉取当前账号」'
  const submitButtonLabel = !isTwitterMode

    ? '拉取主页作品'
    : isTwitterSearch
      ? '搜索媒体推文'
      : isTwitterLikes
        ? '拉取我的喜欢'
        : '拉取 X 媒体'
  return (
    <section
      id="panel-douyinhome"
      aria-label="媒体解析中心 · 作者主页与搜索采集"
      className="flex flex-col gap-4"
    >
      {/* Top Dual-Platform Switcher & Live Credential Status Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2.5">
        <div
          role="tablist"
          aria-label="主页采集目标平台切换"
          className="flex max-w-full items-center gap-1.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          <button
            type="button"
            role="tab"
            aria-selected={!isTwitterMode}
            onClick={() => handleSwitchPlatform('douyin')}
            className={cn(
              'relative inline-flex shrink-0 cursor-pointer items-center gap-2 rounded-[10px] border px-3 py-1.5 text-xs font-semibold whitespace-nowrap transition-all outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]',
              !isTwitterMode
                ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--text-primary)] shadow-xs after:absolute after:inset-x-2.5 after:bottom-0 after:border-b-2 after:border-[var(--accent)]'
                : 'border-transparent bg-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
            )}
          >
            <PlatformLogo platform="douyin" size="xs" />
            <span>抖音作者主页</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={isTwitterMode}
            onClick={() => handleSwitchPlatform('twitter')}
            className={cn(
              'relative inline-flex shrink-0 cursor-pointer items-center gap-2 rounded-[10px] border px-3 py-1.5 text-xs font-semibold whitespace-nowrap transition-all outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]',
              isTwitterMode
                ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--text-primary)] shadow-xs after:absolute after:inset-x-2.5 after:bottom-0 after:border-b-2 after:border-[var(--accent)]'
                : 'border-transparent bg-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
            )}
          >
            <PlatformLogo platform="twitter" size="xs" />
            <span>X (Twitter) 主页与搜索</span>
          </button>
        </div>

        {/* Contextual Auth / Cookie Pill */}
        {!isTwitterMode ? (
          <button
            type="button"
            id="dyHomeAuthHint"
            title="点击前往「平台登录与 Cookie」管理抖音扫码会话"
            onClick={() =>
              openAuthForPlatform('douyin', {
                returnRoute: AUTHOR_COLLECTION_ROUTE,
              })
            }
            className={cn(
              'inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.75 py-1 text-xs font-semibold transition-all hover:brightness-108',
              isDouyinLoggedIn
                ? 'border-[var(--success-border)] bg-[var(--success-soft)] text-[var(--success)]'
                : 'border-[var(--warning-border)] bg-[var(--warning-soft)] text-[var(--warning)]',
            )}
          >
            <QRPlatformLogo
              platform="douyin"
              size="xs"
              className="size-4 rounded-[4.5px]"
            />
            {isDouyinLoggedIn ? (
              <>
                <span>
                  抖音会话已就绪
                  {douyinSession?.user?.nickname
                    ? ` · ${douyinSession.user.nickname}`
                    : ''}
                </span>
                <CheckCircle2 className="size-3.5 shrink-0" />
              </>
            ) : (
              <span>未检测到抖音会话（点击扫码或配 Cookie）</span>
            )}
          </button>
        ) : (
          <button
            type="button"
            id="xHomeCookieHint"
            title="点击配置 X (Twitter) auth_token + ct0 或导入 Netscape cookies.txt"
            onClick={() => openCredentialsSettings('twitter')}
            className={cn(
              'inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.75 py-1 text-xs font-semibold transition-all hover:brightness-108',
              isTwitterCookieReady
                ? 'border-[var(--success-border)] bg-[var(--success-soft)] text-[var(--success)]'
                : twitterCookieValidation.status === 'warning'
                  ? 'border-[var(--warning-border)] bg-[var(--warning-soft)] text-[var(--warning)]'
                  : 'border-[var(--border-strong)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--text-primary)]',
            )}
          >
            <PlatformLogo
              platform="twitter"
              size="xs"
              className="size-4 rounded-[4.5px]"
            />
            {isTwitterCookieReady ? (
              <>
                <span>X Cookie 已就绪 (auth_token + ct0)</span>
                <CheckCircle2 className="size-3.5 shrink-0" />
              </>
            ) : twitterCookieValidation.status === 'warning' ? (
              <span>X Cookie 缺少必填字段（点击补全）</span>
            ) : (
              <span>配置 X Cookie / 导入 cookies.txt</span>
            )}
          </button>
        )}
      </div>

      {/* Input & Options Composer Card */}
      <Card className="gap-3.5 p-5 sm:px-5.5 sm:py-5">
        {/* X (Twitter) 5-Mode Selector Strip */}
        {isTwitterMode && (
          <div className="flex flex-col gap-2">
            <div
              role="tablist"
              aria-label="X 采集模式选择"
              className="flex max-w-full items-center gap-1.5 overflow-x-auto pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            >
              {TWITTER_CATEGORY_TABS.map((tab) => {
                const Icon = tab.icon
                const selected = twitterCategory === tab.id
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    title={tab.shortHint}
                    onClick={() => handleSwitchTwitterCategory(tab.id)}
                    className={cn(
                      'relative inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-[10px] border px-3 py-1.5 text-xs font-semibold whitespace-nowrap transition-all outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]',
                      selected
                        ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)] after:absolute after:inset-x-2.5 after:bottom-0 after:border-b-2 after:border-[var(--accent)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--text-primary)]',
                    )}
                  >
                    <Icon className="size-3.5 shrink-0" />
                    <span>{tab.label}</span>
                  </button>
                )
              })}
            </div>
          </div>
        )}

        {/* Primary Query Input Row */}
        <div className="flex flex-wrap items-center gap-2.5">
          {isTwitterLikes ? (
            <div className="flex h-11 min-w-[240px] flex-1 items-center gap-2.5 rounded-[12px] border border-[var(--accent-border)] bg-[var(--accent-soft)]/55 px-3.5 text-[0.88rem] text-[var(--text-primary)]">
              <Heart className="size-4 shrink-0 text-[#f91880]" />
              <span className="truncate font-medium">
                已自动关联当前 Cookie 登录账号 · 无需手动输入用户名，直接点击右侧拉取
              </span>
            </div>
          ) : (
            <div className="relative min-w-[240px] flex-1">
              {isTwitterSearch ? (
                <Search className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-[var(--text-muted)]" />
              ) : (
                <User className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-[var(--text-muted)]" />
              )}
              <Input
                id="dyHomeInput"
                type="text"
                spellCheck={false}
                className="h-11 pr-9 pl-10 text-[0.93rem]"
                placeholder={inputPlaceholder}
                value={inputValue}
                onChange={(e) => setInputValue(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    if (!isLoadingInitial) {
                      void fetchCollectionPage(false)
                    }
                  }
                }}
              />
              {inputValue && (
                <button
                  type="button"
                  aria-label="清空输入"
                  onClick={() => setInputValue('')}
                  className="absolute top-1/2 right-2.5 grid size-6 -translate-y-1/2 cursor-pointer place-items-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  <X className="size-3.5" />
                </button>
              )}
            </div>
          )}

          {isLoadingInitial ? (
            <Button
              type="button"
              variant="destructive-ghost"
              size="lg"
              className="h-11"
              onClick={handleCancelFetch}
            >
              <Square className="size-3.5 fill-current" />
              <span>取消采集</span>
            </Button>
          ) : (
            <Button
              type="button"
              id="btnSubmitDyHome"
              variant="primary"
              size="lg"
              className="h-11"
              onClick={() => void fetchCollectionPage(false)}
            >
              <LayoutGrid className="size-4" />
              <span>{submitButtonLabel}</span>
            </Button>
          )}
        </div>

        {/* X (Twitter) Search Sort & Advanced Filter Row */}
        {isTwitterSearch && (
          <div className="flex flex-wrap items-center gap-2.5 rounded-[12px] bg-[var(--bg-subtle)] p-2.75">
            <div className="flex items-center gap-2">
              <Label htmlFor="x-search-order" className="text-xs whitespace-nowrap">
                结果排序
              </Label>
              <Select
                value={twitterSearchOrder}
                onValueChange={(val) =>
                  setTwitterSearchOrder(val as TwitterSearchOrder)
                }
              >
                <SelectTrigger
                  id="x-search-order"
                  size="sm"
                  className="w-[168px] bg-[var(--bg-surface)]"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="search">热门媒体 (Media)</SelectItem>
                  <SelectItem value="media_latest">最新推文 (Latest)</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="relative min-w-[220px] flex-1">
              <Filter className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
              <Input
                id="x-search-filter"
                type="text"
                aria-label="X 高级搜索附加过滤语法"
                spellCheck={false}
                placeholder="可选高级过滤条件，如：min_faves:100 lang:zh -filter:replies"
                value={twitterFilter}
                onChange={(e) => setTwitterFilter(e.target.value)}
                className="h-8 bg-[var(--bg-surface)] pl-8.5 text-xs"
              />
            </div>
          </div>
        )}

        {/* X (Twitter) Date Range Filter Row */}
        {isTwitterMode && (
          <div className="flex flex-wrap items-center gap-2.5 rounded-[12px] bg-[var(--bg-subtle)] px-3 py-2.25 text-xs">
            <div className="inline-flex items-center gap-1.5 font-semibold text-[var(--text-secondary)]">
              <Calendar className="size-3.5 text-[var(--accent-text)]" />
              <span>时间范围</span>
            </div>

            {isTwitterLikes ? (
              <span className="text-[var(--text-muted)]">
                喜欢列表仅限当前 Cookie 登录账号本人，且 X 官方接口不支持按时间范围过滤
              </span>
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Label htmlFor="x-date-start" className="sr-only">
                    起始日期
                  </Label>
                  <input
                    id="x-date-start"
                    type="date"
                    value={startDate}
                    max={endDate || undefined}
                    onChange={(e) => setStartDate(e.target.value)}
                    className={cn(
                      'h-8 rounded-[8px] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)] outline-none focus-visible:border-[var(--accent)] focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]',
                      dateColorSchemeClass,
                    )}
                  />
                  <span className="text-[var(--text-muted)]">至</span>
                  <Label htmlFor="x-date-end" className="sr-only">
                    结束日期
                  </Label>
                  <input
                    id="x-date-end"
                    type="date"
                    value={endDate}
                    min={startDate || undefined}
                    onChange={(e) => setEndDate(e.target.value)}
                    className={cn(
                      'h-8 rounded-[8px] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)] outline-none focus-visible:border-[var(--accent)] focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]',
                      dateColorSchemeClass,
                    )}
                  />
                </div>

                <div className="flex flex-wrap items-center gap-1">
                  <Button
                    type="button"
                    variant={!startDate && !endDate ? 'secondary' : 'ghost'}
                    size="xs"
                    onClick={() => applyQuickDatePreset(null)}
                  >
                    不限
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => applyQuickDatePreset(7)}
                  >
                    近 7 天
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => applyQuickDatePreset(30)}
                  >
                    近 30 天
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => applyQuickDatePreset(365)}
                  >
                    近 1 年
                  </Button>
                </div>
              </>
            )}
          </div>
        )}

        {/* Common Page Size, Image Format & Quick Actions Row */}
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex items-center gap-2">
            <Label htmlFor="dy-home-count" className="whitespace-nowrap">
              单页条数
            </Label>
            <Select
              value={String(pageSize)}
              onValueChange={(val) => setPageSize(Number(val))}
            >
              <SelectTrigger id="dy-home-count" size="sm" className="w-[130px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="12">12 条 / 页</SelectItem>
                <SelectItem value="18">18 条 / 页</SelectItem>
                <SelectItem value="30">30 条 / 页</SelectItem>
                <SelectItem value="50">50 条 / 页</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <div className="flex items-center gap-2">
            <Label htmlFor="dy-home-img-fmt" className="whitespace-nowrap">
              下载图格式
            </Label>
            <Select
              value={imageDownloadFormat}
              onValueChange={(val) =>
                setImageDownloadFormat(val as ImageDownloadFormat)
              }
            >
              <SelectTrigger
                id="dy-home-img-fmt"
                size="sm"
                className="w-[152px]"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {IMAGE_DOWNLOAD_FORMAT_OPTIONS.map((opt) => (
                  <SelectItem key={opt.value} value={opt.value}>
                    {opt.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {!isTwitterMode ? (
            <>
              <span
                aria-hidden="true"
                className="mx-0.5 hidden h-5 w-px bg-[var(--border-strong)] sm:inline-block"
              />
              <Button
                type="button"
                variant="subtle"
                size="sm"
                disabled={isLoadingInitial}
                title="直接采集当前扫码登录抖音账号自己的主页作品"
                onClick={handleFetchSelf}
              >
                <User className="size-3.5" />
                <span>拉取当前账号主页</span>
              </Button>
            </>
          ) : (
            <>
              <span
                aria-hidden="true"
                className="mx-0.5 hidden h-5 w-px bg-[var(--border-strong)] sm:inline-block"
              />
              {!isTwitterSearch && !isTwitterLikes && (
                <Button
                  type="button"
                  variant="subtle"
                  size="sm"
                  disabled={isLoadingInitial}
                  title="无需输入用户名，直接采集当前已配置 X Cookie 所属账号自己的作品"
                  onClick={handleFetchSelf}
                >
                  <User className="size-3.5" />
                  <span>拉取当前账号</span>
                </Button>
              )}
              <Button
                type="button"
                variant="subtle"
                size="sm"
                onClick={() => openCredentialsSettings('twitter')}
                title="打开 X (Twitter) Cookie 配置或一键导入 Netscape cookies.txt"
              >
                <KeyRound className="size-3.5" />
                <span>
                  {isTwitterCookieReady
                    ? '管理 X Cookie / cookies.txt'
                    : '导入 cookies.txt / 填 Cookie'}
                </span>
              </Button>
            </>
          )}

          <span className="ml-auto hidden items-center gap-1 text-xs text-[var(--text-muted)] sm:inline-flex">
            <span>按</span>
            <kbd className="rounded border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[0.7rem]">
              Enter
            </kbd>
            <span>快速提交</span>
          </span>
        </div>
      </Card>

      {/* Initial Loading Card */}
      {isLoadingInitial && (
        <Card className="items-center justify-center gap-3 px-6 py-10 text-center">
          <Loader2 className="size-8 animate-spin text-[var(--accent)]" />
          <p className="text-sm text-[var(--text-secondary)]">
            {isTwitterMode
              ? '正在通过 X GraphQL 签名游标拉取高清无水印媒体与账号资料...'
              : '正在通过抖音登录会话游标拉取作者主页无水印作品...'}
          </p>
        </Card>
      )}

      {/* Error Card */}
      {!isLoadingInitial && errorState && (
        <Card className="items-center gap-3 border-[var(--danger-border)] bg-gradient-to-b from-[var(--danger-soft)] to-[var(--bg-surface)] px-6 py-9 text-center">
          <h3 className="text-base font-bold text-[var(--danger)]">
            {errorState.code === 400
              ? '输入格式提示'
              : `采集未成功 (状态码 ${errorState.code})`}
          </h3>
          <p className="max-w-xl text-sm text-[var(--text-secondary)]">
            {errorState.msg}
          </p>

          <div className="mt-1 flex flex-wrap items-center justify-center gap-2.5">
            {errorState.code === 401 ? (
              errorState.isServerApiKeyUnauthorized ? (
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  onClick={openApiKeyPrompt}
                >
                  <KeyRound className="size-4" />
                  <span>输入服务端 API Key</span>
                </Button>
              ) : errorState.platform === 'twitter' ? (
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  onClick={() => openCredentialsSettings('twitter')}
                >
                  <PlatformLogo
                    platform="twitter"
                    size="xs"
                    className="size-4 rounded-[4.5px]"
                  />
                  <span>配置 X (Twitter) Cookie / 导入 cookies.txt</span>
                </Button>
              ) : (
                <>
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    onClick={() =>
                      openAuthForPlatform('douyin', {
                        autoStartQR: true,
                        returnRoute: AUTHOR_COLLECTION_ROUTE,
                        onLoginSuccess: () => latestRetryRef.current(),
                      })
                    }
                  >
                    <QRPlatformLogo
                      platform="douyin"
                      size="xs"
                      className="size-4 rounded-[4.5px]"
                    />
                    <span>前往抖音 Web 扫码登录（自动持久化复用）</span>
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => openCredentialsSettings('douyin')}
                  >
                    <KeyRound className="size-4" />
                    <span>配置请求 Cookie</span>
                  </Button>
                </>
              )
            ) : (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => latestRetryRef.current()}
              >
                <RefreshCw className="size-3.5" />
                <span>重新尝试采集</span>
              </Button>
            )}
          </div>
        </Card>
      )}

      {/* Drill-Down Breadcrumb Return Banner (e.g. Return to Personal Likes after inspecting a blogger) */}
      {!isLoadingInitial &&
        topReturnSnapshot &&
        topReturnSnapshot.bucketKey !== activeBucketKey && (
          <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-[14px] border border-[var(--accent-border)] bg-[var(--accent-soft)]/70 px-3.5 py-2.5 text-xs">
            <button
              type="button"
              onClick={handlePopReturnStack}
              className="inline-flex min-h-8 cursor-pointer items-center gap-2 font-semibold text-[var(--accent-text)] transition-opacity hover:opacity-85 touch-manipulation"
            >
              <ArrowLeft className="size-4 shrink-0" />
              <span>
                返回「{topReturnSnapshot.label}」（已缓存{' '}
                {topReturnSnapshot.loadedWorks.length} 条，无需重新加载）
              </span>
            </button>

            <button
              type="button"
              aria-label="关闭返回提示"
              onClick={() => setReturnStack([])}
              className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="size-3.5" />
            </button>
          </div>
        )}

      {/* X (Twitter) User Profile Banner Card */}
      {!isLoadingInitial &&
        isTwitterMode &&
        !isTwitterSearch &&
        twitterProfile && (
          <TwitterProfileCard
            profile={twitterProfile}
            onInspectMedia={(items, startIdx) =>
              openLightbox(items, startIdx, 'twitter', imageDownloadFormat)
            }
          />
        )}

      {/* Summary & Export Bar */}
      {!isLoadingInitial && (loadedWorks.length > 0 || hasFetchedOnce) && (
        <div
          id="dyHomeSummaryBar"
          className="flex flex-wrap items-center justify-between gap-3 rounded-[16px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3 text-sm font-semibold"
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <ProxiedAvatar
              key={
                (isTwitterMode
                  ? twitterProfile?.avatar_url
                  : firstAuthor?.avatar) || summaryDisplayName
              }
              src={
                isTwitterMode
                  ? twitterProfile?.avatar_url || firstAuthor?.avatar
                  : firstAuthor?.avatar
              }
              name={summaryDisplayName}
              platform={activePlatform}
            />
            <span className="truncate text-[var(--text-primary)]">
              {summaryDisplayName} · 已采集 {loadedWorks.length} 条无水印媒体
              <span className="font-normal text-[var(--text-muted)]">
                {hasMore ? '（还有更多可加载）' : '（已加载当前范围全部）'}
              </span>
            </span>
          </div>

          {loadedWorks.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="primary"
                size="xs"
                title="全屏沉浸浏览：同一卡片内左右滑动切换资源，上下滑动切换不同卡片；视频双击暂停、长按左右侧减速/倍速"
                onClick={() => openImmersiveAt(0, 0)}
              >
                <Smartphone className="size-3.5" />
                <span>沉浸浏览</span>
              </Button>
              <Button
                type="button"
                variant="subtle"
                size="xs"
                title="复制已加载作品的原帖页面链接（每行一条）"
                onClick={() => void handleCopyAllLoadedWorkLinks()}
              >
                <Link2 className="size-3.5" />
                <span>复制全部作品链接</span>
              </Button>
              <Button
                type="button"
                variant="subtle"
                size="xs"
                title="复制已加载作品内全部无水印图片与视频文件 CDN 直链"
                onClick={() => void handleCopyAllLoadedUrls()}
              >
                <Copy className="size-3.5" />
                <span>复制全部媒体直链</span>
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={handleExportLoadedJson}
              >
                <Download className="size-3.5" />
                <span>导出 JSON</span>
              </Button>
            </div>
          )}
        </div>
      )}

      {/* Empty Results Notice when fetched 0 works */}
      {!isLoadingInitial && hasFetchedOnce && loadedWorks.length === 0 && (
        <Card className="items-center justify-center px-6 py-9 text-center">
          <p className="text-sm text-[var(--text-secondary)]">
            {isTwitterMode
              ? '当前筛选条件或时间范围内没有可提取的媒体推文。'
              : '该作者主页当前没有可公开拉取的作品记录。'}
          </p>
        </Card>
      )}

      {/* Responsive Works Grid */}
      {loadedWorks.length > 0 && (
        <div
          id="dyHomeGrid"
          className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5"
        >
          {loadedWorks.map((entry, idx) => {
            const work = entry.media
            const entryPlat = entry.platform
            const isSelected = selectedIndices.has(idx)
            const workPageUrl = resolveWorkPageUrl(work)
            const titleText = work.title || work.desc || '无标题作品'
            const publishDate = (work.publish_time || '').slice(0, 10)
            const plays = formatCount(work.extra?.statistics?.play_count)
            const diggs = formatCount(work.extra?.statistics?.digg_count)
            const metricParts: string[] = []
            if (plays !== null) metricParts.push(`▶ ${plays}`)
            if (diggs !== null) metricParts.push(`♥ ${diggs}`)
            const showAuthorHandle =
              entryPlat === 'twitter' &&
              (isTwitterLikes || isTwitterSearch) &&
              Boolean(work.author?.id)
            const cardAuthorTarget =
              entryPlat === 'twitter'
                ? resolveTwitterAuthorTarget(work)
                : resolveDouyinAuthorTarget(work)

            return (
              <article
                key={entry.uid}
                onClick={() => {
                  if (isCoarseOrMobileViewport()) {
                    openImmersiveAt(idx, 0)
                    return
                  }
                  openWorkDetail(work, {
                    platform: entryPlat,
                    sourceUrl: workPageUrl || undefined,
                    rawResponse: { code: 200, msg: '解析成功', data: work },
                    returnRoute: AUTHOR_COLLECTION_ROUTE,
                  })
                }}
                className={cn(
                  'group relative flex cursor-pointer flex-col overflow-clip rounded-[16px] border bg-[var(--bg-surface)] transition-all duration-200 hover:-translate-y-0.5 hover:shadow-[var(--shadow-pop)]',
                  isSelected
                    ? 'border-[var(--accent)] ring-2 ring-[var(--accent-border)]'
                    : 'border-[var(--border-subtle)] hover:border-[var(--accent-border)]',
                )}
              >
                <div className="relative aspect-[3/4] min-h-0 w-full shrink-0 overflow-clip bg-[#0b0f17]">
                  <WorkCardMediaStage
                    key={entry.uid}
                    work={work}
                    platform={entryPlat}
                    titleText={titleText}
                    eagerFirstTile={idx < 5}
                    onInspectImmersiveTile={(mediaIdx) =>
                      openImmersiveAt(idx, mediaIdx)
                    }
                  />

                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-x-0 bottom-0 h-1/4 bg-gradient-to-t from-black/45 to-transparent"
                  />

                  {isSelected && (
                    <div
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-0 bg-[var(--accent-soft)]"
                    />
                  )}

                  <span className="absolute top-2.5 left-2.5 z-10 rounded-full border border-white/16 bg-slate-950/68 px-2.5 py-0.5 text-[0.69rem] font-bold text-white backdrop-blur-xs">
                    {formatWorkTypeBadge(work)}
                  </span>

                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={isSelected}
                    aria-label={`选择作品：${titleText}`}
                    title="选择此作品（按住 Shift 可连选）"
                    onClick={(e) => {
                      e.stopPropagation()
                      handleToggleWorkSelection(idx, !isSelected, e.shiftKey)
                    }}
                    className="absolute top-1 right-1 z-20 grid size-9.5 cursor-pointer place-items-center"
                  >
                    <span
                      className={cn(
                        'grid size-5.5 place-items-center rounded-[7px] border-2 shadow-sm transition-all',
                        isSelected
                          ? 'border-transparent bg-[var(--accent)] text-white opacity-100'
                          : selectedCount > 0
                            ? 'border-white/85 bg-slate-950/45 text-transparent opacity-100 hover:scale-108'
                            : 'border-white/85 bg-slate-950/40 text-transparent opacity-80 group-hover:opacity-100 hover:scale-108',
                      )}
                    >
                      <Check className="size-3.5 stroke-[3]" />
                    </span>
                  </button>
                </div>

                <div className="flex flex-1 flex-col justify-between gap-2 px-3 py-2.5">
                  <h3 className="line-clamp-2 min-h-[2.75em] text-[0.84rem] leading-snug font-semibold text-[var(--text-primary)]">
                    {titleText}
                  </h3>
                  <div className="flex items-center justify-between gap-1.5 text-[0.72rem] text-[var(--text-muted)] tabular-nums">
                    {showAuthorHandle && cardAuthorTarget ? (
                      <button
                        type="button"
                        title={`查看 @${work.author?.id?.replace(/^@/, '')} 的作者主页`}
                        onClick={(e) => {
                          e.stopPropagation()
                          navigateToDouyinHome(cardAuthorTarget)
                        }}
                        className="truncate font-medium text-[var(--accent-text)] hover:underline"
                      >
                        @{work.author?.id?.replace(/^@/, '')}
                      </button>
                    ) : (
                      <span className="truncate">{publishDate}</span>
                    )}
                    <div className="flex min-w-0 items-center gap-0.5">
                      <span className="truncate">{metricParts.join(' · ')}</span>
                      <button
                        type="button"
                        title="查看作品详情、评论与 3.0 JSON"
                        aria-label={`查看作品详情：${titleText}`}
                        onClick={(e) => {
                          e.stopPropagation()
                          openWorkDetail(work, {
                            platform: entryPlat,
                            sourceUrl: workPageUrl || undefined,
                            rawResponse: {
                              code: 200,
                              msg: '解析成功',
                              data: work,
                            },
                            returnRoute: AUTHOR_COLLECTION_ROUTE,
                          })
                        }}
                        className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-[7px] text-[var(--text-muted)] transition-colors hover:bg-[var(--accent-soft)] hover:text-[var(--accent-text)] sm:hidden"
                      >
                        <Eye className="size-3.5" />
                      </button>
                      {workPageUrl && (
                        <button
                          type="button"
                          title="复制该作品原帖链接"
                          aria-label={`复制作品链接：${titleText}`}
                          onClick={(e) => {
                            e.stopPropagation()
                            void handleCopySingleWorkLink(work)
                          }}
                          className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-[7px] text-[var(--text-muted)] transition-colors hover:bg-[var(--accent-soft)] hover:text-[var(--accent-text)]"
                        >
                          <Link2 className="size-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              </article>
            )
          })}
        </div>
      )}

      {/* Cursor Pagination Load More Bar */}
      {hasMore && loadedWorks.length > 0 && (
        <div id="dyHomePaginationBar" className="pt-1 text-center">
          <Button
            type="button"
            variant="secondary"
            size="lg"
            disabled={isLoadingMore}
            onClick={() => void fetchCollectionPage(true)}
          >
            {isLoadingMore ? (
              <>
                <Loader2 className="size-4 animate-spin" />
                <span>正在加载下一页...</span>
              </>
            ) : (
              <>
                <ChevronDown className="size-4" />
                <span>加载下一页媒体</span>
              </>
            )}
          </Button>
        </div>
      )}

      {/* Sticky Bottom Multi-Select Bulk Action Bar */}
      {loadedWorks.length > 0 && (
        <div
          id="dyHomeSelectBar"
          className={cn(
            'sticky bottom-4 z-20 flex flex-wrap items-center justify-between gap-3 rounded-[16px] border bg-[var(--bg-surface-solid)] px-3.5 py-2.5 shadow-[var(--shadow-pop)] transition-colors',
            selectedCount > 0
              ? 'border-[var(--accent-border)] ring-1 ring-[var(--accent-border)]'
              : 'border-[var(--border-strong)]',
          )}
        >
          <div className="flex flex-wrap items-center gap-2.5">
            <label
              className={cn(
                'inline-flex h-8 cursor-pointer items-center gap-2 rounded-[10px] border px-3 text-xs font-medium transition-colors',
                allSelected || someSelected
                  ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                  : 'border-[var(--border-strong)] bg-[var(--bg-input)] text-[var(--text-secondary)]',
              )}
            >
              <Checkbox
                checked={
                  allSelected ? true : someSelected ? 'indeterminate' : false
                }
                onCheckedChange={(val) => handleSelectAllChange(Boolean(val))}
              />
              <span>全选已加载</span>
            </label>

            <span
              className={cn(
                'text-xs font-semibold tabular-nums sm:text-[0.82rem]',
                selectedCount > 0
                  ? 'text-[var(--accent-text)]'
                  : 'text-[var(--text-primary)]',
              )}
            >
              已选 {selectedCount} / {totalCount} 个作品
            </span>

            {selectedCount > 0 && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={handleClearSelection}
              >
                清空选择
              </Button>
            )}

            <span className="hidden text-xs text-[var(--text-muted)] lg:inline">
              勾选作品卡片右上角，按住{' '}
              <kbd className="rounded border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-1 py-0.5 text-[0.68rem]">
                Shift
              </kbd>{' '}
              可连选
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Select
              value={imageDownloadFormat}
              onValueChange={(val) =>
                setImageDownloadFormat(val as ImageDownloadFormat)
              }
            >
              <SelectTrigger
                aria-label="选择图片下载格式"
                size="sm"
                className="h-8 w-[124px] text-xs"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {IMAGE_DOWNLOAD_FORMAT_OPTIONS.map((opt) => (
                  <SelectItem key={opt.value} value={opt.value}>
                    图片: {opt.shortLabel}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={selectedCount === 0}
              title="复制所选作品的原帖页面链接"
              onClick={() => void handleCopySelectedWorkLinks()}
            >
              <Link2 className="size-3.5" />
              <span>复制作品链接</span>
            </Button>

            <Button
              type="button"
              variant="subtle"
              size="sm"
              disabled={selectedCount === 0}
              title="复制所选作品内全部无水印图片与视频文件 CDN 直链"
              onClick={() => void handleCopySelectedUrls()}
            >
              <Copy className="size-3.5" />
              <span>复制媒体直链</span>
            </Button>

            <Button
              type="button"
              variant="primary"
              size="sm"
              disabled={selectedCount === 0 || isDispatchingDownload}
              onClick={() => void handleDownloadSelected()}
            >
              {isDispatchingDownload ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <Download className="size-3.5" />
              )}
              <span>
                {selectedCount > 0
                  ? `下载所选（${selectedDownloadTasks.length} 个文件）`
                  : '下载所选'}
              </span>
            </Button>
          </div>
        </div>
      )}

      {/* Platform-Aware 4-Tile Empty State */}
      {showEmptyState && (
        <div className="rounded-[20px] border border-dashed border-[var(--border-strong)] px-6 py-7 text-center">
          <p className="text-sm font-bold text-[var(--text-primary)] sm:text-base">
            {isTwitterMode
              ? 'X (Twitter) 用户主页、亮点、喜欢与标签高级搜索指南'
              : '支持的抖音主页采集输入方式'}
          </p>

          <div className="mt-4 grid grid-cols-1 gap-2.5 text-left sm:grid-cols-2 lg:grid-cols-4">
            {(isTwitterMode ? TWITTER_GUIDE_TILES : DOUYIN_GUIDE_TILES).map(
              (tile) => {
                const Icon = tile.icon
                return (
                  <div
                    key={tile.title}
                    className="flex flex-col gap-1 rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5"
                  >
                    <span
                      className={cn(
                        'grid size-8 place-items-center rounded-[10px]',
                        tile.iconTone,
                      )}
                    >
                      <Icon className="size-4" />
                    </span>
                    <strong className="mt-2 text-[0.86rem] text-[var(--text-primary)]">
                      {tile.title}
                    </strong>
                    <span className="text-xs text-[var(--text-muted)]">
                      {tile.desc}
                    </span>
                  </div>
                )
              },
            )}
          </div>
        </div>
      )}

      {/* Continuous Vertical Scroll-Snap Media Stream Viewer */}
      <ImmersiveFeedModal
        open={immersiveState.open}
        onOpenChange={(nextOpen) =>
          setImmersiveState((prev) => ({ ...prev, open: nextOpen }))
        }
        entries={immersiveEntries}
        initialWorkIndex={immersiveState.workIndex}
        initialMediaIndex={immersiveState.mediaIndex}
        imageFormat={imageDownloadFormat}
        hasMore={hasMore}
        isLoadingMore={isLoadingMore}
        onLoadMore={() => {
          if (hasMore && !isLoadingMore) {
            void fetchCollectionPage(true)
          }
        }}
        onJumpToAuthor={(authorTarget) => {
          navigateToDouyinHome(authorTarget)
        }}
        onInspectDetail={(entry) => {
          openWorkDetail(entry.media, {
            platform: entry.platform,
            sourceUrl: entry.sourceUrl,
            rawResponse: entry.rawResponse,
            returnRoute: AUTHOR_COLLECTION_ROUTE,
          })
        }}
      />
    </section>
  )
}

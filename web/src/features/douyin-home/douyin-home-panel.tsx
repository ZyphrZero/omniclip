import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Check,
  CheckCircle2,
  ChevronDown,
  Code2,
  Copy,
  Download,
  KeyRound,
  LayoutGrid,
  Link2,
  Loader2,
  Maximize2,
  QrCode,
  RefreshCw,
  Square,
  User,
  X,
} from 'lucide-react'

import { QRPlatformLogo } from '@/components/icons/qr-platform-logos'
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
  buildProxyUrl,
  collectDirectUrlsFromMedia,
  isSafeHttpUrl,
  parseDouyinHome,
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
import {
  buildSanitizedFilename,
  copyTextToClipboard,
  downloadBlobFile,
  formatCount,
} from '@/lib/platforms'
import { resolveWorkPageUrl } from '@/features/media/media-helpers'
import type {
  DouyinHomeRequestParams,
  LightboxInputItem,
  MediaData,
  StudioRoute,
} from '@/lib/types'
import { cn } from '@/lib/utils'

const DOWNLOAD_STAGGER_MS = 280
const DOWNLOAD_CONFIRM_THRESHOLD = 40
const MAX_PREVIEW_GRID_TILES = 4
const MAX_IMAGE_RETRY_ROUNDS = 2
const AUTHOR_COLLECTION_ROUTE: StudioRoute = { view: 'parse', sub: 'author' }

interface LoadedDouyinWork {
  uid: string
  media: MediaData
}

interface DouyinHomeErrorState {
  code: number
  msg: string
  isServerApiKeyUnauthorized: boolean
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

function collectWorkDownloadTasks(work: MediaData): MediaDownloadItem[] {
  const tasks: MediaDownloadItem[] = []
  const titleLabel = work.title || work.desc || 'douyin_work'

  if (isSafeHttpUrl(work.url)) {
    tasks.push({
      url: work.url,
      platform: 'douyin',
      mediaType: 'video',
      filename: buildSanitizedFilename([titleLabel], 'video'),
    })
  }
  if (work.type === 'live' && Array.isArray(work.live_photo) && work.live_photo.length > 0) {
    work.live_photo.forEach((lp, idx) => {
      if (isSafeHttpUrl(lp?.image)) {
        tasks.push({
          url: lp.image,
          platform: 'douyin',
          mediaType: 'image',
          filename: buildSanitizedFilename(
            [titleLabel, `live_${idx + 1}_photo`],
            'live_photo',
          ),
        })
      }
      if (isSafeHttpUrl(lp?.video)) {
        tasks.push({
          url: lp.video,
          platform: 'douyin',
          mediaType: 'video',
          filename: buildSanitizedFilename(
            [titleLabel, `live_${idx + 1}_video`],
            'live_video',
          ),
        })
      }
    })
    return tasks
  }
  if (Array.isArray(work.images)) {
    work.images.forEach((img, idx) => {
      if (isSafeHttpUrl(img)) {
        tasks.push({
          url: img,
          platform: 'douyin',
          mediaType: 'image',
          filename: buildSanitizedFilename(
            [titleLabel, work.images.length > 1 ? idx + 1 : undefined],
            'image',
          ),
        })
      }
    })
  }
  return tasks
}

function formatWorkTypeBadge(work: MediaData): string {
  if (work.type === 'live') {
    return `◉ 实况 (${work.live_photo?.length || work.images?.length || 1})`
  }
  if (work.type === 'image') {
    return `图集 (${work.images?.length || 1})`
  }
  return `视频${work.quality ? ` · ${work.quality}` : ''}`
}

function getWorkDedupeKey(media: MediaData): string {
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

interface WorkPreviewPresentation {
  /** Candidate raw HTTP(S) URLs per tile (each tile falls back across its candidates on error). */
  tiles: string[][]
  /** Full lightbox items (all images or live-photo pairs in the work) for direct full-screen inspection. */
  lightboxItems: LightboxInputItem[]
}

function buildWorkPreviewPresentation(work: MediaData): WorkPreviewPresentation {
  const validImages = Array.isArray(work.images)
    ? work.images.filter((u): u is string => isSafeHttpUrl(u))
    : []
  const validLives = Array.isArray(work.live_photo)
    ? work.live_photo.filter(
        (lp) => lp && (isSafeHttpUrl(lp.image) || isSafeHttpUrl(lp.video)),
      )
    : []
  const coverUrl = isSafeHttpUrl(work.cover) ? work.cover : ''

  if (work.type === 'live' && validLives.length > 0) {
    const tiles = validLives.map((lp, idx) => {
      const cands: string[] = []
      if (isSafeHttpUrl(lp.image)) cands.push(lp.image)
      if (validImages[idx]) cands.push(validImages[idx])
      if (idx === 0 && coverUrl) cands.push(coverUrl)
      return cands
    })
    return {
      tiles: tiles.filter((c) => c.length > 0),
      lightboxItems: validLives,
    }
  }

  if (validImages.length > 0) {
    const tiles = validImages.map((imgUrl, idx) =>
      idx === 0 && coverUrl && coverUrl !== imgUrl
        ? [imgUrl, coverUrl]
        : [imgUrl],
    )
    return {
      tiles,
      lightboxItems: validImages,
    }
  }

  const singleCandidates = [
    coverUrl,
    validImages[0] || '',
    validLives[0]?.image || '',
  ].filter(Boolean)

  return {
    tiles: singleCandidates.length > 0 ? [singleCandidates] : [],
    lightboxItems: coverUrl ? [coverUrl] : [],
  }
}

function ProxiedMediaThumb({
  candidates,
  alt,
  eager = false,
  className,
}: {
  candidates: readonly string[]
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
      platform: 'douyin',
      mediaType: 'image',
    })
    if (!base || attempt.retryRound === 0) return base
    return `${base}&_r=${attempt.retryRound}`
  }, [activeRawUrl, attempt.retryRound])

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
  titleText,
  eagerFirstTile,
  onInspectLightboxTile,
}: {
  work: MediaData
  titleText: string
  eagerFirstTile: boolean
  onInspectLightboxTile: (
    items: LightboxInputItem[],
    startIndex: number,
  ) => void
}) {
  const { tiles, lightboxItems } = useMemo(
    () => buildWorkPreviewPresentation(work),
    [work],
  )

  const totalTiles = tiles.length
  if (totalTiles <= 1) {
    return (
      <ProxiedMediaThumb
        candidates={tiles[0] || []}
        alt={titleText}
        eager={eagerFirstTile}
        className="group-hover:scale-104"
      />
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
      {visibleTiles.map((tileCandidates, tileIdx) => {
        const isOverflowTile =
          tileIdx === MAX_PREVIEW_GRID_TILES - 1 && extraCount > 0

        return (
          <div
            key={`tile-${tileIdx}-${tileCandidates[0] || tileIdx}`}
            className={cn(
              'group/tile relative min-h-0 min-w-0 overflow-clip bg-[#0b0f17]',
              isThreeTileLayout && tileIdx === 0 && 'row-span-2',
            )}
          >
            <ProxiedMediaThumb
              candidates={tileCandidates}
              alt={`${titleText} - 图 ${tileIdx + 1}`}
              eager={eagerFirstTile && tileIdx === 0}
              className="group-hover/tile:scale-105"
            />

            {isOverflowTile ? (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center bg-slate-950/58 text-white backdrop-blur-[1.5px] transition-colors group-hover/tile:bg-slate-950/45"
              >
                <span className="text-base leading-none font-extrabold tracking-tight tabular-nums drop-shadow-xs sm:text-lg">
                  +{extraCount}
                </span>
                <span className="mt-1 text-[0.65rem] font-medium text-white/85">
                  共 {totalTiles} 张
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

            {lightboxItems.length > 0 && !isOverflowTile && (
              <button
                type="button"
                title={`全屏放大查看第 ${tileIdx + 1} 张`}
                aria-label={`全屏放大查看第 ${tileIdx + 1} 张：${titleText}`}
                onClick={(e) => {
                  e.stopPropagation()
                  onInspectLightboxTile(lightboxItems, tileIdx)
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

function ProxiedAvatar({ src, name }: { src?: string; name: string }) {
  const [failed, setFailed] = useState(false)
  const proxied = isSafeHttpUrl(src)
    ? buildProxyUrl(src, { platform: 'douyin', mediaType: 'image' })
    : ''

  if (!proxied || failed) {
    return (
      <span className="plat-avatar-douyin grid size-6 shrink-0 place-items-center rounded-full text-[0.7rem] font-bold text-white">
        {(name || '抖').slice(0, 1)}
      </span>
    )
  }

  return (
    <img
      src={proxied}
      alt=""
      loading="lazy"
      onError={() => setFailed(true)}
      className="size-6 shrink-0 rounded-full border border-[var(--border-subtle)] object-cover"
    />
  )
}

const INPUT_GUIDE_TILES = [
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

export function DouyinHomePanel() {
  const {
    authSessions,
    douyinHomePrefill,
    clearDouyinHomePrefill,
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
  const [imageDownloadFormat, setImageDownloadFormat] =
    useImageDownloadFormat('author')

  const [inputValue, setInputValue] = useState('')
  const [pageSize, setPageSize] = useState<number>(18)

  const [activeQuery, setActiveQuery] = useState('')
  const [secUid, setSecUid] = useState('')
  const [nextCursor, setNextCursor] = useState<number | string>(0)
  const [hasMore, setHasMore] = useState(false)
  const [hasFetchedOnce, setHasFetchedOnce] = useState(false)
  const [loadedWorks, setLoadedWorks] = useState<LoadedDouyinWork[]>([])

  const [isLoadingInitial, setIsLoadingInitial] = useState(false)
  const [isLoadingMore, setIsLoadingMore] = useState(false)
  const [errorState, setErrorState] = useState<DouyinHomeErrorState | null>(
    null,
  )

  const [selectedIndices, setSelectedIndices] = useState<Set<number>>(
    () => new Set(),
  )
  const [isDispatchingDownload, setIsDispatchingDownload] = useState(false)
  const [lastPrefill, setLastPrefill] = useState('')
  const [autoFetchTarget, setAutoFetchTarget] = useState<{
    query: string
    count: number
    imageFormat: ImageDownloadFormat
    seq: number
  } | null>(null)

  const lastToggledIndexRef = useRef<number>(-1)
  const workSeqCounterRef = useRef<number>(0)
  const abortControllerRef = useRef<AbortController | null>(null)
  const dispatchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const latestRetryRef = useRef<() => void>(() => {})

  // Adjust state during render when a cross-view Author Collection prefill arrives
  const incomingPrefill = douyinHomePrefill.trim()
  if (incomingPrefill && incomingPrefill !== lastPrefill) {
    setLastPrefill(incomingPrefill)
    setInputValue(incomingPrefill)
    setActiveQuery(incomingPrefill)
    setSecUid('')
    setNextCursor(0)
    setHasMore(false)
    setHasFetchedOnce(false)
    setLoadedWorks([])
    setSelectedIndices(new Set())
    setErrorState(null)
    setIsLoadingInitial(true)
    setAutoFetchTarget((prev) => ({
      query: incomingPrefill,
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

  const applyHomeResponse = useCallback(
    (
      res: Awaited<ReturnType<typeof parseDouyinHome>>,
      isLoadMore: boolean,
    ) => {
      if (!res.ok) {
        if (res.isServerApiKeyUnauthorized) {
          setAuthRequired(true)
          openApiKeyPrompt()
        }
        showToast(res.msg || '作者主页采集失败', 'error')
        if (!isLoadMore) {
          setErrorState({
            code: res.code,
            msg: res.msg || '作者主页采集失败',
            isServerApiKeyUnauthorized: res.isServerApiKeyUnauthorized,
          })
        }
        return
      }

      const items = Array.isArray(res.data) ? res.data : []
      const pagination = res.pagination || {}

      setHasFetchedOnce(true)
      setHasMore(Boolean(pagination.has_more))
      setNextCursor(pagination.max_cursor ?? 0)
      if (pagination.sec_uid) {
        setSecUid(pagination.sec_uid)
      }

      const wrapped: LoadedDouyinWork[] = items.map((media) => {
        workSeqCounterRef.current += 1
        return {
          uid: `dy_work_${workSeqCounterRef.current}_${media.create_time || 0}`,
          media,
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

  const applyHomeException = useCallback(
    (err: unknown, isLoadMore: boolean) => {
      const msg = err instanceof Error ? err.message : '作者主页请求失败'
      showToast(msg, 'error')
      if (!isLoadMore) {
        setErrorState({
          code: 500,
          msg,
          isServerApiKeyUnauthorized: false,
        })
      }
    },
    [showToast],
  )

  const executeDouyinHomeRequest = useCallback(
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
        applyHomeResponse(res, isLoadMore)
      } catch (err) {
        if (
          controller.signal.aborted ||
          (err instanceof DOMException && err.name === 'AbortError')
        ) {
          return
        }
        applyHomeException(err, isLoadMore)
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
    [applyHomeException, applyHomeResponse, imageDownloadFormat],
  )

  const fetchHomePage = useCallback(
    async (isLoadMore = false, overrideQuery?: string) => {
      const query = (
        overrideQuery !== undefined
          ? overrideQuery
          : isLoadMore
            ? activeQuery || inputValue
            : inputValue
      ).trim()

      if (!isLoadMore && !query) {
        showToast('请输入抖音号、抖音用户主页分享文案/链接或 sec_uid', 'error')
        return
      }

      if (!isLoadMore) {
        if (overrideQuery !== undefined) {
          setInputValue(query)
        }
        setActiveQuery(query)
        setSecUid('')
        setNextCursor(0)
        setHasMore(false)
        setHasFetchedOnce(false)
        setLoadedWorks([])
        setSelectedIndices(new Set())
        lastToggledIndexRef.current = -1
        setErrorState(null)
        setIsLoadingInitial(true)
        await executeDouyinHomeRequest(query, false, pageSize, '', 0)
      } else {
        setIsLoadingMore(true)
        await executeDouyinHomeRequest(
          query,
          true,
          pageSize,
          secUid,
          nextCursor,
        )
      }
    },
    [
      activeQuery,
      inputValue,
      pageSize,
      secUid,
      nextCursor,
      showToast,
      executeDouyinHomeRequest,
    ],
  )

  useEffect(() => {
    latestRetryRef.current = () => {
      void fetchHomePage(false, activeQuery || inputValue)
    }
  }, [fetchHomePage, activeQuery, inputValue])

  // Synchronize external network fetch when cross-view prefill target arrives
  useEffect(() => {
    if (!autoFetchTarget) return
    lastToggledIndexRef.current = -1
    clearDouyinHomePrefill()

    abortControllerRef.current?.abort()
    const controller = new AbortController()
    abortControllerRef.current = controller

    const params = buildDouyinHomeParams(
      autoFetchTarget.query,
      false,
      autoFetchTarget.count,
      '',
      0,
      autoFetchTarget.imageFormat,
    )

    parseDouyinHome(params, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return
        applyHomeResponse(res, false)
      })
      .catch((err: unknown) => {
        if (
          controller.signal.aborted ||
          (err instanceof DOMException && err.name === 'AbortError')
        ) {
          return
        }
        applyHomeException(err, false)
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
    applyHomeResponse,
    applyHomeException,
  ])

  const handleCancelFetch = useCallback(() => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort()
      abortControllerRef.current = null
      setIsLoadingInitial(false)
      setIsLoadingMore(false)
      showToast('已取消作者主页采集请求', 'info')
    }
  }, [showToast])

  const handleFetchSelf = useCallback(() => {
    setInputValue('self')
    void fetchHomePage(false, 'self')
  }, [fetchHomePage])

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

  const selectedWorks = useMemo(
    () =>
      [...selectedIndices]
        .toSorted((a, b) => a - b)
        .map((idx) => loadedWorks[idx]?.media)
        .filter((w): w is MediaData => Boolean(w)),
    [selectedIndices, loadedWorks],
  )

  const selectedDownloadTasks = useMemo(() => {
    const seen = new Set<string>()
    const out: MediaDownloadItem[] = []
    for (const w of selectedWorks) {
      for (const task of collectWorkDownloadTasks(w)) {
        const key = `${task.mediaType}:${task.url}`
        if (!seen.has(key)) {
          seen.add(key)
          out.push(task)
        }
      }
    }
    return out
  }, [selectedWorks])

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
    downloadBlobFile(
      JSON.stringify(
        {
          code: 200,
          msg: '作者主页采集作品导出',
          sec_uid: secUid,
          count: loadedWorks.length,
          data: loadedWorks.map((item) => item.media),
        },
        null,
        2,
      ),
      `douyinhome_${Date.now()}.json`,
      'application/json;charset=utf-8',
    )
  }, [secUid, loadedWorks])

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

  const totalCount = loadedWorks.length
  const selectedCount = selectedIndices.size
  const allSelected = totalCount > 0 && selectedCount === totalCount
  const someSelected = selectedCount > 0 && selectedCount < totalCount

  const firstAuthor = loadedWorks[0]?.media?.author
  const authorDisplayName =
    firstAuthor?.name ||
    (activeQuery === 'self'
      ? douyinSession?.user?.nickname || '当前登录账号'
      : secUid || '抖音作者')

  const showEmptyState =
    !isLoadingInitial &&
    !errorState &&
    loadedWorks.length === 0 &&
    !hasFetchedOnce

  return (
    <section
      id="panel-douyinhome"
      aria-label="媒体解析中心 · 作者主页采集"
      className="flex flex-col gap-4"
    >
      {/* Compact Two-Tier Workspace Summary & Live Session Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2 text-xs text-[var(--text-secondary)]">
          <LayoutGrid className="size-3.5 shrink-0 text-[var(--accent-text)]" />
          <span className="truncate">
            输入<strong>抖音号</strong>、抖音 App「分享主页」口令/链接或{' '}
            <code>sec_uid</code>，无状态游标分页提取全量无水印视频、图集与实况
          </span>
        </div>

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
            'inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.75 py-1 text-xs font-semibold transition-all hover:brightness-108 md:hidden',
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
      </div>

      {/* Input & Options Composer Card */}
      <Card className="gap-3 p-5 sm:px-5.5 sm:py-5">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="relative min-w-[240px] flex-1">
            <User className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-[var(--text-muted)]" />
            <Input
              id="dyHomeInput"
              type="text"
              spellCheck={false}
              className="h-11 pr-9 pl-10 text-[0.93rem]"
              placeholder="输入抖音号（如 123456789）、粘贴抖音主页分享口令/链接 或 sec_uid"
              value={inputValue}
              onChange={(e) => setInputValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  if (!isLoadingInitial) {
                    void fetchHomePage(false)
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
              onClick={() => void fetchHomePage(false)}
            >
              <LayoutGrid className="size-4" />
              <span>拉取主页作品</span>
            </Button>
          )}
        </div>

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
            正在通过抖音登录会话游标拉取作者主页无水印作品...
          </p>
        </Card>
      )}

      {/* Error Card */}
      {!isLoadingInitial && errorState && (
        <Card className="items-center gap-3 border-[var(--danger-border)] bg-gradient-to-b from-[var(--danger-soft)] to-[var(--bg-surface)] px-6 py-9 text-center">
          <h3 className="text-base font-bold text-[var(--danger)]">
            {errorState.code === 400
              ? '输入格式提示'
              : `主页采集未成功 (状态码 ${errorState.code})`}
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

      {/* Author Summary Bar */}
      {!isLoadingInitial && (loadedWorks.length > 0 || hasFetchedOnce) && (
        <div
          id="dyHomeSummaryBar"
          className="flex flex-wrap items-center justify-between gap-3 rounded-[16px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3 text-sm font-semibold"
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <ProxiedAvatar
              key={firstAuthor?.avatar || authorDisplayName}
              src={firstAuthor?.avatar}
              name={authorDisplayName}
            />
            <span className="truncate text-[var(--text-primary)]">
              {authorDisplayName} · 已采集 {loadedWorks.length} 个无水印作品
              <span className="font-normal text-[var(--text-muted)]">
                {hasMore ? '（还有更多可加载）' : '（已加载全部）'}
              </span>
            </span>
          </div>

          {loadedWorks.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="subtle"
                size="xs"
                title="复制已加载作品的抖音作品原帖链接（每行一条）"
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

      {/* Empty Author Works Notice when fetched 0 works */}
      {!isLoadingInitial && hasFetchedOnce && loadedWorks.length === 0 && (
        <Card className="items-center justify-center px-6 py-9 text-center">
          <p className="text-sm text-[var(--text-secondary)]">
            该作者主页当前没有可公开拉取的作品记录。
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
            const isSelected = selectedIndices.has(idx)
            const workPageUrl = resolveWorkPageUrl(work)
            const titleText = work.title || work.desc || '无标题作品'
            const publishDate = (work.publish_time || '').slice(0, 10)
            const plays = formatCount(work.extra?.statistics?.play_count)
            const diggs = formatCount(work.extra?.statistics?.digg_count)
            const metricParts: string[] = []
            if (plays !== null) metricParts.push(`▶ ${plays}`)
            if (diggs !== null) metricParts.push(`♥ ${diggs}`)

            return (
              <article
                key={entry.uid}
                onClick={() =>
                  openWorkDetail(work, {
                    platform: 'douyin',
                    sourceUrl: workPageUrl || undefined,
                    rawResponse: { code: 200, msg: '解析成功', data: work },
                    returnRoute: AUTHOR_COLLECTION_ROUTE,
                  })
                }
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
                    titleText={titleText}
                    eagerFirstTile={idx < 5}
                    onInspectLightboxTile={(items, startIdx) =>
                      openLightbox(
                        items,
                        startIdx,
                        'douyin',
                        imageDownloadFormat,
                      )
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
                    <span>{publishDate}</span>
                    <div className="flex min-w-0 items-center gap-1">
                      <span className="truncate">{metricParts.join(' · ')}</span>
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
            onClick={() => void fetchHomePage(true)}
          >
            {isLoadingMore ? (
              <>
                <Loader2 className="size-4 animate-spin" />
                <span>正在加载下一页...</span>
              </>
            ) : (
              <>
                <ChevronDown className="size-4" />
                <span>加载下一页作品</span>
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
              title="复制所选作品的抖音原帖链接"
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

      {/* 4-Tile Empty State */}
      {showEmptyState && (
        <div className="rounded-[20px] border border-dashed border-[var(--border-strong)] px-6 py-7 text-center">
          <p className="text-sm font-bold text-[var(--text-primary)] sm:text-base">
            支持的主页采集输入方式
          </p>

          <div className="mt-4 grid grid-cols-1 gap-2.5 text-left sm:grid-cols-2 lg:grid-cols-4">
            {INPUT_GUIDE_TILES.map((tile) => {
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
            })}
          </div>
        </div>
      )}
    </section>
  )
}

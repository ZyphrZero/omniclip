import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import * as DialogPrimitive from '@radix-ui/react-dialog'
import {
  Check,
  ChevronRight,
  Download,
  ExternalLink,
  FastForward,
  Heart,
  Loader2,
  MessageCircle,
  Pause,
  Play,
  Radio,
  Rewind,
  X,
} from 'lucide-react'

import { buildProxyUrl, disposeMediaWithin, isSafeHttpUrl } from '@/lib/api'
import {
  dispatchMediaDownloads,
  getFormatShortLabel,
  type ImageDownloadFormat,
} from '@/lib/image-download'
import {
  buildSanitizedFilename,
  formatCount,
  formatDuration,
  getPlatformLabel,
  showToast,
} from '@/lib/platforms'
import type { MediaData } from '@/lib/types'
import { cn } from '@/lib/utils'
import {
  extractWorkMediaSlides,
  isDouyinPayload,
  isTwitterPayload,
  resolveDouyinAuthorTarget,
  resolveTwitterAuthorTarget,
  resolveWorkPageUrl,
  type WorkMediaSlideItem,
} from './media-helpers'
import { useXVideoGestures } from './x-video-gestures'
import {
  adjustMediaVolumeBy,
  applyVolumeToMediaElement,
  setMediaMuted,
  toggleMediaMute,
  useMediaVolume,
  VolumePopoverControl,
} from './media-volume-control'

export interface ImmersiveFeedEntry {
  uid: string
  media: MediaData
  platform: string
  sourceUrl?: string
  rawResponse?: unknown
}

export interface ImmersiveFeedModalProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  entries: readonly ImmersiveFeedEntry[]
  initialWorkIndex: number
  initialMediaIndex?: number
  imageFormat: ImageDownloadFormat
  hasMore?: boolean
  isLoadingMore?: boolean
  onLoadMore?: () => void
  onJumpToAuthor?: (authorTarget: string, media: MediaData) => void
  onInspectDetail?: (entry: ImmersiveFeedEntry) => void
}

interface WorkFeedRow {
  workIndex: number
  uid: string
  entry: ImmersiveFeedEntry
  work: MediaData
  platform: string
  slides: WorkMediaSlideItem[]
}

const SLIDE_IMAGE_RETRY_ROUNDS = 2

function formatScrubTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00'
  const whole = Math.floor(sec)
  const mins = Math.floor(whole / 60)
  const secs = whole % 60
  return `${mins}:${String(secs).padStart(2, '0')}`
}

function SlideFallbackImage({
  candidates,
  platform,
  alt,
}: {
  candidates: readonly string[]
  platform: string
  alt: string
}) {
  const validUrls = useMemo(
    () => candidates.filter((u) => isSafeHttpUrl(u)),
    [candidates],
  )

  const [attempt, setAttempt] = useState({
    candidateIndex: 0,
    retryRound: 0,
    exhausted: false,
  })
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current)
      }
    }
  }, [])

  const rawUrl = validUrls[attempt.candidateIndex] || ''
  const proxiedSrc = useMemo(() => {
    if (!rawUrl) return ''
    const base = buildProxyUrl(rawUrl, { platform, mediaType: 'image' })
    if (!base || attempt.retryRound === 0) return base
    return `${base}&_r=${attempt.retryRound}`
  }, [attempt.retryRound, platform, rawUrl])

  const handleError = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    if (attempt.candidateIndex + 1 < validUrls.length) {
      setAttempt((prev) => ({
        ...prev,
        candidateIndex: prev.candidateIndex + 1,
      }))
      return
    }
    if (attempt.retryRound < SLIDE_IMAGE_RETRY_ROUNDS && validUrls.length > 0) {
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        setAttempt((prev) => ({
          candidateIndex: 0,
          retryRound: prev.retryRound + 1,
          exhausted: false,
        }))
      }, 650 * (attempt.retryRound + 1))
      return
    }
    setAttempt((prev) => ({ ...prev, exhausted: true }))
  }, [attempt.candidateIndex, attempt.retryRound, validUrls.length])

  if (!proxiedSrc || attempt.exhausted) {
    return (
      <div
        aria-hidden="true"
        className="img-fallback-placeholder size-full max-h-full max-w-full"
      />
    )
  }

  return (
    <img
      key={proxiedSrc}
      src={proxiedSrc}
      alt={alt}
      decoding="async"
      draggable={false}
      onError={handleError}
      className="max-h-full max-w-full object-contain select-none"
    />
  )
}

function ActiveXVideoStage({
  videoUrl,
  posterCandidates,
  platform,
  volume,
  muted,
  loop,
  hudHidden,
  bottomOffsetClass,
  onToggleHud,
  onBlockedUnmutedAutoplay,
}: {
  videoUrl: string
  posterCandidates: readonly string[]
  platform: string
  volume: number
  muted: boolean
  loop: boolean
  hudHidden: boolean
  bottomOffsetClass: string
  onToggleHud: () => void
  onBlockedUnmutedAutoplay: () => void
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const audioInitRef = useRef({ volume, muted, onBlockedUnmutedAutoplay })
  const [isPaused, setIsPaused] = useState(false)
  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDuration] = useState(0)
  const [isScrubbing, setIsScrubbing] = useState(false)
  const [scrubDraft, setScrubDraft] = useState(0)

  const videoProxySrc = useMemo(
    () => buildProxyUrl(videoUrl, { platform, mediaType: 'video' }),
    [platform, videoUrl],
  )
  const posterProxySrc = useMemo(() => {
    const first = posterCandidates.find((u) => isSafeHttpUrl(u))
    return first ? buildProxyUrl(first, { platform, mediaType: 'image' }) : ''
  }, [platform, posterCandidates])

  const { holdSide, activeHoldRate, flashAction, gestureProps } =
    useXVideoGestures({
      videoRef,
      onSingleTap: onToggleHud,
    })

  useLayoutEffect(() => {
    audioInitRef.current = { volume, muted, onBlockedUnmutedAutoplay }
  }, [muted, onBlockedUnmutedAutoplay, volume])

  // Stream lifecycle: ONLY dispose `<video>` when `videoProxySrc` changes or stage unmounts
  useEffect(() => {
    const vidEl = videoRef.current
    if (!vidEl || !videoProxySrc) return
    const {
      volume: initVolume,
      muted: initMuted,
      onBlockedUnmutedAutoplay: notifyBlocked,
    } = audioInitRef.current
    applyVolumeToMediaElement(vidEl, initVolume, initMuted)
    void vidEl.play().catch(() => {
      if (!vidEl.muted) {
        vidEl.muted = true
        notifyBlocked()
        void vidEl.play().catch(() => {
          setIsPaused(true)
        })
      } else {
        setIsPaused(true)
      }
    })
    return () => {
      disposeMediaWithin(vidEl)
    }
  }, [videoProxySrc])

  // Non-destructive live volume & mute synchronization
  useEffect(() => {
    applyVolumeToMediaElement(videoRef.current, volume, muted)
  }, [muted, volume])

  const togglePlayPauseDirect = useCallback(() => {
    const vidEl = videoRef.current
    if (!vidEl) return
    if (vidEl.paused) {
      void vidEl.play().catch(() => {
        // ignore
      })
    } else {
      vidEl.pause()
    }
  }, [])

  const effectiveTime = isScrubbing ? scrubDraft : currentTime

  return (
    <div
      {...gestureProps}
      data-video-gesture-stage="true"
      className="relative flex size-full items-center justify-center overflow-hidden bg-black select-none [-webkit-touch-callout:none] touch-manipulation"
    >
      <video
        ref={videoRef}
        src={videoProxySrc}
        poster={posterProxySrc || undefined}
        loop={loop}
        playsInline
        preload="auto"
        onPlay={() => setIsPaused(false)}
        onPause={() => setIsPaused(true)}
        onLoadedMetadata={(e) => {
          const dur = e.currentTarget.duration
          if (Number.isFinite(dur) && dur > 0) {
            setDuration(dur)
          }
        }}
        onDurationChange={(e) => {
          const dur = e.currentTarget.duration
          if (Number.isFinite(dur) && dur > 0) {
            setDuration(dur)
          }
        }}
        onTimeUpdate={(e) => {
          if (!isScrubbing) {
            setCurrentTime(e.currentTarget.currentTime || 0)
          }
        }}
        className="pointer-events-none max-h-full max-w-full object-contain select-none"
      />

      {/* X-Style Long-Press Speed Indicator Pill (Left = 0.5x Slow, Right = 2.0x Fast) */}
      {holdSide && activeHoldRate !== null && (
        <div
          role="status"
          aria-live="polite"
          className="pointer-events-none absolute top-14 left-1/2 z-30 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-white/16 bg-black/72 px-3 py-1 text-xs font-semibold text-white shadow-lg backdrop-blur-md"
        >
          {holdSide === 'left' ? (
            <>
              <Rewind className="size-3.5 text-sky-300" />
              <span>{activeHoldRate}x 减速播放</span>
            </>
          ) : (
            <>
              <span>{activeHoldRate}x 倍速播放</span>
              <FastForward className="size-3.5 text-amber-300" />
            </>
          )}
        </div>
      )}

      {/* Double-Tap Pause / Play Feedback Pulse & Paused Badge */}
      {flashAction ? (
        <span
          key={flashAction.seq}
          aria-hidden="true"
          className="pointer-events-none absolute grid size-14 place-items-center rounded-full border border-white/22 bg-black/62 text-white backdrop-blur-md"
        >
          {flashAction.kind === 'pause' ? (
            <Pause className="size-6 fill-current" />
          ) : (
            <Play className="ml-0.5 size-6 fill-current" />
          )}
        </span>
      ) : (
        isPaused &&
        !holdSide && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute grid size-13 place-items-center rounded-full border border-white/20 bg-black/55 text-white/92 backdrop-blur-sm"
          >
            <Play className="ml-0.5 size-5.5 fill-current" />
          </span>
        )
      )}

      {/* Slim X-Style Scrubber Bar (anchored cleanly above bottom author info) */}
      {duration > 0 && (
        <div
          onPointerDown={(e) => e.stopPropagation()}
          onPointerMove={(e) => e.stopPropagation()}
          onPointerUp={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
          className={cn(
            'absolute inset-x-0 z-25 flex items-center gap-2 px-3.5 transition-opacity duration-200 sm:px-6',
            bottomOffsetClass,
            hudHidden && 'pointer-events-none opacity-0',
          )}
        >
          <button
            type="button"
            aria-label={isPaused ? '播放视频' : '暂停视频'}
            onClick={togglePlayPauseDirect}
            className="relative inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-white/90 after:absolute after:-inset-1.5 hover:text-white touch-manipulation"
          >
            {isPaused ? (
              <Play className="ml-0.25 size-3.5 fill-current" />
            ) : (
              <Pause className="size-3.5 fill-current" />
            )}
          </button>

          <input
            type="range"
            aria-label="视频播放进度"
            min={0}
            max={duration}
            step={0.05}
            value={Math.min(effectiveTime, duration)}
            onPointerDown={() => {
              setIsScrubbing(true)
              setScrubDraft(currentTime)
            }}
            onChange={(e) => {
              const nextVal = Number(e.target.value)
              setScrubDraft(nextVal)
              const vidEl = videoRef.current
              if (vidEl && Number.isFinite(nextVal)) {
                vidEl.currentTime = nextVal
                setCurrentTime(nextVal)
              }
            }}
            onPointerUp={() => setIsScrubbing(false)}
            onPointerCancel={() => setIsScrubbing(false)}
            className="h-1 min-w-0 flex-1 cursor-pointer accent-white touch-none"
          />

          <span className="shrink-0 text-[10px] font-medium text-white/75 tabular-nums">
            {formatScrubTime(effectiveTime)} / {formatScrubTime(duration)}
          </span>

          <VolumePopoverControl
            placement="top"
            size="sm"
            hudHidden={hudHidden}
            className="shrink-0"
          />
        </div>
      )}
    </div>
  )
}

export function ImmersiveFeedModal({
  open,
  onOpenChange,
  entries,
  initialWorkIndex,
  initialMediaIndex = 0,
  imageFormat,
  hasMore = false,
  isLoadingMore = false,
  onLoadMore,
  onJumpToAuthor,
  onInspectDetail,
}: ImmersiveFeedModalProps) {
  const verticalTrackRef = useRef<HTMLDivElement | null>(null)
  const horizTrackMapRef = useRef<Map<string, HTMLDivElement>>(new Map())
  const positionedHorizSessionRef = useRef<string>('')
  const positionedVertSessionRef = useRef<string>('')

  const vertRafRef = useRef<number | null>(null)
  const horizRafMapRef = useRef<Map<string, number>>(new Map())
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastLoadMoreLenRef = useRef<number>(-1)

  const [openSessionKey, setOpenSessionKey] = useState('')
  const [activeWorkIndex, setActiveWorkIndex] = useState(0)
  const [mediaIndexByUid, setMediaIndexByUid] = useState<Record<string, number>>(
    () => ({}),
  )
  const { volume, muted } = useMediaVolume()
  const [settledAnnouncement, setSettledAnnouncement] = useState('')
  const [liveOn, setLiveOn] = useState(true)
  const [hudHidden, setHudHidden] = useState(false)
  const [captionExpandedForUid, setCaptionExpandedForUid] = useState<
    string | null
  >(null)
  const [isSaving, setIsSaving] = useState(false)
  const [justSaved, setJustSaved] = useState(false)

  // Group resources per work: Vertical axis = Works (Cards), Horizontal axis = Intra-Card Media Slides
  const workRows = useMemo<WorkFeedRow[]>(() => {
    const out: WorkFeedRow[] = []
    entries.forEach((entry) => {
      const slides = extractWorkMediaSlides(entry.media)
      if (slides.length === 0) return
      out.push({
        workIndex: out.length,
        uid: entry.uid,
        entry,
        work: entry.media,
        platform: entry.platform,
        slides,
      })
    })
    return out
  }, [entries])

  const clampedInitialWorkIndex =
    workRows.length === 0
      ? 0
      : Math.max(0, Math.min(initialWorkIndex, workRows.length - 1))

  const initialRow = workRows[clampedInitialWorkIndex] || null
  const clampedInitialMediaIndex = initialRow
    ? Math.max(0, Math.min(initialMediaIndex, initialRow.slides.length - 1))
    : 0

  const sessionKey = open
    ? `${clampedInitialWorkIndex}:${clampedInitialMediaIndex}`
    : ''

  if (sessionKey !== openSessionKey) {
    setOpenSessionKey(sessionKey)
    if (open) {
      setActiveWorkIndex(clampedInitialWorkIndex)
      setMediaIndexByUid(
        initialRow && clampedInitialMediaIndex > 0
          ? { [initialRow.uid]: clampedInitialMediaIndex }
          : {},
      )
      setSettledAnnouncement('')
      setHudHidden(false)
    }
  }

  // Callback ref for outer vertical work feed track
  const setVerticalTrackNode = useCallback(
    (node: HTMLDivElement | null) => {
      verticalTrackRef.current = node
      if (
        node &&
        open &&
        sessionKey &&
        positionedVertSessionRef.current !== sessionKey
      ) {
        const h = node.clientHeight || window.innerHeight
        if (h > 0) {
          positionedVertSessionRef.current = sessionKey
          node.scrollTop = clampedInitialWorkIndex * h
        }
      }
    },
    [clampedInitialWorkIndex, open, sessionKey],
  )

  // Callback ref for each multi-item card's inner horizontal scroll-snap track
  const setHorizTrackNode = useCallback(
    (uid: string, node: HTMLDivElement | null, startMediaIdx: number) => {
      if (!node) {
        horizTrackMapRef.current.delete(uid)
        return
      }
      horizTrackMapRef.current.set(uid, node)
      const hKey = `${sessionKey}::${uid}`
      if (
        open &&
        sessionKey &&
        startMediaIdx > 0 &&
        positionedHorizSessionRef.current !== hKey
      ) {
        const w = node.clientWidth || window.innerWidth
        if (w > 0) {
          positionedHorizSessionRef.current = hKey
          node.scrollLeft = startMediaIdx * w
        }
      }
    },
    [open, sessionKey],
  )

  useEffect(() => {
    const horizRafs = horizRafMapRef.current
    return () => {
      if (vertRafRef.current !== null) {
        cancelAnimationFrame(vertRafRef.current)
      }
      for (const id of horizRafs.values()) {
        cancelAnimationFrame(id)
      }
      horizRafs.clear()
      if (settleTimerRef.current) {
        clearTimeout(settleTimerRef.current)
      }
      if (savedTimerRef.current) {
        clearTimeout(savedTimerRef.current)
      }
    }
  }, [])

  useEffect(() => {
    if (!open) {
      positionedVertSessionRef.current = ''
      positionedHorizSessionRef.current = ''
      lastLoadMoreLenRef.current = -1
      disposeMediaWithin(verticalTrackRef.current)
    }
  }, [open])

  // Backup initial positioning in case Portal mounted before layout dimensions settled
  useLayoutEffect(() => {
    if (!open || !sessionKey) return
    let cancelled = false
    const frame = requestAnimationFrame(() => {
      if (cancelled) return
      if (positionedVertSessionRef.current !== sessionKey) {
        const el = verticalTrackRef.current
        if (el) {
          const h = el.clientHeight || window.innerHeight
          if (h > 0) {
            positionedVertSessionRef.current = sessionKey
            el.scrollTop = clampedInitialWorkIndex * h
          }
        }
      }
      if (initialRow && clampedInitialMediaIndex > 0) {
        const hKey = `${sessionKey}::${initialRow.uid}`
        if (positionedHorizSessionRef.current !== hKey) {
          const hEl = horizTrackMapRef.current.get(initialRow.uid)
          if (hEl) {
            const w = hEl.clientWidth || window.innerWidth
            if (w > 0) {
              positionedHorizSessionRef.current = hKey
              hEl.scrollLeft = clampedInitialMediaIndex * w
            }
          }
        }
      }
    })
    return () => {
      cancelled = true
      cancelAnimationFrame(frame)
    }
  }, [
    clampedInitialMediaIndex,
    clampedInitialWorkIndex,
    initialRow,
    open,
    sessionKey,
  ])

  const clampedWorkIndex =
    workRows.length === 0
      ? 0
      : Math.max(0, Math.min(activeWorkIndex, workRows.length - 1))

  const activeRow = workRows[clampedWorkIndex] || null
  const activeMediaIndex = activeRow
    ? Math.max(
        0,
        Math.min(
          mediaIndexByUid[activeRow.uid] ?? 0,
          activeRow.slides.length - 1,
        ),
      )
    : 0
  const activeSlide = activeRow ? activeRow.slides[activeMediaIndex] || null : null
  const activeWork = activeRow?.work || null
  const activePlatform = activeRow?.platform || 'auto'

  // Vertical scroll handler (switches between Cards)
  const handleVerticalScroll = useCallback(() => {
    const el = verticalTrackRef.current
    if (!el || workRows.length === 0) return

    const computeWorkIdx = (): number => {
      const h = el.clientHeight
      if (h <= 0) return 0
      return Math.max(0, Math.min(workRows.length - 1, Math.round(el.scrollTop / h)))
    }

    if (vertRafRef.current === null) {
      vertRafRef.current = requestAnimationFrame(() => {
        vertRafRef.current = null
        const idx = computeWorkIdx()
        setActiveWorkIndex((prev) => (prev === idx ? prev : idx))
      })
    }

    if (settleTimerRef.current) {
      clearTimeout(settleTimerRef.current)
    }
    settleTimerRef.current = setTimeout(() => {
      settleTimerRef.current = null
      const idx = computeWorkIdx()
      setActiveWorkIndex((prev) => (prev === idx ? prev : idx))
      const row = workRows[idx]
      if (row) {
        setSettledAnnouncement(`作品 ${idx + 1} / ${workRows.length}`)
      }
    }, 120)
  }, [workRows])

  // Horizontal scroll handler (switches between Images/Videos inside the same Card)
  const handleHorizScroll = useCallback(
    (uid: string, slideCount: number, el: HTMLDivElement) => {
      if (slideCount <= 1) return
      if (horizRafMapRef.current.has(uid)) return

      const rafId = requestAnimationFrame(() => {
        horizRafMapRef.current.delete(uid)
        const w = el.clientWidth
        if (w <= 0) return
        const idx = Math.max(
          0,
          Math.min(slideCount - 1, Math.round(el.scrollLeft / w)),
        )
        setMediaIndexByUid((prev) =>
          (prev[uid] ?? 0) === idx ? prev : { ...prev, [uid]: idx },
        )
      })
      horizRafMapRef.current.set(uid, rafId)
    },
    [],
  )

  // Auto-paginate next batch of works when swiping vertically near the bottom card
  useEffect(() => {
    if (
      !open ||
      !hasMore ||
      isLoadingMore ||
      !onLoadMore ||
      workRows.length === 0
    ) {
      return
    }
    if (clampedWorkIndex >= workRows.length - 2) {
      if (lastLoadMoreLenRef.current !== workRows.length) {
        lastLoadMoreLenRef.current = workRows.length
        onLoadMore()
      }
    }
  }, [clampedWorkIndex, hasMore, isLoadingMore, onLoadMore, open, workRows.length])

  const scrollToWork = useCallback(
    (targetWorkIdx: number) => {
      const el = verticalTrackRef.current
      if (!el || workRows.length === 0) return
      const clamped = Math.max(0, Math.min(targetWorkIdx, workRows.length - 1))
      const h = el.clientHeight || window.innerHeight
      if (h <= 0) return
      const prefersReduced =
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches
      setActiveWorkIndex(clamped)
      el.scrollTo({
        top: clamped * h,
        behavior: prefersReduced ? 'instant' : 'smooth',
      })
    },
    [workRows.length],
  )

  const scrollToIntraCardMedia = useCallback(
    (targetMediaIdx: number) => {
      if (!activeRow || activeRow.slides.length <= 1) return
      const clamped = Math.max(
        0,
        Math.min(targetMediaIdx, activeRow.slides.length - 1),
      )
      setMediaIndexByUid((prev) => ({ ...prev, [activeRow.uid]: clamped }))
      const hEl = horizTrackMapRef.current.get(activeRow.uid)
      if (!hEl) return
      const w = hEl.clientWidth || window.innerWidth
      if (w <= 0) return
      const prefersReduced =
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches
      hEl.scrollTo({
        left: clamped * w,
        behavior: prefersReduced ? 'instant' : 'smooth',
      })
    },
    [activeRow],
  )

  // Keyboard 2-Axis navigation: Left/Right within current Card, Up/Down across Cards
  useEffect(() => {
    if (!open) return
    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT')
      ) {
        return
      }
      if (e.key === 'ArrowDown' || e.key === 'PageDown') {
        e.preventDefault()
        scrollToWork(clampedWorkIndex + 1)
      } else if (e.key === 'ArrowUp' || e.key === 'PageUp') {
        e.preventDefault()
        scrollToWork(clampedWorkIndex - 1)
      } else if (e.key === 'ArrowRight') {
        if (activeRow && activeRow.slides.length > 1) {
          e.preventDefault()
          scrollToIntraCardMedia(activeMediaIndex + 1)
        }
      } else if (e.key === 'ArrowLeft') {
        if (activeRow && activeRow.slides.length > 1) {
          e.preventDefault()
          scrollToIntraCardMedia(activeMediaIndex - 1)
        }
      } else if (e.key === 'm' || e.key === 'M') {
        e.preventDefault()
        toggleMediaMute(true)
      } else if (e.key === '[' || e.key === '-') {
        e.preventDefault()
        adjustMediaVolumeBy(-0.1, true)
      } else if (e.key === ']' || e.key === '=' || e.key === '+') {
        e.preventDefault()
        adjustMediaVolumeBy(0.1, true)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [
    activeMediaIndex,
    activeRow,
    clampedWorkIndex,
    open,
    scrollToIntraCardMedia,
    scrollToWork,
  ])

  const handleClose = useCallback(() => {
    disposeMediaWithin(verticalTrackRef.current)
    onOpenChange(false)
  }, [onOpenChange])

  const handleBlockedUnmuted = useCallback(() => {
    setMediaMuted(true, false)
  }, [])

  const toggleHud = useCallback(() => {
    setHudHidden((prev) => !prev)
  }, [])

  const markSavedFeedback = useCallback(() => {
    setJustSaved(true)
    if (savedTimerRef.current) {
      clearTimeout(savedTimerRef.current)
    }
    savedTimerRef.current = setTimeout(() => {
      savedTimerRef.current = null
      setJustSaved(false)
    }, 1400)
  }, [])

  const handleSaveCurrent = useCallback(async () => {
    if (!activeRow || !activeSlide || isSaving) return
    const { work, platform, slides } = activeRow
    const titleLabel = work.title || work.desc || platform || 'media'
    const seqPart = slides.length > 1 ? activeMediaIndex + 1 : undefined

    if (
      activeSlide.kind === 'video' ||
      (activeSlide.kind === 'live' &&
        liveOn &&
        isSafeHttpUrl(activeSlide.videoUrl))
    ) {
      if (!isSafeHttpUrl(activeSlide.videoUrl)) return
      const dlHref = buildProxyUrl(activeSlide.videoUrl, {
        platform,
        mediaType: 'video',
        filename: buildSanitizedFilename(
          [titleLabel, seqPart],
          activeSlide.kind === 'live' ? 'live_video' : 'video',
        ),
        download: true,
      })
      const a = document.createElement('a')
      a.href = dlHref
      a.download = ''
      a.rel = 'noopener'
      document.body.appendChild(a)
      a.click()
      a.remove()
      markSavedFeedback()
      showToast('已开始下载当前视频', 'success')
      return
    }

    if (!isSafeHttpUrl(activeSlide.imageUrl)) return
    setIsSaving(true)
    try {
      await dispatchMediaDownloads(
        [
          {
            url: activeSlide.imageUrl,
            platform,
            mediaType: 'image',
            filename: buildSanitizedFilename([titleLabel, seqPart], 'image'),
          },
        ],
        imageFormat,
        0,
      )
      markSavedFeedback()
    } finally {
      setIsSaving(false)
    }
  }, [
    activeMediaIndex,
    activeRow,
    activeSlide,
    imageFormat,
    isSaving,
    liveOn,
    markSavedFeedback,
  ])

  const activeAuthorTarget = useMemo(() => {
    if (!activeWork) return ''
    if (isDouyinPayload(activeWork, activePlatform)) {
      return resolveDouyinAuthorTarget(activeWork)
    }
    if (isTwitterPayload(activeWork, activePlatform)) {
      return resolveTwitterAuthorTarget(activeWork)
    }
    return ''
  }, [activePlatform, activeWork])

  const activeWorkPageUrl = useMemo(
    () =>
      activeWork
        ? resolveWorkPageUrl(activeWork, activeRow?.entry.sourceUrl)
        : '',
    [activeRow?.entry.sourceUrl, activeWork],
  )

  const activeHasAudio =
    activeSlide !== null &&
    (activeSlide.kind === 'video' ||
      (activeSlide.kind === 'live' &&
        liveOn &&
        isSafeHttpUrl(activeSlide.videoUrl)))

  const authorNameRaw = (activeWork?.author?.name || '').trim()
  const authorIdRaw = (activeWork?.author?.id || '').replace(/^@/, '').trim()
  const primaryAuthorLabel =
    authorNameRaw ||
    (authorIdRaw ? `@${authorIdRaw}` : getPlatformLabel(activePlatform))
  const secondaryHandle =
    activePlatform === 'twitter' &&
    authorIdRaw &&
    authorNameRaw &&
    authorNameRaw.toLowerCase() !== authorIdRaw.toLowerCase()
      ? `@${authorIdRaw}`
      : ''

  const captionText = activeWork
    ? (activeWork.desc || activeWork.title || '').trim()
    : ''
  const isCaptionExpanded =
    Boolean(activeRow) && captionExpandedForUid === activeRow.uid

  const diggText = formatCount(activeWork?.extra?.statistics?.digg_count)
  const commentText = formatCount(activeWork?.extra?.statistics?.comment_count)
  const durationText = formatDuration(activeSlide?.durationSec)

  const mediaKindShort =
    activeSlide?.kind === 'video'
      ? '视频'
      : activeSlide?.kind === 'live'
        ? '实况'
        : '图'

  const scrubberBottomClass = captionText
    ? 'bottom-[max(4.1rem,calc(env(safe-area-inset-bottom,0px)+3.5rem))]'
    : 'bottom-[max(2.9rem,calc(env(safe-area-inset-bottom,0px)+2.3rem))]'

  return (
    <DialogPrimitive.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          handleClose()
        }
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-100 bg-black" />
        <DialogPrimitive.Content
          aria-label="沉浸式媒体浏览"
          onOpenAutoFocus={(e) => e.preventDefault()}
          className="fixed inset-0 z-105 flex flex-col overflow-hidden bg-black text-white outline-none"
        >
          <DialogPrimitive.Title className="sr-only">
            沉浸式媒体浏览
          </DialogPrimitive.Title>
          <DialogPrimitive.Description className="sr-only">
            同一作品内左右滑动切换图片或视频，上下滑动切换不同作品；视频支持双击暂停、长按左侧减速与长按右侧倍速播放
          </DialogPrimitive.Description>

          <p className="sr-only" role="status" aria-live="polite">
            {settledAnnouncement}
          </p>

          {/* Compact Top Chrome: Story-style Horizontal Intra-Card Segments + Minimal 32px Controls */}
          <div
            className={cn(
              'pointer-events-none absolute inset-x-0 top-0 z-30 flex flex-col gap-2 bg-gradient-to-b from-black/72 via-black/28 to-transparent px-3 pt-[max(0.5rem,env(safe-area-inset-top,0px))] pb-4 transition-opacity duration-200 sm:px-5',
              hudHidden && 'opacity-0',
            )}
          >
            {activeRow && activeRow.slides.length > 1 && (
              <nav
                aria-label="当前作品内左右滑动进度"
                className={cn(
                  'flex w-full items-center gap-1',
                  !hudHidden && 'pointer-events-auto',
                )}
              >
                {activeRow.slides.map((s, sIdx) => {
                  const isCurrent = sIdx === activeMediaIndex
                  const isPassed = sIdx < activeMediaIndex
                  return (
                    <button
                      key={`${activeRow.uid}_seg_${sIdx}_${s.id}`}
                      type="button"
                      aria-label={`跳至当前作品第 ${sIdx + 1} / ${activeRow.slides.length} 项`}
                      aria-current={isCurrent ? 'true' : undefined}
                      onClick={() => scrollToIntraCardMedia(sIdx)}
                      className="group relative flex h-3 flex-1 cursor-pointer items-center touch-manipulation"
                    >
                      <span
                        className={cn(
                          'block w-full rounded-full transition-all duration-150',
                          isCurrent
                            ? 'h-[3px] bg-white shadow-[0_0_6px_rgba(255,255,255,0.65)]'
                            : isPassed
                              ? 'h-[2px] bg-white/72'
                              : 'h-[2px] bg-white/26 group-hover:bg-white/45',
                        )}
                      />
                    </button>
                  )
                })}
              </nav>
            )}

            <div className="flex items-center justify-between gap-2">
              <div
                className={cn(
                  'flex min-w-0 items-center gap-1.5',
                  !hudHidden && 'pointer-events-auto',
                )}
              >
                {activeRow && (
                  <span className="inline-flex h-7 items-center gap-1.5 rounded-full border border-white/12 bg-black/48 px-2.5 text-[11px] font-medium text-white/90 tabular-nums backdrop-blur-md">
                    <span>
                      {activeRow.workIndex + 1}/{workRows.length}
                      {hasMore ? '+' : ''}
                    </span>
                    {activeRow.slides.length > 1 ? (
                      <>
                        <span className="text-white/35">·</span>
                        <span className="font-semibold text-white">
                          {mediaKindShort} {activeMediaIndex + 1}/
                          {activeRow.slides.length}
                        </span>
                      </>
                    ) : (
                      (activeSlide?.qualityLabel || durationText) && (
                        <>
                          <span className="text-white/35">·</span>
                          <span className="text-white/75">
                            {activeSlide?.qualityLabel || durationText}
                          </span>
                        </>
                      )
                    )}
                  </span>
                )}

                {activeSlide?.kind === 'live' &&
                  isSafeHttpUrl(activeSlide.videoUrl) && (
                    <button
                      type="button"
                      aria-pressed={liveOn}
                      onClick={() => setLiveOn((prev) => !prev)}
                      className={cn(
                        'relative inline-flex h-7 cursor-pointer items-center gap-1 rounded-full border px-2.25 text-[11px] font-semibold transition-colors after:absolute after:-inset-1.5 touch-manipulation',
                        liveOn
                          ? 'border-amber-400/50 bg-amber-500/90 text-slate-950'
                          : 'border-white/16 bg-black/48 text-white/85',
                      )}
                    >
                      <Radio className="size-3" />
                      <span>LIVE</span>
                    </button>
                  )}
              </div>

              <div
                className={cn(
                  'flex shrink-0 items-center gap-2',
                  !hudHidden && 'pointer-events-auto',
                )}
              >
                {activeHasAudio && (
                  <VolumePopoverControl
                    placement="bottom"
                    size="md"
                    hudHidden={hudHidden}
                  />
                )}

                {activeSlide && (
                  <button
                    type="button"
                    disabled={isSaving}
                    aria-label={
                      activeSlide.kind === 'video' ? '保存当前视频' : '保存当前原图'
                    }
                    title={
                      activeSlide.kind === 'video'
                        ? '下载当前无水印视频'
                        : `下载当前无水印原图 (${getFormatShortLabel(imageFormat)})`
                    }
                    onClick={() => void handleSaveCurrent()}
                    className={cn(
                      'relative inline-flex size-8 cursor-pointer items-center justify-center rounded-full border backdrop-blur-md transition-colors after:absolute after:-inset-1.5 disabled:opacity-50 touch-manipulation',
                      justSaved
                        ? 'border-emerald-400/50 bg-emerald-500/85 text-white'
                        : 'border-white/14 bg-black/48 text-white/92 hover:bg-white/18',
                    )}
                  >
                    {isSaving ? (
                      <Loader2 className="size-3.75 animate-spin" />
                    ) : justSaved ? (
                      <Check className="size-3.75" />
                    ) : (
                      <Download className="size-3.75" />
                    )}
                  </button>
                )}

                <button
                  type="button"
                  aria-label="关闭全屏预览"
                  title="关闭 (Esc)"
                  onClick={handleClose}
                  className="relative inline-flex size-8 cursor-pointer items-center justify-center rounded-full border border-white/14 bg-black/48 text-white/92 backdrop-blur-md transition-colors after:absolute after:-inset-1.5 hover:bg-white/18 touch-manipulation"
                >
                  <X className="size-4" />
                </button>
              </div>
            </div>
          </div>

          {/* Outer Vertical Scroll-Snap Feed (1 Row = 1 Card; Up/Down switches Cards) */}
          <div
            ref={setVerticalTrackNode}
            onScroll={handleVerticalScroll}
            role="region"
            aria-roledescription="carousel"
            aria-label="上下滑动切换作品卡片"
            tabIndex={0}
            className="h-full w-full overflow-y-auto overscroll-y-contain snap-y snap-mandatory outline-none [scrollbar-width:none] [&::-webkit-scrollbar]:hidden touch-manipulation"
          >
            {workRows.map((row) => {
              const workDist = Math.abs(row.workIndex - clampedWorkIndex)
              const isCurrentWork = row.workIndex === clampedWorkIndex
              const rowMediaIdx = Math.max(
                0,
                Math.min(
                  mediaIndexByUid[row.uid] ?? 0,
                  row.slides.length - 1,
                ),
              )
              const startMediaIdx =
                row.workIndex === clampedInitialWorkIndex
                  ? clampedInitialMediaIndex
                  : 0

              const renderSlideContent = (
                slide: WorkMediaSlideItem,
                mIdx: number,
              ) => {
                const isActiveSlide = isCurrentWork && mIdx === rowMediaIdx
                const shouldMountImg =
                  workDist <= 1 && Math.abs(mIdx - rowMediaIdx) <= 2
                const playVideo =
                  isActiveSlide &&
                  (slide.kind === 'video' ||
                    (slide.kind === 'live' &&
                      liveOn &&
                      isSafeHttpUrl(slide.videoUrl)))

                const altLabel = `${row.work.title || row.work.desc || '媒体预览'} (${mIdx + 1}/${row.slides.length})`

                if (playVideo) {
                  return (
                    <ActiveXVideoStage
                      key={`${row.uid}_vid_${mIdx}_${liveOn}`}
                      videoUrl={slide.videoUrl}
                      posterCandidates={slide.imageFallbacks}
                      platform={row.platform}
                      volume={volume}
                      muted={muted}
                      loop={
                        Boolean(slide.isGif) ||
                        slide.kind === 'live' ||
                        !slide.durationSec ||
                        slide.durationSec <= 90
                      }
                      hudHidden={hudHidden}
                      bottomOffsetClass={scrubberBottomClass}
                      onToggleHud={toggleHud}
                      onBlockedUnmutedAutoplay={handleBlockedUnmuted}
                    />
                  )
                }

                if (!shouldMountImg) {
                  return null
                }

                return (
                  <div
                    onClick={toggleHud}
                    className="relative flex size-full items-center justify-center select-none"
                  >
                    <SlideFallbackImage
                      candidates={slide.imageFallbacks}
                      platform={row.platform}
                      alt={altLabel}
                    />
                    {(slide.kind === 'video' ||
                      (slide.kind === 'live' && liveOn)) && (
                      <span
                        aria-hidden="true"
                        className="pointer-events-none absolute grid size-12 place-items-center rounded-full border border-white/20 bg-black/55 text-white backdrop-blur-sm"
                      >
                        <Play className="ml-0.5 size-5 fill-current" />
                      </span>
                    )}
                  </div>
                )
              }

              return (
                <section
                  key={row.uid}
                  role="group"
                  aria-roledescription="slide"
                  aria-label={`作品 ${row.workIndex + 1} / ${workRows.length}`}
                  className="relative flex h-full w-full shrink-0 snap-start snap-always items-center justify-center overflow-hidden bg-black select-none"
                >
                  {row.slides.length === 1 ? (
                    renderSlideContent(row.slides[0], 0)
                  ) : (
                    /* Inner Horizontal Scroll-Snap Track (Left/Right switches Images/Videos inside the same Card) */
                    <div
                      ref={(node) =>
                        setHorizTrackNode(row.uid, node, startMediaIdx)
                      }
                      onScroll={(e) =>
                        handleHorizScroll(
                          row.uid,
                          row.slides.length,
                          e.currentTarget,
                        )
                      }
                      role="group"
                      aria-roledescription="carousel"
                      aria-label={`作品 ${row.workIndex + 1} 内媒体左右滑动`}
                      className="flex h-full w-full flex-row overflow-x-auto overscroll-x-contain snap-x snap-mandatory outline-none [scrollbar-width:none] [&::-webkit-scrollbar]:hidden touch-manipulation"
                    >
                      {row.slides.map((slide, mIdx) => (
                        <div
                          key={`${row.uid}_h_${mIdx}_${slide.id}`}
                          role="group"
                          aria-roledescription="slide"
                          aria-label={`第 ${mIdx + 1} / ${row.slides.length} 项`}
                          className="relative flex h-full w-full shrink-0 snap-center snap-always items-center justify-center overflow-hidden"
                        >
                          {renderSlideContent(slide, mIdx)}
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              )
            })}

            {isLoadingMore && (
              <div className="flex h-20 w-full shrink-0 items-center justify-center gap-2 bg-black text-xs text-white/75">
                <Loader2 className="size-3.5 animate-spin text-white/80" />
                <span>正在加载更多作品...</span>
              </div>
            )}
          </div>

          {/* Sleek Single-Row + 1-Line Caption Bottom Overlay */}
          {activeRow && activeWork && (
            <div
              className={cn(
                'pointer-events-none absolute inset-x-0 bottom-0 z-20 flex flex-col gap-1 bg-gradient-to-t from-black/82 via-black/44 to-transparent px-3.5 pt-7 pb-[max(0.75rem,env(safe-area-inset-bottom,0px))] transition-opacity duration-200 sm:px-6',
                hudHidden && 'opacity-0',
              )}
            >
              <div className="flex min-w-0 items-center justify-between gap-2">
                <div
                  className={cn(
                    'flex min-w-0 flex-1 items-center gap-1.5',
                    !hudHidden && 'pointer-events-auto',
                  )}
                >
                  {activeAuthorTarget && onJumpToAuthor ? (
                    <button
                      type="button"
                      title="查看该创作者主页"
                      onClick={() => {
                        handleClose()
                        onJumpToAuthor(activeAuthorTarget, activeWork)
                      }}
                      className="inline-flex max-w-full min-w-0 cursor-pointer items-center gap-0.5 text-left text-[13px] font-semibold text-white drop-shadow-xs transition-opacity hover:opacity-80 touch-manipulation"
                    >
                      <span className="truncate">{primaryAuthorLabel}</span>
                      {secondaryHandle && (
                        <span className="ml-1 hidden truncate text-[11px] font-normal text-white/65 sm:inline">
                          {secondaryHandle}
                        </span>
                      )}
                      <ChevronRight className="size-3.5 shrink-0 text-white/70" />
                    </button>
                  ) : (
                    <span className="truncate text-[13px] font-semibold text-white drop-shadow-xs">
                      {primaryAuthorLabel}
                    </span>
                  )}

                  {diggText !== null && (
                    <span className="ml-1 inline-flex shrink-0 items-center gap-0.75 text-[11px] text-white/68 tabular-nums">
                      <Heart className="size-2.75 text-rose-400/90" />
                      <span>{diggText}</span>
                    </span>
                  )}
                  {commentText !== null && (
                    <span className="inline-flex shrink-0 items-center gap-0.75 text-[11px] text-white/68 tabular-nums">
                      <MessageCircle className="size-2.75 text-white/65" />
                      <span>{commentText}</span>
                    </span>
                  )}
                </div>

                <div
                  className={cn(
                    'flex shrink-0 items-center gap-1.5',
                    !hudHidden && 'pointer-events-auto',
                  )}
                >
                  {onInspectDetail && (
                    <button
                      type="button"
                      onClick={() => {
                        const targetEntry = activeRow.entry
                        handleClose()
                        onInspectDetail(targetEntry)
                      }}
                      className="relative inline-flex h-7 cursor-pointer items-center rounded-full border border-white/14 bg-white/10 px-2.5 text-[11px] font-medium text-white/90 backdrop-blur-md transition-colors after:absolute after:-inset-1 hover:bg-white/18 touch-manipulation"
                    >
                      详情
                    </button>
                  )}

                  {activeWorkPageUrl && (
                    <a
                      href={activeWorkPageUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label="打开原帖"
                      title="在新标签页打开原帖"
                      className="relative inline-flex size-7 items-center justify-center rounded-full border border-white/14 bg-white/10 text-white/88 backdrop-blur-md transition-colors after:absolute after:-inset-1 hover:bg-white/18 touch-manipulation"
                    >
                      <ExternalLink className="size-3.25" />
                    </a>
                  )}
                </div>
              </div>

              {captionText && (
                <button
                  type="button"
                  onClick={() =>
                    setCaptionExpandedForUid((prev) =>
                      prev === activeRow.uid ? null : activeRow.uid,
                    )
                  }
                  className={cn(
                    'max-w-2xl cursor-pointer text-left text-[12px] leading-snug text-white/76 drop-shadow-xs',
                    !hudHidden && 'pointer-events-auto',
                    isCaptionExpanded
                      ? 'max-h-24 overflow-y-auto whitespace-pre-wrap'
                      : 'line-clamp-1',
                  )}
                >
                  {captionText}
                </button>
              )}
            </div>
          )}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}

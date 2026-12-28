import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import * as DialogPrimitive from '@radix-ui/react-dialog'
import {
  Check,
  Download,
  FastForward,
  Loader2,
  Pause,
  Play,
  Radio,
  Rewind,
  Video,
  X,
} from 'lucide-react'

import { buildProxyUrl, disposeMediaWithin, isSafeHttpUrl } from '@/lib/api'
import { useApp } from '@/lib/app-context'
import {
  dispatchMediaDownloads,
  getFormatShortLabel,
  getImageDownloadFormat,
  IMAGE_DOWNLOAD_FORMAT_OPTIONS,
  resolveImageDownloadScope,
  type ImageDownloadFormat,
} from '@/lib/image-download'
import type { LightboxMediaItem } from '@/lib/types'
import { cn } from '@/lib/utils'
import { useXVideoGestures } from './x-video-gestures'
import {
  adjustMediaVolumeBy,
  applyVolumeToMediaElement,
  setMediaMuted,
  toggleMediaMute,
  useMediaVolume,
  VolumePopoverControl,
} from './media-volume-control'

function LightboxLiveVideo({
  videoProxySrc,
  posterSrc,
}: {
  videoProxySrc: string
  posterSrc?: string
}) {
  const { volume, muted } = useMediaVolume()
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const audioInitRef = useRef({ volume, muted })
  const [isPaused, setIsPaused] = useState(false)

  const { holdSide, activeHoldRate, flashAction, gestureProps } =
    useXVideoGestures({
      videoRef,
    })

  useLayoutEffect(() => {
    audioInitRef.current = { volume, muted }
  }, [muted, volume])

  useEffect(() => {
    const vidEl = videoRef.current
    if (!vidEl || !videoProxySrc) return
    const { volume: initVol, muted: initMuted } = audioInitRef.current
    applyVolumeToMediaElement(vidEl, initVol, initMuted)
    void vidEl.play().catch(() => {
      if (!vidEl.muted) {
        vidEl.muted = true
        setMediaMuted(true, false)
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

  useEffect(() => {
    applyVolumeToMediaElement(videoRef.current, volume, muted)
  }, [muted, volume])

  return (
    <div
      {...gestureProps}
      onClick={(e) => e.stopPropagation()}
      className="relative flex size-full items-center justify-center select-none [-webkit-touch-callout:none] touch-manipulation"
    >
      <video
        ref={videoRef}
        loop
        playsInline
        preload="auto"
        src={videoProxySrc}
        poster={posterSrc || undefined}
        onPlay={() => setIsPaused(false)}
        onPause={() => setIsPaused(true)}
        className="pointer-events-none max-h-full max-w-full bg-black object-contain outline-none select-none"
      />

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
    </div>
  )
}

export function LightboxModal() {
  const {
    closeLightbox,
    lightbox,
    route,
    setLightboxIndex,
    toggleLightboxLive,
  } = useApp()

  const trackRef = useRef<HTMLDivElement | null>(null)
  const rafIdRef = useRef<number | null>(null)
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const positionedItemsRef = useRef<LightboxMediaItem[] | null>(null)

  const [formatOverride, setFormatOverride] = useState<{
    forItems: LightboxMediaItem[]
    format: ImageDownloadFormat
  } | null>(null)
  const [isSavingImage, setIsSavingImage] = useState(false)
  const [justSaved, setJustSaved] = useState(false)

  const { items, index, liveOn, open, platform, initialFormat } = lightbox
  const defaultFormat =
    initialFormat || getImageDownloadFormat(resolveImageDownloadScope(route))
  const imageFormat: ImageDownloadFormat =
    formatOverride && formatOverride.forItems === items
      ? formatOverride.format
      : defaultFormat
  const setImageFormat = (next: ImageDownloadFormat) => {
    setFormatOverride({ forItems: items, format: next })
  }

  const clampedIndex =
    items.length > 0 ? Math.max(0, Math.min(index, items.length - 1)) : 0
  const item = open && items.length > 0 ? items[clampedIndex] || null : null
  const hasImage = Boolean(item && isSafeHttpUrl(item.image))
  const isLive = Boolean(item && isSafeHttpUrl(item.video))
  const playLive = isLive && (liveOn || !hasImage)
  const hasMultiple = items.length > 1

  const videoDownloadHref =
    item && isLive
      ? buildProxyUrl(item.video, {
          platform,
          mediaType: 'video',
          download: true,
        })
      : ''

  const setTrackNode = useCallback(
    (node: HTMLDivElement | null) => {
      trackRef.current = node
      if (node && open && positionedItemsRef.current !== items) {
        const w = node.clientWidth || window.innerWidth
        if (w > 0) {
          positionedItemsRef.current = items
          node.scrollLeft = clampedIndex * w
        }
      }
    },
    [clampedIndex, items, open],
  )

  useLayoutEffect(() => {
    if (!open) {
      positionedItemsRef.current = null
      return
    }
    if (positionedItemsRef.current === items) return
    let cancelled = false
    const frame = requestAnimationFrame(() => {
      if (cancelled || positionedItemsRef.current === items) return
      const el = trackRef.current
      if (!el) return
      const w = el.clientWidth || window.innerWidth
      if (w > 0) {
        positionedItemsRef.current = items
        el.scrollLeft = clampedIndex * w
      }
    })
    return () => {
      cancelled = true
      cancelAnimationFrame(frame)
    }
  }, [clampedIndex, items, open])

  const scrollToSlide = useCallback(
    (targetIdx: number) => {
      const el = trackRef.current
      if (!el || items.length === 0) return
      const wrapped = ((targetIdx % items.length) + items.length) % items.length
      const w = el.clientWidth || window.innerWidth
      if (w <= 0) return
      const prefersReduced =
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches
      setLightboxIndex(wrapped)
      el.scrollTo({
        left: wrapped * w,
        behavior: prefersReduced ? 'instant' : 'smooth',
      })
    },
    [items.length, setLightboxIndex],
  )

  const handleTrackScroll = useCallback(() => {
    const el = trackRef.current
    if (!el || items.length === 0) return
    if (rafIdRef.current !== null) return
    rafIdRef.current = requestAnimationFrame(() => {
      rafIdRef.current = null
      const w = el.clientWidth
      if (w <= 0 || items.length === 0) return
      const nextIdx = Math.max(
        0,
        Math.min(items.length - 1, Math.round(el.scrollLeft / w)),
      )
      setLightboxIndex(nextIdx)
    })
  }, [items.length, setLightboxIndex])

  useEffect(() => {
    if (!open) {
      disposeMediaWithin(trackRef.current)
    }
  }, [open])

  useEffect(() => {
    const rootEl = trackRef.current
    return () => {
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current)
      }
      if (savedTimerRef.current) {
        clearTimeout(savedTimerRef.current)
      }
      disposeMediaWithin(rootEl)
    }
  }, [])

  useEffect(() => {
    if (!open) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft') {
        e.preventDefault()
        scrollToSlide(clampedIndex - 1)
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        scrollToSlide(clampedIndex + 1)
      } else if (playLive && (e.key === 'm' || e.key === 'M')) {
        e.preventDefault()
        toggleMediaMute(true)
      } else if (playLive && (e.key === '[' || e.key === '-')) {
        e.preventDefault()
        adjustMediaVolumeBy(-0.1, true)
      } else if (
        playLive &&
        (e.key === ']' || e.key === '=' || e.key === '+')
      ) {
        e.preventDefault()
        adjustMediaVolumeBy(0.1, true)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [clampedIndex, open, playLive, scrollToSlide])

  return (
    <DialogPrimitive.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          disposeMediaWithin(trackRef.current)
          closeLightbox()
        }
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-100 bg-black/96 backdrop-blur-md" />
        <DialogPrimitive.Content
          aria-label="高清大图与实况预览"
          onOpenAutoFocus={(e) => e.preventDefault()}
          className="fixed inset-0 z-105 flex flex-col overflow-hidden text-white outline-none"
        >
          <DialogPrimitive.Title className="sr-only">
            高清大图与实况预览
          </DialogPrimitive.Title>
          <DialogPrimitive.Description className="sr-only">
            左右滑动或使用左右方向键切换同一作品内的图片与实况，视频支持双击暂停与长按左右减速加速
          </DialogPrimitive.Description>

          {/* Compact Top Chrome: Slim Progress Segments + 32px Controls */}
          <div className="pointer-events-none absolute inset-x-0 top-0 z-30 flex flex-col gap-2 bg-gradient-to-b from-black/72 via-black/28 to-transparent px-3 pt-[max(0.5rem,env(safe-area-inset-top,0px))] pb-4 sm:px-6">
            {hasMultiple && items.length <= 20 && (
              <nav
                aria-label="切换图集页面"
                className="pointer-events-auto flex w-full items-center gap-1"
              >
                {items.map((_, dotIdx) => {
                  const active = dotIdx === clampedIndex
                  const passed = dotIdx < clampedIndex
                  return (
                    <button
                      key={`lb-seg-${dotIdx}`}
                      type="button"
                      aria-label={`查看第 ${dotIdx + 1} 张`}
                      aria-current={active ? 'true' : undefined}
                      onClick={() => scrollToSlide(dotIdx)}
                      className="group relative flex h-3 flex-1 cursor-pointer items-center touch-manipulation"
                    >
                      <span
                        className={cn(
                          'block w-full rounded-full transition-all duration-150',
                          active
                            ? 'h-[3px] bg-white shadow-[0_0_6px_rgba(255,255,255,0.65)]'
                            : passed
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
              <div className="pointer-events-auto flex items-center gap-1.5">
                <span className="inline-flex h-7 items-center rounded-full border border-white/12 bg-black/48 px-2.5 text-[11px] font-medium text-white/90 tabular-nums backdrop-blur-md">
                  {items.length > 0
                    ? `${clampedIndex + 1} / ${items.length}`
                    : '0 / 0'}
                </span>

                {isLive && hasImage && (
                  <button
                    type="button"
                    aria-pressed={playLive}
                    onClick={toggleLightboxLive}
                    title="切换动态实况 / 静态图"
                    className={cn(
                      'relative inline-flex h-7 cursor-pointer items-center gap-1 rounded-full border px-2.25 text-[11px] font-semibold transition-colors after:absolute after:-inset-1.5 touch-manipulation',
                      playLive
                        ? 'border-amber-400/50 bg-amber-500/90 text-slate-950'
                        : 'border-white/16 bg-black/48 text-white/85',
                    )}
                  >
                    <Radio className="size-3" />
                    <span>LIVE</span>
                  </button>
                )}
              </div>

              <div className="pointer-events-auto flex items-center gap-2">
                {hasImage && item && (
                  <div
                    role="group"
                    aria-label="选择下载图片格式"
                    className="hidden items-center rounded-full border border-white/14 bg-black/48 p-0.5 backdrop-blur-md sm:inline-flex"
                  >
                    {IMAGE_DOWNLOAD_FORMAT_OPTIONS.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() =>
                          setImageFormat(opt.value as ImageDownloadFormat)
                        }
                        className={cn(
                          'cursor-pointer rounded-full px-2 py-0.5 text-[10px] font-semibold transition-colors',
                          imageFormat === opt.value
                            ? 'bg-white text-slate-950'
                            : 'text-white/75 hover:text-white',
                        )}
                      >
                        {opt.shortLabel}
                      </button>
                    ))}
                  </div>
                )}

                {playLive && (
                  <VolumePopoverControl placement="bottom" size="md" />
                )}

                {isLive && videoDownloadHref && (
                  <a
                    href={videoDownloadHref}
                    download=""
                    title="下载实况视频"
                    aria-label="下载实况视频"
                    className="relative inline-flex size-8 items-center justify-center rounded-full border border-white/14 bg-black/48 text-white/92 backdrop-blur-md transition-colors after:absolute after:-inset-1.5 hover:bg-white/18 touch-manipulation"
                  >
                    <Video className="size-3.75" />
                  </a>
                )}

                {hasImage && item && (
                  <button
                    type="button"
                    disabled={isSavingImage}
                    title={`保存原图 (${getFormatShortLabel(imageFormat)})`}
                    aria-label={`保存原图 (${getFormatShortLabel(imageFormat)})`}
                    onClick={async () => {
                      if (!item || !isSafeHttpUrl(item.image)) return
                      setIsSavingImage(true)
                      try {
                        await dispatchMediaDownloads(
                          [
                            {
                              url: item.image,
                              platform: platform || 'auto',
                              mediaType: 'image',
                              filename: `${platform || 'omniclip'}_image_${clampedIndex + 1}`,
                            },
                          ],
                          imageFormat,
                          0,
                        )
                        setJustSaved(true)
                        if (savedTimerRef.current) {
                          clearTimeout(savedTimerRef.current)
                        }
                        savedTimerRef.current = setTimeout(() => {
                          savedTimerRef.current = null
                          setJustSaved(false)
                        }, 1400)
                      } finally {
                        setIsSavingImage(false)
                      }
                    }}
                    className={cn(
                      'relative inline-flex size-8 cursor-pointer items-center justify-center rounded-full border backdrop-blur-md transition-colors after:absolute after:-inset-1.5 disabled:opacity-50 touch-manipulation',
                      justSaved
                        ? 'border-emerald-400/50 bg-emerald-500/85 text-white'
                        : 'border-white/14 bg-black/48 text-white/92 hover:bg-white/18',
                    )}
                  >
                    {isSavingImage ? (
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
                  aria-label="关闭大图"
                  onClick={() => {
                    disposeMediaWithin(trackRef.current)
                    closeLightbox()
                  }}
                  className="relative inline-flex size-8 cursor-pointer items-center justify-center rounded-full border border-white/14 bg-black/48 text-white/92 backdrop-blur-md transition-colors after:absolute after:-inset-1.5 hover:bg-white/18 touch-manipulation"
                >
                  <X className="size-4" />
                </button>
              </div>
            </div>
          </div>

          {/* Native Horizontal Scroll-Snap Media Track (Same Card = Left/Right Swipe) */}
          <div
            ref={setTrackNode}
            onScroll={handleTrackScroll}
            role="region"
            aria-roledescription="carousel"
            aria-label="左右滑动切换高清图片与实况"
            tabIndex={0}
            className="flex h-full w-full flex-row overflow-x-auto overscroll-x-contain snap-x snap-mandatory outline-none [scrollbar-width:none] [&::-webkit-scrollbar]:hidden touch-manipulation"
          >
            {items.map((slideItem, slideIdx) => {
              const isCurrent = slideIdx === clampedIndex
              const distance = Math.abs(slideIdx - clampedIndex)
              const slideHasImg = isSafeHttpUrl(slideItem.image)
              const slideIsLive = isSafeHttpUrl(slideItem.video)
              const slidePlayLive =
                isCurrent && slideIsLive && (liveOn || !slideHasImg)

              const imgSrc = slideHasImg
                ? buildProxyUrl(slideItem.image, {
                    platform,
                    mediaType: 'image',
                  })
                : ''
              const vidSrc = slideIsLive
                ? buildProxyUrl(slideItem.video, {
                    platform,
                    mediaType: 'video',
                  })
                : ''

              return (
                <section
                  key={`lb-slide-${slideIdx}-${slideItem.image || slideItem.video}`}
                  role="group"
                  aria-roledescription="slide"
                  aria-label={`第 ${slideIdx + 1} / ${items.length} 张`}
                  onClick={(e) => {
                    if (e.target === e.currentTarget) {
                      disposeMediaWithin(trackRef.current)
                      closeLightbox()
                    }
                  }}
                  className="relative flex h-full w-full shrink-0 snap-center snap-always items-center justify-center overflow-hidden select-none"
                >
                  {slidePlayLive && vidSrc ? (
                    <LightboxLiveVideo
                      videoProxySrc={vidSrc}
                      posterSrc={imgSrc}
                    />
                  ) : distance <= 2 && slideHasImg && imgSrc ? (
                    <div className="relative flex size-full items-center justify-center">
                      <img
                        src={imgSrc}
                        alt={`原图高清预览 ${slideIdx + 1}`}
                        decoding="async"
                        draggable={false}
                        className="max-h-full max-w-full object-contain select-none"
                      />
                      {slideIsLive && liveOn && !isCurrent && (
                        <span
                          aria-hidden="true"
                          className="pointer-events-none absolute grid size-12 place-items-center rounded-full border border-white/20 bg-black/55 text-white backdrop-blur-sm"
                        >
                          <Play className="ml-0.5 size-5 fill-current" />
                        </span>
                      )}
                    </div>
                  ) : null}
                </section>
              )
            })}
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}

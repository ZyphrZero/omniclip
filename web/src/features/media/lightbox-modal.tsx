import { useEffect, useRef } from 'react'
import * as DialogPrimitive from '@radix-ui/react-dialog'
import {
  ChevronLeft,
  ChevronRight,
  ImageDown,
  Radio,
  Video,
  X,
} from 'lucide-react'

import { Button } from '@/components/ui/button'
import { buildProxyUrl, disposeMediaWithin, isSafeHttpUrl } from '@/lib/api'
import { useApp } from '@/lib/app-context'
import { cn } from '@/lib/utils'

export function LightboxModal() {
  const {
    closeLightbox,
    lightbox,
    stepLightbox,
    toggleLightboxLive,
  } = useApp()

  const stageRef = useRef<HTMLDivElement | null>(null)
  const videoRef = useRef<HTMLVideoElement | null>(null)

  const { items, index, liveOn, open, platform } = lightbox
  const item = open && items.length > 0 ? items[index] || null : null
  const hasImage = Boolean(item && isSafeHttpUrl(item.image))
  const isLive = Boolean(item && isSafeHttpUrl(item.video))
  const playLive = isLive && (liveOn || !hasImage)
  const hasMultiple = items.length > 1

  const imageProxySrc =
    item && hasImage
      ? buildProxyUrl(item.image, { platform, mediaType: 'image' })
      : ''

  const videoProxySrc =
    item && isLive
      ? buildProxyUrl(item.video, { platform, mediaType: 'video' })
      : ''

  const imageDownloadHref =
    item && hasImage
      ? buildProxyUrl(item.image, {
          platform,
          mediaType: 'image',
          download: true,
        })
      : ''

  const videoDownloadHref =
    item && isLive
      ? buildProxyUrl(item.video, {
          platform,
          mediaType: 'video',
          download: true,
        })
      : ''

  // Autoplay Live Photo video when active; deterministically tear down when toggled off or closed
  useEffect(() => {
    const vidEl = videoRef.current
    if (!open || !playLive || !videoProxySrc || !vidEl) {
      if (vidEl) {
        disposeMediaWithin(vidEl)
      }
      return
    }
    vidEl.muted = false
    void vidEl.play().catch(() => {
      vidEl.muted = true
      void vidEl.play().catch(() => {
        // ignore
      })
    })
  }, [open, playLive, videoProxySrc])

  // Ensure streams close immediately when modal closes or unmounts
  useEffect(() => {
    if (!open) {
      disposeMediaWithin(stageRef.current)
    }
  }, [open])

  useEffect(() => {
    const rootEl = stageRef.current
    return () => {
      disposeMediaWithin(rootEl)
    }
  }, [])

  // Keyboard navigation: ArrowLeft / ArrowRight (Escape is handled by Radix Dialog layer stack)
  useEffect(() => {
    if (!open) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft') {
        e.preventDefault()
        stepLightbox(-1)
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        stepLightbox(1)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [open, stepLightbox])

  return (
    <DialogPrimitive.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          disposeMediaWithin(stageRef.current)
          closeLightbox()
        }
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-100 bg-[#03060e]/95 backdrop-blur-md" />
        <DialogPrimitive.Content
          aria-label="高清大图与实况预览"
          className="fixed inset-0 z-105 flex flex-col text-white outline-none"
        >
          <DialogPrimitive.Title className="sr-only">
            高清大图与实况预览
          </DialogPrimitive.Title>
          <DialogPrimitive.Description className="sr-only">
            使用左右方向键切换图片或实况，按 Esc 键关闭预览
          </DialogPrimitive.Description>

          {/* Top Bar */}
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5 sm:px-6">
            <div className="flex items-center gap-2.5">
              <span className="rounded-full bg-white/12 px-3 py-1 text-sm font-semibold tabular-nums">
                {items.length > 0 ? `${index + 1} / ${items.length}` : '0 / 0'}
              </span>

              {isLive && hasImage && (
                <button
                  type="button"
                  aria-pressed={playLive}
                  onClick={toggleLightboxLive}
                  title="切换动态实况 / 静态图"
                  className={cn(
                    'inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-bold transition-colors',
                    playLive
                      ? 'border-transparent bg-amber-500/95 text-slate-950'
                      : 'border-white/25 bg-white/10 text-white hover:bg-white/20',
                  )}
                >
                  <Radio
                    className={cn('size-3.5', playLive && 'animate-spin')}
                  />
                  <span>
                    {playLive ? 'LIVE 播放中' : '静态图 · 点击播放 LIVE'}
                  </span>
                </button>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {isLive && videoDownloadHref && (
                <Button asChild variant="primary" size="sm">
                  <a
                    href={videoDownloadHref}
                    download=""
                    title="下载实况视频"
                    aria-label="下载实况视频"
                  >
                    <Video className="size-4" />
                    <span>下载实况视频</span>
                  </a>
                </Button>
              )}

              {hasImage && imageDownloadHref && (
                <Button
                  asChild
                  variant={isLive ? 'ghost-light' : 'primary'}
                  size="sm"
                >
                  <a
                    href={imageDownloadHref}
                    download=""
                    title={isLive ? '下载静态图' : '下载无水印原图'}
                    aria-label={isLive ? '下载静态图' : '下载无水印原图'}
                  >
                    <ImageDown className="size-4" />
                    <span>{isLive ? '下载静态图' : '下载无水印原图'}</span>
                  </a>
                </Button>
              )}

              <Button
                type="button"
                variant="ghost-light"
                size="icon"
                aria-label="关闭大图"
                onClick={() => {
                  disposeMediaWithin(stageRef.current)
                  closeLightbox()
                }}
              >
                <X className="size-4.5" />
              </Button>
            </div>
          </div>

          {/* Main Media Stage */}
          <div
            ref={stageRef}
            onClick={(e) => {
              if (e.target === e.currentTarget) {
                disposeMediaWithin(stageRef.current)
                closeLightbox()
              }
            }}
            className="relative flex min-h-0 flex-1 items-center justify-center px-4 pb-6 sm:px-20"
          >
            {hasMultiple && (
              <button
                type="button"
                aria-label="上一张"
                onClick={() => stepLightbox(-1)}
                className="absolute top-1/2 left-3 z-10 flex size-11 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full border border-white/20 bg-white/10 text-white backdrop-blur-sm transition-colors hover:bg-white/25 sm:left-5"
              >
                <ChevronLeft className="size-5" />
              </button>
            )}

            {!playLive && hasImage && imageProxySrc && (
              <img
                src={imageProxySrc}
                alt="原图高清预览"
                className="max-h-full max-w-full rounded-[10px] object-contain shadow-[0_30px_80px_-20px_rgba(0,0,0,0.85)]"
              />
            )}

            {playLive && videoProxySrc && (
              <video
                ref={videoRef}
                loop
                playsInline
                controls
                preload="auto"
                src={videoProxySrc}
                poster={imageProxySrc || undefined}
                className="max-h-full max-w-full rounded-[10px] bg-black object-contain shadow-[0_30px_80px_-20px_rgba(0,0,0,0.85)] outline-none"
              />
            )}

            {hasMultiple && (
              <button
                type="button"
                aria-label="下一张"
                onClick={() => stepLightbox(1)}
                className="absolute top-1/2 right-3 z-10 flex size-11 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full border border-white/20 bg-white/10 text-white backdrop-blur-sm transition-colors hover:bg-white/25 sm:right-5"
              >
                <ChevronRight className="size-5" />
              </button>
            )}
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}

import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Copy,
  Disc3,
  Download,
  FileText,
  Images,
  Maximize2,
  Music2,
  Radio,
} from 'lucide-react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  buildProxyUrl,
  disposeMediaWithin,
  isSafeHttpUrl,
  triggerStaggeredDownloads,
} from '@/lib/api'
import { useApp } from '@/lib/app-context'
import {
  buildSanitizedFilename,
  copyTextToClipboard,
  downloadBlobFile,
  showToast,
} from '@/lib/platforms'
import type {
  LivePhotoItem,
  MediaData,
  MediaExtra,
  MediaMusic,
} from '@/lib/types'
import { cn } from '@/lib/utils'
import { parseBilingualLyrics } from './media-helpers'

const TRANSPARENT_PIXEL =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'

const NETEASE_LEVEL_OPTIONS: ReadonlyArray<readonly [string, string]> = [
  ['standard', '切换音质: 标准 (standard)'],
  ['exhigh', '切换音质: 极高 (exhigh)'],
  ['lossless', '切换音质: 无损 (lossless)'],
  ['hires', '切换音质: Hi-Res (hires)'],
  ['sky', '切换音质: 沉浸环绕声 (sky)'],
  ['jyeffect', '切换音质: 高清环绕声 (jyeffect)'],
  ['jymaster', '切换音质: 超清母带 (jymaster)'],
]

// ==================== 1. High-Res Image Gallery Section ====================

export interface ImageGallerySectionProps {
  images: string[]
  platform: string
  workTitle?: string
}

function ProxiedGalleryImage({
  src,
  alt,
}: {
  src: string
  alt: string
}) {
  const [failed, setFailed] = useState(false)

  return (
    <img
      loading="lazy"
      alt={failed ? '' : alt}
      src={failed ? TRANSPARENT_PIXEL : src}
      onError={() => setFailed(true)}
      className={cn(
        'block size-full object-cover transition-transform duration-300 group-hover:scale-[1.03]',
        failed && 'img-fallback-placeholder',
      )}
    />
  )
}

export function ImageGallerySection({
  images,
  platform,
  workTitle,
}: ImageGallerySectionProps) {
  const { openLightbox } = useApp()

  const validImages = useMemo(
    () => images.filter((u): u is string => isSafeHttpUrl(u)),
    [images],
  )

  if (validImages.length === 0) return null

  const handleDownloadAll = () => {
    const dlHrefs = validImages.map((u, idx) =>
      buildProxyUrl(u, {
        platform,
        mediaType: 'image',
        filename: buildSanitizedFilename([workTitle, idx + 1], 'image'),
        download: true,
      }),
    )
    triggerStaggeredDownloads(dlHrefs, 280)
    showToast(`已触发 ${dlHrefs.length} 张无水印原图下载`, 'info')
  }

  const handleCopyAll = async () => {
    const ok = await copyTextToClipboard(validImages.join('\n'))
    showToast(
      ok ? `已复制 ${validImages.length} 条原图直链` : '复制失败',
      ok ? 'success' : 'error',
    )
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <strong className="inline-flex items-center gap-2 text-[0.92rem] font-bold text-[var(--text-primary)]">
          <Images className="size-4 text-sky-400" />
          <span>
            无水印原图图集（共 {validImages.length} 张，点击图片可全屏放大）
          </span>
        </strong>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={handleCopyAll}
          >
            <Copy className="size-3.5" />
            <span>复制全部原图直链</span>
          </Button>
          <Button
            type="button"
            variant="primary"
            size="sm"
            onClick={handleDownloadAll}
          >
            <Download className="size-3.5" />
            <span>批量下载全部 ({validImages.length})</span>
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
        {validImages.map((imgUrl, idx) => {
          const proxySrc = buildProxyUrl(imgUrl, {
            platform,
            mediaType: 'image',
          })
          const dlHref = buildProxyUrl(imgUrl, {
            platform,
            mediaType: 'image',
            filename: buildSanitizedFilename([workTitle, idx + 1], 'image'),
            download: true,
          })

          return (
            <div
              key={`img-${idx}-${imgUrl}`}
              className="group relative flex flex-col overflow-hidden rounded-[16px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] transition-all duration-200 hover:-translate-y-0.5 hover:border-[var(--accent-border)] hover:shadow-[var(--shadow-pop)]"
            >
              <button
                type="button"
                onClick={() => openLightbox(validImages, idx, platform)}
                title="点击全屏放大预览"
                className="relative aspect-[3/4] w-full cursor-zoom-in overflow-hidden bg-[#0b0f17] p-0 text-left"
              >
                <span className="absolute top-2.5 right-2.5 z-10 rounded-full bg-slate-900/65 px-2 py-0.5 text-[0.7rem] font-semibold text-white backdrop-blur-sm">
                  #{idx + 1}
                </span>
                <span className="pointer-events-none absolute bottom-2.5 right-2.5 z-10 inline-flex size-7 items-center justify-center rounded-full bg-slate-900/60 text-white opacity-0 backdrop-blur-sm transition-opacity group-hover:opacity-100">
                  <Maximize2 className="size-3.5" />
                </span>
                <ProxiedGalleryImage
                  src={proxySrc}
                  alt={`图集第 ${idx + 1} 张`}
                />
              </button>

              <div className="flex items-center justify-between gap-1.5 border-t border-[var(--border-subtle)] bg-[var(--bg-surface-solid)] px-2.5 py-2">
                <Button
                  asChild
                  variant="subtle"
                  size="xs"
                  className="flex-1"
                >
                  <a href={dlHref} download="">
                    <Download className="size-3" />
                    <span>下载原图</span>
                  </a>
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={async () => {
                    const ok = await copyTextToClipboard(imgUrl)
                    showToast(
                      ok ? `已复制第 ${idx + 1} 张原图直链` : '复制失败',
                      ok ? 'success' : 'error',
                    )
                  }}
                >
                  直链
                </Button>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

// ==================== 2. Live Photo Interactive Gallery Section ====================

interface LivePhotoCardItemProps {
  pair: LivePhotoItem
  index: number
  platform: string
  workTitle?: string
  onOpenLightbox: () => void
}

function LivePhotoCardItem({
  pair,
  index,
  platform,
  workTitle,
  onOpenLightbox,
}: LivePhotoCardItemProps) {
  const cardRef = useRef<HTMLDivElement | null>(null)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const [hasLoadedVideo, setHasLoadedVideo] = useState(false)
  const [isPlayingLive, setIsPlayingLive] = useState(false)
  const [imgFailed, setImgFailed] = useState(false)

  const hasImage = isSafeHttpUrl(pair.image)
  const hasVideo = isSafeHttpUrl(pair.video)

  const imageProxySrc = hasImage
    ? buildProxyUrl(pair.image, { platform, mediaType: 'image' })
    : ''
  const videoProxySrc = hasVideo
    ? buildProxyUrl(pair.video, { platform, mediaType: 'video' })
    : ''

  useEffect(() => {
    const rootEl = cardRef.current
    return () => {
      disposeMediaWithin(rootEl)
    }
  }, [])

  const startLive = () => {
    if (!hasVideo) return
    if (!hasLoadedVideo) {
      setHasLoadedVideo(true)
    }
    setIsPlayingLive(true)
    queueMicrotask(() => {
      const vidEl = videoRef.current
      if (!vidEl) return
      try {
        vidEl.currentTime = 0
      } catch {
        // ignore before metadata
      }
      vidEl.muted = false
      void vidEl.play().catch(() => {
        vidEl.muted = true
        void vidEl.play().catch(() => {
          // ignore
        })
      })
    })
  }

  const stopLive = () => {
    setIsPlayingLive(false)
    const vidEl = videoRef.current
    if (!vidEl) return
    try {
      vidEl.pause()
    } catch {
      // ignore
    }
  }

  const imageDlHref = hasImage
    ? buildProxyUrl(pair.image, {
        platform,
        mediaType: 'image',
        filename: buildSanitizedFilename(
          [workTitle, `live_${index + 1}_photo`],
          'live_photo',
        ),
        download: true,
      })
    : ''

  const videoDlHref = hasVideo
    ? buildProxyUrl(pair.video, {
        platform,
        mediaType: 'video',
        filename: buildSanitizedFilename(
          [workTitle, `live_${index + 1}_video`],
          'live_video',
        ),
        download: true,
      })
    : ''

  return (
    <div
      ref={cardRef}
      onMouseEnter={startLive}
      onMouseLeave={stopLive}
      className="group relative flex flex-col overflow-hidden rounded-[16px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] transition-all duration-200 hover:-translate-y-0.5 hover:border-[var(--accent-border)] hover:shadow-[var(--shadow-pop)]"
    >
      <div
        role="button"
        tabIndex={0}
        title="点击放大播放实况"
        onClick={() => {
          stopLive()
          onOpenLightbox()
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            stopLive()
            onOpenLightbox()
          }
        }}
        className="relative aspect-[3/4] w-full cursor-zoom-in overflow-hidden bg-[#0b0f17]"
      >
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation()
            if (isPlayingLive) {
              stopLive()
            } else {
              startLive()
            }
          }}
          title="点击切换实况预览"
          className={cn(
            'absolute top-2.5 left-2.5 z-10 inline-flex cursor-pointer items-center gap-1 rounded-full border px-2.5 py-0.5 text-[0.7rem] font-bold tracking-wider backdrop-blur-sm transition-colors',
            isPlayingLive
              ? 'border-transparent bg-amber-500/95 text-slate-950'
              : 'border-white/22 bg-slate-900/70 text-white hover:bg-slate-900/85',
          )}
        >
          <Radio className="size-3" />
          <span>LIVE</span>
        </button>

        <span className="absolute top-2.5 right-2.5 z-10 rounded-full bg-slate-900/65 px-2 py-0.5 text-[0.7rem] font-semibold text-white backdrop-blur-sm">
          #{index + 1}
        </span>

        {hasImage && (
          <img
            loading="lazy"
            alt={imgFailed ? '' : `实况封面 #${index + 1}`}
            src={imgFailed ? TRANSPARENT_PIXEL : imageProxySrc}
            onError={() => setImgFailed(true)}
            className={cn(
              'block size-full object-cover transition-transform duration-300 group-hover:scale-[1.03]',
              imgFailed && 'img-fallback-placeholder',
            )}
          />
        )}

        {hasVideo && (hasLoadedVideo || !hasImage) && (
          <video
            ref={videoRef}
            loop
            playsInline
            preload={hasImage ? 'metadata' : 'auto'}
            src={videoProxySrc}
            className={cn(
              'pointer-events-none absolute inset-0 block size-full object-cover transition-opacity duration-200',
              isPlayingLive || !hasImage ? 'opacity-100' : 'opacity-0',
            )}
          />
        )}
      </div>

      <div className="flex items-center justify-between gap-1.5 border-t border-[var(--border-subtle)] bg-[var(--bg-surface-solid)] px-2.5 py-2">
        {imageDlHref && (
          <Button asChild variant="subtle" size="xs" className="flex-1">
            <a href={imageDlHref} download="">
              静态图
            </a>
          </Button>
        )}
        {videoDlHref && (
          <Button asChild variant="primary" size="xs" className="flex-1">
            <a href={videoDlHref} download="">
              实况视频
            </a>
          </Button>
        )}
      </div>
    </div>
  )
}

export interface LivePhotoSectionProps {
  livePhotos: LivePhotoItem[]
  platform: string
  workTitle?: string
}

export function LivePhotoSection({
  livePhotos,
  platform,
  workTitle,
}: LivePhotoSectionProps) {
  const { openLightbox } = useApp()

  const validItems = useMemo(
    () =>
      livePhotos.filter(
        (it) => it && (isSafeHttpUrl(it.image) || isSafeHttpUrl(it.video)),
      ),
    [livePhotos],
  )

  const lightboxItems = useMemo(
    () => validItems.map((it) => ({ image: it.image, video: it.video })),
    [validItems],
  )

  if (validItems.length === 0) return null

  const handleDownloadAllLive = () => {
    const hrefs: string[] = []
    validItems.forEach((pair, idx) => {
      if (isSafeHttpUrl(pair.image)) {
        hrefs.push(
          buildProxyUrl(pair.image, {
            platform,
            mediaType: 'image',
            filename: buildSanitizedFilename(
              [workTitle, `live_${idx + 1}_photo`],
              'live_photo',
            ),
            download: true,
          }),
        )
      }
      if (isSafeHttpUrl(pair.video)) {
        hrefs.push(
          buildProxyUrl(pair.video, {
            platform,
            mediaType: 'video',
            filename: buildSanitizedFilename(
              [workTitle, `live_${idx + 1}_video`],
              'live_video',
            ),
            download: true,
          }),
        )
      }
    })
    triggerStaggeredDownloads(hrefs, 280)
    showToast(`已触发 ${hrefs.length} 个实况媒体文件下载`, 'info')
  }

  const handleCopyAllLiveLinks = async () => {
    const rawUrls: string[] = []
    for (const pair of validItems) {
      if (isSafeHttpUrl(pair.image)) rawUrls.push(pair.image)
      if (isSafeHttpUrl(pair.video)) rawUrls.push(pair.video)
    }
    const ok = await copyTextToClipboard(rawUrls.join('\n'))
    showToast(
      ok ? `已复制 ${rawUrls.length} 条实况直链` : '复制失败',
      ok ? 'success' : 'error',
    )
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <strong className="inline-flex items-center gap-2 text-[0.92rem] font-bold text-[var(--text-primary)]">
          <Radio className="size-4 text-amber-400" />
          <span>
            实况 Live Photo（共 {validItems.length}{' '}
            组 · 悬停预览动态实况，点击放大播放）
          </span>
        </strong>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={handleCopyAllLiveLinks}
          >
            <Copy className="size-3.5" />
            <span>复制全部直链</span>
          </Button>
          <Button
            type="button"
            variant="primary"
            size="sm"
            onClick={handleDownloadAllLive}
          >
            <Download className="size-3.5" />
            <span>批量下载全部实况视频+原图</span>
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
        {validItems.map((pair, idx) => (
          <LivePhotoCardItem
            key={`live-${idx}-${pair.image || pair.video}`}
            pair={pair}
            index={idx}
            platform={platform}
            workTitle={workTitle}
            onOpenLightbox={() => openLightbox(lightboxItems, idx, platform)}
          />
        ))}
      </div>
    </div>
  )
}

// ==================== 3. NetEase Cloud Music & Bilingual Lyrics Studio ====================

export interface NeteaseMusicSectionProps {
  media: MediaData
  extra: MediaExtra
  onChangeLevel?: (level: string) => void
  levelLoading?: boolean
}

export function NeteaseMusicSection({
  media,
  extra,
  onChangeLevel,
  levelLoading = false,
}: NeteaseMusicSectionProps) {
  const studioRef = useRef<HTMLDivElement | null>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const lineRefs = useRef<Array<HTMLButtonElement | null>>([])

  const [activeLineIdx, setActiveLineIdx] = useState(-1)
  const [coverFailed, setCoverFailed] = useState(false)

  useEffect(() => {
    const rootEl = studioRef.current
    return () => {
      disposeMediaWithin(rootEl)
    }
  }, [])

  const rawCoverUrl = media.cover || media.music?.cover || ''
  const coverProxySrc = isSafeHttpUrl(rawCoverUrl)
    ? buildProxyUrl(rawCoverUrl, { platform: 'netease', mediaType: 'image' })
    : ''

  const audioUrl = isSafeHttpUrl(media.url) ? media.url : ''
  const audioProxySrc = audioUrl
    ? buildProxyUrl(audioUrl, { platform: 'netease', mediaType: 'audio' })
    : ''

  const audioDownloadHref = audioUrl
    ? buildProxyUrl(audioUrl, {
        platform: 'netease',
        mediaType: 'audio',
        filename: buildSanitizedFilename(
          [
            media.title,
            media.author?.name || media.music?.author,
            extra.level_label || extra.level,
          ],
          'netease_audio',
        ),
        download: true,
      })
    : ''

  const parsedLines = useMemo(
    () => parseBilingualLyrics(extra.lyric, extra.tlyric),
    [extra.lyric, extra.tlyric],
  )

  const handleTimeUpdate = () => {
    const audioEl = audioRef.current
    if (!audioEl || parsedLines.length === 0) return
    const t = audioEl.currentTime
    let nextIdx = -1
    for (let i = 0; i < parsedLines.length; i++) {
      if (t + 0.15 >= parsedLines[i].time) {
        nextIdx = i
      } else {
        break
      }
    }
    if (nextIdx !== activeLineIdx) {
      setActiveLineIdx(nextIdx)
      const scrollEl = scrollRef.current
      const lineEl = nextIdx >= 0 ? lineRefs.current[nextIdx] : null
      if (scrollEl && lineEl) {
        const targetTop =
          lineEl.offsetTop - scrollEl.clientHeight / 2 + lineEl.clientHeight / 2
        scrollEl.scrollTo({
          top: Math.max(0, targetTop),
          behavior: 'smooth',
        })
      }
    }
  }

  const handleSeekLine = (time: number) => {
    const audioEl = audioRef.current
    if (!audioEl) return
    try {
      audioEl.currentTime = time
    } catch {
      // ignore
    }
    void audioEl.play().catch(() => {
      // ignore
    })
  }

  const handleCopyLyrics = async () => {
    const copyPayload =
      parsedLines.length > 0
        ? parsedLines
            .map((line) =>
              line.trans ? `${line.text}\n${line.trans}` : line.text,
            )
            .join('\n')
        : extra.lyric || ''

    if (!copyPayload.trim()) {
      showToast('当前歌曲暂无可复制歌词', 'info')
      return
    }
    const ok = await copyTextToClipboard(copyPayload)
    showToast(ok ? '已复制完整歌词文本' : '复制失败', ok ? 'success' : 'error')
  }

  const handleDownloadLrc = () => {
    if (!extra.lyric) return
    const safeTitle = buildSanitizedFilename([media.title], 'lyrics')
    downloadBlobFile(
      extra.lyric,
      `${safeTitle}.lrc`,
      'text/plain;charset=utf-8',
    )
  }

  const metaParts: string[] = []
  if (extra.album) metaParts.push(`专辑《${extra.album}》`)
  if (extra.br) metaParts.push(`${Math.round(Number(extra.br) / 1000)} kbps`)
  if (extra.encode_type) metaParts.push(String(extra.encode_type).toUpperCase())
  if (media.size_label) metaParts.push(media.size_label)

  return (
    <div
      ref={studioRef}
      className="grid grid-cols-1 gap-5 rounded-[16px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-4.5 lg:grid-cols-[300px_minmax(0,1fr)]"
    >
      {/* Left Column: Vinyl Cover + Metadata + Player + Quality Selector */}
      <div className="flex flex-col items-center gap-3 text-center">
        <div className="relative flex size-[210px] items-center justify-center overflow-hidden rounded-[22px] border border-[var(--border-strong)] bg-[var(--bg-elevated)] shadow-[0_20px_40px_-14px_rgba(0,0,0,0.55)]">
          {coverProxySrc && !coverFailed ? (
            <img
              src={coverProxySrc}
              alt={media.title || '专辑封面'}
              onError={() => setCoverFailed(true)}
              className="size-full object-cover"
            />
          ) : (
            <Disc3 className="size-16 text-[var(--accent-text)] opacity-75" />
          )}
        </div>

        <div className="flex flex-wrap items-center justify-center gap-1.5">
          {(extra.level_label || extra.level) && (
            <Badge platform="netease">
              {extra.level_label || extra.level}
            </Badge>
          )}
          {extra.encode_type && (
            <Badge variant="neutral">
              {String(extra.encode_type).toUpperCase()}
            </Badge>
          )}
          {Boolean(extra.br) && (
            <Badge variant="neutral">
              {Math.round(Number(extra.br) / 1000)} kbps
            </Badge>
          )}
        </div>

        {metaParts.length > 0 && (
          <div className="text-xs text-[var(--text-muted)]">
            {metaParts.join(' · ')}
          </div>
        )}

        {extra.is_trial && (
          <Badge variant="warn" className="max-w-full whitespace-normal py-1">
            VIP 试听片段（扫码登录或配置网易云 Cookie 可解锁完整无损）
          </Badge>
        )}

        {audioProxySrc && (
          <audio
            ref={audioRef}
            controls
            src={audioProxySrc}
            onTimeUpdate={handleTimeUpdate}
            className="mt-1 w-full"
          />
        )}

        <div className="flex w-full flex-wrap items-center gap-2">
          {audioDownloadHref && (
            <Button asChild variant="primary" size="sm" className="flex-1">
              <a href={audioDownloadHref} download="">
                <Download className="size-3.5" />
                <span>下载音频文件</span>
              </a>
            </Button>
          )}
          {audioUrl && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={async () => {
                const ok = await copyTextToClipboard(audioUrl)
                showToast(
                  ok ? '已复制音频直链' : '复制失败',
                  ok ? 'success' : 'error',
                )
              }}
            >
              <Copy className="size-3.5" />
              <span>复制直链</span>
            </Button>
          )}
        </div>

        {onChangeLevel && (
          <Select
            value={extra.level || 'exhigh'}
            disabled={levelLoading}
            onValueChange={(nextLevel) => onChangeLevel(nextLevel)}
          >
            <SelectTrigger size="sm" className="w-full">
              <SelectValue placeholder="切换网易云音质档位" />
            </SelectTrigger>
            <SelectContent>
              {NETEASE_LEVEL_OPTIONS.map(([val, label]) => (
                <SelectItem key={val} value={val}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </div>

      {/* Right Column: Bilingual Synchronized LRC Viewer */}
      <div className="flex h-[380px] flex-col overflow-hidden rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-input)]">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3.5 py-2.5 text-xs text-[var(--text-secondary)]">
          <span className="inline-flex items-center gap-1.5 font-semibold">
            <FileText className="size-3.5 text-[var(--accent-text)]" />
            <span>
              {extra.tlyric
                ? '双语同步歌词（点击任意歌词跳转播放）'
                : '同步滚动歌词'}
            </span>
          </span>

          <div className="flex items-center gap-1.5">
            {(parsedLines.length > 0 || Boolean(extra.lyric)) && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={handleCopyLyrics}
              >
                <Copy className="size-3" />
                <span>复制歌词</span>
              </Button>
            )}
            {extra.lyric && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={handleDownloadLrc}
              >
                <Download className="size-3" />
                <span>下载 .lrc 歌词</span>
              </Button>
            )}
          </div>
        </div>

        <div
          ref={scrollRef}
          className="flex-1 overflow-y-auto px-4 py-4.5 scroll-smooth"
        >
          {parsedLines.length === 0 ? (
            <div className="mt-20 px-4 text-center text-sm whitespace-pre-wrap text-[var(--text-muted)]">
              {extra.lyric ? extra.lyric : '纯音乐或暂无滚动歌词'}
            </div>
          ) : (
            <div className="flex flex-col gap-1">
              {parsedLines.map((item, idx) => {
                const isCurrent = idx === activeLineIdx
                return (
                  <button
                    key={`lrc-${item.key}-${idx}`}
                    ref={(el) => {
                      lineRefs.current[idx] = el
                    }}
                    type="button"
                    onClick={() => handleSeekLine(item.time)}
                    className={cn(
                      'w-full cursor-pointer rounded-[9px] px-3 py-2 text-left transition-all duration-150',
                      isCurrent
                        ? 'translate-x-1 bg-[var(--accent-soft)] font-bold text-[var(--text-primary)]'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
                    )}
                  >
                    <div className="text-[0.9rem] leading-snug">{item.text}</div>
                    {item.trans && (
                      <div
                        className={cn(
                          'mt-0.5 text-[0.78rem] font-normal',
                          isCurrent
                            ? 'text-[var(--accent-text)]'
                            : 'text-[var(--text-muted)]',
                        )}
                      >
                        {item.trans}
                      </div>
                    )}
                  </button>
                )
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

// ==================== 4. Bottom Background Music (BGM) Strip ====================

export interface BgmAudioStripProps {
  music: MediaMusic
  platform: string
  workTitle?: string
  hideDownload?: boolean
}

export function BgmAudioStrip({
  music,
  platform,
  workTitle,
  hideDownload = false,
}: BgmAudioStripProps) {
  const barRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const rootEl = barRef.current
    return () => {
      disposeMediaWithin(rootEl)
    }
  }, [])

  if (!isSafeHttpUrl(music.url)) return null

  const audioProxySrc = buildProxyUrl(music.url, {
    platform,
    mediaType: 'audio',
  })

  const dlHref = hideDownload
    ? ''
    : buildProxyUrl(music.url, {
        platform,
        mediaType: 'audio',
        filename: buildSanitizedFilename(
          [music.title || workTitle, 'audio'],
          'audio',
        ),
        download: true,
      })

  const displayName =
    [music.title, music.author].filter(Boolean).join(' - ') || '作品背景音频'

  return (
    <div
      ref={barRef}
      className="flex flex-wrap items-center justify-between gap-3 rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3.5 py-2.5"
    >
      <div className="flex min-w-0 items-center gap-2.5 text-sm">
        <Badge variant="neutral">
          <Music2 className="size-3" />
          <span>原声配乐</span>
        </Badge>
        <span className="truncate font-medium text-[var(--text-primary)]">
          {displayName}
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <audio
          controls
          preload="none"
          src={audioProxySrc}
          className="h-8.5 max-w-[260px]"
        />
        {!hideDownload && dlHref && (
          <Button asChild variant="subtle" size="xs">
            <a href={dlHref} download="">
              <Download className="size-3" />
              <span>下载配乐</span>
            </a>
          </Button>
        )}
      </div>
    </div>
  )
}

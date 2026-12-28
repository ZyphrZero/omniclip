import { useCallback, useEffect, useMemo, useRef } from 'react'
import {
  ArrowRight,
  AudioLines,
  Copy,
  Cpu,
  Download,
  FastForward,
  Film,
  ImageDown,
  Lock,
  Pause,
  Play,
  Rewind,
  Sparkles,
} from 'lucide-react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { buildProxyUrl, disposeMediaWithin, isSafeHttpUrl } from '@/lib/api'
import { useApp } from '@/lib/app-context'
import {
  buildSanitizedFilename,
  copyTextToClipboard,
  formatDuration,
  showToast,
} from '@/lib/platforms'
import type {
  MediaData,
  MediaExtra,
  StudioRoute,
  StudioTab,
} from '@/lib/types'
import { cn } from '@/lib/utils'
import {
  buildUnifiedBilibiliQualityTiers,
  formatBilibiliQualityDisplay,
  formatBitrateLabel,
  formatVideoCodecLabel,
  inferBilibiliQN,
  isBilibiliVipAudioTrack,
  isBilibiliVipQuality,
  resolveCanonicalBilibiliUrl,
  type NormalizedAudioTrack,
  type NormalizedVideoStream,
  type UnifiedBilibiliQualityTier,
} from './media-helpers'
import { useXVideoGestures } from './x-video-gestures'
import {
  applyVolumeToMediaElement,
  InlineVolumeControl,
  syncVolumeStoreFromElement,
  useMediaVolume,
} from './media-volume-control'

function formatCompactBiliAudioTitle(track: NormalizedAudioTrack): string {
  switch (track.id) {
    case 30280:
      return '192K AAC'
    case 30232:
      return '132K AAC'
    case 30216:
      return '64K AAC'
    case 30250:
    case 30255:
      return '杜比全景声'
    case 30251:
      return 'Hi-Res 无损'
    default:
      return track.label
  }
}

export interface VideoPlayerSectionProps {
  media: MediaData
  extra: MediaExtra
  platform: string
  isBili: boolean
  rawResponse?: unknown
  sourceUrl?: string
  returnRoute?: StudioRoute
  returnTab?: StudioTab
  compact?: boolean
  previewOnly?: boolean
  selectedVideo: NormalizedVideoStream | null
  selectedAudio: NormalizedAudioTrack | null
  videoStreams: NormalizedVideoStream[]
  audioTracks: NormalizedAudioTrack[]
  onSelectVideo: (stream: NormalizedVideoStream) => void
  onSelectAudio: (track: NormalizedAudioTrack) => void
  onTriggerReparse?: (options: {
    targetUrl?: string
    page?: number
    quality?: string
    codec?: string
    format?: string
  }) => void
}

export function VideoPlayerSection({
  media,
  extra,
  platform,
  isBili,
  rawResponse,
  sourceUrl,
  returnRoute,
  returnTab,
  compact = false,
  previewOnly = false,
  selectedVideo,
  selectedAudio,
  videoStreams,
  audioTracks,
  onSelectVideo,
  onSelectAudio,
  onTriggerReparse,
}: VideoPlayerSectionProps) {
  const { openAuthForPlatform, route, stageToBiliDownloader } = useApp()

  const stageRef = useRef<HTMLDivElement | null>(null)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const dashAudioRef = useRef<HTMLAudioElement | null>(null)
  const { volume, muted } = useMediaVolume()

  const { holdSide, activeHoldRate, flashAction, gestureProps } =
    useXVideoGestures({
      videoRef,
    })

  const pendingVideoResumeRef = useRef<{
    time: number
    shouldPlay: boolean
  } | null>(null)
  const pendingAudioResumeRef = useRef<{
    time: number
    shouldPlay: boolean
  } | null>(null)
  const audioFailedRef = useRef(false)
  const audioErrorToastedRef = useRef(false)

  const effectivePlatform = isBili ? 'bilibili' : platform || 'auto'

  const activeVideoUrl =
    selectedVideo?.url || (isSafeHttpUrl(media.url) ? media.url : '')

  const videoProxySrc = useMemo(
    () =>
      activeVideoUrl
        ? buildProxyUrl(activeVideoUrl, {
            platform: effectivePlatform,
            mediaType: 'video',
          })
        : '',
    [activeVideoUrl, effectivePlatform],
  )

  const posterProxySrc = useMemo(
    () =>
      isSafeHttpUrl(media.cover)
        ? buildProxyUrl(media.cover, {
            platform: effectivePlatform,
            mediaType: 'image',
          })
        : '',
    [effectivePlatform, media.cover],
  )

  const dashAudioProxySrc = useMemo(
    () =>
      isBili && selectedAudio && isSafeHttpUrl(selectedAudio.url)
        ? buildProxyUrl(selectedAudio.url, {
            platform: 'bilibili',
            mediaType: 'audio',
          })
        : '',
    [isBili, selectedAudio],
  )

  // Deterministically dispose streams on unmount
  useEffect(() => {
    const rootEl = stageRef.current
    return () => {
      disposeMediaWithin(rootEl)
    }
  }, [])

  // Reset audio error flags whenever audio track URL changes
  useEffect(() => {
    if (!dashAudioProxySrc) {
      audioFailedRef.current = false
      audioErrorToastedRef.current = false
      return
    }
    audioFailedRef.current = false
    audioErrorToastedRef.current = false
  }, [dashAudioProxySrc])

  const applyPlayerVolume = useCallback((vol: number, isMuted: boolean) => {
    applyVolumeToMediaElement(videoRef.current, vol, isMuted)
    applyVolumeToMediaElement(dashAudioRef.current, vol, isMuted)
  }, [])

  useEffect(() => {
    applyPlayerVolume(volume, muted)
  }, [applyPlayerVolume, muted, volume])

  // Hardened dual-element DASH <video> + <audio> synchronization
  const syncAudioClock = useCallback((force = false) => {
    const videoEl = videoRef.current
    const audioEl = dashAudioRef.current
    if (
      !videoEl ||
      !audioEl ||
      audioFailedRef.current ||
      Number.isNaN(videoEl.currentTime)
    ) {
      return
    }
    const drift = Math.abs((audioEl.currentTime || 0) - videoEl.currentTime)
    if (force || drift > 0.25) {
      try {
        audioEl.currentTime = videoEl.currentTime
      } catch {
        // ignore before audio metadata loads
      }
    }
  }, [])

  const tryPlayDashAudio = useCallback(() => {
    const videoEl = videoRef.current
    const audioEl = dashAudioRef.current
    if (!videoEl || !audioEl || audioFailedRef.current || videoEl.paused) {
      return
    }
    audioEl.playbackRate = videoEl.playbackRate || 1
    audioEl.volume = videoEl.volume
    audioEl.muted = videoEl.muted
    void audioEl.play().catch(() => {
      // ignore transient play promise rejection
    })
  }, [])

  const pauseDashAudio = useCallback(() => {
    const audioEl = dashAudioRef.current
    if (!audioEl) return
    try {
      audioEl.pause()
    } catch {
      // ignore
    }
  }, [])

  const handleVideoLoadedMetadata = () => {
    const videoEl = videoRef.current
    if (!videoEl) return
    applyPlayerVolume(volume, muted)
    const resume = pendingVideoResumeRef.current
    if (!resume) return
    pendingVideoResumeRef.current = null
    if (
      resume.time > 0 &&
      Number.isFinite(videoEl.duration) &&
      resume.time < videoEl.duration
    ) {
      try {
        videoEl.currentTime = resume.time
      } catch {
        // ignore
      }
    }
    if (resume.shouldPlay) {
      void videoEl.play().catch(() => {
        // ignore
      })
    }
  }

  const handleDashAudioLoadedMetadata = () => {
    const videoEl = videoRef.current
    const audioEl = dashAudioRef.current
    if (!audioEl) return
    applyPlayerVolume(volume, muted)
    audioFailedRef.current = false
    audioErrorToastedRef.current = false
    const resume = pendingAudioResumeRef.current
    pendingAudioResumeRef.current = null
    const targetTime = videoEl?.currentTime || resume?.time || 0
    if (targetTime > 0) {
      try {
        audioEl.currentTime = targetTime
      } catch {
        // ignore
      }
    }
    if (videoEl) {
      audioEl.playbackRate = videoEl.playbackRate || 1
      audioEl.volume = videoEl.volume
      audioEl.muted = videoEl.muted
      if (!videoEl.paused || resume?.shouldPlay) {
        if (!videoEl.paused) {
          void audioEl.play().catch(() => {
            // ignore
          })
        }
      }
    }
  }

  const handleSwitchVideoStream = (stream: NormalizedVideoStream) => {
    if (selectedVideo && selectedVideo.url === stream.url) return
    const videoEl = videoRef.current
    if (videoEl) {
      pendingVideoResumeRef.current = {
        time: videoEl.currentTime || 0,
        shouldPlay: !videoEl.paused,
      }
    }
    pauseDashAudio()
    onSelectVideo(stream)
  }

  const handleSwitchAudioTrack = (track: NormalizedAudioTrack) => {
    if (selectedAudio && selectedAudio.url === track.url) return
    const videoEl = videoRef.current
    pendingAudioResumeRef.current = {
      time: videoEl?.currentTime || 0,
      shouldPlay: Boolean(videoEl && !videoEl.paused),
    }
    pauseDashAudio()
    onSelectAudio(track)
    showToast(`已切换音轨：${track.label}`, 'info')
  }

  // Non-Bilibili direct proxy download hrefs (Bilibili uses strict staged handoff — zero direct downloads)
  const nonBiliVideoDownloadHref = useMemo(() => {
    if (isBili || !activeVideoUrl) return ''
    const fname = buildSanitizedFilename(
      [media.title, selectedVideo?.label || media.quality],
      'media',
    )
    return buildProxyUrl(activeVideoUrl, {
      platform: effectivePlatform,
      mediaType: 'video',
      filename: fname,
      download: true,
    })
  }, [
    activeVideoUrl,
    effectivePlatform,
    isBili,
    media.quality,
    media.title,
    selectedVideo?.label,
  ])

  const nonBiliCoverDownloadHref = useMemo(() => {
    if (isBili || !isSafeHttpUrl(media.cover)) return ''
    const fname = buildSanitizedFilename([media.title, 'cover'], 'cover')
    return buildProxyUrl(media.cover, {
      platform: effectivePlatform,
      mediaType: 'image',
      filename: fname,
      download: true,
    })
  }, [effectivePlatform, isBili, media.cover, media.title])

  const unifiedBiliTiers = useMemo(
    () =>
      isBili
        ? buildUnifiedBilibiliQualityTiers(
            extra.available_qualities,
            videoStreams,
          )
        : [],
    [extra.available_qualities, isBili, videoStreams],
  )

  const activeBiliTier = useMemo<UnifiedBilibiliQualityTier | null>(() => {
    if (!isBili || unifiedBiliTiers.length === 0) return null
    if (selectedVideo) {
      const byUrl = unifiedBiliTiers.find((t) =>
        t.streams.some((st) => st.url === selectedVideo.url),
      )
      if (byUrl) return byUrl
      const activeQn = inferBilibiliQN(selectedVideo.qn, selectedVideo.label)
      if (activeQn > 0) {
        const byQn = unifiedBiliTiers.find((t) => t.qn === activeQn)
        if (byQn) return byQn
      }
    }
    return (
      unifiedBiliTiers.find((t) => t.streams.length > 0) ||
      unifiedBiliTiers[0] ||
      null
    )
  }, [isBili, selectedVideo, unifiedBiliTiers])

  const activeBiliTierStreams = useMemo(
    () => activeBiliTier?.streams || [],
    [activeBiliTier],
  )

  const activeStreamQualityTitle = useMemo(() => {
    if (isBili) {
      if (activeBiliTier) return activeBiliTier.label
      if (selectedVideo) {
        return formatBilibiliQualityDisplay(
          selectedVideo.qn,
          '',
          selectedVideo.label,
        )
      }
      return media.quality
        ? formatBilibiliQualityDisplay(0, '', media.quality)
        : '默认画质'
    }
    return selectedVideo?.label || media.quality || '默认画质'
  }, [activeBiliTier, isBili, media.quality, selectedVideo])

  const activeStreamNeedVip = useMemo(() => {
    if (!isBili) return false
    if (activeBiliTier) return activeBiliTier.needVip
    return isBilibiliVipQuality(
      selectedVideo?.qn,
      selectedVideo?.label || media.quality,
    )
  }, [activeBiliTier, isBili, media.quality, selectedVideo])

  const activeSpecParts = useMemo(() => {
    const parts: string[] = []
    if (selectedVideo) {
      if (selectedVideo.width > 0 && selectedVideo.height > 0) {
        parts.push(`${selectedVideo.width}×${selectedVideo.height}`)
      }
      if (selectedVideo.frameRate) {
        parts.push(`${selectedVideo.frameRate}fps`)
      }
      const codecText = formatVideoCodecLabel(selectedVideo.codec)
      if (codecText) parts.push(codecText)
      const brText = formatBitrateLabel(selectedVideo.bitRate)
      if (brText) parts.push(brText)
    }
    return parts
  }, [selectedVideo])

  const isPortraitVideo = Boolean(
    selectedVideo &&
      selectedVideo.width > 0 &&
      selectedVideo.height > 0 &&
      selectedVideo.height > selectedVideo.width,
  )

  const handleSelectBiliQualityTier = (tier: UnifiedBilibiliQualityTier) => {
    const qualityArg = tier.qn > 0 ? String(tier.qn) : tier.rawLabel

    if (tier.streams.length > 0) {
      const currentCodec = (selectedVideo?.codec || '').toLowerCase()
      const preferred =
        (currentCodec
          ? tier.streams.find(
              (st) => st.codec.toLowerCase() === currentCodec,
            )
          : undefined) || tier.streams[0]
      if (preferred) {
        handleSwitchVideoStream(preferred)
      }
      return
    }

    if (tier.unlocked) {
      if (onTriggerReparse) {
        onTriggerReparse({ quality: qualityArg })
      }
      return
    }

    openAuthForPlatform('bilibili', {
      autoStartQR: true,
      returnRoute: effectiveReturnRoute,
      returnTab,
      onLoginSuccess: onTriggerReparse
        ? () => onTriggerReparse({ quality: qualityArg })
        : undefined,
    })
  }

  const handleCopyDirectVideo = async () => {
    if (!activeVideoUrl) return
    const ok = await copyTextToClipboard(activeVideoUrl)
    showToast(
      ok ? '已复制当前画质视频直链' : '复制失败',
      ok ? 'success' : 'error',
    )
  }

  const handleStageToBiliWorkstation = () => {
    const canonicalUrl =
      sourceUrl?.trim() || resolveCanonicalBilibiliUrl(media, extra)
    stageToBiliDownloader({
      seedMedia: media,
      rawResponse,
      sourceUrl: canonicalUrl || undefined,
    })
  }

  const durationText = formatDuration(media.duration)
  const effectiveReturnRoute = returnRoute || route
  const hasSidePanel = isBili
    ? unifiedBiliTiers.length > 0 || activeBiliTierStreams.length > 0
    : videoStreams.length > 1
  const unlockedBiliTierCount = useMemo(
    () =>
      unifiedBiliTiers.filter((t) => t.unlocked || t.streams.length > 0).length,
    [unifiedBiliTiers],
  )

  return (
    <div ref={stageRef} className="flex flex-col gap-3">
      <div
        className={cn(
          'grid items-start gap-4',
          hasSidePanel
            ? compact
              ? 'grid-cols-1 lg:grid-cols-[minmax(0,1.3fr)_minmax(290px,1fr)]'
              : 'grid-cols-1 lg:grid-cols-[minmax(0,1.45fr)_minmax(320px,1fr)]'
            : 'grid-cols-1',
        )}
      >
        {/* Left Column: Video Player Cinema Frame + Integrated Active Spec & Primary Action Bar */}
        <div className="flex min-w-0 flex-col gap-2.5">
          <div
            className={cn(
              'relative flex items-center justify-center overflow-hidden rounded-[16px] border border-[var(--border-subtle)] bg-black shadow-[var(--shadow-pop)]',
              isPortraitVideo
                ? 'max-h-[480px] min-h-[320px]'
                : 'aspect-video max-h-[480px] w-full',
            )}
          >
            {videoProxySrc ? (
              <video
                ref={videoRef}
                controls
                playsInline
                preload="metadata"
                src={videoProxySrc}
                poster={posterProxySrc || undefined}
                className={cn(
                  'block outline-none',
                  isPortraitVideo
                    ? 'max-h-[480px] w-full'
                    : 'size-full object-contain',
                )}
                onLoadedMetadata={handleVideoLoadedMetadata}
                onPlay={() => {
                  if (!dashAudioProxySrc) return
                  syncAudioClock(true)
                  tryPlayDashAudio()
                }}
                onPause={pauseDashAudio}
                onEnded={pauseDashAudio}
                onError={pauseDashAudio}
                onWaiting={pauseDashAudio}
                onStalled={() => {
                  if (videoRef.current && videoRef.current.readyState < 3) {
                    pauseDashAudio()
                  }
                }}
                onPlaying={() => {
                  if (!dashAudioProxySrc) return
                  syncAudioClock(true)
                  tryPlayDashAudio()
                }}
                onCanPlay={() => {
                  const videoEl = videoRef.current
                  const audioEl = dashAudioRef.current
                  if (
                    dashAudioProxySrc &&
                    videoEl &&
                    audioEl &&
                    !videoEl.paused &&
                    audioEl.paused
                  ) {
                    syncAudioClock(true)
                    tryPlayDashAudio()
                  }
                }}
                onSeeking={() => {
                  if (!dashAudioProxySrc) return
                  pauseDashAudio()
                  syncAudioClock(true)
                }}
                onSeeked={() => {
                  if (!dashAudioProxySrc) return
                  syncAudioClock(true)
                  tryPlayDashAudio()
                }}
                onRateChange={() => {
                  const videoEl = videoRef.current
                  const audioEl = dashAudioRef.current
                  if (videoEl && audioEl) {
                    audioEl.playbackRate = videoEl.playbackRate || 1
                  }
                }}
                onVolumeChange={() => {
                  const videoEl = videoRef.current
                  const audioEl = dashAudioRef.current
                  if (videoEl) {
                    syncVolumeStoreFromElement(videoEl)
                    if (audioEl) {
                      audioEl.volume = videoEl.volume
                      audioEl.muted = videoEl.muted
                    }
                  }
                }}
                onTimeUpdate={() => {
                  const videoEl = videoRef.current
                  const audioEl = dashAudioRef.current
                  if (
                    !dashAudioProxySrc ||
                    !videoEl ||
                    !audioEl ||
                    videoEl.paused ||
                    videoEl.seeking
                  ) {
                    return
                  }
                  syncAudioClock(false)
                  if (
                    audioEl.paused &&
                    videoEl.readyState >= 3 &&
                    audioEl.readyState >= 2
                  ) {
                    tryPlayDashAudio()
                  }
                }}
              />
            ) : (
              <div className="flex h-56 items-center justify-center text-sm text-[var(--text-muted)]">
                暂无可播放视频流
              </div>
            )}

            {/* X-Style Video Gesture Zone (leaves top 44px, bottom 72px, and right 56px clear so native <video controls> & vertical volume slider popups work unhindered) */}
            {videoProxySrc && (
              <>
                <div
                  {...gestureProps}
                  data-x-video-gesture-zone="true"
                  className="absolute top-11 right-14 bottom-18 left-0 z-10 select-none [-webkit-touch-callout:none] touch-manipulation"
                />

                {holdSide && activeHoldRate !== null && (
                  <div
                    role="status"
                    aria-live="polite"
                    className="pointer-events-none absolute top-3 left-1/2 z-20 inline-flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-white/16 bg-black/72 px-3 py-1 text-xs font-semibold text-white shadow-lg backdrop-blur-md"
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

                {flashAction && (
                  <span
                    key={flashAction.seq}
                    aria-hidden="true"
                    className="pointer-events-none absolute z-20 grid size-13 place-items-center rounded-full border border-white/22 bg-black/62 text-white backdrop-blur-md"
                  >
                    {flashAction.kind === 'pause' ? (
                      <Pause className="size-5.5 fill-current" />
                    ) : (
                      <Play className="ml-0.5 size-5.5 fill-current" />
                    )}
                  </span>
                )}
              </>
            )}

            {/* Companion Hidden Bilibili DASH Audio Element */}
            {isBili && dashAudioProxySrc && (
              <audio
                ref={dashAudioRef}
                hidden
                preload="auto"
                src={dashAudioProxySrc}
                onLoadedMetadata={handleDashAudioLoadedMetadata}
                onStalled={() => {
                  if (videoRef.current?.paused) {
                    pauseDashAudio()
                  }
                }}
                onCanPlay={() => {
                  audioFailedRef.current = false
                  const videoEl = videoRef.current
                  const audioEl = dashAudioRef.current
                  if (!videoEl || !audioEl) return
                  if (videoEl.paused) {
                    pauseDashAudio()
                  } else {
                    syncAudioClock(true)
                    if (audioEl.paused && videoEl.readyState >= 3) {
                      tryPlayDashAudio()
                    }
                  }
                }}
                onPlaying={() => {
                  audioFailedRef.current = false
                  if (videoRef.current?.paused) {
                    pauseDashAudio()
                  } else {
                    syncAudioClock(false)
                  }
                }}
                onError={() => {
                  const audioEl = dashAudioRef.current
                  if (!audioEl || !audioEl.getAttribute('src')) return
                  audioFailedRef.current = true
                  pauseDashAudio()
                  if (!audioErrorToastedRef.current) {
                    audioErrorToastedRef.current = true
                    showToast(
                      'DASH 独立音轨加载失败，可尝试切换音轨或送入下载工作站混流',
                      'error',
                    )
                  }
                }}
              />
            )}
          </div>

          {/* Integrated Active Stream Info & Primary Action Bar directly below video */}
          <div className="flex flex-col gap-2.5 rounded-[14px] bg-[var(--bg-subtle)] px-3.5 py-2.75">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 flex-1 items-center gap-1.5 text-xs">
                <Film className="size-3.5 shrink-0 text-[var(--accent-text)]" />
                <span className="shrink-0 font-bold text-[var(--text-primary)]">
                  {activeStreamQualityTitle}
                </span>
                {activeStreamNeedVip && (
                  <Badge
                    variant="vip"
                    className="shrink-0 px-1.5 py-0 text-[0.64rem] leading-4"
                  >
                    大会员
                  </Badge>
                )}
                {activeSpecParts.length > 0 && (
                  <span
                    title={activeSpecParts.join(' · ')}
                    className="min-w-0 truncate text-[var(--text-muted)] tabular-nums"
                  >
                    · {activeSpecParts.join(' · ')}
                  </span>
                )}
                {!isBili && durationText && (
                  <span className="shrink-0 text-[var(--text-muted)] tabular-nums">
                    · {durationText}
                  </span>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-2">
                {videoProxySrc && (
                  <InlineVolumeControl onApplyToElements={applyPlayerVolume} />
                )}
                {isBili && (
                  <Badge
                    variant="neutral"
                    className="shrink-0 px-2 py-0 text-[0.66rem] leading-4.5"
                  >
                    {dashAudioProxySrc ? 'DASH 音画同步' : 'MP4 单流'}
                  </Badge>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {isBili ? (
                <>
                  {!previewOnly && (
                    <Button
                      type="button"
                      variant="bili"
                      size="sm"
                      className="flex-1 sm:flex-none"
                      onClick={handleStageToBiliWorkstation}
                      title="将当前已解析的 B 站作品送入「B 站下载工作站 · 链接解析与选集」，按需勾选剧集并配置画质/编码/弹幕/字幕后入队"
                    >
                      <span>送入 B 站下载工作站选集与配置</span>
                      <ArrowRight className="size-3.5" />
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="subtle"
                    size="sm"
                    className={cn(previewOnly && 'flex-1 sm:flex-none')}
                    onClick={handleCopyDirectVideo}
                  >
                    <Copy className="size-3.5" />
                    <span>复制当前视频流直链</span>
                  </Button>
                </>
              ) : (
                <>
                  {nonBiliVideoDownloadHref && (
                    <Button
                      asChild
                      variant="primary"
                      size="sm"
                      className="flex-1 sm:flex-none"
                    >
                      <a href={nonBiliVideoDownloadHref} download="">
                        <Download className="size-3.5" />
                        <span>下载当前画质无水印视频</span>
                      </a>
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={handleCopyDirectVideo}
                  >
                    <Copy className="size-3.5" />
                    <span>复制原始视频直链</span>
                  </Button>
                  {nonBiliCoverDownloadHref && (
                    <Button asChild variant="subtle" size="sm">
                      <a href={nonBiliCoverDownloadHref} download="">
                        <ImageDown className="size-3.5" />
                        <span>下载高清封面</span>
                      </a>
                    </Button>
                  )}
                </>
              )}
            </div>
          </div>
        </div>

        {/* Right Column: Unified Video Quality Tiers (with 大会员 tags) + Codec Switcher */}
        {hasSidePanel && (
          <div className="flex min-w-0 flex-col gap-3">
            {isBili ? (
              <div className="flex flex-col gap-3 rounded-[16px] bg-[var(--bg-subtle)] p-3.5">
                {/* 1. Unified Bilibili Video Quality Tiers Grid */}
                {unifiedBiliTiers.length > 0 && (
                  <div className="flex flex-col gap-2">
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <h4 className="m-0 flex items-center gap-1.5 text-xs font-bold text-[var(--text-secondary)]">
                        <span>视频画质等级</span>
                        <span className="font-normal text-[var(--text-muted)] tabular-nums">
                          ({unlockedBiliTierCount}/{unifiedBiliTiers.length} 已解锁)
                        </span>
                      </h4>
                      {unlockedBiliTierCount < unifiedBiliTiers.length && (
                        <span className="text-[0.69rem] text-[var(--text-muted)]">
                          点击锁定档位扫码解锁
                        </span>
                      )}
                    </div>

                    <div className="grid grid-cols-2 gap-1.5">
                      {unifiedBiliTiers.map((tier) => {
                        const isActive = activeBiliTier === tier
                        const isLoaded = tier.streams.length > 0
                        const isLocked = !tier.unlocked && !isLoaded
                        const primarySample = tier.streams[0]

                        const resHintParts: string[] = []
                        if (
                          primarySample &&
                          primarySample.width > 0 &&
                          primarySample.height > 0
                        ) {
                          resHintParts.push(
                            `${primarySample.width}×${primarySample.height}`,
                          )
                        }
                        if (primarySample?.frameRate) {
                          resHintParts.push(`${primarySample.frameRate}fps`)
                        }

                        let subText = ''
                        if (isLoaded) {
                          subText =
                            resHintParts.join(' · ') ||
                            (tier.streams.length > 1
                              ? `${tier.streams.length} 路编码`
                              : primarySample?.format.toUpperCase() ||
                                '可即时切换')
                        } else if (tier.unlocked) {
                          subText = '点击加载预览'
                        } else {
                          subText = tier.needVip
                            ? '大会员专享 · 去解锁'
                            : '登录后解锁'
                        }

                        const tooltip = isLocked
                          ? tier.needVip
                            ? `${tier.label} 为 B 站大会员画质，点击前往扫码登录解锁`
                            : `${tier.label} 需登录 B 站账号解锁，点击前往扫码登录`
                          : isLoaded
                            ? `切换在线预览画质至 ${tier.label}${tier.needVip ? '（大会员）' : ''}`
                            : `重新解析并加载 ${tier.label}${tier.needVip ? '（大会员）' : ''} 画质`

                        return (
                          <button
                            key={`bili-tier-${tier.qn}-${tier.label}`}
                            type="button"
                            onClick={() => handleSelectBiliQualityTier(tier)}
                            title={tooltip}
                            className={cn(
                              'flex min-w-0 cursor-pointer flex-col gap-0.5 rounded-[10px] border px-2.5 py-1.75 text-left transition-all outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]',
                              isActive
                                ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] shadow-[inset_3px_0_0_var(--accent)]'
                                : isLocked
                                  ? 'border-[var(--border-subtle)] bg-[var(--bg-input)]/65 opacity-80 hover:border-[#fb7299]/45 hover:opacity-100'
                                  : 'border-[var(--border-subtle)] bg-[var(--bg-input)] hover:border-[var(--accent-border)]',
                            )}
                          >
                            <div className="flex w-full items-center justify-between gap-1">
                              <span className="truncate text-[0.79rem] font-semibold text-[var(--text-primary)]">
                                {tier.label}
                              </span>

                              {tier.needVip ? (
                                <span className="badge-bili-vip inline-flex shrink-0 items-center gap-0.5 rounded-[5px] border px-1.25 py-px text-[0.61rem] leading-tight font-bold">
                                  {isLocked && <Lock className="size-2.5" />}
                                  <span>大会员</span>
                                </span>
                              ) : tier.needLogin && isLocked ? (
                                <span className="inline-flex shrink-0 items-center gap-0.5 rounded-[5px] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-1.25 py-px text-[0.61rem] leading-tight font-semibold text-[var(--warning)]">
                                  <Lock className="size-2.5" />
                                  <span>需登录</span>
                                </span>
                              ) : isActive ? (
                                <span className="inline-flex shrink-0 items-center rounded-[5px] bg-[var(--accent)] px-1.25 py-px text-[0.61rem] leading-tight font-semibold text-white">
                                  当前
                                </span>
                              ) : null}
                            </div>

                            <div className="flex w-full items-center justify-between gap-1 text-[0.68rem] text-[var(--text-muted)]">
                              <span className="inline-flex min-w-0 items-center gap-1 truncate tabular-nums">
                                {!isLoaded && tier.unlocked && (
                                  <Sparkles className="size-2.75 shrink-0 text-[var(--accent-text)]" />
                                )}
                                <span className="truncate">{subText}</span>
                              </span>
                              {isActive && tier.needVip && (
                                <span className="shrink-0 font-semibold text-[var(--accent-text)]">
                                  当前
                                </span>
                              )}
                            </div>
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )}

                {/* 2. Active Tier Video Codec / Variant Switcher */}
                {activeBiliTierStreams.length > 0 && (
                  <div className="flex flex-col gap-2 border-t border-[var(--border-subtle)] pt-2.75">
                    <div className="flex items-center justify-between gap-1.5 text-xs">
                      <span className="inline-flex items-center gap-1.5 font-bold text-[var(--text-secondary)]">
                        <Cpu className="size-3.5 text-[var(--accent-text)]" />
                        <span>视频编码流</span>
                      </span>
                      <span className="text-[0.7rem] text-[var(--text-muted)] tabular-nums">
                        当前画质 {activeBiliTierStreams.length} 路
                      </span>
                    </div>

                    <div className="flex flex-wrap gap-1.5">
                      {activeBiliTierStreams.map((st, idx) => {
                        const isActive = selectedVideo?.url === st.url
                        const codecName =
                          formatVideoCodecLabel(st.codec) ||
                          st.format.toUpperCase() ||
                          `流 #${idx + 1}`
                        const duplicateCodec =
                          activeBiliTierStreams.filter(
                            (other) =>
                              (formatVideoCodecLabel(other.codec) ||
                                other.format.toUpperCase()) === codecName,
                          ).length > 1
                        const brText = formatBitrateLabel(st.bitRate)
                        const suffix =
                          brText ||
                          (duplicateCodec
                            ? st.isPrimary
                              ? '主线'
                              : `备线 #${idx + 1}`
                            : st.isPrimary
                              ? '默认'
                              : '')

                        return (
                          <button
                            key={`bili-codec-${st.url}`}
                            type="button"
                            onClick={() => handleSwitchVideoStream(st)}
                            className={cn(
                              'inline-flex cursor-pointer items-center gap-1.5 rounded-[9px] border px-2.5 py-1.25 text-xs transition-all outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]',
                              isActive
                                ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] font-semibold text-[var(--accent-text)]'
                                : 'border-[var(--border-subtle)] bg-[var(--bg-input)] text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--text-primary)]',
                            )}
                          >
                            <span className="font-semibold">{codecName}</span>
                            {suffix && (
                              <span className="text-[0.69rem] opacity-75 tabular-nums">
                                {suffix}
                              </span>
                            )}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )}
              </div>
            ) : (
              /* Non-Bilibili Multi-Stream Quality Selector */
              <div className="rounded-[16px] bg-[var(--bg-subtle)] p-3.5">
                <h4 className="m-0 mb-2.5 flex items-center justify-between text-xs font-bold text-[var(--text-secondary)]">
                  <span>视频画质与编码流 ({videoStreams.length})</span>
                </h4>

                <div className="flex max-h-[380px] flex-col gap-1.5 overflow-y-auto pr-0.5">
                  {videoStreams.map((st, idx) => {
                    const isActive = selectedVideo?.url === st.url
                    const subParts: string[] = []
                    if (st.width > 0 && st.height > 0) {
                      subParts.push(`${st.width}×${st.height}`)
                    }
                    if (st.frameRate) subParts.push(`${st.frameRate} fps`)
                    const codecText = formatVideoCodecLabel(st.codec)
                    if (codecText) subParts.push(codecText)
                    const brText = formatBitrateLabel(st.bitRate)
                    if (brText) subParts.push(brText)
                    if (st.sizeLabel) subParts.push(st.sizeLabel)

                    const badgeLabel = st.isPrimary ? '主直链' : `#${idx}`

                    return (
                      <button
                        key={`vstream-${st.url}`}
                        type="button"
                        onClick={() => handleSwitchVideoStream(st)}
                        className={cn(
                          'flex cursor-pointer items-center justify-between gap-2.5 rounded-[10px] border px-3 py-2 text-left transition-all',
                          isActive
                            ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] shadow-[inset_3px_0_0_var(--accent)]'
                            : 'border-[var(--border-subtle)] bg-[var(--bg-input)] hover:border-[var(--accent-border)]',
                        )}
                      >
                        <div className="min-w-0">
                          <div className="truncate text-[0.83rem] font-semibold text-[var(--text-primary)]">
                            {st.label}
                          </div>
                          <div className="truncate text-[0.72rem] text-[var(--text-muted)] tabular-nums">
                            {subParts.join(' · ') || st.format.toUpperCase()}
                          </div>
                        </div>
                        <Badge
                          variant={isActive ? 'accent' : 'neutral'}
                          className="px-2 py-0.25 text-[0.69rem]"
                        >
                          {badgeLabel}
                        </Badge>
                      </button>
                    )
                  })}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Full-Width Compact Horizontal DASH Audio Track Strip (Bilibili) */}
      {isBili && audioTracks.length > 0 && (
        <div className="flex flex-col gap-2 rounded-[14px] bg-[var(--bg-subtle)] px-3.5 py-2.75">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="m-0 inline-flex items-center gap-1.5 text-xs font-bold text-[var(--text-secondary)]">
              <AudioLines className="size-3.5 text-[var(--accent-text)]" />
              <span>DASH 在线音轨切换 ({audioTracks.length})</span>
            </h4>
            {selectedAudio && (
              <span className="text-[0.71rem] text-[var(--text-muted)]">
                当前音轨：{formatCompactBiliAudioTitle(selectedAudio)}
              </span>
            )}
          </div>

          <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
            {audioTracks.map((tr) => {
              const isActive = selectedAudio?.url === tr.url
              const isVipAudio = isBilibiliVipAudioTrack(tr.id)
              const title = formatCompactBiliAudioTitle(tr)
              const metaParts: string[] = []
              if (tr.bandwidth > 0) {
                metaParts.push(formatBitrateLabel(tr.bandwidth))
              }
              if (tr.codec) metaParts.push(tr.codec.toUpperCase())

              return (
                <button
                  key={`atrack-${tr.id}-${tr.url}`}
                  type="button"
                  onClick={() => handleSwitchAudioTrack(tr)}
                  title={`${tr.label}${isVipAudio ? '（大会员）' : ''}`}
                  className={cn(
                    'flex min-w-0 cursor-pointer flex-col gap-0.5 rounded-[9px] border px-2.5 py-1.75 text-left transition-all outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]',
                    isActive
                      ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] shadow-[inset_3px_0_0_var(--accent)]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-input)] hover:border-[var(--accent-border)]',
                  )}
                >
                  <div className="flex w-full items-center justify-between gap-1">
                    <span className="truncate text-[0.78rem] font-semibold text-[var(--text-primary)]">
                      {title}
                    </span>
                    {isVipAudio && (
                      <span className="badge-bili-vip inline-flex shrink-0 items-center rounded-[5px] border px-1 py-px text-[0.6rem] leading-tight font-bold">
                        大会员
                      </span>
                    )}
                  </div>
                  <span className="truncate text-[0.68rem] text-[var(--text-muted)] tabular-nums">
                    {metaParts.join(' · ') || 'DASH Audio'}
                  </span>
                </button>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}

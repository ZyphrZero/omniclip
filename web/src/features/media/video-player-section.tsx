import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowUpRight,
  AudioLines,
  Copy,
  Download,
  Film,
  ImageDown,
  Lock,
  Sparkles,
  Zap,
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
  CreateBilibiliDownloadPayload,
  MediaData,
  MediaExtra,
  StudioTab,
} from '@/lib/types'
import { cn } from '@/lib/utils'
import {
  buildBilibiliAudioFilename,
  buildBilibiliDownloadFilename,
  DISABLED_ENGINE_HINT,
  normalizeAvailableQualityTiers,
  resolveCanonicalBilibiliUrl,
  type NormalizedAudioTrack,
  type NormalizedVideoStream,
} from './media-helpers'

export interface VideoPlayerSectionProps {
  media: MediaData
  extra: MediaExtra
  platform: string
  isBili: boolean
  sourceUrl?: string
  returnTab?: StudioTab
  compact?: boolean
  selectedVideo: NormalizedVideoStream | null
  selectedAudio: NormalizedAudioTrack | null
  videoStreams: NormalizedVideoStream[]
  audioTracks: NormalizedAudioTrack[]
  onSelectVideo: (stream: NormalizedVideoStream) => void
  onSelectAudio: (track: NormalizedAudioTrack) => void
  getBiliEngineOptions?: () => Omit<
    CreateBilibiliDownloadPayload,
    'url' | 'urls'
  >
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
  sourceUrl,
  returnTab,
  compact = false,
  selectedVideo,
  selectedAudio,
  videoStreams,
  audioTracks,
  onSelectVideo,
  onSelectAudio,
  getBiliEngineOptions,
  onTriggerReparse,
}: VideoPlayerSectionProps) {
  const {
    activeTab,
    biliDownloadEnabled,
    enqueueBilibiliDownload,
    openAuthForPlatform,
    prefillBilibiliDownload,
  } = useApp()

  const stageRef = useRef<HTMLDivElement | null>(null)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const dashAudioRef = useRef<HTMLAudioElement | null>(null)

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

  const [enqueueBusy, setEnqueueBusy] = useState(false)

  const effectivePlatform = isBili ? 'bilibili' : platform || 'auto'

  const activeVideoUrl = selectedVideo?.url || (isSafeHttpUrl(media.url) ? media.url : '')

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
    const resume = pendingVideoResumeRef.current
    if (!videoEl || !resume) return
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

  // Build download hrefs via /api/v1/proxy
  const videoDownloadHref = useMemo(() => {
    if (!activeVideoUrl) return ''
    if (isBili) {
      const fname = buildBilibiliDownloadFilename(
        media,
        extra,
        selectedVideo?.label || media.quality,
      )
      return buildProxyUrl(activeVideoUrl, {
        platform: 'bilibili',
        mediaType: 'video',
        audioUrl: selectedAudio?.url || undefined,
        filename: fname,
        download: true,
      })
    }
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
    extra,
    isBili,
    media,
    selectedAudio,
    selectedVideo,
  ])

  const coverDownloadHref = useMemo(() => {
    if (!isSafeHttpUrl(media.cover)) return ''
    const fname = isBili
      ? buildSanitizedFilename([media.title, extra.bvid, 'cover'], 'cover')
      : buildSanitizedFilename([media.title, 'cover'], 'cover')
    return buildProxyUrl(media.cover, {
      platform: effectivePlatform,
      mediaType: 'image',
      filename: fname,
      download: true,
    })
  }, [effectivePlatform, extra.bvid, isBili, media.cover, media.title])

  const audioOnlyDownloadHref = useMemo(() => {
    if (!isBili || !selectedAudio || !isSafeHttpUrl(selectedAudio.url)) {
      return ''
    }
    return buildProxyUrl(selectedAudio.url, {
      platform: 'bilibili',
      mediaType: 'audio',
      filename: buildBilibiliAudioFilename(media, extra, selectedAudio),
      download: true,
    })
  }, [extra, isBili, media, selectedAudio])

  const extraQualityTiers = useMemo(
    () =>
      isBili
        ? normalizeAvailableQualityTiers(extra.available_qualities, videoStreams)
        : [],
    [extra.available_qualities, isBili, videoStreams],
  )

  const handleCopyDirectVideo = async () => {
    if (!activeVideoUrl) return
    const ok = await copyTextToClipboard(activeVideoUrl)
    showToast(
      ok ? '已复制当前画质视频直链' : '复制失败',
      ok ? 'success' : 'error',
    )
  }

  const handleQuickEnqueueBilibili = async () => {
    if (!biliDownloadEnabled) {
      showToast(DISABLED_ENGINE_HINT, 'error')
      return
    }
    const targetUrl = resolveCanonicalBilibiliUrl(media, extra, sourceUrl)
    if (!targetUrl) {
      showToast('缺少有效的 B 站目标链接，无法提交下载任务', 'error')
      return
    }
    const engineOpts = getBiliEngineOptions ? getBiliEngineOptions() : {}
    setEnqueueBusy(true)
    try {
      await enqueueBilibiliDownload(
        { url: targetUrl, ...engineOpts },
        { navigateToTab: false },
      )
    } finally {
      setEnqueueBusy(false)
    }
  }

  const handlePrefillToDownloadsTab = () => {
    const targetUrl = resolveCanonicalBilibiliUrl(media, extra, sourceUrl)
    if (!targetUrl) {
      showToast('缺少有效的 B 站目标链接，无法推送至下载台', 'error')
      return
    }
    prefillBilibiliDownload(
      {
        urls: [targetUrl],
        quality: selectedVideo?.label || undefined,
        codec: selectedVideo?.codec || undefined,
        qn: selectedVideo && selectedVideo.qn > 0 ? selectedVideo.qn : undefined,
        audio_id:
          selectedAudio && selectedAudio.id > 0 ? selectedAudio.id : undefined,
      },
      { navigate: true },
    )
  }

  const durationText = formatDuration(media.duration)
  const effectiveReturnTab = returnTab || activeTab

  return (
    <div
      ref={stageRef}
      className={cn(
        'grid items-start gap-4',
        compact
          ? 'grid-cols-1 lg:grid-cols-[minmax(0,1.35fr)_minmax(260px,1fr)]'
          : 'grid-cols-1 lg:grid-cols-[minmax(0,1.5fr)_minmax(285px,1fr)]',
      )}
    >
      {/* Video Player Box */}
      <div className="flex max-h-[580px] items-center justify-center overflow-hidden rounded-[16px] border border-[var(--border-subtle)] bg-black shadow-[var(--shadow-pop)]">
        {videoProxySrc ? (
          <video
            ref={videoRef}
            controls
            playsInline
            preload="metadata"
            src={videoProxySrc}
            poster={posterProxySrc || undefined}
            className="block max-h-[580px] w-full outline-none"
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
              if (videoEl && audioEl) {
                audioEl.volume = videoEl.volume
                audioEl.muted = videoEl.muted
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
                  'DASH 独立音轨加载失败，可尝试切换音轨或使用高速下载混流',
                  'error',
                )
              }
            }}
          />
        )}
      </div>

      {/* Stream & Download Side Panel */}
      <div className="flex flex-col gap-3">
        {/* 1. Primary Download Actions Box */}
        <div className="rounded-[16px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3.5">
          <div className="mb-2.5 flex items-center justify-between gap-2 text-xs font-bold text-[var(--text-secondary)]">
            <span className="inline-flex items-center gap-1.5">
              <Film className="size-3.5 text-[var(--accent-text)]" />
              <span>
                无水印下载
                {durationText ? ` · 时长 ${durationText}` : ''}
                {media.size_label ? ` · ${media.size_label}` : ''}
              </span>
            </span>
          </div>

          <div className="flex flex-col gap-2">
            {isBili ? (
              <>
                <div className="flex flex-wrap items-stretch gap-2">
                  <Button
                    type="button"
                    variant="primary"
                    className="min-w-[140px] flex-1"
                    disabled={enqueueBusy || !biliDownloadEnabled}
                    onClick={handleQuickEnqueueBilibili}
                    title={
                      biliDownloadEnabled
                        ? '使用当前画质/音轨与已保存偏好加入 B 站多线程高速下载队列'
                        : DISABLED_ENGINE_HINT
                    }
                  >
                    <Zap className="size-4" />
                    <span>
                      {enqueueBusy ? '正在加入队列...' : '加入高速下载队列'}
                    </span>
                  </Button>

                  {videoDownloadHref && (
                    <Button
                      asChild
                      variant="secondary"
                      className="min-w-[136px] flex-1"
                    >
                      <a
                        href={videoDownloadHref}
                        download=""
                        title={
                          selectedAudio
                            ? `通过本地代理实时混流直下有声 MP4 (${selectedVideo?.label || '默认'} + ${selectedAudio.label})`
                            : `通过本地代理流式直下 MP4 (${selectedVideo?.label || '默认'})`
                        }
                      >
                        <Download className="size-4" />
                        <span>流式直下 MP4 (代理)</span>
                      </a>
                    </Button>
                  )}
                </div>

                {!biliDownloadEnabled && (
                  <p className="m-0 text-xs text-[var(--warning)]">
                    {DISABLED_ENGINE_HINT}
                  </p>
                )}

                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    variant="bili"
                    size="xs"
                    className="flex-1"
                    onClick={handlePrefillToDownloadsTab}
                    title="携带当前链接与所选画质/音轨跳转至 B 站高速下载工作台"
                  >
                    <ArrowUpRight className="size-3.5" />
                    <span>推送至 B 站高速下载台</span>
                  </Button>
                  <Button
                    type="button"
                    variant="subtle"
                    size="xs"
                    onClick={handleCopyDirectVideo}
                  >
                    <Copy className="size-3.5" />
                    <span>复制视频直链</span>
                  </Button>
                  {coverDownloadHref && (
                    <Button asChild variant="subtle" size="xs">
                      <a href={coverDownloadHref} download="">
                        <ImageDown className="size-3.5" />
                        <span>高清封面</span>
                      </a>
                    </Button>
                  )}
                </div>
              </>
            ) : (
              <>
                {videoDownloadHref && (
                  <Button asChild variant="primary" className="w-full">
                    <a href={videoDownloadHref} download="">
                      <Download className="size-4" />
                      <span>下载当前画质无水印视频</span>
                    </a>
                  </Button>
                )}
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    className="flex-1"
                    onClick={handleCopyDirectVideo}
                  >
                    <Copy className="size-3.5" />
                    <span>复制原始视频直链</span>
                  </Button>
                  {coverDownloadHref && (
                    <Button asChild variant="subtle" size="sm">
                      <a href={coverDownloadHref} download="">
                        <ImageDown className="size-3.5" />
                        <span>下载高清封面</span>
                      </a>
                    </Button>
                  )}
                </div>
              </>
            )}
          </div>
        </div>

        {/* 2. Video Stream / Bitrate / Codec Switcher */}
        {videoStreams.length > 0 && (
          <div className="rounded-[16px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3.5">
            <h4 className="m-0 mb-2.5 flex items-center justify-between text-xs font-bold text-[var(--text-secondary)]">
              <span>视频画质与编码流 ({videoStreams.length})</span>
            </h4>

            <div className="flex max-h-[290px] flex-col gap-1.5 overflow-y-auto pr-0.5">
              {videoStreams.map((st, idx) => {
                const isActive = selectedVideo?.url === st.url
                const subParts: string[] = []
                if (st.width > 0 && st.height > 0) {
                  subParts.push(`${st.width}×${st.height}`)
                }
                if (st.frameRate) subParts.push(`${st.frameRate} fps`)
                if (st.codec) subParts.push(st.codec.toUpperCase())
                if (st.bitRate > 0) {
                  subParts.push(`${Math.round(st.bitRate / 1000)} kbps`)
                }
                if (st.sizeLabel) subParts.push(st.sizeLabel)

                let badgeLabel = `#${idx}`
                if (st.isPrimary) {
                  badgeLabel = '主直链'
                } else if (isBili && st.qn > 0) {
                  badgeLabel = `qn=${st.qn}`
                }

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
                      <div className="truncate text-[0.84rem] font-semibold text-[var(--text-primary)]">
                        {st.label}
                      </div>
                      <div className="truncate text-[0.73rem] text-[var(--text-muted)]">
                        {subParts.join(' · ') || st.format.toUpperCase()}
                      </div>
                    </div>
                    <Badge variant="neutral" className="px-2 py-0.25 text-[0.7rem]">
                      {badgeLabel}
                    </Badge>
                  </button>
                )
              })}
            </div>

            {/* Bilibili Available Quality Tiers Discovery Strip */}
            {isBili && extraQualityTiers.length > 0 && (
              <div className="mt-2.5 flex flex-wrap items-center gap-1.5 border-t border-dashed border-[var(--border-subtle)] pt-2.5">
                <span className="text-[0.73rem] font-semibold text-[var(--text-muted)]">
                  其他画质档位:
                </span>
                {extraQualityTiers.map((tier) => {
                  const displayText =
                    tier.desc || tier.label || `qn=${tier.id}`
                  const qualityArg = tier.id > 0 ? String(tier.id) : tier.label

                  if (tier.unlocked && onTriggerReparse) {
                    return (
                      <button
                        key={`tier-unlocked-${tier.id}-${displayText}`}
                        type="button"
                        onClick={() =>
                          onTriggerReparse({ quality: qualityArg })
                        }
                        title={`点击重新解析获取 ${displayText} 画质`}
                        className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-0.5 text-[0.72rem] font-semibold text-[var(--accent-text)] transition-all hover:brightness-110"
                      >
                        <Sparkles className="size-3" />
                        <span>{displayText}</span>
                      </button>
                    )
                  }

                  return (
                    <button
                      key={`tier-locked-${tier.id}-${displayText}`}
                      type="button"
                      onClick={() =>
                        openAuthForPlatform('bilibili', {
                          autoStartQR: true,
                          returnTab: effectiveReturnTab,
                          onLoginSuccess: onTriggerReparse
                            ? () => onTriggerReparse({ quality: qualityArg })
                            : undefined,
                        })
                      }
                      title="需登录 B 站账号或大会员权限解锁，点击前往扫码登录"
                      className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-[var(--warning-border)] bg-[var(--warning-soft)] px-2.5 py-0.5 text-[0.72rem] font-semibold text-[var(--warning)] opacity-85 transition-opacity hover:opacity-100"
                    >
                      <Lock className="size-3" />
                      <span>{tier.label || displayText}</span>
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        )}

        {/* 3. Bilibili DASH Separate Audio Track Selector */}
        {isBili && audioTracks.length > 0 && (
          <div className="rounded-[16px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3.5">
            <div className="mb-2.5 flex flex-wrap items-center justify-between gap-1.5">
              <h4 className="m-0 inline-flex items-center gap-1.5 text-xs font-bold text-[var(--text-secondary)]">
                <AudioLines className="size-3.5 text-[var(--accent-text)]" />
                <span>DASH 音轨选择 ({audioTracks.length})</span>
              </h4>

              {audioOnlyDownloadHref && (
                <Button asChild variant="subtle" size="xs">
                  <a
                    href={audioOnlyDownloadHref}
                    download=""
                    title={
                      selectedAudio
                        ? `仅流式直下当前所选音轨 (${selectedAudio.label})`
                        : '仅流式下载当前音轨'
                    }
                  >
                    <Download className="size-3" />
                    <span>仅流式下载当前音轨 (.m4a)</span>
                  </a>
                </Button>
              )}
            </div>

            <div className="flex max-h-[190px] flex-col gap-1.5 overflow-y-auto pr-0.5">
              {audioTracks.map((tr) => {
                const isActive = selectedAudio?.url === tr.url
                const subParts: string[] = []
                if (tr.codec) subParts.push(tr.codec.toUpperCase())
                if (tr.bandwidth > 0) {
                  subParts.push(`${Math.round(tr.bandwidth / 1000)} kbps`)
                }
                if (tr.format) subParts.push(tr.format.toUpperCase())
                const isHiResOrDolby =
                  tr.id === 30250 || tr.id === 30251 || tr.id === 30255

                return (
                  <button
                    key={`atrack-${tr.id}-${tr.url}`}
                    type="button"
                    onClick={() => handleSwitchAudioTrack(tr)}
                    className={cn(
                      'flex cursor-pointer items-center justify-between gap-2.5 rounded-[10px] border px-3 py-2 text-left transition-all',
                      isActive
                        ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] shadow-[inset_3px_0_0_var(--accent)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-input)] hover:border-[var(--accent-border)]',
                    )}
                  >
                    <div className="min-w-0">
                      <div className="truncate text-[0.83rem] font-semibold text-[var(--text-primary)]">
                        {tr.label}
                      </div>
                      <div className="truncate text-[0.72rem] text-[var(--text-muted)]">
                        {subParts.join(' · ') || 'DASH Audio'}
                      </div>
                    </div>
                    <Badge
                      variant={isHiResOrDolby ? 'bili' : 'neutral'}
                      className="px-2 py-0.25 text-[0.7rem]"
                    >
                      {tr.id > 0 ? `#${tr.id}` : '默认'}
                    </Badge>
                  </button>
                )
              })}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

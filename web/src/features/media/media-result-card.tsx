import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowRight,
  ChevronDown,
  Clock,
  Code2,
  Copy,
  ExternalLink,
  Eye,
  FileText,
  Heart,
  Link2,
  Loader2,
  MessageCircle,
  Share2,
  ShieldAlert,
  Star,
  UserRoundSearch,
} from 'lucide-react'

import { QRPlatformLogo } from '@/components/icons/qr-platform-logos'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'
import {
  buildProxyUrl,
  disposeMediaWithin,
  isSafeHttpUrl,
  parseByPlatform,
} from '@/lib/api'
import { useApp } from '@/lib/app-context'
import { resolveImageDownloadScope } from '@/lib/image-download'
import {
  copyTextToClipboard,
  formatCount,
  formatDuration,
  getBilibiliContentTypeLabel,
  getPlatformLabel,
  getPlatformMeta,
  isQRAuthPlatform,
  showToast,
} from '@/lib/platforms'
import type {
  MediaData,
  MediaExtra,
  NormalizedBilibiliEpisode,
  StudioRoute,
  StudioTab,
} from '@/lib/types'
import { cn } from '@/lib/utils'
import { BilibiliEpisodeCard } from './bilibili-episode-card'
import { CommentsSection } from './comments-section'
import {
  BgmAudioStrip,
  ImageGallerySection,
  LivePhotoSection,
  NeteaseMusicSection,
} from './gallery-and-music-sections'
import { JsonViewer } from './json-viewer'
import {
  formatBilibiliQualityDisplay,
  hasBilibiliDashAudio,
  isBilibiliPayload,
  isBilibiliVipQuality,
  isDouyinPayload,
  isNeteaseMusicPayload,
  isTwitterPayload,
  normalizeBilibiliAudioTracks,
  normalizeBilibiliEpisodes,
  normalizeBilibiliVideoStreams,
  normalizeStandardVideoStreams,
  resolveCanonicalBilibiliUrl,
  resolveDouyinAuthorTarget,
  resolveMediaPlatform,
  resolveTwitterAuthorTarget,
  resolveWorkPageUrl,
  extractWorkMediaSlides,
} from './media-helpers'
import { VideoPlayerSection } from './video-player-section'

export interface MediaResultCardProps {
  media: MediaData
  platformHint?: string
  rawResponse?: unknown
  onReparseEpisode?: (
    targetUrl: string,
    options?: {
      page?: number
      quality?: string
      codec?: string
      format?: string
    },
  ) => void
  compact?: boolean
  isolatedImageFormat?: boolean
  hideInlineJsonToggle?: boolean
  hidePlatformBadge?: boolean
  previewOnly?: boolean
  sourceUrl?: string
  returnRoute?: StudioRoute
  returnTab?: StudioTab
  onReparseWithParams?: (params: Record<string, string>) => void
}

interface InternalReparseOverride {
  baseMedia: MediaData
  media: MediaData
  rawResponse: unknown
}

export function MediaResultCard({
  media: propMedia,
  platformHint,
  rawResponse: propRawResponse,
  onReparseEpisode,
  compact = false,
  isolatedImageFormat = false,
  hideInlineJsonToggle = false,
  hidePlatformBadge = false,
  previewOnly = false,
  sourceUrl,
  returnRoute,
  returnTab,
  onReparseWithParams,
}: MediaResultCardProps) {
  const {
    closeWorkDetail,
    navigateToDouyinHome,
    openApiKeyPrompt,
    openAuthForPlatform,
    openCredentialsSettings,
    route,
    setAuthRequired,
    stageToBiliDownloader,
  } = useApp()

  const cardRef = useRef<HTMLDivElement | null>(null)

  const [overrideState, setOverrideState] =
    useState<InternalReparseOverride | null>(null)
  const [reparseLoading, setReparseLoading] = useState(false)
  const [failedAvatarSrc, setFailedAvatarSrc] = useState<string | null>(null)
  const [selectedVideoUrl, setSelectedVideoUrl] = useState<string>('')
  const [selectedAudioUrl, setSelectedAudioUrl] = useState<string>('')
  const [jsonOpen, setJsonOpen] = useState(false)
  const [copywritingState, setCopywritingState] = useState<{
    forMedia: MediaData
    open: boolean
  } | null>(null)

  // Automatically discard local override whenever parent passes a new propMedia reference
  const media =
    overrideState && overrideState.baseMedia === propMedia
      ? overrideState.media
      : propMedia

  // Title & copywriting stays collapsed by default and resets whenever the active work changes
  const copywritingOpen =
    copywritingState?.forMedia === media ? copywritingState.open : false
  const setCopywritingOpen = (open: boolean) => {
    setCopywritingState({ forMedia: media, open })
  }

  const effectiveRawResponse = useMemo(() => {
    if (overrideState && overrideState.baseMedia === propMedia) {
      return overrideState.rawResponse
    }
    if (propRawResponse !== undefined) {
      return propRawResponse
    }
    return {
      code: 200,
      msg: '解析成功',
      data: propMedia,
    }
  }, [overrideState, propMedia, propRawResponse])

  useEffect(() => {
    const rootEl = cardRef.current
    return () => {
      disposeMediaWithin(rootEl)
    }
  }, [])

  const extra: MediaExtra = useMemo(
    () => (media?.extra && typeof media.extra === 'object' ? media.extra : {}),
    [media],
  )

  const isBili = useMemo(
    () => isBilibiliPayload(media, platformHint),
    [media, platformHint],
  )
  const platform = useMemo(
    () => resolveMediaPlatform(media, platformHint, sourceUrl),
    [media, platformHint, sourceUrl],
  )
  const isMusicWork = useMemo(
    () => isNeteaseMusicPayload(media, platform),
    [media, platform],
  )
  const isDouyin = useMemo(
    () => isDouyinPayload(media, platform, sourceUrl),
    [media, platform, sourceUrl],
  )
  const isTwitter = useMemo(
    () => isTwitterPayload(media, platform, sourceUrl),
    [media, platform, sourceUrl],
  )
  const authorCollectionTarget = useMemo(() => {
    if (isDouyin) return resolveDouyinAuthorTarget(media)
    if (isTwitter) return resolveTwitterAuthorTarget(media)
    return ''
  }, [isDouyin, isTwitter, media])
  const workPageUrl = useMemo(
    () => resolveWorkPageUrl(media, sourceUrl),
    [media, sourceUrl],
  )

  const effectiveReturnRoute: StudioRoute = returnRoute || route
  const imageFormatScope = resolveImageDownloadScope(effectiveReturnRoute)

  // Compute normalized video streams & Bilibili DASH audio tracks
  const videoStreams = useMemo(() => {
    if (isMusicWork || !isSafeHttpUrl(media.url)) return []
    return isBili
      ? normalizeBilibiliVideoStreams(media, extra)
      : normalizeStandardVideoStreams(media)
  }, [extra, isBili, isMusicWork, media])

  const audioTracks = useMemo(() => {
    if (!isBili || isMusicWork || !isSafeHttpUrl(media.url)) return []
    return normalizeBilibiliAudioTracks(media, extra)
  }, [extra, isBili, isMusicWork, media])

  const selectedVideo = useMemo(
    () =>
      videoStreams.find((st) => st.url === selectedVideoUrl) ||
      videoStreams[0] ||
      null,
    [selectedVideoUrl, videoStreams],
  )

  const selectedAudio = useMemo(
    () =>
      audioTracks.find((tr) => tr.url === selectedAudioUrl) ||
      audioTracks[0] ||
      null,
    [audioTracks, selectedAudioUrl],
  )

  const bilibiliEpisodes = useMemo(
    () => (isBili ? normalizeBilibiliEpisodes(extra) : []),
    [extra, isBili],
  )

  // Additional videos or mixed images in multi-media posts (e.g. X tweets with multiple videos or video + images)
  const galleryImages = useMemo(() => {
    if (Array.isArray(media.images) && media.images.length > 0) {
      return media.images
    }
    if (Array.isArray(extra.mixed_images) && extra.mixed_images.length > 0) {
      return extra.mixed_images
    }
    return []
  }, [extra.mixed_images, media.images])

  const secondaryVideos = useMemo(() => {
    if (isBili || isMusicWork) return []
    const slides = extractWorkMediaSlides(media).filter((s) => s.kind === 'video')
    if (slides.length <= 1) return []
    const primaryClean = (media.url || '').trim()
    return slides.filter((s, idx) => idx > 0 && s.videoUrl !== primaryClean)
  }, [isBili, isMusicWork, media])

  const showBilibiliEpisodes =
    isBili &&
    !isMusicWork &&
    (bilibiliEpisodes.length > 1 ||
      Boolean(extra.collection) ||
      Boolean(extra.has_more))

  const episodeCardKey = useMemo(() => {
    const colId = String(extra.collection?.id || '')
    const seasonId = String(extra.season_id || '')
    const bvid = String(extra.bvid || '')
    const epId = String(extra.ep_id || '')
    return `${colId}:${seasonId}:${bvid}:${epId}`
  }, [extra.bvid, extra.collection?.id, extra.ep_id, extra.season_id])

  // Unified re-parse dispatcher for Bilibili online episode preview, quality tiers, and auth unlock callbacks
  const handleTriggerReparse = useCallback(
    async (opts: {
      targetUrl?: string
      page?: number
      quality?: string
      codec?: string
      format?: string
    }) => {
      const resolvedUrl =
        opts.targetUrl || resolveCanonicalBilibiliUrl(media, extra, sourceUrl)

      if (onReparseEpisode && resolvedUrl) {
        onReparseEpisode(resolvedUrl, {
          page: opts.page,
          quality: opts.quality,
          codec: opts.codec,
          format: opts.format,
        })
        return
      }

      if (onReparseWithParams) {
        const params: Record<string, string> = {}
        if (opts.targetUrl) params.url = opts.targetUrl
        if (opts.page && opts.page > 0) params.p = String(opts.page)
        if (opts.quality) params.quality = opts.quality
        if (opts.codec) params.codec = opts.codec
        if (opts.format) params.format = opts.format
        onReparseWithParams(params)
        return
      }

      if (!resolvedUrl) {
        showToast('缺少可重新解析的目标链接', 'error')
        return
      }

      setReparseLoading(true)
      try {
        const body: Record<string, string> = { url: resolvedUrl }
        if (opts.page && opts.page > 0) body.p = String(opts.page)
        if (opts.quality) body.quality = opts.quality
        if (opts.codec) body.codec = opts.codec
        if (opts.format) body.format = opts.format
        const targetPlatform =
          platform && platform !== 'auto' ? platform : 'bilibili'
        const res = await parseByPlatform<MediaData>(targetPlatform, body)
        if (!res.ok) {
          if (res.isServerApiKeyUnauthorized) {
            setAuthRequired(true)
            openApiKeyPrompt()
            return
          }
          if (res.code === 401) {
            if (isQRAuthPlatform(targetPlatform)) {
              showToast(res.msg || '需要登录平台账号后解锁', 'error', {
                actionLabel: '前往扫码登录 →',
                onAction: () =>
                  openAuthForPlatform(targetPlatform, {
                    autoStartQR: true,
                    returnRoute: effectiveReturnRoute,
                    returnTab,
                  }),
              })
            } else {
              showToast(res.msg || '需要配置平台 Cookie 后解锁', 'error', {
                actionLabel: '配置平台 Cookie →',
                onAction: () => openCredentialsSettings(targetPlatform),
              })
            }
            return
          }
          showToast(res.msg || '重新解析失败', 'error')
          return
        }
        if (!res.data || Array.isArray(res.data)) {
          showToast(res.msg || '重新解析结果为空', 'error')
          return
        }
        disposeMediaWithin(cardRef.current)
        setOverrideState({
          baseMedia: propMedia,
          media: res.data,
          rawResponse: res.raw,
        })
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : '重新解析请求异常',
          'error',
        )
      } finally {
        setReparseLoading(false)
      }
    },
    [
      effectiveReturnRoute,
      extra,
      media,
      onReparseEpisode,
      onReparseWithParams,
      openApiKeyPrompt,
      openAuthForPlatform,
      openCredentialsSettings,
      platform,
      propMedia,
      returnTab,
      setAuthRequired,
      sourceUrl,
    ],
  )

  const handleSelectBilibiliEpisode = useCallback(
    (ep: NormalizedBilibiliEpisode, isMultiP: boolean) => {
      if (isMultiP && ep.page > 0) {
        const baseBvUrl = ep.bvid
          ? `https://www.bilibili.com/video/${ep.bvid}?p=${ep.page}`
          : ep.url || resolveCanonicalBilibiliUrl(media, extra, sourceUrl)
        if (onReparseEpisode && baseBvUrl) {
          onReparseEpisode(baseBvUrl, { page: ep.page })
          return
        }
        if (onReparseWithParams) {
          onReparseWithParams({ p: String(ep.page) })
          return
        }
        void handleTriggerReparse({ targetUrl: baseBvUrl, page: ep.page })
        return
      }

      if (ep.url) {
        void handleTriggerReparse({
          targetUrl: ep.url,
          page: ep.page > 0 ? ep.page : undefined,
        })
        return
      }

      if (ep.page > 0) {
        void handleTriggerReparse({ page: ep.page })
      }
    },
    [
      extra,
      handleTriggerReparse,
      media,
      onReparseEpisode,
      onReparseWithParams,
      sourceUrl,
    ],
  )

  // NetEase quality level switch handler
  const neteaseSongId =
    typeof extra.song_id === 'string' ? extra.song_id.trim() : ''
  const canSwitchNeteaseLevel = Boolean(
    onReparseWithParams || neteaseSongId || sourceUrl,
  )

  const handleChangeNeteaseLevel = useCallback(
    async (nextLevel: string) => {
      if (!nextLevel || nextLevel === extra.level) return
      if (onReparseWithParams) {
        onReparseWithParams({ level: nextLevel })
        return
      }
      const targetUrl =
        sourceUrl ||
        (neteaseSongId ? `https://music.163.com/#/song?id=${neteaseSongId}` : '')
      if (!targetUrl && !neteaseSongId) return

      setReparseLoading(true)
      try {
        const body: Record<string, string> = { level: nextLevel }
        if (targetUrl) body.url = targetUrl
        if (neteaseSongId) body.id = neteaseSongId
        const res = await parseByPlatform<MediaData>('netease', body)
        if (!res.ok) {
          if (res.isServerApiKeyUnauthorized) {
            setAuthRequired(true)
            openApiKeyPrompt()
            return
          }
          showToast(res.msg || '切换网易云音质失败', 'error')
          return
        }
        if (!res.data || Array.isArray(res.data)) {
          showToast(res.msg || '切换网易云音质结果为空', 'error')
          return
        }
        disposeMediaWithin(cardRef.current)
        setOverrideState({
          baseMedia: propMedia,
          media: res.data,
          rawResponse: res.raw,
        })
        showToast(
          `已切换音质至 ${res.data.extra?.level_label || nextLevel}`,
          'success',
        )
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : '切换音质请求异常',
          'error',
        )
      } finally {
        setReparseLoading(false)
      }
    },
    [
      extra.level,
      neteaseSongId,
      onReparseWithParams,
      openApiKeyPrompt,
      propMedia,
      setAuthRequired,
      sourceUrl,
    ],
  )

  // Author Avatar & Metadata
  const authorName =
    media.author?.name ||
    (isMusicWork ? media.music?.author : '') ||
    '未知作者'
  const rawAvatarUrl = media.author?.avatar || ''
  const avatarProxySrc = isSafeHttpUrl(rawAvatarUrl)
    ? buildProxyUrl(rawAvatarUrl, { platform, mediaType: 'image' })
    : ''
  const showAvatarImg =
    Boolean(avatarProxySrc) && failedAvatarSrc !== avatarProxySrc
  const platMeta = getPlatformMeta(platform)

  const activeQualityLabel = useMemo(() => {
    if (isMusicWork) {
      return extra.level_label || extra.level || '高音质'
    }
    if (isBili) {
      if (selectedVideo) {
        return formatBilibiliQualityDisplay(
          selectedVideo.qn,
          '',
          selectedVideo.label,
        )
      }
      return media.quality
        ? formatBilibiliQualityDisplay(0, '', media.quality)
        : ''
    }
    return selectedVideo?.label || media.quality || ''
  }, [extra.level, extra.level_label, isBili, isMusicWork, media.quality, selectedVideo])

  const isActiveQualityVip = useMemo(() => {
    if (!isBili || isMusicWork) return false
    const activeQn = selectedVideo?.qn || 0
    const activeLabel = selectedVideo?.label || media.quality
    const matchedAvail = Array.isArray(extra.available_qualities)
      ? extra.available_qualities.find(
          (q) => activeQn > 0 && Number(q.id || q.qn || 0) === activeQn,
        )
      : undefined
    return isBilibiliVipQuality(activeQn, activeLabel, matchedAvail?.need_vip)
  }, [extra.available_qualities, isBili, isMusicWork, media.quality, selectedVideo])

  let mediaTypeLabel = `无水印视频${activeQualityLabel ? ` · ${activeQualityLabel}` : ''}`
  if (isMusicWork) {
    mediaTypeLabel = `音乐 · ${activeQualityLabel}`
  } else if (media.type === 'live') {
    mediaTypeLabel = `实况 Live Photo (${(media.live_photo || []).length})`
  } else if (media.type === 'image') {
    mediaTypeLabel = `无水印图集 (${(media.images || []).length})`
  }

  const durationBadgeText = formatDuration(media.duration)

  // Copywriting & Tags
  const tags = Array.isArray(extra.copywriting?.tags)
    ? extra.copywriting.tags.slice(0, 18)
    : []
  const trimmedTitle = (media.title || '').trim()
  const trimmedDesc = (media.desc || '').trim()
  const hasDistinctDesc = Boolean(trimmedDesc && trimmedDesc !== trimmedTitle)
  const hasCopywritingBlock = Boolean(
    trimmedTitle || hasDistinctDesc || tags.length > 0,
  )
  const collapsedCopyPreview =
    trimmedTitle ||
    trimmedDesc.split(/\r?\n/)[0] ||
    tags
      .map((t) => {
        const s = String(t)
        return s.startsWith('#') ? s : `#${s}`
      })
      .join(' ')

  const handleCopyCopywriting = async () => {
    const combined = [
      media.title,
      media.desc && media.desc !== media.title ? media.desc : '',
    ]
      .filter(Boolean)
      .join('\n\n')
    const ok = await copyTextToClipboard(combined)
    showToast(ok ? '已复制作品文案' : '复制失败', ok ? 'success' : 'error')
  }

  // Statistics Strip (`0` is valid and preserved!)
  const statEntries = useMemo(() => {
    const stats = extra.statistics
    if (!stats || typeof stats !== 'object') return []
    const defs: Array<{
      key: keyof typeof stats
      label: string
      icon: typeof Eye
    }> = [
      { key: 'play_count', label: '播放', icon: Eye },
      { key: 'digg_count', label: '点赞', icon: Heart },
      { key: 'comment_count', label: '评论', icon: MessageCircle },
      { key: 'collect_count', label: '收藏', icon: Star },
      { key: 'share_count', label: '分享', icon: Share2 },
    ]
    const items: Array<{
      key: string
      label: string
      value: string
      icon: typeof Eye
    }> = []
    for (const def of defs) {
      const formatted = formatCount(
        stats[def.key] as number | null | undefined,
      )
      if (formatted !== null) {
        items.push({
          key: String(def.key),
          label: def.label,
          value: formatted,
          icon: def.icon,
        })
      }
    }
    return items
  }, [extra.statistics])

  const suppressDashBgmStrip = isBili && hasBilibiliDashAudio(media, extra)
  const showBgmStrip =
    !isMusicWork &&
    !suppressDashBgmStrip &&
    Boolean(media.music) &&
    isSafeHttpUrl(media.music?.url)

  const handleStageFallbackBili = () => {
    const canonicalUrl =
      sourceUrl?.trim() || resolveCanonicalBilibiliUrl(media, extra)
    stageToBiliDownloader({
      seedMedia: media,
      rawResponse: effectiveRawResponse,
      sourceUrl: canonicalUrl || undefined,
    })
  }

  const RootContainer = compact ? 'div' : Card

  return (
    <RootContainer
      ref={cardRef}
      className={cn(
        'relative flex flex-col gap-3.5',
        !compact && 'p-4.5 sm:p-5',
      )}
    >
      {reparseLoading && (
        <div className="flex items-center gap-2 rounded-[12px] border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3.5 py-2 text-xs font-medium text-[var(--accent-text)]">
          <Loader2 className="size-3.5 animate-spin" />
          <span>正在切换并重新解析媒体流...</span>
        </div>
      )}

      {/* 1. Compact Author Header + Metadata + Actions */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          {showAvatarImg ? (
            <img
              loading="lazy"
              src={avatarProxySrc}
              alt={authorName}
              onError={() => setFailedAvatarSrc(avatarProxySrc)}
              className="size-10.5 shrink-0 rounded-full border-2 border-[var(--border-strong)] bg-[var(--bg-elevated)] object-cover"
            />
          ) : (
            <div
              className={cn(
                'flex size-10.5 shrink-0 items-center justify-center rounded-full text-base font-bold text-white shadow-sm',
                platMeta?.avatarClass || 'bg-gradient-brand',
              )}
            >
              {authorName.slice(0, 1).toUpperCase()}
            </div>
          )}

          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <h2 className="m-0 truncate text-[0.98rem] font-bold text-[var(--text-primary)]">
                {authorName}
              </h2>
              {!hidePlatformBadge && platform && platform !== 'auto' && (
                <Badge platform={platform} className="px-2 py-0 text-[0.7rem]">
                  {getPlatformLabel(platform)}
                </Badge>
              )}
              {isBili && extra.content_type && (
                <Badge variant="bili" className="px-2 py-0 text-[0.7rem]">
                  {getBilibiliContentTypeLabel(extra.content_type)}
                </Badge>
              )}
              {isBili && (extra.bvid || extra.ep_id) && (
                <code className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[0.7rem] text-[var(--text-secondary)]">
                  {extra.bvid || `ep${extra.ep_id}`}
                </code>
              )}
            </div>

            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--text-muted)]">
              <Badge variant="accent" className="px-2 py-0 text-[0.7rem]">
                {mediaTypeLabel}
              </Badge>

              {isActiveQualityVip && (
                <Badge variant="vip" className="px-1.75 py-0 text-[0.68rem]">
                  大会员
                </Badge>
              )}

              {isBili && (extra.collection?.title || extra.series_title) && (
                <span className="max-w-[220px] truncate">
                  所属: {extra.collection?.title || extra.series_title}
                </span>
              )}

              {durationBadgeText && (
                <span className="inline-flex items-center gap-1 tabular-nums">
                  <Clock className="size-3" />
                  <span>{durationBadgeText}</span>
                </span>
              )}

              {media.size_label && <span>{media.size_label}</span>}

              {media.publish_time && <span>发布于 {media.publish_time}</span>}

              {media.author?.id && <span>ID: {media.author.id}</span>}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {workPageUrl && (
            <>
              <Button
                type="button"
                variant="subtle"
                size="sm"
                title="复制当前作品的原帖页面链接"
                onClick={async () => {
                  const ok = await copyTextToClipboard(workPageUrl)
                  showToast(
                    ok ? '已复制作品链接' : '复制失败',
                    ok ? 'success' : 'error',
                  )
                }}
              >
                <Link2 className="size-3.5" />
                <span>复制作品链接</span>
              </Button>
              <Button
                asChild
                variant="ghost"
                size="sm"
                title="在新标签页打开原作品页面"
              >
                <a
                  href={workPageUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <ExternalLink className="size-3.5" />
                  <span>原帖</span>
                </a>
              </Button>
            </>
          )}

          {(isDouyin || isTwitter) && authorCollectionTarget && (
            <Button
              type="button"
              variant="subtle"
              size="sm"
              onClick={() => {
                if (compact) {
                  closeWorkDetail()
                }
                navigateToDouyinHome(authorCollectionTarget)
              }}
              title="跳转至「媒体解析中心 · 作者主页采集」拉取该创作者作品"
            >
              <UserRoundSearch className="size-3.5" />
              <span>作者主页</span>
            </Button>
          )}

          {!hideInlineJsonToggle && (
            <Button
              type="button"
              variant="subtle"
              size="sm"
              onClick={() => setJsonOpen((prev) => !prev)}
            >
              <Code2 className="size-3.5" />
              <span>
                {jsonOpen ? '收起 3.0 JSON' : '查看 3.0 JSON'}
              </span>
            </Button>
          )}
        </div>
      </div>

      {/* 2. Collapsible Title, Description & Copywriting Tags (Collapsed by Default) */}
      {hasCopywritingBlock && (
        <Collapsible
          open={copywritingOpen}
          onOpenChange={setCopywritingOpen}
          className="overflow-hidden rounded-[12px] bg-[var(--bg-subtle)]"
        >
          <div className="flex items-center gap-2 px-3 py-2">
            <CollapsibleTrigger asChild>
              <button
                type="button"
                aria-expanded={copywritingOpen}
                className="group flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-[8px] px-0.5 py-0.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]"
              >
                <ChevronDown
                  className={cn(
                    'size-4 shrink-0 text-[var(--text-muted)] transition-transform duration-200',
                    !copywritingOpen && '-rotate-90',
                  )}
                />
                <FileText className="size-3.5 shrink-0 text-[var(--accent-text)]" />
                <span className="shrink-0 text-xs font-semibold text-[var(--text-secondary)]">
                  标题文案
                </span>

                {!copywritingOpen && collapsedCopyPreview ? (
                  <span
                    title={collapsedCopyPreview}
                    className="min-w-0 flex-1 truncate text-[0.84rem] font-medium text-[var(--text-primary)]"
                  >
                    {collapsedCopyPreview}
                  </span>
                ) : (
                  <span className="min-w-0 flex-1 truncate text-xs text-[var(--text-muted)]">
                    {copywritingOpen ? '点击收起标题与正文内容' : ''}
                  </span>
                )}

                <span className="hidden shrink-0 items-center gap-1 sm:inline-flex">
                  {hasDistinctDesc && (
                    <Badge
                      variant="neutral"
                      className="px-1.5 py-0 text-[0.65rem]"
                    >
                      含正文
                    </Badge>
                  )}
                  {tags.length > 0 && (
                    <Badge
                      variant="accent"
                      className="px-1.5 py-0 text-[0.65rem]"
                    >
                      #{tags.length}
                    </Badge>
                  )}
                </span>

                <span className="shrink-0 text-xs font-medium text-[var(--accent-text)] opacity-85 transition-opacity group-hover:opacity-100">
                  {copywritingOpen ? '收起' : '展开'}
                </span>
              </button>
            </CollapsibleTrigger>

            {(trimmedTitle || hasDistinctDesc) && (
              <>
                <span
                  aria-hidden="true"
                  className="h-4 w-px shrink-0 bg-[var(--border-subtle)]"
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="shrink-0"
                  onClick={handleCopyCopywriting}
                  title="一键复制完整标题与文案"
                >
                  <Copy className="size-3" />
                  <span className="hidden sm:inline">复制文案</span>
                </Button>
              </>
            )}
          </div>

          <CollapsibleContent>
            <div className="px-3.5 pt-1 pb-3.5">
              {trimmedTitle && (
                <h3 className="m-0 text-[0.98rem] leading-snug font-bold text-[var(--text-primary)]">
                  {media.title}
                </h3>
              )}

              {hasDistinctDesc && (
                <p
                  className={cn(
                    'm-0 max-h-[260px] overflow-y-auto pr-1 text-[0.86rem] leading-relaxed whitespace-pre-wrap break-words text-[var(--text-secondary)]',
                    trimmedTitle && 'mt-2',
                  )}
                >
                  {media.desc}
                </p>
              )}

              {tags.length > 0 && (
                <div className="mt-2.5 flex flex-wrap gap-1.5">
                  {tags.map((tag, idx) => {
                    const rawTag = String(tag)
                    const display = rawTag.startsWith('#')
                      ? rawTag
                      : `#${rawTag}`
                    return (
                      <span
                        key={`tag-${idx}-${rawTag}`}
                        className="rounded-full bg-[var(--accent-soft)] px-2.5 py-0.5 text-xs font-medium text-[var(--accent-text)]"
                      >
                        {display}
                      </span>
                    )
                  })}
                </div>
              )}
            </div>
          </CollapsibleContent>
        </Collapsible>
      )}

      {/* 2B. Compact Single-Row Bilibili VIP / High-Quality Unlock Strip */}
      {isBili && Boolean(extra.is_vip_required) && (
        <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-[12px] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3.5 py-2 text-xs">
          <div className="flex min-w-0 items-center gap-2 text-[var(--text-primary)]">
            <ShieldAlert className="size-4 shrink-0 text-[var(--warning)]" />
            <span className="leading-snug">
              当前视频含未解锁的
              <strong className="mx-1 font-semibold text-[#fb7299]">
                大会员
              </strong>
              / 高画质档位（如 1080P+ / 4K / HDR / 杜比 / 8K），完成 B 站登录可解锁
            </span>
          </div>
          <Button
            type="button"
            variant="primary"
            size="xs"
            className="shrink-0"
            onClick={() =>
              openAuthForPlatform('bilibili', {
                autoStartQR: true,
                returnRoute: effectiveReturnRoute,
                returnTab,
                onLoginSuccess: () => {
                  void handleTriggerReparse({})
                },
              })
            }
          >
            <QRPlatformLogo
              platform="bilibili"
              size="xs"
              className="size-3.75 rounded-[4px]"
            />
            <span>前往 B 站扫码登录</span>
          </Button>
        </div>
      )}

      {/* 3A. NetEase Cloud Music Studio */}
      {isMusicWork && isSafeHttpUrl(media.url) && (
        <NeteaseMusicSection
          media={media}
          extra={extra}
          onChangeLevel={
            canSwitchNeteaseLevel ? handleChangeNeteaseLevel : undefined
          }
          levelLoading={reparseLoading}
        />
      )}

      {/* 3B. Video Player Stage (Front-and-Center Balanced Layout) */}
      {!isMusicWork && isSafeHttpUrl(media.url) && (
        <VideoPlayerSection
          media={media}
          extra={extra}
          platform={platform}
          isBili={isBili}
          rawResponse={effectiveRawResponse}
          sourceUrl={sourceUrl}
          returnRoute={effectiveReturnRoute}
          returnTab={returnTab}
          compact={compact}
          previewOnly={previewOnly}
          selectedVideo={selectedVideo}
          selectedAudio={selectedAudio}
          videoStreams={videoStreams}
          audioTracks={audioTracks}
          onSelectVideo={(st) => setSelectedVideoUrl(st.url)}
          onSelectAudio={(tr) => setSelectedAudioUrl(tr.url)}
          onTriggerReparse={(opts) => {
            void handleTriggerReparse(opts)
          }}
        />
      )}

      {/* 3B-Fallback: Bilibili Collection / Unplayable Preview Handoff Strip */}
      {isBili &&
        !isMusicWork &&
        !isSafeHttpUrl(media.url) &&
        !previewOnly &&
        !showBilibiliEpisodes && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-4 py-3">
            <span className="text-sm text-[var(--text-secondary)]">
              已解析 B 站作品元数据，请前往 B 站下载工作站展开选集并配置下载参数。
            </span>
            <Button
              type="button"
              variant="bili"
              size="sm"
              onClick={handleStageFallbackBili}
            >
              <span>送入 B 站下载工作站选集与配置</span>
              <ArrowRight className="size-3.5" />
            </Button>
          </div>
        )}

      {/* 3B-Extra: Secondary Videos in Multi-Video Posts (e.g. X multi-video tweets) */}
      {secondaryVideos.length > 0 && (
        <div className="flex flex-col gap-3">
          {secondaryVideos.map((vidSlide, vIdx) => {
            const vidProxy = buildProxyUrl(vidSlide.videoUrl, {
              platform,
              mediaType: 'video',
            })
            const posterProxy = isSafeHttpUrl(vidSlide.imageUrl)
              ? buildProxyUrl(vidSlide.imageUrl, {
                  platform,
                  mediaType: 'image',
                })
              : undefined
            const dlProxy = buildProxyUrl(vidSlide.videoUrl, {
              platform,
              mediaType: 'video',
              filename: `${(media.title || 'video').slice(0, 40)}_${vIdx + 2}`,
              download: true,
            })
            return (
              <div
                key={vidSlide.id}
                className="flex flex-col gap-2 rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-bold text-[var(--text-primary)]">
                    附加视频 #{vIdx + 2}
                    {vidSlide.qualityLabel ? ` · ${vidSlide.qualityLabel}` : ''}
                  </span>
                  <Button asChild variant="primary" size="xs">
                    <a href={dlProxy} download="">
                      下载视频 #{vIdx + 2}
                    </a>
                  </Button>
                </div>
                <video
                  controls
                  playsInline
                  preload="metadata"
                  src={vidProxy}
                  poster={posterProxy}
                  className="max-h-[460px] w-full rounded-[10px] bg-black object-contain"
                />
              </div>
            )
          })}
        </div>
      )}

      {/* 3C. Live Photo Gallery (non-Bilibili platforms) */}
      {!isBili &&
        Array.isArray(media.live_photo) &&
        media.live_photo.length > 0 && (
          <LivePhotoSection
            livePhotos={media.live_photo}
            platform={platform}
            workTitle={media.title}
            formatScope={imageFormatScope}
            isolatedFormat={isolatedImageFormat}
          />
        )}

      {/* 3D. High-Res Image Gallery (non-Bilibili platforms, including mixed video + image posts) */}
      {!isBili && galleryImages.length > 0 && (
        <ImageGallerySection
          images={galleryImages}
          platform={platform}
          workTitle={media.title}
          formatScope={imageFormatScope}
          isolatedFormat={isolatedImageFormat}
        />
      )}

      {/* 4. Compact Adaptive Statistics Ribbon (zero empty grid columns) */}
      {statEntries.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          {statEntries.map((st) => {
            const Icon = st.icon
            return (
              <div
                key={st.key}
                className="inline-flex items-center gap-2 rounded-[10px] bg-[var(--bg-subtle)] px-3 py-1.5"
              >
                <span className="inline-flex items-center gap-1 text-xs text-[var(--text-muted)]">
                  <Icon className="size-3.25" />
                  <span>{st.label}</span>
                </span>
                <span className="text-[0.88rem] font-bold tracking-tight text-[var(--text-primary)] tabular-nums">
                  {st.value}
                </span>
              </div>
            )
          })}
        </div>
      )}

      {/* 5. Bilibili Online Episode Switcher & Staged Workstation Handoff */}
      {showBilibiliEpisodes && (
        <BilibiliEpisodeCard
          key={episodeCardKey}
          media={media}
          initialEpisodes={bilibiliEpisodes}
          extra={extra}
          rawResponse={effectiveRawResponse}
          sourceUrl={sourceUrl}
          previewOnly={previewOnly}
          onSelectEpisode={handleSelectBilibiliEpisode}
        />
      )}

      {/* 6. Bottom Background Music Strip */}
      {showBgmStrip && (
        <BgmAudioStrip
          music={media.music}
          platform={platform}
          workTitle={media.title}
          hideDownload={isBili}
        />
      )}

      {/* 7. Comments & Comment Media Section */}
      {(Boolean(extra.comment_status) ||
        (Array.isArray(extra.comments) && extra.comments.length > 0)) && (
        <CommentsSection
          extra={extra}
          platform={platform}
          returnRoute={effectiveReturnRoute}
          returnTab={returnTab}
          onReparseAfterAuth={() => {
            void handleTriggerReparse({})
          }}
        />
      )}

      {/* 8. Collapsible Raw JSON 3.0 View */}
      {!hideInlineJsonToggle && jsonOpen && (
        <JsonViewer data={effectiveRawResponse} />
      )}
    </RootContainer>
  )
}

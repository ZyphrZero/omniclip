import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Clock,
  Code2,
  Copy,
  Eye,
  Heart,
  Loader2,
  MessageCircle,
  QrCode,
  Share2,
  ShieldAlert,
  Star,
  UserRoundSearch,
} from 'lucide-react'

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import {
  buildProxyUrl,
  disposeMediaWithin,
  isSafeHttpUrl,
  parseByPlatform,
} from '@/lib/api'
import { useApp } from '@/lib/app-context'
import {
  copyTextToClipboard,
  formatCount,
  formatDuration,
  getBilibiliContentTypeLabel,
  getPlatformLabel,
  getPlatformMeta,
  loadBiliDownloadPrefs,
  showToast,
} from '@/lib/platforms'
import type {
  BilibiliDownloadPrefs,
  MediaData,
  MediaExtra,
  NormalizedBilibiliEpisode,
  StudioTab,
} from '@/lib/types'
import { cn } from '@/lib/utils'
import {
  BilibiliDownloadDrawer,
  BilibiliEpisodeCard,
} from './bilibili-episode-card'
import { CommentsSection } from './comments-section'
import {
  BgmAudioStrip,
  ImageGallerySection,
  LivePhotoSection,
  NeteaseMusicSection,
} from './gallery-and-music-sections'
import { JsonViewer } from './json-viewer'
import {
  buildBilibiliEnginePayloadOptions,
  hasBilibiliDashAudio,
  isBilibiliPayload,
  isDouyinPayload,
  isNeteaseMusicPayload,
  normalizeBilibiliAudioTracks,
  normalizeBilibiliEpisodes,
  normalizeBilibiliVideoStreams,
  normalizeStandardVideoStreams,
  resolveCanonicalBilibiliUrl,
  resolveDouyinAuthorTarget,
  resolveMediaPlatform,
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
  sourceUrl?: string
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
  sourceUrl,
  returnTab,
  onReparseWithParams,
}: MediaResultCardProps) {
  const {
    activeTab,
    biliDownloadConfig,
    navigateToDouyinHome,
    openAuthForPlatform,
  } = useApp()

  const cardRef = useRef<HTMLDivElement | null>(null)

  const [overrideState, setOverrideState] =
    useState<InternalReparseOverride | null>(null)
  const [reparseLoading, setReparseLoading] = useState(false)
  const [failedAvatarSrc, setFailedAvatarSrc] = useState<string | null>(null)
  const [selectedVideoUrl, setSelectedVideoUrl] = useState<string>('')
  const [selectedAudioUrl, setSelectedAudioUrl] = useState<string>('')
  const [biliPrefs, setBiliPrefs] = useState<BilibiliDownloadPrefs>(() =>
    loadBiliDownloadPrefs(),
  )
  const [jsonOpen, setJsonOpen] = useState(false)

  // Automatically discard local override whenever parent passes a new propMedia reference
  const media =
    overrideState && overrideState.baseMedia === propMedia
      ? overrideState.media
      : propMedia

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
  const douyinAuthorTarget = useMemo(
    () => (isDouyin ? resolveDouyinAuthorTarget(media) : ''),
    [isDouyin, media],
  )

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

  const getBiliEngineOptions = useCallback(
    () =>
      buildBilibiliEnginePayloadOptions(
        biliPrefs,
        biliDownloadConfig,
        selectedVideo,
        selectedAudio,
      ),
    [biliDownloadConfig, biliPrefs, selectedAudio, selectedVideo],
  )

  // Unified re-parse dispatcher for Bilibili episodes, quality tiers, and auth unlock callbacks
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

      // Fallback in-card re-parse (e.g. inside Batch / DouyinHome WorkDetailDialog)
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
        if (!res.ok || !res.data || Array.isArray(res.data)) {
          showToast(res.msg || '重新解析失败', 'error')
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
      extra,
      media,
      onReparseEpisode,
      onReparseWithParams,
      platform,
      propMedia,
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
  const extraRec = extra as Record<string, unknown>
  const neteaseSongId =
    typeof extraRec.song_id === 'string' ? extraRec.song_id.trim() : ''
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
        if (!res.ok || !res.data || Array.isArray(res.data)) {
          showToast(res.msg || '切换网易云音质失败', 'error')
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
    [extra.level, neteaseSongId, onReparseWithParams, propMedia, sourceUrl],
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
  const showAvatarImg = Boolean(avatarProxySrc) && failedAvatarSrc !== avatarProxySrc
  const platMeta = getPlatformMeta(platform)

  let mediaTypeLabel = `无水印视频${media.quality ? ` · ${media.quality}` : ''}`
  if (isMusicWork) {
    mediaTypeLabel = `音乐 · ${extra.level_label || extra.level || '高音质'}`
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
    const items: Array<{ key: string; label: string; value: string; icon: typeof Eye }> =
      []
    for (const def of defs) {
      const formatted = formatCount(stats[def.key] as number | null | undefined)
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

  const effectiveReturnTab = returnTab || activeTab

  return (
    <Card
      ref={cardRef}
      className={cn(
        'relative flex flex-col gap-4.5',
        compact
          ? 'border-0 bg-transparent p-0 shadow-none backdrop-blur-none'
          : 'p-5 sm:p-5.5',
      )}
    >
      {reparseLoading && (
        <div className="flex items-center gap-2 rounded-[12px] border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3.5 py-2 text-xs font-medium text-[var(--accent-text)]">
          <Loader2 className="size-3.5 animate-spin" />
          <span>正在切换并重新解析媒体流...</span>
        </div>
      )}

      {/* 1. Author Header + Metadata Badges + Actions */}
      <div className="flex flex-wrap items-center justify-between gap-3.5">
        <div className="flex min-w-0 items-center gap-3">
          {showAvatarImg ? (
            <img
              loading="lazy"
              src={avatarProxySrc}
              alt={authorName}
              onError={() => setFailedAvatarSrc(avatarProxySrc)}
              className="size-12 shrink-0 rounded-full border-2 border-[var(--border-strong)] bg-[var(--bg-elevated)] object-cover"
            />
          ) : (
            <div
              className={cn(
                'flex size-12 shrink-0 items-center justify-center rounded-full text-lg font-bold text-white shadow-sm',
                platMeta?.avatarClass || 'bg-gradient-brand',
              )}
            >
              {authorName.slice(0, 1).toUpperCase()}
            </div>
          )}

          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="m-0 truncate text-[1.02rem] font-bold text-[var(--text-primary)]">
                {authorName}
              </h2>
              {platform && platform !== 'auto' && (
                <Badge platform={platform}>{getPlatformLabel(platform)}</Badge>
              )}
            </div>

            <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-[var(--text-muted)]">
              <Badge variant="accent">{mediaTypeLabel}</Badge>

              {isBili && extra.content_type && (
                <Badge variant="bili">
                  {getBilibiliContentTypeLabel(extra.content_type)}
                </Badge>
              )}

              {isBili && (extra.bvid || extra.ep_id) && (
                <code className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[0.72rem] text-[var(--text-secondary)]">
                  {extra.bvid || `ep${extra.ep_id}`}
                </code>
              )}

              {isBili && (extra.collection?.title || extra.series_title) && (
                <span>
                  所属: {extra.collection?.title || extra.series_title}
                </span>
              )}

              {durationBadgeText && (
                <span className="inline-flex items-center gap-1">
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
          {isDouyin && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => navigateToDouyinHome(douyinAuthorTarget)}
              title="跳转至「抖音主页」批量拉取该作者作品"
            >
              <UserRoundSearch className="size-3.5" />
              <span>作者主页</span>
            </Button>
          )}

          <Button
            type="button"
            variant="subtle"
            size="sm"
            onClick={() => setJsonOpen((prev) => !prev)}
          >
            <Code2 className="size-3.5" />
            <span>
              {jsonOpen ? '收起 3.0 原始 JSON' : '查看 3.0 原始 JSON'}
            </span>
          </Button>
        </div>
      </div>

      {/* 1B. Bilibili VIP / High-Quality Unlock Banner */}
      {isBili && Boolean(extra.is_vip_required) && (
        <Alert variant="warning">
          <div className="flex items-start gap-2.5">
            <ShieldAlert className="mt-0.5 size-4 shrink-0 text-[var(--warning)]" />
            <div>
              <AlertTitle className="text-[0.86rem]">
                需要 B 站登录 / 大会员权限以解锁完整高画质
              </AlertTitle>
              <AlertDescription>
                当前视频包含更高清晰度（如 1080P+ / 4K / HDR / 杜比 / 8K）或大会员专属内容，完成 B
                站扫码登录或配置 Cookie 后可解锁。
              </AlertDescription>
            </div>
          </div>
          <Button
            type="button"
            variant="primary"
            size="xs"
            onClick={() =>
              openAuthForPlatform('bilibili', {
                autoStartQR: true,
                returnTab: effectiveReturnTab,
                onLoginSuccess: () => {
                  void handleTriggerReparse({})
                },
              })
            }
          >
            <QrCode className="size-3.5" />
            <span>前往 B 站扫码登录</span>
          </Button>
        </Alert>
      )}

      {/* 2. Title, Description & Copywriting Tags */}
      {(media.title || media.desc || tags.length > 0) && (
        <div className="rounded-[16px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-4.5 py-4">
          {media.title && (
            <h3 className="m-0 text-[1.06rem] leading-snug font-bold text-[var(--text-primary)]">
              {media.title}
            </h3>
          )}

          {media.desc && media.desc !== media.title && (
            <p
              className={cn(
                'm-0 text-[0.88rem] leading-relaxed whitespace-pre-wrap break-words text-[var(--text-secondary)]',
                media.title && 'mt-1.5',
              )}
            >
              {media.desc}
            </p>
          )}

          {tags.length > 0 && (
            <div className="mt-2.5 flex flex-wrap gap-1.5">
              {tags.map((tag, idx) => {
                const rawTag = String(tag)
                const display = rawTag.startsWith('#') ? rawTag : `#${rawTag}`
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

          {(media.title || media.desc) && (
            <div className="mt-2.5">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={handleCopyCopywriting}
              >
                <Copy className="size-3" />
                <span>复制标题与文案</span>
              </Button>
            </div>
          )}
        </div>
      )}

      {/* 3. Statistics Strip */}
      {statEntries.length > 0 && (
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-5">
          {statEntries.map((st) => {
            const Icon = st.icon
            return (
              <div
                key={st.key}
                className="flex flex-col gap-0.5 rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3.5 py-2.5"
              >
                <span className="inline-flex items-center gap-1 text-[0.72rem] text-[var(--text-muted)]">
                  <Icon className="size-3" />
                  <span>{st.label}</span>
                </span>
                <span className="text-[1.04rem] font-bold tracking-tight text-[var(--text-primary)] tabular-nums">
                  {st.value}
                </span>
              </div>
            )
          })}
        </div>
      )}

      {/* 4A. NetEase Cloud Music Studio */}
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

      {/* 4B. Video Player Stage (Bilibili DASH / Standard Multi-Bitrate) */}
      {!isMusicWork && isSafeHttpUrl(media.url) && (
        <VideoPlayerSection
          media={media}
          extra={extra}
          platform={platform}
          isBili={isBili}
          sourceUrl={sourceUrl}
          returnTab={effectiveReturnTab}
          compact={compact}
          selectedVideo={selectedVideo}
          selectedAudio={selectedAudio}
          videoStreams={videoStreams}
          audioTracks={audioTracks}
          onSelectVideo={(st) => setSelectedVideoUrl(st.url)}
          onSelectAudio={(tr) => setSelectedAudioUrl(tr.url)}
          getBiliEngineOptions={getBiliEngineOptions}
          onTriggerReparse={(opts) => {
            void handleTriggerReparse(opts)
          }}
        />
      )}

      {/* 4C. Bilibili Advanced High-Speed Download Drawer */}
      {isBili && !isMusicWork && isSafeHttpUrl(media.url) && (
        <BilibiliDownloadDrawer
          media={media}
          extra={extra}
          sourceUrl={sourceUrl}
          selectedVideo={selectedVideo}
          selectedAudio={selectedAudio}
          prefs={biliPrefs}
          onPrefsChange={setBiliPrefs}
        />
      )}

      {/* 4D. Bilibili Multi-P / Bangumi / Collection Episode Selector */}
      {showBilibiliEpisodes && (
        <BilibiliEpisodeCard
          key={episodeCardKey}
          initialEpisodes={bilibiliEpisodes}
          extra={extra}
          sourceUrl={sourceUrl}
          selectedVideo={selectedVideo}
          selectedAudio={selectedAudio}
          getBiliEngineOptions={getBiliEngineOptions}
          onSelectEpisode={handleSelectBilibiliEpisode}
        />
      )}

      {/* 4E. Live Photo Gallery */}
      {Array.isArray(media.live_photo) && media.live_photo.length > 0 && (
        <LivePhotoSection
          livePhotos={media.live_photo}
          platform={platform}
          workTitle={media.title}
        />
      )}

      {/* 4F. High-Res Image Gallery */}
      {Array.isArray(media.images) && media.images.length > 0 && (
        <ImageGallerySection
          images={media.images}
          platform={platform}
          workTitle={media.title}
        />
      )}

      {/* 5. Bottom Background Music Strip */}
      {showBgmStrip && (
        <BgmAudioStrip
          music={media.music}
          platform={platform}
          workTitle={media.title}
        />
      )}

      {/* 6. Comments & Comment Media Section */}
      {(Boolean(extra.comment_status) ||
        (Array.isArray(extra.comments) && extra.comments.length > 0)) && (
        <CommentsSection
          extra={extra}
          platform={platform}
          returnTab={effectiveReturnTab}
          onReparseAfterAuth={() => {
            void handleTriggerReparse({})
          }}
        />
      )}

      {/* 7. Collapsible Raw JSON 3.0 View */}
      {jsonOpen && <JsonViewer data={effectiveRawResponse} />}
    </Card>
  )
}

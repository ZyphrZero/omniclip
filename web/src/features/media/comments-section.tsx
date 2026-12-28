import { useMemo, useState } from 'react'
import {
  AlertTriangle,
  KeyRound,
  MessageSquareText,
  ThumbsUp,
  Video,
} from 'lucide-react'

import { QRPlatformLogo } from '@/components/icons/qr-platform-logos'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { buildProxyUrl, isSafeHttpUrl } from '@/lib/api'
import { useApp } from '@/lib/app-context'
import { formatCount, isQRAuthPlatform } from '@/lib/platforms'
import type {
  CommentItem,
  CommentMediaItem,
  MediaExtra,
  StudioRoute,
  StudioTab,
} from '@/lib/types'
import { cn } from '@/lib/utils'

const TRANSPARENT_PIXEL =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'

function CommentUserAvatar({
  avatarUrl,
  userName,
  platform,
}: {
  avatarUrl?: string
  userName: string
  platform: string
}) {
  const [failed, setFailed] = useState(false)
  const valid = isSafeHttpUrl(avatarUrl) && !failed

  if (!valid) {
    return (
      <span className="inline-flex size-6.5 shrink-0 items-center justify-center rounded-full bg-[var(--accent-soft)] text-[0.7rem] font-bold text-[var(--accent-text)]">
        {userName.slice(0, 1).toUpperCase()}
      </span>
    )
  }

  return (
    <img
      loading="lazy"
      alt=""
      src={buildProxyUrl(avatarUrl, { platform, mediaType: 'image' })}
      onError={() => setFailed(true)}
      className="size-6.5 shrink-0 rounded-full object-cover"
    />
  )
}

function CommentMediaThumbnail({
  imgUrl,
  vidUrl,
  platform,
  onOpen,
}: {
  imgUrl: string
  vidUrl: string
  platform: string
  onOpen: () => void
}) {
  const [imgFailed, setImgFailed] = useState(false)
  const hasImg = isSafeHttpUrl(imgUrl)
  const hasVid = isSafeHttpUrl(vidUrl)

  const imgProxySrc = hasImg
    ? buildProxyUrl(imgUrl, { platform, mediaType: 'image' })
    : ''
  const vidDownloadHref = hasVid
    ? buildProxyUrl(vidUrl, {
        platform,
        mediaType: 'video',
        download: true,
      })
    : ''

  return (
    <div className="relative size-[116px] overflow-hidden rounded-[10px] border border-[var(--border-strong)] bg-black">
      {hasImg ? (
        <button
          type="button"
          onClick={onOpen}
          title="点击全屏预览评论配图"
          className="block size-full cursor-zoom-in p-0"
        >
          <img
            loading="lazy"
            alt={imgFailed ? '' : '评论配图'}
            src={imgFailed ? TRANSPARENT_PIXEL : imgProxySrc}
            onError={() => setImgFailed(true)}
            className={cn(
              'size-full object-cover transition-transform duration-200 hover:scale-105',
              imgFailed && 'img-fallback-placeholder',
            )}
          />
        </button>
      ) : hasVid ? (
        <button
          type="button"
          onClick={onOpen}
          title="点击全屏播放评论视频"
          className="flex size-full cursor-zoom-in flex-col items-center justify-center gap-1 bg-slate-900 text-xs text-slate-200"
        >
          <Video className="size-5 text-amber-400" />
          <span>播放实况</span>
        </button>
      ) : null}

      {vidDownloadHref && (
        <a
          href={vidDownloadHref}
          download=""
          onClick={(e) => e.stopPropagation()}
          title="点击下载评论实况动态视频"
          className="absolute top-2 left-2 z-10 inline-flex items-center gap-1 rounded-full border border-white/25 bg-slate-900/75 px-2 py-0.5 text-[0.68rem] font-bold text-white no-underline backdrop-blur-sm transition-colors hover:bg-amber-500 hover:text-slate-950"
        >
          LIVE ↓
        </a>
      )}
    </div>
  )
}

interface CommentCardNodeProps {
  comment: CommentItem
  isSub?: boolean
  platform: string
  mediaById: Map<string, CommentMediaItem>
}

function CommentCardNode({
  comment,
  isSub = false,
  platform,
  mediaById,
}: CommentCardNodeProps) {
  const { openLightbox } = useApp()

  const userName = comment.user_name || '匿名用户'
  const formattedLikes =
    typeof comment.like_count === 'number' && comment.like_count > 0
      ? formatCount(comment.like_count)
      : null

  const resolvedMedia = useMemo(() => {
    if (!Array.isArray(comment.media_ids) || comment.media_ids.length === 0) {
      return []
    }
    const list: Array<{ id: string; imgUrl: string; vidUrl: string }> = []
    for (const mid of comment.media_ids) {
      const mi = mediaById.get(mid)
      if (!mi) continue
      const imgUrl =
        mi.original_url ||
        mi.preview_url ||
        mi.image_candidates?.[0]?.url ||
        ''
      const vidUrl = mi.video_candidates?.[0]?.url || ''
      if (isSafeHttpUrl(imgUrl) || isSafeHttpUrl(vidUrl)) {
        list.push({
          id: mi.id,
          imgUrl: isSafeHttpUrl(imgUrl) ? imgUrl : '',
          vidUrl: isSafeHttpUrl(vidUrl) ? vidUrl : '',
        })
      }
    }
    return list
  }, [comment.media_ids, mediaById])

  const lightboxItems = useMemo(
    () =>
      resolvedMedia.map((m) => ({
        image: m.imgUrl,
        video: m.vidUrl,
      })),
    [resolvedMedia],
  )

  return (
    <div
      className={cn(
        isSub
          ? 'rounded-[8px] py-1.5'
          : 'rounded-[12px] bg-[var(--bg-subtle)] px-3.5 py-3',
      )}
    >
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-[0.84rem] font-semibold text-[var(--text-primary)]">
          <CommentUserAvatar
            avatarUrl={comment.avatar}
            userName={userName}
            platform={platform}
          />
          <span>{userName}</span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 text-[0.73rem] text-[var(--text-muted)]">
          {comment.ip_location && <span>{comment.ip_location}</span>}
          {comment.ip_location && comment.publish_time && <span>·</span>}
          {comment.publish_time && <span>{comment.publish_time}</span>}
          {formattedLikes && (
            <span className="ml-1 inline-flex items-center gap-1 text-[var(--text-secondary)]">
              <ThumbsUp className="size-3" />
              <span>{formattedLikes}</span>
            </span>
          )}
        </div>
      </div>

      {comment.content && (
        <p className="m-0 text-[0.87rem] leading-relaxed whitespace-pre-wrap break-words text-[var(--text-primary)]">
          {comment.content}
        </p>
      )}

      {resolvedMedia.length > 0 && (
        <div className="mt-2.5 flex flex-wrap gap-2.5">
          {resolvedMedia.map((m, idx) => (
            <CommentMediaThumbnail
              key={`cmedia-${m.id}-${idx}`}
              imgUrl={m.imgUrl}
              vidUrl={m.vidUrl}
              platform={platform}
              onOpen={() => openLightbox(lightboxItems, idx, platform)}
            />
          ))}
        </div>
      )}

      {!isSub &&
        Array.isArray(comment.sub_comments) &&
        comment.sub_comments.length > 0 && (
          <div className="mt-2.5 flex flex-col gap-2 border-l-2 border-[var(--accent-border)] pl-3.5">
            {comment.sub_comments.map((sub, subIdx) => {
              const subRec = sub as Record<string, unknown>
              const subKey = String(
                subRec.comment_id ?? sub.id ?? `sub-${subIdx}`,
              )
              return (
                <CommentCardNode
                  key={subKey}
                  comment={sub}
                  isSub={true}
                  platform={platform}
                  mediaById={mediaById}
                />
              )
            })}
          </div>
        )}
    </div>
  )
}

export interface CommentsSectionProps {
  extra: MediaExtra
  platform: string
  returnRoute?: StudioRoute
  returnTab?: StudioTab
  onReparseAfterAuth?: () => void
}

export function CommentsSection({
  extra,
  platform,
  returnRoute,
  returnTab,
  onReparseAfterAuth,
}: CommentsSectionProps) {
  const { openAuthForPlatform, openCredentialsSettings, route } = useApp()
  const [onlyWithMedia, setOnlyWithMedia] = useState(false)

  const status = extra.comment_status
  const comments = useMemo(
    () => (Array.isArray(extra.comments) ? extra.comments : []),
    [extra.comments],
  )

  const mediaById = useMemo(() => {
    const map = new Map<string, CommentMediaItem>()
    if (Array.isArray(extra.media_items)) {
      for (const item of extra.media_items) {
        if (item && item.id) {
          map.set(item.id, item)
        }
      }
    }
    return map
  }, [extra.media_items])

  const filteredComments = useMemo(() => {
    if (!onlyWithMedia) return comments
    const hasValidMedia = (c: CommentItem): boolean => {
      if (
        Array.isArray(c.media_ids) &&
        c.media_ids.some((id) => mediaById.has(id))
      ) {
        return true
      }
      if (Array.isArray(c.sub_comments)) {
        return c.sub_comments.some(
          (sub) =>
            Array.isArray(sub.media_ids) &&
            sub.media_ids.some((id) => mediaById.has(id)),
        )
      }
      return false
    }
    return comments.filter(hasValidMedia)
  }, [comments, mediaById, onlyWithMedia])

  if (!status && comments.length === 0) return null

  const mediaSummaryParts: string[] = []
  if (status?.picture_count) {
    mediaSummaryParts.push(`${status.picture_count} 张评论图`)
  }
  if (status?.live_photo_count) {
    mediaSummaryParts.push(`${status.live_photo_count} 组评论实况`)
  }

  const handleGoAuth = () => {
    if (isQRAuthPlatform(platform)) {
      openAuthForPlatform(platform, {
        autoStartQR: true,
        returnRoute: returnRoute || route,
        returnTab,
        onLoginSuccess: onReparseAfterAuth,
      })
    } else {
      openCredentialsSettings(platform)
    }
  }

  return (
    <section className="flex flex-col gap-3.5 border-t border-[var(--border-subtle)] pt-4.5">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <MessageSquareText className="size-4 text-emerald-400" />
          <strong className="text-[0.92rem] text-[var(--text-primary)]">
            评论与评论区媒体 ({comments.length} 条一级评论
            {mediaSummaryParts.length > 0
              ? ` · ${mediaSummaryParts.join(' / ')}`
              : ''}
            )
          </strong>
          {status?.source && (
            <Badge variant="neutral">来源: {status.source}</Badge>
          )}
        </div>

        <label className="inline-flex h-8 cursor-pointer items-center gap-2 rounded-[9px] border border-[var(--border-strong)] bg-[var(--bg-input)] px-3 text-xs text-[var(--text-secondary)] transition-colors hover:border-[var(--accent-border)]">
          <Checkbox
            checked={onlyWithMedia}
            onCheckedChange={(checked) => setOnlyWithMedia(Boolean(checked))}
          />
          <span>仅看带图 / 实况评论</span>
        </label>
      </div>

      {status?.error_reason && (
        <Alert variant="warning">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-[var(--warning)]" />
            <div>
              <AlertTitle className="text-xs">评论提取提示</AlertTitle>
              <AlertDescription>{status.error_reason}</AlertDescription>
            </div>
          </div>
          <Button
            type="button"
            variant="primary"
            size="xs"
            onClick={handleGoAuth}
          >
            {isQRAuthPlatform(platform) ? (
              <QRPlatformLogo
                platform={platform}
                size="xs"
                className="size-4 rounded-[4.5px]"
              />
            ) : (
              <KeyRound className="size-3.5" />
            )}
            <span>
              {isQRAuthPlatform(platform) ? '前往扫码登录' : '配置平台 Cookie'}
            </span>
          </Button>
        </Alert>
      )}

      <div className="flex max-h-[640px] flex-col gap-2.5 overflow-y-auto pr-1">
        {filteredComments.length === 0 ? (
          <p className="my-2 text-sm text-[var(--text-muted)]">
            {onlyWithMedia
              ? '当前评论列表中暂无带图片或实况的评论'
              : '暂无评论数据'}
          </p>
        ) : (
          filteredComments.map((cmt, idx) => {
            const cmtRec = cmt as Record<string, unknown>
            const cmtKey = String(cmtRec.comment_id ?? cmt.id ?? `cmt-${idx}`)
            return (
              <CommentCardNode
                key={cmtKey}
                comment={cmt}
                isSub={false}
                platform={platform}
                mediaById={mediaById}
              />
            )
          })
        )}
      </div>
    </section>
  )
}

import { useEffect, useRef, useState } from 'react'
import {
  AlertCircle,
  ChevronDown,
  Download,
  FileText,
  Pause,
  Play,
  RotateCcw,
  Trash2,
} from 'lucide-react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'
import { Progress } from '@/components/ui/progress'
import {
  buildBilibiliDownloadFileUrl,
  buildProxyUrl,
  isSafeHttpUrl,
} from '@/lib/api'
import {
  formatBytes,
  formatEta,
  formatSpeed,
  getBilibiliContentTypeLabel,
} from '@/lib/platforms'
import type {
  BilibiliDownloadAssetFile,
  BilibiliDownloadMuxer,
  BilibiliDownloadStage,
  BilibiliDownloadStatus,
  BilibiliDownloadTask,
} from '@/lib/types'
import { cn } from '@/lib/utils'

export const ACTIVE_DOWNLOAD_STATUSES = new Set<string>([
  'queued',
  'resolving',
  'downloading',
  'merging',
  'assets',
])

export function isActiveDownloadStatus(status?: string | null): boolean {
  return ACTIVE_DOWNLOAD_STATUSES.has(String(status || '').toLowerCase())
}

const ASSET_KIND_LABELS: Record<string, string> = {
  cover: '封面',
  subtitle: '字幕',
  subtitles: '字幕',
  danmaku: '弹幕',
  chapter: '章节',
  chapters: '章节',
  metadata: '元数据',
  nfo: 'NFO',
  json: 'JSON',
}

const MODE_LABELS: Record<string, string> = {
  video_audio: '音视频合并',
  video_only: '仅视频',
  audio_only: '仅音频',
}

export interface TaskStatusPresentation {
  text: string
  variant: 'neutral' | 'accent' | 'warn' | 'success' | 'danger'
  active: boolean
}

export function formatTaskStatus(
  status?: BilibiliDownloadStatus | string | null,
  stage?: BilibiliDownloadStage | string | null,
): TaskStatusPresentation {
  const st = String(status || '').toLowerCase()
  const sg = String(stage || '').toLowerCase()

  switch (st) {
    case 'queued':
      return { text: '排队中', variant: 'neutral', active: true }
    case 'resolving':
      return { text: '解析流地址', variant: 'accent', active: true }
    case 'downloading':
      if (sg === 'audio') {
        return { text: '下载音频轨', variant: 'accent', active: true }
      }
      if (sg === 'video') {
        return { text: '下载视频轨', variant: 'accent', active: true }
      }
      return { text: '多线程下载中', variant: 'accent', active: true }
    case 'merging':
      return { text: '混流封装中', variant: 'accent', active: true }
    case 'assets':
      return { text: '处理附加资源', variant: 'accent', active: true }
    case 'paused':
      return { text: '已暂停', variant: 'warn', active: false }
    case 'completed':
      return { text: '已完成', variant: 'success', active: false }
    case 'failed':
      return { text: '失败', variant: 'danger', active: false }
    default:
      return { text: st || '未知', variant: 'neutral', active: false }
  }
}

export function getAssetKindLabel(kind?: string | null): string {
  const key = String(kind || '').toLowerCase()
  return ASSET_KIND_LABELS[key] || (kind ? String(kind) : '附加文件')
}

export function getMuxerLabel(muxer?: BilibiliDownloadMuxer | string | null): string {
  const m = String(muxer || '').toLowerCase()
  if (m === 'ffmpeg') return 'FFmpeg'
  if (m === 'fmp4') return '纯 Go fMP4'
  if (m === 'direct') return '原流直出'
  return muxer ? String(muxer) : ''
}

export interface BilibiliTaskCardProps {
  task: BilibiliDownloadTask
  isBusy: boolean
  isConfirmingDelete: boolean
  warningsExpanded: boolean
  onToggleWarnings: (taskId: string, open: boolean) => void
  onPause: (taskId: string) => void
  onResumeOrRetry: (taskId: string) => void
  onRequestDeleteConfirm: (taskId: string) => void
  onCancelDeleteConfirm: (taskId: string) => void
  onConfirmDelete: (taskId: string, deleteFiles: boolean) => void
}

export function BilibiliTaskCard({
  task,
  isBusy,
  isConfirmingDelete,
  warningsExpanded,
  onToggleWarnings,
  onPause,
  onResumeOrRetry,
  onRequestDeleteConfirm,
  onCancelDeleteConfirm,
  onConfirmDelete,
}: BilibiliTaskCardProps) {
  const [failedCoverUrl, setFailedCoverUrl] = useState('')
  const delRecordBtnRef = useRef<HTMLButtonElement | null>(null)
  const deleteTriggerBtnRef = useRef<HTMLButtonElement | null>(null)
  const wasConfirmingRef = useRef(false)

  useEffect(() => {
    if (isConfirmingDelete && !wasConfirmingRef.current) {
      delRecordBtnRef.current?.focus({ preventScroll: true })
    }
    wasConfirmingRef.current = isConfirmingDelete
  }, [isConfirmingDelete])

  const statusLower = String(task.status || 'queued').toLowerCase()
  const statusInfo = formatTaskStatus(task.status, task.stage)
  const isCompleted = statusLower === 'completed'
  const isPaused = statusLower === 'paused'
  const isFailed = statusLower === 'failed'

  const proxyCoverSrc = isSafeHttpUrl(task.cover_url)
    ? buildProxyUrl(task.cover_url, {
        platform: 'bilibili',
        mediaType: 'image',
      })
    : ''
  const showCoverImg =
    Boolean(proxyCoverSrc) && failedCoverUrl !== proxyCoverSrc
  const contentTypeLabel = task.content_type
    ? getBilibiliContentTypeLabel(task.content_type)
    : ''

  const title = task.title || task.url || `任务 ${task.id}`

  // Subtitle meta parts
  const metaParts: string[] = []
  if (task.part && task.part !== task.title) {
    metaParts.push(task.page > 0 ? `P${task.page} · ${task.part}` : task.part)
  } else if (task.total_pages > 1 && task.page > 0) {
    metaParts.push(`P${task.page} / ${task.total_pages}`)
  }
  if (task.author) metaParts.push(`UP: ${task.author}`)
  if (task.bvid) metaParts.push(task.bvid)
  else if (task.ep_id) metaParts.push(`ep${task.ep_id}`)
  else if (task.aid) metaParts.push(`av${task.aid}`)
  const subtitle = metaParts.join(' · ')

  // Specification badges
  const specBadges: Array<{
    key: string
    text: string
    variant: 'accent' | 'neutral'
  }> = []
  if (task.quality) {
    specBadges.push({
      key: `q:${task.quality}`,
      text: task.quality,
      variant: 'accent',
    })
  } else if (task.qn > 0) {
    specBadges.push({
      key: `qn:${task.qn}`,
      text: `qn=${task.qn}`,
      variant: 'accent',
    })
  }
  if (task.codec) {
    const codecText = String(task.codec).toUpperCase()
    specBadges.push({
      key: `codec:${codecText}`,
      text: codecText,
      variant: 'neutral',
    })
  }

  const modeLabel = MODE_LABELS[task.mode] || task.mode || ''
  const fmtLabel =
    task.mode === 'audio_only'
      ? task.audio_format === 'mp3'
        ? 'MP3'
        : '原音轨'
      : task.container
        ? String(task.container).toUpperCase()
        : ''
  if (modeLabel || fmtLabel) {
    const mfText = [modeLabel, fmtLabel].filter(Boolean).join(' · ')
    specBadges.push({ key: `mf:${mfText}`, text: mfText, variant: 'neutral' })
  }

  const muxerLabel = getMuxerLabel(task.muxer)
  if (muxerLabel) {
    specBadges.push({
      key: `mux:${muxerLabel}`,
      text: muxerLabel,
      variant: 'neutral',
    })
  }
  if (task.threads > 0) {
    specBadges.push({
      key: `th:${task.threads}`,
      text: `${task.threads} 线程`,
      variant: 'neutral',
    })
  }
  if (task.speed_limit_kb > 0) {
    specBadges.push({
      key: `spd:${task.speed_limit_kb}`,
      text: `限速 ${task.speed_limit_kb} KB/s`,
      variant: 'neutral',
    })
  }
  if (task.cdn_host) {
    specBadges.push({
      key: `cdn:${task.cdn_host}`,
      text: `CDN: ${task.cdn_host}`,
      variant: 'neutral',
    })
  }

  // Progress & telemetry
  let pct = Number(task.progress)
  if (!Number.isFinite(pct) || pct < 0) pct = 0
  if (isCompleted) pct = 100
  if (pct > 100) pct = 100
  const pctFixed = pct.toFixed(1)

  const progressStatus: 'default' | 'completed' | 'paused' | 'failed' =
    isCompleted
      ? 'completed'
      : isPaused
        ? 'paused'
        : isFailed
          ? 'failed'
          : 'default'

  let sizeText = '--'
  if (isCompleted && task.output_size > 0) {
    sizeText = `成品大小 ${formatBytes(task.output_size)}`
  } else if (task.total_bytes > 0) {
    sizeText = `${formatBytes(task.downloaded_bytes || 0)} / ${formatBytes(task.total_bytes)}`
  } else if (task.downloaded_bytes > 0) {
    sizeText = `已下载 ${formatBytes(task.downloaded_bytes)}`
  } else if (statusInfo.active) {
    sizeText = '准备传输...'
  }

  const showSpeed = statusInfo.active && Number(task.speed_bytes_per_sec) > 0
  const showEta = statusInfo.active && Number(task.eta_seconds) > 0
  const showFile = Boolean(task.output_file && isCompleted)
  const timestamp = task.completed_at || task.updated_at || task.created_at
  const showTime = Boolean(timestamp && !statusInfo.active)

  const warnings = Array.isArray(task.warnings)
    ? task.warnings.filter(Boolean)
    : []

  // Deduplicate assets by `kind:name`
  const uniqueAssets: Array<{ key: string; asset: BilibiliDownloadAssetFile }> =
    []
  const seenAssetKeys = new Set<string>()
  if (Array.isArray(task.assets)) {
    for (const a of task.assets) {
      if (!a || !a.name) continue
      const key = `${a.kind || ''}:${a.name}`
      if (seenAssetKeys.has(key)) continue
      seenAssetKeys.add(key)
      uniqueAssets.push({ key, asset: a })
    }
  }

  const canDownloadMain = isCompleted && Boolean(task.file_ready)
  const canResumeOrRetry = isPaused || isFailed

  return (
    <Card
      data-task-id={task.id}
      className={cn(
        'grid grid-cols-1 gap-4 p-4 transition-colors md:grid-cols-[164px_minmax(0,1fr)]',
        isFailed && 'border-[var(--danger-border)]',
        isCompleted && 'border-[var(--success-border)]',
      )}
    >
      {/* 1. Proxied Cover Column */}
      <div className="relative aspect-[16/10] w-full self-start overflow-hidden rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] sm:max-w-[240px] md:max-w-none">
        {showCoverImg ? (
          <img
            src={proxyCoverSrc}
            alt=""
            loading="lazy"
            onError={() => setFailedCoverUrl(proxyCoverSrc)}
            className="block size-full object-cover"
          />
        ) : (
          <div className="plat-avatar-bilibili flex size-full items-center justify-center text-[1.8rem] font-extrabold text-white">
            B
          </div>
        )}

        {contentTypeLabel && (
          <span className="absolute top-1.75 left-1.75 rounded-full border border-white/18 bg-slate-900/72 px-1.75 py-0.5 text-[0.67rem] font-bold text-white">
            {contentTypeLabel}
          </span>
        )}
      </div>

      {/* 2. Main Task Content Column */}
      <div className="flex min-w-0 flex-col gap-2.5">
        {/* Header Row */}
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <h3
              title={title}
              className="m-0 line-clamp-2 text-[0.96rem] leading-snug font-bold text-[var(--text-primary)]"
            >
              {title}
            </h3>
            {subtitle && (
              <div className="mt-0.75 truncate text-xs text-[var(--text-muted)]">
                {subtitle}
              </div>
            )}
          </div>

          <Badge
            variant={statusInfo.variant}
            className={cn(statusInfo.active && 'is-live-pill')}
          >
            {statusInfo.text}
          </Badge>
        </div>

        {/* Spec Badges */}
        {specBadges.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            {specBadges.map((b) => (
              <Badge
                key={b.key}
                variant={b.variant}
                className="px-2 py-0.5 text-[0.71rem]"
              >
                {b.text}
              </Badge>
            ))}
          </div>
        )}

        {/* Striped Progress & Live Telemetry */}
        <div className="flex flex-col gap-1.5">
          <Progress
            value={pct}
            striped={statusInfo.active}
            status={progressStatus}
            aria-label={`${title} 下载进度`}
            className="h-2.25"
          />

          <div className="flex flex-wrap items-center justify-between gap-x-3.5 gap-y-1 text-[0.77rem] text-[var(--text-secondary)] tabular-nums">
            <div className="flex min-w-0 flex-wrap items-center gap-2.5">
              <strong className="font-bold text-[var(--text-primary)]">
                {pctFixed}%
              </strong>
              <span>{sizeText}</span>
            </div>

            <div className="flex min-w-0 flex-wrap items-center gap-2.5">
              {showSpeed && (
                <span className="font-semibold text-[var(--accent-text)]">
                  {formatSpeed(task.speed_bytes_per_sec)}
                </span>
              )}
              {showEta && <span>剩余 {formatEta(task.eta_seconds)}</span>}
              {showFile && (
                <span
                  title={task.output_file}
                  className="max-w-full truncate text-[var(--text-muted)] sm:max-w-[340px]"
                >
                  {task.output_file}
                </span>
              )}
              {showTime && <span>{timestamp}</span>}
            </div>
          </div>
        </div>

        {/* Error Callout */}
        {task.error && (
          <div className="flex items-start gap-1.75 rounded-[9px] border border-[var(--danger-border)] bg-[var(--danger-soft)] px-2.75 py-2 text-[0.79rem] break-words text-[var(--danger)]">
            <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
            <span>{task.error}</span>
          </div>
        )}

        {/* Collapsible Warnings (open state preserved across 1.5s polls) */}
        {warnings.length > 0 && (
          <Collapsible
            open={warningsExpanded}
            onOpenChange={(open) => onToggleWarnings(task.id, open)}
            className="rounded-[9px] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-2.75 py-1.75 text-[0.78rem] text-[var(--text-primary)]"
          >
            <CollapsibleTrigger className="flex w-full cursor-pointer items-center justify-between gap-2 text-left font-semibold text-[var(--warning)] outline-none">
              <span>
                ⚠ 查看 {warnings.length} 条运行提示 / 降级警告
              </span>
              <ChevronDown
                className={cn(
                  'size-3.5 shrink-0 transition-transform duration-150',
                  warningsExpanded && 'rotate-180',
                )}
              />
            </CollapsibleTrigger>
            <CollapsibleContent>
              <ul className="mt-1.5 mb-0.5 list-disc space-y-0.75 pl-4.5 text-[var(--text-secondary)]">
                {warnings.map((w) => (
                  <li key={w} className="break-words">
                    {w}
                  </li>
                ))}
              </ul>
            </CollapsibleContent>
          </Collapsible>
        )}

        {/* Extra Asset Download Links */}
        {uniqueAssets.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-semibold text-[var(--text-muted)]">
              附加资源:
            </span>
            {uniqueAssets.map(({ key, asset }) => {
              const href = buildBilibiliDownloadFileUrl(task.id, asset.name)
              const sizeStr =
                asset.size > 0 ? ` (${formatBytes(asset.size)})` : ''
              const chipText = `${getAssetKindLabel(asset.kind)} · ${asset.name}${sizeStr}`
              return (
                <a
                  key={key}
                  href={href}
                  download=""
                  title={`下载 ${asset.name}`}
                  className="inline-flex max-w-[280px] items-center gap-1.25 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2.25 py-0.75 text-xs text-[var(--accent-text)] no-underline transition-colors hover:border-[var(--accent-border)] hover:bg-[var(--accent-soft)]"
                >
                  <FileText className="size-3 shrink-0" />
                  <span className="truncate">{chipText}</span>
                </a>
              )
            })}
          </div>
        )}

        {/* Action Buttons Row */}
        <div className="flex flex-wrap items-center gap-2 pt-1">
          {statusInfo.active && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={isBusy}
              onClick={() => onPause(task.id)}
            >
              <Pause className="size-3.5" />
              <span>暂停</span>
            </Button>
          )}

          {canResumeOrRetry && (
            <Button
              type="button"
              variant="primary"
              size="sm"
              disabled={isBusy}
              onClick={() => onResumeOrRetry(task.id)}
            >
              {isFailed ? (
                <RotateCcw className="size-3.5" />
              ) : (
                <Play className="size-3.5" />
              )}
              <span>{isFailed ? '重试' : '恢复下载'}</span>
            </Button>
          )}

          {canDownloadMain && (
            <Button asChild variant="primary" size="sm">
              <a href={buildBilibiliDownloadFileUrl(task.id)} download="">
                <Download className="size-3.5" />
                <span>下载成品</span>
              </a>
            </Button>
          )}

          {!isConfirmingDelete ? (
            <Button
              ref={deleteTriggerBtnRef}
              type="button"
              variant="destructive-ghost"
              size="sm"
              disabled={isBusy}
              onClick={() => onRequestDeleteConfirm(task.id)}
            >
              <Trash2 className="size-3.5" />
              <span>删除</span>
            </Button>
          ) : (
            <div className="inline-flex flex-wrap items-center gap-1.5 rounded-[9px] border border-[var(--danger-border)] bg-[var(--danger-soft)] px-2 py-1">
              <Button
                ref={delRecordBtnRef}
                type="button"
                variant="secondary"
                size="xs"
                disabled={isBusy}
                onClick={() => onConfirmDelete(task.id, false)}
              >
                仅删记录
              </Button>
              <Button
                type="button"
                variant="destructive-ghost"
                size="xs"
                disabled={isBusy}
                onClick={() => onConfirmDelete(task.id, true)}
              >
                删除并清文件
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                disabled={isBusy}
                onClick={() => {
                  onCancelDeleteConfirm(task.id)
                  requestAnimationFrame(() => {
                    deleteTriggerBtnRef.current?.focus({ preventScroll: true })
                  })
                }}
              >
                取消
              </Button>
            </div>
          )}
        </div>
      </div>
    </Card>
  )
}

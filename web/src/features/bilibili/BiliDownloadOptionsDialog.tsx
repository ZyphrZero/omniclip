import { useMemo, useRef, useState, type FormEvent } from 'react'
import {
  AlertTriangle,
  Film,
  FolderCog,
  Lock,
  Music2,
  RotateCcw,
  Sliders,
  Sparkles,
  Subtitles,
} from 'lucide-react'

import { QRPlatformLogo } from '@/components/icons/qr-platform-logos'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { submitBilibiliDownloadChunked } from '@/lib/api'
import { useApp } from '@/lib/app-context'
import {
  DEFAULT_BILI_DOWNLOAD_CONFIG,
  DEFAULT_BILI_FILENAME_TEMPLATE,
  FILENAME_TEMPLATE_TOKENS,
  renderBiliFilenamePreview,
  showToast,
} from '@/lib/platforms'
import type {
  BilibiliDanmakuFormat,
  BilibiliDownloadAudioFormat,
  BilibiliDownloadContainer,
  BilibiliDownloadExtras,
  BilibiliDownloadMode,
  BilibiliMetadataFormat,
  BilibiliSubtitleFormat,
  CreateBilibiliDownloadPayload,
} from '@/lib/types'
import { cn } from '@/lib/utils'

import {
  buildAudioTrackOptions,
  buildMergedQualityOptions,
  buildTemplateSampleFromEpisode,
  formatTotalDurationHMS,
  updateBiliPrefsStore,
  useBiliPrefs,
  type ParsedEpisodeRow,
  type ParsedWorkGroup,
} from './bili-helpers'

export interface BiliDownloadOptionsDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  selectedEpisodes: readonly ParsedEpisodeRow[]
  workGroups: readonly ParsedWorkGroup[]
  onEnqueuedSuccess: () => Promise<void>
}

interface InnerConfiguratorFormProps {
  selectedEpisodes: readonly ParsedEpisodeRow[]
  workGroups: readonly ParsedWorkGroup[]
  onCancel: () => void
  onEnqueuedSuccess: () => Promise<void>
}

const CODEC_CHOICES = [
  { value: 'auto', payloadValue: '', label: '自动最优 (推荐)' },
  { value: 'h264', payloadValue: 'h264', label: 'AVC / H.264 (兼容性最佳)' },
  { value: 'h265', payloadValue: 'h265', label: 'HEVC / H.265 (高压缩比)' },
  { value: 'av1', payloadValue: 'av1', label: 'AV1 (新一代高画质)' },
] as const

const MODE_CHOICES: ReadonlyArray<{
  value: BilibiliDownloadMode
  label: string
  hint: string
}> = [
  { value: 'video_audio', label: '音视频合并', hint: '完整有声视频' },
  { value: 'video_only', label: '仅视频轨', hint: '纯净无声画面' },
  { value: 'audio_only', label: '仅音频轨', hint: '单独提取音轨' },
]

function InnerConfiguratorForm({
  selectedEpisodes,
  workGroups,
  onCancel,
  onEnqueuedSuccess,
}: InnerConfiguratorFormProps) {
  const {
    biliDownloadConfig,
    biliDownloadEnabled,
    openAuthForPlatform,
    openBilibiliActiveQueueView,
  } = useApp()

  const savedPrefs = useBiliPrefs()
  const maxThreads = biliDownloadConfig.max_threads || 10
  const defaultThreads = biliDownloadConfig.default_threads || 4

  // Relevant work groups for the selected episodes
  const activeGroups = useMemo(() => {
    const groupIdSet = new Set(selectedEpisodes.map((ep) => ep.groupId))
    const matched = workGroups.filter((g) => groupIdSet.has(g.id))
    return matched.length > 0 ? matched : workGroups
  }, [selectedEpisodes, workGroups])

  const qualityOptions = useMemo(
    () => buildMergedQualityOptions(activeGroups),
    [activeGroups],
  )
  const audioOptions = useMemo(
    () => buildAudioTrackOptions(activeGroups),
    [activeGroups],
  )

  const availableCodecSet = useMemo(() => {
    const set = new Set<string>()
    for (const g of activeGroups) {
      for (const c of g.availableCodecs) {
        if (c) set.add(c.toLowerCase())
      }
      for (const q of g.availableQualities) {
        for (const c of q.codecs || []) {
          if (c) set.add(c.toLowerCase())
        }
      }
    }
    return set
  }, [activeGroups])

  // Form state initialized from `localStorage["sv_studio_bili_dl_prefs_v1"]`
  const [selectedQn, setSelectedQn] = useState<number>(0) // 0 = auto highest unlocked
  const [codecChoice, setCodecChoice] = useState<string>('auto')
  const [mode, setMode] = useState<BilibiliDownloadMode>(savedPrefs.mode)
  const [audioId, setAudioId] = useState<number>(0) // 0 = auto highest audio
  const [container, setContainer] = useState<BilibiliDownloadContainer>(
    savedPrefs.container,
  )
  const [audioFormat, setAudioFormat] = useState<BilibiliDownloadAudioFormat>(
    savedPrefs.audio_format,
  )
  const [extras, setExtras] = useState<BilibiliDownloadExtras>(() => ({
    ...savedPrefs.extras,
  }))
  const [filenameTemplate, setFilenameTemplate] = useState<string>(
    savedPrefs.filename_template || '',
  )
  const [threads, setThreads] = useState<number>(() =>
    savedPrefs.threads >= 1
      ? Math.min(maxThreads, Math.max(1, Math.round(savedPrefs.threads)))
      : defaultThreads,
  )
  const [speedLimitKb, setSpeedLimitKb] = useState<number>(() =>
    savedPrefs.speed_limit_kb > 0
      ? Math.round(savedPrefs.speed_limit_kb)
      : Number(biliDownloadConfig.speed_limit_kb) || 0,
  )
  const [cdnMirrorFallback, setCdnMirrorFallback] = useState<boolean>(
    savedPrefs.cdn_mirror_fallback !== false,
  )
  const [saveAsDefault, setSaveAsDefault] = useState<boolean>(true)
  const [submitting, setSubmitting] = useState<boolean>(false)

  const templateInputRef = useRef<HTMLInputElement | null>(null)

  const selectedQualityObj = useMemo(
    () =>
      selectedQn > 0
        ? qualityOptions.find((q) => q.qn === selectedQn) || null
        : null,
    [qualityOptions, selectedQn],
  )

  const firstEpisode = selectedEpisodes[0]
  const firstEpisodeGroup = useMemo(
    () =>
      firstEpisode
        ? workGroups.find((g) => g.id === firstEpisode.groupId)
        : workGroups[0],
    [firstEpisode, workGroups],
  )

  const effectiveCodecPayload = codecChoice === 'auto' ? '' : codecChoice

  const previewExtension = useMemo(() => {
    if (mode === 'audio_only') {
      return audioFormat === 'mp3' ? '.mp3' : '.m4a'
    }
    return container === 'mkv' ? '.mkv' : '.mp4'
  }, [audioFormat, container, mode])

  const liveFilenamePreview = useMemo(() => {
    const highestUnlocked = qualityOptions.find((q) => q.unlocked)
    const sampleQualityLabel =
      selectedQualityObj?.label ||
      highestUnlocked?.label ||
      '1080P 高清'
    const sampleVars = buildTemplateSampleFromEpisode(
      firstEpisode,
      firstEpisodeGroup,
      sampleQualityLabel,
      effectiveCodecPayload || 'h264',
    )
    const activeTemplate =
      filenameTemplate.trim() ||
      biliDownloadConfig.default_filename_template ||
      DEFAULT_BILI_FILENAME_TEMPLATE
    return `${renderBiliFilenamePreview(activeTemplate, sampleVars)}${previewExtension}`
  }, [
    biliDownloadConfig.default_filename_template,
    effectiveCodecPayload,
    filenameTemplate,
    firstEpisode,
    firstEpisodeGroup,
    previewExtension,
    qualityOptions,
    selectedQualityObj,
  ])

  const totalSelectedDuration = useMemo(
    () =>
      selectedEpisodes.reduce(
        (sum, ep) => sum + (Number(ep.durationSec) || 0),
        0,
      ),
    [selectedEpisodes],
  )

  const needsFfmpegWarning =
    !biliDownloadConfig.ffmpeg_available &&
    ((mode !== 'audio_only' && container === 'mkv') ||
      (mode === 'audio_only' && audioFormat === 'mp3') ||
      extras.embed_cover)

  const handleInsertToken = (token: string) => {
    const el = templateInputRef.current
    const current =
      filenameTemplate ||
      biliDownloadConfig.default_filename_template ||
      DEFAULT_BILI_FILENAME_TEMPLATE
    if (!el) {
      setFilenameTemplate(`${current}${token}`)
      return
    }
    const start = el.selectionStart ?? current.length
    const end = el.selectionEnd ?? current.length
    const next = `${current.slice(0, start)}${token}${current.slice(end)}`
    setFilenameTemplate(next)
    const nextCursor = start + token.length
    requestAnimationFrame(() => {
      el.focus()
      el.setSelectionRange(nextCursor, nextCursor)
    })
  }

  const handleUnlockLogin = () => {
    onCancel()
    openAuthForPlatform('bilibili', {
      returnRoute: { view: 'bili', sub: 'parser' },
      autoStartQR: true,
    })
  }

  const handleConfirmEnqueue = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (submitting || selectedEpisodes.length === 0) return

    if (!biliDownloadEnabled) {
      showToast(
        '服务端已禁用 B 站本地落盘高速下载（BILIBILI_DOWNLOAD_DIR=off）',
        'error',
      )
      return
    }

    // Deduplicate canonical episode URLs while preserving user selection order
    const urls: string[] = []
    const seenUrls = new Set<string>()
    for (const ep of selectedEpisodes) {
      const u = ep.canonicalUrl.trim()
      if (!u || seenUrls.has(u)) continue
      seenUrls.add(u)
      urls.push(u)
    }

    if (urls.length === 0) {
      showToast('所选分集缺少可解析的规范化链接', 'error')
      return
    }

    if (saveAsDefault) {
      updateBiliPrefsStore({
        mode,
        container,
        audio_format: audioFormat,
        threads,
        speed_limit_kb: speedLimitKb,
        filename_template: filenameTemplate.trim(),
        cdn_mirror_fallback: cdnMirrorFallback,
        extras,
      })
    }

    const payload: CreateBilibiliDownloadPayload = {
      mode,
      container,
      audio_format: audioFormat,
      threads,
      speed_limit_kb: speedLimitKb,
      cdn_mirror_fallback: cdnMirrorFallback,
      extras: { ...extras },
    }

    if (urls.length === 1) {
      payload.url = urls[0]
    } else {
      payload.urls = urls
    }

    if (selectedQualityObj) {
      payload.qn = selectedQualityObj.qn
      if (selectedQualityObj.slug) {
        payload.quality = selectedQualityObj.slug
      }
    }

    if (effectiveCodecPayload) {
      payload.codec = effectiveCodecPayload
    }

    if (mode !== 'video_only' && audioId > 0) {
      payload.audio_id = audioId
    }

    if (filenameTemplate.trim()) {
      payload.filename_template = filenameTemplate.trim()
    }

    setSubmitting(true)
    try {
      const outcome = await submitBilibiliDownloadChunked(payload)
      if (!outcome.ok && !outcome.partial) {
        showToast(outcome.msg || '提交 B 站高速下载队列失败', 'error')
        return
      }

      if (outcome.partial) {
        showToast(
          `已加入 ${outcome.tasks.length} 项任务，其余批次失败：${outcome.msg}`,
          'error',
        )
      } else {
        showToast(
          `已将 ${outcome.tasks.length || urls.length} 个分集加入高速下载队列`,
          'success',
        )
      }

      await onEnqueuedSuccess()
      onCancel()
      openBilibiliActiveQueueView()
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : '提交高速下载请求异常',
        'error',
      )
    } finally {
      setSubmitting(false)
    }
  }

  const lockedTiersExist = qualityOptions.some((q) => !q.unlocked)

  return (
    <form onSubmit={handleConfirmEnqueue} className="flex flex-col">
      <DialogHeader className="border-b border-[var(--border-subtle)] px-5 py-4 pr-12">
        <div className="flex items-start gap-3">
          <QRPlatformLogo
            platform="bilibili"
            size="md"
            className="size-9.5 rounded-[11px]"
          />
          <div className="min-w-0">
            <DialogTitle className="flex flex-wrap items-center gap-2 text-[1.05rem]">
              <span>配置流媒体与下载参数</span>
              <Badge variant="bili">
                已选 {selectedEpisodes.length} 项
                {totalSelectedDuration > 0
                  ? ` · ${formatTotalDurationHMS(totalSelectedDuration)}`
                  : ''}
              </Badge>
            </DialogTitle>
            <DialogDescription className="mt-1">
              确认画质、编码、音轨、弹幕字幕附属项与输出命名规则后，点击底部按钮正式排入服务端高速下载队列。
            </DialogDescription>
          </div>
        </div>
      </DialogHeader>

      <div className="flex max-h-[68vh] flex-col gap-4 overflow-y-auto px-5 py-4">
        {!biliDownloadEnabled && (
          <Alert variant="warning">
            <div className="flex items-center gap-2.5">
              <AlertTriangle className="size-4 shrink-0 text-[var(--warning)]" />
              <div>
                <AlertTitle>服务端本地落盘下载未启用</AlertTitle>
                <AlertDescription>
                  当前实例设置了 BILIBILI_DOWNLOAD_DIR=off，无法创建磁盘下载任务。
                </AlertDescription>
              </div>
            </div>
          </Alert>
        )}

        {/* Section 1: Video Quality & Codec */}
        <section className="flex flex-col gap-3 rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="m-0 flex items-center gap-1.75 text-[0.85rem] font-bold text-[var(--text-primary)]">
              <Film className="size-4 text-[#fb7299]" />
              <span>1. 画质清晰度与视频编码</span>
            </h3>
            {lockedTiersExist && (
              <button
                type="button"
                onClick={handleUnlockLogin}
                className="inline-flex cursor-pointer items-center gap-1.25 rounded-full border border-[var(--warning-border)] bg-[var(--warning-soft)] py-0.5 pr-2.5 pl-1.25 text-[0.72rem] font-semibold text-[var(--warning)] transition-all hover:brightness-108"
              >
                <QRPlatformLogo
                  platform="bilibili"
                  size="xs"
                  className="size-3.75 rounded-[4px]"
                />
                <span>含未解锁高画质 · 去扫码解锁 →</span>
              </button>
            )}
          </div>

          {/* Quality Grid */}
          <div
            role="radiogroup"
            aria-label="目标视频清晰度"
            className={cn(
              'grid grid-cols-2 gap-2 sm:grid-cols-3',
              mode === 'audio_only' && 'pointer-events-none opacity-45',
            )}
          >
            {/* Auto Highest Unlocked */}
            <button
              type="button"
              role="radio"
              aria-checked={selectedQn === 0}
              disabled={mode === 'audio_only'}
              onClick={() => setSelectedQn(0)}
              className={cn(
                'flex cursor-pointer flex-col items-start gap-0.5 rounded-[10px] border px-3 py-2 text-left transition-all outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]',
                selectedQn === 0
                  ? 'border-[#fb7299]/60 bg-[#fb7299]/12 text-[var(--text-primary)]'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-input)] text-[var(--text-secondary)] hover:border-[var(--accent-border)]',
              )}
            >
              <span className="flex w-full items-center justify-between gap-1 text-xs font-bold">
                <span className="inline-flex items-center gap-1">
                  <Sparkles className="size-3 text-[#fb7299]" />
                  <span>自动最高可用画质</span>
                </span>
                <span className="text-[0.66rem] font-normal text-[var(--text-muted)]">
                  auto
                </span>
              </span>
              <span className="text-[0.69rem] text-[var(--text-muted)]">
                按每集最高已解锁清晰度拉取
              </span>
            </button>

            {qualityOptions.map((q) => {
              const isSelected = selectedQn === q.qn
              const isLocked = !q.unlocked
              const lockTooltip = q.needVip
                ? `${q.label} 为 B 站大会员画质，需大会员账号解锁`
                : `${q.label} 需登录 B 站账号解锁`
              return (
                <button
                  key={q.qn}
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  disabled={mode === 'audio_only' || isLocked}
                  onClick={() => {
                    if (!isLocked) setSelectedQn(q.qn)
                  }}
                  title={
                    isLocked
                      ? lockTooltip
                      : `${q.label}${q.needVip ? ' · 大会员' : ''} (qn=${q.qn})`
                  }
                  className={cn(
                    'flex flex-col items-start gap-1 rounded-[10px] border px-3 py-2 text-left transition-all outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]',
                    isLocked
                      ? 'cursor-not-allowed border-[var(--border-subtle)] bg-[var(--bg-input)]/60 opacity-70'
                      : isSelected
                        ? 'cursor-pointer border-[#fb7299]/60 bg-[#fb7299]/12 text-[var(--text-primary)]'
                        : 'cursor-pointer border-[var(--border-subtle)] bg-[var(--bg-input)] text-[var(--text-secondary)] hover:border-[var(--accent-border)]',
                  )}
                >
                  <span className="flex w-full items-center justify-between gap-1 text-xs font-bold">
                    <span className="truncate">{q.label}</span>
                    <span className="flex shrink-0 items-center gap-1">
                      {q.needVip && (
                        <Badge
                          variant="vip"
                          className="px-1.5 py-0 text-[0.62rem] leading-4"
                        >
                          大会员
                        </Badge>
                      )}
                      {isLocked ? (
                        <span className="inline-flex items-center gap-0.5 text-[0.65rem] font-semibold text-[var(--warning)]">
                          <Lock className="size-2.75" />
                          {!q.needVip && <span>需登录</span>}
                        </span>
                      ) : (
                        !q.needVip && (
                          <span className="font-mono text-[0.66rem] font-normal text-[var(--text-muted)]">
                            qn={q.qn}
                          </span>
                        )
                      )}
                    </span>
                  </span>
                  <span className="truncate text-[0.68rem] text-[var(--text-muted)]">
                    {q.codecs.length > 0
                      ? `支持 ${q.codecs.map((c) => c.toUpperCase()).join(' / ')}`
                      : q.desc || '标准流清晰度'}
                  </span>
                </button>
              )
            })}
          </div>

          {/* Video Codec Select */}
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="biliOptCodec">视频编码偏好 (Codec)</Label>
              <Select
                value={codecChoice}
                onValueChange={setCodecChoice}
                disabled={mode === 'audio_only'}
              >
                <SelectTrigger id="biliOptCodec" size="sm">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {CODEC_CHOICES.map((c) => {
                    const detected =
                      c.payloadValue && availableCodecSet.has(c.payloadValue)
                    return (
                      <SelectItem key={c.value} value={c.value}>
                        {c.label}
                        {detected ? ' · 已探测可用' : ''}
                      </SelectItem>
                    )
                  })}
                </SelectContent>
              </Select>
            </div>

            <div className="flex flex-col justify-end text-xs text-[var(--text-muted)]">
              <span>
                若所选分集不含指定编码，下载引擎将自动平滑回退到同清晰度可用编码，确保任务不中断。
              </span>
            </div>
          </div>
        </section>

        {/* Section 2: Audio Track, Mode & Container */}
        <section className="flex flex-col gap-3 rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3.5">
          <h3 className="m-0 flex items-center gap-1.75 text-[0.85rem] font-bold text-[var(--text-primary)]">
            <Music2 className="size-4 text-[#00aeec]" />
            <span>2. 音轨规格与输出封装模式</span>
          </h3>

          {/* Segmented Mode Control */}
          <div
            role="radiogroup"
            aria-label="下载轨道模式"
            className="grid grid-cols-3 gap-2"
          >
            {MODE_CHOICES.map((m) => {
              const active = mode === m.value
              return (
                <button
                  key={m.value}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => setMode(m.value)}
                  className={cn(
                    'flex cursor-pointer flex-col items-center gap-0.5 rounded-[10px] border px-2.5 py-2 text-center transition-all outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]',
                    active
                      ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-input)] text-[var(--text-secondary)] hover:border-[var(--accent-border)]',
                  )}
                >
                  <span className="text-xs font-bold">{m.label}</span>
                  <span className="text-[0.68rem] text-[var(--text-muted)]">
                    {m.hint}
                  </span>
                </button>
              )
            })}
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            {/* Audio Track Selector */}
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="biliOptAudioTrack">DASH 音轨规格 (audio_id)</Label>
              <Select
                value={String(audioId)}
                onValueChange={(v) => setAudioId(Number.parseInt(v, 10) || 0)}
                disabled={mode === 'video_only'}
              >
                <SelectTrigger id="biliOptAudioTrack" size="sm">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="0">自动最高音质 (推荐)</SelectItem>
                  {audioOptions.map((a) => (
                    <SelectItem key={a.id} value={String(a.id)}>
                      {a.label} ({a.id}){a.detected ? ' · 已探测' : ''}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {/* Container or Audio Format */}
            {mode !== 'audio_only' ? (
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="biliOptContainer">视频封装容器</Label>
                <Select
                  value={container}
                  onValueChange={(v) =>
                    setContainer(v as BilibiliDownloadContainer)
                  }
                >
                  <SelectTrigger id="biliOptContainer" size="sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="mp4">
                      MP4 (FFmpeg / 纯 Go fMP4 双引擎兼容)
                    </SelectItem>
                    <SelectItem value="mkv">
                      MKV (需服务端 FFmpeg 支持)
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>
            ) : (
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="biliOptAudioFormat">音频输出格式</Label>
                <Select
                  value={audioFormat}
                  onValueChange={(v) =>
                    setAudioFormat(v as BilibiliDownloadAudioFormat)
                  }
                >
                  <SelectTrigger id="biliOptAudioFormat" size="sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="original">
                      原音轨直出 (M4A / FLAC / E-AC-3 无损保真)
                    </SelectItem>
                    <SelectItem value="mp3">
                      MP3 转码 (需服务端 FFmpeg 支持)
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>
            )}
          </div>

          {needsFfmpegWarning && (
            <div className="rounded-[9px] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3 py-2 text-xs text-[var(--warning)]">
              提示：当前服务端未检测到 FFmpeg（正处于纯 Go fMP4 模式），MKV 封装、MP3 转码或内嵌封面将在执行时自动降级为兼容格式并记录提示。
            </div>
          )}
        </section>

        {/* Section 3: Sidecar Extras */}
        <section className="flex flex-col gap-3 rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3.5">
          <h3 className="m-0 flex items-center gap-1.75 text-[0.85rem] font-bold text-[var(--text-primary)]">
            <Subtitles className="size-4 text-[var(--accent-text)]" />
            <span>3. 弹幕、字幕与刮削元数据附属项</span>
          </h3>

          <div className="flex flex-wrap items-center gap-2.5">
            {/* Danmaku */}
            <div className="inline-flex items-center gap-1.5">
              <label
                htmlFor="biliOptExtraDanmaku"
                className={cn(
                  'inline-flex h-8.5 cursor-pointer items-center gap-2 rounded-[10px] border px-2.75 text-xs font-medium transition-colors',
                  extras.danmaku
                    ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                    : 'border-[var(--border-strong)] bg-[var(--bg-input)] text-[var(--text-secondary)]',
                )}
              >
                <Checkbox
                  id="biliOptExtraDanmaku"
                  checked={extras.danmaku}
                  onCheckedChange={(c) =>
                    setExtras((prev) => ({ ...prev, danmaku: c === true }))
                  }
                />
                <span>弹幕文件</span>
              </label>
              <Select
                value={extras.danmaku_format}
                onValueChange={(v) =>
                  setExtras((prev) => ({
                    ...prev,
                    danmaku_format: v as BilibiliDanmakuFormat,
                  }))
                }
                disabled={!extras.danmaku}
              >
                <SelectTrigger
                  aria-label="弹幕格式"
                  size="sm"
                  className="w-[80px]"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="ass">ASS</SelectItem>
                  <SelectItem value="xml">XML</SelectItem>
                </SelectContent>
              </Select>
            </div>

            {/* Subtitles */}
            <div className="inline-flex items-center gap-1.5">
              <label
                htmlFor="biliOptExtraSubtitles"
                className={cn(
                  'inline-flex h-8.5 cursor-pointer items-center gap-2 rounded-[10px] border px-2.75 text-xs font-medium transition-colors',
                  extras.subtitles
                    ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                    : 'border-[var(--border-strong)] bg-[var(--bg-input)] text-[var(--text-secondary)]',
                )}
              >
                <Checkbox
                  id="biliOptExtraSubtitles"
                  checked={extras.subtitles}
                  onCheckedChange={(c) =>
                    setExtras((prev) => ({ ...prev, subtitles: c === true }))
                  }
                />
                <span>CC / AI 字幕</span>
              </label>
              <Select
                value={extras.subtitle_format}
                onValueChange={(v) =>
                  setExtras((prev) => ({
                    ...prev,
                    subtitle_format: v as BilibiliSubtitleFormat,
                  }))
                }
                disabled={!extras.subtitles}
              >
                <SelectTrigger
                  aria-label="字幕格式"
                  size="sm"
                  className="w-[82px]"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="srt">SRT</SelectItem>
                  <SelectItem value="ass">ASS</SelectItem>
                  <SelectItem value="json">JSON</SelectItem>
                </SelectContent>
              </Select>
            </div>

            {/* Metadata */}
            <div className="inline-flex items-center gap-1.5">
              <label
                htmlFor="biliOptExtraMetadata"
                className={cn(
                  'inline-flex h-8.5 cursor-pointer items-center gap-2 rounded-[10px] border px-2.75 text-xs font-medium transition-colors',
                  extras.metadata
                    ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                    : 'border-[var(--border-strong)] bg-[var(--bg-input)] text-[var(--text-secondary)]',
                )}
              >
                <Checkbox
                  id="biliOptExtraMetadata"
                  checked={extras.metadata}
                  onCheckedChange={(c) =>
                    setExtras((prev) => ({ ...prev, metadata: c === true }))
                  }
                />
                <span>刮削元数据</span>
              </label>
              <Select
                value={extras.metadata_format}
                onValueChange={(v) =>
                  setExtras((prev) => ({
                    ...prev,
                    metadata_format: v as BilibiliMetadataFormat,
                  }))
                }
                disabled={!extras.metadata}
              >
                <SelectTrigger
                  aria-label="元数据格式"
                  size="sm"
                  className="w-[82px]"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="nfo">NFO</SelectItem>
                  <SelectItem value="json">JSON</SelectItem>
                </SelectContent>
              </Select>
            </div>

            {/* Cover */}
            <label
              htmlFor="biliOptExtraCover"
              className={cn(
                'inline-flex h-8.5 cursor-pointer items-center gap-2 rounded-[10px] border px-2.75 text-xs font-medium transition-colors',
                extras.cover
                  ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                  : 'border-[var(--border-strong)] bg-[var(--bg-input)] text-[var(--text-secondary)]',
              )}
            >
              <Checkbox
                id="biliOptExtraCover"
                checked={extras.cover}
                onCheckedChange={(c) =>
                  setExtras((prev) => ({ ...prev, cover: c === true }))
                }
              />
              <span>保存封面图</span>
            </label>

            {/* Embed Cover */}
            <label
              htmlFor="biliOptExtraEmbedCover"
              className={cn(
                'inline-flex h-8.5 cursor-pointer items-center gap-2 rounded-[10px] border px-2.75 text-xs font-medium transition-colors',
                extras.embed_cover
                  ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                  : 'border-[var(--border-strong)] bg-[var(--bg-input)] text-[var(--text-secondary)]',
              )}
            >
              <Checkbox
                id="biliOptExtraEmbedCover"
                checked={extras.embed_cover}
                onCheckedChange={(c) =>
                  setExtras((prev) => ({ ...prev, embed_cover: c === true }))
                }
              />
              <span>内嵌封面</span>
            </label>

            {/* Chapters */}
            <label
              htmlFor="biliOptExtraChapters"
              className={cn(
                'inline-flex h-8.5 cursor-pointer items-center gap-2 rounded-[10px] border px-2.75 text-xs font-medium transition-colors',
                extras.chapters
                  ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                  : 'border-[var(--border-strong)] bg-[var(--bg-input)] text-[var(--text-secondary)]',
              )}
            >
              <Checkbox
                id="biliOptExtraChapters"
                checked={extras.chapters}
                onCheckedChange={(c) =>
                  setExtras((prev) => ({ ...prev, chapters: c === true }))
                }
              />
              <span>章节时间轴</span>
            </label>
          </div>
        </section>

        {/* Section 4: Visual Filename Template Builder & Acceleration */}
        <section className="flex flex-col gap-3 rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="m-0 flex items-center gap-1.75 text-[0.85rem] font-bold text-[var(--text-primary)]">
              <FolderCog className="size-4 text-[var(--accent-text)]" />
              <span>4. 命名模板与多线程传输引擎</span>
            </h3>

            <button
              type="button"
              onClick={() => setFilenameTemplate('')}
              className="inline-flex cursor-pointer items-center gap-1 text-xs font-medium text-[var(--text-muted)] hover:text-[var(--accent-text)]"
            >
              <RotateCcw className="size-3" />
              <span>恢复默认模板</span>
            </button>
          </div>

          <div className="flex flex-col gap-2">
            <Label htmlFor="biliOptTemplate">
              文件名规则（支持{' '}
              <code className="rounded bg-[var(--bg-surface-solid)] px-1 py-0.5 text-[0.7rem]">
                &lt;...&gt;
              </code>{' '}
              多 P 智能可选段）
            </Label>
            <Input
              ref={templateInputRef}
              id="biliOptTemplate"
              type="text"
              value={filenameTemplate}
              onChange={(e) => setFilenameTemplate(e.target.value)}
              placeholder={
                biliDownloadConfig.default_filename_template ||
                DEFAULT_BILI_DOWNLOAD_CONFIG.default_filename_template
              }
              className="font-mono text-xs"
            />

            {/* Clickable Template Variable Chips */}
            <div className="flex flex-wrap items-center gap-1.5">
              {FILENAME_TEMPLATE_TOKENS.slice(0, 12).map((tok) => (
                <button
                  key={tok.token}
                  type="button"
                  title={`${tok.label}：${tok.description}（示例：${tok.example}）`}
                  onClick={() => handleInsertToken(tok.token)}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface-solid)] px-2 py-0.75 font-mono text-[0.7rem] text-[var(--text-secondary)] transition-colors hover:border-[var(--accent-border)] hover:bg-[var(--accent-soft)] hover:text-[var(--accent-text)]"
                >
                  <span>{tok.token}</span>
                </button>
              ))}
            </div>

            {/* Live Rendered Preview */}
            <div className="rounded-[9px] border border-[var(--border-subtle)] bg-[var(--bg-surface-solid)] px-3 py-2 text-xs">
              <span className="text-[var(--text-muted)]">首集输出预览：</span>
              <code className="ml-1.5 break-all text-[var(--accent-text)]">
                {liveFilenamePreview}
              </code>
            </div>
          </div>

          {/* Threads, Speed Limit, CDN Mirror */}
          <div className="grid grid-cols-1 gap-2.5 pt-1 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="biliOptThreads">
                <Sliders className="size-3.5" />
                <span>单任务分片线程数 (1-{maxThreads})</span>
              </Label>
              <Input
                id="biliOptThreads"
                type="number"
                min={1}
                max={maxThreads}
                value={String(threads)}
                onChange={(e) => {
                  const raw = Number.parseInt(e.target.value, 10)
                  setThreads(
                    Number.isFinite(raw) && raw >= 1
                      ? Math.min(maxThreads, Math.max(1, raw))
                      : defaultThreads,
                  )
                }}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="biliOptSpeed">单任务限速 (KB/s, 0 为不限速)</Label>
              <Input
                id="biliOptSpeed"
                type="number"
                min={0}
                step={100}
                value={String(speedLimitKb)}
                onChange={(e) => {
                  const raw = Number.parseInt(e.target.value, 10)
                  setSpeedLimitKb(Number.isFinite(raw) && raw >= 0 ? raw : 0)
                }}
              />
            </div>
          </div>

          <label
            htmlFor="biliOptCdnMirror"
            className={cn(
              'flex cursor-pointer items-center gap-3 rounded-[11px] border px-3 py-2.25 transition-colors',
              cdnMirrorFallback
                ? 'border-[var(--accent-border)] bg-[var(--accent-soft)]'
                : 'border-[var(--border-subtle)] bg-[var(--bg-input)]',
            )}
          >
            <Switch
              id="biliOptCdnMirror"
              checked={cdnMirrorFallback}
              onCheckedChange={setCdnMirrorFallback}
            />
            <span className="flex min-w-0 flex-col">
              <span className="text-xs font-semibold text-[var(--text-primary)]">
                开启 CDN 镜像健康自动回退
              </span>
              <span className="text-[0.72rem] text-[var(--text-muted)]">
                当主源限流或连接超时，自动无缝切换官方 UPOS 备用镜像节点
              </span>
            </span>
          </label>
        </section>
      </div>

      <DialogFooter className="flex-row flex-wrap items-center justify-between gap-3 border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-5 py-3.5 sm:justify-between">
        <label
          htmlFor="biliOptSaveDefault"
          className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-[var(--text-secondary)] select-none"
        >
          <Checkbox
            id="biliOptSaveDefault"
            checked={saveAsDefault}
            onCheckedChange={(c) => setSaveAsDefault(c === true)}
          />
          <span>同时保存为默认下载偏好</span>
        </label>

        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onCancel}
            disabled={submitting}
          >
            返回选集
          </Button>
          <Button
            type="submit"
            variant="primary"
            size="sm"
            disabled={
              submitting || !biliDownloadEnabled || selectedEpisodes.length === 0
            }
          >
            <span>
              {submitting
                ? '正在排入队列...'
                : `确认加入下载队列 (${selectedEpisodes.length} 项)`}
            </span>
          </Button>
        </div>
      </DialogFooter>
    </form>
  )
}

export function BiliDownloadOptionsDialog({
  open,
  onOpenChange,
  selectedEpisodes,
  workGroups,
  onEnqueuedSuccess,
}: BiliDownloadOptionsDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[92vh] overflow-hidden p-0 sm:max-w-[720px]">
        {open && (
          <InnerConfiguratorForm
            selectedEpisodes={selectedEpisodes}
            workGroups={workGroups}
            onCancel={() => onOpenChange(false)}
            onEnqueuedSuccess={onEnqueuedSuccess}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
} from 'react'
import {
  AlertCircle,
  ChevronDown,
  ClipboardPaste,
  Trash2,
  Zap,
} from 'lucide-react'

import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'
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
import { Textarea } from '@/components/ui/textarea'
import { submitBilibiliDownloadChunked } from '@/lib/api'
import { useApp } from '@/lib/app-context'
import {
  DEFAULT_BILI_DL_PREFS,
  DEFAULT_BILI_DOWNLOAD_CONFIG,
  loadBiliDownloadPrefs,
  saveBiliDownloadPrefs,
  showToast,
  type PartialBiliDownloadPrefs,
} from '@/lib/platforms'
import type {
  BilibiliDanmakuFormat,
  BilibiliDownloadAudioFormat,
  BilibiliDownloadConfig,
  BilibiliDownloadContainer,
  BilibiliDownloadMode,
  BilibiliDownloadPrefs,
  BilibiliMetadataFormat,
  BilibiliSubtitleFormat,
  CreateBilibiliDownloadPayload,
} from '@/lib/types'
import { cn } from '@/lib/utils'

const BILI_PREFS_STORAGE_KEY = 'sv_studio_bili_dl_prefs_v1'

let cachedPrefsRaw: string | null = '__uninitialized__'
let cachedPrefsSnapshot: BilibiliDownloadPrefs = DEFAULT_BILI_DL_PREFS
const prefsSubscribers = new Set<() => void>()

function subscribeBiliPrefs(listener: () => void): () => void {
  prefsSubscribers.add(listener)
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', listener)
  }
  return () => {
    prefsSubscribers.delete(listener)
    if (typeof window !== 'undefined') {
      window.removeEventListener('storage', listener)
    }
  }
}

function getBiliPrefsSnapshot(): BilibiliDownloadPrefs {
  let raw: string | null = null
  try {
    raw = localStorage.getItem(BILI_PREFS_STORAGE_KEY)
  } catch {
    raw = null
  }
  if (raw !== cachedPrefsRaw) {
    cachedPrefsRaw = raw
    cachedPrefsSnapshot = loadBiliDownloadPrefs()
  }
  return cachedPrefsSnapshot
}

function notifyBiliPrefsChanged() {
  cachedPrefsRaw = '__dirty__'
  for (const listener of prefsSubscribers) {
    listener()
  }
}

const QUALITY_OPTIONS = [
  { value: 'auto', label: '自动最高画质' },
  { value: '8k', label: '8K (127)' },
  { value: 'dolby', label: '杜比视界 (126)' },
  { value: 'hdr', label: 'HDR (125)' },
  { value: '4k', label: '4K (120)' },
  { value: '1080p60', label: '1080P 60帧 (116)' },
  { value: '1080p+', label: '1080P+ (112)' },
  { value: '1080p', label: '1080P (80)' },
  { value: '720p', label: '720P (64)' },
  { value: '480p', label: '480P (32)' },
  { value: '360p', label: '360P (16)' },
] as const

const VALID_QUALITY_VALUES = new Set<string>(
  QUALITY_OPTIONS.map((opt) => opt.value),
)

const CODEC_OPTIONS = [
  { value: 'auto', label: '自动' },
  { value: 'h264', label: 'H.264 / AVC' },
  { value: 'h265', label: 'H.265 / HEVC' },
  { value: 'av1', label: 'AV1' },
] as const

const VALID_CODEC_VALUES = new Set<string>(['', 'h264', 'h265', 'av1'])

interface PrefillStreamOverrides {
  qn?: number
  audio_id?: number
}

export interface BilibiliQuickEnqueueCardProps {
  config: BilibiliDownloadConfig
  enabled: boolean
  isTabActive: boolean
  onAfterEnqueue: () => Promise<void>
}

export function BilibiliQuickEnqueueCard({
  config,
  enabled,
  isTabActive,
  onAfterEnqueue,
}: BilibiliQuickEnqueueCardProps) {
  const { switchTab, biliEnqueuePrefill, clearBilibiliEnqueuePrefill } =
    useApp()

  const prefs = useSyncExternalStore(
    subscribeBiliPrefs,
    getBiliPrefsSnapshot,
    () => DEFAULT_BILI_DL_PREFS,
  )

  const [urlInput, setUrlInput] = useState('')
  const [quality, setQuality] = useState('auto')
  const [codec, setCodec] = useState('')
  const [advOpen, setAdvOpen] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [streamOverrides, setStreamOverrides] =
    useState<PrefillStreamOverrides>({})

  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const maxThreads = config.max_threads || 10
  const defaultThreads = config.default_threads || 4

  const effectiveThreads =
    prefs.threads >= 1
      ? Math.min(maxThreads, Math.max(1, Math.round(prefs.threads)))
      : defaultThreads

  const effectiveSpeedLimit =
    prefs.speed_limit_kb > 0
      ? Math.round(prefs.speed_limit_kb)
      : Number(config.speed_limit_kb) || 0

  // Re-check external localStorage modifications made by other tabs/cards when switching back to `downloads`
  useEffect(() => {
    if (isTabActive) {
      notifyBiliPrefsChanged()
    }
  }, [isTabActive])

  const updateAndPersistPrefs = useCallback(
    (partial: PartialBiliDownloadPrefs) => {
      saveBiliDownloadPrefs(partial)
      notifyBiliPrefsChanged()
    },
    [],
  )

  const executeEnqueue = useCallback(
    async (
      rawUrlsText: string,
      opts?: {
        overrideQuality?: string
        overrideCodec?: string
        overrideQn?: number
        overrideAudioId?: number
      },
    ) => {
      if (!enabled) {
        showToast(
          '服务端已禁用本地落盘高速下载，请前往单作品解析使用流式直下',
          'error',
        )
        return
      }

      const trimmed = rawUrlsText.trim()
      if (!trimmed) {
        showToast(
          '请先输入或粘贴 B 站视频 / 番剧 / 课堂 / 合集 / 收藏夹 / UP 空间链接或 BV/av/ep/ss 号',
          'error',
        )
        textareaRef.current?.focus()
        return
      }

      const lines = trimmed
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)

      const currentPrefs = loadBiliDownloadPrefs()
      const resolvedThreads =
        currentPrefs.threads >= 1
          ? Math.min(maxThreads, Math.max(1, Math.round(currentPrefs.threads)))
          : defaultThreads
      const resolvedSpeed =
        currentPrefs.speed_limit_kb > 0
          ? Math.round(currentPrefs.speed_limit_kb)
          : Number(config.speed_limit_kb) || 0

      const payload: CreateBilibiliDownloadPayload = {
        mode: currentPrefs.mode,
        container: currentPrefs.container,
        audio_format: currentPrefs.audio_format,
        cdn_mirror_fallback: currentPrefs.cdn_mirror_fallback !== false,
        threads: resolvedThreads,
        speed_limit_kb: resolvedSpeed,
        extras: { ...currentPrefs.extras },
      }

      if (lines.length > 1) {
        payload.urls = lines
      } else {
        payload.url = lines[0]
      }

      const effectiveQ = opts?.overrideQuality ?? quality
      if (effectiveQ && effectiveQ !== 'auto') {
        payload.quality = effectiveQ
      }
      const effectiveC = opts?.overrideCodec ?? codec
      if (effectiveC) {
        payload.codec = effectiveC
      }

      const effectiveQn = opts?.overrideQn ?? streamOverrides.qn
      if (typeof effectiveQn === 'number' && effectiveQn > 0) {
        payload.qn = effectiveQn
      }
      const effectiveAudioId =
        opts?.overrideAudioId ?? streamOverrides.audio_id
      if (typeof effectiveAudioId === 'number' && effectiveAudioId > 0) {
        payload.audio_id = effectiveAudioId
      }

      if (currentPrefs.filename_template.trim()) {
        payload.filename_template = currentPrefs.filename_template.trim()
      }

      setSubmitting(true)
      try {
        const outcome = await submitBilibiliDownloadChunked(payload)
        if (!outcome.ok && !outcome.partial) {
          showToast(outcome.msg || '提交 B 站高速下载任务失败', 'error')
          return
        }

        if (outcome.partial) {
          showToast(
            `已加入 ${outcome.tasks.length} 个高速下载任务，后续批次失败：${outcome.msg}`,
            'error',
          )
        } else {
          showToast(
            `已加入 ${outcome.tasks.length || 1} 个高速下载任务`,
            'success',
          )
          setUrlInput('')
          setStreamOverrides({})
        }

        await onAfterEnqueue()
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : '提交高速下载请求异常',
          'error',
        )
      } finally {
        setSubmitting(false)
      }
    },
    [
      codec,
      config.speed_limit_kb,
      defaultThreads,
      enabled,
      maxThreads,
      onAfterEnqueue,
      quality,
      streamOverrides.audio_id,
      streamOverrides.qn,
    ],
  )

  // Consume cross-tab `biliEnqueuePrefill`
  useEffect(() => {
    if (!biliEnqueuePrefill) return

    const joined = (biliEnqueuePrefill.urls || [])
      .map((u) => u.trim())
      .filter(Boolean)
      .join('\n')

    const nextQuality =
      biliEnqueuePrefill.quality &&
      VALID_QUALITY_VALUES.has(biliEnqueuePrefill.quality)
        ? biliEnqueuePrefill.quality
        : 'auto'
    const nextCodec =
      biliEnqueuePrefill.codec &&
      VALID_CODEC_VALUES.has(biliEnqueuePrefill.codec)
        ? biliEnqueuePrefill.codec
        : ''
    const nextOverrides: PrefillStreamOverrides = {
      qn: biliEnqueuePrefill.qn,
      audio_id: biliEnqueuePrefill.audio_id,
    }
    const shouldAutoSubmit = Boolean(biliEnqueuePrefill.autoSubmit)
    const wasCollapsed = prefs.quick_collapsed

    queueMicrotask(() => {
      clearBilibiliEnqueuePrefill()
      setUrlInput(joined)
      setQuality(nextQuality)
      setCodec(nextCodec)
      setStreamOverrides(nextOverrides)

      if (wasCollapsed) {
        updateAndPersistPrefs({ quick_collapsed: false })
      }

      if (shouldAutoSubmit && joined && enabled) {
        void executeEnqueue(joined, {
          overrideQuality: nextQuality,
          overrideCodec: nextCodec,
          overrideQn: nextOverrides.qn,
          overrideAudioId: nextOverrides.audio_id,
        })
      } else {
        requestAnimationFrame(() => {
          textareaRef.current?.focus()
        })
      }
    })
  }, [
    biliEnqueuePrefill,
    clearBilibiliEnqueuePrefill,
    enabled,
    executeEnqueue,
    prefs.quick_collapsed,
    updateAndPersistPrefs,
  ])

  const advSummaryHint = useMemo(() => {
    const fmtText =
      prefs.mode === 'audio_only'
        ? prefs.audio_format === 'mp3'
          ? 'MP3'
          : '原音轨'
        : String(prefs.container || 'mp4').toUpperCase()

    const enabledExtras: string[] = []
    if (prefs.extras.cover) enabledExtras.push('封面')
    if (prefs.extras.embed_cover) enabledExtras.push('嵌封')
    if (prefs.extras.subtitles) enabledExtras.push('字幕')
    if (prefs.extras.danmaku) enabledExtras.push('弹幕')
    if (prefs.extras.chapters) enabledExtras.push('章节')
    if (prefs.extras.metadata) enabledExtras.push('元数据')

    const parts = [
      fmtText,
      `${effectiveThreads} 线程`,
      effectiveSpeedLimit > 0 ? `限速 ${effectiveSpeedLimit} KB/s` : '不限速',
      prefs.cdn_mirror_fallback !== false ? 'CDN 回退' : '仅主源',
    ]
    if (enabledExtras.length > 0) {
      parts.push(`附件: ${enabledExtras.join('+')}`)
    }
    return parts.join(' · ')
  }, [
    effectiveSpeedLimit,
    effectiveThreads,
    prefs.audio_format,
    prefs.cdn_mirror_fallback,
    prefs.container,
    prefs.extras,
    prefs.mode,
  ])

  const handlePaste = async () => {
    if (!enabled) return
    try {
      const clip = await navigator.clipboard.readText()
      if (clip && clip.trim()) {
        setUrlInput((prev) =>
          prev.trim() ? `${prev.trim()}\n${clip.trim()}` : clip.trim(),
        )
        setStreamOverrides({})
        textareaRef.current?.focus()
      } else {
        showToast('剪贴板为空', 'info')
      }
    } catch {
      showToast('浏览器未授权读取剪贴板，请使用 Ctrl+V 手动粘贴', 'error')
    }
  }

  const handleClear = () => {
    if (!enabled) return
    setUrlInput('')
    setStreamOverrides({})
    textareaRef.current?.focus()
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault()
      if (!enabled || submitting) return
      void executeEnqueue(urlInput)
    }
  }

  const controlsDisabled = !enabled || submitting

  return (
    <Card
      className={cn(
        'flex flex-col gap-3 p-4 sm:p-5.5',
        !enabled && 'border-[var(--warning-border)]',
      )}
    >
      {/* Quick Enqueue Header */}
      <div className="flex flex-wrap items-center justify-between gap-x-3.5 gap-y-2">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
          <strong className="text-[0.94rem] font-bold">
            快速提交下载任务
          </strong>
          <span className="text-xs text-[var(--text-muted)]">
            支持 UGC 视频、多 P、番剧 (ep/ss/md)、课堂、UP 空间、收藏夹与合集，每行一条可批量入队
          </span>
        </div>

        <button
          type="button"
          aria-expanded={!prefs.quick_collapsed}
          aria-controls="biliDlQuickBody"
          onClick={() =>
            updateAndPersistPrefs({ quick_collapsed: !prefs.quick_collapsed })
          }
          className="ml-auto inline-flex cursor-pointer items-center gap-1.25 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2.75 py-1 text-xs font-semibold whitespace-nowrap text-[var(--text-secondary)] transition-colors outline-none hover:border-[var(--accent-border)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]"
        >
          <span>{prefs.quick_collapsed ? '展开快速入队' : '收起'}</span>
          <ChevronDown
            className={cn(
              'size-3.5 transition-transform duration-150',
              prefs.quick_collapsed && '-rotate-90',
            )}
          />
        </button>
      </div>

      {/* Read-Only Disabled Notice when BILIBILI_DOWNLOAD_DIR=off */}
      {!enabled && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-[12px] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3.5 py-2.75 text-[0.82rem] leading-relaxed text-[var(--text-primary)]">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <span className="grid size-8 shrink-0 place-items-center rounded-[9px] bg-[var(--warning-soft)] text-[var(--warning)]">
              <AlertCircle className="size-4.5" />
            </span>
            <div className="min-w-0 flex-1">
              <strong className="block font-semibold">
                只读模式：服务端已通过 BILIBILI_DOWNLOAD_DIR 关闭本地落盘高速下载
              </strong>
              <p className="mt-0.5 mb-0 text-xs text-[var(--text-secondary)]">
                当前实例未启用服务端磁盘下载目录，快速入队表单已设为只读；你仍可在「单作品解析」中使用反防盗链流式直下。
              </p>
            </div>
          </div>

          <Button
            type="button"
            variant="primary"
            size="sm"
            onClick={() => switchTab('single')}
          >
            前往单作品解析使用流式直下 →
          </Button>
        </div>
      )}

      {/* Collapsible Quick Enqueue Body */}
      {!prefs.quick_collapsed && (
        <div id="biliDlQuickBody" className="flex flex-col gap-3">
          <Textarea
            ref={textareaRef}
            id="biliDlQuickUrl"
            rows={2}
            spellCheck={false}
            disabled={controlsDisabled}
            value={urlInput}
            onChange={(e) => {
              setUrlInput(e.target.value)
              setStreamOverrides({})
            }}
            onKeyDown={handleKeyDown}
            placeholder="粘贴 B 站链接或 BV/av/ep/ss/md 号（支持 b23.tv / bili2233.cn / bili.im / space.bilibili.com，多行自动批量入队）..."
            className="min-h-20 resize-y"
          />

          {/* Primary Controls: Quality, Codec, Mode, Container, Audio Format */}
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-5">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="biliDlQuickQuality">画质</Label>
              <Select
                value={quality}
                onValueChange={setQuality}
                disabled={controlsDisabled}
              >
                <SelectTrigger id="biliDlQuickQuality" size="sm">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {QUALITY_OPTIONS.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value}>
                      {opt.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="biliDlQuickCodec">编码</Label>
              <Select
                value={codec || 'auto'}
                onValueChange={(val) => setCodec(val === 'auto' ? '' : val)}
                disabled={controlsDisabled}
              >
                <SelectTrigger id="biliDlQuickCodec" size="sm">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {CODEC_OPTIONS.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value}>
                      {opt.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="biliDlQuickMode">模式</Label>
              <Select
                value={prefs.mode}
                onValueChange={(val) =>
                  updateAndPersistPrefs({ mode: val as BilibiliDownloadMode })
                }
                disabled={controlsDisabled}
              >
                <SelectTrigger id="biliDlQuickMode" size="sm">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="video_audio">音视频合并</SelectItem>
                  <SelectItem value="video_only">仅视频</SelectItem>
                  <SelectItem value="audio_only">仅音频</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="biliDlQuickContainer">容器</Label>
              <Select
                value={prefs.container}
                onValueChange={(val) =>
                  updateAndPersistPrefs({
                    container: val as BilibiliDownloadContainer,
                  })
                }
                disabled={controlsDisabled || prefs.mode === 'audio_only'}
              >
                <SelectTrigger id="biliDlQuickContainer" size="sm">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="mp4">MP4</SelectItem>
                  <SelectItem value="mkv">MKV</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="col-span-2 flex flex-col gap-1.5 sm:col-span-1">
              <Label htmlFor="biliDlQuickAudioFormat">音频格式</Label>
              <Select
                value={prefs.audio_format}
                onValueChange={(val) =>
                  updateAndPersistPrefs({
                    audio_format: val as BilibiliDownloadAudioFormat,
                  })
                }
                disabled={controlsDisabled}
              >
                <SelectTrigger id="biliDlQuickAudioFormat" size="sm">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="original">原音轨</SelectItem>
                  <SelectItem value="mp3">MP3</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>

          {/* Collapsible: 高级下载参数与附加资源 */}
          <Collapsible
            open={advOpen}
            onOpenChange={setAdvOpen}
            className="rounded-[12px] border border-dashed border-[var(--border-strong)] bg-[var(--bg-subtle)] px-3.25 py-2.75"
          >
            <CollapsibleTrigger className="flex w-full cursor-pointer flex-wrap items-center gap-2 text-left text-[0.83rem] font-semibold text-[var(--text-secondary)] outline-none hover:text-[var(--text-primary)]">
              <ChevronDown
                className={cn(
                  'size-3.5 shrink-0 -rotate-90 transition-transform duration-150',
                  advOpen && 'rotate-0',
                )}
              />
              <span>高级下载参数与附加资源</span>
              <span className="text-xs font-normal text-[var(--text-muted)]">
                {advSummaryHint}
              </span>
            </CollapsibleTrigger>

            <CollapsibleContent className="mt-3 flex flex-col gap-3">
              {/* Threads, Speed Limit, Filename Template */}
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="biliDlQuickThreads">
                    并发线程数 (1-{maxThreads})
                  </Label>
                  <Input
                    id="biliDlQuickThreads"
                    type="number"
                    min={1}
                    max={maxThreads}
                    disabled={controlsDisabled}
                    value={String(effectiveThreads)}
                    onChange={(e) => {
                      const raw = Number.parseInt(e.target.value, 10)
                      const clamped =
                        Number.isFinite(raw) && raw >= 1
                          ? Math.min(maxThreads, Math.max(1, raw))
                          : defaultThreads
                      updateAndPersistPrefs({ threads: clamped })
                    }}
                  />
                </div>

                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="biliDlQuickSpeedLimit">
                    单任务限速 (KB/s, 0不限)
                  </Label>
                  <Input
                    id="biliDlQuickSpeedLimit"
                    type="number"
                    min={0}
                    step={100}
                    disabled={controlsDisabled}
                    value={String(effectiveSpeedLimit)}
                    onChange={(e) => {
                      const raw = Number.parseInt(e.target.value, 10)
                      const nextSpeed =
                        Number.isFinite(raw) && raw >= 0 ? raw : 0
                      updateAndPersistPrefs({ speed_limit_kb: nextSpeed })
                    }}
                  />
                </div>

                <div className="flex flex-col gap-1.5 sm:col-span-2">
                  <Label htmlFor="biliDlQuickTemplate">文件名模板</Label>
                  <Input
                    id="biliDlQuickTemplate"
                    type="text"
                    disabled={controlsDisabled}
                    placeholder={
                      config.default_filename_template ||
                      DEFAULT_BILI_DOWNLOAD_CONFIG.default_filename_template
                    }
                    value={prefs.filename_template}
                    onChange={(e) =>
                      updateAndPersistPrefs({
                        filename_template: e.target.value,
                      })
                    }
                  />
                </div>
              </div>

              {/* CDN Mirror Fallback Switch */}
              <label
                htmlFor="biliDlQuickCdnMirror"
                className={cn(
                  'flex cursor-pointer items-center gap-3 rounded-[12px] border px-3 py-2.5 transition-colors',
                  prefs.cdn_mirror_fallback
                    ? 'border-[var(--accent-border)] bg-[var(--accent-soft)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-input)]',
                  controlsDisabled && 'cursor-not-allowed opacity-55',
                )}
              >
                <Switch
                  id="biliDlQuickCdnMirror"
                  disabled={controlsDisabled}
                  checked={prefs.cdn_mirror_fallback}
                  onCheckedChange={(checked) =>
                    updateAndPersistPrefs({ cdn_mirror_fallback: checked })
                  }
                />
                <span className="flex min-w-0 flex-col">
                  <span className="text-[0.85rem] font-semibold text-[var(--text-primary)]">
                    开启 CDN 镜像自动回退
                  </span>
                  <span className="text-xs text-[var(--text-muted)]">
                    主 CDN 限速或异常时自动切换备用健康镜像源
                  </span>
                </span>
              </label>

              {/* Extra Assets Checkboxes & Format Selects */}
              <div className="flex flex-wrap items-center gap-2.5">
                {/* Cover */}
                <label
                  htmlFor="biliDlQuickExtraCover"
                  className={cn(
                    'inline-flex h-8.5 cursor-pointer items-center gap-2 rounded-[10px] border px-2.75 text-xs font-medium transition-colors',
                    prefs.extras.cover
                      ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                      : 'border-[var(--border-strong)] bg-[var(--bg-input)] text-[var(--text-secondary)]',
                    controlsDisabled && 'cursor-not-allowed opacity-55',
                  )}
                >
                  <Checkbox
                    id="biliDlQuickExtraCover"
                    disabled={controlsDisabled}
                    checked={prefs.extras.cover}
                    onCheckedChange={(checked) =>
                      updateAndPersistPrefs({
                        extras: { cover: checked === true },
                      })
                    }
                  />
                  <span>封面图</span>
                </label>

                {/* Embed Cover */}
                <label
                  htmlFor="biliDlQuickExtraEmbedCover"
                  className={cn(
                    'inline-flex h-8.5 cursor-pointer items-center gap-2 rounded-[10px] border px-2.75 text-xs font-medium transition-colors',
                    prefs.extras.embed_cover
                      ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                      : 'border-[var(--border-strong)] bg-[var(--bg-input)] text-[var(--text-secondary)]',
                    controlsDisabled && 'cursor-not-allowed opacity-55',
                  )}
                >
                  <Checkbox
                    id="biliDlQuickExtraEmbedCover"
                    disabled={controlsDisabled}
                    checked={prefs.extras.embed_cover}
                    onCheckedChange={(checked) =>
                      updateAndPersistPrefs({
                        extras: { embed_cover: checked === true },
                      })
                    }
                  />
                  <span>内嵌封面</span>
                </label>

                {/* Subtitles + Format */}
                <div className="inline-flex items-center gap-1.5">
                  <label
                    htmlFor="biliDlQuickExtraSubtitles"
                    className={cn(
                      'inline-flex h-8.5 cursor-pointer items-center gap-2 rounded-[10px] border px-2.75 text-xs font-medium transition-colors',
                      prefs.extras.subtitles
                        ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                        : 'border-[var(--border-strong)] bg-[var(--bg-input)] text-[var(--text-secondary)]',
                      controlsDisabled && 'cursor-not-allowed opacity-55',
                    )}
                  >
                    <Checkbox
                      id="biliDlQuickExtraSubtitles"
                      disabled={controlsDisabled}
                      checked={prefs.extras.subtitles}
                      onCheckedChange={(checked) =>
                        updateAndPersistPrefs({
                          extras: { subtitles: checked === true },
                        })
                      }
                    />
                    <span>字幕</span>
                  </label>
                  <Select
                    value={prefs.extras.subtitle_format}
                    onValueChange={(val) =>
                      updateAndPersistPrefs({
                        extras: {
                          subtitle_format: val as BilibiliSubtitleFormat,
                        },
                      })
                    }
                    disabled={controlsDisabled || !prefs.extras.subtitles}
                  >
                    <SelectTrigger
                      aria-label="字幕格式"
                      size="sm"
                      className="w-[78px]"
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

                {/* Danmaku + Format */}
                <div className="inline-flex items-center gap-1.5">
                  <label
                    htmlFor="biliDlQuickExtraDanmaku"
                    className={cn(
                      'inline-flex h-8.5 cursor-pointer items-center gap-2 rounded-[10px] border px-2.75 text-xs font-medium transition-colors',
                      prefs.extras.danmaku
                        ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                        : 'border-[var(--border-strong)] bg-[var(--bg-input)] text-[var(--text-secondary)]',
                      controlsDisabled && 'cursor-not-allowed opacity-55',
                    )}
                  >
                    <Checkbox
                      id="biliDlQuickExtraDanmaku"
                      disabled={controlsDisabled}
                      checked={prefs.extras.danmaku}
                      onCheckedChange={(checked) =>
                        updateAndPersistPrefs({
                          extras: { danmaku: checked === true },
                        })
                      }
                    />
                    <span>弹幕</span>
                  </label>
                  <Select
                    value={prefs.extras.danmaku_format}
                    onValueChange={(val) =>
                      updateAndPersistPrefs({
                        extras: {
                          danmaku_format: val as BilibiliDanmakuFormat,
                        },
                      })
                    }
                    disabled={controlsDisabled || !prefs.extras.danmaku}
                  >
                    <SelectTrigger
                      aria-label="弹幕格式"
                      size="sm"
                      className="w-[78px]"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="ass">ASS</SelectItem>
                      <SelectItem value="xml">XML</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                {/* Chapters */}
                <label
                  htmlFor="biliDlQuickExtraChapters"
                  className={cn(
                    'inline-flex h-8.5 cursor-pointer items-center gap-2 rounded-[10px] border px-2.75 text-xs font-medium transition-colors',
                    prefs.extras.chapters
                      ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                      : 'border-[var(--border-strong)] bg-[var(--bg-input)] text-[var(--text-secondary)]',
                    controlsDisabled && 'cursor-not-allowed opacity-55',
                  )}
                >
                  <Checkbox
                    id="biliDlQuickExtraChapters"
                    disabled={controlsDisabled}
                    checked={prefs.extras.chapters}
                    onCheckedChange={(checked) =>
                      updateAndPersistPrefs({
                        extras: { chapters: checked === true },
                      })
                    }
                  />
                  <span>章节</span>
                </label>

                {/* Metadata + Format */}
                <div className="inline-flex items-center gap-1.5">
                  <label
                    htmlFor="biliDlQuickExtraMetadata"
                    className={cn(
                      'inline-flex h-8.5 cursor-pointer items-center gap-2 rounded-[10px] border px-2.75 text-xs font-medium transition-colors',
                      prefs.extras.metadata
                        ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                        : 'border-[var(--border-strong)] bg-[var(--bg-input)] text-[var(--text-secondary)]',
                      controlsDisabled && 'cursor-not-allowed opacity-55',
                    )}
                  >
                    <Checkbox
                      id="biliDlQuickExtraMetadata"
                      disabled={controlsDisabled}
                      checked={prefs.extras.metadata}
                      onCheckedChange={(checked) =>
                        updateAndPersistPrefs({
                          extras: { metadata: checked === true },
                        })
                      }
                    />
                    <span>元数据</span>
                  </label>
                  <Select
                    value={prefs.extras.metadata_format}
                    onValueChange={(val) =>
                      updateAndPersistPrefs({
                        extras: {
                          metadata_format: val as BilibiliMetadataFormat,
                        },
                      })
                    }
                    disabled={controlsDisabled || !prefs.extras.metadata}
                  >
                    <SelectTrigger
                      aria-label="元数据格式"
                      size="sm"
                      className="w-[78px]"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="nfo">NFO</SelectItem>
                      <SelectItem value="json">JSON</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
            </CollapsibleContent>
          </Collapsible>

          {/* Submit Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="subtle"
                size="sm"
                disabled={controlsDisabled}
                onClick={() => void handlePaste()}
              >
                <ClipboardPaste className="size-4" />
                <span>粘贴</span>
              </Button>
              <Button
                type="button"
                variant="subtle"
                size="sm"
                disabled={controlsDisabled}
                onClick={handleClear}
              >
                <Trash2 className="size-4" />
                <span>清空</span>
              </Button>
            </div>

            <div className="flex w-full items-center justify-end gap-2.5 sm:w-auto">
              <span className="hidden items-center gap-1 text-xs text-[var(--text-muted)] sm:inline-flex">
                <kbd className="rounded-[6px] border border-b-2 border-[var(--border-strong)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[0.7rem] text-[var(--text-secondary)]">
                  Ctrl
                </kbd>
                <span>+</span>
                <kbd className="rounded-[6px] border border-b-2 border-[var(--border-strong)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[0.7rem] text-[var(--text-secondary)]">
                  Enter
                </kbd>
              </span>

              <Button
                type="button"
                variant="primary"
                size="lg"
                disabled={controlsDisabled}
                onClick={() => void executeEnqueue(urlInput)}
                className="flex-1 sm:flex-none"
              >
                <Zap className="size-4" />
                <span>
                  {submitting ? '正在提交队列...' : '加入高速下载队列'}
                </span>
              </Button>
            </div>
          </div>
        </div>
      )}
    </Card>
  )
}

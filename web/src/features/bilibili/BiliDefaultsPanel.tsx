import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Cpu,
  FileText,
  Film,
  Gauge,
  Music,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  Tv2,
} from 'lucide-react'

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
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
import { useApp } from '@/lib/app-context'
import {
  DEFAULT_BILI_DL_PREFS,
  DEFAULT_BILI_FILENAME_SAMPLE,
  DEFAULT_BILI_FILENAME_TEMPLATE,
  FILENAME_TEMPLATE_TOKENS,
  loadBiliDownloadPrefs,
  renderBiliFilenamePreview,
  saveBiliDownloadPrefs,
  showToast,
  type PartialBiliDownloadPrefs,
} from '@/lib/platforms'
import type {
  BilibiliDanmakuFormat,
  BilibiliDownloadAudioFormat,
  BilibiliDownloadContainer,
  BilibiliDownloadMode,
  BilibiliDownloadPrefs,
  BilibiliMetadataFormat,
  BilibiliSubtitleFormat,
} from '@/lib/types'
import { cn } from '@/lib/utils'

const STREAM_MODE_OPTIONS: ReadonlyArray<{
  value: BilibiliDownloadMode
  label: string
  desc: string
}> = [
  {
    value: 'video_audio',
    label: '音视频合并',
    desc: 'DASH 视频轨 + 音频轨自动混流封装',
  },
  {
    value: 'video_only',
    label: '仅视频',
    desc: '仅拉取纯净无声视频画面流',
  },
  {
    value: 'audio_only',
    label: '仅音频',
    desc: '提取原音质音频流（Hi-Res / 杜比 / M4A / MP3）',
  },
]

const SPEED_LIMIT_PRESETS: ReadonlyArray<{
  value: number
  label: string
}> = [
  { value: 0, label: '不限速' },
  { value: 2048, label: '2 MB/s' },
  { value: 5120, label: '5 MB/s' },
  { value: 10240, label: '10 MB/s' },
  { value: 20480, label: '20 MB/s' },
]

const TEMPLATE_PRESETS: ReadonlyArray<{
  label: string
  template: string
}> = [
  {
    label: '标准默认',
    template: DEFAULT_BILI_FILENAME_TEMPLATE,
  },
  {
    label: '多P补零归档',
    template: '{title}<_P{page:02d}_{part}>_{bvid}_{quality}',
  },
  {
    label: 'UP主分类归档',
    template: '[{author}]_{title}<_{index:02d}_{part}>_{quality}_{codec}',
  },
]

function resolvePreviewExtension(prefs: BilibiliDownloadPrefs): string {
  if (prefs.mode === 'audio_only') {
    return prefs.audio_format === 'mp3' ? '.mp3' : '.m4a'
  }
  return prefs.container === 'mkv' ? '.mkv' : '.mp4'
}

export function BiliDefaultsPanel() {
  const {
    navigate,
    biliDownloadConfig,
    biliDownloadEnabled,
    biliConfigLoaded,
    biliConfigError,
    refreshBilibiliDownloadConfig,
  } = useApp()

  const [prefs, setPrefs] = useState<BilibiliDownloadPrefs>(() =>
    loadBiliDownloadPrefs(),
  )
  const [refreshingEngine, setRefreshingEngine] = useState(false)
  const selfSavingRef = useRef(false)
  const templateInputRef = useRef<HTMLInputElement | null>(null)

  // Ensure engine config is loaded when entering defaults view
  useEffect(() => {
    if (!biliConfigLoaded) {
      void refreshBilibiliDownloadConfig()
    }
  }, [biliConfigLoaded, refreshBilibiliDownloadConfig])

  // Stay synchronized if preferences are updated in `BiliDownloadOptionsDialog`
  useEffect(() => {
    const handlePrefsSync = () => {
      if (selfSavingRef.current) return
      setPrefs(loadBiliDownloadPrefs())
    }
    window.addEventListener('bili:prefs-updated', handlePrefsSync)
    return () => {
      window.removeEventListener('bili:prefs-updated', handlePrefsSync)
    }
  }, [])

  const applyPrefsUpdate = useCallback((partial: PartialBiliDownloadPrefs) => {
    selfSavingRef.current = true
    try {
      const saved = saveBiliDownloadPrefs(partial)
      setPrefs(saved)
      return saved
    } finally {
      selfSavingRef.current = false
    }
  }, [])

  const handleResetAllPrefs = () => {
    selfSavingRef.current = true
    try {
      const saved = saveBiliDownloadPrefs({
        ...DEFAULT_BILI_DL_PREFS,
        extras: { ...DEFAULT_BILI_DL_PREFS.extras },
      })
      setPrefs(saved)
      showToast('已恢复 B 站下载全部默认偏好设置', 'info')
    } finally {
      selfSavingRef.current = false
    }
  }

  const handleRefreshEngine = async () => {
    if (refreshingEngine) return
    setRefreshingEngine(true)
    try {
      await refreshBilibiliDownloadConfig()
      showToast('已刷新下载引擎运行时配置诊断', 'info')
    } finally {
      setRefreshingEngine(false)
    }
  }

  const maxThreads = Math.max(1, Number(biliDownloadConfig.max_threads) || 10)
  const serverDefaultThreads = Math.max(
    1,
    Math.min(maxThreads, Number(biliDownloadConfig.default_threads) || 4),
  )
  const effectiveThreads =
    prefs.threads >= 1
      ? Math.min(maxThreads, prefs.threads)
      : serverDefaultThreads

  const serverDefaultTemplate =
    biliDownloadConfig.default_filename_template?.trim() ||
    DEFAULT_BILI_FILENAME_TEMPLATE
  const activeTemplateForPreview =
    prefs.filename_template.trim() || serverDefaultTemplate
  const previewExt = resolvePreviewExtension(prefs)

  const multiPagePreview = useMemo(
    () =>
      `${renderBiliFilenamePreview(
        activeTemplateForPreview,
        DEFAULT_BILI_FILENAME_SAMPLE,
      )}${previewExt}`,
    [activeTemplateForPreview, previewExt],
  )

  const singlePagePreview = useMemo(
    () =>
      `${renderBiliFilenamePreview(activeTemplateForPreview, {
        ...DEFAULT_BILI_FILENAME_SAMPLE,
        page: 1,
        total_pages: 1,
        part: DEFAULT_BILI_FILENAME_SAMPLE.title,
        index: 1,
      })}${previewExt}`,
    [activeTemplateForPreview, previewExt],
  )

  const handleInsertToken = (token: string) => {
    const input = templateInputRef.current
    const current = prefs.filename_template
    if (!input) {
      applyPrefsUpdate({ filename_template: `${current}${token}` })
      return
    }
    const start = input.selectionStart ?? current.length
    const end = input.selectionEnd ?? current.length
    const nextValue = `${current.slice(0, start)}${token}${current.slice(end)}`
    applyPrefsUpdate({ filename_template: nextValue })
    const nextCursor = start + token.length
    requestAnimationFrame(() => {
      input.focus()
      input.setSelectionRange(nextCursor, nextCursor)
    })
  }

  const enabledExtrasCount = useMemo(
    () =>
      [
        prefs.extras.danmaku,
        prefs.extras.subtitles,
        prefs.extras.cover,
        prefs.extras.embed_cover,
        prefs.extras.chapters,
        prefs.extras.metadata,
      ].filter(Boolean).length,
    [prefs.extras],
  )

  return (
    <section
      id="panel-defaults"
      aria-label="默认偏好与引擎诊断"
      className="flex flex-col gap-4.5"
    >
      {/* Compact Workspace Intro & Quick Actions Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-[18px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3.25">
        <div className="flex min-w-0 flex-1 basis-[380px] flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="bili">
              <SlidersHorizontal className="size-3" />
              <span>B 站下载全局默认规则</span>
            </Badge>

            <Badge variant="secondary">
              <span>本地偏好持久化 (sv_studio_bili_dl_prefs_v1)</span>
            </Badge>

            {enabledExtrasCount > 0 && (
              <Badge variant="accent">
                <span>默认启用 {enabledExtrasCount} 项附属资源</span>
              </Badge>
            )}
          </div>

          <p className="m-0 text-xs leading-relaxed text-[var(--text-secondary)]">
            在此预设 B 站下载工作站的默认输出流模式、封装容器、弹幕字幕刮削附件、文件命名模板与多线程参数；修改即时生效，且可在每次选集入队前单独微调。
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={handleResetAllPrefs}
          >
            <RotateCcw className="size-3.5" />
            <span>恢复全部默认</span>
          </Button>

          <Button
            type="button"
            variant="bili"
            size="sm"
            onClick={() => navigate('bili', 'parser')}
          >
            <Tv2 className="size-3.75" />
            <span>前往解析与选集</span>
            <ArrowRight className="size-3.5" />
          </Button>
        </div>
      </div>

      {/* Main Preferences Grid: Stream/Sidecars + Visual Filename Template Builder */}
      <div className="grid grid-cols-1 gap-4.5 lg:grid-cols-12">
        {/* Left Column (6 cols): Stream Mode, Container, Audio & Sidecar Extras */}
        <div className="flex flex-col gap-4.5 lg:col-span-6">
          {/* Card 1: Stream Mode, Container & Audio Format */}
          <Card className="flex flex-col gap-4 p-5.5">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <span className="plat-avatar-bilibili grid size-9.5 shrink-0 place-items-center rounded-[11px] text-white">
                  <Film className="size-4.5" />
                </span>
                <div>
                  <h2 className="m-0 text-[0.98rem] leading-snug font-bold">
                    默认流模式与封装容器
                  </h2>
                  <p className="mt-0.5 mb-0 text-xs text-[var(--text-muted)]">
                    打开选集下载配置弹窗时的初始流合并与容器预设
                  </p>
                </div>
              </div>
            </div>

            {/* Stream Mode Selector */}
            <div className="flex flex-col gap-1.75">
              <Label>默认轨道模式</Label>
              <div
                role="radiogroup"
                aria-label="默认下载流模式"
                className="grid grid-cols-1 gap-2 sm:grid-cols-3"
              >
                {STREAM_MODE_OPTIONS.map((opt) => {
                  const selected = prefs.mode === opt.value
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      onClick={() => applyPrefsUpdate({ mode: opt.value })}
                      className={cn(
                        'flex cursor-pointer flex-col gap-0.75 rounded-[12px] border p-2.75 text-left transition-all outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]',
                        selected
                          ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]',
                      )}
                    >
                      <span className="text-[0.83rem] font-bold">
                        {opt.label}
                      </span>
                      <span className="text-[0.7rem] leading-snug text-[var(--text-muted)]">
                        {opt.desc}
                      </span>
                    </button>
                  )
                })}
              </div>
            </div>

            {/* Container & Audio Format */}
            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
              <div className="flex flex-col gap-1.75">
                <Label>视频输出容器</Label>
                <div className="grid grid-cols-2 gap-1.5 rounded-[11px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-1">
                  {(['mp4', 'mkv'] as const).map(
                    (c: BilibiliDownloadContainer) => {
                      const active = prefs.container === c
                      return (
                        <button
                          key={c}
                          type="button"
                          onClick={() => applyPrefsUpdate({ container: c })}
                          className={cn(
                            'cursor-pointer rounded-[8px] border px-2.5 py-1.5 text-xs font-bold uppercase transition-all outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]',
                            active
                              ? 'border-[var(--accent-border)] bg-[var(--bg-surface-solid)] text-[var(--accent-text)] shadow-xs'
                              : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                          )}
                        >
                          {c.toUpperCase()}
                        </button>
                      )
                    },
                  )}
                </div>
                {biliConfigLoaded &&
                  !biliDownloadConfig.ffmpeg_available &&
                  prefs.container === 'mkv' && (
                    <span className="text-[0.71rem] text-[var(--warning)]">
                      提示：当前服务端未检测到 FFmpeg，纯 Go 混流将自动输出兼容的
                      fMP4 (.mp4)。
                    </span>
                  )}
              </div>

              <div className="flex flex-col gap-1.75">
                <Label className="flex items-center gap-1.5">
                  <Music className="size-3.5 text-[var(--text-muted)]" />
                  <span>仅音频输出格式</span>
                </Label>
                <div className="grid grid-cols-2 gap-1.5 rounded-[11px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-1">
                  {(
                    [
                      { value: 'original', label: '原音轨' },
                      { value: 'mp3', label: 'MP3' },
                    ] as const
                  ).map(
                    (item: {
                      value: BilibiliDownloadAudioFormat
                      label: string
                    }) => {
                      const active = prefs.audio_format === item.value
                      return (
                        <button
                          key={item.value}
                          type="button"
                          onClick={() =>
                            applyPrefsUpdate({ audio_format: item.value })
                          }
                          className={cn(
                            'cursor-pointer rounded-[8px] border px-2.5 py-1.5 text-xs font-bold transition-all outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]',
                            active
                              ? 'border-[var(--accent-border)] bg-[var(--bg-surface-solid)] text-[var(--accent-text)] shadow-xs'
                              : 'border-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                          )}
                        >
                          {item.label}
                        </button>
                      )
                    },
                  )}
                </div>
                {biliConfigLoaded &&
                  !biliDownloadConfig.ffmpeg_available &&
                  prefs.audio_format === 'mp3' && (
                    <span className="text-[0.71rem] text-[var(--warning)]">
                      提示：MP3 重编码需服务端安装 FFmpeg，未安装时将保留无损原音轨。
                    </span>
                  )}
              </div>
            </div>
          </Card>

          {/* Card 2: Sidecar Extras */}
          <Card className="flex flex-col gap-3.5 p-5.5">
            <div className="flex items-center justify-between gap-3">
              <div>
                <h2 className="m-0 text-[0.98rem] leading-snug font-bold">
                  默认弹幕、字幕与元数据附属项
                </h2>
                <p className="mt-0.5 mb-0 text-xs text-[var(--text-muted)]">
                  随音视频任务同步抓取并打包在「下载完成」附件芯片中
                </p>
              </div>
              <Badge variant={enabledExtrasCount > 0 ? 'accent' : 'neutral'}>
                {enabledExtrasCount} / 6 已开启
              </Badge>
            </div>

            <div className="flex flex-col gap-2.25">
              {/* 1. Danmaku */}
              <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3.25 py-2.5">
                <div className="flex min-w-0 flex-1 items-center gap-2.5">
                  <Switch
                    id="prefExtraDanmaku"
                    checked={prefs.extras.danmaku}
                    onCheckedChange={(checked) =>
                      applyPrefsUpdate({ extras: { danmaku: checked } })
                    }
                  />
                  <label
                    htmlFor="prefExtraDanmaku"
                    className="flex min-w-0 cursor-pointer flex-col"
                  >
                    <span className="text-[0.83rem] font-semibold">
                      下载弹幕文件
                    </span>
                    <span className="text-[0.71rem] text-[var(--text-muted)]">
                      支持 ASS 特效排版弹幕或 B 站原生 XML 弹幕
                    </span>
                  </label>
                </div>
                <Select
                  value={prefs.extras.danmaku_format}
                  onValueChange={(val) =>
                    applyPrefsUpdate({
                      extras: { danmaku_format: val as BilibiliDanmakuFormat },
                    })
                  }
                >
                  <SelectTrigger
                    size="sm"
                    aria-label="弹幕格式"
                    className="w-[102px]"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="ass">ASS 弹幕</SelectItem>
                    <SelectItem value="xml">XML 原生</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              {/* 2. Subtitles */}
              <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3.25 py-2.5">
                <div className="flex min-w-0 flex-1 items-center gap-2.5">
                  <Switch
                    id="prefExtraSubtitles"
                    checked={prefs.extras.subtitles}
                    onCheckedChange={(checked) =>
                      applyPrefsUpdate({ extras: { subtitles: checked } })
                    }
                  />
                  <label
                    htmlFor="prefExtraSubtitles"
                    className="flex min-w-0 cursor-pointer flex-col"
                  >
                    <span className="text-[0.83rem] font-semibold">
                      下载 CC / AI 字幕
                    </span>
                    <span className="text-[0.71rem] text-[var(--text-muted)]">
                      自动导出多语种外挂字幕（需作品存在字幕轨）
                    </span>
                  </label>
                </div>
                <Select
                  value={prefs.extras.subtitle_format}
                  onValueChange={(val) =>
                    applyPrefsUpdate({
                      extras: {
                        subtitle_format: val as BilibiliSubtitleFormat,
                      },
                    })
                  }
                >
                  <SelectTrigger
                    size="sm"
                    aria-label="字幕格式"
                    className="w-[102px]"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="srt">SRT 通用</SelectItem>
                    <SelectItem value="ass">ASS 样式</SelectItem>
                    <SelectItem value="json">JSON 原始</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              {/* 3. Metadata NFO / JSON */}
              <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3.25 py-2.5">
                <div className="flex min-w-0 flex-1 items-center gap-2.5">
                  <Switch
                    id="prefExtraMetadata"
                    checked={prefs.extras.metadata}
                    onCheckedChange={(checked) =>
                      applyPrefsUpdate({ extras: { metadata: checked } })
                    }
                  />
                  <label
                    htmlFor="prefExtraMetadata"
                    className="flex min-w-0 cursor-pointer flex-col"
                  >
                    <span className="text-[0.83rem] font-semibold">
                      导出媒体库刮削元数据
                    </span>
                    <span className="text-[0.71rem] text-[var(--text-muted)]">
                      适配 Jellyfin / Emby / Kodi 的 NFO 或结构化 JSON
                    </span>
                  </label>
                </div>
                <Select
                  value={prefs.extras.metadata_format}
                  onValueChange={(val) =>
                    applyPrefsUpdate({
                      extras: {
                        metadata_format: val as BilibiliMetadataFormat,
                      },
                    })
                  }
                >
                  <SelectTrigger
                    size="sm"
                    aria-label="元数据格式"
                    className="w-[102px]"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="nfo">NFO 刮削</SelectItem>
                    <SelectItem value="json">JSON 详情</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              {/* 4-6. Cover, Embed Cover, Chapters */}
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                <label
                  htmlFor="prefExtraCover"
                  className="flex cursor-pointer items-center justify-between gap-2 rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2.5"
                >
                  <div className="flex flex-col">
                    <span className="text-[0.81rem] font-semibold">
                      独立封面图
                    </span>
                    <span className="text-[0.68rem] text-[var(--text-muted)]">
                      保存高清原图
                    </span>
                  </div>
                  <Switch
                    id="prefExtraCover"
                    checked={prefs.extras.cover}
                    onCheckedChange={(checked) =>
                      applyPrefsUpdate({ extras: { cover: checked } })
                    }
                  />
                </label>

                <label
                  htmlFor="prefExtraEmbedCover"
                  className="flex cursor-pointer items-center justify-between gap-2 rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2.5"
                >
                  <div className="flex flex-col">
                    <span className="text-[0.81rem] font-semibold">
                      内嵌封面
                    </span>
                    <span className="text-[0.68rem] text-[var(--text-muted)]">
                      需 FFmpeg 支持
                    </span>
                  </div>
                  <Switch
                    id="prefExtraEmbedCover"
                    checked={prefs.extras.embed_cover}
                    onCheckedChange={(checked) =>
                      applyPrefsUpdate({ extras: { embed_cover: checked } })
                    }
                  />
                </label>

                <label
                  htmlFor="prefExtraChapters"
                  className="flex cursor-pointer items-center justify-between gap-2 rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2.5"
                >
                  <div className="flex flex-col">
                    <span className="text-[0.81rem] font-semibold">
                      章节时间轴
                    </span>
                    <span className="text-[0.68rem] text-[var(--text-muted)]">
                      导出视频分段点
                    </span>
                  </div>
                  <Switch
                    id="prefExtraChapters"
                    checked={prefs.extras.chapters}
                    onCheckedChange={(checked) =>
                      applyPrefsUpdate({ extras: { chapters: checked } })
                    }
                  />
                </label>
              </div>
            </div>
          </Card>
        </div>

        {/* Right Column (6 cols): Visual Filename Template Builder & Transmission Acceleration */}
        <div className="flex flex-col gap-4.5 lg:col-span-6">
          {/* Card 3: Visual Filename Template Builder */}
          <Card className="flex flex-col gap-4 p-5.5">
            <div className="flex flex-wrap items-start justify-between gap-2.5">
              <div className="flex items-center gap-2.5">
                <span className="grid size-9.5 shrink-0 place-items-center rounded-[11px] bg-[var(--accent-soft)] text-[var(--accent-text)]">
                  <FileText className="size-4.5" />
                </span>
                <div>
                  <h2 className="m-0 text-[0.98rem] leading-snug font-bold">
                    可视化文件命名模板构建器
                  </h2>
                  <p className="mt-0.5 mb-0 text-xs text-[var(--text-muted)]">
                    支持{' '}
                    <code className="rounded bg-[var(--bg-subtle)] px-1 py-0.5 text-[0.7rem]">
                      {'<...>'}
                    </code>{' '}
                    可选段（单 P 自动省略）与{' '}
                    <code className="rounded bg-[var(--bg-subtle)] px-1 py-0.5 text-[0.7rem]">
                      :02d
                    </code>{' '}
                    零填充序号
                  </p>
                </div>
              </div>

              <Button
                type="button"
                variant="subtle"
                size="xs"
                onClick={() => applyPrefsUpdate({ filename_template: '' })}
                disabled={!prefs.filename_template}
                title={`重置为服务端默认模板：${serverDefaultTemplate}`}
              >
                <RotateCcw className="size-3" />
                <span>重置为默认模板</span>
              </Button>
            </div>

            {/* Template Input + Quick Presets */}
            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label htmlFor="biliDefaultFilenameTemplate">
                  <span>命名规则表达式</span>
                  {!prefs.filename_template.trim() && (
                    <Badge
                      variant="secondary"
                      className="px-1.75 py-0 text-[0.66rem]"
                    >
                      跟随默认模板
                    </Badge>
                  )}
                </Label>
                <div className="flex flex-wrap items-center gap-1">
                  {TEMPLATE_PRESETS.map((preset) => (
                    <button
                      key={preset.label}
                      type="button"
                      onClick={() =>
                        applyPrefsUpdate({ filename_template: preset.template })
                      }
                      className={cn(
                        'cursor-pointer rounded-full border px-2 py-0.5 text-[0.69rem] font-semibold transition-colors',
                        activeTemplateForPreview === preset.template
                          ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]',
                      )}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              </div>

              <Input
                ref={templateInputRef}
                id="biliDefaultFilenameTemplate"
                type="text"
                spellCheck={false}
                placeholder={serverDefaultTemplate}
                value={prefs.filename_template}
                onChange={(e) =>
                  applyPrefsUpdate({ filename_template: e.target.value })
                }
                className="font-mono text-xs"
              />
            </div>

            {/* Clickable Variable Token Chips */}
            <div className="flex flex-col gap-1.75">
              <span className="text-xs font-semibold text-[var(--text-secondary)]">
                点击插入占位变量（插入至光标位置）：
              </span>
              <div className="flex flex-wrap gap-1.5">
                {FILENAME_TEMPLATE_TOKENS.map((item) => (
                  <button
                    key={item.token}
                    type="button"
                    onClick={() => handleInsertToken(item.token)}
                    title={`${item.description}（示例：${item.example}）`}
                    className="group inline-flex cursor-pointer items-center gap-1 rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2 py-1 text-xs transition-all hover:border-[var(--accent-border)] hover:bg-[var(--accent-soft)] focus-visible:ring-2 focus-visible:ring-[var(--border-focus)] focus-visible:outline-none"
                  >
                    <code className="font-mono text-[0.71rem] font-semibold text-[var(--accent-text)]">
                      {item.token}
                    </code>
                    <span className="text-[0.69rem] text-[var(--text-muted)] group-hover:text-[var(--text-primary)]">
                      {item.label}
                    </span>
                  </button>
                ))}
              </div>
            </div>

            {/* Live Go-Parity Filename Preview */}
            <div className="flex flex-col gap-2 rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-bold text-[var(--text-primary)]">
                  实时渲染预览（与后端 Go 模板引擎 1:1 一致）
                </span>
                <Badge variant="neutral" className="px-2 py-0 text-[0.67rem]">
                  自动清理非法路径字符
                </Badge>
              </div>

              <div className="flex flex-col gap-1.5 text-xs">
                <div className="flex flex-col gap-0.5 rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
                  <span className="text-[0.68rem] font-semibold text-[var(--text-muted)]">
                    多 P / 剧集单集示例（P2 / 共 12 集）：
                  </span>
                  <code
                    data-testid="bili-template-preview-multi"
                    className="font-mono text-[0.76rem] leading-relaxed break-all text-[var(--text-primary)]"
                  >
                    {multiPagePreview}
                  </code>
                </div>

                <div className="flex flex-col gap-0.5 rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
                  <span className="text-[0.68rem] font-semibold text-[var(--text-muted)]">
                    单 P 投稿自动折叠示例（共 1 集）：
                  </span>
                  <code
                    data-testid="bili-template-preview-single"
                    className="font-mono text-[0.76rem] leading-relaxed break-all text-[var(--text-secondary)]"
                  >
                    {singlePagePreview}
                  </code>
                </div>
              </div>
            </div>
          </Card>

          {/* Card 4: Threads, Speed Limit & CDN Mirror Fallback */}
          <Card className="flex flex-col gap-4 p-5.5">
            <div className="flex items-center gap-2.5">
              <span className="grid size-9.5 shrink-0 place-items-center rounded-[11px] bg-[var(--accent-soft)] text-[var(--accent-text)]">
                <Gauge className="size-4.5" />
              </span>
              <div>
                <h2 className="m-0 text-[0.98rem] leading-snug font-bold">
                  多线程分片加速与网络容错
                </h2>
                <p className="mt-0.5 mb-0 text-xs text-[var(--text-muted)]">
                  单任务 HTTP Range 并发线程数、带宽限流与 CDN 镜像回退
                </p>
              </div>
            </div>

            {/* Threads Slider (1..max_threads) */}
            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label htmlFor="prefBiliThreads">
                  <span>单任务分片线程数</span>
                  <Badge variant="accent" className="px-2 py-0 tabular-nums">
                    {effectiveThreads} 线程
                    {prefs.threads === 0 ? ' (服务端默认)' : ''}
                  </Badge>
                </Label>
                {prefs.threads !== 0 && (
                  <button
                    type="button"
                    onClick={() => applyPrefsUpdate({ threads: 0 })}
                    className="cursor-pointer text-xs font-medium text-[var(--accent-text)] hover:underline"
                  >
                    跟随服务端默认 ({serverDefaultThreads})
                  </button>
                )}
              </div>

              <div className="flex items-center gap-3">
                <span className="text-xs font-medium text-[var(--text-muted)] tabular-nums">
                  1
                </span>
                <input
                  id="prefBiliThreads"
                  type="range"
                  min={1}
                  max={maxThreads}
                  step={1}
                  value={effectiveThreads}
                  onChange={(e) =>
                    applyPrefsUpdate({
                      threads: Math.max(
                        1,
                        Math.min(maxThreads, Number(e.target.value) || 1),
                      ),
                    })
                  }
                  className="h-2 flex-1 cursor-pointer accent-[var(--accent)]"
                />
                <span className="text-xs font-medium text-[var(--text-muted)] tabular-nums">
                  {maxThreads}
                </span>
              </div>
            </div>

            {/* Speed Limit (KB/s) */}
            <div className="flex flex-col gap-1.75">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label htmlFor="prefBiliSpeedLimit">
                  <span>单任务下载限速 (KB/s)</span>
                  <span className="font-normal text-[var(--text-muted)]">
                    0 表示不限速
                  </span>
                </Label>
                <div className="flex flex-wrap items-center gap-1">
                  {SPEED_LIMIT_PRESETS.map((preset) => (
                    <button
                      key={preset.value}
                      type="button"
                      onClick={() =>
                        applyPrefsUpdate({ speed_limit_kb: preset.value })
                      }
                      className={cn(
                        'cursor-pointer rounded-full border px-2 py-0.5 text-[0.69rem] font-semibold transition-colors tabular-nums',
                        prefs.speed_limit_kb === preset.value
                          ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                      )}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              </div>

              <Input
                id="prefBiliSpeedLimit"
                type="number"
                min={0}
                step={512}
                placeholder="0（不限速）"
                value={prefs.speed_limit_kb === 0 ? '' : prefs.speed_limit_kb}
                onChange={(e) => {
                  const raw = e.target.value.trim()
                  const parsed = raw === '' ? 0 : Math.max(0, Math.floor(Number(raw) || 0))
                  applyPrefsUpdate({ speed_limit_kb: parsed })
                }}
                className="font-mono text-xs tabular-nums"
              />
            </div>

            {/* CDN Mirror Auto Fallback */}
            <label
              htmlFor="prefCdnMirrorFallback"
              className="flex cursor-pointer items-center justify-between gap-3 rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3.5 py-2.75"
            >
              <div className="flex flex-col gap-0.5">
                <span className="text-[0.84rem] font-semibold">
                  CDN 镜像节点自动回退
                </span>
                <span className="text-xs text-[var(--text-muted)]">
                  主节点连接超时、断流或触发 403/5xx 时自动平滑切换备用镜像节点
                </span>
              </div>
              <Switch
                id="prefCdnMirrorFallback"
                checked={prefs.cdn_mirror_fallback}
                onCheckedChange={(checked) =>
                  applyPrefsUpdate({ cdn_mirror_fallback: checked })
                }
              />
            </label>
          </Card>
        </div>
      </div>

      {/* Read-Only Download Engine Diagnostics Card (`/api/v1/bilibili/downloads/config`) */}
      <Card className="flex flex-col gap-4 p-5.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.75">
            <span className="grid size-10 shrink-0 place-items-center rounded-[12px] bg-[var(--accent-soft)] text-[var(--accent-text)]">
              <Cpu className="size-4.5" />
            </span>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="m-0 text-[1rem] leading-snug font-bold">
                  服务端 B 站下载引擎能力诊断
                </h2>
                <code className="rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[0.7rem] text-[var(--text-muted)]">
                  GET /api/v1/bilibili/downloads/config
                </code>
              </div>
              <p className="mt-0.5 mb-0 text-xs text-[var(--text-muted)]">
                只读探针：实时反映后端环境变量与宿主环境混流器能力
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <Badge
              variant={
                !biliConfigLoaded
                  ? 'neutral'
                  : !biliDownloadEnabled
                    ? 'warn'
                    : biliDownloadConfig.ffmpeg_available
                      ? 'success'
                      : 'accent'
              }
            >
              {!biliConfigLoaded ? (
                <span>探测中...</span>
              ) : !biliDownloadEnabled ? (
                <>
                  <AlertTriangle className="size-3" />
                  <span>落盘引擎已关闭</span>
                </>
              ) : biliDownloadConfig.ffmpeg_available ? (
                <>
                  <CheckCircle2 className="size-3" />
                  <span>FFmpeg 完整混流就绪</span>
                </>
              ) : (
                <>
                  <Cpu className="size-3" />
                  <span>纯 Go fMP4 零依赖模式</span>
                </>
              )}
            </Badge>

            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => void handleRefreshEngine()}
              disabled={refreshingEngine}
            >
              <RefreshCw
                className={cn('size-3.75', refreshingEngine && 'animate-spin')}
              />
              <span>刷新诊断</span>
            </Button>
          </div>
        </div>

        {biliConfigError && (
          <Alert variant="warning">
            <div className="flex items-center gap-2">
              <AlertTriangle className="size-4 shrink-0 text-[var(--warning)]" />
              <div>
                <AlertTitle>下载引擎配置探测异常</AlertTitle>
                <AlertDescription>{biliConfigError}</AlertDescription>
              </div>
            </div>
          </Alert>
        )}

        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          <div className="flex flex-col gap-1 rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3.25 py-2.75">
            <span className="text-[0.7rem] text-[var(--text-muted)]">
              落盘引擎 (enabled)
            </span>
            <strong
              className={cn(
                'text-[0.86rem] font-bold',
                biliDownloadConfig.enabled
                  ? 'text-[var(--success)]'
                  : 'text-[var(--warning)]',
              )}
            >
              {biliDownloadConfig.enabled ? '已启用' : '已禁用 (off)'}
            </strong>
          </div>

          <div className="flex flex-col gap-1 rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3.25 py-2.75">
            <span className="text-[0.7rem] text-[var(--text-muted)]">
              FFmpeg 状态与版本
            </span>
            <strong
              title={
                biliDownloadConfig.ffmpeg_version ||
                (biliDownloadConfig.ffmpeg_available ? '已安装' : '未检测到')
              }
              className="truncate text-[0.86rem] font-bold text-[var(--text-primary)]"
            >
              {biliDownloadConfig.ffmpeg_available
                ? biliDownloadConfig.ffmpeg_version || '可用 (已检测)'
                : '未安装 (降级 fMP4)'}
            </strong>
          </div>

          <div className="flex flex-col gap-1 rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3.25 py-2.75">
            <span className="text-[0.7rem] text-[var(--text-muted)]">
              混流模式 (mux_mode)
            </span>
            <strong className="font-mono text-[0.86rem] font-bold uppercase text-[var(--text-primary)]">
              {biliDownloadConfig.mux_mode || 'fmp4'}
            </strong>
          </div>

          <div className="flex flex-col gap-1 rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3.25 py-2.75">
            <span className="text-[0.7rem] text-[var(--text-muted)]">
              队列 / 混流并发上限
            </span>
            <strong className="text-[0.86rem] font-bold text-[var(--text-primary)] tabular-nums">
              {biliDownloadConfig.max_concurrency} 下载 /{' '}
              {biliDownloadConfig.merge_concurrency} 混流
            </strong>
          </div>

          <div className="flex flex-col gap-1 rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3.25 py-2.75">
            <span className="text-[0.7rem] text-[var(--text-muted)]">
              单任务线程 (默认 / 上限)
            </span>
            <strong className="text-[0.86rem] font-bold text-[var(--text-primary)] tabular-nums">
              {biliDownloadConfig.default_threads} /{' '}
              {biliDownloadConfig.max_threads} 线程
            </strong>
          </div>

          <div className="flex flex-col gap-1 rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3.25 py-2.75">
            <span className="text-[0.7rem] text-[var(--text-muted)]">
              分片块大小 (chunk_size)
            </span>
            <strong className="text-[0.86rem] font-bold text-[var(--text-primary)] tabular-nums">
              {biliDownloadConfig.chunk_size_mb} MiB
            </strong>
          </div>
        </div>
      </Card>
    </section>
  )
}

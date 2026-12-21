import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowUpRight,
  ChevronDown,
  ListVideo,
  Loader2,
  Search,
  Settings2,
  Square,
  Zap,
} from 'lucide-react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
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
import { parseByPlatform } from '@/lib/api'
import { useApp } from '@/lib/app-context'
import {
  loadBiliDownloadPrefs,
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
  CreateBilibiliDownloadPayload,
  MediaData,
  MediaExtra,
  NormalizedBilibiliEpisode,
} from '@/lib/types'
import { cn } from '@/lib/utils'
import {
  buildBilibiliEnginePayloadOptions,
  DISABLED_BATCH_HINT,
  DISABLED_ENGINE_HINT,
  getEpisodeIdentityKeys,
  MAX_LOAD_ALL_ITEMS,
  MAX_LOAD_ALL_PAGES,
  normalizeBilibiliEpisodes,
  resolveCanonicalBilibiliUrl,
  resolveCollectionPaginationTarget,
  type NormalizedAudioTrack,
  type NormalizedVideoStream,
} from './media-helpers'

const MODE_SHORT_LABELS: Record<string, string> = {
  video_audio: '音画合并',
  video_only: '仅视频',
  audio_only: '仅音频',
}

// ==================== Bilibili Collapsible Advanced Download Drawer ====================

export interface BilibiliDownloadDrawerProps {
  media: MediaData
  extra: MediaExtra
  sourceUrl?: string
  selectedVideo: NormalizedVideoStream | null
  selectedAudio: NormalizedAudioTrack | null
  prefs: BilibiliDownloadPrefs
  onPrefsChange: (next: BilibiliDownloadPrefs) => void
}

export function BilibiliDownloadDrawer({
  media,
  extra,
  sourceUrl,
  selectedVideo,
  selectedAudio,
  prefs,
  onPrefsChange,
}: BilibiliDownloadDrawerProps) {
  const {
    biliDownloadConfig,
    biliDownloadEnabled,
    enqueueBilibiliDownload,
    prefillBilibiliDownload,
  } = useApp()

  const [open, setOpen] = useState(false)
  const [submitBusy, setSubmitBusy] = useState(false)

  const maxThreads = Number(biliDownloadConfig.max_threads) || 10
  const defaultThreads = Number(biliDownloadConfig.default_threads) || 4
  const displayThreads =
    prefs.threads > 0
      ? Math.min(maxThreads, Math.max(1, prefs.threads))
      : defaultThreads

  const updatePrefs = (partial: PartialBiliDownloadPrefs) => {
    const saved = saveBiliDownloadPrefs(partial)
    onPrefsChange(saved)
  }

  const summaryText = useMemo(() => {
    const mode = prefs.mode || 'video_audio'
    let fmtPart = prefs.container.toUpperCase()
    if (mode === 'audio_only') {
      fmtPart = prefs.audio_format === 'mp3' ? 'MP3' : '原音轨'
    }
    const modePart = MODE_SHORT_LABELS[mode] || '音画合并'
    const pillParts = [fmtPart, modePart]
    if (selectedVideo?.label) {
      pillParts.push(selectedVideo.label)
    }
    if (displayThreads > 0) {
      pillParts.push(`${displayThreads} 线程`)
    }
    const enabledExtras = [
      prefs.extras.cover && '封面',
      prefs.extras.embed_cover && '内封',
      prefs.extras.subtitles && '字幕',
      prefs.extras.danmaku && '弹幕',
      prefs.extras.chapters && '章节',
      prefs.extras.metadata && '元数据',
    ].filter((x): x is string => Boolean(x))

    if (enabledExtras.length > 0) {
      pillParts.push(
        enabledExtras.length <= 2
          ? `含${enabledExtras.join('/')}`
          : `附属×${enabledExtras.length}`,
      )
    }
    return pillParts.join(' · ')
  }, [displayThreads, prefs, selectedVideo])

  const handleSubmitWithDrawerPrefs = async () => {
    if (!biliDownloadEnabled) {
      showToast(DISABLED_ENGINE_HINT, 'error')
      return
    }
    const targetUrl = resolveCanonicalBilibiliUrl(media, extra, sourceUrl)
    if (!targetUrl) {
      showToast('缺少有效的 B 站目标链接，无法提交下载任务', 'error')
      return
    }
    const engineOpts = buildBilibiliEnginePayloadOptions(
      prefs,
      biliDownloadConfig,
      selectedVideo,
      selectedAudio,
    )
    setSubmitBusy(true)
    try {
      await enqueueBilibiliDownload(
        { url: targetUrl, ...engineOpts },
        { navigateToTab: false },
      )
    } finally {
      setSubmitBusy(false)
    }
  }

  const handleOpenInDownloadsTab = () => {
    const targetUrl = resolveCanonicalBilibiliUrl(media, extra, sourceUrl)
    if (!targetUrl) {
      showToast('缺少有效的 B 站目标链接', 'error')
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

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className={cn(
        'overflow-hidden rounded-[16px] border bg-[var(--bg-subtle)] transition-colors',
        open ? 'border-[var(--border-strong)]' : 'border-[var(--border-subtle)]',
      )}
    >
      <CollapsibleTrigger asChild>
        <button
          type="button"
          className="flex w-full cursor-pointer flex-wrap items-center justify-between gap-2.5 bg-[linear-gradient(90deg,rgba(251,114,153,0.08),rgba(0,174,236,0.06)_55%,transparent)] px-4 py-2.5 text-left transition-colors hover:bg-[linear-gradient(90deg,rgba(251,114,153,0.13),rgba(0,174,236,0.1)_60%,transparent)]"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Settings2 className="size-4 shrink-0 text-[#fb7299]" />
            <strong className="text-[0.88rem] text-[var(--text-primary)]">
              高级下载参数与附属资源
            </strong>
            <span className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-input)] px-2.5 py-0.5 text-xs text-[var(--text-secondary)]">
              {summaryText}
            </span>
          </div>
          <span className="inline-flex items-center gap-1 text-xs text-[var(--text-muted)]">
            <span>{open ? '收起配置' : '展开配置'}</span>
            <ChevronDown
              className={cn(
                'size-4 transition-transform duration-200',
                open && 'rotate-180',
              )}
            />
          </span>
        </button>
      </CollapsibleTrigger>

      <CollapsibleContent className="border-t border-[var(--border-subtle)] p-4">
        <div className="flex flex-col gap-3.5">
          {/* Core Parameters Grid */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
            <div className="flex flex-col gap-1.5">
              <Label>下载模式</Label>
              <Select
                value={prefs.mode}
                onValueChange={(val) =>
                  updatePrefs({ mode: val as BilibiliDownloadMode })
                }
              >
                <SelectTrigger size="sm">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="video_audio">音视频合并 (推荐)</SelectItem>
                  <SelectItem value="video_only">仅视频 (无声)</SelectItem>
                  <SelectItem value="audio_only">仅音频</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="flex flex-col gap-1.5">
              <Label>封装容器</Label>
              <Select
                value={prefs.container}
                disabled={prefs.mode === 'audio_only'}
                onValueChange={(val) =>
                  updatePrefs({ container: val as BilibiliDownloadContainer })
                }
              >
                <SelectTrigger size="sm">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="mp4">MP4 (通用兼容)</SelectItem>
                  <SelectItem value="mkv">MKV (多轨/章节友好)</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="flex flex-col gap-1.5">
              <Label>音频格式</Label>
              <Select
                value={prefs.audio_format}
                onValueChange={(val) =>
                  updatePrefs({
                    audio_format: val as BilibiliDownloadAudioFormat,
                  })
                }
              >
                <SelectTrigger size="sm">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="original">原音轨 (无损直出)</SelectItem>
                  <SelectItem value="mp3">转码 MP3 (需 FFmpeg)</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="flex flex-col gap-1.5">
              <Label>并发线程 (1-{maxThreads})</Label>
              <Input
                type="number"
                min={1}
                max={maxThreads}
                value={displayThreads}
                className="h-8.5 rounded-[10px] text-[0.83rem]"
                onChange={(e) => {
                  const parsed = Number.parseInt(e.target.value, 10)
                  const threads =
                    Number.isFinite(parsed) && parsed >= 1
                      ? Math.min(maxThreads, Math.max(1, parsed))
                      : 0
                  updatePrefs({ threads })
                }}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <Label>限速 (KB/s, 0不限)</Label>
              <Input
                type="number"
                min={0}
                step={100}
                value={prefs.speed_limit_kb}
                placeholder="0 表示不限速"
                className="h-8.5 rounded-[10px] text-[0.83rem]"
                onChange={(e) => {
                  const parsed = Number.parseInt(e.target.value, 10)
                  const speed =
                    Number.isFinite(parsed) && parsed >= 0 ? parsed : 0
                  updatePrefs({ speed_limit_kb: speed })
                }}
              />
            </div>
          </div>

          {/* Filename Template + CDN Fallback */}
          <div className="grid grid-cols-1 items-start gap-3 lg:grid-cols-[minmax(0,1.5fr)_minmax(240px,1fr)]">
            <div className="flex flex-col gap-1.5">
              <Label>文件名模板</Label>
              <Input
                type="text"
                value={prefs.filename_template}
                placeholder={
                  biliDownloadConfig.default_filename_template ||
                  '{title}<_P{page}_{part}>_{bvid}_{quality}'
                }
                className="h-8.5 rounded-[10px] text-[0.83rem]"
                onChange={(e) =>
                  updatePrefs({ filename_template: e.target.value })
                }
              />
              <span className="text-[0.72rem] text-[var(--text-muted)]">
                支持变量: {'{title}'} {'{part}'} {'{page}'} {'{bvid}'}{' '}
                {'{quality}'} {'{codec}'} {'{author}'}，可选段 {'<...>'}
              </span>
            </div>

            <label className="flex cursor-pointer items-center gap-3 self-center rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-input)] px-3 py-2.5 transition-colors hover:border-[var(--accent-border)]">
              <Switch
                checked={prefs.cdn_mirror_fallback}
                onCheckedChange={(checked) =>
                  updatePrefs({ cdn_mirror_fallback: Boolean(checked) })
                }
              />
              <div className="min-w-0">
                <div className="text-[0.83rem] font-semibold text-[var(--text-primary)]">
                  CDN 镜像自动回退
                </div>
                <div className="text-[0.73rem] text-[var(--text-muted)]">
                  遇限速节点自动切换可用镜像源
                </div>
              </div>
            </label>
          </div>

          {/* Extra Assets Packager */}
          <div className="flex flex-col gap-2.5 rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
            <div className="text-xs font-bold text-[var(--text-secondary)]">
              附加资源打包（随下载任务一并拉取保存）
            </div>
            <div className="flex flex-wrap items-center gap-2.5">
              <label className="inline-flex h-8 cursor-pointer items-center gap-2 rounded-[9px] border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 text-xs text-[var(--text-secondary)]">
                <Checkbox
                  checked={prefs.extras.cover}
                  onCheckedChange={(c) =>
                    updatePrefs({ extras: { cover: Boolean(c) } })
                  }
                />
                <span>封面图</span>
              </label>

              <label className="inline-flex h-8 cursor-pointer items-center gap-2 rounded-[9px] border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 text-xs text-[var(--text-secondary)]">
                <Checkbox
                  checked={prefs.extras.embed_cover}
                  onCheckedChange={(c) =>
                    updatePrefs({ extras: { embed_cover: Boolean(c) } })
                  }
                />
                <span>内嵌封面</span>
              </label>

              <div className="inline-flex items-center gap-1.5">
                <label className="inline-flex h-8 cursor-pointer items-center gap-2 rounded-[9px] border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 text-xs text-[var(--text-secondary)]">
                  <Checkbox
                    checked={prefs.extras.subtitles}
                    onCheckedChange={(c) =>
                      updatePrefs({ extras: { subtitles: Boolean(c) } })
                    }
                  />
                  <span>字幕</span>
                </label>
                <Select
                  value={prefs.extras.subtitle_format}
                  disabled={!prefs.extras.subtitles}
                  onValueChange={(val) =>
                    updatePrefs({
                      extras: {
                        subtitle_format: val as BilibiliSubtitleFormat,
                      },
                    })
                  }
                >
                  <SelectTrigger size="sm" className="h-8 w-[82px]">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="srt">SRT</SelectItem>
                    <SelectItem value="ass">ASS</SelectItem>
                    <SelectItem value="json">JSON</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <div className="inline-flex items-center gap-1.5">
                <label className="inline-flex h-8 cursor-pointer items-center gap-2 rounded-[9px] border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 text-xs text-[var(--text-secondary)]">
                  <Checkbox
                    checked={prefs.extras.danmaku}
                    onCheckedChange={(c) =>
                      updatePrefs({ extras: { danmaku: Boolean(c) } })
                    }
                  />
                  <span>弹幕</span>
                </label>
                <Select
                  value={prefs.extras.danmaku_format}
                  disabled={!prefs.extras.danmaku}
                  onValueChange={(val) =>
                    updatePrefs({
                      extras: { danmaku_format: val as BilibiliDanmakuFormat },
                    })
                  }
                >
                  <SelectTrigger size="sm" className="h-8 w-[82px]">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="xml">XML</SelectItem>
                    <SelectItem value="ass">ASS</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              <label className="inline-flex h-8 cursor-pointer items-center gap-2 rounded-[9px] border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 text-xs text-[var(--text-secondary)]">
                <Checkbox
                  checked={prefs.extras.chapters}
                  onCheckedChange={(c) =>
                    updatePrefs({ extras: { chapters: Boolean(c) } })
                  }
                />
                <span>章节</span>
              </label>

              <div className="inline-flex items-center gap-1.5">
                <label className="inline-flex h-8 cursor-pointer items-center gap-2 rounded-[9px] border border-[var(--border-strong)] bg-[var(--bg-input)] px-2.5 text-xs text-[var(--text-secondary)]">
                  <Checkbox
                    checked={prefs.extras.metadata}
                    onCheckedChange={(c) =>
                      updatePrefs({ extras: { metadata: Boolean(c) } })
                    }
                  />
                  <span>元数据</span>
                </label>
                <Select
                  value={prefs.extras.metadata_format}
                  disabled={!prefs.extras.metadata}
                  onValueChange={(val) =>
                    updatePrefs({
                      extras: {
                        metadata_format: val as BilibiliMetadataFormat,
                      },
                    })
                  }
                >
                  <SelectTrigger size="sm" className="h-8 w-[82px]">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="nfo">NFO</SelectItem>
                    <SelectItem value="json">JSON</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="primary"
              disabled={submitBusy || !biliDownloadEnabled}
              onClick={handleSubmitWithDrawerPrefs}
              title={biliDownloadEnabled ? '' : DISABLED_ENGINE_HINT}
            >
              <Zap className="size-4" />
              <span>
                {submitBusy
                  ? '正在加入队列...'
                  : '按当前高级参数加入下载队列'}
              </span>
            </Button>
            <Button
              type="button"
              variant="secondary"
              onClick={handleOpenInDownloadsTab}
            >
              <ArrowUpRight className="size-4" />
              <span>前往下载队列页编辑</span>
            </Button>
          </div>
        </div>
      </CollapsibleContent>
    </Collapsible>
  )
}

// ==================== Bilibili Unified Episode & Collection Selector ====================

export interface BilibiliEpisodeCardProps {
  initialEpisodes: NormalizedBilibiliEpisode[]
  extra: MediaExtra
  sourceUrl?: string
  selectedVideo: NormalizedVideoStream | null
  selectedAudio: NormalizedAudioTrack | null
  getBiliEngineOptions?: () => Omit<
    CreateBilibiliDownloadPayload,
    'url' | 'urls'
  >
  onSelectEpisode?: (
    ep: NormalizedBilibiliEpisode,
    isMultiP: boolean,
  ) => void
}

export function BilibiliEpisodeCard({
  initialEpisodes,
  extra,
  sourceUrl,
  selectedVideo,
  selectedAudio,
  getBiliEngineOptions,
  onSelectEpisode,
}: BilibiliEpisodeCardProps) {
  const {
    biliDownloadConfig,
    biliDownloadEnabled,
    enqueueBilibiliDownload,
    prefillBilibiliDownload,
  } = useApp()

  const col =
    extra.collection && typeof extra.collection === 'object'
      ? extra.collection
      : null
  const extraRec = extra as Record<string, unknown>

  const [episodes, setEpisodes] = useState<NormalizedBilibiliEpisode[]>(() =>
    initialEpisodes.map((ep, idx) => ({ ...ep, index: ep.index || idx + 1 })),
  )
  const [selectedIndices, setSelectedIndices] = useState<Set<number>>(
    () => new Set(),
  )
  const [searchQuery, setSearchQuery] = useState('')

  const [currentPage, setCurrentPage] = useState(() =>
    Math.max(1, Number(col?.page || extra.current_page) || 1),
  )
  const pageSize = Math.max(
    1,
    Math.min(40, Number(col?.page_size || extra.page_size) || 20),
  )
  const [totalCount, setTotalCount] = useState(() =>
    Math.max(
      initialEpisodes.length,
      Number(col?.total) ||
        Number(extraRec.total_episodes) ||
        Number(extra.total_count) ||
        initialEpisodes.length,
    ),
  )
  const [hasMore, setHasMore] = useState(() => {
    if (col && typeof col.has_more === 'boolean') return col.has_more
    if (typeof extra.has_more === 'boolean') return extra.has_more
    const reportedTotal =
      Number(col?.total) ||
      Number(extraRec.total_episodes) ||
      Number(extra.total_count) ||
      initialEpisodes.length
    return Boolean(col) && initialEpisodes.length < reportedTotal
  })

  const [batchBusy, setBatchBusy] = useState(false)
  const [isFetchingSingle, setIsFetchingSingle] = useState(false)
  const [isLoadingAll, setIsLoadingAll] = useState(false)

  const seenKeysRef = useRef<Set<string>>(new Set())
  const episodesRef = useRef(episodes)
  const currentPageRef = useRef(currentPage)
  const totalCountRef = useRef(totalCount)
  const hasMoreRef = useRef(hasMore)

  const stopLoadAllRef = useRef(false)
  const activeAbortRef = useRef<AbortController | null>(null)

  useEffect(() => {
    episodesRef.current = episodes
  }, [episodes])

  useEffect(() => {
    currentPageRef.current = currentPage
  }, [currentPage])

  useEffect(() => {
    totalCountRef.current = totalCount
  }, [totalCount])

  useEffect(() => {
    hasMoreRef.current = hasMore
  }, [hasMore])

  // Seed seenKeysRef once for initial episodes and abort in-flight pagination on unmount
  useEffect(() => {
    const keys = new Set<string>()
    for (const ep of episodesRef.current) {
      for (const k of getEpisodeIdentityKeys(ep)) {
        keys.add(k)
      }
    }
    seenKeysRef.current = keys

    return () => {
      stopLoadAllRef.current = true
      if (activeAbortRef.current) {
        try {
          activeAbortRef.current.abort()
        } catch {
          // ignore
        }
        activeAbortRef.current = null
      }
    }
  }, [])

  const showPaginationBar =
    hasMore ||
    (Boolean(col) && (currentPage > 1 || totalCount > episodes.length))

  const showSearchInput =
    episodes.length > 12 || totalCount > 12 || showPaginationBar

  const currentEpId = String(extra.ep_id || '')
  const currentBvid = String(extra.bvid || '')
  const currentVideoPage = Number(extra.page || 1)

  const isCurrentEpisode = (ep: NormalizedBilibiliEpisode): boolean => {
    if (currentEpId && ep.epId) {
      return String(ep.epId) === currentEpId
    }
    if (currentBvid && ep.bvid) {
      if (ep.bvid !== currentBvid) return false
      if (ep.page > 0) return ep.page === currentVideoPage
      return true
    }
    return !col && ep.page > 0 && ep.page === currentVideoPage
  }

  const normalizedQuery = searchQuery.trim().toLowerCase()

  const visibleEntries = useMemo(() => {
    const result: Array<{ ep: NormalizedBilibiliEpisode; idx: number }> = []
    episodes.forEach((ep, idx) => {
      if (!normalizedQuery) {
        result.push({ ep, idx })
        return
      }
      const hay =
        `${ep.title} ${ep.part} ${ep.section} ${ep.bvid} ${ep.epId} ${ep.author}`.toLowerCase()
      if (hay.includes(normalizedQuery)) {
        result.push({ ep, idx })
      }
    })
    return result
  }, [episodes, normalizedQuery])

  const handleToggleOne = (idx: number, checked: boolean) => {
    setSelectedIndices((prev) => {
      const next = new Set(prev)
      if (checked) next.add(idx)
      else next.delete(idx)
      return next
    })
  }

  const handleSelectAllVisible = () => {
    setSelectedIndices((prev) => {
      const next = new Set(prev)
      for (const { idx } of visibleEntries) {
        next.add(idx)
      }
      return next
    })
  }

  const handleInvertVisible = () => {
    setSelectedIndices((prev) => {
      const next = new Set(prev)
      for (const { idx } of visibleEntries) {
        if (next.has(idx)) next.delete(idx)
        else next.add(idx)
      }
      return next
    })
  }

  const handleClearSelection = () => {
    setSelectedIndices(new Set())
  }

  const collectSelectedEpisodeUrls = (): string[] =>
    [...selectedIndices]
      .toSorted((a, b) => a - b)
      .map((idx) => episodes[idx]?.url || '')
      .map((u) => u.trim())
      .filter(Boolean)

  const handleBatchEnqueue = async () => {
    if (!biliDownloadEnabled) {
      showToast(DISABLED_BATCH_HINT, 'error')
      return
    }
    const urls = collectSelectedEpisodeUrls()
    if (urls.length === 0) {
      showToast('所选分集缺少可下载的链接地址', 'error')
      return
    }
    const baseOpts = getBiliEngineOptions
      ? getBiliEngineOptions()
      : buildBilibiliEnginePayloadOptions(
          loadBiliDownloadPrefs(),
          biliDownloadConfig,
          selectedVideo,
          selectedAudio,
        )

    setBatchBusy(true)
    try {
      await enqueueBilibiliDownload(
        { ...baseOpts, urls },
        { navigateToTab: false },
      )
    } finally {
      setBatchBusy(false)
    }
  }

  const handleBatchPrefillToDownloads = () => {
    const urls = collectSelectedEpisodeUrls()
    if (urls.length === 0) {
      showToast('所选分集缺少可推送的链接地址', 'error')
      return
    }
    prefillBilibiliDownload(
      {
        urls,
        quality: selectedVideo?.label || undefined,
        codec: selectedVideo?.codec || undefined,
        qn: selectedVideo && selectedVideo.qn > 0 ? selectedVideo.qn : undefined,
        audio_id:
          selectedAudio && selectedAudio.id > 0 ? selectedAudio.id : undefined,
      },
      { navigate: true },
    )
  }

  const fetchNextCollectionPage = async (
    signal: AbortSignal,
  ): Promise<{ ok: boolean; added: number }> => {
    const targetBody = resolveCollectionPaginationTarget(extra, sourceUrl)
    if (!targetBody) {
      showToast('无法识别当前合集的原始链接，无法继续翻页', 'error')
      return { ok: false, added: 0 }
    }

    const nextPage = currentPageRef.current + 1
    const res = await parseByPlatform<MediaData>(
      'bilibili',
      {
        ...targetBody,
        pn: String(nextPage),
        ps: String(pageSize),
      },
      signal,
    )

    if (!res.ok) {
      showToast(res.msg || `加载第 ${nextPage} 页分集失败`, 'error')
      return { ok: false, added: 0 }
    }

    const nextMedia =
      res.data && !Array.isArray(res.data) ? res.data : ({} as MediaData)
    const nextExtra: MediaExtra =
      nextMedia.extra && typeof nextMedia.extra === 'object'
        ? nextMedia.extra
        : {}
    const nextCol =
      nextExtra.collection && typeof nextExtra.collection === 'object'
        ? nextExtra.collection
        : null
    const incoming = normalizeBilibiliEpisodes(nextExtra)

    const appended: NormalizedBilibiliEpisode[] = []
    let nextIndex = episodesRef.current.length + 1
    for (const ep of incoming) {
      const idKeys = getEpisodeIdentityKeys(ep)
      if (idKeys.some((k) => seenKeysRef.current.has(k))) {
        continue
      }
      for (const k of idKeys) {
        seenKeysRef.current.add(k)
      }
      appended.push({
        ...ep,
        index: nextIndex++,
      })
    }

    const combinedLength = episodesRef.current.length + appended.length
    const resolvedPage = Math.max(nextPage, Number(nextCol?.page) || nextPage)
    const nextExtraRec = nextExtra as Record<string, unknown>
    const reportedTotal =
      Number(nextCol?.total) ||
      Number(nextExtraRec.total_episodes) ||
      Number(nextExtra.total_count) ||
      0

    const resolvedTotal =
      reportedTotal > 0
        ? Math.max(combinedLength, reportedTotal)
        : Math.max(totalCountRef.current, combinedLength)

    let explicitNextMore: boolean | null = null
    if (nextCol && typeof nextCol.has_more === 'boolean') {
      explicitNextMore = nextCol.has_more
    } else if (typeof nextExtra.has_more === 'boolean') {
      explicitNextMore = nextExtra.has_more
    }

    let resolvedHasMore: boolean
    let finalTotal = resolvedTotal
    if (incoming.length === 0 || explicitNextMore === false) {
      resolvedHasMore = false
      finalTotal = combinedLength
    } else if (explicitNextMore === true) {
      resolvedHasMore = true
    } else {
      resolvedHasMore = combinedLength < resolvedTotal && appended.length > 0
    }

    if (appended.length > 0) {
      const nextList = [...episodesRef.current, ...appended]
      episodesRef.current = nextList
      setEpisodes(nextList)
    }

    currentPageRef.current = resolvedPage
    totalCountRef.current = finalTotal
    hasMoreRef.current = resolvedHasMore
    setCurrentPage(resolvedPage)
    setTotalCount(finalTotal)
    setHasMore(resolvedHasMore)

    return { ok: true, added: appended.length }
  }

  const handleLoadNextPage = async () => {
    if (isFetchingSingle || isLoadingAll || !hasMoreRef.current) return
    setIsFetchingSingle(true)
    const ctrl = new AbortController()
    activeAbortRef.current = ctrl
    try {
      await fetchNextCollectionPage(ctrl.signal)
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        showToast(
          err instanceof Error ? err.message : '翻页请求异常',
          'error',
        )
      }
    } finally {
      activeAbortRef.current = null
      setIsFetchingSingle(false)
    }
  }

  const handleLoadAllRemaining = async () => {
    if (isLoadingAll) {
      stopLoadAllRef.current = true
      if (activeAbortRef.current) {
        try {
          activeAbortRef.current.abort()
        } catch {
          // ignore
        }
      }
      return
    }
    if (isFetchingSingle || !hasMoreRef.current) return

    setIsLoadingAll(true)
    stopLoadAllRef.current = false
    let pagesLoaded = 0
    let itemsAdded = 0

    try {
      while (
        hasMoreRef.current &&
        !stopLoadAllRef.current &&
        pagesLoaded < MAX_LOAD_ALL_PAGES &&
        itemsAdded < MAX_LOAD_ALL_ITEMS
      ) {
        const ctrl = new AbortController()
        activeAbortRef.current = ctrl
        const result = await fetchNextCollectionPage(ctrl.signal)
        if (!result.ok) break
        pagesLoaded++
        itemsAdded += result.added
        if (result.added === 0 && !hasMoreRef.current) break
      }

      if (stopLoadAllRef.current) {
        showToast(
          `已停止连续加载（当前共 ${episodesRef.current.length} 项）`,
          'info',
        )
      } else if (!hasMoreRef.current) {
        showToast(
          `已加载全部 ${episodesRef.current.length} 项合集内容`,
          'success',
        )
      } else if (
        pagesLoaded >= MAX_LOAD_ALL_PAGES ||
        itemsAdded >= MAX_LOAD_ALL_ITEMS
      ) {
        showToast(
          `单次已连续加载 ${pagesLoaded} 页（新增 ${itemsAdded} 项），可继续点击加载剩余分集`,
          'info',
        )
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        showToast(
          `已停止连续加载（当前共 ${episodesRef.current.length} 项）`,
          'info',
        )
      } else {
        showToast(
          err instanceof Error ? err.message : '连续加载分集异常',
          'error',
        )
      }
    } finally {
      activeAbortRef.current = null
      setIsLoadingAll(false)
      stopLoadAllRef.current = false
    }
  }

  const colTitle =
    col?.title || extra.series_title || extra.season?.title || ''
  const selectedCount = selectedIndices.size
  const remainingItems = Math.max(0, totalCount - episodes.length)
  const remainingPages =
    remainingItems <= 0
      ? hasMore
        ? 1
        : 0
      : Math.ceil(remainingItems / pageSize)

  return (
    <section className="flex flex-col gap-3 rounded-[16px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-4">
      {/* Header & Selection Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <ListVideo className="size-4 shrink-0 text-[#fb7299]" />
          <strong className="text-[0.92rem] text-[var(--text-primary)]">
            {colTitle ? `分集 / 合集选集 · 《${colTitle}》` : '分集 / 合集选集'}
          </strong>
          <Badge variant="neutral">
            {hasMore || totalCount > episodes.length
              ? `当前 ${episodes.length} / 共 ${totalCount} 项`
              : `共 ${episodes.length} 项`}
          </Badge>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            variant="subtle"
            size="xs"
            onClick={handleSelectAllVisible}
          >
            全选
          </Button>
          <Button
            type="button"
            variant="subtle"
            size="xs"
            onClick={handleInvertVisible}
          >
            反选
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={handleClearSelection}
          >
            清空
          </Button>
          <span className="px-1 text-xs font-semibold text-[var(--text-secondary)] tabular-nums">
            已选 {selectedCount} 项
          </span>
          <Button
            type="button"
            variant="primary"
            size="xs"
            disabled={batchBusy || selectedCount === 0 || !biliDownloadEnabled}
            onClick={handleBatchEnqueue}
            title={biliDownloadEnabled ? '' : DISABLED_BATCH_HINT}
          >
            <Zap className="size-3.5" />
            <span>
              {selectedCount > 0
                ? `批量提交高速下载 (${selectedCount})`
                : '批量提交高速下载'}
            </span>
          </Button>
          {selectedCount > 0 && (
            <Button
              type="button"
              variant="bili"
              size="xs"
              onClick={handleBatchPrefillToDownloads}
              title="将已勾选分集推送至 B 站高速下载工作台"
            >
              <ArrowUpRight className="size-3.5" />
              <span>推送下载台 ({selectedCount})</span>
            </Button>
          )}
        </div>
      </div>

      {/* Filter Search Input */}
      {showSearchInput && (
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
          <Input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="筛选分集标题、分区或 BV 号..."
            className="h-8.5 pl-8.5 text-[0.83rem]"
          />
        </div>
      )}

      {/* Episode Grid */}
      <div className="grid max-h-[320px] grid-cols-1 gap-2 overflow-y-auto pr-1 sm:grid-cols-2 lg:grid-cols-3">
        {visibleEntries.length === 0 ? (
          <p className="col-span-full my-3 text-center text-[0.84rem] text-[var(--text-muted)]">
            未找到匹配的分集条目
          </p>
        ) : (
          visibleEntries.map(({ ep, idx }) => {
            const active = isCurrentEpisode(ep)
            const checked = selectedIndices.has(idx)
            const isMultiP = Boolean(
              !col &&
                ep.part &&
                ep.bvid &&
                ep.bvid === currentBvid &&
                ep.page > 0,
            )
            const displayTitle = isMultiP
              ? `P${ep.page} ${ep.part}`
              : ep.title || ep.part || `第 ${ep.index} 集`

            const metaParts: string[] = []
            if (!isMultiP) metaParts.push(`#${ep.index}`)
            if (ep.section) metaParts.push(ep.section)
            if (ep.durationFormat && ep.durationFormat !== '00:00:00') {
              metaParts.push(ep.durationFormat)
            }
            if (ep.bvid && (Boolean(col) || ep.bvid !== currentBvid)) {
              metaParts.push(ep.bvid)
            }

            return (
              <div
                key={`ep-${ep.index}-${ep.bvid || ep.epId || ep.url}-${ep.page}`}
                className={cn(
                  'flex items-stretch overflow-hidden rounded-[10px] border transition-colors',
                  active
                    ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] shadow-[inset_3px_0_0_var(--accent)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-input)] hover:border-[var(--accent-border)]',
                  checked && 'border-[#fb7299]/50',
                )}
              >
                <label
                  title="勾选以批量高速下载"
                  className="flex shrink-0 cursor-pointer items-center justify-center border-r border-[var(--border-subtle)] px-2.5"
                >
                  <Checkbox
                    checked={checked}
                    onCheckedChange={(val) =>
                      handleToggleOne(idx, Boolean(val))
                    }
                  />
                </label>

                <button
                  type="button"
                  onClick={() => onSelectEpisode?.(ep, isMultiP)}
                  className="flex min-w-0 flex-1 cursor-pointer flex-col gap-0.5 px-2.5 py-2 text-left text-[var(--text-primary)]"
                >
                  <div
                    className="truncate text-[0.81rem] font-semibold"
                    title={displayTitle}
                  >
                    {displayTitle}
                  </div>
                  <div className="truncate text-[0.71rem] text-[var(--text-muted)] tabular-nums">
                    {metaParts.join(' · ')}
                  </div>
                  {ep.badge && (
                    <Badge
                      variant="warn"
                      className="mt-0.5 self-start px-1.5 py-0 text-[0.66rem]"
                    >
                      {ep.badge}
                    </Badge>
                  )}
                </button>
              </div>
            )
          })
        )}
      </div>

      {/* Multi-Page Collection Pagination Bar */}
      {showPaginationBar && (
        <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2.5 text-xs text-[var(--text-secondary)] tabular-nums">
          <span>
            {hasMore
              ? `已加载 ${episodes.length} / 共 ${Math.max(episodes.length, totalCount)} 项（第 ${currentPage} 页）`
              : `已加载全部 ${episodes.length} 项（共 ${currentPage} 页）`}
          </span>

          <div className="flex flex-wrap items-center gap-2">
            {hasMore && (
              <Button
                type="button"
                variant="secondary"
                size="xs"
                disabled={isFetchingSingle || isLoadingAll || !hasMore}
                onClick={handleLoadNextPage}
              >
                {isFetchingSingle && (
                  <Loader2 className="size-3.5 animate-spin" />
                )}
                <span>
                  {isFetchingSingle
                    ? `加载第 ${currentPage + 1} 页...`
                    : '加载下一页'}
                </span>
              </Button>
            )}

            {(isLoadingAll || (hasMore && remainingPages > 1)) && (
              <Button
                type="button"
                variant={isLoadingAll ? 'destructive-ghost' : 'subtle'}
                size="xs"
                disabled={!isLoadingAll && (isFetchingSingle || !hasMore)}
                onClick={handleLoadAllRemaining}
              >
                {isLoadingAll ? (
                  <>
                    <Square className="size-3" />
                    <span>停止加载</span>
                  </>
                ) : (
                  <span>加载全部剩余</span>
                )}
              </Button>
            )}
          </div>
        </div>
      )}
    </section>
  )
}

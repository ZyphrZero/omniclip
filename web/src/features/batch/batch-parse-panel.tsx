import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  CheckSquare,
  ChevronDown,
  ChevronUp,
  ClipboardPaste,
  Code2,
  Copy,
  Download,
  Eye,
  Layers,
  ListChecks,
  Loader2,
  QrCode,
  Square,
  Trash2,
  Zap,
} from 'lucide-react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Progress } from '@/components/ui/progress'
import { Textarea } from '@/components/ui/textarea'
import type { RenderMediaCardFn } from '@/features/single'
import {
  BATCH_CHUNK_SIZE,
  buildProxyUrl,
  collectDirectUrlsFromMedia,
  disposeMediaWithin,
  extractBatchUrls,
  isSafeHttpUrl,
  parseBatchChunked,
} from '@/lib/api'
import { useApp } from '@/lib/app-context'
import {
  buildBilibiliQueuePayloadFromPrefs,
  buildSanitizedFilename,
  copyTextToClipboard,
  downloadBlobFile,
  getPlatformLabel,
  getPlatformMeta,
  isQRAuthPlatform,
} from '@/lib/platforms'
import type {
  BatchExtractItem,
  BatchParseItemResult,
  MediaData,
} from '@/lib/types'
import { cn } from '@/lib/utils'

export interface BatchParsePanelProps {
  renderMediaCard?: RenderMediaCardFn
}

interface BatchProgressState {
  running: boolean
  completed: number
  total: number
  label: string
  failedChunkMsg?: string
}

const BILI_DISABLED_TITLE =
  '服务端已禁用本地高速下载（BILIBILI_DOWNLOAD_DIR 未开启），请使用「直接下载」流式代理'
const BILI_ENABLED_TITLE = '按当前高速下载偏好加入服务端多线程队列'

function isLoadedMediaData(data: unknown): data is MediaData {
  return Boolean(data && typeof data === 'object' && !Array.isArray(data))
}

function isSuccessfulBilibiliItem(item: BatchParseItemResult): boolean {
  if (item.code !== 200 || !isLoadedMediaData(item.data)) {
    return false
  }
  const extra = item.data.extra || {}
  return (
    item.platform === 'bilibili' ||
    Boolean(extra.bvid || Array.isArray(extra.dash_audio))
  )
}

function resolveBilibiliBatchTargetUrl(item: BatchParseItemResult): string {
  const inputUrl = String(item.input_url || '').trim()
  if (inputUrl) return inputUrl
  if (!isLoadedMediaData(item.data)) return ''
  const extra = item.data.extra || {}
  if (typeof extra.webpage_url === 'string' && extra.webpage_url.trim()) {
    return extra.webpage_url.trim()
  }
  if (typeof extra.bvid === 'string' && extra.bvid.trim()) {
    return extra.bvid.trim()
  }
  if (extra.ep_id) {
    return `ep${extra.ep_id}`
  }
  return ''
}

function formatMediaTypeLabel(
  media: MediaData,
  platform: string,
): string {
  const isNetease =
    platform === 'netease' ||
    (typeof media.extra?.level === 'string' &&
      (typeof media.extra?.lyric === 'string' ||
        typeof media.extra?.album === 'string'))
  if (isNetease) return '音乐'
  if (media.type === 'live') {
    return `实况 (${media.live_photo?.length || 1})`
  }
  if (media.type === 'image') {
    return `图集 (${media.images?.length || 1})`
  }
  return '视频'
}

function BatchThumb({
  url,
  platform,
}: {
  url: string
  platform: string
}) {
  const [failed, setFailed] = useState(false)
  const meta = getPlatformMeta(platform)
  const proxied = isSafeHttpUrl(url)
    ? buildProxyUrl(url, { platform, mediaType: 'image' })
    : ''

  if (!proxied || failed) {
    return (
      <div
        aria-hidden="true"
        className={cn(
          'grid size-14.5 shrink-0 place-items-center rounded-[10px] border border-[var(--border-subtle)] text-sm font-bold text-white',
          meta?.avatarClass || 'img-fallback-placeholder',
        )}
      >
        {meta ? meta.monogram : ''}
      </div>
    )
  }

  return (
    <img
      src={proxied}
      alt=""
      loading="lazy"
      onError={() => setFailed(true)}
      className="size-14.5 shrink-0 rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-elevated)] object-cover"
    />
  )
}

const STEP_ITEMS = [
  {
    step: '1',
    title: '粘贴混排文本',
    desc: '聊天记录、收藏清单均可，多平台混合',
  },
  {
    step: '2',
    title: '预提取并勾选（可选）',
    desc: '「仅提取识别链接」去重后按需勾选',
  },
  {
    step: '3',
    title: '分批解析与导出',
    desc: '逐条预览下载，支持导出 JSON / 复制直链',
  },
] as const

export function BatchParsePanel({ renderMediaCard }: BatchParsePanelProps) {
  const {
    activeTab,
    biliDownloadEnabled,
    enqueueBilibiliDownload,
    openWorkDetail,
    openAuthForPlatform,
    openCredentialsModal,
    setAuthRequired,
    showToast,
  } = useApp()

  const [batchText, setBatchText] = useState('')
  const [isExtracting, setIsExtracting] = useState(false)
  const [extractedItems, setExtractedItems] = useState<BatchExtractItem[]>([])
  const [checkedUrls, setCheckedUrls] = useState<Set<string>>(() => new Set())

  const [results, setResults] = useState<BatchParseItemResult[]>([])
  const [progress, setProgress] = useState<BatchProgressState | null>(null)
  const [queueingBiliKeys, setQueueingBiliKeys] = useState<Set<string>>(
    () => new Set(),
  )
  const [queueingAllBili, setQueueingAllBili] = useState(false)
  const [expandedInlineKey, setExpandedInlineKey] = useState<string | null>(
    null,
  )
  const [expandedErrorJsonKey, setExpandedErrorJsonKey] = useState<
    string | null
  >(null)

  const abortControllerRef = useRef<AbortController | null>(null)
  const inlineCardStageRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (activeTab !== 'batch') {
      disposeMediaWithin(inlineCardStageRef.current)
    }
  }, [activeTab])

  useEffect(() => {
    const stageEl = inlineCardStageRef.current
    return () => {
      abortControllerRef.current?.abort()
      disposeMediaWithin(stageEl)
    }
  }, [])

  const isRunning = Boolean(progress?.running)

  const selectedExtractedUrls = useMemo(
    () =>
      extractedItems
        .filter((it) => checkedUrls.has(it.url))
        .map((it) => it.url),
    [extractedItems, checkedUrls],
  )

  const succeededCount = useMemo(
    () =>
      results.filter((r) => r.code === 200 && isLoadedMediaData(r.data)).length,
    [results],
  )
  const failedCount = results.length - succeededCount

  const succeededBilibiliUrls = useMemo(() => {
    const seen = new Set<string>()
    const urls: string[] = []
    for (const item of results) {
      if (!isSuccessfulBilibiliItem(item)) continue
      const targetUrl = resolveBilibiliBatchTargetUrl(item)
      if (targetUrl && !seen.has(targetUrl)) {
        seen.add(targetUrl)
        urls.push(targetUrl)
      }
    }
    return urls
  }, [results])

  const handleTextChange = useCallback((nextValue: string) => {
    setBatchText(nextValue)
    // Reset stale pre-extraction selection when user edits the mixed text
    setExtractedItems([])
    setCheckedUrls(new Set())
  }, [])

  const handleAppendPaste = useCallback(async () => {
    try {
      const clip = await navigator.clipboard.readText()
      if (clip && clip.trim()) {
        setBatchText((prev) =>
          prev.trim() ? `${prev.trim()}\n${clip.trim()}` : clip.trim(),
        )
        setExtractedItems([])
        setCheckedUrls(new Set())
      } else {
        showToast('剪贴板为空', 'info')
      }
    } catch {
      showToast('浏览器未授权读取剪贴板，请使用 Ctrl+V 手动粘贴', 'error')
    }
  }, [showToast])

  const handleClear = useCallback(() => {
    abortControllerRef.current?.abort()
    abortControllerRef.current = null
    disposeMediaWithin(inlineCardStageRef.current)
    setBatchText('')
    setIsExtracting(false)
    setExtractedItems([])
    setCheckedUrls(new Set())
    setResults([])
    setProgress(null)
    setExpandedInlineKey(null)
    setExpandedErrorJsonKey(null)
  }, [])

  const handleCancelBatch = useCallback(() => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort()
      abortControllerRef.current = null
      setIsExtracting(false)
      setProgress((prev) =>
        prev
          ? {
              ...prev,
              running: false,
              label: `已手动取消批量解析（已完成 ${prev.completed} / ${prev.total}）`,
            }
          : null,
      )
      showToast('已停止后续批次解析', 'info')
    }
  }, [showToast])

  const handleExtractOnly = useCallback(async () => {
    const text = batchText.trim()
    if (!text) {
      showToast('请先粘贴包含分享链接的文本', 'error')
      return
    }

    abortControllerRef.current?.abort()
    const controller = new AbortController()
    abortControllerRef.current = controller
    setIsExtracting(true)

    try {
      const res = await extractBatchUrls(text, controller.signal)
      if (controller.signal.aborted) return

      if (!res.ok) {
        if (res.isServerApiKeyUnauthorized) {
          setAuthRequired(true)
          openCredentialsModal()
        }
        showToast(res.msg || '未识别到有效链接', 'error')
        return
      }

      const items = Array.isArray(res.data?.items) ? res.data.items : []
      setExtractedItems(items)
      setCheckedUrls(new Set(items.map((it) => it.url)))
      if (items.length === 0) {
        showToast('未从文本中识别到受支持的平台链接', 'info')
      } else {
        showToast(
          `成功提取并去重 ${items.length} 条受支持平台链接`,
          'success',
        )
      }
    } catch (err) {
      if (
        controller.signal.aborted ||
        (err instanceof DOMException && err.name === 'AbortError')
      ) {
        return
      }
      showToast(
        err instanceof Error ? err.message : '链接提取请求失败',
        'error',
      )
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null
      }
      setIsExtracting(false)
    }
  }, [batchText, openCredentialsModal, setAuthRequired, showToast])

  const executeChunkedParse = useCallback(
    async (explicitUrls?: string[]) => {
      const rawText = batchText.trim()
      const hasExtractedList = extractedItems.length > 0

      if (!rawText && !hasExtractedList && !explicitUrls?.length) {
        showToast('请先输入或粘贴需要批量解析的分享链接文本', 'error')
        return
      }

      abortControllerRef.current?.abort()
      const controller = new AbortController()
      abortControllerRef.current = controller

      disposeMediaWithin(inlineCardStageRef.current)
      setExpandedInlineKey(null)
      setExpandedErrorJsonKey(null)
      setResults([])

      try {
        let targetUrls: string[] = []
        if (explicitUrls) {
          targetUrls = explicitUrls
        } else if (hasExtractedList) {
          targetUrls = selectedExtractedUrls
        } else {
          setProgress({
            running: true,
            completed: 0,
            total: 1,
            label: '正在从混排文本中预提取并去重链接...',
          })
          const extRes = await extractBatchUrls(rawText, controller.signal)
          if (controller.signal.aborted) return

          if (!extRes.ok) {
            if (extRes.isServerApiKeyUnauthorized) {
              setAuthRequired(true)
              openCredentialsModal()
            }
            setProgress(null)
            showToast(extRes.msg || '未识别到受支持的平台链接', 'error')
            return
          }
          targetUrls = (extRes.data?.items || [])
            .map((it) => it.url)
            .filter(Boolean)
        }

        if (targetUrls.length === 0) {
          setProgress(null)
          showToast('没有勾选任何待解析链接', 'error')
          return
        }

        setProgress({
          running: true,
          completed: 0,
          total: targetUrls.length,
          label: `正在并发解析 (0 / ${targetUrls.length})...`,
        })

        const outcome = await parseBatchChunked(targetUrls, {
          chunkSize: BATCH_CHUNK_SIZE,
          signal: controller.signal,
          onChunkComplete: (chunkItems, completedCount, totalCount) => {
            if (controller.signal.aborted) return
            setResults((prev) => [...prev, ...chunkItems])
            setProgress({
              running: true,
              completed: completedCount,
              total: totalCount,
              label: `正在并发解析 (${completedCount} / ${totalCount})...`,
            })
          },
        })

        if (controller.signal.aborted) return

        if (!outcome.ok) {
          showToast(outcome.msg || '批次解析中断', 'error')
          setProgress({
            running: false,
            completed: outcome.items.length,
            total: targetUrls.length,
            label: `批次中断：已完成 ${outcome.items.length} / ${targetUrls.length}（成功 ${outcome.succeeded}，失败 ${outcome.failed}）`,
            failedChunkMsg: outcome.msg,
          })
          return
        }

        setProgress({
          running: false,
          completed: targetUrls.length,
          total: targetUrls.length,
          label: `批量解析完成：成功 ${outcome.succeeded} 条，失败 ${outcome.failed} 条`,
        })
      } catch (err) {
        if (
          controller.signal.aborted ||
          (err instanceof DOMException && err.name === 'AbortError')
        ) {
          return
        }
        const msg = err instanceof Error ? err.message : '批量解析异常'
        showToast(msg, 'error')
        setProgress((prev) =>
          prev
            ? {
                ...prev,
                running: false,
                label: `解析异常中断：${msg}`,
                failedChunkMsg: msg,
              }
            : null,
        )
      } finally {
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null
        }
      }
    },
    [
      batchText,
      extractedItems.length,
      selectedExtractedUrls,
      showToast,
      setAuthRequired,
      openCredentialsModal,
    ],
  )

  const handleToggleExtractedUrl = useCallback(
    (url: string, checked: boolean) => {
      setCheckedUrls((prev) => {
        const next = new Set(prev)
        if (checked) next.add(url)
        else next.delete(url)
        return next
      })
    },
    [],
  )

  const handleSelectAllExtracted = useCallback(() => {
    setCheckedUrls(new Set(extractedItems.map((it) => it.url)))
  }, [extractedItems])

  const handleSelectNoneExtracted = useCallback(() => {
    setCheckedUrls(new Set())
  }, [])

  const handleInvertExtracted = useCallback(() => {
    setCheckedUrls((prev) => {
      const next = new Set<string>()
      for (const it of extractedItems) {
        if (!prev.has(it.url)) {
          next.add(it.url)
        }
      }
      return next
    })
  }, [extractedItems])

  const handleCopyAllLinks = useCallback(async () => {
    const allUrls: string[] = []
    for (const item of results) {
      if (item.code === 200 && isLoadedMediaData(item.data)) {
        allUrls.push(...collectDirectUrlsFromMedia(item.data))
      }
    }
    if (allUrls.length === 0) {
      showToast('没有可复制的成功媒体直链', 'info')
      return
    }
    const ok = await copyTextToClipboard(allUrls.join('\n'))
    showToast(
      ok ? `已复制 ${allUrls.length} 条无水印媒体直链` : '复制失败',
      ok ? 'success' : 'error',
    )
  }, [results, showToast])

  const handleExportBatchJson = useCallback(() => {
    if (results.length === 0) return
    const payload = {
      code: 200,
      msg: '批量解析导出',
      data: {
        total: results.length,
        succeeded: succeededCount,
        failed: failedCount,
        items: results,
      },
    }
    downloadBlobFile(
      JSON.stringify(payload, null, 2),
      `batch_parse_${Date.now()}.json`,
      'application/json;charset=utf-8',
    )
  }, [results, succeededCount, failedCount])

  const handleEnqueueAllBilibili = useCallback(async () => {
    if (!biliDownloadEnabled) {
      showToast(BILI_DISABLED_TITLE, 'error')
      return
    }
    if (succeededBilibiliUrls.length === 0) {
      showToast('当前没有可入队的成功 B 站解析结果', 'info')
      return
    }
    setQueueingAllBili(true)
    try {
      const payload = buildBilibiliQueuePayloadFromPrefs(succeededBilibiliUrls)
      await enqueueBilibiliDownload(payload, { navigateToTab: false })
    } finally {
      setQueueingAllBili(false)
    }
  }, [
    biliDownloadEnabled,
    succeededBilibiliUrls,
    enqueueBilibiliDownload,
    showToast,
  ])

  const handleEnqueueSingleBilibili = useCallback(
    async (rowKey: string, targetUrl: string) => {
      if (!biliDownloadEnabled) {
        showToast(BILI_DISABLED_TITLE, 'error')
        return
      }
      setQueueingBiliKeys((prev) => new Set(prev).add(rowKey))
      try {
        const payload = buildBilibiliQueuePayloadFromPrefs(targetUrl)
        await enqueueBilibiliDownload(payload, { navigateToTab: false })
      } finally {
        setQueueingBiliKeys((prev) => {
          const next = new Set(prev)
          next.delete(rowKey)
          return next
        })
      }
    },
    [biliDownloadEnabled, enqueueBilibiliDownload, showToast],
  )

  const handleCopyItemDirectUrls = useCallback(
    async (media: MediaData) => {
      const urls = collectDirectUrlsFromMedia(media)
      if (urls.length === 0) {
        showToast('该作品暂无可复制的直链', 'info')
        return
      }
      const ok = await copyTextToClipboard(urls.join('\n'))
      showToast(
        ok ? `已复制 ${urls.length} 条直链` : '复制失败',
        ok ? 'success' : 'error',
      )
    },
    [showToast],
  )

  const progressPct = useMemo(() => {
    if (!progress || progress.total <= 0) return 0
    return Math.round((progress.completed / progress.total) * 100)
  }, [progress])

  const allExtractedChecked =
    extractedItems.length > 0 &&
    selectedExtractedUrls.length === extractedItems.length
  const someExtractedChecked =
    selectedExtractedUrls.length > 0 && !allExtractedChecked

  const showEmptyState =
    extractedItems.length === 0 && results.length === 0 && !progress

  return (
    <section
      id="panel-batch"
      aria-label="批量解析"
      className="flex flex-col gap-5"
    >
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0 flex-1">
          <span className="mb-2 inline-flex items-center gap-1.5 text-xs font-bold tracking-wider text-[var(--accent-text)]">
            <Layers className="size-3.5" />
            <span>解析工作台</span>
          </span>
          <h1 className="text-2xl font-extrabold tracking-tight text-[var(--text-primary)] sm:text-[1.62rem]">
            批量混排链接提取与并发解析
          </h1>
          <p className="mt-2 max-w-3xl text-sm leading-relaxed text-[var(--text-secondary)]">
            粘贴包含多条分享口令或 URL
            的聊天记录、收藏清单，先预提取去重（最多 50
            条），再自动分批并发解析（服务端每批上限 10 条）。
          </p>
        </div>
      </header>

      <Card className="gap-3.5 p-5 sm:px-5.5 sm:py-5">
        <Textarea
          id="batchInput"
          rows={6}
          spellCheck={false}
          className="min-h-[148px] resize-y text-[0.93rem] leading-relaxed"
          placeholder="每行一条，或直接粘贴整段混排文本（可同时包含抖音、小红书、B站、快手、微博、网易云音乐等不同平台链接）..."
          value={batchText}
          onChange={(e) => handleTextChange(e.target.value)}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
              e.preventDefault()
              if (!isRunning && !isExtracting) {
                void executeChunkedParse()
              }
            }
          }}
        />

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="subtle"
              size="sm"
              disabled={isRunning}
              onClick={() => void handleAppendPaste()}
            >
              <ClipboardPaste className="size-4" />
              <span>追加粘贴</span>
            </Button>
            <Button
              type="button"
              variant="subtle"
              size="sm"
              onClick={handleClear}
            >
              <Trash2 className="size-4" />
              <span>清空</span>
            </Button>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {isRunning && (
              <Button
                type="button"
                variant="destructive-ghost"
                size="lg"
                onClick={handleCancelBatch}
              >
                <Square className="size-3.5 fill-current" />
                <span>停止解析</span>
              </Button>
            )}

            <Button
              type="button"
              variant="secondary"
              size="lg"
              disabled={isExtracting || isRunning}
              onClick={() => void handleExtractOnly()}
            >
              {isExtracting ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <ListChecks className="size-4" />
              )}
              <span>
                {isExtracting ? '正在提取...' : '仅提取识别链接'}
              </span>
            </Button>

            <Button
              type="button"
              variant="primary"
              size="lg"
              disabled={isRunning || isExtracting}
              onClick={() => void executeChunkedParse()}
            >
              {isRunning ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <Layers className="size-4" />
              )}
              <span>
                {isRunning
                  ? '分批解析中...'
                  : extractedItems.length > 0
                    ? `开始批量解析 (${selectedExtractedUrls.length})`
                    : '开始批量解析'}
              </span>
            </Button>
          </div>
        </div>

        {/* Multi-Chunk Batch Live Progress Bar */}
        {progress && (
          <div className="mt-1 rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3.5 py-3">
            <div className="mb-2 flex items-center justify-between gap-3 text-xs text-[var(--text-secondary)]">
              <span>{progress.label}</span>
              <span className="font-bold text-[var(--accent-text)] tabular-nums">
                {progressPct}%
              </span>
            </div>
            <Progress
              value={progressPct}
              striped={progress.running}
              status={
                progress.failedChunkMsg
                  ? 'failed'
                  : !progress.running && progressPct === 100
                    ? 'completed'
                    : 'default'
              }
            />
          </div>
        )}
      </Card>

      {/* Pre-Extracted Links Checklist */}
      {extractedItems.length > 0 && (
        <Card id="batchExtractArea" className="gap-3.5 p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2.5">
              <label className="inline-flex cursor-pointer items-center gap-2 text-sm font-bold text-[var(--text-primary)]">
                <Checkbox
                  checked={
                    allExtractedChecked
                      ? true
                      : someExtractedChecked
                        ? 'indeterminate'
                        : false
                  }
                  onCheckedChange={(checked) => {
                    if (checked) handleSelectAllExtracted()
                    else handleSelectNoneExtracted()
                  }}
                />
                <span>
                  预提取链接清单（共 {extractedItems.length} 条，已勾选{' '}
                  {selectedExtractedUrls.length} 条）
                </span>
              </label>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="subtle"
                size="xs"
                onClick={handleSelectAllExtracted}
              >
                全选
              </Button>
              <Button
                type="button"
                variant="subtle"
                size="xs"
                onClick={handleInvertExtracted}
              >
                反选
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={handleSelectNoneExtracted}
              >
                清空勾选
              </Button>
              <Button
                type="button"
                variant="primary"
                size="sm"
                disabled={selectedExtractedUrls.length === 0 || isRunning}
                onClick={() =>
                  void executeChunkedParse(selectedExtractedUrls)
                }
              >
                <CheckSquare className="size-3.5" />
                <span>解析已勾选 ({selectedExtractedUrls.length})</span>
              </Button>
            </div>
          </div>

          <div className="flex max-h-[420px] flex-col gap-2 overflow-y-auto pr-1">
            {extractedItems.map((item) => {
              const isChecked = checkedUrls.has(item.url)
              return (
                <label
                  key={`${item.index}_${item.url}`}
                  className={cn(
                    'flex cursor-pointer flex-wrap items-center justify-between gap-3 rounded-[14px] border px-3.5 py-2.5 transition-colors',
                    isChecked
                      ? 'border-[var(--accent-border)] bg-[var(--accent-soft)]/50'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-subtle)] hover:border-[var(--border-strong)]',
                  )}
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    <Checkbox
                      checked={isChecked}
                      onCheckedChange={(val) =>
                        handleToggleExtractedUrl(item.url, Boolean(val))
                      }
                    />
                    <span className="text-xs font-medium text-[var(--text-muted)] tabular-nums">
                      #{item.index + 1}
                    </span>
                    <Badge platform={String(item.platform)}>
                      {getPlatformLabel(String(item.platform))}
                    </Badge>
                    <span className="truncate text-xs text-[var(--text-primary)] sm:text-[0.82rem]">
                      {item.url}
                    </span>
                  </div>

                  {item.is_short && (
                    <Badge variant="neutral" className="text-[0.7rem]">
                      短链
                    </Badge>
                  )}
                </label>
              )
            })}
          </div>
        </Card>
      )}

      {/* Results Summary Toolbar */}
      {results.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="text-[0.96rem] font-bold text-[var(--text-primary)]">
              批量解析结果
            </span>
            <Badge variant={failedCount === 0 ? 'success' : 'warning'}>
              总计 {results.length} · 成功 {succeededCount} · 失败{' '}
              {failedCount}
            </Badge>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {succeededBilibiliUrls.length > 0 && (
              <Button
                type="button"
                variant="bili"
                size="sm"
                disabled={!biliDownloadEnabled || queueingAllBili}
                title={
                  biliDownloadEnabled
                    ? `一键将当前 ${succeededBilibiliUrls.length} 条解析成功的 B 站作品加入高速下载队列`
                    : BILI_DISABLED_TITLE
                }
                onClick={() => void handleEnqueueAllBilibili()}
              >
                <Zap className="size-3.5" />
                <span>
                  {queueingAllBili
                    ? `正在入队 (${succeededBilibiliUrls.length})...`
                    : `批量转入 B 站高速下载 (${succeededBilibiliUrls.length})`}
                </span>
              </Button>
            )}

            {succeededCount > 0 && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => void handleCopyAllLinks()}
              >
                <Copy className="size-3.5" />
                <span>复制全部媒体直链</span>
              </Button>
            )}

            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={handleExportBatchJson}
            >
              <Download className="size-3.5" />
              <span>导出结果 JSON</span>
            </Button>
          </div>
        </div>
      )}

      {/* Per-Item Batch Results List */}
      {results.length > 0 && (
        <div
          ref={inlineCardStageRef}
          id="batchResultArea"
          className="flex flex-col gap-2.5"
        >
          {results.map((item, pos) => {
            const rowKey = `${pos}_${item.index}_${item.input_url}`
            const isOk = item.code === 200 && isLoadedMediaData(item.data)
            const media = isOk ? (item.data as MediaData) : null
            const platStr = String(item.platform || 'auto')
            const isBili = isSuccessfulBilibiliItem(item)
            const biliTargetUrl = isBili
              ? resolveBilibiliBatchTargetUrl(item)
              : ''
            const isQueueingThisBili = queueingBiliKeys.has(rowKey)

            const coverCandidate = media
              ? media.cover ||
                media.images?.[0] ||
                media.live_photo?.[0]?.image ||
                ''
              : ''

            // Build direct proxy download link when a primary media stream or first image exists
            let directDownloadHref = ''
            let directDownloadLabel = '直接下载'
            if (media) {
              const extra = media.extra || {}
              if (isSafeHttpUrl(media.url)) {
                const dashAudioUrl =
                  extra.stream_mode === 'dash' ||
                  (isBili &&
                    Array.isArray(extra.dash_audio) &&
                    extra.dash_audio.length > 0)
                    ? Array.isArray(extra.dash_audio) &&
                      isSafeHttpUrl(extra.dash_audio[0]?.url)
                      ? extra.dash_audio[0].url
                      : isSafeHttpUrl(media.music?.url)
                        ? media.music.url
                        : ''
                    : ''

                const filename = buildSanitizedFilename(
                  isBili
                    ? [
                        media.title,
                        extra.part && extra.part !== media.title
                          ? extra.part
                          : '',
                        extra.bvid || (extra.ep_id ? `ep${extra.ep_id}` : ''),
                        media.quality,
                      ]
                    : [media.title, media.quality],
                  isBili ? 'bilibili_video' : 'media',
                )

                directDownloadHref = buildProxyUrl(media.url, {
                  platform: isBili ? 'bilibili' : platStr,
                  mediaType: platStr === 'netease' ? 'audio' : 'video',
                  audioUrl: dashAudioUrl || undefined,
                  filename,
                  download: true,
                })
                if (dashAudioUrl) {
                  directDownloadLabel = '直接下载 (有声)'
                }
              } else if (isSafeHttpUrl(media.images?.[0])) {
                const filename = buildSanitizedFilename(
                  [media.title, '1'],
                  'image',
                )
                directDownloadHref = buildProxyUrl(media.images[0], {
                  platform: platStr,
                  mediaType: 'image',
                  filename,
                  download: true,
                })
                directDownloadLabel = '下载首图'
              }
            }

            const isInlineOpen = expandedInlineKey === rowKey
            const isErrorJsonOpen = expandedErrorJsonKey === rowKey

            return (
              <div
                key={rowKey}
                className={cn(
                  'flex flex-col gap-3 rounded-[16px] border p-3.5 transition-colors',
                  isOk
                    ? 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:border-[var(--accent-border)]'
                    : 'border-[var(--danger-border)] bg-[var(--danger-soft)]/35',
                )}
              >
                <div className="flex flex-wrap items-center justify-between gap-3.5">
                  {/* Left: Cover Thumbnail + Badges + Title/Author/URL */}
                  <div className="flex min-w-0 flex-1 items-center gap-3">
                    {isOk && media ? (
                      <BatchThumb
                        key={coverCandidate || 'fallback'}
                        url={coverCandidate}
                        platform={platStr}
                      />
                    ) : (
                      <div className="grid size-12 shrink-0 place-items-center rounded-[10px] border border-[var(--danger-border)] bg-[var(--danger-soft)] text-[var(--danger)]">
                        <AlertCircle className="size-5" />
                      </div>
                    )}

                    <div className="min-w-0 flex-1">
                      <div className="mb-1 flex flex-wrap items-center gap-1.5">
                        <Badge platform={platStr}>
                          {getPlatformLabel(platStr)}
                        </Badge>
                        {isOk && media ? (
                          <>
                            <Badge variant="success">
                              {formatMediaTypeLabel(media, platStr)}
                            </Badge>
                            {media.quality && (
                              <Badge variant="neutral">{media.quality}</Badge>
                            )}
                          </>
                        ) : (
                          <Badge variant="danger">错误 {item.code}</Badge>
                        )}
                      </div>

                      <p
                        className={cn(
                          'truncate text-sm font-semibold',
                          isOk
                            ? 'text-[var(--text-primary)]'
                            : 'text-[var(--danger)]',
                        )}
                      >
                        {isOk && media
                          ? media.title ||
                            media.desc ||
                            `${getPlatformLabel(platStr)} 无标题作品`
                          : `解析失败 (${item.code})：${item.msg || '未知错误'}`}
                      </p>

                      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 truncate text-xs text-[var(--text-muted)]">
                        {isOk && media?.author?.name && (
                          <>
                            <span className="font-medium text-[var(--text-secondary)]">
                              @{media.author.name}
                            </span>
                            <span>·</span>
                          </>
                        )}
                        <span className="truncate">{item.input_url}</span>
                      </div>
                    </div>
                  </div>

                  {/* Right: Action Buttons */}
                  <div className="flex flex-wrap items-center gap-1.5">
                    {isOk && media ? (
                      <>
                        {isBili && biliTargetUrl && (
                          <Button
                            type="button"
                            variant="bili"
                            size="xs"
                            disabled={
                              !biliDownloadEnabled || isQueueingThisBili
                            }
                            title={
                              biliDownloadEnabled
                                ? BILI_ENABLED_TITLE
                                : BILI_DISABLED_TITLE
                            }
                            onClick={() =>
                              void handleEnqueueSingleBilibili(
                                rowKey,
                                biliTargetUrl,
                              )
                            }
                          >
                            <Zap className="size-3" />
                            <span>
                              {isQueueingThisBili ? '入队中...' : '高速下载'}
                            </span>
                          </Button>
                        )}

                        <Button
                          type="button"
                          variant="subtle"
                          size="xs"
                          onClick={() => void handleCopyItemDirectUrls(media)}
                        >
                          <Copy className="size-3" />
                          <span>复制直链</span>
                        </Button>

                        {directDownloadHref && (
                          <Button asChild variant="subtle" size="xs">
                            <a
                              href={directDownloadHref}
                              download=""
                              rel="noopener"
                            >
                              <Download className="size-3" />
                              <span>{directDownloadLabel}</span>
                            </a>
                          </Button>
                        )}

                        <Button
                          type="button"
                          variant="subtle"
                          size="xs"
                          title="查看 3.0 原始 JSON 响应与详情"
                          onClick={() =>
                            openWorkDetail(media, {
                              platform: platStr,
                              sourceUrl: item.input_url || '',
                              rawResponse: {
                                code: item.code,
                                msg: item.msg,
                                data: item.data,
                              },
                              returnTab: 'batch',
                            })
                          }
                        >
                          <Code2 className="size-3" />
                          <span>JSON</span>
                        </Button>

                        <Button
                          type="button"
                          variant="primary"
                          size="xs"
                          onClick={() =>
                            openWorkDetail(media, {
                              platform: platStr,
                              sourceUrl: item.input_url || '',
                              rawResponse: {
                                code: item.code,
                                msg: item.msg,
                                data: item.data,
                              },
                              returnTab: 'batch',
                            })
                          }
                        >
                          <Eye className="size-3" />
                          <span>详情预览</span>
                        </Button>

                        {renderMediaCard && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="xs"
                            aria-label={isInlineOpen ? '收起卡片' : '展开卡片'}
                            title={
                              isInlineOpen ? '收起内联卡片' : '在列表内展开卡片'
                            }
                            onClick={() => {
                              if (isInlineOpen) {
                                disposeMediaWithin(inlineCardStageRef.current)
                                setExpandedInlineKey(null)
                              } else {
                                disposeMediaWithin(inlineCardStageRef.current)
                                setExpandedInlineKey(rowKey)
                              }
                            }}
                          >
                            {isInlineOpen ? (
                              <ChevronUp className="size-3.5" />
                            ) : (
                              <ChevronDown className="size-3.5" />
                            )}
                          </Button>
                        )}
                      </>
                    ) : (
                      <>
                        {item.code === 401 && isQRAuthPlatform(platStr) && (
                          <Button
                            type="button"
                            variant="primary"
                            size="xs"
                            onClick={() =>
                              openAuthForPlatform(platStr, {
                                autoStartQR: true,
                                returnTab: 'batch',
                              })
                            }
                          >
                            <QrCode className="size-3" />
                            <span>扫码登录</span>
                          </Button>
                        )}
                        <Button
                          type="button"
                          variant="subtle"
                          size="xs"
                          onClick={() =>
                            setExpandedErrorJsonKey((prev) =>
                              prev === rowKey ? null : rowKey,
                            )
                          }
                        >
                          <Code2 className="size-3" />
                          <span>{isErrorJsonOpen ? '收起 JSON' : 'JSON'}</span>
                        </Button>
                      </>
                    )}
                  </div>
                </div>

                {/* Optional Inline Expanded Media Card */}
                {isOk && media && isInlineOpen && renderMediaCard && (
                  <div className="border-t border-[var(--border-subtle)] pt-3">
                    {renderMediaCard({
                      media,
                      platformHint: platStr,
                      rawResponse: {
                        code: item.code,
                        msg: item.msg,
                        data: item.data,
                      },
                      compact: true,
                    })}
                  </div>
                )}

                {/* Failed Item Raw JSON Inspection */}
                {!isOk && isErrorJsonOpen && (
                  <pre className="max-h-48 overflow-auto rounded-[12px] border border-[var(--border-strong)] bg-[#0b0e17] p-3 text-xs text-slate-200">
                    {JSON.stringify(
                      {
                        code: item.code,
                        msg: item.msg,
                        platform: item.platform,
                        input_url: item.input_url,
                        data: item.data,
                      },
                      null,
                      2,
                    )}
                  </pre>
                )}
              </div>
            )
          })}
        </div>
      )}

      {/* 3-Step Empty State */}
      {showEmptyState && (
        <div className="rounded-[20px] border border-dashed border-[var(--border-strong)] px-6 py-8 text-center">
          <p className="text-base font-bold text-[var(--text-primary)]">
            三步完成批量解析
          </p>
          <ol className="mt-4.5 grid list-none grid-cols-1 gap-3 p-0 text-left md:grid-cols-3">
            {STEP_ITEMS.map((item) => (
              <li
                key={item.step}
                className="flex items-start gap-3 rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5"
              >
                <span className="bg-gradient-brand grid size-6.5 shrink-0 place-items-center rounded-full text-xs font-bold text-white">
                  {item.step}
                </span>
                <div className="flex flex-col gap-0.5">
                  <strong className="text-[0.86rem] text-[var(--text-primary)]">
                    {item.title}
                  </strong>
                  <span className="text-xs text-[var(--text-muted)]">
                    {item.desc}
                  </span>
                </div>
              </li>
            ))}
          </ol>
        </div>
      )}
    </section>
  )
}

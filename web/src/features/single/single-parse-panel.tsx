import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  ChevronDown,
  ClipboardPaste,
  Disc3,
  History,
  Image as ImageIcon,
  KeyRound,
  Loader2,
  MessageSquare,
  Music2,
  Play,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  Square,
  Trash2,
  Tv2,
} from 'lucide-react'

import { QRPlatformLogo } from '@/components/icons/qr-platform-logos'
import { Alert } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { disposeMediaWithin, parseSingleWork } from '@/lib/api'
import { useApp } from '@/lib/app-context'
import { setImageDownloadFormat } from '@/lib/image-download'
import {
  ADVANCED_OPTION_SCOPES,
  buildSingleParseRequest,
  DEFAULT_ADVANCED_PARSE_OPTIONS,
  detectPlatformHint,
  detectRouteMismatch,
  formatDetectedPlatformHint,
  getPlatformLabel,
  getVisibleAdvancedGroups,
  hasActiveAdvancedOptions,
  isQRAuthPlatform,
  isTwitterAuthorOrSearchInput,
  PLATFORM_IDS,
  PLATFORM_META,
  platformMatchesScope,
  resolveEffectiveSinglePlatform,
  SINGLE_ROUTE_PLATFORMS,
} from '@/lib/platforms'
import type {
  AdvancedParseOptions,
  ApiEnvelope,
  MediaData,
  PlatformId,
  RegisteredPlatformInfo,
  SessionHistoryEntry,
  SingleRoutePlatform,
  StudioRoute,
} from '@/lib/types'
import { cn } from '@/lib/utils'

import {
  AdvancedOptionsDrawer,
  validateJsonPayload,
} from './advanced-options-drawer'
import {
  KNOWN_VIDEO_QUALITY_SET,
  type SingleParseErrorState,
  type SingleParsePanelProps,
} from './types'

const MAX_SESSION_HISTORY = 12
const SINGLE_PARSE_ROUTE: StudioRoute = { view: 'parse', sub: 'single' }

interface ActiveSingleResult {
  media: MediaData
  raw: ApiEnvelope<MediaData>
  platform: PlatformId | 'auto' | string
  input: string
}

function RenderedMediaStage({
  renderMediaCard,
  media,
  platformHint,
  rawResponse,
  sourceUrl,
  onReparseEpisode,
}: {
  renderMediaCard: SingleParsePanelProps['renderMediaCard']
  media: MediaData
  platformHint: string
  rawResponse: unknown
  sourceUrl: string
  onReparseEpisode: (
    targetUrl: string,
    options?: {
      page?: number
      quality?: string
      codec?: string
      format?: string
    },
  ) => void
}) {
  return (
    <>
      {renderMediaCard({
        media,
        platformHint,
        rawResponse,
        sourceUrl,
        onReparseEpisode,
      })}
    </>
  )
}

const FEATURE_TILES = [
  {
    title: '无水印视频',
    desc: '多码率 / 编码流切换',
    icon: Play,
    iconTone: 'bg-indigo-500/15 text-indigo-400',
  },
  {
    title: '原图图集',
    desc: '全屏预览 · 批量下载',
    icon: ImageIcon,
    iconTone: 'bg-sky-500/15 text-sky-400',
  },
  {
    title: '实况 Live Photo',
    desc: '悬停播放 · 视频 + 静态图',
    icon: Disc3,
    iconTone: 'bg-amber-500/15 text-amber-400',
  },
  {
    title: '音乐与歌词',
    desc: '网易云多音质 · 双语歌词',
    icon: Music2,
    iconTone: 'bg-pink-500/15 text-pink-400',
  },
  {
    title: '评论区媒体',
    desc: '评论图片 / 实况提取',
    icon: MessageSquare,
    iconTone: 'bg-emerald-500/15 text-emerald-400',
  },
] as const

export function SingleParsePanel({ renderMediaCard }: SingleParsePanelProps) {
  const {
    route,
    registeredPlatforms,
    setAuthRequired,
    openApiKeyPrompt,
    openCredentialsSettings,
    openAuthForPlatform,
    stageToBiliDownloader,
    navigateToDouyinHome,
    showToast,
  } = useApp()

  const [selectedPlatform, setSelectedPlatform] =
    useState<SingleRoutePlatform>('auto')
  const [inputText, setInputText] = useState('')
  const [advOpen, setAdvOpen] = useState(false)
  const [offlineOpen, setOfflineOpen] = useState(false)
  const [showAllAdv, setShowAllAdv] = useState(false)
  const [advOptions, setAdvOptions] = useState<AdvancedParseOptions>(() => ({
    ...DEFAULT_ADVANCED_PARSE_OPTIONS,
  }))

  const [isSubmitting, setIsSubmitting] = useState(false)
  const [loadingText, setLoadingText] = useState(
    '正在提取无水印原画直链与元数据...',
  )
  const [activeResult, setActiveResult] = useState<ActiveSingleResult | null>(
    null,
  )
  const [collectionNotice, setCollectionNotice] = useState<string | null>(null)
  const [errorState, setErrorState] = useState<SingleParseErrorState | null>(
    null,
  )
  const [sessionHistory, setSessionHistory] = useState<SessionHistoryEntry[]>(
    [],
  )

  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const resultStageRef = useRef<HTMLDivElement | null>(null)
  const abortControllerRef = useRef<AbortController | null>(null)
  const lastTrackedInputRef = useRef('')
  const latestRetryRef = useRef<() => void>(() => {})

  // Dispose active <video>/<audio> proxy streams when leaving sub-workspace or unmounting
  const isSingleRouteActive = route.view === 'parse' && route.sub === 'single'
  useEffect(() => {
    if (!isSingleRouteActive) {
      disposeMediaWithin(resultStageRef.current)
    }
  }, [isSingleRouteActive])

  useEffect(() => {
    const stageEl = resultStageRef.current
    return () => {
      abortControllerRef.current?.abort()
      disposeMediaWithin(stageEl)
    }
  }, [])

  const { effectivePlat } = useMemo(
    () =>
      resolveEffectiveSinglePlatform(
        selectedPlatform,
        inputText,
        advOptions.initial_state,
      ),
    [selectedPlatform, inputText, advOptions.initial_state],
  )

  const detectedHint = useMemo(
    () => formatDetectedPlatformHint(inputText),
    [inputText],
  )

  const routeMismatch = useMemo(
    () => detectRouteMismatch(selectedPlatform, inputText),
    [selectedPlatform, inputText],
  )

  const visibleGroups = useMemo(
    () => getVisibleAdvancedGroups(String(effectivePlat), showAllAdv),
    [effectivePlat, showAllAdv],
  )

  const hasActiveAdv = useMemo(
    () => hasActiveAdvancedOptions(String(effectivePlat), advOptions),
    [effectivePlat, advOptions],
  )

  const isBilibiliContext =
    selectedPlatform === 'bilibili' || detectedHint.detected === 'bilibili'

  const platformChipList = useMemo<RegisteredPlatformInfo[]>(() => {
    if (registeredPlatforms.length > 0) {
      return registeredPlatforms
    }
    return PLATFORM_IDS.map((id) => ({
      name: id,
      label: PLATFORM_META[id].label,
      domains: [PLATFORM_META[id].domainsHint],
    }))
  }, [registeredPlatforms])

  const handleManualInputChange = useCallback((nextValue: string) => {
    setInputText(nextValue)
    const trimmed = nextValue.trim()
    if (trimmed !== lastTrackedInputRef.current) {
      lastTrackedInputRef.current = trimmed
      setAdvOptions((prev) => (prev.p ? { ...prev, p: '' } : prev))
    }
  }, [])

  const updateAdvOption = useCallback(
    <K extends keyof AdvancedParseOptions>(
      key: K,
      value: AdvancedParseOptions[K],
    ) => {
      setAdvOptions((prev) => ({ ...prev, [key]: value }))
      if (
        key === 'image_format' &&
        (value === 'jpg' || value === 'png' || value === 'webp')
      ) {
        setImageDownloadFormat('single', value)
      }
    },
    [],
  )

  const resetAdvOptions = useCallback(() => {
    setAdvOptions({ ...DEFAULT_ADVANCED_PARSE_OPTIONS })
    showToast('已重置全部高级解析参数', 'info')
  }, [showToast])

  const pushSessionHistory = useCallback(
    (entry: Omit<SessionHistoryEntry, 'id' | 'timestamp'>) => {
      setSessionHistory((prev) => {
        const filtered = prev.filter(
          (h) => !(h.input && h.input === entry.input && h.title === entry.title),
        )
        const nextEntry: SessionHistoryEntry = {
          ...entry,
          id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          timestamp: Date.now(),
        }
        return [nextEntry, ...filtered].slice(0, MAX_SESSION_HISTORY)
      })
    },
    [],
  )

  const handleCancelParse = useCallback(() => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort()
      abortControllerRef.current = null
      setIsSubmitting(false)
      showToast('已取消当前解析请求', 'info')
    }
  }, [showToast])

  const handleStageToBiliWorkstation = useCallback(() => {
    const trimmed = inputText.trim()
    if (
      activeResult &&
      activeResult.platform === 'bilibili' &&
      (!trimmed || activeResult.input === trimmed)
    ) {
      stageToBiliDownloader({
        seedMedia: activeResult.media,
        rawResponse: activeResult.raw,
        sourceUrl: activeResult.input,
      })
      return
    }
    stageToBiliDownloader({
      urls: trimmed ? [trimmed] : undefined,
    })
  }, [activeResult, inputText, stageToBiliDownloader])

  const executeParse = useCallback(
    async (
      customInput?: string,
      customOpts?: AdvancedParseOptions,
      overrideParams: Record<string, string> = {},
    ) => {
      const targetInput = customInput !== undefined ? customInput : inputText
      const targetOpts = customOpts !== undefined ? customOpts : advOptions

      const { effectivePlat: currentEffectivePlat } =
        resolveEffectiveSinglePlatform(
          selectedPlatform,
          targetInput,
          targetOpts.initial_state,
        )

      // Validate offline JSON inputs when active in current platform scope
      if (
        platformMatchesScope(
          String(currentEffectivePlat),
          ADVANCED_OPTION_SCOPES.xiaohongshuImage,
        ) &&
        targetOpts.initial_state.trim()
      ) {
        const check = validateJsonPayload(targetOpts.initial_state, true)
        if (!check.valid) {
          setAdvOpen(true)
          setOfflineOpen(true)
          showToast(`initial_state JSON 格式无效：${check.error}`, 'error')
          return
        }
      }

      if (
        platformMatchesScope(
          String(currentEffectivePlat),
          ADVANCED_OPTION_SCOPES.comments,
        ) &&
        targetOpts.comments_data.trim()
      ) {
        const check = validateJsonPayload(targetOpts.comments_data, false)
        if (!check.valid) {
          setAdvOpen(true)
          setOfflineOpen(true)
          showToast(`comments_data JSON 格式无效：${check.error}`, 'error')
          return
        }
      }

      const req = buildSingleParseRequest(
        selectedPlatform,
        targetInput,
        targetOpts,
        overrideParams,
      )

      if (!req.rawInput && !req.body.initial_state) {
        showToast('请先粘贴分享口令、作品链接或作品 ID', 'error')
        textareaRef.current?.focus()
        return
      }

      // Smoothly route Douyin user homepage URLs or X (Twitter) timeline/search URLs in auto mode to Author Collection (`parse/author`)
      if (req.isDouyinHomeRedirect) {
        navigateToDouyinHome(req.rawInput)
        showToast(
          '识别为抖音用户主页链接，已自动切换至「作者主页采集」提取作品',
          'info',
        )
        return
      }
      if (req.isTwitterHomeRedirect) {
        navigateToDouyinHome(req.rawInput)
        showToast(
          '识别为 X (Twitter) 主页或搜索链接，已自动切换至「作者主页采集」批量提取',
          'info',
        )
        return
      }

      abortControllerRef.current?.abort()
      const controller = new AbortController()
      abortControllerRef.current = controller

      disposeMediaWithin(resultStageRef.current)
      setErrorState(null)
      setCollectionNotice(null)
      setActiveResult(null)
      setIsSubmitting(true)
      setLoadingText(
        req.body.include_comments === '1'
          ? '正在解析无水印媒体并提取评论区数据（评论提取最长约需 15~55 秒）...'
          : '正在提取无水印原画直链与元数据...',
      )

      try {
        const res = await parseSingleWork<MediaData | MediaData[]>(
          req.endpoint,
          req.body,
          controller.signal,
        )

        if (controller.signal.aborted) return

        if (!res.ok) {
          if (res.isServerApiKeyUnauthorized) {
            setAuthRequired(true)
            openApiKeyPrompt()
          }
          setErrorState({
            code: res.code,
            msg: res.msg || '请核对分享链接是否有效或稍后重试',
            platform: req.effectivePlat,
            isServerApiKeyUnauthorized: res.isServerApiKeyUnauthorized,
          })
          return
        }

        const effectiveInput = String(req.body.url || req.rawInput || '').trim()
        const hinted = detectPlatformHint(effectiveInput)
        const resolvedPlatform =
          req.selectedPlat !== 'auto'
            ? req.selectedPlat
            : hinted || req.effectivePlat || 'auto'

        if (Array.isArray(res.data)) {
          setCollectionNotice(
            `解析成功，共返回 ${res.data.length} 条集合记录。建议在「作者主页采集」工作区进行游标分页浏览与批量保存。`,
          )
          return
        }

        const rawEnvelope = res.raw as ApiEnvelope<MediaData>
        setActiveResult({
          media: res.data,
          raw: rawEnvelope,
          platform: resolvedPlatform,
          input: effectiveInput,
        })

        pushSessionHistory({
          title:
            res.data?.title ||
            res.data?.desc ||
            getPlatformLabel(resolvedPlatform),
          media: res.data,
          raw: rawEnvelope,
          platform: (resolvedPlatform as PlatformId | 'auto') || 'auto',
          input: effectiveInput,
        })
      } catch (err) {
        if (
          controller.signal.aborted ||
          (err instanceof DOMException && err.name === 'AbortError')
        ) {
          return
        }
        setErrorState({
          code: 500,
          msg:
            err instanceof Error
              ? err.message
              : '网络请求异常，请检查后端服务是否运行',
          platform: req.effectivePlat,
          isServerApiKeyUnauthorized: false,
        })
      } finally {
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null
          setIsSubmitting(false)
        }
      }
    },
    [
      inputText,
      advOptions,
      selectedPlatform,
      showToast,
      navigateToDouyinHome,
      setAuthRequired,
      openApiKeyPrompt,
      pushSessionHistory,
    ],
  )

  useEffect(() => {
    latestRetryRef.current = () => {
      void executeParse()
    }
  }, [executeParse])

  const handlePaste = useCallback(async () => {
    try {
      const clip = await navigator.clipboard.readText()
      if (clip && clip.trim()) {
        handleManualInputChange(clip.trim())
      } else {
        showToast('剪贴板为空', 'info')
      }
    } catch {
      showToast('浏览器未授权读取剪贴板，请使用 Ctrl+V 手动粘贴', 'error')
    }
  }, [handleManualInputChange, showToast])

  const handleClear = useCallback(() => {
    abortControllerRef.current?.abort()
    abortControllerRef.current = null
    setIsSubmitting(false)
    handleManualInputChange('')
    disposeMediaWithin(resultStageRef.current)
    setActiveResult(null)
    setErrorState(null)
    setCollectionNotice(null)
  }, [handleManualInputChange])

  const handleRestoreHistory = useCallback((item: SessionHistoryEntry) => {
    abortControllerRef.current?.abort()
    abortControllerRef.current = null
    setIsSubmitting(false)
    disposeMediaWithin(resultStageRef.current)
    if (item.input) {
      setInputText(item.input)
      lastTrackedInputRef.current = item.input.trim()
    }
    setErrorState(null)
    setCollectionNotice(null)
    setActiveResult({
      media: item.media,
      raw: item.raw,
      platform: item.platform,
      input: item.input,
    })
  }, [])

  const handleReparseEpisode = useCallback(
    (
      targetUrl: string,
      options?: {
        page?: number
        quality?: string
        codec?: string
        format?: string
      },
    ) => {
      const currentInput = activeResult?.input || inputText.trim()
      const nextUrl = targetUrl.trim() || currentInput
      const nextOpts: AdvancedParseOptions = { ...advOptions }
      const overrides: Record<string, string> = {}

      if (nextUrl) {
        setInputText(nextUrl)
        lastTrackedInputRef.current = nextUrl
        overrides.url = nextUrl
      }

      if (options?.page !== undefined && options.page > 0) {
        nextOpts.p = String(options.page)
        overrides.p = String(options.page)
      } else if (
        targetUrl.trim() &&
        activeResult?.input &&
        targetUrl.trim() !== activeResult.input
      ) {
        nextOpts.p = ''
      }

      if (options?.quality) {
        overrides.quality = options.quality
        if (KNOWN_VIDEO_QUALITY_SET.has(options.quality)) {
          nextOpts.quality = options.quality
        }
      }

      if (options?.codec !== undefined) {
        nextOpts.codec = options.codec
        if (options.codec) {
          overrides.codec = options.codec
        }
      }

      if (options?.format) {
        nextOpts.format = options.format
        if (options.format !== 'auto') {
          overrides.format = options.format
        }
      }

      const maybeLevel = (options as { level?: string } | undefined)?.level
      if (maybeLevel !== undefined) {
        nextOpts.level = maybeLevel
        if (maybeLevel) {
          overrides.level = maybeLevel
        }
      }

      setAdvOptions(nextOpts)
      void executeParse(nextUrl, nextOpts, overrides)
    },
    [activeResult, inputText, advOptions, executeParse],
  )

  const showEmptyState =
    !isSubmitting && !errorState && !activeResult && !collectionNotice

  return (
    <section
      id="panel-single"
      aria-label="单作品解析"
      className="flex flex-col gap-4"
    >
      {/* Compact Two-Tier Workspace Summary Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2 text-xs text-[var(--text-secondary)]">
          <Sparkles className="size-3.5 shrink-0 text-[var(--accent-text)]" />
          <span className="truncate">
            粘贴分享口令、短链、网页链接或作品 ID，即时在线预览无水印原画、图集、实况、歌词与 JSON 3.0 元数据
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <Badge variant="neutral" className="text-[0.68rem]">
            14 平台无状态直解
          </Badge>
          <Badge variant="accent" className="text-[0.68rem]">
            JSON 3.0
          </Badge>
        </div>
      </div>

      <Card className="gap-0 p-5 sm:px-5.5 sm:py-5">
        {/* Route Selector & Real-Time Platform Detection Pill */}
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <Label
              htmlFor="single-route-select"
              className="text-xs font-semibold whitespace-nowrap text-[var(--text-secondary)]"
            >
              解析路由
            </Label>
            <Select
              value={selectedPlatform}
              onValueChange={(val) =>
                setSelectedPlatform(val as SingleRoutePlatform)
              }
            >
              <SelectTrigger
                id="single-route-select"
                size="sm"
                className="w-auto min-w-[250px]"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="auto">
                  ✨ 自动识别平台 (/api/v1/parse)
                </SelectItem>
                {SINGLE_ROUTE_PLATFORMS.map((platId) => (
                  <SelectItem key={platId} value={platId}>
                    {PLATFORM_META[platId].label} ({platId})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {detectedHint.detected && (
            <div className="flex flex-wrap items-center gap-2">
              <Badge
                platform={detectedHint.detected}
                className="is-live-pill gap-1.5 px-3 py-1 text-xs font-semibold"
              >
                {detectedHint.text}
              </Badge>
              {(detectedHint.detected === 'douyinhome' ||
                (detectedHint.detected === 'twitter' &&
                  isTwitterAuthorOrSearchInput(inputText))) && (
                <Button
                  type="button"
                  variant="primary"
                  size="xs"
                  onClick={() => navigateToDouyinHome(inputText.trim())}
                >
                  <span>前往作者主页采集</span>
                  <ArrowUpRight className="size-3.5" />
                </Button>
              )}
            </div>
          )}
        </div>

        {/* Route-Mismatch Alert */}
        {routeMismatch.mismatch && (
          <Alert variant="warning" className="mb-3 py-2.5">
            <div className="flex items-center gap-2 text-xs sm:text-[0.82rem]">
              <AlertTriangle className="size-4 shrink-0 text-[var(--warning)]" />
              <span>{routeMismatch.message}</span>
            </div>
            <div className="flex items-center gap-2">
              {(routeMismatch.detected === 'douyinhome' ||
                (routeMismatch.detected === 'twitter' &&
                  isTwitterAuthorOrSearchInput(inputText))) && (
                <Button
                  type="button"
                  variant="primary"
                  size="xs"
                  onClick={() => navigateToDouyinHome(inputText.trim())}
                >
                  <span>切换至作者主页采集</span>
                  <ArrowUpRight className="size-3.5" />
                </Button>
              )}
              <Button
                type="button"
                variant="subtle"
                size="xs"
                onClick={() => setSelectedPlatform('auto')}
              >
                切换为自动识别
              </Button>
            </div>
          </Alert>
        )}

        {/* Contextual Bilibili Parse-First Workstation Tip Bar */}
        {isBilibiliContext && (
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2.5 rounded-[12px] border border-[#fb7299]/35 bg-[#fb7299]/8 px-3.5 py-2.5 text-xs">
            <div className="flex min-w-0 flex-1 items-center gap-2 text-[var(--text-primary)]">
              <Tv2 className="size-4 shrink-0 text-[#fb7299]" />
              <span>
                当前工作区支持 B 站在线流预览与 JSON 3.0 解析；如需多 P / 番剧 / 收藏夹 / UP 空间选集表、画质编码选择与弹幕字幕落盘下载，请进入下载工作站。
              </span>
            </div>
            <Button
              type="button"
              variant="bili"
              size="xs"
              onClick={handleStageToBiliWorkstation}
            >
              <span>前往 B 站下载工作站选集配置</span>
              <ArrowRight className="size-3.5" />
            </Button>
          </div>
        )}

        {/* Share Textarea & Collapsible Advanced Options */}
        <Collapsible open={advOpen} onOpenChange={setAdvOpen}>
          <div className="flex flex-col gap-3">
            <Textarea
              ref={textareaRef}
              id="singleInput"
              rows={4}
              spellCheck={false}
              className="min-h-[108px] resize-y text-[0.93rem] leading-relaxed"
              placeholder={
                '在此粘贴分享文案或链接，例如：\n• 抖音 / 小红书 / 快手 / 微博 / 皮皮虾 / 最右 分享文本或短链\n• X (Twitter) 推文链接 (x.com / twitter.com / t.co) 或推文 ID（支持免 Cookie 直解与评论提取）\n• B站视频 / 番剧(ep/ss/md) / 课堂 / UP空间 / 收藏夹 / 合集 / BV·av 号 (支持 b23.tv / bili2233.cn / bili.im)\n• 豆包 AI / 即梦 AI 分享链接 · 网易云音乐链接或歌曲 ID'
              }
              value={inputText}
              onChange={(e) => handleManualInputChange(e.target.value)}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                  e.preventDefault()
                  if (!isSubmitting) {
                    void executeParse()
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
                  onClick={() => void handlePaste()}
                >
                  <ClipboardPaste className="size-4" />
                  <span>粘贴</span>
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

                <span
                  aria-hidden="true"
                  className="mx-0.5 hidden h-5 w-px bg-[var(--border-strong)] sm:inline-block"
                />

                <CollapsibleTrigger asChild>
                  <Button
                    type="button"
                    variant="subtle"
                    size="sm"
                    aria-expanded={advOpen}
                    className={cn(
                      advOpen &&
                        'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]',
                    )}
                  >
                    <SlidersHorizontal className="size-4" />
                    <span>高级参数 &amp; 评论提取</span>
                    {hasActiveAdv && (
                      <Badge
                        variant="accent"
                        className="px-1.5 py-0 text-[0.66rem]"
                      >
                        已启用
                      </Badge>
                    )}
                    <ChevronDown
                      className={cn(
                        'size-3.5 opacity-75 transition-transform duration-200',
                        advOpen && 'rotate-180',
                      )}
                    />
                  </Button>
                </CollapsibleTrigger>
              </div>

              <div className="flex flex-wrap items-center gap-2.5">
                <span className="hidden items-center gap-1 text-xs text-[var(--text-muted)] sm:inline-flex">
                  <kbd className="rounded border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[0.7rem]">
                    Ctrl
                  </kbd>
                  <span>+</span>
                  <kbd className="rounded border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[0.7rem]">
                    Enter
                  </kbd>
                </span>

                {isSubmitting && (
                  <Button
                    type="button"
                    variant="destructive-ghost"
                    size="sm"
                    onClick={handleCancelParse}
                  >
                    <Square className="size-3.5 fill-current" />
                    <span>取消请求</span>
                  </Button>
                )}

                <Button
                  type="button"
                  variant="primary"
                  size="lg"
                  disabled={isSubmitting}
                  onClick={() => void executeParse()}
                >
                  {isSubmitting ? (
                    <Loader2 className="size-4 animate-spin" />
                  ) : (
                    <Sparkles className="size-4" />
                  )}
                  <span>{isSubmitting ? '解析中...' : '立即解析'}</span>
                </Button>
              </div>
            </div>
          </div>

          <CollapsibleContent>
            <AdvancedOptionsDrawer
              options={advOptions}
              visibleGroups={visibleGroups}
              showAll={showAllAdv}
              hasActive={hasActiveAdv}
              offlineOpen={offlineOpen}
              onOfflineOpenChange={setOfflineOpen}
              onToggleShowAll={() => setShowAllAdv((prev) => !prev)}
              onResetOptions={resetAdvOptions}
              onUpdateOption={updateAdvOption}
            />
          </CollapsibleContent>
        </Collapsible>

        {/* 14-Platform Quick-Picker Chips Bar */}
        <div className="mt-4 flex flex-col gap-2.5 border-t border-[var(--border-subtle)] pt-3.5 sm:flex-row sm:items-start">
          <span className="shrink-0 pt-1 text-xs font-semibold text-[var(--text-muted)]">
            快捷选择平台
          </span>
          <div
            id="platformChipsBar"
            aria-label="支持平台列表"
            className="flex flex-wrap items-center gap-1.5"
          >
            <button
              type="button"
              onClick={() => setSelectedPlatform('auto')}
              className={cn(
                'inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition-all',
                selectedPlatform === 'auto'
                  ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] font-semibold text-[var(--accent-text)]'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--text-primary)]',
              )}
            >
              ✨ 自动识别 (全部 14 平台)
            </button>

            {platformChipList.map((plat) => {
              const name = String(plat.name)
              const domainsTitle =
                Array.isArray(plat.domains) && plat.domains.length > 0
                  ? `支持域名: ${plat.domains.join(', ')}`
                  : undefined

              if (name === 'douyinhome') {
                return (
                  <button
                    key={name}
                    type="button"
                    title="点击切换到「媒体解析中心 · 作者主页采集」批量提取作品"
                    onClick={() =>
                      navigateToDouyinHome(
                        detectedHint.detected === 'douyinhome'
                          ? inputText.trim()
                          : '',
                      )
                    }
                    className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2.5 py-1 text-xs text-[var(--text-secondary)] transition-all hover:border-[var(--accent-border)] hover:text-[var(--text-primary)]"
                  >
                    <span>作者主页采集</span>
                    <ArrowUpRight className="size-3" />
                  </button>
                )
              }

              const isSelected = selectedPlatform === name
              return (
                <button
                  key={name}
                  type="button"
                  title={domainsTitle}
                  onClick={() =>
                    setSelectedPlatform(name as SingleRoutePlatform)
                  }
                  className={cn(
                    'inline-flex cursor-pointer items-center gap-1 rounded-full border px-2.5 py-1 text-xs transition-all',
                    isSelected
                      ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] font-semibold text-[var(--accent-text)]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--text-primary)]',
                  )}
                >
                  {plat.label || getPlatformLabel(name)}
                </button>
              )
            })}
          </div>
        </div>
      </Card>

      {/* Session History Bar */}
      {sessionHistory.length > 0 && (
        <div
          id="historyBar"
          className="flex items-center gap-2.5 rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2"
        >
          <div className="inline-flex shrink-0 items-center gap-1.5 text-xs font-semibold text-[var(--text-muted)]">
            <History className="size-3.5" />
            <span>本次会话记录</span>
          </div>
          <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto py-0.5">
            {sessionHistory.map((item) => (
              <button
                key={item.id}
                type="button"
                title={item.title}
                onClick={() => handleRestoreHistory(item)}
                className="max-w-[240px] shrink-0 cursor-pointer truncate rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2.5 py-1 text-xs text-[var(--text-primary)] transition-colors hover:border-[var(--accent-border)] hover:bg-[var(--accent-soft)]"
              >
                [{getPlatformLabel(item.platform)}] {item.title}
              </button>
            ))}
          </div>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => setSessionHistory([])}
          >
            清空记录
          </Button>
        </div>
      )}

      {/* Single Parse Result Stage */}
      <div ref={resultStageRef} id="singleResultArea" className="empty:hidden">
        {isSubmitting && (
          <Card className="items-center justify-center gap-3 px-6 py-10 text-center">
            <Loader2 className="size-8 animate-spin text-[var(--accent)]" />
            <p className="text-sm text-[var(--text-secondary)]">
              {loadingText}
            </p>
            <Button
              type="button"
              variant="subtle"
              size="xs"
              onClick={handleCancelParse}
            >
              取消本次解析
            </Button>
          </Card>
        )}

        {!isSubmitting && errorState && (
          <Card className="items-center gap-3 border-[var(--danger-border)] bg-gradient-to-b from-[var(--danger-soft)] to-[var(--bg-surface)] px-6 py-9 text-center">
            <h3 className="text-base font-bold text-[var(--danger)]">
              解析未成功 (状态码 {errorState.code})
            </h3>
            <p className="max-w-xl text-sm text-[var(--text-secondary)]">
              {errorState.msg}
            </p>

            <div className="mt-1 flex flex-wrap items-center justify-center gap-2.5">
              {errorState.code === 401 ? (
                errorState.isServerApiKeyUnauthorized ? (
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    onClick={openApiKeyPrompt}
                  >
                    <KeyRound className="size-4" />
                    <span>输入服务端 API Key</span>
                  </Button>
                ) : (
                  <>
                    {isQRAuthPlatform(errorState.platform) && (
                      <Button
                        type="button"
                        variant="primary"
                        size="sm"
                        onClick={() =>
                          openAuthForPlatform(errorState.platform, {
                            autoStartQR: true,
                            returnRoute: SINGLE_PARSE_ROUTE,
                            onLoginSuccess: () => latestRetryRef.current(),
                          })
                        }
                      >
                        <QRPlatformLogo
                          platform={errorState.platform}
                          size="xs"
                          className="size-4 rounded-[4.5px]"
                        />
                        <span>
                          前往{getPlatformLabel(errorState.platform)}扫码登录
                        </span>
                      </Button>
                    )}

                    <Button
                      type="button"
                      variant={
                        isQRAuthPlatform(errorState.platform)
                          ? 'secondary'
                          : 'primary'
                      }
                      size="sm"
                      onClick={() =>
                        openCredentialsSettings(errorState.platform)
                      }
                    >
                      <KeyRound className="size-4" />
                      <span>配置平台临时 Cookie</span>
                    </Button>
                  </>
                )
              ) : (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => void executeParse()}
                >
                  <RefreshCw className="size-3.5" />
                  <span>重新尝试解析</span>
                </Button>
              )}
            </div>
          </Card>
        )}

        {!isSubmitting && collectionNotice && (
          <Card className="flex-row flex-wrap items-center justify-between gap-3 p-5">
            <p className="text-sm text-[var(--text-primary)]">
              {collectionNotice}
            </p>
            <Button
              type="button"
              variant="primary"
              size="sm"
              onClick={() => navigateToDouyinHome(inputText.trim())}
            >
              <span>前往作者主页采集</span>
              <ArrowUpRight className="size-4" />
            </Button>
          </Card>
        )}

        {!isSubmitting && activeResult && (
          <RenderedMediaStage
            renderMediaCard={renderMediaCard}
            media={activeResult.media}
            platformHint={String(activeResult.platform)}
            rawResponse={activeResult.raw}
            sourceUrl={activeResult.input}
            onReparseEpisode={handleReparseEpisode}
          />
        )}
      </div>

      {/* 5-Tile Feature Empty State */}
      {showEmptyState && (
        <div className="rounded-[20px] border border-dashed border-[var(--border-strong)] px-6 py-7 text-center">
          <p className="text-sm font-bold text-[var(--text-primary)] sm:text-base">
            解析结果将展示在这里
          </p>
          <p className="mt-1 text-xs text-[var(--text-muted)]">
            一次解析即可获得以下全部可用内容
          </p>

          <div className="mt-4 grid grid-cols-1 gap-2.5 text-left sm:grid-cols-2 lg:grid-cols-5">
            {FEATURE_TILES.map((tile) => {
              const Icon = tile.icon
              return (
                <div
                  key={tile.title}
                  className="flex flex-col gap-1 rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5"
                >
                  <span
                    className={cn(
                      'grid size-8 place-items-center rounded-[10px]',
                      tile.iconTone,
                    )}
                  >
                    <Icon className="size-4" />
                  </span>
                  <strong className="mt-2 text-[0.86rem] text-[var(--text-primary)]">
                    {tile.title}
                  </strong>
                  <span className="text-xs text-[var(--text-muted)]">
                    {tile.desc}
                  </span>
                </div>
              )
            })}
          </div>
        </div>
      )}
    </section>
  )
}

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Check,
  CheckCircle2,
  ChevronDown,
  Code2,
  Copy,
  Download,
  KeyRound,
  LayoutGrid,
  Link2,
  Loader2,
  QrCode,
  RefreshCw,
  Square,
  User,
  X,
} from 'lucide-react'

import { QRPlatformLogo } from '@/components/icons/qr-platform-logos'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  buildProxyUrl,
  collectDirectUrlsFromMedia,
  isSafeHttpUrl,
  parseDouyinHome,
  triggerStaggeredDownloads,
} from '@/lib/api'
import { useApp } from '@/lib/app-context'
import {
  copyTextToClipboard,
  downloadBlobFile,
  formatCount,
} from '@/lib/platforms'
import type {
  DouyinHomeRequestParams,
  MediaData,
  StudioRoute,
} from '@/lib/types'
import { cn } from '@/lib/utils'

const DOWNLOAD_STAGGER_MS = 280
const DOWNLOAD_CONFIRM_THRESHOLD = 40
const AUTHOR_COLLECTION_ROUTE: StudioRoute = { view: 'parse', sub: 'author' }

interface LoadedDouyinWork {
  uid: string
  media: MediaData
}

interface DouyinHomeErrorState {
  code: number
  msg: string
  isServerApiKeyUnauthorized: boolean
}

function buildDouyinHomeParams(
  query: string,
  isLoadMore: boolean,
  count: number,
  currentSecUid: string,
  currentCursor: number | string,
): DouyinHomeRequestParams {
  const params: DouyinHomeRequestParams = { count }
  const isUrlLike = /https?:\/\//i.test(query) || /douyin\.com/i.test(query)

  if (isLoadMore && currentSecUid) {
    params.sec_uid = currentSecUid
    params.max_cursor = String(currentCursor)
  } else if (isUrlLike) {
    params.url = query
    if (isLoadMore) {
      params.max_cursor = String(currentCursor)
    }
  } else {
    params.id = query
    if (isLoadMore) {
      params.max_cursor = String(currentCursor)
    }
  }
  return params
}

function collectWorkDownloadHrefs(work: MediaData): string[] {
  const hrefs: string[] = []
  const pushProxy = (
    url: string | null | undefined,
    mediaType: 'video' | 'image',
  ) => {
    if (isSafeHttpUrl(url)) {
      hrefs.push(
        buildProxyUrl(url, {
          platform: 'douyin',
          mediaType,
          download: true,
        }),
      )
    }
  }

  pushProxy(work.url, 'video')
  if (Array.isArray(work.images)) {
    for (const img of work.images) {
      pushProxy(img, 'image')
    }
  }
  if (Array.isArray(work.live_photo)) {
    for (const lp of work.live_photo) {
      pushProxy(lp?.image, 'image')
      pushProxy(lp?.video, 'video')
    }
  }
  return hrefs
}

function formatWorkTypeBadge(work: MediaData): string {
  if (work.type === 'live') {
    return `◉ 实况 (${work.live_photo?.length || 1})`
  }
  if (work.type === 'image') {
    return `图集 (${work.images?.length || 1})`
  }
  return `视频${work.quality ? ` · ${work.quality}` : ''}`
}

function ProxiedWorkCover({ src, alt }: { src: string; alt: string }) {
  const [failed, setFailed] = useState(false)
  const proxied = isSafeHttpUrl(src)
    ? buildProxyUrl(src, { platform: 'douyin', mediaType: 'image' })
    : ''

  if (!proxied || failed) {
    return (
      <div
        aria-hidden="true"
        className="img-fallback-placeholder h-full w-full"
      />
    )
  }

  return (
    <img
      src={proxied}
      alt={alt}
      loading="lazy"
      onError={() => setFailed(true)}
      className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-104"
    />
  )
}

function ProxiedAvatar({ src, name }: { src?: string; name: string }) {
  const [failed, setFailed] = useState(false)
  const proxied = isSafeHttpUrl(src)
    ? buildProxyUrl(src, { platform: 'douyin', mediaType: 'image' })
    : ''

  if (!proxied || failed) {
    return (
      <span className="plat-avatar-douyin grid size-6 shrink-0 place-items-center rounded-full text-[0.7rem] font-bold text-white">
        {(name || '抖').slice(0, 1)}
      </span>
    )
  }

  return (
    <img
      src={proxied}
      alt=""
      loading="lazy"
      onError={() => setFailed(true)}
      className="size-6 shrink-0 rounded-full border border-[var(--border-subtle)] object-cover"
    />
  )
}

const INPUT_GUIDE_TILES = [
  {
    title: '抖音号',
    desc: '如 123456789',
    icon: User,
    iconTone: 'bg-indigo-500/15 text-indigo-400',
  },
  {
    title: '主页分享口令 / 链接',
    desc: '抖音 App「分享主页」',
    icon: Link2,
    iconTone: 'bg-sky-500/15 text-sky-400',
  },
  {
    title: 'sec_uid',
    desc: '作者唯一标识',
    icon: Code2,
    iconTone: 'bg-amber-500/15 text-amber-400',
  },
  {
    title: '当前登录账号',
    desc: '需先完成抖音扫码会话',
    icon: QrCode,
    iconTone: 'bg-emerald-500/15 text-emerald-400',
  },
] as const

export function DouyinHomePanel() {
  const {
    authSessions,
    douyinHomePrefill,
    clearDouyinHomePrefill,
    openAuthForPlatform,
    openApiKeyPrompt,
    openCredentialsSettings,
    openWorkDetail,
    setAuthRequired,
    showToast,
  } = useApp()

  const douyinSession = authSessions.douyin
  const isDouyinLoggedIn = Boolean(douyinSession?.logged_in)

  const [inputValue, setInputValue] = useState('')
  const [pageSize, setPageSize] = useState<number>(18)

  const [activeQuery, setActiveQuery] = useState('')
  const [secUid, setSecUid] = useState('')
  const [nextCursor, setNextCursor] = useState<number | string>(0)
  const [hasMore, setHasMore] = useState(false)
  const [hasFetchedOnce, setHasFetchedOnce] = useState(false)
  const [loadedWorks, setLoadedWorks] = useState<LoadedDouyinWork[]>([])

  const [isLoadingInitial, setIsLoadingInitial] = useState(false)
  const [isLoadingMore, setIsLoadingMore] = useState(false)
  const [errorState, setErrorState] = useState<DouyinHomeErrorState | null>(
    null,
  )

  const [selectedIndices, setSelectedIndices] = useState<Set<number>>(
    () => new Set(),
  )
  const [isDispatchingDownload, setIsDispatchingDownload] = useState(false)
  const [lastPrefill, setLastPrefill] = useState('')
  const [autoFetchTarget, setAutoFetchTarget] = useState<{
    query: string
    count: number
    seq: number
  } | null>(null)

  const lastToggledIndexRef = useRef<number>(-1)
  const workSeqCounterRef = useRef<number>(0)
  const abortControllerRef = useRef<AbortController | null>(null)
  const dispatchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const latestRetryRef = useRef<() => void>(() => {})

  // Adjust state during render when a cross-view Author Collection prefill arrives
  const incomingPrefill = douyinHomePrefill.trim()
  if (incomingPrefill && incomingPrefill !== lastPrefill) {
    setLastPrefill(incomingPrefill)
    setInputValue(incomingPrefill)
    setActiveQuery(incomingPrefill)
    setSecUid('')
    setNextCursor(0)
    setHasMore(false)
    setHasFetchedOnce(false)
    setLoadedWorks([])
    setSelectedIndices(new Set())
    setErrorState(null)
    setIsLoadingInitial(true)
    setAutoFetchTarget((prev) => ({
      query: incomingPrefill,
      count: pageSize,
      seq: (prev?.seq ?? 0) + 1,
    }))
  } else if (!incomingPrefill && lastPrefill !== '') {
    setLastPrefill('')
  }

  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort()
      if (dispatchTimerRef.current) {
        clearTimeout(dispatchTimerRef.current)
      }
    }
  }, [])

  const applyHomeResponse = useCallback(
    (
      res: Awaited<ReturnType<typeof parseDouyinHome>>,
      isLoadMore: boolean,
    ) => {
      if (!res.ok) {
        if (res.isServerApiKeyUnauthorized) {
          setAuthRequired(true)
          openApiKeyPrompt()
        }
        showToast(res.msg || '作者主页采集失败', 'error')
        if (!isLoadMore) {
          setErrorState({
            code: res.code,
            msg: res.msg || '作者主页采集失败',
            isServerApiKeyUnauthorized: res.isServerApiKeyUnauthorized,
          })
        }
        return
      }

      const items = Array.isArray(res.data) ? res.data : []
      const pagination = res.pagination || {}

      setHasFetchedOnce(true)
      setHasMore(Boolean(pagination.has_more))
      setNextCursor(pagination.max_cursor ?? 0)
      if (pagination.sec_uid) {
        setSecUid(pagination.sec_uid)
      }

      const wrapped: LoadedDouyinWork[] = items.map((media) => {
        workSeqCounterRef.current += 1
        return {
          uid: `dy_work_${workSeqCounterRef.current}_${media.create_time || 0}`,
          media,
        }
      })

      setLoadedWorks((prev) => (isLoadMore ? [...prev, ...wrapped] : wrapped))
    },
    [openApiKeyPrompt, setAuthRequired, showToast],
  )

  const applyHomeException = useCallback(
    (err: unknown, isLoadMore: boolean) => {
      const msg = err instanceof Error ? err.message : '作者主页请求失败'
      showToast(msg, 'error')
      if (!isLoadMore) {
        setErrorState({
          code: 500,
          msg,
          isServerApiKeyUnauthorized: false,
        })
      }
    },
    [showToast],
  )

  const executeDouyinHomeRequest = useCallback(
    async (
      query: string,
      isLoadMore: boolean,
      currentPageSize: number,
      currentSecUid: string,
      currentCursor: number | string,
    ) => {
      abortControllerRef.current?.abort()
      const controller = new AbortController()
      abortControllerRef.current = controller

      const params = buildDouyinHomeParams(
        query,
        isLoadMore,
        currentPageSize,
        currentSecUid,
        currentCursor,
      )

      try {
        const res = await parseDouyinHome(params, controller.signal)
        if (controller.signal.aborted) return
        applyHomeResponse(res, isLoadMore)
      } catch (err) {
        if (
          controller.signal.aborted ||
          (err instanceof DOMException && err.name === 'AbortError')
        ) {
          return
        }
        applyHomeException(err, isLoadMore)
      } finally {
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null
        }
        if (!controller.signal.aborted) {
          setIsLoadingInitial(false)
          setIsLoadingMore(false)
        }
      }
    },
    [applyHomeException, applyHomeResponse],
  )

  const fetchHomePage = useCallback(
    async (isLoadMore = false, overrideQuery?: string) => {
      const query = (
        overrideQuery !== undefined
          ? overrideQuery
          : isLoadMore
            ? activeQuery || inputValue
            : inputValue
      ).trim()

      if (!isLoadMore && !query) {
        showToast('请输入抖音号、抖音用户主页分享文案/链接或 sec_uid', 'error')
        return
      }

      if (!isLoadMore) {
        if (overrideQuery !== undefined) {
          setInputValue(query)
        }
        setActiveQuery(query)
        setSecUid('')
        setNextCursor(0)
        setHasMore(false)
        setHasFetchedOnce(false)
        setLoadedWorks([])
        setSelectedIndices(new Set())
        lastToggledIndexRef.current = -1
        setErrorState(null)
        setIsLoadingInitial(true)
        await executeDouyinHomeRequest(query, false, pageSize, '', 0)
      } else {
        setIsLoadingMore(true)
        await executeDouyinHomeRequest(
          query,
          true,
          pageSize,
          secUid,
          nextCursor,
        )
      }
    },
    [
      activeQuery,
      inputValue,
      pageSize,
      secUid,
      nextCursor,
      showToast,
      executeDouyinHomeRequest,
    ],
  )

  useEffect(() => {
    latestRetryRef.current = () => {
      void fetchHomePage(false, activeQuery || inputValue)
    }
  }, [fetchHomePage, activeQuery, inputValue])

  // Synchronize external network fetch when cross-view prefill target arrives
  useEffect(() => {
    if (!autoFetchTarget) return
    lastToggledIndexRef.current = -1
    clearDouyinHomePrefill()

    abortControllerRef.current?.abort()
    const controller = new AbortController()
    abortControllerRef.current = controller

    const params = buildDouyinHomeParams(
      autoFetchTarget.query,
      false,
      autoFetchTarget.count,
      '',
      0,
    )

    parseDouyinHome(params, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return
        applyHomeResponse(res, false)
      })
      .catch((err: unknown) => {
        if (
          controller.signal.aborted ||
          (err instanceof DOMException && err.name === 'AbortError')
        ) {
          return
        }
        applyHomeException(err, false)
      })
      .finally(() => {
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null
        }
        if (!controller.signal.aborted) {
          setIsLoadingInitial(false)
          setIsLoadingMore(false)
        }
      })

    return () => {
      controller.abort()
    }
  }, [
    autoFetchTarget,
    clearDouyinHomePrefill,
    applyHomeResponse,
    applyHomeException,
  ])

  const handleCancelFetch = useCallback(() => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort()
      abortControllerRef.current = null
      setIsLoadingInitial(false)
      setIsLoadingMore(false)
      showToast('已取消作者主页采集请求', 'info')
    }
  }, [showToast])

  const handleFetchSelf = useCallback(() => {
    setInputValue('self')
    void fetchHomePage(false, 'self')
  }, [fetchHomePage])

  // Shift+Click range multi-select
  const handleToggleWorkSelection = useCallback(
    (index: number, nextChecked: boolean, shiftKey: boolean) => {
      const last = lastToggledIndexRef.current
      setSelectedIndices((prev) => {
        const next = new Set(prev)
        if (
          shiftKey &&
          last >= 0 &&
          last !== index &&
          last < loadedWorks.length
        ) {
          const [from, to] = last < index ? [last, index] : [index, last]
          for (let i = from; i <= to; i++) {
            if (nextChecked) next.add(i)
            else next.delete(i)
          }
        } else if (nextChecked) {
          next.add(index)
        } else {
          next.delete(index)
        }
        return next
      })
      lastToggledIndexRef.current = index
    },
    [loadedWorks.length],
  )

  const handleSelectAllChange = useCallback(
    (checked: boolean) => {
      if (checked) {
        setSelectedIndices(new Set(loadedWorks.map((_, i) => i)))
      } else {
        setSelectedIndices(new Set())
      }
      lastToggledIndexRef.current = -1
    },
    [loadedWorks],
  )

  const handleClearSelection = useCallback(() => {
    setSelectedIndices(new Set())
    lastToggledIndexRef.current = -1
  }, [])

  const selectedWorks = useMemo(
    () =>
      [...selectedIndices]
        .toSorted((a, b) => a - b)
        .map((idx) => loadedWorks[idx]?.media)
        .filter((w): w is MediaData => Boolean(w)),
    [selectedIndices, loadedWorks],
  )

  const selectedDownloadHrefs = useMemo(
    () => [...new Set(selectedWorks.flatMap(collectWorkDownloadHrefs))],
    [selectedWorks],
  )

  const handleCopyAllLoadedUrls = useCallback(async () => {
    const urls = [
      ...new Set(
        loadedWorks.flatMap((item) => collectDirectUrlsFromMedia(item.media)),
      ),
    ]
    if (urls.length === 0) {
      showToast('已加载作品暂无可复制的媒体直链', 'info')
      return
    }
    const ok = await copyTextToClipboard(urls.join('\n'))
    showToast(
      ok ? `已复制 ${urls.length} 条媒体直链` : '复制失败',
      ok ? 'success' : 'error',
    )
  }, [loadedWorks, showToast])

  const handleExportLoadedJson = useCallback(() => {
    downloadBlobFile(
      JSON.stringify(
        {
          code: 200,
          msg: '作者主页采集作品导出',
          sec_uid: secUid,
          count: loadedWorks.length,
          data: loadedWorks.map((item) => item.media),
        },
        null,
        2,
      ),
      `douyinhome_${Date.now()}.json`,
      'application/json;charset=utf-8',
    )
  }, [secUid, loadedWorks])

  const handleCopySelectedUrls = useCallback(async () => {
    const urls = [
      ...new Set(selectedWorks.flatMap(collectDirectUrlsFromMedia)),
    ]
    if (urls.length === 0) {
      showToast('所选作品没有可复制的媒体直链', 'info')
      return
    }
    const ok = await copyTextToClipboard(urls.join('\n'))
    showToast(
      ok ? `已复制所选作品 ${urls.length} 条媒体直链` : '复制失败',
      ok ? 'success' : 'error',
    )
  }, [selectedWorks, showToast])

  const handleDownloadSelected = useCallback(() => {
    if (selectedWorks.length === 0) {
      showToast('请先勾选需要下载的作品', 'info')
      return
    }
    if (selectedDownloadHrefs.length === 0) {
      showToast('所选作品没有可下载的媒体文件', 'info')
      return
    }

    const etaSec = Math.ceil(
      (selectedDownloadHrefs.length * DOWNLOAD_STAGGER_MS) / 1000,
    )
    if (
      selectedDownloadHrefs.length > DOWNLOAD_CONFIRM_THRESHOLD &&
      !window.confirm(
        `即将依次下载 ${selectedWorks.length} 个作品共 ${selectedDownloadHrefs.length} 个文件（约 ${etaSec} 秒内触发完毕），确定继续？`,
      )
    ) {
      return
    }

    triggerStaggeredDownloads(selectedDownloadHrefs, DOWNLOAD_STAGGER_MS)
    showToast(
      `已开始下载 ${selectedWorks.length} 个作品共 ${selectedDownloadHrefs.length} 个文件；如浏览器询问“下载多个文件”，请选择允许`,
      'success',
    )

    setIsDispatchingDownload(true)
    if (dispatchTimerRef.current) {
      clearTimeout(dispatchTimerRef.current)
    }
    dispatchTimerRef.current = setTimeout(
      () => {
        setIsDispatchingDownload(false)
        dispatchTimerRef.current = null
      },
      selectedDownloadHrefs.length * DOWNLOAD_STAGGER_MS + 400,
    )
  }, [selectedWorks, selectedDownloadHrefs, showToast])

  const totalCount = loadedWorks.length
  const selectedCount = selectedIndices.size
  const allSelected = totalCount > 0 && selectedCount === totalCount
  const someSelected = selectedCount > 0 && selectedCount < totalCount

  const firstAuthor = loadedWorks[0]?.media?.author
  const authorDisplayName =
    firstAuthor?.name ||
    (activeQuery === 'self'
      ? douyinSession?.user?.nickname || '当前登录账号'
      : secUid || '抖音作者')

  const showEmptyState =
    !isLoadingInitial &&
    !errorState &&
    loadedWorks.length === 0 &&
    !hasFetchedOnce

  return (
    <section
      id="panel-douyinhome"
      aria-label="媒体解析中心 · 作者主页采集"
      className="flex flex-col gap-4"
    >
      {/* Compact Two-Tier Workspace Summary & Live Session Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2 text-xs text-[var(--text-secondary)]">
          <LayoutGrid className="size-3.5 shrink-0 text-[var(--accent-text)]" />
          <span className="truncate">
            输入<strong>抖音号</strong>、抖音 App「分享主页」口令/链接或{' '}
            <code>sec_uid</code>，无状态游标分页提取全量无水印视频、图集与实况
          </span>
        </div>

        <button
          type="button"
          id="dyHomeAuthHint"
          title="点击前往「平台登录与 Cookie」管理抖音扫码会话"
          onClick={() =>
            openAuthForPlatform('douyin', {
              returnRoute: AUTHOR_COLLECTION_ROUTE,
            })
          }
          className={cn(
            'inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.75 py-1 text-xs font-semibold transition-all hover:brightness-108 md:hidden',
            isDouyinLoggedIn
              ? 'border-[var(--success-border)] bg-[var(--success-soft)] text-[var(--success)]'
              : 'border-[var(--warning-border)] bg-[var(--warning-soft)] text-[var(--warning)]',
          )}
        >
          <QRPlatformLogo
            platform="douyin"
            size="xs"
            className="size-4 rounded-[4.5px]"
          />
          {isDouyinLoggedIn ? (
            <>
              <span>
                抖音会话已就绪
                {douyinSession?.user?.nickname
                  ? ` · ${douyinSession.user.nickname}`
                  : ''}
              </span>
              <CheckCircle2 className="size-3.5 shrink-0" />
            </>
          ) : (
            <span>未检测到抖音会话（点击扫码或配 Cookie）</span>
          )}
        </button>
      </div>

      {/* Input & Options Composer Card */}
      <Card className="gap-3 p-5 sm:px-5.5 sm:py-5">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="relative min-w-[240px] flex-1">
            <User className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-[var(--text-muted)]" />
            <Input
              id="dyHomeInput"
              type="text"
              spellCheck={false}
              className="h-11 pr-9 pl-10 text-[0.93rem]"
              placeholder="输入抖音号（如 123456789）、粘贴抖音主页分享口令/链接 或 sec_uid"
              value={inputValue}
              onChange={(e) => setInputValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  if (!isLoadingInitial) {
                    void fetchHomePage(false)
                  }
                }
              }}
            />
            {inputValue && (
              <button
                type="button"
                aria-label="清空输入"
                onClick={() => setInputValue('')}
                className="absolute top-1/2 right-2.5 grid size-6 -translate-y-1/2 cursor-pointer place-items-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              >
                <X className="size-3.5" />
              </button>
            )}
          </div>

          {isLoadingInitial ? (
            <Button
              type="button"
              variant="destructive-ghost"
              size="lg"
              className="h-11"
              onClick={handleCancelFetch}
            >
              <Square className="size-3.5 fill-current" />
              <span>取消采集</span>
            </Button>
          ) : (
            <Button
              type="button"
              id="btnSubmitDyHome"
              variant="primary"
              size="lg"
              className="h-11"
              onClick={() => void fetchHomePage(false)}
            >
              <LayoutGrid className="size-4" />
              <span>拉取主页作品</span>
            </Button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex items-center gap-2">
            <Label htmlFor="dy-home-count" className="whitespace-nowrap">
              单页条数
            </Label>
            <Select
              value={String(pageSize)}
              onValueChange={(val) => setPageSize(Number(val))}
            >
              <SelectTrigger id="dy-home-count" size="sm" className="w-[130px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="12">12 条 / 页</SelectItem>
                <SelectItem value="18">18 条 / 页</SelectItem>
                <SelectItem value="30">30 条 / 页</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <span
            aria-hidden="true"
            className="mx-0.5 hidden h-5 w-px bg-[var(--border-strong)] sm:inline-block"
          />

          <Button
            type="button"
            variant="subtle"
            size="sm"
            disabled={isLoadingInitial}
            title="直接采集当前扫码登录抖音账号自己的主页作品"
            onClick={handleFetchSelf}
          >
            <User className="size-3.5" />
            <span>拉取当前账号主页</span>
          </Button>

          <span className="ml-auto hidden items-center gap-1 text-xs text-[var(--text-muted)] sm:inline-flex">
            <span>按</span>
            <kbd className="rounded border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[0.7rem]">
              Enter
            </kbd>
            <span>快速提交</span>
          </span>
        </div>
      </Card>

      {/* Initial Loading Card */}
      {isLoadingInitial && (
        <Card className="items-center justify-center gap-3 px-6 py-10 text-center">
          <Loader2 className="size-8 animate-spin text-[var(--accent)]" />
          <p className="text-sm text-[var(--text-secondary)]">
            正在通过抖音登录会话游标拉取作者主页无水印作品...
          </p>
        </Card>
      )}

      {/* Error Card */}
      {!isLoadingInitial && errorState && (
        <Card className="items-center gap-3 border-[var(--danger-border)] bg-gradient-to-b from-[var(--danger-soft)] to-[var(--bg-surface)] px-6 py-9 text-center">
          <h3 className="text-base font-bold text-[var(--danger)]">
            {errorState.code === 400
              ? '输入格式提示'
              : `主页采集未成功 (状态码 ${errorState.code})`}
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
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    onClick={() =>
                      openAuthForPlatform('douyin', {
                        autoStartQR: true,
                        returnRoute: AUTHOR_COLLECTION_ROUTE,
                        onLoginSuccess: () => latestRetryRef.current(),
                      })
                    }
                  >
                    <QRPlatformLogo
                      platform="douyin"
                      size="xs"
                      className="size-4 rounded-[4.5px]"
                    />
                    <span>前往抖音 Web 扫码登录（自动持久化复用）</span>
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => openCredentialsSettings('douyin')}
                  >
                    <KeyRound className="size-4" />
                    <span>配置请求 Cookie</span>
                  </Button>
                </>
              )
            ) : (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => latestRetryRef.current()}
              >
                <RefreshCw className="size-3.5" />
                <span>重新尝试采集</span>
              </Button>
            )}
          </div>
        </Card>
      )}

      {/* Author Summary Bar */}
      {!isLoadingInitial && (loadedWorks.length > 0 || hasFetchedOnce) && (
        <div
          id="dyHomeSummaryBar"
          className="flex flex-wrap items-center justify-between gap-3 rounded-[16px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3 text-sm font-semibold"
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <ProxiedAvatar
              key={firstAuthor?.avatar || authorDisplayName}
              src={firstAuthor?.avatar}
              name={authorDisplayName}
            />
            <span className="truncate text-[var(--text-primary)]">
              {authorDisplayName} · 已采集 {loadedWorks.length} 个无水印作品
              <span className="font-normal text-[var(--text-muted)]">
                {hasMore ? '（还有更多可加载）' : '（已加载全部）'}
              </span>
            </span>
          </div>

          {loadedWorks.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="subtle"
                size="xs"
                onClick={() => void handleCopyAllLoadedUrls()}
              >
                <Copy className="size-3.5" />
                <span>复制已加载作品全部直链</span>
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={handleExportLoadedJson}
              >
                <Download className="size-3.5" />
                <span>导出 JSON</span>
              </Button>
            </div>
          )}
        </div>
      )}

      {/* Empty Author Works Notice when fetched 0 works */}
      {!isLoadingInitial && hasFetchedOnce && loadedWorks.length === 0 && (
        <Card className="items-center justify-center px-6 py-9 text-center">
          <p className="text-sm text-[var(--text-secondary)]">
            该作者主页当前没有可公开拉取的作品记录。
          </p>
        </Card>
      )}

      {/* Responsive Works Grid */}
      {loadedWorks.length > 0 && (
        <div
          id="dyHomeGrid"
          className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5"
        >
          {loadedWorks.map((entry, idx) => {
            const work = entry.media
            const isSelected = selectedIndices.has(idx)
            const coverSrc =
              work.cover ||
              work.images?.[0] ||
              work.live_photo?.[0]?.image ||
              ''
            const titleText = work.title || work.desc || '无标题作品'
            const publishDate = (work.publish_time || '').slice(0, 10)
            const plays = formatCount(work.extra?.statistics?.play_count)
            const diggs = formatCount(work.extra?.statistics?.digg_count)
            const metricParts: string[] = []
            if (plays !== null) metricParts.push(`▶ ${plays}`)
            if (diggs !== null) metricParts.push(`♥ ${diggs}`)

            return (
              <article
                key={entry.uid}
                onClick={() =>
                  openWorkDetail(work, {
                    platform: 'douyin',
                    rawResponse: { code: 200, msg: '解析成功', data: work },
                    returnRoute: AUTHOR_COLLECTION_ROUTE,
                  })
                }
                className={cn(
                  'group relative flex cursor-pointer flex-col overflow-hidden rounded-[16px] border bg-[var(--bg-surface)] transition-all duration-200 hover:-translate-y-0.5 hover:shadow-[var(--shadow-pop)]',
                  isSelected
                    ? 'border-[var(--accent)] ring-2 ring-[var(--accent-border)]'
                    : 'border-[var(--border-subtle)] hover:border-[var(--accent-border)]',
                )}
              >
                <div className="relative aspect-[3/4] overflow-hidden bg-[#0b0f17]">
                  <ProxiedWorkCover
                    key={coverSrc || entry.uid}
                    src={coverSrc}
                    alt={titleText}
                  />

                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-x-0 bottom-0 h-2/5 bg-gradient-to-t from-black/55 to-transparent"
                  />

                  {isSelected && (
                    <div
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-0 bg-[var(--accent-soft)]"
                    />
                  )}

                  <span className="absolute top-2.5 left-2.5 z-10 rounded-full border border-white/16 bg-slate-950/68 px-2.5 py-0.5 text-[0.69rem] font-bold text-white backdrop-blur-xs">
                    {formatWorkTypeBadge(work)}
                  </span>

                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={isSelected}
                    aria-label={`选择作品：${titleText}`}
                    title="选择此作品（按住 Shift 可连选）"
                    onClick={(e) => {
                      e.stopPropagation()
                      handleToggleWorkSelection(idx, !isSelected, e.shiftKey)
                    }}
                    className="absolute top-1 right-1 z-20 grid size-9.5 cursor-pointer place-items-center"
                  >
                    <span
                      className={cn(
                        'grid size-5.5 place-items-center rounded-[7px] border-2 shadow-sm transition-all',
                        isSelected
                          ? 'border-transparent bg-[var(--accent)] text-white opacity-100'
                          : selectedCount > 0
                            ? 'border-white/85 bg-slate-950/45 text-transparent opacity-100 hover:scale-108'
                            : 'border-white/85 bg-slate-950/40 text-transparent opacity-80 group-hover:opacity-100 hover:scale-108',
                      )}
                    >
                      <Check className="size-3.5 stroke-[3]" />
                    </span>
                  </button>
                </div>

                <div className="flex flex-1 flex-col justify-between gap-2 px-3 py-2.5">
                  <h3 className="line-clamp-2 min-h-[2.6em] text-[0.84rem] leading-snug font-semibold text-[var(--text-primary)]">
                    {titleText}
                  </h3>
                  <div className="flex items-center justify-between gap-1.5 text-[0.72rem] text-[var(--text-muted)] tabular-nums">
                    <span>{publishDate}</span>
                    <span className="truncate">{metricParts.join(' · ')}</span>
                  </div>
                </div>
              </article>
            )
          })}
        </div>
      )}

      {/* Cursor Pagination Load More Bar */}
      {hasMore && loadedWorks.length > 0 && (
        <div id="dyHomePaginationBar" className="pt-1 text-center">
          <Button
            type="button"
            variant="secondary"
            size="lg"
            disabled={isLoadingMore}
            onClick={() => void fetchHomePage(true)}
          >
            {isLoadingMore ? (
              <>
                <Loader2 className="size-4 animate-spin" />
                <span>正在加载下一页...</span>
              </>
            ) : (
              <>
                <ChevronDown className="size-4" />
                <span>加载下一页作品</span>
              </>
            )}
          </Button>
        </div>
      )}

      {/* Sticky Bottom Multi-Select Bulk Action Bar */}
      {loadedWorks.length > 0 && (
        <div
          id="dyHomeSelectBar"
          className={cn(
            'sticky bottom-4 z-20 flex flex-wrap items-center justify-between gap-3 rounded-[16px] border bg-[var(--bg-surface-solid)] px-3.5 py-2.5 shadow-[var(--shadow-pop)] transition-colors',
            selectedCount > 0
              ? 'border-[var(--accent-border)] ring-1 ring-[var(--accent-border)]'
              : 'border-[var(--border-strong)]',
          )}
        >
          <div className="flex flex-wrap items-center gap-2.5">
            <label
              className={cn(
                'inline-flex h-8 cursor-pointer items-center gap-2 rounded-[10px] border px-3 text-xs font-medium transition-colors',
                allSelected || someSelected
                  ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                  : 'border-[var(--border-strong)] bg-[var(--bg-input)] text-[var(--text-secondary)]',
              )}
            >
              <Checkbox
                checked={
                  allSelected ? true : someSelected ? 'indeterminate' : false
                }
                onCheckedChange={(val) => handleSelectAllChange(Boolean(val))}
              />
              <span>全选已加载</span>
            </label>

            <span
              className={cn(
                'text-xs font-semibold tabular-nums sm:text-[0.82rem]',
                selectedCount > 0
                  ? 'text-[var(--accent-text)]'
                  : 'text-[var(--text-primary)]',
              )}
            >
              已选 {selectedCount} / {totalCount} 个作品
            </span>

            {selectedCount > 0 && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={handleClearSelection}
              >
                清空选择
              </Button>
            )}

            <span className="hidden text-xs text-[var(--text-muted)] lg:inline">
              勾选作品卡片右上角，按住{' '}
              <kbd className="rounded border border-[var(--border-strong)] bg-[var(--bg-subtle)] px-1 py-0.5 text-[0.68rem]">
                Shift
              </kbd>{' '}
              可连选
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={selectedCount === 0}
              onClick={() => void handleCopySelectedUrls()}
            >
              <Copy className="size-3.5" />
              <span>复制所选直链</span>
            </Button>

            <Button
              type="button"
              variant="primary"
              size="sm"
              disabled={selectedCount === 0 || isDispatchingDownload}
              onClick={handleDownloadSelected}
            >
              <Download className="size-3.5" />
              <span>
                {selectedCount > 0
                  ? `下载所选（${selectedDownloadHrefs.length} 个文件）`
                  : '下载所选'}
              </span>
            </Button>
          </div>
        </div>
      )}

      {/* 4-Tile Empty State */}
      {showEmptyState && (
        <div className="rounded-[20px] border border-dashed border-[var(--border-strong)] px-6 py-7 text-center">
          <p className="text-sm font-bold text-[var(--text-primary)] sm:text-base">
            支持的主页采集输入方式
          </p>

          <div className="mt-4 grid grid-cols-1 gap-2.5 text-left sm:grid-cols-2 lg:grid-cols-4">
            {INPUT_GUIDE_TILES.map((tile) => {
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

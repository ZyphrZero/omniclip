import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'

import {
  clearToasts,
  dismissToast,
  showToast,
  useToast,
  type ShowToastOptions,
  type ToastItem,
  type ToastVariant,
} from '@/components/ui/toast'
import {
  clearCredentials,
  clearStoredApiKey,
  disposeMediaWithin,
  getAuthSession,
  getBilibiliDownloadConfig,
  getHealthz,
  getPlatforms,
  hasConfiguredCredentials,
  isSafeHttpUrl,
  listBilibiliDownloads,
  loadCredentials,
  normalizeAuthPlatform,
  onCredentialsChange,
  onUnauthorized,
  probeServerAccess,
  saveCredentials,
  submitBilibiliDownloadChunked,
  verifyApiKeyWithServer,
} from './api'
import { normalizeCookiePlatformKey } from './platform-cookies'
import {
  DEFAULT_BILI_DOWNLOAD_CONFIG,
  isSameStudioRoute,
  legacyTabToRoute,
  normalizeStudioRoute,
  QR_AUTH_PLATFORMS,
  readRouteFromLocation,
  routeToLegacyTab,
  serializeRouteToUrl,
} from './platforms'
import type {
  AuthGateStatus,
  AuthReturnContext,
  AuthSessionInfo,
  BilibiliDownloadConfig,
  BilibiliDownloadSummary,
  BilibiliDownloadTask,
  BiliStagedHandoff,
  BiliStagedHandoffInput,
  CookiePlatformKey,
  CreateBilibiliDownloadPayload,
  LightboxInputItem,
  LightboxMediaItem,
  LightboxModalState,
  MediaData,
  OpenAuthOptions,
  PlatformCookieMap,
  PlatformId,
  QRAuthPlatform,
  RegisteredPlatformInfo,
  ServerHealthStatus,
  SessionCredentials,
  StudioRoute,
  ThemeMode,
  WorkDetailModalOptions,
  WorkDetailModalState,
  WorkspaceSubView,
  WorkspaceView,
} from './types'

const THEME_STORAGE_KEY = 'sv_studio_theme'

const EMPTY_DOWNLOAD_SUMMARY: BilibiliDownloadSummary = {
  total: 0,
  queued: 0,
  active: 0,
  paused: 0,
  completed: 0,
  failed: 0,
}

let handoffSeq = 0

function readInitialTheme(): ThemeMode {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY)
    if (saved === 'light' || saved === 'dark') {
      return saved
    }
  } catch {
    // ignore storage access error
  }
  if (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: light)').matches
  ) {
    return 'light'
  }
  return 'dark'
}

function applyThemeToDocument(theme: ThemeMode) {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  root.setAttribute('data-theme', theme)
  root.classList.toggle('dark', theme === 'dark')
  root.classList.toggle('light', theme === 'light')
}

function normalizeLightboxItem(
  item: LightboxInputItem,
): LightboxMediaItem | null {
  if (typeof item === 'string') {
    return isSafeHttpUrl(item) ? { image: item, video: '' } : null
  }
  if (item && typeof item === 'object') {
    const image = isSafeHttpUrl(item.image) ? item.image : ''
    const video = isSafeHttpUrl(item.video) ? item.video : ''
    return image || video ? { image, video } : null
  }
  return null
}

function createInitialQRMap<T>(value: T): Record<QRAuthPlatform, T> {
  return Object.fromEntries(
    QR_AUTH_PLATFORMS.map((p) => [p, value]),
  ) as Record<QRAuthPlatform, T>
}

export interface NavigateOptions {
  updateUrl?: boolean
}

export interface EnqueueBilibiliOptions {
  navigateToActiveQueue?: boolean
}

export interface AppContextValue {
  // Theme
  theme: ThemeMode
  setTheme: (theme: ThemeMode) => void
  toggleTheme: () => void

  // Two-Tier 3-Domain / 9-Sub-Workspace Route Model (`/ui?view=<view>&sub=<sub>`)
  route: StudioRoute
  navigate: (
    view: WorkspaceView,
    sub?: WorkspaceSubView,
    options?: NavigateOptions,
  ) => void
  navigateRoute: (nextRoute: StudioRoute, options?: NavigateOptions) => void

  // Session credentials (`sessionStorage`-only), fail-closed full-screen gate & 401 API Key modal
  credentials: SessionCredentials
  hasCredentials: boolean
  authGateStatus: AuthGateStatus
  authGateError: string
  serverAuthEnabled: boolean
  unlockWithApiKey: (rawApiKey: string) => Promise<boolean>
  lockWorkspace: () => void
  retryBootstrapCheck: () => Promise<void>
  apiKeyPromptOpen: boolean
  openApiKeyPrompt: () => void
  closeApiKeyPrompt: () => void
  commitLogOpen: boolean
  openCommitLog: () => void
  closeCommitLog: () => void
  credentialsFocusPlatform: CookiePlatformKey | null
  clearCredentialsFocusPlatform: () => void
  focusCredentialsPlatform: (
    platform: CookiePlatformKey | PlatformId | string,
  ) => void
  openCredentialsSettings: (
    platform?: CookiePlatformKey | PlatformId | string | unknown,
  ) => void
  savePlatformCredentials: (
    next: {
      platformCookies: PlatformCookieMap
      tokenSupplement: string
    },
    toastMessage?: string,
  ) => void
  updateCredentials: (creds: Partial<SessionCredentials>) => Promise<boolean>
  resetCredentials: () => void
  authRequired: boolean
  setAuthRequired: (required: boolean) => void

  // Server health & platform discovery
  healthStatus: ServerHealthStatus
  platformCount: number
  registeredPlatforms: RegisteredPlatformInfo[]
  refreshServerMetadata: () => Promise<void>

  // QR auth session summaries & route-aware return linkage
  authSessions: Record<QRAuthPlatform, AuthSessionInfo | null>
  anyAuthLoggedIn: boolean
  douyinLoggedIn: boolean
  bilibiliLoggedIn: boolean
  xiaohongshuLoggedIn: boolean
  loggedInCount: number
  authHighlightPlatform: QRAuthPlatform | null
  authAutoStartPlatform: QRAuthPlatform | null
  authPendingReturn: Record<QRAuthPlatform, AuthReturnContext | null>
  refreshAuthSession: (
    platform: QRAuthPlatform | string,
  ) => Promise<AuthSessionInfo | null>
  refreshAllAuthSessions: () => Promise<void>
  setAuthSessionSnapshot: (
    platform: QRAuthPlatform | string,
    info: AuthSessionInfo | null,
  ) => void
  openAuthForPlatform: (
    platform: QRAuthPlatform | string,
    options?: OpenAuthOptions,
  ) => void
  consumeAuthPendingReturn: (platform: QRAuthPlatform | string) => void
  clearAuthAutoStart: () => void

  // Bilibili Parse-First Staged Handoff (NEVER auto-submits downloads!) & Queue Telemetry
  biliHandoff: BiliStagedHandoff | null
  stageToBiliDownloader: (handoff: BiliStagedHandoffInput) => void
  stageBilibiliToDownloader: (handoff: BiliStagedHandoffInput) => void
  clearBiliHandoff: () => void

  biliDownloadConfig: BilibiliDownloadConfig
  biliDownloadEnabled: boolean
  biliConfigLoaded: boolean
  biliConfigError: string
  biliDownloadSummary: BilibiliDownloadSummary
  /** Count of `queued + active` tasks (shown on `正在下载` badge). */
  activeDownloadsCount: number
  /** Count of all unfinished tasks (`queued + active + paused + failed`) in `bili/active`. */
  unfinishedDownloadsCount: number
  /** Count of `completed` tasks (shown on `下载完成` badge). */
  completedDownloadsCount: number
  pausedDownloadsCount: number
  failedDownloadsCount: number
  setBiliDownloadSummary: (summary: BilibiliDownloadSummary) => void
  refreshBilibiliDownloadConfig: () => Promise<BilibiliDownloadConfig>
  refreshBilibiliDownloadSummary: () => Promise<void>
  openBilibiliParserView: () => void
  openBilibiliActiveQueueView: () => void
  openBilibiliCompletedView: () => void
  /** Explicit user-confirmed queue submission (used by `BiliDownloadOptionsDialog` after selection & config). */
  enqueueBilibiliDownload: (
    payload: CreateBilibiliDownloadPayload,
    options?: EnqueueBilibiliOptions,
  ) => Promise<{
    ok: boolean
    partial?: boolean
    msg: string
    tasks: BilibiliDownloadTask[]
  }>

  // Cross-view Douyin Author Home prefill navigation (`parse/author`)
  douyinHomePrefill: string
  navigateToDouyinHome: (rawInput?: string) => void
  clearDouyinHomePrefill: () => void

  // Work Detail modal state (supports `previewOnly` mode for Bilibili episode preview)
  detailModal: WorkDetailModalState
  openWorkDetail: (media: MediaData, options?: WorkDetailModalOptions) => void
  closeWorkDetail: () => void

  // Lightbox modal state
  lightbox: LightboxModalState
  openLightbox: (
    items: LightboxInputItem[],
    startIndex?: number,
    platform?: PlatformId | 'auto' | string,
    initialFormat?: 'jpg' | 'png' | 'webp' | 'original',
  ) => void
  closeLightbox: () => void
  stepLightbox: (delta: number) => void
  setLightboxIndex: (index: number) => void
  toggleLightboxLive: () => void

  // Toast notifications
  toasts: ToastItem[]
  showToast: (
    message: string,
    variant?: ToastVariant,
    options?: ShowToastOptions,
  ) => string
  dismissToast: (id: string) => void
  clearToasts: () => void
}

const AppContext = createContext<AppContextValue | null>(null)

export function AppProvider({ children }: { children: ReactNode }) {
  const { toasts } = useToast()

  // 1. Theme state
  const [theme, setThemeState] = useState<ThemeMode>(() => {
    const initial = readInitialTheme()
    applyThemeToDocument(initial)
    return initial
  })

  const setTheme = useCallback((next: ThemeMode) => {
    setThemeState(next)
    applyThemeToDocument(next)
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next)
    } catch {
      // ignore
    }
  }, [])

  const toggleTheme = useCallback(() => {
    setTheme(theme === 'dark' ? 'light' : 'dark')
  }, [theme, setTheme])

  // 2. Two-Tier Route State (`{ view, sub }`) synced with `/ui?view=<view>&sub=<sub>` + legacy `?tab=` migration
  const [route, setRouteState] = useState<StudioRoute>(() =>
    readRouteFromLocation(),
  )
  const routeRef = useRef<StudioRoute>(route)

  const navigateRoute = useCallback(
    (targetRoute: StudioRoute, options: NavigateOptions = {}) => {
      const normalized = normalizeStudioRoute(targetRoute.view, targetRoute.sub)
      const updateUrl = options.updateUrl !== false
      routeRef.current = normalized

      setRouteState((prev) => {
        const changed = !isSameStudioRoute(prev, normalized)
        if (changed && typeof window !== 'undefined') {
          window.scrollTo({ top: 0 })
        }
        if (updateUrl && typeof window !== 'undefined') {
          try {
            const nextUrl = serializeRouteToUrl(normalized, window.location.href)
            const currUrl =
              window.location.pathname +
              window.location.search +
              window.location.hash
            if (nextUrl !== currUrl) {
              if (changed) {
                window.history.pushState(normalized, '', nextUrl)
              } else {
                window.history.replaceState(normalized, '', nextUrl)
              }
            }
          } catch {
            // ignore history API failures
          }
        }
        return changed ? normalized : prev
      })
    },
    [],
  )

  const navigate = useCallback(
    (
      view: WorkspaceView,
      sub?: WorkspaceSubView,
      options?: NavigateOptions,
    ) => {
      navigateRoute(normalizeStudioRoute(view, sub), options)
    },
    [navigateRoute],
  )

  // Normalize initial legacy `?tab=...` or migrated `?view=settings&sub=defaults|credentials` URL in place on mount
  useEffect(() => {
    if (typeof window === 'undefined') return
    const params = new URLSearchParams(window.location.search)
    const isLegacySettingsSub =
      params.get('view') === 'settings' &&
      (params.get('sub') === 'defaults' || params.get('sub') === 'credentials')
    if (params.has('tab') || isLegacySettingsSub) {
      try {
        const normalized = readRouteFromLocation()
        const canonical = serializeRouteToUrl(normalized, window.location.href)
        window.history.replaceState(normalized, '', canonical)
      } catch {
        // ignore
      }
    }
  }, [])

  useEffect(() => {
    const handlePopState = () => {
      navigateRoute(readRouteFromLocation(), { updateUrl: false })
    }
    const handleCustomNavigate = (e: Event) => {
      const detail = (
        e as CustomEvent<{ view?: WorkspaceView; sub?: WorkspaceSubView }>
      ).detail
      if (detail?.view) {
        navigate(detail.view, detail.sub)
      }
    }
    window.addEventListener('popstate', handlePopState)
    window.addEventListener('studio:navigate', handleCustomNavigate)
    return () => {
      window.removeEventListener('popstate', handlePopState)
      window.removeEventListener('studio:navigate', handleCustomNavigate)
    }
  }, [navigate, navigateRoute])

  // 3. Session credentials (`sessionStorage`-only), fail-closed full-screen gate & 401 modal
  const [credentials, setCredentials] = useState<SessionCredentials>(() =>
    loadCredentials(),
  )
  const [authGateStatus, setAuthGateStatus] =
    useState<AuthGateStatus>('checking')
  const [authGateError, setAuthGateError] = useState('')
  const [serverAuthEnabled, setServerAuthEnabled] = useState(false)
  const [apiKeyPromptOpen, setApiKeyPromptOpen] = useState(false)
  const [commitLogOpen, setCommitLogOpen] = useState(false)
  const [credentialsFocusPlatform, setCredentialsFocusPlatform] =
    useState<CookiePlatformKey | null>(null)
  const [authRequired, setAuthRequired] = useState(false)

  // 4. Server health & platform discovery
  const [healthStatus, setHealthStatus] =
    useState<ServerHealthStatus>('connecting')
  const [platformCount, setPlatformCount] = useState<number>(13)
  const [registeredPlatforms, setRegisteredPlatforms] = useState<
    RegisteredPlatformInfo[]
  >([])

  useEffect(() => {
    return onCredentialsChange((next) => {
      setCredentials(next)
    })
  }, [])

  const refreshServerMetadata = useCallback(async () => {
    try {
      const healthRes = await getHealthz()
      if (healthRes.ok) {
        setHealthStatus('online')
        if (typeof healthRes.data?.platforms === 'number') {
          setPlatformCount(healthRes.data.platforms)
        }
      } else {
        setHealthStatus('offline')
        return
      }
    } catch {
      setHealthStatus('offline')
      return
    }

    try {
      const platRes = await getPlatforms()
      if (platRes.ok && Array.isArray(platRes.data?.platforms)) {
        setAuthRequired(false)
        setHealthStatus('online')
        setRegisteredPlatforms(platRes.data.platforms)
        setPlatformCount(platRes.data.count || platRes.data.platforms.length)
      }
    } catch {
      // handled by onUnauthorized if 401
    }
  }, [])

  // 5. QR Auth sessions & route-aware pending return linkage (dynamically keyed by QR_AUTH_PLATFORMS)
  const [authSessions, setAuthSessions] = useState<
    Record<QRAuthPlatform, AuthSessionInfo | null>
  >(() => createInitialQRMap<AuthSessionInfo | null>(null))
  const [authHighlightPlatform, setAuthHighlightPlatform] =
    useState<QRAuthPlatform | null>(null)
  const [authAutoStartPlatform, setAuthAutoStartPlatform] =
    useState<QRAuthPlatform | null>(null)
  const [authPendingReturn, setAuthPendingReturn] = useState<
    Record<QRAuthPlatform, AuthReturnContext | null>
  >(() => createInitialQRMap<AuthReturnContext | null>(null))
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const setAuthSessionSnapshot = useCallback(
    (platform: QRAuthPlatform | string, info: AuthSessionInfo | null) => {
      const key = normalizeAuthPlatform(platform)
      setAuthSessions((prev) => ({ ...prev, [key]: info }))
    },
    [],
  )

  const refreshAuthSession = useCallback(
    async (platform: QRAuthPlatform | string) => {
      const key = normalizeAuthPlatform(platform)
      try {
        const res = await getAuthSession(key)
        if (!res.ok) {
          setAuthSessions((prev) => ({ ...prev, [key]: null }))
          return null
        }
        setAuthSessions((prev) => ({ ...prev, [key]: res.data }))
        return res.data
      } catch {
        setAuthSessions((prev) => ({ ...prev, [key]: null }))
        return null
      }
    },
    [],
  )

  const refreshAllAuthSessions = useCallback(async () => {
    await Promise.all(QR_AUTH_PLATFORMS.map((key) => refreshAuthSession(key)))
  }, [refreshAuthSession])

  const openAuthForPlatform = useCallback(
    (platform: QRAuthPlatform | string, options: OpenAuthOptions = {}) => {
      const key = normalizeAuthPlatform(platform)
      const resolvedReturnRoute: StudioRoute | undefined =
        options.returnRoute ||
        (options.returnTab
          ? legacyTabToRoute(options.returnTab)
          : typeof options.onLoginSuccess === 'function'
            ? routeRef.current
            : undefined)

      const hasReturn =
        Boolean(resolvedReturnRoute) ||
        typeof options.onLoginSuccess === 'function'

      setAuthPendingReturn((prev) => ({
        ...prev,
        [key]: hasReturn
          ? {
              returnRoute: resolvedReturnRoute || {
                view: 'parse',
                sub: 'single',
              },
              returnTab: resolvedReturnRoute
                ? routeToLegacyTab(resolvedReturnRoute)
                : options.returnTab,
              onLoginSuccess: options.onLoginSuccess,
            }
          : null,
      }))

      if (options.autoStartQR) {
        setAuthAutoStartPlatform(key)
      }

      if (highlightTimerRef.current) {
        clearTimeout(highlightTimerRef.current)
      }
      setAuthHighlightPlatform(key)
      highlightTimerRef.current = setTimeout(() => {
        setAuthHighlightPlatform(null)
        highlightTimerRef.current = null
      }, 3600)

      navigate('settings', 'sessions')
    },
    [navigate],
  )

  const consumeAuthPendingReturn = useCallback(
    (platform: QRAuthPlatform | string) => {
      const key = normalizeAuthPlatform(platform)
      const pending = authPendingReturn[key]
      if (!pending) return
      setAuthPendingReturn((prev) => ({ ...prev, [key]: null }))
      const targetRoute =
        pending.returnRoute ||
        (pending.returnTab
          ? legacyTabToRoute(pending.returnTab)
          : { view: 'parse' as const, sub: 'single' as const })
      navigateRoute(targetRoute)
      pending.onLoginSuccess?.()
    },
    [authPendingReturn, navigateRoute],
  )

  const clearAuthAutoStart = useCallback(() => {
    setAuthAutoStartPlatform(null)
  }, [])

  // 6. Bilibili Parse-First Staged Handoff & Bilibili Queue Summary
  // Note: Permanently-mounted `<BilibiliWorkspace />` owns adaptive 1.5s / 4.5s single-flight polling
  // and updates `setBiliDownloadSummary`. `refreshBilibiliDownloadSummary` remains callable for
  // immediate refreshes after `enqueueBilibiliDownload` or `updateCredentials`.
  const [biliHandoff, setBiliHandoff] = useState<BiliStagedHandoff | null>(null)
  const [biliDownloadConfig, setBiliDownloadConfig] =
    useState<BilibiliDownloadConfig>(DEFAULT_BILI_DOWNLOAD_CONFIG)
  const [biliConfigLoaded, setBiliConfigLoaded] = useState(false)
  const [biliConfigError, setBiliConfigError] = useState('')
  const [biliDownloadSummary, setBiliDownloadSummary] =
    useState<BilibiliDownloadSummary>(EMPTY_DOWNLOAD_SUMMARY)
  const configPromiseRef = useRef<Promise<BilibiliDownloadConfig> | null>(null)
  const biliConfigSnapshotRef = useRef<{
    loaded: boolean
    config: BilibiliDownloadConfig
  }>({
    loaded: false,
    config: DEFAULT_BILI_DOWNLOAD_CONFIG,
  })

  const refreshBilibiliDownloadConfig = useCallback(async () => {
    if (configPromiseRef.current) {
      return configPromiseRef.current
    }
    const p = (async () => {
      try {
        const res = await getBilibiliDownloadConfig()
        if (!res.ok) {
          const msg =
            res.httpStatus === 404 || res.code === 404
              ? '服务端未注册 /api/v1/bilibili/downloads/config 接口'
              : res.msg || `配置查询失败 (${res.code})`
          setBiliConfigError(msg)
          setBiliConfigLoaded(true)
          biliConfigSnapshotRef.current = {
            loaded: true,
            config: DEFAULT_BILI_DOWNLOAD_CONFIG,
          }
          return DEFAULT_BILI_DOWNLOAD_CONFIG
        }
        const merged: BilibiliDownloadConfig = {
          ...DEFAULT_BILI_DOWNLOAD_CONFIG,
          ...res.data,
        }
        setBiliConfigError('')
        setBiliDownloadConfig(merged)
        setBiliConfigLoaded(true)
        biliConfigSnapshotRef.current = {
          loaded: true,
          config: merged,
        }
        if (!merged.enabled) {
          setBiliDownloadSummary(EMPTY_DOWNLOAD_SUMMARY)
        }
        return merged
      } catch (err) {
        setBiliConfigError(
          err instanceof Error ? err.message : '网络异常，无法连接下载引擎',
        )
        setBiliConfigLoaded(true)
        biliConfigSnapshotRef.current = {
          loaded: true,
          config: DEFAULT_BILI_DOWNLOAD_CONFIG,
        }
        return DEFAULT_BILI_DOWNLOAD_CONFIG
      } finally {
        configPromiseRef.current = null
      }
    })()
    configPromiseRef.current = p
    return p
  }, [])

  const refreshBilibiliDownloadSummary = useCallback(async () => {
    const snap = biliConfigSnapshotRef.current
    const cfg = snap.loaded
      ? snap.config
      : await refreshBilibiliDownloadConfig()
    if (!cfg.enabled) {
      setBiliDownloadSummary(EMPTY_DOWNLOAD_SUMMARY)
      return
    }
    try {
      const res = await listBilibiliDownloads()
      if (!res.ok) return
      const tasks = Array.isArray(res.data?.tasks) ? res.data.tasks : []
      const summary =
        res.data?.summary && typeof res.data.summary === 'object'
          ? res.data.summary
          : {
              total: tasks.length,
              queued: tasks.filter((t) => t.status === 'queued').length,
              active: tasks.filter(
                (t) =>
                  t.status === 'resolving' ||
                  t.status === 'downloading' ||
                  t.status === 'merging' ||
                  t.status === 'assets',
              ).length,
              paused: tasks.filter((t) => t.status === 'paused').length,
              completed: tasks.filter((t) => t.status === 'completed').length,
              failed: tasks.filter((t) => t.status === 'failed').length,
            }
      setBiliDownloadSummary(summary)
    } catch {
      // ignore background summary refresh errors
    }
  }, [refreshBilibiliDownloadConfig])

  // 7. Work Detail Modal & Lightbox Modal & Douyin Home Prefill
  const [detailModal, setDetailModal] = useState<WorkDetailModalState>({
    open: false,
    media: null,
    platform: 'auto',
  })

  const openWorkDetail = useCallback(
    (media: MediaData, options: WorkDetailModalOptions = {}) => {
      setDetailModal({
        open: true,
        media,
        platform: options.platform || 'auto',
        sourceUrl: options.sourceUrl,
        rawResponse: options.rawResponse,
        returnRoute: options.returnRoute,
        returnTab: options.returnTab,
        previewOnly: Boolean(options.previewOnly),
        onReparseWithParams: options.onReparseWithParams,
      })
    },
    [],
  )

  const closeWorkDetail = useCallback(() => {
    setDetailModal((prev) => (prev.open ? { ...prev, open: false } : prev))
  }, [])

  const openBilibiliParserView = useCallback(() => {
    closeWorkDetail()
    navigate('bili', 'parser')
  }, [closeWorkDetail, navigate])

  const openBilibiliActiveQueueView = useCallback(() => {
    closeWorkDetail()
    navigate('bili', 'active')
  }, [closeWorkDetail, navigate])

  const openBilibiliCompletedView = useCallback(() => {
    closeWorkDetail()
    navigate('bili', 'completed')
  }, [closeWorkDetail, navigate])

  /**
   * Stages Bilibili link(s) or pre-parsed `seedMedia` into `bili/parser` (`链接解析与选集`).
   * NEVER triggers a direct download or enqueues tasks automatically.
   */
  const stageToBiliDownloader = useCallback(
    (handoff: BiliStagedHandoffInput) => {
      const cleanUrls = Array.isArray(handoff.urls)
        ? handoff.urls.map((u) => u.trim()).filter(Boolean)
        : undefined
      const cleanSourceUrl = handoff.sourceUrl?.trim() || undefined
      if (
        !handoff.seedMedia &&
        !cleanSourceUrl &&
        (!cleanUrls || cleanUrls.length === 0)
      ) {
        openBilibiliParserView()
        return
      }
      closeWorkDetail()
      setBiliHandoff({
        id: `bili_stage_${Date.now()}_${++handoffSeq}`,
        timestamp: Date.now(),
        seedMedia: handoff.seedMedia,
        rawResponse: handoff.rawResponse,
        sourceUrl: cleanSourceUrl,
        urls: cleanUrls,
      })
      navigate('bili', 'parser')
    },
    [closeWorkDetail, navigate, openBilibiliParserView],
  )

  const clearBiliHandoff = useCallback(() => {
    setBiliHandoff(null)
  }, [])

  const enqueueBilibiliDownload = useCallback(
    async (
      payload: CreateBilibiliDownloadPayload,
      options: EnqueueBilibiliOptions = {},
    ) => {
      const shouldNavigate = options.navigateToActiveQueue === true
      if (biliConfigLoaded && !biliDownloadConfig.enabled) {
        const msg =
          '服务端已禁用 B 站本地落盘高速下载（BILIBILI_DOWNLOAD_DIR=off），可在单作品解析中在线预览'
        showToast(msg, 'error')
        return { ok: false, msg, tasks: [] }
      }

      try {
        const outcome = await submitBilibiliDownloadChunked(payload)
        if (!outcome.ok && !outcome.partial) {
          showToast(outcome.msg || '提交 B 站高速下载任务失败', 'error')
          return outcome
        }

        const toastOpts: ShowToastOptions | undefined = !shouldNavigate
          ? {
              actionLabel: '查看正在下载 →',
              onAction: () => openBilibiliActiveQueueView(),
            }
          : undefined

        if (outcome.partial) {
          showToast(
            `已加入 ${outcome.tasks.length} 个下载任务，后续批次失败：${outcome.msg}`,
            'error',
            toastOpts,
          )
        } else {
          showToast(
            `已将 ${outcome.tasks.length || 1} 个选集加入高速下载队列`,
            'success',
            toastOpts,
          )
        }

        await refreshBilibiliDownloadSummary()

        if (shouldNavigate) {
          openBilibiliActiveQueueView()
        }
        return outcome
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : '提交高速下载请求异常'
        showToast(msg, 'error')
        return { ok: false, msg, tasks: [] }
      }
    },
    [
      biliConfigLoaded,
      biliDownloadConfig.enabled,
      openBilibiliActiveQueueView,
      refreshBilibiliDownloadSummary,
    ],
  )

  const [douyinHomePrefill, setDouyinHomePrefill] = useState('')

  const navigateToDouyinHome = useCallback(
    (rawInput = '') => {
      if (rawInput.trim()) {
        setDouyinHomePrefill(rawInput.trim())
      }
      closeWorkDetail()
      navigate('parse', 'author')
    },
    [closeWorkDetail, navigate],
  )

  const clearDouyinHomePrefill = useCallback(() => {
    setDouyinHomePrefill('')
  }, [])

  const [lightbox, setLightbox] = useState<LightboxModalState>({
    open: false,
    items: [],
    index: 0,
    platform: 'auto',
    liveOn: true,
  })

  const openLightbox = useCallback(
    (
      items: LightboxInputItem[],
      startIndex = 0,
      platform: PlatformId | 'auto' | string = 'auto',
      initialFormat?: 'jpg' | 'png' | 'webp' | 'original',
    ) => {
      const valid = (items || [])
        .map(normalizeLightboxItem)
        .filter((it): it is LightboxMediaItem => it !== null)
      if (valid.length === 0) return
      const clampedIndex = Math.max(0, Math.min(startIndex, valid.length - 1))
      setLightbox({
        open: true,
        items: valid,
        index: clampedIndex,
        platform,
        liveOn: true,
        initialFormat,
      })
    },
    [],
  )

  const closeLightbox = useCallback(() => {
    setLightbox((prev) => (prev.open ? { ...prev, open: false } : prev))
  }, [])

  const stepLightbox = useCallback((delta: number) => {
    setLightbox((prev) => {
      const len = prev.items.length
      if (!prev.open || len <= 1) return prev
      return {
        ...prev,
        index: (prev.index + delta + len) % len,
      }
    })
  }, [])

  const setLightboxIndex = useCallback((index: number) => {
    setLightbox((prev) => {
      if (!prev.open || prev.items.length === 0) return prev
      const clamped = Math.max(0, Math.min(index, prev.items.length - 1))
      return { ...prev, index: clamped }
    })
  }, [])

  const toggleLightboxLive = useCallback(() => {
    setLightbox((prev) => ({ ...prev, liveOn: !prev.liveOn }))
  }, [])

  // Runtime 401 revocation / session tamper guard: immediately lock & unmount workspace
  useEffect(() => {
    return onUnauthorized((msg) => {
      disposeMediaWithin(document)
      clearStoredApiKey()
      setApiKeyPromptOpen(false)
      closeWorkDetail()
      closeLightbox()
      setServerAuthEnabled(true)
      setAuthRequired(true)
      setHealthStatus('auth_required')
      setAuthGateError(msg || '访问密钥已失效或不正确，请重新验证')
      setAuthGateStatus('locked')
    })
  }, [closeLightbox, closeWorkDetail])

  // Fail-closed bootstrap check: NEVER unlock or mount workspace until server returns 200 on `/api/v1/platforms`
  const retryBootstrapCheck = useCallback(async () => {
    setAuthGateStatus('checking')
    setAuthGateError('')
    setHealthStatus('connecting')

    try {
      const healthRes = await getHealthz()
      if (!healthRes.ok) {
        setHealthStatus('offline')
        setAuthGateError('服务端健康检查未通过，请确认服务状态后重试')
        setAuthGateStatus('offline')
        return
      }
      if (typeof healthRes.data?.platforms === 'number') {
        setPlatformCount(healthRes.data.platforms)
      }
    } catch {
      setHealthStatus('offline')
      setAuthGateError('无法连接到 OmniClip 服务端，请检查服务是否已启动或网络连通性')
      setAuthGateStatus('offline')
      return
    }

    const hadStoredKey = Boolean(loadCredentials().apiKey)
    try {
      const platRes = await probeServerAccess()
      if (platRes.ok && Array.isArray(platRes.data?.platforms)) {
        setRegisteredPlatforms(platRes.data.platforms)
        setPlatformCount(platRes.data.count || platRes.data.platforms.length)
        setHealthStatus('online')
        setAuthRequired(false)
        setAuthGateError('')
        if (hadStoredKey) {
          setServerAuthEnabled(true)
        }
        setAuthGateStatus('unlocked')
        void refreshAllAuthSessions()
        return
      }

      if (platRes.isServerApiKeyUnauthorized || platRes.code === 401) {
        if (hadStoredKey) {
          clearStoredApiKey()
          setAuthGateError('当前标签页暂存的访问密钥已失效或不正确，请重新输入')
        } else {
          setAuthGateError('')
        }
        setServerAuthEnabled(true)
        setAuthRequired(true)
        setHealthStatus('auth_required')
        setAuthGateStatus('locked')
        return
      }

      if (platRes.code === 429) {
        setServerAuthEnabled(true)
        setAuthRequired(true)
        setHealthStatus('auth_required')
        setAuthGateError(platRes.msg || '认证失败次数过多，请稍后重试')
        setAuthGateStatus('locked')
        return
      }

      setHealthStatus('offline')
      setAuthGateError(platRes.msg || '服务端返回异常响应，请稍后重试')
      setAuthGateStatus('offline')
    } catch {
      setHealthStatus('offline')
      setAuthGateError('校验访问权限时网络中断，请稍后重试')
      setAuthGateStatus('offline')
    }
  }, [refreshAllAuthSessions])

  // Server-verified unlock: candidate key is ONLY persisted and unlocked after server confirms HTTP 200 / code 200
  const unlockWithApiKey = useCallback(
    async (rawApiKey: string): Promise<boolean> => {
      const candidate = String(rawApiKey || '').trim()
      if (!candidate) {
        setAuthGateError('请输入服务端配置的 API_KEY 访问密钥')
        return false
      }
      setAuthGateError('')

      try {
        const res = await verifyApiKeyWithServer(candidate)
        if (res.ok && Array.isArray(res.data?.platforms)) {
          const saved = saveCredentials({
            ...loadCredentials(),
            apiKey: candidate,
          })
          setCredentials(saved)
          setServerAuthEnabled(true)
          setAuthRequired(false)
          setAuthGateError('')
          setHealthStatus('online')
          setRegisteredPlatforms(res.data.platforms)
          setPlatformCount(res.data.count || res.data.platforms.length)
          setApiKeyPromptOpen(false)
          setAuthGateStatus('unlocked')
          void refreshAllAuthSessions()
          showToast('访问密钥验证通过，已解锁工作台', 'success')
          return true
        }

        if (res.code === 429) {
          setAuthGateError(res.msg || '认证失败次数过多，请稍后重试')
          return false
        }

        setAuthGateError(res.msg || '访问密钥无效，请核对服务端 API_KEY 后重试')
        return false
      } catch (err) {
        setAuthGateError(
          err instanceof Error && err.message
            ? err.message
            : '密钥校验请求失败，请检查网络连接后重试',
        )
        return false
      }
    },
    [refreshAllAuthSessions],
  )

  const lockWorkspace = useCallback(() => {
    disposeMediaWithin(document)
    const empty = clearCredentials()
    setCredentials(empty)
    setApiKeyPromptOpen(false)
    setCommitLogOpen(false)
    closeWorkDetail()
    closeLightbox()
    setAuthGateError('')
    setAuthRequired(true)
    setHealthStatus('auth_required')
    setAuthGateStatus('locked')
    void (async () => {
      try {
        const probe = await probeServerAccess()
        if (probe.ok && Array.isArray(probe.data?.platforms)) {
          setServerAuthEnabled(false)
          setAuthRequired(false)
          setHealthStatus('online')
          setAuthGateStatus('unlocked')
          showToast('当前服务端未启用 API_KEY，已清除会话凭证', 'info')
          return
        }
      } catch {
        // remain fail-closed locked on probe error
      }
      showToast('已清除会话密钥并锁定工作台', 'info')
    })()
  }, [closeLightbox, closeWorkDetail])

  // 401 API Key modal prompt vs inline `settings/credentials` sub-workspace
  const openApiKeyPrompt = useCallback(() => {
    setCredentials(loadCredentials())
    setApiKeyPromptOpen(true)
  }, [])

  const closeApiKeyPrompt = useCallback(() => {
    setApiKeyPromptOpen(false)
  }, [])

  const openCommitLog = useCallback(() => {
    setCommitLogOpen(true)
  }, [])

  const closeCommitLog = useCallback(() => {
    setCommitLogOpen(false)
  }, [])

  const clearCredentialsFocusPlatform = useCallback(() => {
    setCredentialsFocusPlatform(null)
  }, [])

  const focusCredentialsPlatform = useCallback(
    (platform: CookiePlatformKey | PlatformId | string) => {
      const normalized = normalizeCookiePlatformKey(platform)
      if (normalized) {
        setCredentialsFocusPlatform(normalized)
      }
    },
    [],
  )

  const openCredentialsSettings = useCallback(
    (platform?: CookiePlatformKey | PlatformId | string | unknown) => {
      closeWorkDetail()
      if (typeof platform === 'string') {
        const normalized = normalizeCookiePlatformKey(platform)
        if (normalized) {
          setCredentialsFocusPlatform(normalized)
        }
      }
      navigate('settings', 'sessions')
    },
    [closeWorkDetail, navigate],
  )

  const savePlatformCredentials = useCallback(
    (
      next: {
        platformCookies: PlatformCookieMap
        tokenSupplement: string
      },
      toastMessage?: string,
    ) => {
      const current = loadCredentials()
      const saved = saveCredentials({
        apiKey: current.apiKey,
        platformCookies: next.platformCookies,
        tokenSupplement: next.tokenSupplement,
      })
      setCredentials(saved)
      const hasAny =
        Boolean(saved.tokenSupplement) ||
        Object.values(saved.platformCookies).some((v) => Boolean(v && v.trim()))
      showToast(
        toastMessage ||
          (hasAny
            ? '分平台临时 Cookie 与令牌已在当前会话生效'
            : '已清空当前会话暂存的全部临时 Cookie 与令牌'),
        toastMessage ? 'success' : hasAny ? 'success' : 'info',
      )
    },
    [],
  )

  const updateCredentials = useCallback(
    async (next: Partial<SessionCredentials>): Promise<boolean> => {
      const current = loadCredentials()
      const merged: SessionCredentials = {
        apiKey: next.apiKey !== undefined ? next.apiKey : current.apiKey,
        platformCookies:
          next.platformCookies !== undefined
            ? next.platformCookies
            : current.platformCookies,
        tokenSupplement:
          next.tokenSupplement !== undefined
            ? next.tokenSupplement
            : current.tokenSupplement,
      }
      const nextKey = String(merged.apiKey || '').trim()

      try {
        const verifyRes = await verifyApiKeyWithServer(nextKey)
        if (!verifyRes.ok) {
          if (verifyRes.code === 429) {
            showToast(
              verifyRes.msg || '认证失败次数过多，请稍后重试',
              'error',
            )
            return false
          }
          if (verifyRes.isServerApiKeyUnauthorized || verifyRes.code === 401) {
            showToast(
              verifyRes.msg || '访问密钥无效，未保存更改',
              'error',
            )
            if (!nextKey) {
              lockWorkspace()
            }
            return false
          }
          showToast(verifyRes.msg || '服务校验未通过，请稍后重试', 'error')
          return false
        }

        const saved = saveCredentials(merged)
        setCredentials(saved)
        setApiKeyPromptOpen(false)
        setAuthRequired(false)
        setAuthGateError('')
        setAuthGateStatus('unlocked')
        setHealthStatus('online')
        if (nextKey) {
          setServerAuthEnabled(true)
        }
        if (Array.isArray(verifyRes.data?.platforms)) {
          setRegisteredPlatforms(verifyRes.data.platforms)
          setPlatformCount(
            verifyRes.data.count || verifyRes.data.platforms.length,
          )
        }
        showToast('访问密钥与请求凭证验证通过并已在当前会话生效', 'success')
        await Promise.all([
          refreshAllAuthSessions(),
          refreshBilibiliDownloadConfig(),
          refreshBilibiliDownloadSummary(),
        ])
        return true
      } catch (err) {
        showToast(
          err instanceof Error && err.message
            ? err.message
            : '网络异常，无法校验访问密钥',
          'error',
        )
        return false
      }
    },
    [
      lockWorkspace,
      refreshAllAuthSessions,
      refreshBilibiliDownloadConfig,
      refreshBilibiliDownloadSummary,
    ],
  )

  const resetCredentials = useCallback(() => {
    disposeMediaWithin(document)
    const empty = clearCredentials()
    setCredentials(empty)
    showToast('已清除当前标签页暂存的所有密钥与凭证', 'info')
    void (async () => {
      try {
        const res = await probeServerAccess()
        if (
          res.isServerApiKeyUnauthorized ||
          res.code === 401 ||
          res.code === 429
        ) {
          setApiKeyPromptOpen(false)
          closeWorkDetail()
          closeLightbox()
          setServerAuthEnabled(true)
          setAuthRequired(true)
          setHealthStatus('auth_required')
          setAuthGateError('')
          setAuthGateStatus('locked')
        }
      } catch {
        // ignore transient network check error during reset
      }
    })()
  }, [closeLightbox, closeWorkDetail])

  const bootstrappedRef = useRef(false)

  // Initial fail-closed server auth probe (workspace stays unmounted until unlocked)
  useEffect(() => {
    if (bootstrappedRef.current) return
    bootstrappedRef.current = true
    queueMicrotask(() => {
      void retryBootstrapCheck()
    })
  }, [retryBootstrapCheck])

  // Refresh auth sessions automatically when opening `settings/sessions` (only while unlocked)
  useEffect(() => {
    if (
      authGateStatus !== 'unlocked' ||
      route.view !== 'settings' ||
      route.sub !== 'sessions'
    ) {
      return
    }
    queueMicrotask(() => {
      void refreshAllAuthSessions()
    })
  }, [authGateStatus, route.sub, route.view, refreshAllAuthSessions])

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current) {
        clearTimeout(highlightTimerRef.current)
      }
    }
  }, [])

  const biliDownloadEnabled = biliConfigLoaded
    ? Boolean(biliDownloadConfig.enabled)
    : true

  const activeDownloadsCount = biliDownloadEnabled
    ? (Number(biliDownloadSummary.queued) || 0) +
      (Number(biliDownloadSummary.active) || 0)
    : 0
  const pausedDownloadsCount = biliDownloadEnabled
    ? Number(biliDownloadSummary.paused) || 0
    : 0
  const failedDownloadsCount = biliDownloadEnabled
    ? Number(biliDownloadSummary.failed) || 0
    : 0
  const completedDownloadsCount = biliDownloadEnabled
    ? Number(biliDownloadSummary.completed) || 0
    : 0
  const unfinishedDownloadsCount =
    activeDownloadsCount + pausedDownloadsCount + failedDownloadsCount

  const hasCreds = useMemo(
    () => hasConfiguredCredentials(credentials),
    [credentials],
  )

  const douyinLoggedIn = Boolean(authSessions.douyin?.logged_in)
  const bilibiliLoggedIn = Boolean(authSessions.bilibili?.logged_in)
  const xiaohongshuLoggedIn = Boolean(authSessions.xiaohongshu?.logged_in)

  const loggedInCount = useMemo(
    () =>
      QR_AUTH_PLATFORMS.filter((p) => Boolean(authSessions[p]?.logged_in))
        .length,
    [authSessions],
  )
  const anyAuthLoggedIn = loggedInCount > 0

  const value = useMemo<AppContextValue>(
    () => ({
      theme,
      setTheme,
      toggleTheme,

      route,
      navigate,
      navigateRoute,

      credentials,
      hasCredentials: hasCreds,
      authGateStatus,
      authGateError,
      serverAuthEnabled,
      unlockWithApiKey,
      lockWorkspace,
      retryBootstrapCheck,
      apiKeyPromptOpen,
      openApiKeyPrompt,
      closeApiKeyPrompt,
      commitLogOpen,
      openCommitLog,
      closeCommitLog,
      credentialsFocusPlatform,
      clearCredentialsFocusPlatform,
      focusCredentialsPlatform,
      openCredentialsSettings,
      savePlatformCredentials,
      updateCredentials,
      resetCredentials,
      authRequired,
      setAuthRequired,

      healthStatus,
      platformCount,
      registeredPlatforms,
      refreshServerMetadata,

      authSessions,
      anyAuthLoggedIn,
      douyinLoggedIn,
      bilibiliLoggedIn,
      xiaohongshuLoggedIn,
      loggedInCount,
      authHighlightPlatform,
      authAutoStartPlatform,
      authPendingReturn,
      refreshAuthSession,
      refreshAllAuthSessions,
      setAuthSessionSnapshot,
      openAuthForPlatform,
      consumeAuthPendingReturn,
      clearAuthAutoStart,

      biliHandoff,
      stageToBiliDownloader,
      stageBilibiliToDownloader: stageToBiliDownloader,
      clearBiliHandoff,

      biliDownloadConfig,
      biliDownloadEnabled,
      biliConfigLoaded,
      biliConfigError,
      biliDownloadSummary,
      activeDownloadsCount,
      unfinishedDownloadsCount,
      completedDownloadsCount,
      pausedDownloadsCount,
      failedDownloadsCount,
      setBiliDownloadSummary,
      refreshBilibiliDownloadConfig,
      refreshBilibiliDownloadSummary,
      openBilibiliParserView,
      openBilibiliActiveQueueView,
      openBilibiliCompletedView,
      enqueueBilibiliDownload,

      douyinHomePrefill,
      navigateToDouyinHome,
      clearDouyinHomePrefill,

      detailModal,
      openWorkDetail,
      closeWorkDetail,

      lightbox,
      openLightbox,
      closeLightbox,
      stepLightbox,
      setLightboxIndex,
      toggleLightboxLive,

      toasts,
      showToast,
      dismissToast,
      clearToasts,
    }),
    [
      theme,
      setTheme,
      toggleTheme,
      route,
      navigate,
      navigateRoute,
      credentials,
      hasCreds,
      authGateStatus,
      authGateError,
      serverAuthEnabled,
      unlockWithApiKey,
      lockWorkspace,
      retryBootstrapCheck,
      apiKeyPromptOpen,
      openApiKeyPrompt,
      closeApiKeyPrompt,
      commitLogOpen,
      openCommitLog,
      closeCommitLog,
      credentialsFocusPlatform,
      clearCredentialsFocusPlatform,
      focusCredentialsPlatform,
      openCredentialsSettings,
      savePlatformCredentials,
      updateCredentials,
      resetCredentials,
      authRequired,
      healthStatus,
      platformCount,
      registeredPlatforms,
      refreshServerMetadata,
      authSessions,
      anyAuthLoggedIn,
      douyinLoggedIn,
      bilibiliLoggedIn,
      xiaohongshuLoggedIn,
      loggedInCount,
      authHighlightPlatform,
      authAutoStartPlatform,
      authPendingReturn,
      refreshAuthSession,
      refreshAllAuthSessions,
      setAuthSessionSnapshot,
      openAuthForPlatform,
      consumeAuthPendingReturn,
      clearAuthAutoStart,
      biliHandoff,
      stageToBiliDownloader,
      clearBiliHandoff,
      biliDownloadConfig,
      biliDownloadEnabled,
      biliConfigLoaded,
      biliConfigError,
      biliDownloadSummary,
      activeDownloadsCount,
      unfinishedDownloadsCount,
      completedDownloadsCount,
      pausedDownloadsCount,
      failedDownloadsCount,
      refreshBilibiliDownloadConfig,
      refreshBilibiliDownloadSummary,
      openBilibiliParserView,
      openBilibiliActiveQueueView,
      openBilibiliCompletedView,
      enqueueBilibiliDownload,
      douyinHomePrefill,
      navigateToDouyinHome,
      clearDouyinHomePrefill,
      detailModal,
      openWorkDetail,
      closeWorkDetail,
      lightbox,
      openLightbox,
      closeLightbox,
      stepLightbox,
      setLightboxIndex,
      toggleLightboxLive,
      toasts,
    ],
  )

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>
}

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext)
  if (!ctx) {
    throw new Error('useApp must be used within an <AppProvider>')
  }
  return ctx
}

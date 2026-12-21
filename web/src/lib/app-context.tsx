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
  saveCredentials,
  submitBilibiliDownloadChunked,
} from './api'
import {
  DEFAULT_BILI_DOWNLOAD_CONFIG,
  QR_AUTH_PLATFORMS,
} from './platforms'
import type {
  AuthReturnContext,
  AuthSessionInfo,
  BilibiliDownloadConfig,
  BilibiliDownloadSummary,
  BilibiliDownloadTask,
  BilibiliEnqueuePrefill,
  CreateBilibiliDownloadPayload,
  LightboxInputItem,
  LightboxMediaItem,
  LightboxModalState,
  MediaData,
  OpenAuthOptions,
  PlatformId,
  QRAuthPlatform,
  RegisteredPlatformInfo,
  ServerHealthStatus,
  SessionCredentials,
  StudioTab,
  ThemeMode,
  WorkDetailModalOptions,
  WorkDetailModalState,
} from './types'

const THEME_STORAGE_KEY = 'sv_studio_theme'

const VALID_TABS = new Set<StudioTab>([
  'single',
  'batch',
  'downloads',
  'douyinhome',
  'auth',
])

const EMPTY_DOWNLOAD_SUMMARY: BilibiliDownloadSummary = {
  total: 0,
  queued: 0,
  active: 0,
  paused: 0,
  completed: 0,
  failed: 0,
}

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

function readTabFromLocation(): StudioTab {
  if (typeof window === 'undefined') return 'single'
  const raw = new URLSearchParams(window.location.search).get('tab')
  if (raw && VALID_TABS.has(raw as StudioTab)) {
    return raw as StudioTab
  }
  return 'single'
}

function normalizeLightboxItem(item: LightboxInputItem): LightboxMediaItem | null {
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

export interface SwitchTabOptions {
  updateUrl?: boolean
}

export interface EnqueueBilibiliOptions {
  navigateToTab?: boolean
}

export interface AppContextValue {
  // Theme
  theme: ThemeMode
  setTheme: (theme: ThemeMode) => void
  toggleTheme: () => void

  // Tab navigation (synced with `?tab=`)
  activeTab: StudioTab
  setActiveTab: (tab: StudioTab, options?: SwitchTabOptions) => void
  switchTab: (tab: StudioTab, options?: SwitchTabOptions) => void

  // Session credentials (`sessionStorage`-only) & API key auth guard
  credentials: SessionCredentials
  hasCredentials: boolean
  credentialsModalOpen: boolean
  openCredentialsModal: () => void
  closeCredentialsModal: () => void
  updateCredentials: (creds: Partial<SessionCredentials>) => Promise<void>
  resetCredentials: () => void
  authRequired: boolean
  setAuthRequired: (required: boolean) => void

  // Server health & platform discovery
  healthStatus: ServerHealthStatus
  platformCount: number
  registeredPlatforms: RegisteredPlatformInfo[]
  refreshServerMetadata: () => Promise<void>

  // QR auth session summaries & cross-tab return linkage
  authSessions: Record<QRAuthPlatform, AuthSessionInfo | null>
  anyAuthLoggedIn: boolean
  douyinLoggedIn: boolean
  authHighlightPlatform: QRAuthPlatform | null
  authAutoStartPlatform: QRAuthPlatform | null
  authPendingReturn: Record<QRAuthPlatform, AuthReturnContext | null>
  refreshAuthSession: (platform: QRAuthPlatform | string) => Promise<AuthSessionInfo | null>
  refreshAllAuthSessions: () => Promise<void>
  setAuthSessionSnapshot: (platform: QRAuthPlatform | string, info: AuthSessionInfo | null) => void
  openAuthForPlatform: (platform: QRAuthPlatform | string, options?: OpenAuthOptions) => void
  consumeAuthPendingReturn: (platform: QRAuthPlatform | string) => void
  clearAuthAutoStart: () => void

  // Bilibili high-speed downloads capability, badge count & cross-tab prefill/submission
  biliDownloadConfig: BilibiliDownloadConfig
  biliDownloadEnabled: boolean
  biliConfigLoaded: boolean
  biliConfigError: string
  biliDownloadSummary: BilibiliDownloadSummary
  activeDownloadsCount: number
  setBiliDownloadSummary: (summary: BilibiliDownloadSummary) => void
  refreshBilibiliDownloadConfig: () => Promise<BilibiliDownloadConfig>
  refreshBilibiliDownloadSummary: () => Promise<void>
  biliEnqueuePrefill: BilibiliEnqueuePrefill | null
  prefillBilibiliDownload: (
    prefill: Omit<BilibiliEnqueuePrefill, 'timestamp'>,
    options?: { navigate?: boolean },
  ) => void
  clearBilibiliEnqueuePrefill: () => void
  openBilibiliDownloadsTab: () => void
  enqueueBilibiliDownload: (
    payload: CreateBilibiliDownloadPayload,
    options?: EnqueueBilibiliOptions,
  ) => Promise<{ ok: boolean; partial?: boolean; msg: string; tasks: BilibiliDownloadTask[] }>

  // Cross-tab Douyin Home prefill navigation
  douyinHomePrefill: string
  navigateToDouyinHome: (rawInput?: string) => void
  clearDouyinHomePrefill: () => void

  // Work Detail modal state
  detailModal: WorkDetailModalState
  openWorkDetail: (media: MediaData, options?: WorkDetailModalOptions) => void
  closeWorkDetail: () => void

  // Lightbox modal state
  lightbox: LightboxModalState
  openLightbox: (
    items: LightboxInputItem[],
    startIndex?: number,
    platform?: PlatformId | 'auto' | string,
  ) => void
  closeLightbox: () => void
  stepLightbox: (delta: number) => void
  setLightboxIndex: (index: number) => void
  toggleLightboxLive: () => void

  // Toast notifications
  toasts: ToastItem[]
  showToast: (message: string, variant?: ToastVariant, options?: ShowToastOptions) => string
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

  // 2. Active tab synced with `?tab=`
  const [activeTab, setActiveTabState] = useState<StudioTab>(() =>
    readTabFromLocation(),
  )

  const switchTab = useCallback(
    (tabName: StudioTab, options: SwitchTabOptions = {}) => {
      if (!VALID_TABS.has(tabName)) return
      const updateUrl = options.updateUrl !== false

      setActiveTabState((prev) => {
        const changed = prev !== tabName
        if (changed && typeof window !== 'undefined') {
          window.scrollTo({ top: 0 })
        }
        if (updateUrl && typeof window !== 'undefined') {
          try {
            const url = new URL(window.location.href)
            if (tabName === 'single') {
              url.searchParams.delete('tab')
            } else {
              url.searchParams.set('tab', tabName)
            }
            const nextUrl = url.pathname + url.search + url.hash
            const currUrl =
              window.location.pathname +
              window.location.search +
              window.location.hash
            if (nextUrl !== currUrl) {
              if (changed) {
                window.history.pushState({ tab: tabName }, '', nextUrl)
              } else {
                window.history.replaceState({ tab: tabName }, '', nextUrl)
              }
            }
          } catch {
            // ignore history API failures
          }
        }
        return tabName
      })
    },
    [],
  )

  useEffect(() => {
    const handlePopState = () => {
      switchTab(readTabFromLocation(), { updateUrl: false })
    }
    const handleCustomSwitch = (e: Event) => {
      const detail = (e as CustomEvent<{ tab?: StudioTab }>).detail
      if (detail?.tab && VALID_TABS.has(detail.tab)) {
        switchTab(detail.tab)
      }
    }
    window.addEventListener('popstate', handlePopState)
    window.addEventListener('studio:switch-tab', handleCustomSwitch)
    return () => {
      window.removeEventListener('popstate', handlePopState)
      window.removeEventListener('studio:switch-tab', handleCustomSwitch)
    }
  }, [switchTab])

  // 3. Session credentials & authRequired state
  const [credentials, setCredentials] = useState<SessionCredentials>(() =>
    loadCredentials(),
  )
  const [credentialsModalOpen, setCredentialsModalOpen] = useState(false)
  const [authRequired, setAuthRequired] = useState(false)

  // 4. Server health & platform discovery
  const [healthStatus, setHealthStatus] =
    useState<ServerHealthStatus>('connecting')
  const [platformCount, setPlatformCount] = useState<number>(13)
  const [registeredPlatforms, setRegisteredPlatforms] = useState<
    RegisteredPlatformInfo[]
  >([])

  useEffect(() => {
    const unsubCreds = onCredentialsChange((next) => {
      setCredentials(next)
    })
    const unsubUnauth = onUnauthorized(() => {
      setAuthRequired(true)
      setHealthStatus('auth_required')
    })
    return () => {
      unsubCreds()
      unsubUnauth()
    }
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

  // 5. QR Auth sessions & cross-tab return linkage
  const [authSessions, setAuthSessions] = useState<
    Record<QRAuthPlatform, AuthSessionInfo | null>
  >({
    douyin: null,
    xiaohongshu: null,
    bilibili: null,
  })
  const [authHighlightPlatform, setAuthHighlightPlatform] =
    useState<QRAuthPlatform | null>(null)
  const [authAutoStartPlatform, setAuthAutoStartPlatform] =
    useState<QRAuthPlatform | null>(null)
  const [authPendingReturn, setAuthPendingReturn] = useState<
    Record<QRAuthPlatform, AuthReturnContext | null>
  >({
    douyin: null,
    xiaohongshu: null,
    bilibili: null,
  })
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
      const hasReturn =
        Boolean(options.returnTab) ||
        typeof options.onLoginSuccess === 'function'

      setAuthPendingReturn((prev) => ({
        ...prev,
        [key]: hasReturn
          ? {
              returnTab: options.returnTab || 'single',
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

      switchTab('auth')
    },
    [switchTab],
  )

  const consumeAuthPendingReturn = useCallback(
    (platform: QRAuthPlatform | string) => {
      const key = normalizeAuthPlatform(platform)
      const pending = authPendingReturn[key]
      if (!pending) return
      setAuthPendingReturn((prev) => ({ ...prev, [key]: null }))
      switchTab(pending.returnTab || 'single')
      pending.onLoginSuccess?.()
    },
    [authPendingReturn, switchTab],
  )

  const clearAuthAutoStart = useCallback(() => {
    setAuthAutoStartPlatform(null)
  }, [])

  // 6. Bilibili High-Speed Downloads config, summary badge & cross-tab prefill
  const [biliDownloadConfig, setBiliDownloadConfig] =
    useState<BilibiliDownloadConfig>(DEFAULT_BILI_DOWNLOAD_CONFIG)
  const [biliConfigLoaded, setBiliConfigLoaded] = useState(false)
  const [biliConfigError, setBiliConfigError] = useState('')
  const [biliDownloadSummary, setBiliDownloadSummary] =
    useState<BilibiliDownloadSummary>(EMPTY_DOWNLOAD_SUMMARY)
  const [biliEnqueuePrefill, setBiliEnqueuePrefill] =
    useState<BilibiliEnqueuePrefill | null>(null)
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
    const cfg = snap.loaded ? snap.config : await refreshBilibiliDownloadConfig()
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
        returnTab: options.returnTab,
        onReparseWithParams: options.onReparseWithParams,
      })
    },
    [],
  )

  const closeWorkDetail = useCallback(() => {
    setDetailModal((prev) => (prev.open ? { ...prev, open: false } : prev))
  }, [])

  const openBilibiliDownloadsTab = useCallback(() => {
    closeWorkDetail()
    switchTab('downloads')
  }, [closeWorkDetail, switchTab])

  const prefillBilibiliDownload = useCallback(
    (
      prefill: Omit<BilibiliEnqueuePrefill, 'timestamp'>,
      options: { navigate?: boolean } = { navigate: true },
    ) => {
      setBiliEnqueuePrefill({
        ...prefill,
        timestamp: Date.now(),
      })
      if (options.navigate !== false) {
        openBilibiliDownloadsTab()
      }
    },
    [openBilibiliDownloadsTab],
  )

  const clearBilibiliEnqueuePrefill = useCallback(() => {
    setBiliEnqueuePrefill(null)
  }, [])

  const enqueueBilibiliDownload = useCallback(
    async (
      payload: CreateBilibiliDownloadPayload,
      options: EnqueueBilibiliOptions = {},
    ) => {
      const navigateToTab = options.navigateToTab === true
      if (biliConfigLoaded && !biliDownloadConfig.enabled) {
        const msg =
          '服务端已禁用 B 站本地落盘高速下载（BILIBILI_DOWNLOAD_DIR=off），请使用流式直下'
        showToast(msg, 'error')
        return { ok: false, msg, tasks: [] }
      }

      try {
        const outcome = await submitBilibiliDownloadChunked(payload)
        if (!outcome.ok && !outcome.partial) {
          showToast(outcome.msg || '提交 B 站高速下载任务失败', 'error')
          return outcome
        }

        const toastOpts: ShowToastOptions | undefined = !navigateToTab
          ? {
              actionLabel: '查看下载队列 →',
              onAction: () => openBilibiliDownloadsTab(),
            }
          : undefined

        if (outcome.partial) {
          showToast(
            `已加入 ${outcome.tasks.length} 个高速下载任务，后续批次失败：${outcome.msg}`,
            'error',
            toastOpts,
          )
        } else {
          showToast(
            `已加入 ${outcome.tasks.length || 1} 个高速下载任务`,
            'success',
            toastOpts,
          )
        }

        await refreshBilibiliDownloadSummary()

        if (navigateToTab) {
          openBilibiliDownloadsTab()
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
      openBilibiliDownloadsTab,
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
      switchTab('douyinhome')
    },
    [closeWorkDetail, switchTab],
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

  // Credential modal handlers
  const openCredentialsModal = useCallback(() => {
    setCredentials(loadCredentials())
    setCredentialsModalOpen(true)
  }, [])

  const closeCredentialsModal = useCallback(() => {
    setCredentialsModalOpen(false)
  }, [])

  const updateCredentials = useCallback(
    async (next: Partial<SessionCredentials>) => {
      const saved = saveCredentials(next)
      setCredentials(saved)
      setCredentialsModalOpen(false)
      setAuthRequired(false)
      showToast('访问密钥与请求凭证已在当前会话生效', 'success')
      await Promise.all([
        refreshServerMetadata(),
        refreshAllAuthSessions(),
        refreshBilibiliDownloadSummary(),
      ])
    },
    [
      refreshAllAuthSessions,
      refreshBilibiliDownloadSummary,
      refreshServerMetadata,
    ],
  )

  const resetCredentials = useCallback(() => {
    const empty = clearCredentials()
    setCredentials(empty)
    showToast('已清除当前标签页暂存的所有密钥与凭证', 'info')
  }, [])

  const bootstrappedRef = useRef(false)

  // Initial server bootstrap probe
  useEffect(() => {
    if (bootstrappedRef.current) return
    bootstrappedRef.current = true
    queueMicrotask(() => {
      void refreshServerMetadata()
      void refreshAllAuthSessions()
      void refreshBilibiliDownloadSummary()
    })
  }, [
    refreshAllAuthSessions,
    refreshBilibiliDownloadSummary,
    refreshServerMetadata,
  ])

  // Refresh auth sessions automatically when switching to `auth` tab
  useEffect(() => {
    if (activeTab !== 'auth') return
    queueMicrotask(() => {
      void refreshAllAuthSessions()
    })
  }, [activeTab, refreshAllAuthSessions])

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current) {
        clearTimeout(highlightTimerRef.current)
      }
    }
  }, [])

  const hasCreds = useMemo(
    () => hasConfiguredCredentials(credentials),
    [credentials],
  )

  const anyAuthLoggedIn = useMemo(
    () => Object.values(authSessions).some((s) => Boolean(s?.logged_in)),
    [authSessions],
  )

  const douyinLoggedIn = Boolean(authSessions.douyin?.logged_in)

  const biliDownloadEnabled = biliConfigLoaded
    ? Boolean(biliDownloadConfig.enabled)
    : true

  const activeDownloadsCount = biliDownloadEnabled
    ? (Number(biliDownloadSummary.queued) || 0) +
      (Number(biliDownloadSummary.active) || 0)
    : 0

  const value = useMemo<AppContextValue>(
    () => ({
      theme,
      setTheme,
      toggleTheme,

      activeTab,
      setActiveTab: switchTab,
      switchTab,

      credentials,
      hasCredentials: hasCreds,
      credentialsModalOpen,
      openCredentialsModal,
      closeCredentialsModal,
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
      authHighlightPlatform,
      authAutoStartPlatform,
      authPendingReturn,
      refreshAuthSession,
      refreshAllAuthSessions,
      setAuthSessionSnapshot,
      openAuthForPlatform,
      consumeAuthPendingReturn,
      clearAuthAutoStart,

      biliDownloadConfig,
      biliDownloadEnabled,
      biliConfigLoaded,
      biliConfigError,
      biliDownloadSummary,
      activeDownloadsCount,
      setBiliDownloadSummary,
      refreshBilibiliDownloadConfig,
      refreshBilibiliDownloadSummary,
      biliEnqueuePrefill,
      prefillBilibiliDownload,
      clearBilibiliEnqueuePrefill,
      openBilibiliDownloadsTab,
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
      activeTab,
      switchTab,
      credentials,
      hasCreds,
      credentialsModalOpen,
      openCredentialsModal,
      closeCredentialsModal,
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
      authHighlightPlatform,
      authAutoStartPlatform,
      authPendingReturn,
      refreshAuthSession,
      refreshAllAuthSessions,
      setAuthSessionSnapshot,
      openAuthForPlatform,
      consumeAuthPendingReturn,
      clearAuthAutoStart,
      biliDownloadConfig,
      biliDownloadEnabled,
      biliConfigLoaded,
      biliConfigError,
      biliDownloadSummary,
      activeDownloadsCount,
      refreshBilibiliDownloadConfig,
      refreshBilibiliDownloadSummary,
      biliEnqueuePrefill,
      prefillBilibiliDownload,
      clearBilibiliEnqueuePrefill,
      openBilibiliDownloadsTab,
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

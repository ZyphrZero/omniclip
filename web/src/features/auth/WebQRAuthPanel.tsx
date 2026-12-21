import { useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  Clock,
  Globe,
  KeyRound,
  Loader2,
  LogOut,
  Monitor,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Zap,
} from 'lucide-react'

import { QRPlatformLogo } from '@/components/icons/qr-platform-logos'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  buildAuthImageUrl,
  buildProxyUrl,
  createAuthQRCode,
  getAuthSession,
  isSafeHttpUrl,
  logoutAuthSession,
  pollAuthQRCodeStatus,
} from '@/lib/api'
import { useApp } from '@/lib/app-context'
import {
  legacyTabToRoute,
  QR_AUTH_PLATFORMS,
  showToast,
} from '@/lib/platforms'
import type {
  AuthReturnContext,
  AuthSessionInfo,
  QRAuthPlatform,
  StudioRoute,
} from '@/lib/types'
import { cn } from '@/lib/utils'

const POLL_INTERVAL_MS = 2200

type XiaohongshuSiteOption = 'auto' | 'xiaohongshu' | 'rednote'

type QRStagePhase =
  | 'creating'
  | 'waiting'
  | 'scanned'
  | 'expired'
  | 'verification_required'
  | 'network_restricted'
  | 'error'

interface AuthPlatformDefinition {
  id: QRAuthPlatform
  name: string
  shortName: string
  appName: string
  authModeLabel: string
  capabilities: readonly string[]
  idleHint: string
  topBarClass: string
  cornerAccentClass: string
  progressBarClass: string
  createButtonLabel: string
  usesBrowser: boolean
}

const AUTH_PLATFORM_DEFS: Record<QRAuthPlatform, AuthPlatformDefinition> = {
  douyin: {
    id: 'douyin',
    name: '抖音',
    shortName: '抖音',
    appName: '抖音 App',
    authModeLabel: '本地浏览器 CDP',
    capabilities: ['作者主页采集', '评论与实况'],
    idleHint: '通过本机浏览器 CDP 生成扫码会话，登录后自动持久化复用。',
    topBarClass: 'bg-[linear-gradient(90deg,#25f4ee,#fe2c55)]',
    cornerAccentClass: 'border-[#fe2c55]',
    progressBarClass: 'bg-[linear-gradient(90deg,#25f4ee,#fe2c55)]',
    createButtonLabel: '扫码登录抖音',
    usesBrowser: true,
  },
  xiaohongshu: {
    id: 'xiaohongshu',
    name: '小红书 / RedNote',
    shortName: '小红书',
    appName: '小红书 App',
    authModeLabel: '本地浏览器 CDP',
    capabilities: ['笔记增强', '评论实况', 'RedNote'],
    idleHint: '支持小红书主站与国际版 RedNote，扫码弹窗内可一键切换站点。',
    topBarClass: 'bg-[linear-gradient(90deg,#ff2442,#fb7185)]',
    cornerAccentClass: 'border-[#ff2442]',
    progressBarClass: 'bg-[linear-gradient(90deg,#ff2442,#fb7185)]',
    createButtonLabel: '扫码登录小红书',
    usesBrowser: true,
  },
  bilibili: {
    id: 'bilibili',
    name: '哔哩哔哩',
    shortName: 'B站',
    appName: '哔哩哔哩 App',
    authModeLabel: '官方原生接口 · 免浏览器',
    capabilities: ['4K / HDR', '杜比 / 会员', '高速下载'],
    idleHint: '直连官方 Passport 接口申请二维码，免无头浏览器，秒级生成。',
    topBarClass: 'bg-[linear-gradient(90deg,#fb7299,#00aeec)]',
    cornerAccentClass: 'border-[#fb7299]',
    progressBarClass: 'bg-[linear-gradient(90deg,#fb7299,#00aeec)]',
    createButtonLabel: '扫码登录 B 站',
    usesBrowser: false,
  },
}

const XHS_SITE_OPTIONS: ReadonlyArray<{
  value: XiaohongshuSiteOption
  label: string
  title: string
}> = [
  {
    value: 'auto',
    label: '自动',
    title: '自动选择（优先 xiaohongshu.com，受限时自动回退 rednote.com）',
  },
  {
    value: 'xiaohongshu',
    label: '小红书主站',
    title: '固定使用中国大陆主站 xiaohongshu.com',
  },
  {
    value: 'rednote',
    label: 'RedNote',
    title: '固定使用国际版域名 rednote.com',
  },
]

function formatReturnRouteLabel(pending?: AuthReturnContext | null): string {
  if (!pending) return '原工作区'
  const target: StudioRoute =
    pending.returnRoute ||
    (pending.returnTab
      ? legacyTabToRoute(pending.returnTab)
      : { view: 'parse', sub: 'single' })

  if (target.view === 'parse') {
    if (target.sub === 'batch') return '媒体解析中心 · 批量混排提取'
    if (target.sub === 'author') return '媒体解析中心 · 作者主页采集'
    return '媒体解析中心 · 单作品解析'
  }
  if (target.view === 'bili') {
    if (target.sub === 'active') return 'B 站下载工作站 · 正在下载'
    if (target.sub === 'completed') return 'B 站下载工作站 · 下载完成'
    if (target.sub === 'defaults') return 'B 站下载工作站 · 默认偏好与引擎'
    return 'B 站下载工作站 · 链接解析与选集'
  }
  if (target.sub === 'credentials') return '认证与系统设置 · 访问密钥与 Cookie'
  return '认证与系统设置 · 平台扫码登录'
}

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError'
}

interface PlatformCardState {
  refreshing: boolean
  loggingOut: boolean
  confirmingLogout: boolean
  cookiesExpanded: boolean
  sessionError: string
  avatarFailedUrl: string
}

const INITIAL_CARD_STATE: PlatformCardState = {
  refreshing: false,
  loggingOut: false,
  confirmingLogout: false,
  cookiesExpanded: false,
  sessionError: '',
  avatarFailedUrl: '',
}

interface ActiveQRModalState {
  platform: QRAuthPlatform
  phase: QRStagePhase
  sessionId: string
  qrImgSrc: string
  qrImgFailed: boolean
  qrStatusText: string
  qrOverlayText: string
  totalExpiresSec: number
  expiresAtMs: number
}

export function WebQRAuthPanel() {
  const {
    authSessions,
    loggedInCount,
    authHighlightPlatform,
    authAutoStartPlatform,
    authPendingReturn,
    setAuthSessionSnapshot,
    consumeAuthPendingReturn,
    clearAuthAutoStart,
    openCredentialsSettings,
  } = useApp()

  const [xhsSite, setXhsSite] = useState<XiaohongshuSiteOption>('auto')
  const [refreshingAll, setRefreshingAll] = useState(false)
  const [focusedCard, setFocusedCard] = useState<QRAuthPlatform | null>(null)
  const [nowMs, setNowMs] = useState<number>(() => Date.now())
  const [qrModal, setQrModal] = useState<ActiveQRModalState | null>(null)
  const [cardStates, setCardStates] = useState<
    Record<QRAuthPlatform, PlatformCardState>
  >({
    douyin: { ...INITIAL_CARD_STATE },
    xiaohongshu: { ...INITIAL_CARD_STATE },
    bilibili: { ...INITIAL_CARD_STATE },
  })

  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const pollInFlightRef = useRef(false)
  const activeSessionIdRef = useRef('')
  const flowTokenRef = useRef(0)
  const abortControllerRef = useRef<AbortController | null>(null)
  const focusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const xhsSiteRef = useRef<XiaohongshuSiteOption>(xhsSite)
  const authPendingReturnRef = useRef(authPendingReturn)
  const consumeReturnRef = useRef(consumeAuthPendingReturn)

  useEffect(() => {
    xhsSiteRef.current = xhsSite
    authPendingReturnRef.current = authPendingReturn
    consumeReturnRef.current = consumeAuthPendingReturn
  }, [authPendingReturn, consumeAuthPendingReturn, xhsSite])

  const cardRefs = useRef<Record<QRAuthPlatform, HTMLElement | null>>({
    douyin: null,
    xiaohongshu: null,
    bilibili: null,
  })
  const createBtnRefs = useRef<
    Record<QRAuthPlatform, HTMLButtonElement | null>
  >({
    douyin: null,
    xiaohongshu: null,
    bilibili: null,
  })
  const returnBtnRefs = useRef<
    Record<QRAuthPlatform, HTMLButtonElement | null>
  >({
    douyin: null,
    xiaohongshu: null,
    bilibili: null,
  })

  const patchCardState = useCallback(
    (platform: QRAuthPlatform, patch: Partial<PlatformCardState>) => {
      setCardStates((prev) => ({
        ...prev,
        [platform]: {
          ...prev[platform],
          ...patch,
        },
      }))
    },
    [],
  )

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current)
      pollTimerRef.current = null
    }
    pollInFlightRef.current = false
  }, [])

  const abortActiveRequest = useCallback(() => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort()
      abortControllerRef.current = null
    }
  }, [])

  useEffect(() => {
    return () => {
      stopPolling()
      abortActiveRequest()
      if (focusTimerRef.current) {
        clearTimeout(focusTimerRef.current)
        focusTimerRef.current = null
      }
    }
  }, [abortActiveRequest, stopPolling])

  // Smooth 1-second live countdown tick while modal QR is waiting/scanned
  const hasActiveCountdown = Boolean(
    qrModal &&
      (qrModal.phase === 'waiting' || qrModal.phase === 'scanned') &&
      qrModal.expiresAtMs > 0,
  )

  useEffect(() => {
    if (!hasActiveCountdown) return
    const id = setInterval(() => {
      setNowMs(Date.now())
    }, 1000)
    return () => clearInterval(id)
  }, [hasActiveCountdown])

  const highlightAndScrollCard = useCallback((platform: QRAuthPlatform) => {
    cardRefs.current[platform]?.scrollIntoView({
      behavior: 'smooth',
      block: 'nearest',
    })
    setFocusedCard(platform)
    if (focusTimerRef.current) {
      clearTimeout(focusTimerRef.current)
    }
    focusTimerRef.current = setTimeout(() => {
      setFocusedCard(null)
      focusTimerRef.current = null
    }, 2000)
  }, [])

  const fetchPlatformSession = useCallback(
    async (
      platform: QRAuthPlatform,
      options?: { showSpinner?: boolean },
    ): Promise<AuthSessionInfo | null> => {
      if (options?.showSpinner) {
        patchCardState(platform, { refreshing: true })
      }
      try {
        const res = await getAuthSession(platform)
        if (!res.ok) {
          setAuthSessionSnapshot(platform, null)
          patchCardState(platform, {
            sessionError: res.msg || '会话查询失败',
          })
          return null
        }
        setAuthSessionSnapshot(platform, res.data)
        patchCardState(platform, {
          sessionError: '',
          confirmingLogout: false,
        })
        return res.data
      } catch (err) {
        setAuthSessionSnapshot(platform, null)
        patchCardState(platform, {
          sessionError: err instanceof Error ? err.message : '网络请求失败',
        })
        return null
      } finally {
        if (options?.showSpinner) {
          patchCardState(platform, { refreshing: false })
        }
      }
    },
    [patchCardState, setAuthSessionSnapshot],
  )

  const handleRefreshAll = useCallback(async () => {
    setRefreshingAll(true)
    try {
      await Promise.all(
        QR_AUTH_PLATFORMS.map((key) => fetchPlatformSession(key)),
      )
    } finally {
      setRefreshingAll(false)
    }
  }, [fetchPlatformSession])

  const closeQRModal = useCallback(() => {
    flowTokenRef.current += 1
    stopPolling()
    abortActiveRequest()
    activeSessionIdRef.current = ''
    setQrModal(null)
  }, [abortActiveRequest, stopPolling])

  const pollQRStatus = useCallback(
    async (platform: QRAuthPlatform, flowToken: number) => {
      const sessionId = activeSessionIdRef.current
      if (
        !sessionId ||
        pollInFlightRef.current ||
        flowTokenRef.current !== flowToken
      ) {
        return
      }

      pollInFlightRef.current = true
      const def = AUTH_PLATFORM_DEFS[platform]
      const signal = abortControllerRef.current?.signal

      try {
        const res = await pollAuthQRCodeStatus(platform, sessionId, signal)
        if (
          flowTokenRef.current !== flowToken ||
          activeSessionIdRef.current !== sessionId
        ) {
          return
        }

        if (!res.ok) {
          stopPolling()
          setQrModal((prev) =>
            prev && prev.platform === platform
              ? {
                  ...prev,
                  phase: 'expired',
                  expiresAtMs: 0,
                  qrOverlayText: res.msg || '二维码会话已失效',
                  qrStatusText: '点击上方二维码即可重新获取',
                }
              : prev,
          )
          return
        }

        const d = res.data
        const status = d?.status || ''

        if (status === 'waiting') {
          const now = Date.now()
          const serverExpires =
            typeof d.expires_in === 'number' && Number.isFinite(d.expires_in)
              ? Math.max(0, Math.round(d.expires_in))
              : null
          if (serverExpires !== null) {
            setNowMs(now)
          }
          setQrModal((prev) =>
            prev && prev.platform === platform
              ? {
                  ...prev,
                  phase: 'waiting',
                  qrOverlayText: '',
                  qrStatusText: d.message || `请打开${def.appName} 扫一扫登录`,
                  ...(serverExpires !== null
                    ? { expiresAtMs: now + serverExpires * 1000 }
                    : {}),
                }
              : prev,
          )
        } else if (status === 'scanned') {
          const now = Date.now()
          const serverExpires =
            typeof d.expires_in === 'number' && Number.isFinite(d.expires_in)
              ? Math.max(0, Math.round(d.expires_in))
              : null
          if (serverExpires !== null) {
            setNowMs(now)
          }
          setQrModal((prev) =>
            prev && prev.platform === platform
              ? {
                  ...prev,
                  phase: 'scanned',
                  qrOverlayText: '请在手机端点击确认登录',
                  qrStatusText: d.message || '已扫描成功，等待手机端确认...',
                  ...(serverExpires !== null
                    ? { expiresAtMs: now + serverExpires * 1000 }
                    : {}),
                }
              : prev,
          )
        } else if (status === 'confirmed' || Boolean(d?.logged_in)) {
          flowTokenRef.current += 1
          stopPolling()
          abortActiveRequest()
          activeSessionIdRef.current = ''
          setQrModal(null)
          patchCardState(platform, {
            sessionError: '',
            confirmingLogout: false,
          })

          if (d?.session) {
            setAuthSessionSnapshot(platform, d.session)
          } else {
            await fetchPlatformSession(platform)
          }

          const hasPending = Boolean(authPendingReturnRef.current[platform])
          if (hasPending) {
            requestAnimationFrame(() => {
              returnBtnRefs.current[platform]?.focus({ preventScroll: true })
            })
            showToast(`${def.name}登录成功！`, 'success', {
              actionLabel: '返回原工作区并继续操作 →',
              durationMs: 8000,
              onAction: () => consumeReturnRef.current(platform),
            })
          } else {
            showToast(
              `${def.name}扫码登录成功，持久化会话已激活`,
              'success',
            )
          }
        } else if (
          status === 'expired' ||
          status === 'verification_required' ||
          status === 'network_restricted'
        ) {
          const nextPhase: QRStagePhase =
            status === 'verification_required'
              ? 'verification_required'
              : status === 'network_restricted'
                ? 'network_restricted'
                : 'expired'
          stopPolling()
          setQrModal((prev) =>
            prev && prev.platform === platform
              ? {
                  ...prev,
                  phase: nextPhase,
                  expiresAtMs: 0,
                  qrOverlayText:
                    d.message ||
                    (nextPhase === 'expired'
                      ? '二维码已过期'
                      : nextPhase === 'verification_required'
                        ? '触发风控验证，请重新获取'
                        : '目标站点网络受限'),
                  qrStatusText: '点击上方二维码区域即可立即刷新',
                }
              : prev,
          )
        }
      } catch (err) {
        if (isAbortError(err)) return
        // Transient network blip; let next 2200ms poll tick retry
      } finally {
        pollInFlightRef.current = false
      }
    },
    [
      abortActiveRequest,
      fetchPlatformSession,
      patchCardState,
      setAuthSessionSnapshot,
      stopPolling,
    ],
  )

  const startQRFlow = useCallback(
    async (
      platform: QRAuthPlatform,
      overrideSite?: XiaohongshuSiteOption,
    ) => {
      const def = AUTH_PLATFORM_DEFS[platform]
      const flowToken = flowTokenRef.current + 1
      flowTokenRef.current = flowToken

      stopPolling()
      abortActiveRequest()
      const controller = new AbortController()
      abortControllerRef.current = controller
      activeSessionIdRef.current = ''

      patchCardState(platform, { confirmingLogout: false })
      setQrModal({
        platform,
        phase: 'creating',
        sessionId: '',
        qrImgSrc: '',
        qrImgFailed: false,
        qrOverlayText: '',
        totalExpiresSec: 60,
        expiresAtMs: 0,
        qrStatusText: def.usesBrowser
          ? `正在启动本地浏览器获取${def.shortName}二维码...`
          : `正在向${def.name}官方接口申请二维码...`,
      })

      try {
        const effectiveSite = overrideSite ?? xhsSiteRef.current
        const options =
          platform === 'xiaohongshu' ? { site: effectiveSite } : {}
        const res = await createAuthQRCode(
          platform,
          options,
          controller.signal,
        )

        if (flowTokenRef.current !== flowToken) return

        if (!res.ok || !res.data?.session_id) {
          setQrModal((prev) =>
            prev && prev.platform === platform
              ? {
                  ...prev,
                  phase: 'error',
                  qrOverlayText: res.msg || `${def.shortName}二维码创建失败`,
                  qrStatusText: '点击二维码区域重试或检查本地环境',
                }
              : prev,
          )
          showToast(res.msg || `${def.name}二维码创建失败`, 'error')
          return
        }

        const d = res.data
        const imgSrc =
          d.qr_image && String(d.qr_image).startsWith('data:image/')
            ? d.qr_image
            : buildAuthImageUrl(platform, d.session_id)
        const expiresSec = Math.max(15, Number(d.expires_in) || 60)
        const now = Date.now()

        activeSessionIdRef.current = d.session_id
        setNowMs(now)
        setQrModal({
          platform,
          phase: 'waiting',
          sessionId: d.session_id,
          qrImgSrc: imgSrc,
          qrImgFailed: false,
          qrOverlayText: '',
          totalExpiresSec: expiresSec,
          expiresAtMs: now + expiresSec * 1000,
          qrStatusText: `请打开${def.appName} 扫一扫登录`,
        })

        pollTimerRef.current = setInterval(() => {
          void pollQRStatus(platform, flowToken)
        }, POLL_INTERVAL_MS)
      } catch (err) {
        if (isAbortError(err) || flowTokenRef.current !== flowToken) {
          return
        }
        const msg =
          err instanceof Error ? err.message : '创建二维码请求异常'
        setQrModal((prev) =>
          prev && prev.platform === platform
            ? {
                ...prev,
                phase: 'error',
                qrOverlayText: msg,
                qrStatusText: '点击二维码区域重新获取',
              }
            : prev,
        )
        showToast(msg, 'error')
      }
    },
    [abortActiveRequest, patchCardState, pollQRStatus, stopPolling],
  )

  const handleSelectXhsSite = useCallback(
    (nextSite: XiaohongshuSiteOption) => {
      if (nextSite === xhsSiteRef.current) return
      setXhsSite(nextSite)
      xhsSiteRef.current = nextSite
      if (
        qrModal &&
        qrModal.platform === 'xiaohongshu' &&
        qrModal.phase !== 'scanned' &&
        qrModal.phase !== 'creating'
      ) {
        void startQRFlow('xiaohongshu', nextSite)
      }
    },
    [qrModal, startQRFlow],
  )

  const handleLogout = useCallback(
    async (platform: QRAuthPlatform) => {
      const def = AUTH_PLATFORM_DEFS[platform]
      if (qrModal?.platform === platform) {
        closeQRModal()
      }
      patchCardState(platform, {
        loggingOut: true,
        confirmingLogout: false,
      })

      try {
        const res = await logoutAuthSession(platform)
        if (!res.ok) {
          showToast(res.msg || '退出登录失败', 'error')
          return
        }
        patchCardState(platform, {
          sessionError: '',
          cookiesExpanded: false,
        })
        setAuthSessionSnapshot(platform, res.data)
        showToast(`已清除${def.name}登录会话`, 'info')
      } catch (err) {
        showToast(err instanceof Error ? err.message : '退出请求失败', 'error')
      } finally {
        patchCardState(platform, { loggingOut: false })
      }
    },
    [closeQRModal, patchCardState, qrModal?.platform, setAuthSessionSnapshot],
  )

  // Scroll & focus when `authHighlightPlatform` is triggered from another workspace
  useEffect(() => {
    if (!authHighlightPlatform) return
    const cardEl = cardRefs.current[authHighlightPlatform]
    cardEl?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    requestAnimationFrame(() => {
      const target =
        returnBtnRefs.current[authHighlightPlatform] ||
        createBtnRefs.current[authHighlightPlatform]
      target?.focus({ preventScroll: true })
    })
  }, [authHighlightPlatform])

  // Auto-open centered QR Dialog when navigated via `openAuthForPlatform(..., { autoStartQR: true })`
  useEffect(() => {
    if (!authAutoStartPlatform) return
    const target = authAutoStartPlatform
    clearAuthAutoStart()

    const existingSession = authSessions[target]
    const alreadyOpenForTarget = qrModal?.platform === target
    if (!existingSession?.logged_in && !alreadyOpenForTarget) {
      queueMicrotask(() => {
        void startQRFlow(target)
      })
    }
  }, [
    authAutoStartPlatform,
    authSessions,
    clearAuthAutoStart,
    qrModal?.platform,
    startQRFlow,
  ])

  const pendingReturnPlatforms = QR_AUTH_PLATFORMS.filter((key) =>
    Boolean(authPendingReturn[key]),
  )

  // Derived modal telemetry
  const modalDef = qrModal ? AUTH_PLATFORM_DEFS[qrModal.platform] : null
  const modalCreating = qrModal?.phase === 'creating'
  const modalRemainingSec =
    qrModal && qrModal.expiresAtMs > 0
      ? Math.max(0, Math.ceil((qrModal.expiresAtMs - nowMs) / 1000))
      : 0
  const modalLocallyExpired = Boolean(
    qrModal &&
      qrModal.phase === 'waiting' &&
      qrModal.expiresAtMs > 0 &&
      modalRemainingSec <= 0,
  )
  const modalShowRetryOverlay = Boolean(
    qrModal &&
      (qrModal.phase === 'expired' ||
        qrModal.phase === 'verification_required' ||
        qrModal.phase === 'network_restricted' ||
        qrModal.phase === 'error' ||
        qrModal.qrImgFailed ||
        modalLocallyExpired),
  )
  const modalRemainingPercent =
    qrModal && qrModal.totalExpiresSec > 0
      ? Math.max(
          0,
          Math.min(100, (modalRemainingSec / qrModal.totalExpiresSec) * 100),
        )
      : 0
  const modalExpiringSoon = Boolean(
    qrModal &&
      qrModal.phase === 'waiting' &&
      modalRemainingSec > 0 &&
      modalRemainingSec <= 15,
  )

  return (
    <section
      id="panel-auth"
      aria-label="平台扫码登录"
      className="flex flex-col gap-4.5"
    >
      {/* Compact Workspace Summary Bar beneath Sticky WorkspaceHeader */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-[18px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3.25">
        <div className="flex min-w-0 flex-1 basis-[360px] flex-col gap-1.75">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={loggedInCount > 0 ? 'success' : 'neutral'}>
              {loggedInCount > 0 ? (
                <CheckCircle2 className="size-3" />
              ) : (
                <QrCode className="size-3" />
              )}
              <span>已激活 {loggedInCount} / 3 个持久化会话</span>
            </Badge>

            <Badge variant="secondary">
              <ShieldCheck className="size-3 text-[var(--accent-text)]" />
              <span>0600 本地权限隔离 · 不暴露 Cookie 明文</span>
            </Badge>

            {QR_AUTH_PLATFORMS.map((platKey) => {
              const def = AUTH_PLATFORM_DEFS[platKey]
              const active = Boolean(authSessions[platKey]?.logged_in)
              return (
                <button
                  key={platKey}
                  type="button"
                  onClick={() => highlightAndScrollCard(platKey)}
                  title={`定位到${def.name}扫码卡片`}
                  className={cn(
                    'inline-flex cursor-pointer items-center gap-1.5 rounded-full border py-0.5 pr-2.25 pl-1 text-[0.71rem] font-medium transition-all hover:brightness-108',
                    active
                      ? 'border-[var(--success-border)] bg-[var(--success-soft)] text-[var(--success)]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-muted)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]',
                  )}
                >
                  <QRPlatformLogo
                    platform={platKey}
                    size="xs"
                    className="size-4 rounded-[4.5px]"
                  />
                  <span>
                    {def.shortName}
                    {active ? '已就绪' : '未登录'}
                  </span>
                  <span
                    aria-hidden="true"
                    className={cn(
                      'size-1.5 rounded-full',
                      active
                        ? 'bg-[var(--success)]'
                        : 'bg-[var(--text-muted)]/55',
                    )}
                  />
                </button>
              )
            })}
          </div>

          <p className="m-0 text-xs leading-relaxed text-[var(--text-secondary)]">
            哔哩哔哩直连官方原生接口（免无头浏览器），抖音与小红书基于服务端本机无头浏览器
            CDP 扫码；登录态按平台主域严格隔离并在解析与下载工作站中自动复用。
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="subtle"
            size="sm"
            onClick={openCredentialsSettings}
          >
            <KeyRound className="size-3.5" />
            <span>临时 Cookie 覆盖</span>
            <ArrowRight className="size-3.5" />
          </Button>

          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => void handleRefreshAll()}
            disabled={refreshingAll}
          >
            <RefreshCw
              className={cn('size-3.75', refreshingAll && 'animate-spin')}
            />
            <span>刷新全部会话</span>
          </Button>
        </div>
      </div>

      {/* Route-Aware Pending Return Banner */}
      {pendingReturnPlatforms.map((platKey) => {
        const def = AUTH_PLATFORM_DEFS[platKey]
        const pending = authPendingReturn[platKey]
        const targetLabel = formatReturnRouteLabel(pending)
        const isLoggedIn = Boolean(authSessions[platKey]?.logged_in)

        return (
          <Alert
            key={platKey}
            variant={isLoggedIn ? 'success' : 'accent'}
            className="gap-3"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2.5">
              <Badge platform={platKey} className="gap-1.5 pl-1.25">
                <QRPlatformLogo
                  platform={platKey}
                  size="xs"
                  className="size-4 rounded-[4.5px]"
                />
                <span>{def.name}</span>
              </Badge>
              <div className="min-w-0 flex-1">
                <AlertTitle>
                  {isLoggedIn
                    ? `${def.name}登录会话已就绪（来源：${targetLabel}）`
                    : `等待完成${def.name}扫码登录（完成后返回：${targetLabel}）`}
                </AlertTitle>
                <AlertDescription className="mt-0.5">
                  {isLoggedIn
                    ? `新会话已激活，点击右侧按钮即可返回「${targetLabel}」并继续刚才的操作。`
                    : `请点击下方${def.name}卡片呼出扫码弹窗并在手机端确认登录，完成后可一键返回「${targetLabel}」。`}
                </AlertDescription>
              </div>
            </div>
            <Button
              type="button"
              variant={isLoggedIn ? 'primary' : 'secondary'}
              size="sm"
              onClick={() => consumeAuthPendingReturn(platKey)}
            >
              <span>返回原工作区并继续操作 →</span>
            </Button>
          </Alert>
        )
      })}

      {/* 3 Symmetrical Platform Session Cards (`items-start` prevents sibling stretching) */}
      <div className="grid grid-cols-1 items-start gap-4.5 lg:grid-cols-3">
        {QR_AUTH_PLATFORMS.map((platKey) => {
          const def = AUTH_PLATFORM_DEFS[platKey]
          const info = authSessions[platKey]
          const card = cardStates[platKey]
          const loggedIn = !card.sessionError && Boolean(info?.logged_in)
          const browserUnavailable =
            def.usesBrowser && info !== null && info.browser_available === false
          const isHighlighted =
            authHighlightPlatform === platKey || focusedCard === platKey
          const hasPendingReturn = Boolean(authPendingReturn[platKey])

          let badgeVariant: 'neutral' | 'success' | 'warn' = 'neutral'
          let badgeText = '检测中'
          if (card.sessionError) {
            badgeVariant = 'neutral'
            badgeText = '不可用'
          } else if (info === null) {
            badgeVariant = 'neutral'
            badgeText = '检测中'
          } else if (loggedIn) {
            badgeVariant = 'success'
            badgeText = '已登录'
          } else if (browserUnavailable) {
            badgeVariant = 'warn'
            badgeText = '缺少浏览器'
          } else {
            badgeVariant = 'neutral'
            badgeText = '未登录'
          }

          const rawAvatar = info?.user?.avatar
          const proxiedAvatar =
            loggedIn && isSafeHttpUrl(rawAvatar)
              ? buildProxyUrl(rawAvatar, {
                  platform: platKey,
                  mediaType: 'image',
                })
              : ''
          const showAvatar =
            Boolean(proxiedAvatar) && card.avatarFailedUrl !== proxiedAvatar
          const accountNick =
            info?.user?.nickname || info?.user?.user_id || '已认证账号'
          const accountInitial = accountNick.slice(0, 1).toUpperCase()
          const scopes =
            Array.isArray(info?.scopes) && info.scopes.length > 0
              ? info.scopes
              : info?.primary_scope
                ? [info.primary_scope]
                : []
          const cookieNames = Array.isArray(info?.cookie_names)
            ? info.cookie_names
            : []

          return (
            <Card
              key={platKey}
              ref={(el) => {
                cardRefs.current[platKey] = el
              }}
              data-auth-platform={platKey}
              className={cn(
                'relative flex flex-col gap-3.5 overflow-hidden p-5 transition-all duration-200',
                isHighlighted &&
                  'border-[var(--accent-border)] ring-2 ring-[var(--accent-border)]',
              )}
            >
              {/* Top Platform Accent Bar */}
              <span
                aria-hidden="true"
                className={cn(
                  'absolute inset-x-0 top-0 h-[3px]',
                  def.topBarClass,
                )}
              />

              {/* 1. Single-Line Card Header */}
              <div className="flex items-start justify-between gap-2.5">
                <div className="flex min-w-0 items-center gap-3">
                  <QRPlatformLogo platform={platKey} size="lg" />
                  <div className="min-w-0">
                    <h2 className="m-0 truncate text-[1.02rem] leading-tight font-bold text-[var(--text-primary)]">
                      {def.name}
                    </h2>
                    <span className="mt-1 inline-flex items-center gap-1 text-[0.71rem] font-medium text-[var(--text-muted)]">
                      {def.usesBrowser ? (
                        <Monitor className="size-3 shrink-0" />
                      ) : (
                        <Zap className="size-3 shrink-0 text-[#fb7299]" />
                      )}
                      <span className="truncate">{def.authModeLabel}</span>
                    </span>
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  <Badge variant={badgeVariant}>{badgeText}</Badge>
                  <button
                    type="button"
                    onClick={() =>
                      void fetchPlatformSession(platKey, { showSpinner: true })
                    }
                    disabled={card.refreshing}
                    title={`刷新${def.shortName}会话状态`}
                    aria-label={`刷新${def.shortName}会话状态`}
                    className="grid size-6.5 cursor-pointer place-items-center rounded-[7px] border border-transparent text-[var(--text-muted)] transition-colors hover:border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
                  >
                    <RefreshCw
                      className={cn(
                        'size-3.25',
                        card.refreshing && 'animate-spin',
                      )}
                    />
                  </button>
                </div>
              </div>

              {/* 2. Single-Row Capability Tags (uniform height across all 3 cards) */}
              <div className="flex flex-wrap items-center gap-1.5">
                {def.capabilities.map((cap) => (
                  <span
                    key={cap}
                    className="inline-flex items-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[0.69rem] font-medium whitespace-nowrap text-[var(--text-secondary)]"
                  >
                    {cap}
                  </span>
                ))}
              </div>

              {/* 3. Uniform-Height Session Status Surface */}
              <div
                className={cn(
                  'flex min-h-[162px] flex-col justify-between gap-2.5 rounded-[14px] border px-3.5 py-3.25',
                  loggedIn
                    ? 'border-[var(--success-border)]/70 bg-[var(--success-soft)]/35'
                    : browserUnavailable
                      ? 'border-[var(--warning-border)] bg-[var(--warning-soft)]/35'
                      : 'border-dashed border-[var(--border-strong)] bg-[var(--bg-subtle)]',
                )}
              >
                {card.sessionError ? (
                  <div className="flex flex-1 flex-col items-center justify-center gap-2 text-center">
                    <AlertTriangle className="size-5 text-[var(--warning)]" />
                    <p className="m-0 text-xs text-[var(--text-secondary)]">
                      {card.sessionError}
                    </p>
                    <Button
                      type="button"
                      variant="subtle"
                      size="xs"
                      onClick={() =>
                        void fetchPlatformSession(platKey, {
                          showSpinner: true,
                        })
                      }
                    >
                      <RefreshCw className="size-3" />
                      <span>重试查询</span>
                    </Button>
                  </div>
                ) : info === null ? (
                  <div className="flex flex-1 flex-col items-center justify-center gap-2 text-center text-xs text-[var(--text-muted)]">
                    <Loader2 className="size-4.5 animate-spin opacity-70" />
                    <span>正在查询服务端持久化会话...</span>
                  </div>
                ) : loggedIn ? (
                  <div className="flex flex-col gap-2.5">
                    {/* Account Identity Row */}
                    <div className="flex items-center gap-2.5">
                      {showAvatar ? (
                        <img
                          src={proxiedAvatar}
                          alt=""
                          loading="lazy"
                          onError={() =>
                            patchCardState(platKey, {
                              avatarFailedUrl: proxiedAvatar,
                            })
                          }
                          className="size-9.5 shrink-0 rounded-full border border-[var(--border-strong)] bg-[var(--bg-elevated)] object-cover"
                        />
                      ) : (
                        <span className="grid size-9.5 shrink-0 place-items-center rounded-full border border-[var(--success-border)] bg-[var(--success-soft)] text-sm font-bold text-[var(--success)]">
                          {accountInitial}
                        </span>
                      )}

                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[0.88rem] font-bold text-[var(--text-primary)]">
                          {accountNick}
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[0.7rem] text-[var(--text-muted)]">
                          {info.user?.user_id && (
                            <span className="font-mono">
                              ID {info.user.user_id}
                            </span>
                          )}
                          {info.persisted && (
                            <span className="inline-flex items-center gap-0.75 rounded bg-[var(--bg-surface-solid)] px-1.5 py-px text-[0.65rem] font-medium text-[var(--success)]">
                              <ShieldCheck className="size-2.75" />
                              0600 持久化
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Compact Structured Metadata */}
                    <div className="flex flex-col gap-1.5 border-t border-[var(--border-subtle)] pt-2 text-[0.73rem]">
                      {scopes.length > 0 && (
                        <div className="flex flex-wrap items-center justify-between gap-1.5">
                          <span className="text-[var(--text-muted)]">
                            隔离生效域
                          </span>
                          <div className="flex flex-wrap justify-end gap-1">
                            {scopes.map((sc) => (
                              <code
                                key={sc}
                                className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface-solid)] px-1.5 py-px text-[0.68rem] text-[var(--text-primary)]"
                              >
                                {sc}
                              </code>
                            ))}
                          </div>
                        </div>
                      )}

                      {info.updated_at && (
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[var(--text-muted)]">
                            更新时间
                          </span>
                          <span className="font-mono text-[0.7rem] text-[var(--text-secondary)]">
                            {info.updated_at}
                          </span>
                        </div>
                      )}

                      {cookieNames.length > 0 && (
                        <div className="flex flex-col gap-1.5">
                          <button
                            type="button"
                            onClick={() =>
                              patchCardState(platKey, {
                                cookiesExpanded: !card.cookiesExpanded,
                              })
                            }
                            aria-expanded={card.cookiesExpanded}
                            className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md py-0.5 text-left text-[0.72rem] text-[var(--text-muted)] transition-colors hover:text-[var(--text-primary)]"
                          >
                            <span>已托管凭证项</span>
                            <span className="inline-flex items-center gap-1 font-medium text-[var(--text-secondary)]">
                              <span className="tabular-nums">
                                {cookieNames.length} 项（已脱敏）
                              </span>
                              <ChevronDown
                                className={cn(
                                  'size-3.5 transition-transform duration-150',
                                  card.cookiesExpanded && 'rotate-180',
                                )}
                              />
                            </span>
                          </button>

                          {card.cookiesExpanded && (
                            <div className="flex flex-wrap gap-1 rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-surface-solid)] p-2">
                              {cookieNames.map((name) => (
                                <code
                                  key={name}
                                  className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[0.67rem] text-[var(--text-secondary)]"
                                >
                                  {name}
                                </code>
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                ) : browserUnavailable ? (
                  <div className="flex flex-1 flex-col justify-center gap-2.5">
                    <div className="flex items-start gap-2 text-xs leading-relaxed text-[var(--text-secondary)]">
                      <AlertTriangle className="mt-0.5 size-4 shrink-0 text-[var(--warning)]" />
                      <span>
                        未在服务端本机检测到 Chrome / Edge / Chromium，暂无法发起本地
                        CDP 扫码。
                      </span>
                    </div>
                    <Button
                      type="button"
                      variant="subtle"
                      size="xs"
                      className="self-start"
                      onClick={openCredentialsSettings}
                    >
                      <KeyRound className="size-3.25" />
                      <span>改用临时 Cookie 覆盖</span>
                      <ArrowRight className="size-3" />
                    </Button>
                  </div>
                ) : (
                  <div className="flex flex-1 flex-col items-center justify-center gap-2 text-center">
                    <span className="grid size-9.5 place-items-center rounded-[11px] border border-[var(--border-subtle)] bg-[var(--bg-surface-solid)] text-[var(--text-muted)]">
                      <Smartphone className="size-4.25" />
                    </span>
                    <div className="flex flex-col gap-0.75">
                      <span className="text-[0.82rem] font-semibold text-[var(--text-primary)]">
                        暂无已激活会话
                      </span>
                      <p className="m-0 max-w-[250px] text-[0.73rem] leading-relaxed text-[var(--text-muted)]">
                        {def.idleHint}
                      </p>
                    </div>
                  </div>
                )}
              </div>

              {/* 4. Context-Aware Card Footer Actions */}
              <div className="flex flex-wrap items-center gap-2">
                {loggedIn && hasPendingReturn && (
                  <Button
                    ref={(el) => {
                      returnBtnRefs.current[platKey] = el
                    }}
                    type="button"
                    variant="primary"
                    className="w-full"
                    onClick={() => consumeAuthPendingReturn(platKey)}
                  >
                    <span>返回原工作区并继续操作 →</span>
                  </Button>
                )}

                {loggedIn ? (
                  card.confirmingLogout ? (
                    <div className="flex w-full items-center justify-between gap-2 rounded-[10px] border border-[var(--danger-border)] bg-[var(--danger-soft)]/50 px-2.5 py-1.25">
                      <span className="text-xs font-semibold text-[var(--danger)]">
                        确认清除{def.shortName}会话？
                      </span>
                      <div className="flex items-center gap-1.5">
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          onClick={() =>
                            patchCardState(platKey, {
                              confirmingLogout: false,
                            })
                          }
                          disabled={card.loggingOut}
                        >
                          取消
                        </Button>
                        <Button
                          type="button"
                          variant="destructive"
                          size="xs"
                          onClick={() => void handleLogout(platKey)}
                          disabled={card.loggingOut}
                        >
                          {card.loggingOut ? '清除中...' : '确认清除'}
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <Button
                        ref={(el) => {
                          createBtnRefs.current[platKey] = el
                        }}
                        type="button"
                        variant="secondary"
                        className="flex-1"
                        onClick={() => void startQRFlow(platKey)}
                        disabled={card.loggingOut || browserUnavailable}
                      >
                        <QrCode className="size-3.75" />
                        <span>重新扫码</span>
                      </Button>

                      <Button
                        type="button"
                        variant="destructive-ghost"
                        onClick={() =>
                          patchCardState(platKey, {
                            confirmingLogout: true,
                          })
                        }
                        disabled={card.loggingOut}
                      >
                        <LogOut className="size-3.75" />
                        <span>退出会话</span>
                      </Button>
                    </>
                  )
                ) : (
                  <Button
                    ref={(el) => {
                      createBtnRefs.current[platKey] = el
                    }}
                    type="button"
                    variant="primary"
                    className="w-full"
                    onClick={() => void startQRFlow(platKey)}
                    disabled={card.loggingOut || browserUnavailable}
                  >
                    <QrCode className="size-4" />
                    <span>{def.createButtonLabel}</span>
                  </Button>
                )}
              </div>
            </Card>
          )
        })}
      </div>

      {/* Unified Centered QR Login Dialog (identical position & zero card layout shift) */}
      <Dialog
        open={qrModal !== null}
        onOpenChange={(open) => {
          if (!open) {
            closeQRModal()
          }
        }}
      >
        <DialogContent className="gap-0 overflow-hidden p-0 sm:max-w-[404px]">
          {qrModal && modalDef && (
            <>
              {/* Platform Top Accent Bar */}
              <span
                aria-hidden="true"
                className={cn(
                  'block h-[3px] w-full',
                  modalDef.topBarClass,
                )}
              />

              <DialogHeader className="border-b border-[var(--border-subtle)] px-5 py-4 pr-12">
                <div className="flex items-center gap-3">
                  <QRPlatformLogo platform={qrModal.platform} size="md" />
                  <div className="min-w-0">
                    <DialogTitle className="text-[1.02rem] leading-tight">
                      {modalDef.name} · 扫码登录
                    </DialogTitle>
                    <DialogDescription className="mt-1 inline-flex items-center gap-1 text-[0.72rem]">
                      {modalDef.usesBrowser ? (
                        <Monitor className="size-3 shrink-0" />
                      ) : (
                        <Zap className="size-3 shrink-0 text-[#fb7299]" />
                      )}
                      <span>{modalDef.authModeLabel}</span>
                    </DialogDescription>
                  </div>
                </div>
              </DialogHeader>

              <div className="flex flex-col items-center gap-3.5 px-5 py-4.5">
                {/* Xiaohongshu Target Site Switcher inside Dialog */}
                {qrModal.platform === 'xiaohongshu' && (
                  <div className="flex w-full items-center justify-between gap-2 rounded-[11px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-1.75">
                    <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-[var(--text-muted)]">
                      <Globe className="size-3.5" />
                      <span>目标站点</span>
                    </span>
                    <div
                      role="radiogroup"
                      aria-label="小红书扫码目标站点"
                      className="inline-flex items-center gap-0.5 rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-surface-solid)] p-0.5"
                    >
                      {XHS_SITE_OPTIONS.map((opt) => {
                        const selected = xhsSite === opt.value
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            role="radio"
                            aria-checked={selected}
                            title={opt.title}
                            disabled={
                              modalCreating || qrModal.phase === 'scanned'
                            }
                            onClick={() => handleSelectXhsSite(opt.value)}
                            className={cn(
                              'cursor-pointer rounded-[6px] px-2.5 py-0.5 text-[0.72rem] font-semibold transition-all disabled:cursor-not-allowed disabled:opacity-55',
                              selected
                                ? 'bg-[#ff2442] text-white shadow-xs'
                                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                            )}
                          >
                            {opt.label}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )}

                {/* Status Telemetry Bar */}
                <div className="flex w-full items-center justify-between gap-2 px-0.5">
                  <span
                    className={cn(
                      'inline-flex items-center gap-1.5 text-xs font-semibold',
                      qrModal.phase === 'scanned'
                        ? 'text-[var(--success)]'
                        : modalShowRetryOverlay || modalExpiringSoon
                          ? 'text-[var(--warning)]'
                          : 'text-[var(--text-secondary)]',
                    )}
                  >
                    {modalCreating ? (
                      <>
                        <Loader2 className="size-3.5 animate-spin text-[var(--accent-text)]" />
                        <span>正在生成二维码</span>
                      </>
                    ) : qrModal.phase === 'scanned' ? (
                      <>
                        <CheckCircle2 className="size-3.5" />
                        <span>已扫码 · 等待手机端确认</span>
                      </>
                    ) : modalShowRetryOverlay ? (
                      <>
                        <AlertTriangle className="size-3.5" />
                        <span>二维码需重新获取</span>
                      </>
                    ) : (
                      <>
                        <Clock className="size-3.5" />
                        <span className="tabular-nums">
                          有效期剩余 {modalRemainingSec}s
                        </span>
                      </>
                    )}
                  </span>

                  <span className="text-[0.71rem] text-[var(--text-muted)]">
                    0600 主域隔离持久化
                  </span>
                </div>

                {/* Centered Scan-Safe QR Frame with Viewfinder Corners */}
                <div className="relative p-2">
                  <span
                    aria-hidden="true"
                    className={cn(
                      'pointer-events-none absolute top-0 left-0 size-4.5 rounded-tl-[11px] border-t-2 border-l-2 transition-colors',
                      qrModal.phase === 'scanned'
                        ? 'border-[var(--success)]'
                        : modalDef.cornerAccentClass,
                    )}
                  />
                  <span
                    aria-hidden="true"
                    className={cn(
                      'pointer-events-none absolute top-0 right-0 size-4.5 rounded-tr-[11px] border-t-2 border-r-2 transition-colors',
                      qrModal.phase === 'scanned'
                        ? 'border-[var(--success)]'
                        : modalDef.cornerAccentClass,
                    )}
                  />
                  <span
                    aria-hidden="true"
                    className={cn(
                      'pointer-events-none absolute bottom-0 left-0 size-4.5 rounded-bl-[11px] border-b-2 border-l-2 transition-colors',
                      qrModal.phase === 'scanned'
                        ? 'border-[var(--success)]'
                        : modalDef.cornerAccentClass,
                    )}
                  />
                  <span
                    aria-hidden="true"
                    className={cn(
                      'pointer-events-none absolute right-0 bottom-0 size-4.5 rounded-br-[11px] border-r-2 border-b-2 transition-colors',
                      qrModal.phase === 'scanned'
                        ? 'border-[var(--success)]'
                        : modalDef.cornerAccentClass,
                    )}
                  />

                  <div className="relative size-[220px] overflow-hidden rounded-[15px] bg-white p-3 shadow-[0_14px_34px_-14px_rgba(0,0,0,0.45)]">
                    {modalCreating ? (
                      <div className="flex size-full flex-col items-center justify-center gap-2.5 rounded-[10px] bg-slate-50 px-3 text-center">
                        <Loader2 className="size-7.5 animate-spin text-indigo-500" />
                        <span className="text-xs leading-snug font-medium text-slate-600">
                          {modalDef.usesBrowser
                            ? '启动本地浏览器抓取中...'
                            : '申请官方登录二维码中...'}
                        </span>
                      </div>
                    ) : qrModal.qrImgSrc && !qrModal.qrImgFailed ? (
                      <img
                        src={qrModal.qrImgSrc}
                        alt={`${modalDef.name}扫码登录二维码`}
                        onError={() =>
                          setQrModal((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  qrImgFailed: true,
                                  qrOverlayText: '二维码图片加载失败',
                                  qrStatusText: '点击上方二维码重试',
                                }
                              : prev,
                          )
                        }
                        className={cn(
                          'block size-full object-contain transition-opacity duration-200',
                          (qrModal.phase === 'scanned' ||
                            modalShowRetryOverlay) &&
                            'opacity-25',
                        )}
                      />
                    ) : (
                      <div className="grid size-full place-items-center rounded-[10px] bg-slate-100 text-xs text-slate-500">
                        暂无二维码图像
                      </div>
                    )}

                    {/* Scanned Confirmation Overlay */}
                    {qrModal.phase === 'scanned' && (
                      <div className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 bg-emerald-950/78 p-3.5 text-center text-white backdrop-blur-[2px]">
                        <CheckCircle2 className="size-8.5 text-emerald-400" />
                        <span className="text-sm font-bold">扫描成功</span>
                        <span className="text-xs text-emerald-100">
                          {qrModal.qrOverlayText || '请在手机端点击确认登录'}
                        </span>
                      </div>
                    )}

                    {/* Click-to-Refresh Overlay */}
                    {!modalCreating &&
                      qrModal.phase !== 'scanned' &&
                      modalShowRetryOverlay && (
                        <button
                          type="button"
                          onClick={() => void startQRFlow(qrModal.platform)}
                          className="absolute inset-0 flex cursor-pointer flex-col items-center justify-center gap-2 bg-slate-950/80 p-4 text-center text-white backdrop-blur-[2px] transition-colors hover:bg-slate-950/88"
                        >
                          <span className="grid size-10.5 place-items-center rounded-full bg-white/14">
                            <RefreshCw className="size-4.5 text-white" />
                          </span>
                          <span className="text-xs leading-snug font-semibold">
                            {qrModal.qrOverlayText || '二维码已过期'}
                          </span>
                          <span className="rounded-full bg-white px-3 py-0.5 text-[0.72rem] font-bold text-slate-900">
                            点击重新获取
                          </span>
                        </button>
                      )}
                  </div>
                </div>

                {/* Smooth Lifetime Progress Bar + App Scan Instruction */}
                <div className="flex w-full flex-col items-center gap-2">
                  {(qrModal.phase === 'waiting' ||
                    qrModal.phase === 'scanned') &&
                    qrModal.expiresAtMs > 0 && (
                      <div className="h-1.5 w-full max-w-[236px] overflow-hidden rounded-full bg-[var(--border-subtle)]">
                        <div
                          className={cn(
                            'h-full rounded-full transition-[width] duration-1000 ease-linear',
                            qrModal.phase === 'scanned'
                              ? 'bg-[var(--success)]'
                              : modalExpiringSoon
                                ? 'bg-[var(--warning)]'
                                : modalDef.progressBarClass,
                          )}
                          style={{ width: `${modalRemainingPercent}%` }}
                        />
                      </div>
                    )}

                  <p className="m-0 inline-flex items-center justify-center gap-1.5 text-center text-[0.8rem] text-[var(--text-secondary)]">
                    <QRPlatformLogo
                      platform={qrModal.platform}
                      size="xs"
                      className="size-4 shrink-0 rounded-[4.5px]"
                    />
                    <span>
                      {qrModal.qrStatusText ||
                        `请打开${modalDef.appName} 扫一扫登录`}
                    </span>
                  </p>
                </div>
              </div>

              <DialogFooter className="flex-row items-center justify-end gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-5 py-3">
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => void startQRFlow(qrModal.platform)}
                  disabled={modalCreating}
                >
                  <RefreshCw
                    className={cn(
                      'size-3.5',
                      modalCreating && 'animate-spin',
                    )}
                  />
                  <span>{modalCreating ? '获取中...' : '刷新二维码'}</span>
                </Button>

                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={closeQRModal}
                >
                  关闭
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </section>
  )
}

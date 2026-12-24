import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  Clock,
  Cookie,
  Globe,
  Info,
  Loader2,
  LogOut,
  Monitor,
  QrCode,
  RefreshCw,
  Trash2,
  Zap,
} from 'lucide-react'

import { PlatformLogo } from '@/components/icons/platform-logos'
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
  getAuthCardByQRPlatform,
  getCardCookieSummary,
  getConfiguredCredentialPlatforms,
  NO_COOKIE_PLATFORM_LABELS,
  PLATFORM_AUTH_CARD_BY_ID,
  PLATFORM_COOKIE_GUIDES,
  PRIMARY_AUTH_CARDS,
  SECONDARY_AUTH_CARDS,
  type PlatformAuthCardDefinition,
} from '@/lib/platform-cookies'
import {
  legacyTabToRoute,
  QR_AUTH_PLATFORMS,
  showToast,
} from '@/lib/platforms'
import type {
  AuthReturnContext,
  AuthSessionInfo,
  CookiePlatformKey,
  CookiePlatformTabKey,
  PlatformCookieMap,
  QRAuthPlatform,
  StudioRoute,
} from '@/lib/types'
import { cn } from '@/lib/utils'

import { PlatformCookieDialog } from './PlatformCookieDialog'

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
  return '平台登录与 Cookie'
}

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError'
}

interface QRCardState {
  refreshing: boolean
  loggingOut: boolean
  confirmingLogout: boolean
  cookiesExpanded: boolean
  sessionError: string
  avatarFailedUrl: string
}

const INITIAL_QR_CARD_STATE: QRCardState = {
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

interface CookieDialogTarget {
  cardId: CookiePlatformTabKey
  scope?: CookiePlatformKey | null
}

export function WebQRAuthPanel() {
  const {
    credentials,
    authSessions,
    loggedInCount,
    authHighlightPlatform,
    authAutoStartPlatform,
    authPendingReturn,
    credentialsFocusPlatform,
    clearCredentialsFocusPlatform,
    savePlatformCredentials,
    setAuthSessionSnapshot,
    consumeAuthPendingReturn,
    clearAuthAutoStart,
  } = useApp()

  const [xhsSite, setXhsSite] = useState<XiaohongshuSiteOption>('auto')
  const [refreshingAll, setRefreshingAll] = useState(false)
  const [focusedCardId, setFocusedCardId] =
    useState<CookiePlatformTabKey | null>(null)
  const [nowMs, setNowMs] = useState<number>(() => Date.now())
  const [qrModal, setQrModal] = useState<ActiveQRModalState | null>(null)
  const [cookieDialogTarget, setCookieDialogTarget] =
    useState<CookieDialogTarget | null>(null)
  const [showSecondaryCards, setShowSecondaryCards] = useState<boolean>(() =>
    SECONDARY_AUTH_CARDS.some((card) =>
      card.cookieScopes.some((s) =>
        Boolean(credentials.platformCookies[s]?.trim()),
      ),
    ),
  )

  // Dynamically keyed by QR platform ID so adding future QR platforms requires zero map boilerplate
  const [qrCardStates, setQrCardStates] = useState<
    Partial<Record<QRAuthPlatform, QRCardState>>
  >({})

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

  const cardRefs = useRef<Partial<Record<CookiePlatformTabKey, HTMLElement | null>>>({})
  const createBtnRefs = useRef<Partial<Record<QRAuthPlatform, HTMLButtonElement | null>>>({})
  const returnBtnRefs = useRef<Partial<Record<QRAuthPlatform, HTMLButtonElement | null>>>({})

  const getQRCardState = useCallback(
    (platform: QRAuthPlatform): QRCardState =>
      qrCardStates[platform] || INITIAL_QR_CARD_STATE,
    [qrCardStates],
  )

  const patchQRCardState = useCallback(
    (platform: QRAuthPlatform, patch: Partial<QRCardState>) => {
      setQrCardStates((prev) => ({
        ...prev,
        [platform]: {
          ...(prev[platform] || INITIAL_QR_CARD_STATE),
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

  const highlightAndScrollCard = useCallback((cardId: CookiePlatformTabKey) => {
    const def = PLATFORM_AUTH_CARD_BY_ID[cardId]
    if (def?.group === 'secondary') {
      setShowSecondaryCards(true)
    }
    requestAnimationFrame(() => {
      cardRefs.current[cardId]?.scrollIntoView({
        behavior: 'smooth',
        block: 'nearest',
      })
    })
    setFocusedCardId(cardId)
    if (focusTimerRef.current) {
      clearTimeout(focusTimerRef.current)
    }
    focusTimerRef.current = setTimeout(() => {
      setFocusedCardId(null)
      focusTimerRef.current = null
    }, 2000)
  }, [])

  const fetchPlatformSession = useCallback(
    async (
      platform: QRAuthPlatform,
      options?: { showSpinner?: boolean },
    ): Promise<AuthSessionInfo | null> => {
      if (options?.showSpinner) {
        patchQRCardState(platform, { refreshing: true })
      }
      try {
        const res = await getAuthSession(platform)
        if (!res.ok) {
          setAuthSessionSnapshot(platform, null)
          patchQRCardState(platform, {
            sessionError: res.msg || '会话查询失败',
          })
          return null
        }
        setAuthSessionSnapshot(platform, res.data)
        patchQRCardState(platform, {
          sessionError: '',
          confirmingLogout: false,
        })
        return res.data
      } catch (err) {
        setAuthSessionSnapshot(platform, null)
        patchQRCardState(platform, {
          sessionError: err instanceof Error ? err.message : '网络请求失败',
        })
        return null
      } finally {
        if (options?.showSpinner) {
          patchQRCardState(platform, { refreshing: false })
        }
      }
    },
    [patchQRCardState, setAuthSessionSnapshot],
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
      const cardDef = getAuthCardByQRPlatform(platform)
      const qrCap = cardDef?.qrAuth
      const appName = qrCap?.appName || cardDef?.label || platform
      const platLabel = cardDef?.label || platform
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
                  qrStatusText: d.message || `请打开${appName} 扫一扫登录`,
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
          patchQRCardState(platform, {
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
            showToast(`${platLabel}登录成功！`, 'success', {
              actionLabel: '返回原工作区并继续操作 →',
              durationMs: 8000,
              onAction: () => consumeReturnRef.current(platform),
            })
          } else {
            showToast(`${platLabel}扫码登录成功，持久化会话已激活`, 'success')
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
      patchQRCardState,
      setAuthSessionSnapshot,
      stopPolling,
    ],
  )

  const startQRFlow = useCallback(
    async (
      platform: QRAuthPlatform,
      overrideSite?: XiaohongshuSiteOption,
    ) => {
      const cardDef = getAuthCardByQRPlatform(platform)
      const qrCap = cardDef?.qrAuth
      if (!cardDef || !qrCap) return

      const flowToken = flowTokenRef.current + 1
      flowTokenRef.current = flowToken

      stopPolling()
      abortActiveRequest()
      const controller = new AbortController()
      abortControllerRef.current = controller
      activeSessionIdRef.current = ''

      patchQRCardState(platform, { confirmingLogout: false })
      setQrModal({
        platform,
        phase: 'creating',
        sessionId: '',
        qrImgSrc: '',
        qrImgFailed: false,
        qrOverlayText: '',
        totalExpiresSec: 60,
        expiresAtMs: 0,
        qrStatusText: qrCap.usesBrowser
          ? `正在启动本地浏览器获取${cardDef.shortLabel}二维码...`
          : `正在向${cardDef.label}官方接口申请二维码...`,
      })

      try {
        const effectiveSite = overrideSite ?? xhsSiteRef.current
        const options = qrCap.supportsSiteSwitch ? { site: effectiveSite } : {}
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
                  qrOverlayText: res.msg || `${cardDef.shortLabel}二维码创建失败`,
                  qrStatusText: '点击二维码区域重试或改用临时 Cookie',
                }
              : prev,
          )
          showToast(res.msg || `${cardDef.label}二维码创建失败`, 'error')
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
          qrStatusText: `请打开${qrCap.appName} 扫一扫登录`,
        })

        pollTimerRef.current = setInterval(() => {
          void pollQRStatus(platform, flowToken)
        }, POLL_INTERVAL_MS)
      } catch (err) {
        if (isAbortError(err) || flowTokenRef.current !== flowToken) {
          return
        }
        const msg = err instanceof Error ? err.message : '创建二维码请求异常'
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
    [abortActiveRequest, patchQRCardState, pollQRStatus, stopPolling],
  )

  const handleSelectXhsSite = useCallback(
    (nextSite: XiaohongshuSiteOption) => {
      if (nextSite === xhsSiteRef.current) return
      setXhsSite(nextSite)
      xhsSiteRef.current = nextSite
      if (
        qrModal &&
        getAuthCardByQRPlatform(qrModal.platform)?.qrAuth?.supportsSiteSwitch &&
        qrModal.phase !== 'scanned' &&
        qrModal.phase !== 'creating'
      ) {
        void startQRFlow(qrModal.platform, nextSite)
      }
    },
    [qrModal, startQRFlow],
  )

  const handleLogout = useCallback(
    async (platform: QRAuthPlatform) => {
      const cardDef = getAuthCardByQRPlatform(platform)
      if (qrModal?.platform === platform) {
        closeQRModal()
      }
      patchQRCardState(platform, {
        loggingOut: true,
        confirmingLogout: false,
      })

      try {
        const res = await logoutAuthSession(platform)
        if (!res.ok) {
          showToast(res.msg || '退出登录失败', 'error')
          return
        }
        patchQRCardState(platform, {
          sessionError: '',
          cookiesExpanded: false,
        })
        setAuthSessionSnapshot(platform, res.data)
        showToast(`已清除${cardDef?.label || platform}登录会话`, 'info')
      } catch (err) {
        showToast(err instanceof Error ? err.message : '退出请求失败', 'error')
      } finally {
        patchQRCardState(platform, { loggingOut: false })
      }
    },
    [closeQRModal, patchQRCardState, qrModal?.platform, setAuthSessionSnapshot],
  )

  const handleClearCardCookies = useCallback(
    (card: PlatformAuthCardDefinition) => {
      const nextCookies: PlatformCookieMap = { ...credentials.platformCookies }
      for (const scope of card.cookieScopes) {
        delete nextCookies[scope]
      }
      const nextToken = card.supportsTokenSupplement
        ? ''
        : credentials.tokenSupplement
      savePlatformCredentials(
        {
          platformCookies: nextCookies,
          tokenSupplement: nextToken,
        },
        `已清除 ${card.label} 临时凭证`,
      )
    },
    [credentials.platformCookies, credentials.tokenSupplement, savePlatformCredentials],
  )

  const handleClearAllTemporaryCookies = useCallback(() => {
    savePlatformCredentials(
      { platformCookies: {}, tokenSupplement: '' },
      '已清空当前标签页全部临时 Cookie 与令牌',
    )
  }, [savePlatformCredentials])

  const openCookieDialogForCard = useCallback(
    (cardId: CookiePlatformTabKey, scope?: CookiePlatformKey | null) => {
      clearCredentialsFocusPlatform()
      setCookieDialogTarget({ cardId, scope })
    },
    [clearCredentialsFocusPlatform],
  )

  const closeCookieDialog = useCallback(() => {
    setCookieDialogTarget(null)
    clearCredentialsFocusPlatform()
  }, [clearCredentialsFocusPlatform])

  // Scroll & focus when `authHighlightPlatform` is triggered from another workspace
  useEffect(() => {
    if (!authHighlightPlatform) return
    const cardDef = getAuthCardByQRPlatform(authHighlightPlatform)
    if (!cardDef) return
    const cardEl = cardRefs.current[cardDef.id]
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

  const configuredCookiePlatforms = useMemo(
    () => getConfiguredCredentialPlatforms(credentials),
    [credentials],
  )

  const secondaryConfiguredCount = useMemo(
    () =>
      SECONDARY_AUTH_CARDS.filter(
        (card) => getCardCookieSummary(card, credentials).hasAny,
      ).length,
    [credentials],
  )

  // Derive open cookie modal cleanly when deep-linked via `openCredentialsSettings(platform)` (no setState in effect)
  const activeCookieModalCard: PlatformAuthCardDefinition | null =
    cookieDialogTarget
      ? PLATFORM_AUTH_CARD_BY_ID[cookieDialogTarget.cardId]
      : credentialsFocusPlatform
        ? PLATFORM_AUTH_CARD_BY_ID[
            PLATFORM_COOKIE_GUIDES[credentialsFocusPlatform].tabKey
          ]
        : null
  const activeCookieModalScope: CookiePlatformKey | null | undefined =
    cookieDialogTarget ? cookieDialogTarget.scope : credentialsFocusPlatform

  const secondaryExpanded =
    showSecondaryCards ||
    Boolean(
      credentialsFocusPlatform &&
        PLATFORM_COOKIE_GUIDES[credentialsFocusPlatform].group === 'secondary',
    )

  const pendingReturnPlatforms = QR_AUTH_PLATFORMS.filter((key) =>
    Boolean(authPendingReturn[key]),
  )

  // Derived QR modal telemetry
  const modalCardDef = qrModal
    ? getAuthCardByQRPlatform(qrModal.platform) || null
    : null
  const modalQrCap = modalCardDef?.qrAuth || null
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

  const renderUnifiedPlatformCard = (card: PlatformAuthCardDefinition) => {
    const qrCap = card.qrAuth
    const qrPlat = qrCap?.authPlatform
    const info = qrPlat ? authSessions[qrPlat] : null
    const qrState = qrPlat ? getQRCardState(qrPlat) : INITIAL_QR_CARD_STATE
    const loggedIn = Boolean(
      qrPlat && !qrState.sessionError && info?.logged_in,
    )
    const browserUnavailable = Boolean(
      qrCap?.usesBrowser && info !== null && info.browser_available === false,
    )
    const hasPendingReturn = Boolean(qrPlat && authPendingReturn[qrPlat])

    const cookieSummary = getCardCookieSummary(card, credentials)
    const primaryGuide = PLATFORM_COOKIE_GUIDES[card.cookieScopes[0]]

    const isHighlighted =
      (qrPlat !== undefined && authHighlightPlatform === qrPlat) ||
      focusedCardId === card.id

    // Unified top-right status badge reflecting both QR login and temporary Cookie override
    let badgeVariant: 'neutral' | 'success' | 'warn' | 'accent' = 'neutral'
    let badgeText = qrCap ? '未登录' : '默认免填'
    if (cookieSummary.hasAny) {
      if (cookieSummary.status === 'warning') {
        badgeVariant = 'warn'
        badgeText = '字段待补全'
      } else if (loggedIn) {
        badgeVariant = 'accent'
        badgeText = '临时覆盖中'
      } else {
        badgeVariant = 'success'
        badgeText = 'Cookie 已生效'
      }
    } else if (qrCap) {
      if (qrState.sessionError) {
        badgeVariant = 'neutral'
        badgeText = '不可用'
      } else if (info === null) {
        badgeVariant = 'neutral'
        badgeText = '检测中'
      } else if (loggedIn) {
        badgeVariant = 'success'
        badgeText = '扫码已登录'
      } else if (browserUnavailable) {
        badgeVariant = 'warn'
        badgeText = '仅支持 Cookie'
      }
    }

    const rawAvatar = info?.user?.avatar
    const proxiedAvatar =
      loggedIn && qrPlat && isSafeHttpUrl(rawAvatar)
        ? buildProxyUrl(rawAvatar, {
            platform: qrPlat,
            mediaType: 'image',
          })
        : ''
    const showAvatar =
      Boolean(proxiedAvatar) && qrState.avatarFailedUrl !== proxiedAvatar
    const accountNick =
      info?.user?.nickname || info?.user?.user_id || '已认证账号'
    const accountInitial = accountNick.slice(0, 1).toUpperCase()
    const scopes =
      Array.isArray(info?.scopes) && info.scopes.length > 0
        ? info.scopes
        : info?.primary_scope
          ? [info.primary_scope]
          : []
    const qrCookieNames = Array.isArray(info?.cookie_names)
      ? info.cookie_names
      : []

    return (
      <Card
        key={card.id}
        ref={(el) => {
          cardRefs.current[card.id] = el
        }}
        data-auth-platform={card.id}
        className={cn(
          'relative flex flex-col gap-3.5 overflow-hidden p-5 transition-all duration-200',
          isHighlighted &&
            'border-[var(--accent-border)] ring-2 ring-[var(--accent-border)]',
        )}
      >
        {/* Top Platform Brand Accent Bar */}
        <span
          aria-hidden="true"
          className={cn('absolute inset-x-0 top-0 h-[3px]', card.topBarClass)}
        />

        {/* 1. Card Header with Real Brand Logo */}
        <div className="flex items-start justify-between gap-2.5">
          <div className="flex min-w-0 items-center gap-3">
            <PlatformLogo platform={card.id} size="lg" />
            <div className="min-w-0">
              <h2 className="m-0 truncate text-[1rem] leading-tight font-bold text-[var(--text-primary)]">
                {card.label}
              </h2>
              <span className="mt-1 inline-flex items-center gap-1 text-[0.71rem] font-medium text-[var(--text-muted)]">
                {qrCap ? (
                  qrCap.usesBrowser ? (
                    <Monitor className="size-3 shrink-0" />
                  ) : (
                    <Zap className="size-3 shrink-0 text-[#fb7299]" />
                  )
                ) : (
                  <Cookie className="size-3 shrink-0 text-[var(--accent-text)]" />
                )}
                <span className="truncate">
                  {qrCap
                    ? `${qrCap.authModeLabel} · 支持 Cookie`
                    : card.supportsTokenSupplement
                      ? '补充令牌 / 临时 Cookie'
                      : '临时 Cookie 凭证'}
                </span>
              </span>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <Badge variant={badgeVariant}>{badgeText}</Badge>
            {qrPlat && (
              <button
                type="button"
                onClick={() =>
                  void fetchPlatformSession(qrPlat, { showSpinner: true })
                }
                disabled={qrState.refreshing}
                title={`刷新${card.shortLabel}扫码会话状态`}
                aria-label={`刷新${card.shortLabel}扫码会话状态`}
                className="grid size-6.5 cursor-pointer place-items-center rounded-[7px] border border-transparent text-[var(--text-muted)] transition-colors hover:border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-50"
              >
                <RefreshCw
                  className={cn(
                    'size-3.25',
                    qrState.refreshing && 'animate-spin',
                  )}
                />
              </button>
            )}
          </div>
        </div>

        {/* 2. Capability Tags */}
        <div className="flex flex-wrap items-center gap-1.5">
          {card.capabilities.map((cap) => (
            <span
              key={cap}
              className="inline-flex items-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[0.69rem] font-medium whitespace-nowrap text-[var(--text-secondary)]"
            >
              {cap}
            </span>
          ))}
        </div>

        {/* 3. Unified Session / Temporary Cookie Status Body */}
        <div
          className={cn(
            'flex min-h-[158px] flex-col justify-between gap-2.5 rounded-[14px] border px-3.5 py-3',
            cookieSummary.hasAny && cookieSummary.status === 'warning'
              ? 'border-[var(--warning-border)] bg-[var(--warning-soft)]/30'
              : loggedIn || cookieSummary.hasAny
                ? 'border-[var(--success-border)]/70 bg-[var(--success-soft)]/30'
                : browserUnavailable
                  ? 'border-[var(--warning-border)] bg-[var(--warning-soft)]/25'
                  : 'border-dashed border-[var(--border-strong)] bg-[var(--bg-subtle)]',
          )}
        >
          {loggedIn && qrPlat ? (
            <div className="flex flex-col gap-2.5">
              {/* QR Account Identity */}
              <div className="flex items-center gap-2.5">
                {showAvatar ? (
                  <img
                    src={proxiedAvatar}
                    alt=""
                    loading="lazy"
                    onError={() =>
                      patchQRCardState(qrPlat, {
                        avatarFailedUrl: proxiedAvatar,
                      })
                    }
                    className="size-9 shrink-0 rounded-full border border-[var(--border-strong)] bg-[var(--bg-elevated)] object-cover"
                  />
                ) : (
                  <span className="grid size-9 shrink-0 place-items-center rounded-full border border-[var(--success-border)] bg-[var(--success-soft)] text-sm font-bold text-[var(--success)]">
                    {accountInitial}
                  </span>
                )}
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[0.87rem] font-bold text-[var(--text-primary)]">
                    {accountNick}
                  </div>
                  {info?.user?.user_id && (
                    <div className="mt-0.5 font-mono text-[0.69rem] text-[var(--text-muted)]">
                      ID {info.user.user_id}
                    </div>
                  )}
                </div>
              </div>

              {/* Compact QR Session Details */}
              <div className="flex flex-col gap-1.25 border-t border-[var(--border-subtle)] pt-2 text-[0.72rem]">
                {scopes.length > 0 && (
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <span className="text-[var(--text-muted)]">隔离生效域</span>
                    <div className="flex flex-wrap justify-end gap-1">
                      {scopes.map((sc) => (
                        <code
                          key={sc}
                          className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface-solid)] px-1.5 py-px text-[0.67rem] text-[var(--text-primary)]"
                        >
                          {sc}
                        </code>
                      ))}
                    </div>
                  </div>
                )}

                {info?.updated_at && (
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[var(--text-muted)]">更新时间</span>
                    <span className="font-mono text-[0.69rem] text-[var(--text-secondary)]">
                      {info.updated_at}
                    </span>
                  </div>
                )}

                {qrCookieNames.length > 0 && (
                  <div className="flex flex-col gap-1.25">
                    <button
                      type="button"
                      onClick={() =>
                        patchQRCardState(qrPlat, {
                          cookiesExpanded: !qrState.cookiesExpanded,
                        })
                      }
                      aria-expanded={qrState.cookiesExpanded}
                      className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md py-0.5 text-left text-[0.71rem] text-[var(--text-muted)] transition-colors hover:text-[var(--text-primary)]"
                    >
                      <span>扫码托管凭证</span>
                      <span className="inline-flex items-center gap-1 font-medium text-[var(--text-secondary)]">
                        <span className="tabular-nums">
                          {qrCookieNames.length} 项（脱敏）
                        </span>
                        <ChevronDown
                          className={cn(
                            'size-3.5 transition-transform duration-150',
                            qrState.cookiesExpanded && 'rotate-180',
                          )}
                        />
                      </span>
                    </button>

                    {qrState.cookiesExpanded && (
                      <div className="flex flex-wrap gap-1 rounded-[9px] border border-[var(--border-subtle)] bg-[var(--bg-surface-solid)] p-1.75">
                        {qrCookieNames.map((name) => (
                          <code
                            key={name}
                            className="rounded bg-[var(--bg-subtle)] px-1.25 py-0.25 text-[0.66rem] text-[var(--text-secondary)]"
                          >
                            {name}
                          </code>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Active Temporary Cookie Override Notice inside QR Card */}
              {cookieSummary.hasAny && (
                <button
                  type="button"
                  onClick={() =>
                    openCookieDialogForCard(
                      card.id,
                      cookieSummary.activeScopes[0],
                    )
                  }
                  className={cn(
                    'flex w-full cursor-pointer items-center justify-between gap-2 rounded-[9px] border px-2.5 py-1.5 text-left text-[0.71rem] font-medium transition-opacity hover:opacity-85',
                    cookieSummary.status === 'warning'
                      ? 'border-[var(--warning-border)] bg-[var(--warning-soft)] text-[var(--warning)]'
                      : 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]',
                  )}
                >
                  <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
                    <Cookie className="size-3.25 shrink-0" />
                    <span className="truncate">
                      临时覆盖优先：{cookieSummary.summaryText}
                    </span>
                  </span>
                  <span className="shrink-0 text-[0.67rem] underline">编辑</span>
                </button>
              )}
            </div>
          ) : cookieSummary.hasAny ? (
            <div className="flex flex-1 flex-col justify-between gap-2.5">
              <div className="flex items-start gap-2">
                {cookieSummary.status === 'warning' ? (
                  <AlertTriangle className="mt-0.5 size-4 shrink-0 text-[var(--warning)]" />
                ) : (
                  <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-[var(--success)]" />
                )}
                <div className="min-w-0 flex-1">
                  <div
                    className={cn(
                      'text-xs font-bold',
                      cookieSummary.status === 'warning'
                        ? 'text-[var(--warning)]'
                        : 'text-[var(--success)]',
                    )}
                  >
                    {cookieSummary.status === 'warning'
                      ? '临时凭证字段待补全'
                      : '临时凭证已就绪（当前标签页生效）'}
                  </div>
                  <p className="mt-0.75 mb-0 text-[0.73rem] leading-relaxed text-[var(--text-secondary)]">
                    {cookieSummary.summaryText}
                  </p>
                </div>
              </div>

              {/* Masked Key Names Preview */}
              {(cookieSummary.keyNames.length > 0 ||
                cookieSummary.hasTokenSupplement) && (
                <div className="flex flex-wrap items-center gap-1 border-t border-[var(--border-subtle)] pt-2">
                  {cookieSummary.hasTokenSupplement && (
                    <code className="rounded border border-[var(--success-border)] bg-[var(--bg-surface-solid)] px-1.5 py-0.25 text-[0.67rem] text-[var(--success)]">
                      x-tt-token-supplement
                    </code>
                  )}
                  {cookieSummary.keyNames.slice(0, 6).map((k) => (
                    <code
                      key={k}
                      className="rounded border border-[var(--border-subtle)] bg-[var(--bg-surface-solid)] px-1.5 py-0.25 text-[0.67rem] text-[var(--text-secondary)]"
                    >
                      {k}
                    </code>
                  ))}
                  {cookieSummary.keyNames.length > 6 && (
                    <span className="text-[0.67rem] text-[var(--text-muted)]">
                      +{cookieSummary.keyNames.length - 6}
                    </span>
                  )}
                </div>
              )}
            </div>
          ) : qrPlat && qrState.sessionError ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 text-center">
              <AlertTriangle className="size-4.5 text-[var(--warning)]" />
              <p className="m-0 text-xs text-[var(--text-secondary)]">
                {qrState.sessionError}
              </p>
              <Button
                type="button"
                variant="subtle"
                size="xs"
                onClick={() =>
                  void fetchPlatformSession(qrPlat, { showSpinner: true })
                }
              >
                <RefreshCw className="size-3" />
                <span>重试查询</span>
              </Button>
            </div>
          ) : qrPlat && info === null ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 text-center text-xs text-[var(--text-muted)]">
              <Loader2 className="size-4.5 animate-spin opacity-70" />
              <span>正在查询服务端持久化会话...</span>
            </div>
          ) : (
            <div className="flex flex-1 flex-col justify-between gap-2.5">
              {browserUnavailable ? (
                <div className="flex items-start gap-2 text-xs leading-relaxed text-[var(--text-secondary)]">
                  <AlertTriangle className="mt-0.5 size-4 shrink-0 text-[var(--warning)]" />
                  <span>
                    未在服务端检测到本机 Chrome / Edge，暂无法发起本地 CDP
                    扫码；可直接点击下方按钮配置临时 Cookie。
                  </span>
                </div>
              ) : (
                <p className="m-0 text-xs leading-relaxed text-[var(--text-secondary)]">
                  {primaryGuide.whenNeeded}
                </p>
              )}

              {/* At-a-Glance Required / Recommended Field Hints */}
              <div className="flex flex-wrap items-center gap-1 border-t border-[var(--border-subtle)] pt-2">
                <span className="mr-0.5 text-[0.69rem] text-[var(--text-muted)]">
                  核心字段：
                </span>
                {card.supportsTokenSupplement && (
                  <code className="rounded border border-[var(--accent-border)] bg-[var(--accent-soft)] px-1.5 py-0.25 text-[0.67rem] font-semibold text-[var(--accent-text)]">
                    x-tt-token-supplement
                  </code>
                )}
                {primaryGuide.fields.slice(0, 3).map((field) => {
                  const name = field.aliases?.length
                    ? `${field.name} / ${field.aliases[0]}`
                    : field.name
                  return (
                    <code
                      key={field.name}
                      title={field.role}
                      className={cn(
                        'rounded border px-1.5 py-0.25 text-[0.67rem]',
                        field.requirement === 'required'
                          ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] font-semibold text-[var(--accent-text)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-surface-solid)] text-[var(--text-secondary)]',
                      )}
                    >
                      {name}
                    </code>
                  )
                })}
              </div>
            </div>
          )}
        </div>

        {/* 4. Unified Card Footer Actions */}
        <div className="flex flex-wrap items-center gap-2">
          {loggedIn && qrPlat && hasPendingReturn && (
            <Button
              ref={(el) => {
                returnBtnRefs.current[qrPlat] = el
              }}
              type="button"
              variant="primary"
              className="w-full"
              onClick={() => consumeAuthPendingReturn(qrPlat)}
            >
              <span>返回原工作区并继续操作 →</span>
            </Button>
          )}

          {qrCap && qrPlat ? (
            loggedIn ? (
              qrState.confirmingLogout ? (
                <div className="flex w-full items-center justify-between gap-2 rounded-[10px] border border-[var(--danger-border)] bg-[var(--danger-soft)]/50 px-2.5 py-1.25">
                  <span className="text-xs font-semibold text-[var(--danger)]">
                    确认清除{card.shortLabel}扫码会话？
                  </span>
                  <div className="flex items-center gap-1.5">
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() =>
                        patchQRCardState(qrPlat, { confirmingLogout: false })
                      }
                      disabled={qrState.loggingOut}
                    >
                      取消
                    </Button>
                    <Button
                      type="button"
                      variant="destructive"
                      size="xs"
                      onClick={() => void handleLogout(qrPlat)}
                      disabled={qrState.loggingOut}
                    >
                      {qrState.loggingOut ? '清除中...' : '确认清除'}
                    </Button>
                  </div>
                </div>
              ) : (
                <>
                  <Button
                    ref={(el) => {
                      createBtnRefs.current[qrPlat] = el
                    }}
                    type="button"
                    variant="secondary"
                    size="sm"
                    className="flex-1"
                    onClick={() => void startQRFlow(qrPlat)}
                    disabled={qrState.loggingOut || browserUnavailable}
                  >
                    <QrCode className="size-3.5" />
                    <span>重新扫码</span>
                  </Button>

                  <Button
                    type="button"
                    variant={cookieSummary.hasAny ? 'outline' : 'subtle'}
                    size="sm"
                    onClick={() => openCookieDialogForCard(card.id)}
                    title={`管理${card.shortLabel}临时 Cookie 覆盖`}
                  >
                    <Cookie className="size-3.5" />
                    <span>{cookieSummary.hasAny ? '编辑 Cookie' : 'Cookie'}</span>
                  </Button>

                  <Button
                    type="button"
                    variant="destructive-ghost"
                    size="sm"
                    onClick={() =>
                      patchQRCardState(qrPlat, { confirmingLogout: true })
                    }
                    disabled={qrState.loggingOut}
                    title="退出持久化扫码会话"
                    aria-label={`退出${card.shortLabel}扫码会话`}
                  >
                    <LogOut className="size-3.5" />
                  </Button>
                </>
              )
            ) : browserUnavailable ? (
              <>
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  className="flex-1"
                  onClick={() => openCookieDialogForCard(card.id)}
                >
                  <Cookie className="size-3.75" />
                  <span>
                    {cookieSummary.hasAny ? '编辑临时 Cookie' : '配置临时 Cookie'}
                  </span>
                </Button>
                {cookieSummary.hasAny && (
                  <Button
                    type="button"
                    variant="destructive-ghost"
                    size="sm"
                    onClick={() => handleClearCardCookies(card)}
                    aria-label={`清除${card.shortLabel}临时 Cookie`}
                    title={`清除${card.shortLabel}临时 Cookie`}
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                )}
              </>
            ) : (
              <>
                <Button
                  ref={(el) => {
                    createBtnRefs.current[qrPlat] = el
                  }}
                  type="button"
                  variant="primary"
                  size="sm"
                  className="flex-1"
                  onClick={() => void startQRFlow(qrPlat)}
                  disabled={qrState.loggingOut}
                >
                  <QrCode className="size-3.75" />
                  <span>{qrCap.createButtonLabel}</span>
                </Button>

                <Button
                  type="button"
                  variant={cookieSummary.hasAny ? 'outline' : 'secondary'}
                  size="sm"
                  onClick={() => openCookieDialogForCard(card.id)}
                  title={`配置${card.shortLabel}临时 Cookie`}
                >
                  <Cookie className="size-3.5" />
                  <span>{cookieSummary.hasAny ? '编辑 Cookie' : '临时 Cookie'}</span>
                </Button>
              </>
            )
          ) : (
            <>
              <Button
                type="button"
                variant={cookieSummary.hasAny ? 'outline' : 'secondary'}
                size="sm"
                className="flex-1"
                onClick={() => openCookieDialogForCard(card.id)}
              >
                <Cookie className="size-3.75" />
                <span>
                  {cookieSummary.hasAny
                    ? card.supportsTokenSupplement
                      ? '编辑令牌 / Cookie'
                      : '编辑临时 Cookie'
                    : card.supportsTokenSupplement
                      ? '配置令牌 / Cookie'
                      : '配置临时 Cookie'}
                </span>
              </Button>

              {cookieSummary.hasAny && (
                <Button
                  type="button"
                  variant="destructive-ghost"
                  size="sm"
                  onClick={() => handleClearCardCookies(card)}
                  aria-label={`清除${card.shortLabel}临时凭证`}
                  title={`清除${card.shortLabel}临时凭证`}
                >
                  <Trash2 className="size-3.5" />
                </Button>
              )}
            </>
          )}
        </div>
      </Card>
    )
  }

  return (
    <section
      id="panel-auth"
      aria-label="平台登录与 Cookie"
      className="flex flex-col gap-4.5"
    >
      {/* Unified Summary & Actions Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-[18px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3.25">
        <div className="flex min-w-0 flex-1 basis-[360px] flex-col gap-1.75">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={loggedInCount > 0 ? 'success' : 'neutral'}>
              {loggedInCount > 0 ? (
                <CheckCircle2 className="size-3" />
              ) : (
                <QrCode className="size-3" />
              )}
              <span>
                扫码已激活 {loggedInCount} / {QR_AUTH_PLATFORMS.length} 站
              </span>
            </Badge>

            <Badge
              variant={
                configuredCookiePlatforms.length > 0 ? 'default' : 'neutral'
              }
            >
              <Cookie className="size-3" />
              <span>
                临时 Cookie 已配置 {configuredCookiePlatforms.length} 站
              </span>
            </Badge>

            {PRIMARY_AUTH_CARDS.map((card) => {
              const qrActive = Boolean(
                card.qrAuth && authSessions[card.qrAuth.authPlatform]?.logged_in,
              )
              const cookieActive = getCardCookieSummary(card, credentials).hasAny
              const active = qrActive || cookieActive

              return (
                <button
                  key={card.id}
                  type="button"
                  onClick={() => highlightAndScrollCard(card.id)}
                  title={`定位到${card.label}卡片`}
                  className={cn(
                    'inline-flex cursor-pointer items-center gap-1.5 rounded-full border py-0.5 pr-2.25 pl-1 text-[0.71rem] font-medium transition-all hover:brightness-108',
                    active
                      ? 'border-[var(--success-border)] bg-[var(--success-soft)] text-[var(--success)]'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-muted)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]',
                  )}
                >
                  <PlatformLogo
                    platform={card.id}
                    size="xs"
                    className="size-4 rounded-[4.5px]"
                  />
                  <span>{card.shortLabel}</span>
                  <span
                    aria-hidden="true"
                    className={cn(
                      'size-1.5 rounded-full',
                      active
                        ? 'bg-[var(--success)]'
                        : 'bg-[var(--text-muted)]/45',
                    )}
                  />
                </button>
              )
            })}
          </div>

          <p className="m-0 text-xs leading-relaxed text-[var(--text-secondary)]">
            每张平台卡片统一管理持久化扫码会话与临时 Cookie / 令牌；配置了临时 Cookie 时在当前标签页优先覆盖扫码会话，且各平台凭证严格隔离发送。
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {configuredCookiePlatforms.length > 0 && (
            <Button
              type="button"
              variant="destructive-ghost"
              size="sm"
              onClick={handleClearAllTemporaryCookies}
              title="仅清空当前标签页暂存的临时 Cookie 与令牌，不影响持久化扫码会话"
            >
              <Trash2 className="size-3.5" />
              <span>清空临时 Cookie</span>
            </Button>
          )}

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
            <span>刷新扫码状态</span>
          </Button>
        </div>
      </div>

      {/* Transparent Transmission & Storage Notice */}
      <div
        role="note"
        className="flex items-start gap-2 rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.75 py-2.5 text-xs leading-relaxed text-[var(--text-secondary)]"
      >
        <Info className="mt-0.5 size-3.75 shrink-0 text-[var(--accent-text)]" />
        <span>
          <strong className="font-semibold text-[var(--text-primary)]">
            传输与存储说明：
          </strong>
          临时 Cookie 与令牌仅暂存于当前浏览器标签页（关闭即清除，服务端不落盘、不写日志），但
          <strong className="font-semibold text-[var(--text-primary)]">
            发起解析或下载时会随该次请求头经过 OmniClip 服务端
          </strong>
          ，再由服务端仅转发至对应平台受信任主域。如正在使用他人部署的公共实例，请勿填入个人账号 Cookie。
        </span>
      </div>

      {/* Route-Aware Pending Return Banner */}
      {pendingReturnPlatforms.map((platKey) => {
        const cardDef = getAuthCardByQRPlatform(platKey)
        const pending = authPendingReturn[platKey]
        const targetLabel = formatReturnRouteLabel(pending)
        const isLoggedIn = Boolean(authSessions[platKey]?.logged_in)
        const platLabel = cardDef?.label || platKey

        return (
          <Alert
            key={platKey}
            variant={isLoggedIn ? 'success' : 'accent'}
            className="gap-3"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2.5">
              <Badge platform={platKey} className="gap-1.5 pl-1.25">
                <PlatformLogo
                  platform={platKey}
                  size="xs"
                  className="size-4 rounded-[4.5px]"
                />
                <span>{platLabel}</span>
              </Badge>
              <div className="min-w-0 flex-1">
                <AlertTitle>
                  {isLoggedIn
                    ? `${platLabel}登录会话已就绪（来源：${targetLabel}）`
                    : `等待完成${platLabel}登录（完成后返回：${targetLabel}）`}
                </AlertTitle>
                <AlertDescription className="mt-0.5">
                  {isLoggedIn
                    ? `新会话已激活，点击右侧按钮即可返回「${targetLabel}」并继续刚才的操作。`
                    : `请在下方${platLabel}卡片完成扫码登录或填写临时 Cookie，完成后可一键返回「${targetLabel}」。`}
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

      {/* Primary Unified Platform Auth Cards Grid */}
      <div className="grid grid-cols-1 items-start gap-4 md:grid-cols-2 xl:grid-cols-3">
        {PRIMARY_AUTH_CARDS.map((card) => renderUnifiedPlatformCard(card))}
      </div>

      {/* Collapsible Secondary Fallback Platforms Section (same unified card layout) */}
      <div className="flex flex-col gap-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => {
              if (secondaryExpanded && credentialsFocusPlatform) {
                clearCredentialsFocusPlatform()
              }
              setShowSecondaryCards(!secondaryExpanded)
            }}
            aria-expanded={secondaryExpanded}
            className="inline-flex cursor-pointer items-center gap-2 rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2 text-xs font-semibold text-[var(--text-secondary)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
          >
            <span className="inline-flex items-center gap-1">
              {SECONDARY_AUTH_CARDS.map((card) => (
                <PlatformLogo
                  key={card.id}
                  platform={card.id}
                  size="xs"
                  className="size-4 rounded-[4px]"
                />
              ))}
            </span>
            <span>
              更多高风控备用平台（{SECONDARY_AUTH_CARDS.length} 个，默认免填）
            </span>
            {secondaryConfiguredCount > 0 && (
              <Badge variant="success" className="px-1.75 py-0 text-[0.66rem]">
                已配置 {secondaryConfiguredCount}
              </Badge>
            )}
            <ChevronDown
              className={cn(
                'size-3.75 transition-transform duration-150',
                secondaryExpanded && 'rotate-180',
              )}
            />
          </button>

          <span className="text-xs text-[var(--text-muted)]">
            免配置平台：{NO_COOKIE_PLATFORM_LABELS.join('、')} 100% 免 Cookie 解析，无需配置。
          </span>
        </div>

        {secondaryExpanded && (
          <div className="grid grid-cols-1 items-start gap-4 md:grid-cols-2 xl:grid-cols-4">
            {SECONDARY_AUTH_CARDS.map((card) => renderUnifiedPlatformCard(card))}
          </div>
        )}
      </div>

      {/* Unified Centered Platform Cookie & Token Dialog */}
      <PlatformCookieDialog
        card={activeCookieModalCard}
        initialScope={activeCookieModalScope}
        qrSession={
          activeCookieModalCard?.qrAuth
            ? authSessions[activeCookieModalCard.qrAuth.authPlatform]
            : null
        }
        browserUnavailable={Boolean(
          activeCookieModalCard?.qrAuth?.usesBrowser &&
            authSessions[activeCookieModalCard.qrAuth.authPlatform] !== null &&
            authSessions[activeCookieModalCard.qrAuth.authPlatform]
              ?.browser_available === false,
        )}
        onClose={closeCookieDialog}
        onSwitchToQR={(plat) => {
          closeCookieDialog()
          void startQRFlow(plat)
        }}
      />

      {/* Unified Centered QR Login Dialog (works automatically for any platform with `qrAuth`) */}
      <Dialog
        open={qrModal !== null}
        onOpenChange={(open) => {
          if (!open) {
            closeQRModal()
          }
        }}
      >
        <DialogContent className="gap-0 overflow-hidden p-0 sm:max-w-[404px]">
          {qrModal && modalCardDef && modalQrCap && (
            <>
              {/* Platform Top Accent Bar */}
              <span
                aria-hidden="true"
                className={cn(
                  'block h-[3px] w-full',
                  modalCardDef.topBarClass,
                )}
              />

              <DialogHeader className="border-b border-[var(--border-subtle)] px-5 py-4 pr-12">
                <div className="flex items-center gap-3">
                  <PlatformLogo platform={modalCardDef.id} size="md" />
                  <div className="min-w-0">
                    <DialogTitle className="text-[1.02rem] leading-tight">
                      {modalCardDef.label} · 扫码登录
                    </DialogTitle>
                    <DialogDescription className="mt-1 inline-flex items-center gap-1 text-[0.72rem]">
                      {modalQrCap.usesBrowser ? (
                        <Monitor className="size-3 shrink-0" />
                      ) : (
                        <Zap className="size-3 shrink-0 text-[#fb7299]" />
                      )}
                      <span>{modalQrCap.authModeLabel}</span>
                    </DialogDescription>
                  </div>
                </div>
              </DialogHeader>

              <div className="flex flex-col items-center gap-3.5 px-5 py-4.5">
                {/* Optional Site Switcher inside QR Dialog (e.g. Xiaohongshu / RedNote) */}
                {modalQrCap.supportsSiteSwitch && (
                  <div className="flex w-full items-center justify-between gap-2 rounded-[11px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-1.75">
                    <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-[var(--text-muted)]">
                      <Globe className="size-3.5" />
                      <span>目标站点</span>
                    </span>
                    <div
                      role="radiogroup"
                      aria-label="扫码目标站点"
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
                </div>

                {/* Centered Scan-Safe QR Frame with Viewfinder Corners */}
                <div className="relative p-2">
                  <span
                    aria-hidden="true"
                    className={cn(
                      'pointer-events-none absolute top-0 left-0 size-4.5 rounded-tl-[11px] border-t-2 border-l-2 transition-colors',
                      qrModal.phase === 'scanned'
                        ? 'border-[var(--success)]'
                        : modalCardDef.cornerAccentClass,
                    )}
                  />
                  <span
                    aria-hidden="true"
                    className={cn(
                      'pointer-events-none absolute top-0 right-0 size-4.5 rounded-tr-[11px] border-t-2 border-r-2 transition-colors',
                      qrModal.phase === 'scanned'
                        ? 'border-[var(--success)]'
                        : modalCardDef.cornerAccentClass,
                    )}
                  />
                  <span
                    aria-hidden="true"
                    className={cn(
                      'pointer-events-none absolute bottom-0 left-0 size-4.5 rounded-bl-[11px] border-b-2 border-l-2 transition-colors',
                      qrModal.phase === 'scanned'
                        ? 'border-[var(--success)]'
                        : modalCardDef.cornerAccentClass,
                    )}
                  />
                  <span
                    aria-hidden="true"
                    className={cn(
                      'pointer-events-none absolute right-0 bottom-0 size-4.5 rounded-br-[11px] border-r-2 border-b-2 transition-colors',
                      qrModal.phase === 'scanned'
                        ? 'border-[var(--success)]'
                        : modalCardDef.cornerAccentClass,
                    )}
                  />

                  <div className="relative size-[220px] overflow-hidden rounded-[15px] bg-white p-3 shadow-[0_14px_34px_-14px_rgba(0,0,0,0.45)]">
                    {modalCreating ? (
                      <div className="flex size-full flex-col items-center justify-center gap-2.5 rounded-[10px] bg-slate-50 px-3 text-center">
                        <Loader2 className="size-7.5 animate-spin text-indigo-500" />
                        <span className="text-xs leading-snug font-medium text-slate-600">
                          {modalQrCap.usesBrowser
                            ? '启动本地浏览器抓取中...'
                            : '申请官方登录二维码中...'}
                        </span>
                      </div>
                    ) : qrModal.qrImgSrc && !qrModal.qrImgFailed ? (
                      <img
                        src={qrModal.qrImgSrc}
                        alt={`${modalCardDef.label}扫码登录二维码`}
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
                                : modalCardDef.progressBarClass,
                          )}
                          style={{ width: `${modalRemainingPercent}%` }}
                        />
                      </div>
                    )}

                  <p className="m-0 inline-flex items-center justify-center gap-1.5 text-center text-[0.8rem] text-[var(--text-secondary)]">
                    <PlatformLogo
                      platform={modalCardDef.id}
                      size="xs"
                      className="size-4 shrink-0 rounded-[4.5px]"
                    />
                    <span>
                      {qrModal.qrStatusText ||
                        `请打开${modalQrCap.appName} 扫一扫登录`}
                    </span>
                  </p>
                </div>
              </div>

              <DialogFooter className="flex-row flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-5 py-3">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    const cardId = modalCardDef.id
                    closeQRModal()
                    openCookieDialogForCard(cardId)
                  }}
                >
                  <Cookie className="size-3.5" />
                  <span>改用临时 Cookie</span>
                </Button>

                <div className="flex items-center gap-2">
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
                </div>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </section>
  )
}

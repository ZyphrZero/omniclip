import { useCallback, useEffect, useRef, useState } from 'react'
import {
  QrCode,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react'

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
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
import { QR_AUTH_PLATFORMS, showToast } from '@/lib/platforms'
import type { AuthSessionInfo, QRAuthPlatform } from '@/lib/types'
import { cn } from '@/lib/utils'

const POLL_INTERVAL_MS = 2200

type XiaohongshuSiteOption = 'auto' | 'xiaohongshu' | 'rednote'

interface AuthPlatformDefinition {
  id: QRAuthPlatform
  name: string
  cardTitle: string
  cardDesc: string
  appName: string
  monogram: string
  avatarClass: string
  topBarClass: string
  createButtonLabel: string
  usesBrowser: boolean
}

const AUTH_PLATFORM_DEFS: Record<QRAuthPlatform, AuthPlatformDefinition> = {
  douyin: {
    id: 'douyin',
    name: '抖音',
    cardTitle: '抖音 Web 会话',
    cardDesc: '适用：抖音主页批量解析 (douyinhome) · 单作品评论与评论图片/实况',
    appName: '抖音 App',
    monogram: '抖',
    avatarClass: 'plat-avatar-douyin',
    topBarClass: 'bg-[linear-gradient(90deg,#ec4899,#06b6d4)]',
    createButtonLabel: '获取抖音登录二维码',
    usesBrowser: true,
  },
  xiaohongshu: {
    id: 'xiaohongshu',
    name: '小红书 / RedNote',
    cardTitle: '小红书 / RedNote Web 会话',
    cardDesc: '适用：小红书与国际版 RedNote 笔记增强解析 · 评论及评论图片/实况提取',
    appName: '小红书 App',
    monogram: '红',
    avatarClass: 'plat-avatar-xiaohongshu',
    topBarClass: 'bg-[linear-gradient(90deg,#ff2442,#fb7185)]',
    createButtonLabel: '获取小红书登录二维码',
    usesBrowser: true,
  },
  bilibili: {
    id: 'bilibili',
    name: '哔哩哔哩',
    cardTitle: '哔哩哔哩 Web 会话',
    cardDesc: '适用：B站解析自动解锁 1080P+ / 高码率视频流与降风控 · 原生接口免无头浏览器',
    appName: '哔哩哔哩 App',
    monogram: 'B',
    avatarClass: 'plat-avatar-bilibili',
    topBarClass: 'bg-[linear-gradient(90deg,#fb7299,#00aeec)]',
    createButtonLabel: '获取 B 站登录二维码',
    usesBrowser: false,
  },
}

interface PlatformQRState {
  creatingQR: boolean
  loggingOut: boolean
  qrVisible: boolean
  sessionId: string
  qrImgSrc: string
  qrOverlayText: string
  qrStatusText: string
  sessionError: string
  avatarFailedUrl: string
}

const INITIAL_QR_STATE: PlatformQRState = {
  creatingQR: false,
  loggingOut: false,
  qrVisible: false,
  sessionId: '',
  qrImgSrc: '',
  qrOverlayText: '',
  qrStatusText: '',
  sessionError: '',
  avatarFailedUrl: '',
}

export function WebQRAuthPanel() {
  const {
    authSessions,
    authHighlightPlatform,
    authAutoStartPlatform,
    authPendingReturn,
    setAuthSessionSnapshot,
    consumeAuthPendingReturn,
    clearAuthAutoStart,
  } = useApp()

  const [xhsSite, setXhsSite] = useState<XiaohongshuSiteOption>('auto')
  const [refreshingAll, setRefreshingAll] = useState(false)
  const [qrStates, setQrStates] = useState<
    Record<QRAuthPlatform, PlatformQRState>
  >({
    douyin: { ...INITIAL_QR_STATE },
    xiaohongshu: { ...INITIAL_QR_STATE },
    bilibili: { ...INITIAL_QR_STATE },
  })

  const pollTimersRef = useRef<
    Record<QRAuthPlatform, ReturnType<typeof setInterval> | null>
  >({
    douyin: null,
    xiaohongshu: null,
    bilibili: null,
  })
  const pollInFlightRef = useRef<Record<QRAuthPlatform, boolean>>({
    douyin: false,
    xiaohongshu: false,
    bilibili: false,
  })
  const activeSessionIdsRef = useRef<Record<QRAuthPlatform, string>>({
    douyin: '',
    xiaohongshu: '',
    bilibili: '',
  })
  const creatingQRRef = useRef<Record<QRAuthPlatform, boolean>>({
    douyin: false,
    xiaohongshu: false,
    bilibili: false,
  })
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

  const patchPlatformState = useCallback(
    (platform: QRAuthPlatform, patch: Partial<PlatformQRState>) => {
      setQrStates((prev) => ({
        ...prev,
        [platform]: {
          ...prev[platform],
          ...patch,
        },
      }))
    },
    [],
  )

  const stopPolling = useCallback((platform: QRAuthPlatform) => {
    const timer = pollTimersRef.current[platform]
    if (timer) {
      clearInterval(timer)
      pollTimersRef.current[platform] = null
    }
    pollInFlightRef.current[platform] = false
  }, [])

  const stopAllPolling = useCallback(() => {
    for (const key of QR_AUTH_PLATFORMS) {
      stopPolling(key)
    }
  }, [stopPolling])

  useEffect(() => {
    return () => {
      stopAllPolling()
    }
  }, [stopAllPolling])

  const fetchPlatformSession = useCallback(
    async (platform: QRAuthPlatform): Promise<AuthSessionInfo | null> => {
      try {
        const res = await getAuthSession(platform)
        if (!res.ok) {
          setAuthSessionSnapshot(platform, null)
          patchPlatformState(platform, {
            sessionError: res.msg || '会话查询失败',
          })
          return null
        }
        setAuthSessionSnapshot(platform, res.data)
        patchPlatformState(platform, { sessionError: '' })
        return res.data
      } catch (err) {
        setAuthSessionSnapshot(platform, null)
        patchPlatformState(platform, {
          sessionError: err instanceof Error ? err.message : '网络请求失败',
        })
        return null
      }
    },
    [patchPlatformState, setAuthSessionSnapshot],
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

  const pollQRStatus = useCallback(
    async (platform: QRAuthPlatform) => {
      const sessionId = activeSessionIdsRef.current[platform]
      if (!sessionId || pollInFlightRef.current[platform]) return

      pollInFlightRef.current[platform] = true
      const def = AUTH_PLATFORM_DEFS[platform]

      try {
        const res = await pollAuthQRCodeStatus(platform, sessionId)
        if (activeSessionIdsRef.current[platform] !== sessionId) return

        if (!res.ok) {
          stopPolling(platform)
          patchPlatformState(platform, {
            qrOverlayText: res.msg || '二维码会话已失效',
          })
          return
        }

        const d = res.data
        const status = d?.status || ''

        if (status === 'waiting') {
          patchPlatformState(platform, {
            qrOverlayText: '',
            qrStatusText: `${d.message || '等待手机扫码...'}（剩余 ${d.expires_in ?? '--'}s）`,
          })
        } else if (status === 'scanned') {
          patchPlatformState(platform, {
            qrOverlayText: '✓ 已扫码，请在手机端点击确认登录',
            qrStatusText: d.message || '已扫描，等待手机确认...',
          })
        } else if (status === 'confirmed' || Boolean(d?.logged_in)) {
          stopPolling(platform)
          activeSessionIdsRef.current[platform] = ''
          patchPlatformState(platform, {
            qrVisible: false,
            sessionId: '',
            qrOverlayText: '',
            sessionError: '',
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
            showToast('登录成功！', 'success', {
              actionLabel: '返回并重新解析高画质 →',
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
          stopPolling(platform)
          patchPlatformState(platform, {
            qrOverlayText: d.message || '二维码已过期或需重新获取',
            qrStatusText: d.message || '请点击下方按钮重新获取二维码',
          })
        }
      } catch {
        // Transient network blip; let next 2200ms poll tick retry
      } finally {
        pollInFlightRef.current[platform] = false
      }
    },
    [
      fetchPlatformSession,
      patchPlatformState,
      setAuthSessionSnapshot,
      stopPolling,
    ],
  )

  const startQRFlow = useCallback(
    async (platform: QRAuthPlatform) => {
      if (creatingQRRef.current[platform]) return

      const def = AUTH_PLATFORM_DEFS[platform]
      stopPolling(platform)
      creatingQRRef.current[platform] = true
      activeSessionIdsRef.current[platform] = ''

      patchPlatformState(platform, {
        creatingQR: true,
        qrVisible: true,
        sessionId: '',
        qrImgSrc: '',
        qrOverlayText: '',
        qrStatusText: def.usesBrowser
          ? `正在启动本地无头浏览器获取${def.name}二维码，请稍候...`
          : `正在向${def.name}官方接口申请登录二维码，请稍候...`,
      })

      try {
        const options =
          platform === 'xiaohongshu' ? { site: xhsSiteRef.current } : {}
        const res = await createAuthQRCode(platform, options)

        if (!res.ok || !res.data?.session_id) {
          patchPlatformState(platform, { qrVisible: false })
          showToast(res.msg || `${def.name}二维码创建失败`, 'error')
          return
        }

        const d = res.data
        const imgSrc =
          d.qr_image && String(d.qr_image).startsWith('data:image/')
            ? d.qr_image
            : buildAuthImageUrl(platform, d.session_id)

        activeSessionIdsRef.current[platform] = d.session_id
        patchPlatformState(platform, {
          sessionId: d.session_id,
          qrImgSrc: imgSrc,
          qrOverlayText: '',
          qrStatusText: `请使用${def.appName}扫码（有效期 ${d.expires_in || 60} 秒）`,
        })

        pollTimersRef.current[platform] = setInterval(() => {
          void pollQRStatus(platform)
        }, POLL_INTERVAL_MS)
      } catch (err) {
        patchPlatformState(platform, { qrVisible: false })
        showToast(
          err instanceof Error ? err.message : '创建二维码请求异常',
          'error',
        )
      } finally {
        creatingQRRef.current[platform] = false
        patchPlatformState(platform, { creatingQR: false })
      }
    },
    [patchPlatformState, pollQRStatus, stopPolling],
  )

  const handleLogout = useCallback(
    async (platform: QRAuthPlatform) => {
      const def = AUTH_PLATFORM_DEFS[platform]
      stopPolling(platform)
      activeSessionIdsRef.current[platform] = ''
      patchPlatformState(platform, { loggingOut: true })

      try {
        const res = await logoutAuthSession(platform)
        if (!res.ok) {
          showToast(res.msg || '退出登录失败', 'error')
          return
        }
        patchPlatformState(platform, {
          qrVisible: false,
          sessionId: '',
          qrImgSrc: '',
          qrOverlayText: '',
          sessionError: '',
        })
        setAuthSessionSnapshot(platform, res.data)
        showToast(`已清除${def.name}登录会话`, 'info')
      } catch (err) {
        showToast(err instanceof Error ? err.message : '退出请求失败', 'error')
      } finally {
        patchPlatformState(platform, { loggingOut: false })
      }
    },
    [patchPlatformState, setAuthSessionSnapshot, stopPolling],
  )

  // Scroll & focus when `authHighlightPlatform` is triggered from another tab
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

  // Auto-start QR creation when navigated via `openAuthForPlatform(..., { autoStartQR: true })`
  useEffect(() => {
    if (!authAutoStartPlatform) return
    const target = authAutoStartPlatform
    clearAuthAutoStart()

    const existingSession = authSessions[target]
    const isAlreadyPolling = Boolean(pollTimersRef.current[target])
    const isCreating = creatingQRRef.current[target]
    if (!existingSession?.logged_in && !isAlreadyPolling && !isCreating) {
      void startQRFlow(target)
    }
  }, [authAutoStartPlatform, authSessions, clearAuthAutoStart, startQRFlow])

  const pendingReturnPlatforms = QR_AUTH_PLATFORMS.filter((key) =>
    Boolean(authPendingReturn[key]),
  )

  return (
    <section
      id="panel-auth"
      role="tabpanel"
      aria-labelledby="tab-auth"
      aria-label="扫码会话"
      className="flex flex-col gap-5"
    >
      {/* Page Header */}
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0 flex-1 basis-[420px]">
          <span className="mb-2 inline-flex items-center gap-1.5 text-[0.72rem] font-bold tracking-[0.08em] text-[var(--accent-text)]">
            <QrCode className="size-3.5" />
            <span>账号与主页</span>
          </span>
          <h1 className="m-0 text-[1.35rem] leading-tight font-extrabold tracking-tight sm:text-[1.62rem]">
            平台 Web 扫码登录与会话管理
          </h1>
          <p className="mt-2 mb-0 max-w-[760px] text-[0.9rem] text-[var(--text-secondary)]">
            抖音与小红书基于本地无头浏览器 CDP 扫码，哔哩哔哩直连原生官方接口（免浏览器），登录态自动持久化并在对应功能中复用。
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={handleRefreshAll}
            disabled={refreshingAll}
          >
            <RefreshCw
              className={cn('size-3.75', refreshingAll && 'animate-spin')}
            />
            <span>刷新会话状态</span>
          </Button>
        </div>
      </header>

      {/* Pending Return Action Bar */}
      {pendingReturnPlatforms.map((platKey) => {
        const def = AUTH_PLATFORM_DEFS[platKey]
        const isLoggedIn = Boolean(authSessions[platKey]?.logged_in)
        return (
          <Alert
            key={platKey}
            variant={isLoggedIn ? 'success' : 'accent'}
            className="gap-3"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2.5">
              <Badge platform={platKey}>{def.name}</Badge>
              <div className="min-w-0 flex-1">
                <AlertTitle>
                  {isLoggedIn
                    ? `${def.name}登录会话已就绪`
                    : `等待完成${def.name}扫码登录以解锁原解析请求`}
                </AlertTitle>
                <AlertDescription className="mt-0.5">
                  {isLoggedIn
                    ? '点击右侧按钮即可立即返回原页面并使用新会话重新解析高画质媒体。'
                    : '请在下方对应卡片扫码并在手机端确认登录，完成后可一键返回并自动重试解析。'}
                </AlertDescription>
              </div>
            </div>
            <Button
              type="button"
              variant={isLoggedIn ? 'primary' : 'secondary'}
              size="sm"
              onClick={() => consumeAuthPendingReturn(platKey)}
            >
              <span>返回并重新解析高画质 →</span>
            </Button>
          </Alert>
        )
      })}

      {/* 3-Item Security & Capability Strip */}
      <div className="grid grid-cols-1 gap-2.5 md:grid-cols-3">
        <div className="flex items-start gap-3 rounded-[16px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-3.25">
          <span className="grid size-8 shrink-0 place-items-center rounded-[10px] bg-[var(--accent-soft)] text-[var(--accent-text)]">
            <QrCode className="size-4" />
          </span>
          <div className="flex min-w-0 flex-col gap-0.5">
            <strong className="text-[0.85rem]">多模扫码驱动</strong>
            <span className="text-xs text-[var(--text-muted)]">
              抖音 / 小红书走本地 CDP · B站走原生官方接口（免浏览器）
            </span>
          </div>
        </div>

        <div className="flex items-start gap-3 rounded-[16px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-3.25">
          <span className="grid size-8 shrink-0 place-items-center rounded-[10px] bg-[var(--accent-soft)] text-[var(--accent-text)]">
            <ShieldCheck className="size-4" />
          </span>
          <div className="flex min-w-0 flex-col gap-0.5">
            <strong className="text-[0.85rem]">安全持久化</strong>
            <span className="text-xs text-[var(--text-muted)]">
              以{' '}
              <code className="rounded bg-[var(--bg-subtle)] px-1 py-0.5 text-[0.7rem]">
                0600
              </code>{' '}
              权限保存在用户配置目录，绝不暴露 Cookie 明文
            </span>
          </div>
        </div>

        <div className="flex items-start gap-3 rounded-[16px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-3.25">
          <span className="grid size-8 shrink-0 place-items-center rounded-[10px] bg-[var(--accent-soft)] text-[var(--accent-text)]">
            <RefreshCw className="size-4" />
          </span>
          <div className="flex min-w-0 flex-col gap-0.5">
            <strong className="text-[0.85rem]">自动复用</strong>
            <span className="text-xs text-[var(--text-muted)]">
              抖音主页与评论 · 小红书/RedNote 评论 · B站高画质解锁与降风控
            </span>
          </div>
        </div>
      </div>

      {/* 3 Platform Auth Cards */}
      <div className="grid grid-cols-1 gap-4.5 lg:grid-cols-3">
        {QR_AUTH_PLATFORMS.map((platKey) => {
          const def = AUTH_PLATFORM_DEFS[platKey]
          const info = authSessions[platKey]
          const qr = qrStates[platKey]
          const loggedIn = !qr.sessionError && Boolean(info?.logged_in)
          const isHighlighted = authHighlightPlatform === platKey
          const hasPendingReturn = Boolean(authPendingReturn[platKey])

          let badgeVariant: 'neutral' | 'success' | 'warn' = 'neutral'
          let badgeText = '检测中'
          if (qr.sessionError) {
            badgeVariant = 'neutral'
            badgeText = '不可用'
          } else if (info === null) {
            badgeVariant = 'neutral'
            badgeText = '检测中'
          } else if (loggedIn) {
            badgeVariant = 'success'
            badgeText = '已登录'
          } else if (def.usesBrowser && info.browser_available === false) {
            badgeVariant = 'warn'
            badgeText = '未检测到本地浏览器'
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
            Boolean(proxiedAvatar) && qr.avatarFailedUrl !== proxiedAvatar

          const detailLines: string[] = []
          if (!qr.sessionError && info !== null) {
            if (loggedIn && info.user) {
              const nick =
                info.user.nickname || info.user.user_id || '已认证账号'
              detailLines.push(
                `当前账号：${nick}${info.user.user_id ? ` (ID: ${info.user.user_id})` : ''}`,
              )
            }
            if (Array.isArray(info.scopes) && info.scopes.length > 0) {
              detailLines.push(`隔离生效域：${info.scopes.join(', ')}`)
            } else if (info.primary_scope) {
              detailLines.push(`隔离生效域：${info.primary_scope}`)
            }
            if (
              Array.isArray(info.cookie_names) &&
              info.cookie_names.length > 0
            ) {
              detailLines.push(
                `已托管凭证项 (${info.cookie_names.length})：${info.cookie_names.slice(0, 8).join(', ')}`,
              )
            }
            if (info.updated_at) {
              detailLines.push(
                `更新时间：${info.updated_at}${info.persisted ? ' · 本地加密权限持久化' : ''}`,
              )
            }
            if (!loggedIn) {
              if (!def.usesBrowser) {
                detailLines.push(
                  '当前暂无生效扫码会话，原生官方接口无需本地浏览器，点击下方按钮即可生成登录二维码。',
                )
              } else if (info.browser_available === false) {
                detailLines.push(
                  '提示：未在服务端本机检测到 Chrome / Edge / Chromium 可执行文件，无法发起本地 CDP 扫码，请使用环境变量或请求 Cookie。',
                )
              } else {
                detailLines.push(
                  '当前暂无生效扫码会话，点击下方按钮即可呼出登录二维码。',
                )
              }
            }
          }

          return (
            <Card
              key={platKey}
              ref={(el) => {
                cardRefs.current[platKey] = el
              }}
              data-auth-platform={platKey}
              className={cn(
                'relative flex flex-col gap-4 overflow-hidden p-5.5 transition-all duration-200',
                isHighlighted &&
                  'border-[var(--accent-border)] ring-2 ring-[var(--accent-border)]',
              )}
            >
              {/* Top Platform Accent Bar */}
              <span
                aria-hidden="true"
                className={cn('absolute inset-x-0 top-0 h-[3px]', def.topBarClass)}
              />

              {/* Card Header */}
              <div className="flex items-start justify-between gap-3">
                <div className="flex min-w-0 items-center gap-3">
                  <span
                    className={cn(
                      'flex size-11 shrink-0 items-center justify-center rounded-[13px] text-[1.1rem] font-extrabold text-white shadow-[0_8px_18px_-8px_rgba(0,0,0,0.5)]',
                      def.avatarClass,
                    )}
                  >
                    {def.monogram}
                  </span>
                  <div className="min-w-0">
                    <h2 className="m-0 text-[1.04rem] leading-snug font-bold">
                      {def.cardTitle}
                    </h2>
                    <p className="mt-0.75 mb-0 text-xs leading-relaxed text-[var(--text-muted)]">
                      {def.cardDesc}
                    </p>
                  </div>
                </div>
                <Badge variant={badgeVariant}>{badgeText}</Badge>
              </div>

              {/* Xiaohongshu Site Selector */}
              {platKey === 'xiaohongshu' && (
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="xhsAuthSite">
                    <span>扫码目标站点</span>
                    <code className="rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[0.72rem] font-normal text-[var(--text-secondary)]">
                      site
                    </code>
                  </Label>
                  <Select
                    value={xhsSite}
                    onValueChange={(val) =>
                      setXhsSite(val as XiaohongshuSiteOption)
                    }
                  >
                    <SelectTrigger id="xhsAuthSite" size="sm">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="auto">
                        auto · 自动选择（优先 xiaohongshu.com，受限时回退 rednote.com）
                      </SelectItem>
                      <SelectItem value="xiaohongshu">
                        xiaohongshu · 中国大陆主站
                      </SelectItem>
                      <SelectItem value="rednote">
                        rednote · 国际版域名
                      </SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              )}

              {/* Session Status & Persisted Scope Details */}
              <div className="rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3.5 py-3 text-[0.82rem] leading-relaxed break-words text-[var(--text-secondary)]">
                {qr.sessionError ? (
                  <p className="m-0 text-[var(--text-muted)]">
                    {qr.sessionError}
                  </p>
                ) : info === null ? (
                  <p className="m-0 text-[var(--text-muted)]">
                    正在查询服务端持久化会话状态...
                  </p>
                ) : (
                  <div className="flex flex-col gap-1">
                    {showAvatar && (
                      <div className="mb-1 flex items-center gap-2.5">
                        <img
                          src={proxiedAvatar}
                          alt=""
                          loading="lazy"
                          onError={() =>
                            patchPlatformState(platKey, {
                              avatarFailedUrl: proxiedAvatar,
                            })
                          }
                          className="size-8 shrink-0 rounded-full border border-[var(--border-strong)] bg-[var(--bg-elevated)] object-cover"
                        />
                        <span className="truncate font-semibold text-[var(--text-primary)]">
                          {info.user?.nickname ||
                            info.user?.user_id ||
                            '已认证账号'}
                        </span>
                      </div>
                    )}
                    {detailLines.map((line) => (
                      <div key={line}>{line}</div>
                    ))}
                  </div>
                )}
              </div>

              {/* QR Code Stage */}
              {qr.qrVisible && (
                <div className="flex flex-col items-center gap-3 rounded-[16px] border border-dashed border-[var(--border-strong)] bg-[var(--bg-subtle)] p-4.5">
                  <div className="relative size-[216px] rounded-[16px] bg-white p-3 shadow-[0_14px_34px_-12px_rgba(0,0,0,0.45)]">
                    {qr.qrImgSrc ? (
                      <img
                        src={qr.qrImgSrc}
                        alt={`${def.name}扫码登录二维码`}
                        className="block size-full object-contain"
                      />
                    ) : (
                      <div className="grid size-full place-items-center text-xs font-medium text-slate-500">
                        二维码生成中...
                      </div>
                    )}

                    {qr.qrOverlayText && (
                      <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 rounded-[16px] bg-slate-900/84 p-3.5 text-center text-[0.85rem] font-semibold text-white backdrop-blur-[3px]">
                        <span>{qr.qrOverlayText}</span>
                      </div>
                    )}
                  </div>

                  <p className="m-0 text-center text-[0.83rem] text-[var(--text-secondary)]">
                    {qr.qrStatusText || `请打开${def.appName}扫描二维码`}
                  </p>
                </div>
              )}

              {/* Card Actions */}
              <div className="mt-auto flex flex-wrap items-center gap-2.5">
                {loggedIn && hasPendingReturn && (
                  <Button
                    ref={(el) => {
                      returnBtnRefs.current[platKey] = el
                    }}
                    type="button"
                    variant="primary"
                    onClick={() => consumeAuthPendingReturn(platKey)}
                  >
                    <span>返回并重新解析高画质 →</span>
                  </Button>
                )}

                <Button
                  ref={(el) => {
                    createBtnRefs.current[platKey] = el
                  }}
                  type="button"
                  variant={loggedIn && hasPendingReturn ? 'secondary' : 'primary'}
                  onClick={() => void startQRFlow(platKey)}
                  disabled={qr.creatingQR || qr.loggingOut}
                >
                  <QrCode className="size-4" />
                  <span>
                    {qr.creatingQR ? '获取二维码中...' : def.createButtonLabel}
                  </span>
                </Button>

                {loggedIn && (
                  <Button
                    type="button"
                    variant="destructive-ghost"
                    onClick={() => void handleLogout(platKey)}
                    disabled={qr.loggingOut || qr.creatingQR}
                  >
                    <span>
                      {qr.loggingOut ? '清除中...' : '退出并清除会话'}
                    </span>
                  </Button>
                )}
              </div>
            </Card>
          )
        })}
      </div>
    </section>
  )
}

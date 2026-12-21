import { useEffect, useMemo, useState, type FormEvent } from 'react'
import {
  CheckCircle2,
  Cookie,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  QrCode,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Trash2,
} from 'lucide-react'

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { onCredentialsChange, saveCredentials } from '@/lib/api'
import { useApp } from '@/lib/app-context'
import { showToast } from '@/lib/platforms'
import type { SessionCredentials } from '@/lib/types'
import { cn } from '@/lib/utils'

const EMPTY_FORM: SessionCredentials = {
  apiKey: '',
  platformCookie: '',
  rednoteCookie: '',
  tokenSupplement: '',
}

type SecretFieldKey = keyof SessionCredentials

/**
 * Extracts cookie names (never values) from a raw `Cookie` header string so the user
 * can verify syntax and key presence even while the secret input remains masked.
 */
function extractCookieKeyNames(rawCookie: string): string[] {
  const trimmed = rawCookie.trim()
  if (!trimmed) return []
  const seen = new Set<string>()
  const names: string[] = []
  for (const segment of trimmed.split(';')) {
    const eqIdx = segment.indexOf('=')
    if (eqIdx <= 0) continue
    const key = segment.slice(0, eqIdx).trim()
    if (!key || seen.has(key)) continue
    if (/^[A-Za-z0-9_.-]+$/.test(key)) {
      seen.add(key)
      names.push(key)
    }
  }
  return names
}

export function CredentialsPanel() {
  const {
    credentials,
    hasCredentials,
    authRequired,
    setAuthRequired,
    navigate,
    resetCredentials,
    refreshServerMetadata,
    refreshAllAuthSessions,
    refreshBilibiliDownloadConfig,
    refreshBilibiliDownloadSummary,
  } = useApp()

  const [draft, setDraft] = useState<SessionCredentials>(() => ({
    apiKey: credentials.apiKey || '',
    platformCookie: credentials.platformCookie || '',
    rednoteCookie: credentials.rednoteCookie || '',
    tokenSupplement: credentials.tokenSupplement || '',
  }))
  const [revealed, setRevealed] = useState<Record<SecretFieldKey, boolean>>({
    apiKey: false,
    platformCookie: false,
    rednoteCookie: false,
    tokenSupplement: false,
  })
  const [saving, setSaving] = useState(false)
  const [syncing, setSyncing] = useState(false)

  // Keep draft synchronized when credentials change externally (e.g. via 401 ApiKeyPromptDialog)
  useEffect(() => {
    return onCredentialsChange((next) => {
      setDraft({
        apiKey: next.apiKey || '',
        platformCookie: next.platformCookie || '',
        rednoteCookie: next.rednoteCookie || '',
        tokenSupplement: next.tokenSupplement || '',
      })
    })
  }, [])

  const toggleReveal = (field: SecretFieldKey) => {
    setRevealed((prev) => ({ ...prev, [field]: !prev[field] }))
  }

  const configuredCount = useMemo(
    () =>
      [
        credentials.apiKey,
        credentials.platformCookie,
        credentials.rednoteCookie,
        credentials.tokenSupplement,
      ].filter((v) => Boolean(v && v.trim())).length,
    [credentials],
  )

  const isDirty = useMemo(
    () =>
      draft.apiKey.trim() !== credentials.apiKey ||
      draft.platformCookie.trim() !== credentials.platformCookie ||
      draft.rednoteCookie.trim() !== credentials.rednoteCookie ||
      draft.tokenSupplement.trim() !== credentials.tokenSupplement,
    [credentials, draft],
  )

  const platformCookieKeys = useMemo(
    () => extractCookieKeyNames(draft.platformCookie),
    [draft.platformCookie],
  )
  const rednoteCookieKeys = useMemo(
    () => extractCookieKeyNames(draft.rednoteCookie),
    [draft.rednoteCookie],
  )

  const handleSaveAndSync = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (saving) return
    setSaving(true)
    try {
      saveCredentials(draft)
      setAuthRequired(false)
      await Promise.all([
        refreshServerMetadata(),
        refreshAllAuthSessions(),
        refreshBilibiliDownloadConfig(),
        refreshBilibiliDownloadSummary(),
      ])
      showToast('凭证已暂存至当前标签页并完成服务状态同步', 'success')
    } finally {
      setSaving(false)
    }
  }

  const handleManualResync = async () => {
    if (syncing || saving) return
    setSyncing(true)
    try {
      await Promise.all([
        refreshServerMetadata(),
        refreshAllAuthSessions(),
        refreshBilibiliDownloadConfig(),
        refreshBilibiliDownloadSummary(),
      ])
      showToast('已完成服务端鉴权状态与平台会话同步', 'info')
    } finally {
      setSyncing(false)
    }
  }

  const handleClearAll = () => {
    resetCredentials()
    setDraft(EMPTY_FORM)
  }

  const handleRevertDraft = () => {
    setDraft({
      apiKey: credentials.apiKey || '',
      platformCookie: credentials.platformCookie || '',
      rednoteCookie: credentials.rednoteCookie || '',
      tokenSupplement: credentials.tokenSupplement || '',
    })
  }

  return (
    <section
      id="panel-credentials"
      aria-label="访问密钥与 Cookie"
      className="flex flex-col gap-4.5"
    >
      {/* Compact Security Boundary Summary Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-[18px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3.25">
        <div className="flex min-w-0 flex-1 basis-[380px] flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="accent">
              <Lock className="size-3" />
              <span>仅限当前标签页 sessionStorage</span>
            </Badge>

            <Badge variant="success">
              <ShieldCheck className="size-3" />
              <span>主域严格隔离 shareurl.AllowsCredentials</span>
            </Badge>

            <Badge variant={hasCredentials ? 'success' : 'neutral'}>
              {hasCredentials ? (
                <>
                  <CheckCircle2 className="size-3" />
                  <span>已配置 {configuredCount} / 4 项会话凭证</span>
                </>
              ) : (
                <span>当前未暂存任何密钥或 Cookie</span>
              )}
            </Badge>

            {isDirty && <Badge variant="warn">存在未保存修改</Badge>}
          </div>

          <p className="m-0 text-xs leading-relaxed text-[var(--text-secondary)]">
            此页所有密钥与请求头凭证仅保存在当前浏览器标签页的{' '}
            <code className="rounded bg-[var(--bg-subtle)] px-1 py-0.5 text-[0.71rem]">
              sessionStorage
            </code>{' '}
            中（绝不写入{' '}
            <code className="rounded bg-[var(--bg-subtle)] px-1 py-0.5 text-[0.71rem]">
              localStorage
            </code>{' '}
            或磁盘），关闭标签页即自动销毁；服务端对短链重定向域强制剥离所有平台
            Cookie。
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="subtle"
            size="sm"
            onClick={() => navigate('settings', 'sessions')}
          >
            <QrCode className="size-3.5" />
            <span>持久化扫码会话</span>
          </Button>

          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => void handleManualResync()}
            disabled={syncing || saving}
          >
            <RefreshCw
              className={cn('size-3.75', syncing && 'animate-spin')}
            />
            <span>探测服务状态</span>
          </Button>
        </div>
      </div>

      {/* Contextual 401 Server Auth Challenge Banner */}
      {authRequired && (
        <Alert variant="warning">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <KeyRound className="size-4.5 shrink-0 text-[var(--warning)]" />
            <div className="min-w-0 flex-1">
              <AlertTitle>服务端要求有效的 X-API-Key 访问密钥</AlertTitle>
              <AlertDescription className="mt-0.5">
                请在下方「服务端访问鉴权」中填入服务端环境变量{' '}
                <code className="rounded bg-[var(--bg-subtle)] px-1 py-0.5 text-[0.71rem]">
                  API_KEY
                </code>{' '}
                对应的密钥，点击「保存凭证并同步服务状态」后立即恢复全部接口访问。
              </AlertDescription>
            </div>
          </div>
        </Alert>
      )}

      <form onSubmit={handleSaveAndSync} className="flex flex-col gap-4.5">
        <div className="grid grid-cols-1 gap-4.5 lg:grid-cols-12">
          {/* Left Column (5 cols): Server API Key & Isolation Guarantee */}
          <Card className="flex flex-col gap-4 p-5.5 lg:col-span-5">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.75">
                <span className="bg-gradient-brand grid size-10 shrink-0 place-items-center rounded-[12px] text-white shadow-[0_8px_18px_-8px_var(--accent-glow)]">
                  <KeyRound className="size-4.5" />
                </span>
                <div>
                  <h2 className="m-0 text-[1rem] leading-snug font-bold">
                    服务端访问鉴权
                  </h2>
                  <p className="mt-0.5 mb-0 text-xs text-[var(--text-muted)]">
                    OmniClip 实例级 REST 与流媒体代理门禁密钥
                  </p>
                </div>
              </div>
              <Badge
                variant={
                  credentials.apiKey
                    ? 'success'
                    : authRequired
                      ? 'warn'
                      : 'neutral'
                }
              >
                {credentials.apiKey
                  ? '已暂存'
                  : authRequired
                    ? '需配置'
                    : '可选'}
              </Badge>
            </div>

            <div className="flex flex-col gap-1.75">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="credInputApiKey">
                  <span>访问密钥</span>
                  <code className="rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[0.72rem] font-normal text-[var(--text-secondary)]">
                    X-API-Key
                  </code>
                </Label>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => toggleReveal('apiKey')}
                  aria-label={
                    revealed.apiKey ? '隐藏访问密钥明文' : '显示访问密钥明文'
                  }
                >
                  {revealed.apiKey ? (
                    <>
                      <EyeOff className="size-3.5" />
                      <span>隐藏</span>
                    </>
                  ) : (
                    <>
                      <Eye className="size-3.5" />
                      <span>显示</span>
                    </>
                  )}
                </Button>
              </div>

              <Input
                id="credInputApiKey"
                type={revealed.apiKey ? 'text' : 'password'}
                autoComplete="off"
                spellCheck={false}
                placeholder="若服务端启用了 API_KEY 环境变量，请在此输入密钥"
                value={draft.apiKey}
                onChange={(e) =>
                  setDraft((prev) => ({ ...prev, apiKey: e.target.value }))
                }
                className="font-mono text-xs"
              />

              <p className="m-0 text-xs leading-relaxed text-[var(--text-muted)]">
                所有 JSON API 请求通过{' '}
                <code className="rounded bg-[var(--bg-subtle)] px-1 py-0.5 text-[0.7rem]">
                  X-API-Key
                </code>{' '}
                请求头携带；同源{' '}
                <code className="rounded bg-[var(--bg-subtle)] px-1 py-0.5 text-[0.7rem]">
                  /api/v1/proxy
                </code>{' '}
                在线播放与文件下载自动附加同源鉴权参数，绝不发往任何外部站点。
              </p>
            </div>

            {/* Security Architecture Checklist */}
            <div className="mt-auto flex flex-col gap-2 rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3.5 text-xs text-[var(--text-secondary)]">
              <strong className="flex items-center gap-1.5 text-[var(--text-primary)]">
                <ShieldCheck className="size-3.75 text-[var(--success)]" />
                <span>安全边界保障</span>
              </strong>
              <ul className="m-0 flex list-disc flex-col gap-1 pl-4 leading-relaxed text-[var(--text-muted)]">
                <li>
                  会话隔离：仅写入当前标签页{' '}
                  <code className="text-[var(--text-secondary)]">
                    sessionStorage
                  </code>
                  ，新标签页与持久存储零残留。
                </li>
                <li>
                  主域白名单：平台 Cookie 严格经由{' '}
                  <code className="text-[var(--text-secondary)]">
                    shareurl.AllowsCredentials
                  </code>{' '}
                  校验，禁止向 <code className="text-[var(--text-secondary)]">b23.tv</code>、
                  <code className="text-[var(--text-secondary)]">v.douyin.com</code>、
                  <code className="text-[var(--text-secondary)]">xhslink.com</code>{' '}
                  等短链跳板泄露。
                </li>
                <li>
                  日志脱敏：服务端响应、错误消息与结构化日志均不会回显任何密钥或
                  Cookie 内容。
                </li>
              </ul>
            </div>
          </Card>

          {/* Right Column (7 cols): Platform Request-Scoped Cookies & Tokens */}
          <Card className="flex flex-col gap-4 p-5.5 lg:col-span-7">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.75">
                <span className="grid size-10 shrink-0 place-items-center rounded-[12px] bg-[var(--accent-soft)] text-[var(--accent-text)]">
                  <Cookie className="size-4.5" />
                </span>
                <div>
                  <h2 className="m-0 text-[1rem] leading-snug font-bold">
                    平台请求级 Cookie 与补充令牌
                  </h2>
                  <p className="mt-0.5 mb-0 text-xs text-[var(--text-muted)]">
                    无本地浏览器环境或临时覆盖服务端扫码会话时按请求注入
                  </p>
                </div>
              </div>
              <Badge
                variant={
                  credentials.platformCookie ||
                  credentials.rednoteCookie ||
                  credentials.tokenSupplement
                    ? 'success'
                    : 'neutral'
                }
              >
                {credentials.platformCookie ||
                credentials.rednoteCookie ||
                credentials.tokenSupplement
                  ? '已生效'
                  : '可选覆盖'}
              </Badge>
            </div>

            {/* 1. X-Platform-Cookie */}
            <div className="flex flex-col gap-1.75">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label htmlFor="credInputPlatformCookie">
                  <span>通用平台覆盖 Cookie</span>
                  <code className="rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[0.72rem] font-normal text-[var(--text-secondary)]">
                    X-Platform-Cookie
                  </code>
                </Label>
                <div className="flex items-center gap-1.5">
                  {credentials.platformCookie && (
                    <Badge variant="success" className="px-2 py-0 text-[0.68rem]">
                      已暂存
                    </Badge>
                  )}
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => toggleReveal('platformCookie')}
                    aria-label={
                      revealed.platformCookie
                        ? '隐藏平台 Cookie 明文'
                        : '显示并多行编辑平台 Cookie'
                    }
                  >
                    {revealed.platformCookie ? (
                      <>
                        <EyeOff className="size-3.5" />
                        <span>隐藏密文</span>
                      </>
                    ) : (
                      <>
                        <Eye className="size-3.5" />
                        <span>展开明文</span>
                      </>
                    )}
                  </Button>
                </div>
              </div>

              {revealed.platformCookie ? (
                <Textarea
                  id="credInputPlatformCookie"
                  rows={3}
                  spellCheck={false}
                  placeholder="可选：如 B站大会员 SESSDATA=...; bili_jct=...、网易云无损 MUSIC_U=...、抖音或小红书临时 Cookie"
                  value={draft.platformCookie}
                  onChange={(e) =>
                    setDraft((prev) => ({
                      ...prev,
                      platformCookie: e.target.value,
                    }))
                  }
                  className="min-h-22 px-3 py-2 font-mono text-xs"
                />
              ) : (
                <Input
                  id="credInputPlatformCookie"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="可选：粘贴 B站 SESSDATA、网易云 MUSIC_U、抖音或小红书 Cookie（默认密文遮罩，点击右上角可展开多行查看）"
                  value={draft.platformCookie}
                  onChange={(e) =>
                    setDraft((prev) => ({
                      ...prev,
                      platformCookie: e.target.value,
                    }))
                  }
                  className="font-mono text-xs"
                />
              )}

              {platformCookieKeys.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1.25 text-[0.72rem] text-[var(--text-muted)]">
                  <span>已识别键名 ({platformCookieKeys.length})：</span>
                  {platformCookieKeys.slice(0, 8).map((k) => (
                    <code
                      key={k}
                      className="rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-1.5 py-0.25 text-[0.69rem] text-[var(--text-secondary)]"
                    >
                      {k}
                    </code>
                  ))}
                  {platformCookieKeys.length > 8 && (
                    <span>+{platformCookieKeys.length - 8} 项</span>
                  )}
                </div>
              ) : (
                <span className="text-xs leading-relaxed text-[var(--text-muted)]">
                  优先级高于服务端环境变量与持久化扫码会话，仅在访问目标平台受信任主域名时发送。
                </span>
              )}
            </div>

            {/* 2. X-Rednote-Cookie */}
            <div className="flex flex-col gap-1.75">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label htmlFor="credInputRednoteCookie">
                  <span>RedNote 国际版独立 Cookie</span>
                  <code className="rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[0.72rem] font-normal text-[var(--text-secondary)]">
                    X-Rednote-Cookie
                  </code>
                </Label>
                <div className="flex items-center gap-1.5">
                  {credentials.rednoteCookie && (
                    <Badge variant="success" className="px-2 py-0 text-[0.68rem]">
                      已暂存
                    </Badge>
                  )}
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => toggleReveal('rednoteCookie')}
                    aria-label={
                      revealed.rednoteCookie
                        ? '隐藏 RedNote Cookie 明文'
                        : '显示 RedNote Cookie 明文'
                    }
                  >
                    {revealed.rednoteCookie ? (
                      <>
                        <EyeOff className="size-3.5" />
                        <span>隐藏</span>
                      </>
                    ) : (
                      <>
                        <Eye className="size-3.5" />
                        <span>显示</span>
                      </>
                    )}
                  </Button>
                </div>
              </div>

              <Input
                id="credInputRednoteCookie"
                type={revealed.rednoteCookie ? 'text' : 'password'}
                autoComplete="off"
                spellCheck={false}
                placeholder="可选：仅在解析国际版 rednote.com 笔记或评论时独立携带"
                value={draft.rednoteCookie}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    rednoteCookie: e.target.value,
                  }))
                }
                className="font-mono text-xs"
              />

              {rednoteCookieKeys.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.25 text-[0.72rem] text-[var(--text-muted)]">
                  <span>已识别键名 ({rednoteCookieKeys.length})：</span>
                  {rednoteCookieKeys.slice(0, 6).map((k) => (
                    <code
                      key={k}
                      className="rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-1.5 py-0.25 text-[0.69rem] text-[var(--text-secondary)]"
                    >
                      {k}
                    </code>
                  ))}
                </div>
              )}
            </div>

            {/* 3. X-Tt-Token-Supplement */}
            <div className="flex flex-col gap-1.75">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label htmlFor="credInputTokenSupplement">
                  <span>豆包视频补充令牌</span>
                  <code className="rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[0.72rem] font-normal text-[var(--text-secondary)]">
                    X-Tt-Token-Supplement
                  </code>
                </Label>
                <div className="flex items-center gap-1.5">
                  {credentials.tokenSupplement && (
                    <Badge variant="success" className="px-2 py-0 text-[0.68rem]">
                      已暂存
                    </Badge>
                  )}
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => toggleReveal('tokenSupplement')}
                    aria-label={
                      revealed.tokenSupplement
                        ? '隐藏豆包补充令牌明文'
                        : '显示豆包补充令牌明文'
                    }
                  >
                    {revealed.tokenSupplement ? (
                      <>
                        <EyeOff className="size-3.5" />
                        <span>隐藏</span>
                      </>
                    ) : (
                      <>
                        <Eye className="size-3.5" />
                        <span>显示</span>
                      </>
                    )}
                  </Button>
                </div>
              </div>

              <Input
                id="credInputTokenSupplement"
                type={revealed.tokenSupplement ? 'text' : 'password'}
                autoComplete="off"
                spellCheck={false}
                placeholder="可选：解析豆包 AI 直接视频分享链接时可提供此补充令牌"
                value={draft.tokenSupplement}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    tokenSupplement: e.target.value,
                  }))
                }
                className="font-mono text-xs"
              />
            </div>
          </Card>
        </div>

        {/* Workspace Action Bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-[16px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4.5 py-3.25">
          <Button
            type="button"
            variant="destructive-ghost"
            size="sm"
            onClick={handleClearAll}
            disabled={
              saving ||
              (!hasCredentials &&
                !draft.apiKey &&
                !draft.platformCookie &&
                !draft.rednoteCookie &&
                !draft.tokenSupplement)
            }
          >
            <Trash2 className="size-3.75" />
            <span>清空全部暂存凭证</span>
          </Button>

          <div className="flex flex-wrap items-center gap-2">
            {isDirty && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={handleRevertDraft}
                disabled={saving}
              >
                <RotateCcw className="size-3.5" />
                <span>还原已存内容</span>
              </Button>
            )}

            <Button
              type="submit"
              variant="primary"
              size="default"
              disabled={saving}
            >
              <ShieldCheck className="size-4" />
              <span>
                {saving
                  ? '正在保存并同步服务...'
                  : '保存凭证并同步服务状态'}
              </span>
            </Button>
          </div>
        </div>
      </form>
    </section>
  )
}

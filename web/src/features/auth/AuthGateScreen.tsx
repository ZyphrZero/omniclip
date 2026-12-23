import { useState, type FormEvent } from 'react'
import {
  AlertTriangle,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Lock,
  Moon,
  RefreshCw,
  ShieldCheck,
  Sun,
  WifiOff,
} from 'lucide-react'

import {
  GITHUB_REPO_URL,
  GitHubMarkIcon,
} from '@/components/icons/github-link'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useApp } from '@/lib/app-context'

export function AuthGateScreen() {
  const {
    theme,
    toggleTheme,
    authGateStatus,
    authGateError,
    unlockWithApiKey,
    retryBootstrapCheck,
  } = useApp()

  const [apiKeyDraft, setApiKeyDraft] = useState('')
  const [showSecret, setShowSecret] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [retrying, setRetrying] = useState(false)

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (submitting || !apiKeyDraft.trim()) return
    setSubmitting(true)
    try {
      const ok = await unlockWithApiKey(apiKeyDraft)
      if (ok) {
        setApiKeyDraft('')
        setShowSecret(false)
      }
    } finally {
      setSubmitting(false)
    }
  }

  const handleRetry = async () => {
    if (retrying) return
    setRetrying(true)
    try {
      await retryBootstrapCheck()
    } finally {
      setRetrying(false)
    }
  }

  return (
    <div
      id="auth-gate-screen"
      data-auth-gate={authGateStatus}
      className="relative flex min-h-screen w-full flex-col items-center justify-center overflow-hidden px-4 py-10"
    >
      {/* Ambient Background Accents */}
      <div className="ambient-bg" aria-hidden="true">
        <div className="ambient-orb orb-1" />
        <div className="ambient-orb orb-2" />
        <div className="ambient-grid" />
      </div>

      {/* Top-Right GitHub Link & Theme Switcher */}
      <div className="fixed top-4 right-4 z-10 flex items-center gap-2">
        <Button
          asChild
          variant="ghost"
          size="icon-sm"
          className="border border-[var(--border-subtle)] bg-[var(--bg-surface)] backdrop-blur-xl"
        >
          <a
            href={GITHUB_REPO_URL}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="访问 GitHub 开源仓库"
            title="GitHub 开源仓库 · ZyphrZero/omniclip"
          >
            <GitHubMarkIcon className="size-4" />
          </a>
        </Button>

        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={toggleTheme}
          aria-label="切换深浅色主题"
          title="切换深色 / 浅色主题"
          className="border border-[var(--border-subtle)] bg-[var(--bg-surface)] backdrop-blur-xl"
        >
          {theme === 'dark' ? (
            <Sun className="size-4" />
          ) : (
            <Moon className="size-4" />
          )}
        </Button>
      </div>

      <main className="relative z-1 flex w-full max-w-[448px] flex-col items-center gap-5">
        {/* Brand Header */}
        <div className="flex flex-col items-center gap-2.5 text-center">
          <div className="relative">
            <img
              src="/ui/favicon.svg"
              alt="OmniClip"
              width={56}
              height={56}
              className="size-14 rounded-[16px] shadow-[0_14px_30px_-10px_var(--accent-glow)]"
            />
            <span className="absolute -right-1.5 -bottom-1.5 grid size-6.5 place-items-center rounded-full border-2 border-[var(--bg-canvas)] bg-[var(--accent)] text-white shadow-sm">
              <Lock className="size-3.25" />
            </span>
          </div>

          <div className="flex flex-col items-center gap-1">
            <div className="flex items-center gap-2">
              <h1 className="m-0 text-[1.35rem] font-extrabold tracking-tight text-[var(--text-primary)]">
                OmniClip · 聚影
              </h1>
              <Badge variant="accent" className="px-2 py-0.5 text-[0.68rem]">
                访问门禁
              </Badge>
            </div>
            <p className="m-0 text-xs text-[var(--text-muted)]">
              多站聚合无水印媒体解析与防盗链代理工作台
            </p>
          </div>
        </div>

        {/* Checking State */}
        {authGateStatus === 'checking' && (
          <Card className="flex w-full flex-col items-center gap-3.5 p-7 text-center backdrop-blur-xl">
            <span className="grid size-11 place-items-center rounded-[14px] bg-[var(--accent-soft)] text-[var(--accent-text)]">
              <Loader2 className="size-5 animate-spin" />
            </span>
            <div className="flex flex-col gap-1">
              <h2 className="m-0 text-sm font-semibold text-[var(--text-primary)]">
                正在校验服务端访问权限
              </h2>
              <p className="m-0 text-xs text-[var(--text-muted)]">
                完成服务端鉴权检测后自动进入工作台…
              </p>
            </div>
          </Card>
        )}

        {/* Offline / Unreachable State */}
        {authGateStatus === 'offline' && (
          <Card className="flex w-full flex-col gap-4 p-6 backdrop-blur-xl">
            <div className="flex items-start gap-3">
              <span className="grid size-10 shrink-0 place-items-center rounded-[12px] bg-[var(--danger-soft)] text-[var(--danger)]">
                <WifiOff className="size-5" />
              </span>
              <div className="min-w-0">
                <h2 className="m-0 text-[0.98rem] font-bold text-[var(--text-primary)]">
                  无法连接到后端服务
                </h2>
                <p className="mt-1 mb-0 text-xs leading-relaxed text-[var(--text-secondary)]">
                  {authGateError ||
                    '服务端健康检查未通过，请确认 OmniClip 服务已启动且网络连通。'}
                </p>
              </div>
            </div>

            <Button
              type="button"
              variant="primary"
              className="w-full"
              onClick={() => void handleRetry()}
              disabled={retrying}
            >
              <RefreshCw
                className={retrying ? 'size-4 animate-spin' : 'size-4'}
              />
              <span>{retrying ? '正在重试连接…' : '重新检测服务连接'}</span>
            </Button>
          </Card>
        )}

        {/* Locked Unlock Gate Form */}
        {authGateStatus === 'locked' && (
          <Card className="flex w-full flex-col gap-4.5 p-6 backdrop-blur-xl">
            <div className="flex items-start gap-3">
              <span className="bg-gradient-brand grid size-10 shrink-0 place-items-center rounded-[12px] text-white shadow-[0_10px_22px_-8px_var(--accent-glow)]">
                <KeyRound className="size-4.5" />
              </span>
              <div className="min-w-0">
                <h2 className="m-0 text-[1rem] leading-snug font-bold text-[var(--text-primary)]">
                  输入访问密钥解锁工作台
                </h2>
                <p className="mt-1 mb-0 text-xs leading-relaxed text-[var(--text-secondary)]">
                  当前实例已开启服务端{' '}
                  <code className="rounded bg-[var(--bg-subtle)] px-1.25 py-0.5 text-[0.71rem] text-[var(--text-primary)]">
                    API_KEY
                  </code>{' '}
                  鉴权保护，需通过服务端实测校验后方可进入。
                </p>
              </div>
            </div>

            {authGateError && (
              <Alert variant="destructive" className="px-3.5 py-2.5">
                <div className="flex min-w-0 items-start gap-2.5">
                  <AlertTriangle className="mt-0.5 size-4 shrink-0 text-[var(--danger)]" />
                  <div className="min-w-0">
                    <AlertTitle className="text-xs">密钥校验未通过</AlertTitle>
                    <AlertDescription className="mt-0.5 text-xs">
                      {authGateError}
                    </AlertDescription>
                  </div>
                </div>
              </Alert>
            )}

            <form
              onSubmit={(e) => void handleSubmit(e)}
              className="flex flex-col gap-4"
            >
              <div className="flex flex-col gap-1.75">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="gateInputApiKey">
                    <span>服务端访问密钥</span>
                    <code className="rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[0.71rem] font-normal text-[var(--text-secondary)]">
                      API_KEY
                    </code>
                  </Label>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => setShowSecret((prev) => !prev)}
                    aria-label={showSecret ? '隐藏密钥明文' : '显示密钥明文'}
                  >
                    {showSecret ? (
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
                  id="gateInputApiKey"
                  name="api_key"
                  type={showSecret ? 'text' : 'password'}
                  autoFocus
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="请输入部署时配置的 API_KEY"
                  value={apiKeyDraft}
                  onChange={(e) => setApiKeyDraft(e.target.value)}
                  disabled={submitting}
                  className="h-10 font-mono text-xs"
                />
              </div>

              <Button
                type="submit"
                variant="primary"
                className="h-10 w-full"
                disabled={submitting || !apiKeyDraft.trim()}
              >
                {submitting ? (
                  <>
                    <Loader2 className="size-4 animate-spin" />
                    <span>正在向服务端校验密钥…</span>
                  </>
                ) : (
                  <>
                    <ShieldCheck className="size-4" />
                    <span>验证并解锁工作台</span>
                  </>
                )}
              </Button>
            </form>

            <div className="rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3.25 py-2.5 text-[0.72rem] leading-relaxed text-[var(--text-muted)]">
              <p className="m-0">
                所有业务解析、扫码认证、下载与代理接口均由 Go 后端强制执行{' '}
                <code className="rounded bg-[var(--bg-surface)] px-1 py-0.5 text-[0.68rem]">
                  API_KEY
                </code>{' '}
                校验与防爆破限流。
              </p>
              <p className="mt-1 mb-0">
                验证通过后密钥仅暂存于当前标签页{' '}
                <code className="rounded bg-[var(--bg-surface)] px-1 py-0.5 text-[0.68rem]">
                  sessionStorage
                </code>
                ，关闭标签页自动清除。
              </p>
            </div>
          </Card>
        )}
      </main>
    </div>
  )
}

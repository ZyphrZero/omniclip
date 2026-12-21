import { useState, type FormEvent } from 'react'
import { ArrowRight, Eye, EyeOff, KeyRound, Lock } from 'lucide-react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useApp } from '@/lib/app-context'

interface ApiKeyPromptFormProps {
  initialApiKey: string
  onCancel: () => void
  onOpenFullSettings: () => void
  onSubmitKey: (apiKey: string) => Promise<void>
}

function ApiKeyPromptForm({
  initialApiKey,
  onCancel,
  onOpenFullSettings,
  onSubmitKey,
}: ApiKeyPromptFormProps) {
  const [apiKeyDraft, setApiKeyDraft] = useState(initialApiKey)
  const [showSecret, setShowSecret] = useState(false)
  const [saving, setSaving] = useState(false)

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (saving) return
    setSaving(true)
    try {
      await onSubmitKey(apiKeyDraft)
    } finally {
      setSaving(false)
    }
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col">
      <DialogHeader className="border-b border-[var(--border-subtle)] px-5 py-4 pr-12">
        <div className="flex items-start gap-3">
          <span className="bg-gradient-brand grid size-9.5 shrink-0 place-items-center rounded-[11px] text-white shadow-[0_8px_18px_-8px_var(--accent-glow)]">
            <KeyRound className="size-4.5" />
          </span>
          <div className="min-w-0">
            <DialogTitle className="text-[1.04rem]">
              输入服务端访问密钥
            </DialogTitle>
            <DialogDescription className="mt-1">
              服务端已启用{' '}
              <code className="rounded bg-[var(--bg-subtle)] px-1 py-0.5 text-[0.72rem]">
                API_KEY
              </code>{' '}
              鉴权。在此解锁不会清空或中断当前工作区中正在编辑的链接与选集。
            </DialogDescription>
          </div>
        </div>
      </DialogHeader>

      <div className="flex flex-col gap-3.5 px-5 py-4.5">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="accent">
            <Lock className="size-3" />
            <span>仅限当前标签页 sessionStorage</span>
          </Badge>
          <span className="text-xs text-[var(--text-muted)]">
            关闭浏览器标签页后自动清除
          </span>
        </div>

        <div className="flex flex-col gap-1.75">
          <div className="flex items-center justify-between gap-2">
            <Label htmlFor="modalInputApiKey">
              <span>访问密钥</span>
              <code className="rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[0.72rem] font-normal text-[var(--text-secondary)]">
                X-API-Key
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
            id="modalInputApiKey"
            type={showSecret ? 'text' : 'password'}
            autoFocus
            autoComplete="off"
            spellCheck={false}
            placeholder="请输入服务端配置的 API_KEY 访问密钥"
            value={apiKeyDraft}
            onChange={(e) => setApiKeyDraft(e.target.value)}
            className="font-mono text-xs"
          />
        </div>

        <div className="rounded-[11px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2.25">
          <button
            type="button"
            onClick={onOpenFullSettings}
            className="inline-flex cursor-pointer items-center gap-1.5 text-xs font-semibold text-[var(--accent-text)] transition-opacity hover:underline"
          >
            <span>前往完整凭证与 Cookie 设置 →</span>
            <ArrowRight className="sr-only" />
          </button>
          <p className="mt-0.5 mb-0 text-[0.72rem] text-[var(--text-muted)]">
            如需同时配置平台级 Cookie（SESSDATA / MUSIC_U / RedNote）或豆包补充令牌，可在完整设置页集中管理。
          </p>
        </div>
      </div>

      <DialogFooter className="flex-row flex-wrap items-center justify-end gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-5 py-3.5">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onCancel}
          disabled={saving}
        >
          取消
        </Button>
        <Button type="submit" variant="primary" size="sm" disabled={saving}>
          {saving ? '验证并同步中...' : '保存并解锁访问'}
        </Button>
      </DialogFooter>
    </form>
  )
}

export function ApiKeyPromptDialog() {
  const {
    credentials,
    apiKeyPromptOpen,
    closeApiKeyPrompt,
    openCredentialsSettings,
    updateCredentials,
    refreshBilibiliDownloadConfig,
  } = useApp()

  return (
    <Dialog
      open={apiKeyPromptOpen}
      onOpenChange={(open) => {
        if (!open) {
          closeApiKeyPrompt()
        }
      }}
    >
      <DialogContent className="max-h-[90vh] overflow-y-auto p-0 sm:max-w-[460px]">
        {apiKeyPromptOpen && (
          <ApiKeyPromptForm
            initialApiKey={credentials.apiKey || ''}
            onCancel={closeApiKeyPrompt}
            onOpenFullSettings={() => {
              closeApiKeyPrompt()
              openCredentialsSettings()
            }}
            onSubmitKey={async (nextApiKey) => {
              await updateCredentials({
                ...credentials,
                apiKey: nextApiKey,
              })
              await refreshBilibiliDownloadConfig()
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

export { ApiKeyPromptDialog as CredentialsDialog }

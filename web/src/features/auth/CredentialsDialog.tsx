import { useState, type FormEvent } from 'react'
import { Cookie, KeyRound, ShieldCheck } from 'lucide-react'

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
import { Textarea } from '@/components/ui/textarea'
import { useApp } from '@/lib/app-context'
import type { SessionCredentials } from '@/lib/types'

const EMPTY_FORM: SessionCredentials = {
  apiKey: '',
  platformCookie: '',
  rednoteCookie: '',
  tokenSupplement: '',
}

interface CredentialsFormProps {
  initialCredentials: SessionCredentials
  onCancel: () => void
  onSave: (draft: SessionCredentials) => Promise<void>
  onClearAll: () => void
}

function CredentialsForm({
  initialCredentials,
  onCancel,
  onSave,
  onClearAll,
}: CredentialsFormProps) {
  const [draft, setDraft] = useState<SessionCredentials>(() => ({
    apiKey: initialCredentials.apiKey || '',
    platformCookie: initialCredentials.platformCookie || '',
    rednoteCookie: initialCredentials.rednoteCookie || '',
    tokenSupplement: initialCredentials.tokenSupplement || '',
  }))
  const [saving, setSaving] = useState(false)

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (saving) return
    setSaving(true)
    try {
      await onSave(draft)
    } finally {
      setSaving(false)
    }
  }

  const handleClear = () => {
    onClearAll()
    setDraft(EMPTY_FORM)
  }

  return (
    <form onSubmit={handleSubmit} className="flex flex-col">
      <DialogHeader className="border-b border-[var(--border-subtle)] px-5 py-4 pr-12">
        <div className="flex items-start gap-3">
          <span className="bg-gradient-brand grid size-9.5 shrink-0 place-items-center rounded-[11px] text-white shadow-[0_8px_18px_-8px_var(--accent-glow)]">
            <KeyRound className="size-4.5" />
          </span>
          <div className="min-w-0">
            <DialogTitle className="text-[1.06rem]">
              访问密钥与可选请求级凭证
            </DialogTitle>
            <DialogDescription className="mt-1">
              仅暂存于当前标签页内存 /{' '}
              <code className="rounded bg-[var(--bg-subtle)] px-1 py-0.5 text-[0.72rem]">
                sessionStorage
              </code>
              ，绝不写入持久磁盘或外发第三方。
            </DialogDescription>
          </div>
        </div>
      </DialogHeader>

      <div className="flex flex-col gap-3.5 px-5 py-4.5">
        {/* Section 1: Server Access Auth */}
        <section className="flex flex-col gap-3 rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3.5">
          <h3 className="m-0 flex items-center gap-1.75 text-[0.84rem] font-bold text-[var(--text-primary)]">
            <ShieldCheck className="size-4 text-[var(--accent-text)]" />
            <span>服务端访问鉴权</span>
          </h3>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="inputApiKey">
              <span>访问密钥</span>
              <code className="rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[0.72rem] font-normal text-[var(--text-secondary)]">
                X-API-Key
              </code>
            </Label>
            <Input
              id="inputApiKey"
              type="password"
              autoComplete="off"
              placeholder="若服务端配置了 API_KEY 环境变量，请在此填入"
              value={draft.apiKey}
              onChange={(e) =>
                setDraft((prev) => ({ ...prev, apiKey: e.target.value }))
              }
            />
            <span className="text-xs leading-relaxed text-[var(--text-muted)]">
              所有 API 请求自动通过{' '}
              <code className="rounded bg-[var(--bg-subtle)] px-1 py-0.5 text-[0.72rem]">
                X-API-Key
              </code>{' '}
              请求头携带；同源流式代理播放将自动附加鉴权参数。
            </span>
          </div>
        </section>

        {/* Section 2: Platform Request Credentials */}
        <section className="flex flex-col gap-3 rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3.5">
          <h3 className="m-0 flex items-center gap-1.75 text-[0.84rem] font-bold text-[var(--text-primary)]">
            <Cookie className="size-4 text-[var(--accent-text)]" />
            <span>平台请求凭证</span>
            <span className="rounded-full border border-[var(--border-strong)] px-1.75 py-0 text-[0.68rem] font-semibold text-[var(--text-muted)]">
              可选
            </span>
          </h3>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="inputPlatformCookie">
              <span>单次 / 会话覆盖平台 Cookie</span>
              <code className="rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[0.72rem] font-normal text-[var(--text-secondary)]">
                X-Platform-Cookie
              </code>
            </Label>
            <Textarea
              id="inputPlatformCookie"
              rows={2}
              spellCheck={false}
              placeholder="可选：如 B站高码率 SESSDATA、网易云无损 MUSIC_U、豆包或抖音临时 Cookie"
              value={draft.platformCookie}
              onChange={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  platformCookie: e.target.value,
                }))
              }
              className="min-h-17 px-3 py-2 font-mono text-xs"
            />
            <span className="text-xs leading-relaxed text-[var(--text-muted)]">
              服务端严格执行主域隔离（
              <code className="rounded bg-[var(--bg-subtle)] px-1 py-0.5 text-[0.72rem]">
                shareurl.AllowsCredentials
              </code>
              ），短链域绝不发送此 Cookie。
            </span>
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="inputRednoteCookie">
              <span>RedNote 国际版独立 Cookie</span>
              <code className="rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[0.72rem] font-normal text-[var(--text-secondary)]">
                X-Rednote-Cookie
              </code>
            </Label>
            <Input
              id="inputRednoteCookie"
              type="password"
              autoComplete="off"
              placeholder="可选：仅在解析 rednote.com 笔记时生效"
              value={draft.rednoteCookie}
              onChange={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  rednoteCookie: e.target.value,
                }))
              }
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <Label htmlFor="inputTokenSupplement">
              <span>豆包视频补充令牌</span>
              <code className="rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[0.72rem] font-normal text-[var(--text-secondary)]">
                X-Tt-Token-Supplement
              </code>
            </Label>
            <Input
              id="inputTokenSupplement"
              type="password"
              autoComplete="off"
              placeholder="可选：解析豆包直接视频分享时可二选一提供"
              value={draft.tokenSupplement}
              onChange={(e) =>
                setDraft((prev) => ({
                  ...prev,
                  tokenSupplement: e.target.value,
                }))
              }
            />
          </div>
        </section>
      </div>

      <DialogFooter className="flex-row flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-5 py-3.5 sm:justify-between">
        <Button
          type="button"
          variant="destructive-ghost"
          size="sm"
          onClick={handleClear}
          disabled={saving}
        >
          清除全部暂存凭证
        </Button>
        <div className="flex items-center gap-2">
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
            {saving ? '保存中...' : '保存并生效'}
          </Button>
        </div>
      </DialogFooter>
    </form>
  )
}

export function CredentialsDialog() {
  const {
    credentials,
    credentialsModalOpen,
    closeCredentialsModal,
    updateCredentials,
    resetCredentials,
    refreshBilibiliDownloadConfig,
  } = useApp()

  return (
    <Dialog
      open={credentialsModalOpen}
      onOpenChange={(open) => {
        if (!open) {
          closeCredentialsModal()
        }
      }}
    >
      <DialogContent className="max-h-[90vh] overflow-y-auto p-0 sm:max-w-[580px]">
        {credentialsModalOpen && (
          <CredentialsForm
            initialCredentials={credentials}
            onCancel={closeCredentialsModal}
            onClearAll={resetCredentials}
            onSave={async (draft) => {
              await updateCredentials(draft)
              await refreshBilibiliDownloadConfig()
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

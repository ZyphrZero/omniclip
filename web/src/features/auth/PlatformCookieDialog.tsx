import { useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  Eye,
  EyeOff,
  FileUp,
  Info,
  QrCode,
  ShieldCheck,
  Trash2,
} from 'lucide-react'

import { PlatformLogo } from '@/components/icons/platform-logos'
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
import { Textarea } from '@/components/ui/textarea'
import { useApp } from '@/lib/app-context'
import {
  cleanPlatformCookieMap,
  getCookieFieldValue,
  NETSCAPE_DOMAIN_FILTERS,
  parseCookieEntries,
  parseNetscapeCookieFileText,
  PLATFORM_COOKIE_GUIDES,
  setCookieFieldValue,
  validatePlatformCookie,
  type PlatformAuthCardDefinition,
  type PlatformCookieFieldSpec,
} from '@/lib/platform-cookies'
import { showToast } from '@/lib/platforms'
import type {
  AuthSessionInfo,
  CookiePlatformKey,
  PlatformCookieMap,
  QRAuthPlatform,
} from '@/lib/types'
import { cn } from '@/lib/utils'

type InputMode = 'fields' | 'raw'

export interface PlatformCookieDialogProps {
  card: PlatformAuthCardDefinition | null
  initialScope?: CookiePlatformKey | null
  qrSession?: AuthSessionInfo | null
  browserUnavailable?: boolean
  onClose: () => void
  onSwitchToQR?: (platform: QRAuthPlatform) => void
}

interface InnerFormProps {
  card: PlatformAuthCardDefinition
  initialScope?: CookiePlatformKey | null
  qrSession?: AuthSessionInfo | null
  browserUnavailable?: boolean
  onClose: () => void
  onSwitchToQR?: (platform: QRAuthPlatform) => void
}

function PlatformCookieDialogForm({
  card,
  initialScope,
  qrSession,
  browserUnavailable = false,
  onClose,
  onSwitchToQR,
}: InnerFormProps) {
  const { credentials, savePlatformCredentials } = useApp()

  const resolvedInitialScope: CookiePlatformKey =
    initialScope && card.cookieScopes.includes(initialScope)
      ? initialScope
      : card.cookieScopes[0]

  const [activeScope, setActiveScope] =
    useState<CookiePlatformKey>(resolvedInitialScope)

  const [draftCookies, setDraftCookies] = useState<PlatformCookieMap>(() => {
    const map: PlatformCookieMap = {}
    for (const scope of card.cookieScopes) {
      const v = credentials.platformCookies[scope]
      if (v) map[scope] = v
    }
    return map
  })

  const [draftToken, setDraftToken] = useState<string>(() =>
    card.supportsTokenSupplement ? credentials.tokenSupplement || '' : '',
  )

  const [modeByScope, setModeByScope] = useState<
    Partial<Record<CookiePlatformKey, InputMode>>
  >({})
  const [revealed, setRevealed] = useState(false)
  const [tokenRevealed, setTokenRevealed] = useState(false)
  const cookieFileInputRef = useRef<HTMLInputElement | null>(null)

  const guide = PLATFORM_COOKIE_GUIDES[activeScope]
  const rawCookie = draftCookies[activeScope] || ''
  const inputMode: InputMode = guide.supportsFieldMode
    ? (modeByScope[activeScope] ?? guide.defaultInputMode)
    : 'raw'

  const validation = useMemo(
    () => validatePlatformCookie(activeScope, rawCookie),
    [activeScope, rawCookie],
  )

  const guidedFields = useMemo(
    () => guide.fields.filter((f) => f.showInFieldMode),
    [guide],
  )

  const extraCookieCountOutsideFields = useMemo(() => {
    if (!guide.supportsFieldMode || !rawCookie.trim()) return 0
    const entries = parseCookieEntries(rawCookie)
    if (entries.length === 0) return 0
    let extra = 0
    for (const entry of entries) {
      const covered = guidedFields.some((f) => {
        const names = f.aliases ? [f.name, ...f.aliases] : [f.name]
        return f.caseInsensitive
          ? names.some((n) => n.toLowerCase() === entry.name.toLowerCase())
          : names.includes(entry.name)
      })
      if (!covered) extra++
    }
    return extra
  }, [guide.supportsFieldMode, rawCookie, guidedFields])

  const hasSavedForCard = useMemo(() => {
    const anyScope = card.cookieScopes.some((s) =>
      Boolean(credentials.platformCookies[s]?.trim()),
    )
    const anyToken = Boolean(
      card.supportsTokenSupplement && credentials.tokenSupplement?.trim(),
    )
    return anyScope || anyToken
  }, [card, credentials])

  const hasDraftForCard = useMemo(() => {
    const anyScope = card.cookieScopes.some((s) =>
      Boolean(draftCookies[s]?.trim()),
    )
    const anyToken = Boolean(card.supportsTokenSupplement && draftToken.trim())
    return anyScope || anyToken
  }, [card, draftCookies, draftToken])

  const setScopeCookie = (scope: CookiePlatformKey, nextValue: string) => {
    setDraftCookies((prev) => {
      const next: PlatformCookieMap = { ...prev }
      if (nextValue) {
        next[scope] = nextValue
      } else {
        delete next[scope]
      }
      return next
    })
  }

  const handleImportCookieFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    if (file.size > 2 * 1024 * 1024) {
      showToast('cookies.txt 文件过大（上限 2 MB）', 'error')
      return
    }
    try {
      const text = await file.text()
      const parsed = parseNetscapeCookieFileText(
        text,
        NETSCAPE_DOMAIN_FILTERS[activeScope],
      )
      if (!parsed) {
        showToast(
          `未在 ${file.name} 中识别到属于 ${guide.label} 的有效 Netscape Cookie 记录`,
          'error',
        )
        return
      }
      setScopeCookie(activeScope, parsed)
      const count = parseCookieEntries(parsed).length
      showToast(
        `已从 ${file.name} 导入 ${count} 项 ${guide.shortLabel} Cookie（仅存当前会话内存）`,
        'success',
      )
    } catch {
      showToast('读取 cookies.txt 文件失败', 'error')
    }
  }

  const handleGuidedFieldChange = (
    field: PlatformCookieFieldSpec,
    nextInput: string,
  ) => {
    const res = setCookieFieldValue(rawCookie, field, nextInput)
    setScopeCookie(activeScope, res.cookie)
    if (res.autoExtractedKeys.length > 0) {
      const preview = res.autoExtractedKeys.slice(0, 4).join('、')
      const suffix =
        res.autoExtractedKeys.length > 4
          ? ` 等 ${res.autoExtractedKeys.length} 项`
          : ''
      showToast(
        `已自动识别整段 Cookie 并解析 ${preview}${suffix}`,
        'info',
      )
    }
  }

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const mergedCookies: PlatformCookieMap = { ...credentials.platformCookies }
    const cleanedDraft = cleanPlatformCookieMap(draftCookies)

    for (const scope of card.cookieScopes) {
      const val = cleanedDraft[scope]
      if (val) {
        mergedCookies[scope] = val
      } else {
        delete mergedCookies[scope]
      }
    }

    const nextToken = card.supportsTokenSupplement
      ? draftToken.trim()
      : credentials.tokenSupplement

    const cardStillHasAny =
      card.cookieScopes.some((s) => Boolean(mergedCookies[s])) ||
      Boolean(card.supportsTokenSupplement && nextToken)

    savePlatformCredentials(
      {
        platformCookies: mergedCookies,
        tokenSupplement: nextToken,
      },
      cardStillHasAny
        ? `${card.label} 临时凭证已在当前会话生效`
        : `已清除 ${card.label} 临时凭证`,
    )
    onClose()
  }

  const handleClearThisCard = () => {
    const mergedCookies: PlatformCookieMap = { ...credentials.platformCookies }
    for (const scope of card.cookieScopes) {
      delete mergedCookies[scope]
    }
    const nextToken = card.supportsTokenSupplement
      ? ''
      : credentials.tokenSupplement
    savePlatformCredentials(
      {
        platformCookies: mergedCookies,
        tokenSupplement: nextToken,
      },
      `已清除 ${card.label} 临时凭证`,
    )
    onClose()
  }

  const qrLoggedIn = Boolean(qrSession?.logged_in)

  return (
    <form onSubmit={handleSubmit} className="flex max-h-[88vh] flex-col">
      {/* Top Platform Accent Bar */}
      <span
        aria-hidden="true"
        className={cn('block h-[3px] w-full shrink-0', card.topBarClass)}
      />

      <DialogHeader className="shrink-0 border-b border-[var(--border-subtle)] px-5 py-4 pr-12">
        <div className="flex items-center gap-3">
          <PlatformLogo platform={card.id} size="md" />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <DialogTitle className="text-[1.02rem] leading-tight">
                {card.label} · 临时 Cookie
                {card.supportsTokenSupplement ? '与令牌' : ''}
              </DialogTitle>
              <code className="rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[0.68rem] font-normal text-[var(--text-secondary)]">
                {card.supportsTokenSupplement
                  ? 'X-Tt-Token-Supplement / X-Platform-Cookie'
                  : guide.headerName}
              </code>
            </div>
            <DialogDescription className="mt-1 text-[0.73rem]">
              仅暂存于当前浏览器标签页，发起解析/下载时随请求头经服务端仅转发至对应平台受信任主域（服务端不落盘）。
            </DialogDescription>
          </div>
        </div>
      </DialogHeader>

      <div className="flex flex-1 flex-col gap-3.5 overflow-y-auto px-5 py-4">
        {/* QR Session Context Banner (shown for QR-capable platforms) */}
        {card.qrAuth && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-[11px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2 text-xs">
            <div className="flex min-w-0 items-center gap-2 text-[var(--text-secondary)]">
              <QrCode className="size-3.75 shrink-0 text-[var(--accent-text)]" />
              <span className="truncate">
                {qrLoggedIn
                  ? `服务端已有扫码会话${qrSession?.user?.nickname ? `（${qrSession.user.nickname}）` : ''}；保存临时 Cookie 将在当前标签页优先覆盖`
                  : browserUnavailable
                    ? '当前服务端未检测到本机浏览器，建议直接在此填写临时 Cookie'
                    : `${card.shortLabel}支持扫码登录，也可直接在此配置临时 Cookie`}
              </span>
            </div>
            {!qrLoggedIn && !browserUnavailable && onSwitchToQR && (
              <Button
                type="button"
                variant="secondary"
                size="xs"
                onClick={() => onSwitchToQR(card.qrAuth!.authPlatform)}
              >
                <QrCode className="size-3" />
                <span>改用扫码登录</span>
              </Button>
            )}
          </div>
        )}

        {/* Multi-Scope Switcher (Xiaohongshu Domestic vs RedNote International) */}
        {card.cookieScopes.length > 1 && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-[11px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/70 px-3 py-2">
            <div className="inline-flex flex-wrap items-center gap-1.5">
              {card.cookieScopes.map((scope) => {
                const scopeGuide = PLATFORM_COOKIE_GUIDES[scope]
                const selected = activeScope === scope
                const hasVal = Boolean(draftCookies[scope]?.trim())
                return (
                  <button
                    key={scope}
                    type="button"
                    onClick={() => setActiveScope(scope)}
                    className={cn(
                      'inline-flex cursor-pointer items-center gap-1.5 rounded-[8px] border px-2.5 py-1 text-xs font-semibold transition-colors',
                      selected
                        ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface-solid)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                    )}
                  >
                    <span>
                      {scope === 'rednote'
                        ? '国际版 rednote.com'
                        : '国内版 xiaohongshu.com'}
                    </span>
                    <code className="rounded bg-[var(--bg-subtle)] px-1 py-0.25 text-[0.64rem] font-normal">
                      {scopeGuide.headerName}
                    </code>
                    {hasVal && (
                      <span className="size-1.75 rounded-full bg-[var(--success)]" />
                    )}
                  </button>
                )
              })}
            </div>
            <span className="text-[0.7rem] text-[var(--text-muted)]">
              双域名严格隔离
            </span>
          </div>
        )}

        {/* Field Guide & DevTools Acquisition Instructions */}
        <div className="flex flex-col gap-2 rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/55 px-3.25 py-2.75">
          <p className="m-0 text-xs leading-relaxed text-[var(--text-secondary)]">
            <strong className="font-semibold text-[var(--text-primary)]">
              适用场景：
            </strong>
            {guide.whenNeeded}
          </p>

          <div className="flex flex-wrap gap-1.5">
            {card.supportsTokenSupplement && (
              <div
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-[8px] border px-2 py-0.75 text-[0.71rem]',
                  draftToken.trim()
                    ? 'border-[var(--success-border)] bg-[var(--success-soft)] text-[var(--success)]'
                    : 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]',
                )}
              >
                <code className="font-semibold">x-tt-token-supplement</code>
                <span>{draftToken.trim() ? '✓ 已填' : '推荐 · 请求头'}</span>
              </div>
            )}

            {guide.fields.map((field) => {
              const matched = validation.matchedFields.includes(field.name)
              const displayName = field.aliases?.length
                ? `${field.name} / ${field.aliases[0]}`
                : field.name
              return (
                <div
                  key={field.name}
                  title={field.role}
                  className={cn(
                    'inline-flex flex-wrap items-center gap-1.5 rounded-[8px] border px-2 py-0.75 text-[0.71rem]',
                    matched
                      ? 'border-[var(--success-border)] bg-[var(--success-soft)] text-[var(--success)]'
                      : field.requirement === 'required'
                        ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface-solid)] text-[var(--text-secondary)]',
                  )}
                >
                  <code className="font-semibold">{displayName}</code>
                  <span className="text-[0.67rem] opacity-90">
                    {matched
                      ? '✓ 已识别'
                      : field.requirement === 'required'
                        ? '必填'
                        : field.requirement === 'recommended'
                          ? '推荐'
                          : '可选'}
                  </span>
                </div>
              )
            })}
          </div>

          <div className="flex items-start gap-1.75 border-t border-[var(--border-subtle)] pt-2 text-[0.72rem] leading-relaxed text-[var(--text-muted)]">
            <Info className="mt-0.5 size-3.5 shrink-0 text-[var(--accent-text)]" />
            <span>
              <strong className="font-medium text-[var(--text-secondary)]">
                快捷获取：
              </strong>
              {guide.devtoolsPath}（或在 Network → Request Headers 右键{' '}
              <code className="rounded bg-[var(--bg-surface-solid)] px-1 py-0.25 text-[0.67rem]">
                cookie
              </code>{' '}
              → Copy value 直接粘贴，自动识别拆填）
            </span>
          </div>
        </div>

        {/* Doubao Token Supplement Input */}
        {card.supportsTokenSupplement && (
          <div className="flex flex-col gap-2.5">
            <div className="flex flex-col gap-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label htmlFor="dialogTokenSupplement">
                  <span>方式一（推荐）：豆包视频补充令牌</span>
                  <code className="rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[0.69rem] font-normal text-[var(--text-secondary)]">
                    X-Tt-Token-Supplement
                  </code>
                </Label>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => setTokenRevealed((prev) => !prev)}
                >
                  {tokenRevealed ? (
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
                id="dialogTokenSupplement"
                type={tokenRevealed ? 'text' : 'password'}
                autoComplete="off"
                spellCheck={false}
                placeholder="粘贴 get_video_model 请求头中的 x-tt-token-supplement 值"
                value={draftToken}
                onChange={(e) => setDraftToken(e.target.value)}
                className="font-mono text-xs"
              />
            </div>

            <div className="flex items-center gap-2 text-[0.71rem] text-[var(--text-muted)]">
              <span className="h-px flex-1 bg-[var(--border-subtle)]" />
              <span>或（二选一，已填上方令牌此处可留空）</span>
              <span className="h-px flex-1 bg-[var(--border-subtle)]" />
            </div>
          </div>
        )}

        {/* Cookie Input Area (Guided Fields vs Raw Paste) */}
        <div className="flex flex-col gap-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            {guide.supportsFieldMode ? (
              <div
                role="group"
                aria-label="Cookie 录入模式"
                className="inline-flex items-center rounded-[9px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-0.5"
              >
                <button
                  type="button"
                  onClick={() =>
                    setModeByScope((prev) => ({
                      ...prev,
                      [activeScope]: 'fields',
                    }))
                  }
                  className={cn(
                    'cursor-pointer rounded-[7px] px-2.5 py-1 text-xs font-semibold transition-colors',
                    inputMode === 'fields'
                      ? 'bg-[var(--bg-surface-solid)] text-[var(--accent-text)] shadow-xs'
                      : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]',
                  )}
                >
                  按字段填写
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setModeByScope((prev) => ({
                      ...prev,
                      [activeScope]: 'raw',
                    }))
                  }
                  className={cn(
                    'cursor-pointer rounded-[7px] px-2.5 py-1 text-xs font-semibold transition-colors',
                    inputMode === 'raw'
                      ? 'bg-[var(--bg-surface-solid)] text-[var(--accent-text)] shadow-xs'
                      : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]',
                  )}
                >
                  整段 Cookie 粘贴
                </button>
              </div>
            ) : (
              <Label htmlFor={`dialogRawCookie-${activeScope}`}>
                <span>
                  {card.supportsTokenSupplement
                    ? '方式二（备用）：豆包完整 Cookie'
                    : `${guide.label} 完整 Cookie`}
                </span>
              </Label>
            )}

            <div className="flex items-center gap-1.5">
              <input
                ref={cookieFileInputRef}
                id={`cookieFileUpload-${activeScope}`}
                type="file"
                accept=".txt,text/plain"
                onChange={(e) => void handleImportCookieFile(e)}
                className="sr-only"
              />
              <Button
                type="button"
                variant="subtle"
                size="xs"
                title="从本地浏览器插件导出的 Netscape 格式 cookies.txt 导入（纯前端解析，不上传落盘）"
                onClick={() => cookieFileInputRef.current?.click()}
              >
                <FileUp className="size-3.5" />
                <span>导入 cookies.txt</span>
              </Button>

              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => setRevealed((prev) => !prev)}
              >
                {revealed ? (
                  <>
                    <EyeOff className="size-3.5" />
                    <span>隐藏密文</span>
                  </>
                ) : (
                  <>
                    <Eye className="size-3.5" />
                    <span>{inputMode === 'raw' ? '展开明文' : '显示明文'}</span>
                  </>
                )}
              </Button>
            </div>
          </div>

          {inputMode === 'fields' && guide.supportsFieldMode ? (
            <div className="flex flex-col gap-3">
              {guidedFields.map((field) => {
                const fieldVal = getCookieFieldValue(
                  rawCookie,
                  field,
                  guide.acceptsBareValueField,
                )
                const inputId = `dialogField-${activeScope}-${field.name}`
                const labelText = field.aliases?.length
                  ? `${field.name}（或 ${field.aliases[0]}）`
                  : field.name

                return (
                  <div key={field.name} className="flex flex-col gap-1.25">
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <Label htmlFor={inputId} className="gap-1.5">
                        <code className="rounded border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[0.74rem] font-semibold text-[var(--text-primary)]">
                          {labelText}
                        </code>
                        <Badge
                          variant={
                            fieldVal
                              ? 'success'
                              : field.requirement === 'required'
                                ? 'accent'
                                : 'neutral'
                          }
                          className="px-1.75 py-0 text-[0.65rem]"
                        >
                          {fieldVal
                            ? '已填'
                            : field.requirement === 'required'
                              ? '必填'
                              : '推荐'}
                        </Badge>
                      </Label>
                      <span className="text-[0.7rem] text-[var(--text-muted)]">
                        {field.role}
                      </span>
                    </div>

                    <Input
                      id={inputId}
                      type={revealed ? 'text' : 'password'}
                      autoComplete="off"
                      spellCheck={false}
                      placeholder={field.placeholder}
                      value={fieldVal}
                      onChange={(e) =>
                        handleGuidedFieldChange(field, e.target.value)
                      }
                      className="font-mono text-xs"
                    />
                  </div>
                )
              })}

              <p className="m-0 text-[0.71rem] text-[var(--text-muted)]">
                直接粘贴对应字段的值（无需手写{' '}
                <code className="rounded bg-[var(--bg-subtle)] px-1 py-0.25 text-[0.68rem]">
                  {guidedFields[0]?.name}=
                </code>
                ），或直接粘贴整段 Cookie 自动识别拆填。
                {extraCookieCountOutsideFields > 0 && (
                  <>
                    {' '}
                    已保留其余 {extraCookieCountOutsideFields} 个附加字段。
                  </>
                )}
              </p>
            </div>
          ) : revealed ? (
            <Textarea
              id={`dialogRawCookie-${activeScope}`}
              rows={3}
              spellCheck={false}
              placeholder={guide.rawPlaceholder}
              value={rawCookie}
              onChange={(e) => setScopeCookie(activeScope, e.target.value)}
              className="min-h-22 px-3 py-2 font-mono text-xs"
            />
          ) : (
            <Input
              id={`dialogRawCookie-${activeScope}`}
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder={guide.rawPlaceholder}
              value={rawCookie}
              onChange={(e) => setScopeCookie(activeScope, e.target.value)}
              className="font-mono text-xs"
            />
          )}
        </div>

        {/* Real-Time Validation Feedback */}
        {validation.status === 'warning' && (
          <div className="flex items-start gap-2 rounded-[10px] border border-[var(--warning-border)] bg-[var(--warning-soft)] px-3 py-2 text-xs leading-relaxed text-[var(--warning)]">
            <AlertTriangle className="mt-0.5 size-3.75 shrink-0" />
            <div className="flex flex-col gap-0.5">
              {validation.warnings.map((msg) => (
                <span key={msg}>{msg}</span>
              ))}
            </div>
          </div>
        )}

        {validation.status === 'ok' && (
          <div className="flex flex-wrap items-center gap-1.5 rounded-[10px] border border-[var(--success-border)] bg-[var(--success-soft)] px-3 py-1.75 text-xs text-[var(--success)]">
            <CheckCircle2 className="size-3.5 shrink-0" />
            <span className="font-medium">{validation.summary}</span>
            {validation.keyNames.length > 0 && (
              <span className="ml-auto flex flex-wrap items-center gap-1 text-[0.67rem] opacity-90">
                {validation.keyNames.slice(0, 6).map((k) => (
                  <code
                    key={k}
                    className="rounded border border-[var(--success-border)] bg-[var(--bg-surface-solid)]/60 px-1.25 py-0.25 text-[var(--text-secondary)]"
                  >
                    {k}
                  </code>
                ))}
                {validation.keyNames.length > 6 && (
                  <span>+{validation.keyNames.length - 6}</span>
                )}
              </span>
            )}
          </div>
        )}

        {card.supportsTokenSupplement &&
          !rawCookie.trim() &&
          draftToken.trim() && (
            <div className="flex items-center gap-1.75 rounded-[10px] border border-[var(--success-border)] bg-[var(--success-soft)] px-3 py-1.75 text-xs text-[var(--success)]">
              <CheckCircle2 className="size-3.5 shrink-0" />
              <span className="font-medium">
                已填入豆包 X-Tt-Token-Supplement 补充令牌
              </span>
            </div>
          )}

        <div className="text-[0.71rem] text-[var(--text-muted)]">
          服务端永久配置环境变量：
          <code className="ml-1 rounded bg-[var(--bg-subtle)] px-1.25 py-0.25 text-[0.68rem]">
            {guide.envVar}
          </code>
          {card.supportsTokenSupplement && (
            <>
              {' / '}
              <code className="rounded bg-[var(--bg-subtle)] px-1.25 py-0.25 text-[0.68rem]">
                DOUBAO_TOKEN_SUPPLEMENT
              </code>
            </>
          )}
        </div>
      </div>

      <DialogFooter className="shrink-0 flex-row flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-5 py-3">
        <div>
          {(hasSavedForCard || hasDraftForCard) && (
            <Button
              type="button"
              variant="destructive-ghost"
              size="sm"
              onClick={handleClearThisCard}
            >
              <Trash2 className="size-3.5" />
              <span>清空本平台</span>
            </Button>
          )}
        </div>

        <div className="flex items-center gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            取消
          </Button>
          <Button type="submit" variant="primary" size="sm">
            <ShieldCheck className="size-4" />
            <span>保存并生效</span>
          </Button>
        </div>
      </DialogFooter>
    </form>
  )
}

export function PlatformCookieDialog({
  card,
  initialScope,
  qrSession,
  browserUnavailable,
  onClose,
  onSwitchToQR,
}: PlatformCookieDialogProps) {
  return (
    <Dialog
      open={card !== null}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent className="gap-0 overflow-hidden p-0 sm:max-w-[560px]">
        {card && (
          <PlatformCookieDialogForm
            key={`${card.id}:${initialScope || card.cookieScopes[0]}`}
            card={card}
            initialScope={initialScope}
            qrSession={qrSession}
            browserUnavailable={browserUnavailable}
            onClose={onClose}
            onSwitchToQR={onSwitchToQR}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

import { useSyncExternalStore } from 'react'
import { X } from 'lucide-react'

import { cn } from '@/lib/utils'

export type ToastVariant = 'info' | 'success' | 'error' | 'warning'

export interface ShowToastOptions {
  durationMs?: number
  actionLabel?: string
  onAction?: () => void
}

export interface ToastItem {
  id: string
  message: string
  variant: ToastVariant
  actionLabel?: string
  onAction?: () => void
  createdAt: number
}

const MAX_VISIBLE_TOASTS = 5

let toastCounter = 0
let toastItems: ToastItem[] = []
const toastTimers = new Map<string, ReturnType<typeof setTimeout>>()
const toastSubscribers = new Set<() => void>()

function emitToastChange() {
  for (const listener of toastSubscribers) {
    listener()
  }
}

function subscribeToasts(listener: () => void) {
  toastSubscribers.add(listener)
  return () => {
    toastSubscribers.delete(listener)
  }
}

function getToastSnapshot(): ToastItem[] {
  return toastItems
}

export function dismissToast(id: string) {
  const timer = toastTimers.get(id)
  if (timer) {
    clearTimeout(timer)
    toastTimers.delete(id)
  }
  const next = toastItems.filter((item) => item.id !== id)
  if (next.length !== toastItems.length) {
    toastItems = next
    emitToastChange()
  }
}

export function clearToasts() {
  for (const timer of toastTimers.values()) {
    clearTimeout(timer)
  }
  toastTimers.clear()
  if (toastItems.length > 0) {
    toastItems = []
    emitToastChange()
  }
}

export function showToast(
  message: string,
  variant: ToastVariant = 'info',
  options: ShowToastOptions = {},
): string {
  const id = `toast_${Date.now()}_${++toastCounter}`
  const hasAction = Boolean(options.actionLabel) && typeof options.onAction === 'function'
  const durationMs =
    typeof options.durationMs === 'number' && Number.isFinite(options.durationMs) && options.durationMs > 0
      ? options.durationMs
      : hasAction
        ? 5600
        : 3200

  const item: ToastItem = {
    id,
    message: String(message ?? ''),
    variant,
    actionLabel: hasAction ? options.actionLabel : undefined,
    onAction: hasAction ? options.onAction : undefined,
    createdAt: Date.now(),
  }

  const next = [...toastItems, item]
  if (next.length > MAX_VISIBLE_TOASTS) {
    const evicted = next.splice(0, next.length - MAX_VISIBLE_TOASTS)
    for (const old of evicted) {
      const oldTimer = toastTimers.get(old.id)
      if (oldTimer) {
        clearTimeout(oldTimer)
        toastTimers.delete(old.id)
      }
    }
  }
  toastItems = next
  emitToastChange()

  const timer = setTimeout(() => {
    dismissToast(id)
  }, durationMs)
  toastTimers.set(id, timer)

  return id
}

export function useToast() {
  const toasts = useSyncExternalStore(
    subscribeToasts,
    getToastSnapshot,
    getToastSnapshot,
  )

  return {
    toasts,
    showToast,
    dismissToast,
    clearToasts,
  }
}

const DOT_STYLES: Record<ToastVariant, string> = {
  success: 'bg-[var(--success)] shadow-[0_0_0_4px_var(--success-soft)]',
  error: 'bg-[var(--danger)] shadow-[0_0_0_4px_var(--danger-soft)]',
  warning: 'bg-[var(--warning)] shadow-[0_0_0_4px_var(--warning-soft)]',
  info: 'bg-[var(--accent)] shadow-[0_0_0_4px_var(--accent-soft)]',
}

export function Toaster({ className }: { className?: string }) {
  const { toasts } = useToast()

  if (toasts.length === 0) {
    return null
  }

  return (
    <div
      data-slot="toaster"
      aria-live="polite"
      aria-atomic="false"
      className={cn(
        'fixed right-4 bottom-4 z-120 flex max-w-[calc(100vw-2rem)] flex-col gap-2.5 sm:right-5 sm:bottom-5 sm:max-w-[420px]',
        className,
      )}
    >
      {toasts.map((item) => (
        <div
          key={item.id}
          role={item.variant === 'error' ? 'alert' : 'status'}
          className={cn(
            'relative flex flex-wrap items-center justify-between gap-2.5 rounded-[12px] border bg-[var(--bg-surface-solid)] py-2.5 pr-3 pl-9 text-[0.84rem] text-[var(--text-primary)] shadow-[var(--shadow-pop)] transition-all',
            item.variant === 'error'
              ? 'border-[var(--danger-border)]'
              : item.variant === 'warning'
                ? 'border-[var(--warning-border)]'
                : 'border-[var(--border-strong)]',
          )}
        >
          <span
            aria-hidden="true"
            className={cn(
              ' absolute top-1/2 left-3.5 size-2.25 -translate-y-1/2 rounded-full',
              DOT_STYLES[item.variant],
            )}
          />
          <span className="min-w-0 flex-1 leading-snug break-words">
            {item.message}
          </span>
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            {item.actionLabel && item.onAction && (
              <button
                type="button"
                onClick={() => {
                  const action = item.onAction
                  dismissToast(item.id)
                  action?.()
                }}
                className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.75 py-1 text-xs font-semibold whitespace-nowrap text-[var(--accent-text)] transition-colors hover:border-[var(--accent)] hover:bg-[var(--accent)] hover:text-white focus-visible:ring-2 focus-visible:ring-[var(--border-focus)] focus-visible:outline-none"
              >
                {item.actionLabel}
              </button>
            )}
            <button
              type="button"
              onClick={() => dismissToast(item.id)}
              aria-label="关闭提示"
              className="inline-flex size-6 cursor-pointer items-center justify-center rounded-[7px] text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--border-focus)] focus-visible:outline-none"
            >
              <X className="size-3.5" />
            </button>
          </div>
        </div>
      ))}
    </div>
  )
}

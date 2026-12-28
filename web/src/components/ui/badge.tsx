import * as React from 'react'
import { Slot } from '@radix-ui/react-slot'
import { cva, type VariantProps } from 'class-variance-authority'

import type { PlatformId } from '@/lib/types'
import { cn } from '@/lib/utils'

const PLATFORM_BADGE_CLASSES: Record<PlatformId, string> = {
  douyin: 'plat-badge-douyin',
  douyinhome: 'plat-badge-douyinhome',
  xiaohongshu: 'plat-badge-xiaohongshu',
  bilibili: 'plat-badge-bilibili',
  kuaishou: 'plat-badge-kuaishou',
  weibo: 'plat-badge-weibo',
  doubao: 'plat-badge-doubao',
  jimeng: 'plat-badge-jimeng',
  netease: 'plat-badge-netease',
  toutiao: 'plat-badge-toutiao',
  pipixia: 'plat-badge-pipixia',
  pipigx: 'plat-badge-pipigx',
  zuiyou: 'plat-badge-zuiyou',
  twitter: 'plat-badge-twitter',
}

const badgeVariants = cva(
  'inline-flex items-center justify-center gap-1.25 rounded-full border px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap shrink-0 [&>svg]:size-3 [&>svg]:pointer-events-none transition-colors',
  {
    variants: {
      variant: {
        default:
          'bg-[var(--accent-soft)] text-[var(--accent-text)] border-[var(--accent-border)]',
        accent:
          'bg-[var(--accent-soft)] text-[var(--accent-text)] border-[var(--accent-border)]',
        secondary:
          'bg-[var(--bg-subtle)] text-[var(--text-secondary)] border-[var(--border-subtle)]',
        neutral:
          'bg-[var(--bg-subtle)] text-[var(--text-secondary)] border-[var(--border-subtle)]',
        success:
          'bg-[var(--success-soft)] text-[var(--success)] border-[var(--success-border)]',
        warning:
          'bg-[var(--warning-soft)] text-[var(--warning)] border-[var(--warning-border)]',
        warn:
          'bg-[var(--warning-soft)] text-[var(--warning)] border-[var(--warning-border)]',
        destructive:
          'bg-[var(--danger-soft)] text-[var(--danger)] border-[var(--danger-border)]',
        danger:
          'bg-[var(--danger-soft)] text-[var(--danger)] border-[var(--danger-border)]',
        outline:
          'border-[var(--border-strong)] text-[var(--text-primary)] bg-transparent',
        bili: 'plat-badge-bilibili',
        vip: 'badge-bili-vip',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
)

export interface BadgeProps
  extends React.ComponentProps<'span'>,
    VariantProps<typeof badgeVariants> {
  asChild?: boolean
  platform?: PlatformId | string
}

function Badge({
  className,
  variant,
  platform,
  asChild = false,
  ...props
}: BadgeProps) {
  const Comp = asChild ? Slot : 'span'
  const platKey = platform ? (platform.toLowerCase() as PlatformId) : undefined
  const platClass = platKey ? PLATFORM_BADGE_CLASSES[platKey] : undefined

  return (
    <Comp
      data-slot="badge"
      className={cn(
        badgeVariants({ variant }),
        platClass,
        className,
      )}
      {...props}
    />
  )
}

export { Badge, badgeVariants, PLATFORM_BADGE_CLASSES }

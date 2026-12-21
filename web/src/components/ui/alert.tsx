import * as React from 'react'
import { cva, type VariantProps } from 'class-variance-authority'

import { cn } from '@/lib/utils'

const alertVariants = cva(
  'relative flex w-full flex-wrap items-center justify-between gap-3 rounded-[16px] border px-4 py-3 text-sm transition-colors',
  {
    variants: {
      variant: {
        default:
          'bg-[var(--bg-surface)] border-[var(--border-subtle)] text-[var(--text-primary)]',
        accent:
          'bg-[var(--accent-soft)] border-[var(--accent-border)] text-[var(--text-primary)]',
        warning:
          'bg-[var(--warning-soft)] border-[var(--warning-border)] text-[var(--text-primary)]',
        destructive:
          'bg-[var(--danger-soft)] border-[var(--danger-border)] text-[var(--text-primary)]',
        success:
          'bg-[var(--success-soft)] border-[var(--success-border)] text-[var(--text-primary)]',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
)

function Alert({
  className,
  variant,
  ...props
}: React.ComponentProps<'div'> & VariantProps<typeof alertVariants>) {
  return (
    <div
      data-slot="alert"
      role="alert"
      className={cn(alertVariants({ variant }), className)}
      {...props}
    />
  )
}

function AlertTitle({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="alert-title"
      className={cn('leading-snug font-semibold tracking-tight', className)}
      {...props}
    />
  )
}

function AlertDescription({
  className,
  ...props
}: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="alert-description"
      className={cn('text-xs leading-relaxed text-[var(--text-secondary)]', className)}
      {...props}
    />
  )
}

export { Alert, AlertTitle, AlertDescription, alertVariants }

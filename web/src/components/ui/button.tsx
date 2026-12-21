import * as React from 'react'
import { Slot } from '@radix-ui/react-slot'
import { cva, type VariantProps } from 'class-variance-authority'

import { cn } from '@/lib/utils'

const buttonVariants = cva(
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-[10px] border border-transparent text-sm font-medium transition-all duration-150 cursor-pointer select-none disabled:pointer-events-none disabled:opacity-55 [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4 shrink-0 [&_svg]:shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70 active:translate-y-px",
  {
    variants: {
      variant: {
        default:
          'bg-gradient-brand text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.2),0_8px_20px_-8px_var(--accent-glow)] hover:brightness-108',
        primary:
          'bg-gradient-brand text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.2),0_8px_20px_-8px_var(--accent-glow)] hover:brightness-108',
        destructive:
          'bg-destructive text-destructive-foreground shadow-xs hover:bg-destructive/90',
        'destructive-ghost':
          'bg-[var(--danger-soft)] text-[var(--danger)] border-[var(--danger-border)] hover:bg-[var(--danger)] hover:border-[var(--danger)] hover:text-white',
        outline:
          'border-[var(--border-strong)] bg-background text-foreground shadow-xs hover:border-[var(--accent-border)] hover:bg-[var(--accent-soft)] hover:text-[var(--accent-text)]',
        secondary:
          'bg-[var(--bg-elevated)] text-[var(--text-primary)] border-[var(--border-strong)] hover:border-[var(--accent-border)] hover:bg-[var(--accent-soft)] hover:text-[var(--accent-text)]',
        subtle:
          'bg-[var(--bg-subtle)] text-[var(--text-secondary)] border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]',
        ghost:
          'bg-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
        'ghost-light':
          'bg-white/12 text-white border-white/15 hover:bg-white/22',
        bili:
          'plat-badge-bilibili font-semibold hover:brightness-110',
        link: 'text-[var(--accent-text)] underline-offset-4 hover:underline',
      },
      size: {
        default: 'h-9 px-3.5 py-2 text-[0.86rem]',
        xs: 'h-7 rounded-[8px] px-2.5 py-1 text-xs gap-1.5',
        sm: 'h-8 rounded-[9px] px-3 py-1.5 text-[0.82rem] gap-1.5',
        lg: 'h-10.5 rounded-[12px] px-5 py-2.5 text-[0.92rem] font-semibold',
        icon: 'size-9 rounded-[10px] p-0',
        'icon-sm': 'size-8 rounded-[9px] p-0',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  },
)

export interface ButtonProps
  extends React.ComponentProps<'button'>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean
}

function Button({
  className,
  variant,
  size,
  asChild = false,
  ...props
}: ButtonProps) {
  const Comp = asChild ? Slot : 'button'

  return (
    <Comp
      data-slot="button"
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  )
}

export { Button, buttonVariants }

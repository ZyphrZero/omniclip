import * as React from 'react'
import * as ProgressPrimitive from '@radix-ui/react-progress'

import { cn } from '@/lib/utils'

export interface ProgressProps
  extends React.ComponentProps<typeof ProgressPrimitive.Root> {
  indicatorClassName?: string
  striped?: boolean
  status?: 'default' | 'completed' | 'paused' | 'failed'
}

function Progress({
  className,
  value = 0,
  indicatorClassName,
  striped = false,
  status = 'default',
  ...props
}: ProgressProps) {
  const clamped = Math.max(0, Math.min(100, Number(value) || 0))

  const statusClasses =
    status === 'completed'
      ? 'bg-[var(--success)] shadow-[0_0_10px_var(--success-soft)]'
      : status === 'paused'
        ? 'bg-[var(--warning)] shadow-none'
        : status === 'failed'
          ? 'bg-[var(--danger)] shadow-none'
          : striped
            ? 'bili-progress-striped shadow-[0_0_12px_var(--accent-glow)]'
            : 'bg-gradient-brand shadow-[0_0_12px_var(--accent-glow)]'

  return (
    <ProgressPrimitive.Root
      data-slot="progress"
      value={clamped}
      className={cn(
        'relative h-2 w-full overflow-hidden rounded-full bg-[var(--bg-hover)]',
        className,
      )}
      {...props}
    >
      <ProgressPrimitive.Indicator
        data-slot="progress-indicator"
        className={cn(
          'h-full rounded-full transition-[width] duration-250 ease-out',
          statusClasses,
          indicatorClassName,
        )}
        style={{ width: `${clamped}%` }}
      />
    </ProgressPrimitive.Root>
  )
}

export { Progress }

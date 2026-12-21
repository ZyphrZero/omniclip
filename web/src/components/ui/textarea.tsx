import * as React from 'react'

import { cn } from '@/lib/utils'

function Textarea({ className, ...props }: React.ComponentProps<'textarea'>) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        'flex min-h-24 w-full rounded-[12px] border border-[var(--border-strong)] bg-[var(--bg-input)] px-4 py-3 text-[0.92rem] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-all duration-150 outline-none hover:not-disabled:border-[var(--accent-border)] focus-visible:border-[var(--border-focus)] focus-visible:ring-4 focus-visible:ring-[var(--accent-soft)] disabled:cursor-not-allowed disabled:opacity-50',
        className,
      )}
      {...props}
    />
  )
}

export { Textarea }

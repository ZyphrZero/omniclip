import { cn } from '@/lib/utils'

export interface AppFooterProps {
  className?: string
}

export function AppFooter({ className }: AppFooterProps) {
  return (
    <footer
      className={cn(
        'px-4 pt-4 pb-6 text-center text-xs text-[var(--text-muted)] sm:px-6 xl:px-9',
        className,
      )}
    >
      <p className="mx-auto max-w-[1108px] border-t border-[var(--border-subtle)] pt-4.5 leading-relaxed">
        OmniClip 聚影 · 统一 JSON 格式 3.0 · 零第三方依赖单二进制架构 · 仅供技术学习交流，解析内容权益归原作者与平台所有
      </p>
    </footer>
  )
}

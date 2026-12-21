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
      <p className="mx-auto max-w-[1140px] border-t border-[var(--border-subtle)] pt-4.5 leading-relaxed">
        OmniClip 聚影 · 媒体解析中心 &amp; B 站选集下载工作站 · 统一 JSON 格式 3.0 · 零第三方 Go 依赖单二进制架构
      </p>
    </footer>
  )
}

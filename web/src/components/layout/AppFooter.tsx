import { ExternalLink, GitCommitHorizontal } from 'lucide-react'

import {
  GITHUB_REPO_URL,
  GitHubMarkIcon,
} from '@/components/icons/github-link'
import { useApp } from '@/lib/app-context'
import { COMMIT_LOG_META } from '@/lib/commit-log'
import { cn } from '@/lib/utils'

export interface AppFooterProps {
  className?: string
}

export function AppFooter({ className }: AppFooterProps) {
  const { openCommitLog } = useApp()

  return (
    <footer
      className={cn(
        'px-4 pt-4 pb-6 text-center text-xs text-[var(--text-muted)] sm:px-6 xl:px-9',
        className,
      )}
    >
      <div className="mx-auto flex max-w-[1140px] flex-wrap items-center justify-center gap-x-3 gap-y-1.5 border-t border-[var(--border-subtle)] pt-4.5 leading-relaxed">
        <span>
          OmniClip 聚影 · 媒体解析中心 &amp; B 站选集下载工作站 · 统一 JSON 格式 3.0 · 零第三方 Go 依赖单二进制架构
        </span>
        <span aria-hidden="true" className="opacity-45">
          ·
        </span>
        <button
          type="button"
          onClick={openCommitLog}
          className="inline-flex min-h-6 cursor-pointer items-center gap-1.25 rounded-md px-1 font-medium text-[var(--text-secondary)] transition-colors outline-none hover:text-[var(--accent-text)] focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]"
        >
          <GitCommitHorizontal
            aria-hidden="true"
            className="size-3.5 shrink-0"
          />
          <span>更新记录</span>
          {COMMIT_LOG_META.latestCommit && (
            <code className="rounded bg-[var(--bg-subtle)] px-1.25 py-px font-mono text-[0.68rem] text-[var(--text-muted)]">
              {COMMIT_LOG_META.latestCommit.shortHash}
            </code>
          )}
        </button>
        <span aria-hidden="true" className="opacity-45">
          ·
        </span>
        <a
          href={GITHUB_REPO_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex min-h-6 items-center gap-1.25 font-medium text-[var(--text-secondary)] transition-colors hover:text-[var(--accent-text)]"
        >
          <GitHubMarkIcon className="size-3.5 shrink-0" />
          <span>GitHub 开源仓库</span>
          <ExternalLink className="size-3 shrink-0 opacity-75" />
        </a>
      </div>
    </footer>
  )
}

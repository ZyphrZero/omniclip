import { useState, type ReactNode } from 'react'
import { GitCommitHorizontal, Menu, Moon, Sun } from 'lucide-react'

import {
  GITHUB_REPO_URL,
  GitHubMarkIcon,
} from '@/components/icons/github-link'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@/components/ui/dialog'
import { useApp } from '@/lib/app-context'
import { getConfiguredCredentialPlatforms } from '@/lib/platform-cookies'
import { cn } from '@/lib/utils'

import { AppFooter } from './AppFooter'
import {
  AppSidebar,
  getHealthPresentation,
  STUDIO_DOMAINS,
} from './AppSidebar'
import { WorkspaceHeader } from './WorkspaceHeader'

export interface AppShellProps {
  children: ReactNode
  headerBanner?: ReactNode
  className?: string
}

export function AppShell({ children, headerBanner, className }: AppShellProps) {
  const {
    theme,
    toggleTheme,
    route,
    navigate,
    openCommitLog,
    credentials,
    healthStatus,
    platformCount,
    anyAuthLoggedIn,
    activeDownloadsCount,
  } = useApp()

  const configuredCookieCount = getConfiguredCredentialPlatforms(credentials).length

  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
  const health = getHealthPresentation(healthStatus, platformCount)

  return (
    <>
      {/* Ambient Background Accents */}
      <div className="ambient-bg" aria-hidden="true">
        <div className="ambient-orb orb-1" />
        <div className="ambient-orb orb-2" />
        <div className="ambient-grid" />
      </div>

      <div
        className={cn(
          'relative z-1 grid min-h-screen grid-cols-1 lg:grid-cols-[264px_minmax(0,1fr)]',
          className,
        )}
      >
        {/* Desktop Domain Sidebar */}
        <div className="hidden lg:block">
          <AppSidebar mode="desktop" />
        </div>

        {/* Main Workspace Column */}
        <div className="flex min-h-screen min-w-0 flex-col">
          {/* Mobile / Tablet Top Domain Bar (< lg) */}
          <header className="flex flex-col gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-3.5 pt-2.5 pb-2 backdrop-blur-xl backdrop-saturate-140 lg:hidden">
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => setMobileMenuOpen(true)}
                  aria-label="打开全部分类菜单"
                  className="border border-[var(--border-subtle)] bg-[var(--bg-subtle)]"
                >
                  <Menu className="size-4" />
                </Button>

                <img
                  src="/ui/favicon.svg"
                  alt=""
                  width={30}
                  height={30}
                  className="size-7.5 shrink-0 rounded-[8.5px] shadow-[0_2px_6px_rgba(15,23,42,0.14)]"
                />
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate text-[0.96rem] font-extrabold tracking-tight text-[var(--text-primary)]">
                    OmniClip
                  </span>
                  <span className="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-badge-neutral)] px-1.5 py-0.5 text-[0.63rem] leading-none font-semibold text-[var(--text-secondary)]">
                    聚影
                  </span>
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                <div
                  title={health.label}
                  className={cn(
                    'inline-flex h-8 items-center justify-center gap-1.75 rounded-[9px] border px-2 text-xs text-[var(--text-secondary)]',
                    health.pillClass,
                  )}
                >
                  <span
                    aria-hidden="true"
                    className={cn(
                      'size-2 shrink-0 rounded-full',
                      health.dotClass,
                    )}
                  />
                  <span className="hidden max-w-[150px] truncate sm:inline">
                    {health.label}
                  </span>
                </div>

                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  onClick={openCommitLog}
                  aria-label="查看 Commit 更新记录"
                  title="Commit 更新记录"
                  className="border border-[var(--border-subtle)] bg-[var(--bg-subtle)]"
                >
                  <GitCommitHorizontal className="size-4" />
                </Button>

                <Button
                  asChild
                  variant="ghost"
                  size="icon-sm"
                  className="border border-[var(--border-subtle)] bg-[var(--bg-subtle)]"
                >
                  <a
                    href={GITHUB_REPO_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label="访问 GitHub 开源仓库"
                    title="GitHub 开源仓库 · ZyphrZero/omniclip"
                  >
                    <GitHubMarkIcon className="size-4" />
                  </a>
                </Button>

                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  onClick={toggleTheme}
                  aria-label="切换深浅色主题"
                  title="切换深色 / 浅色主题"
                  className="border border-[var(--border-subtle)] bg-[var(--bg-subtle)]"
                >
                  {theme === 'dark' ? (
                    <Sun className="size-4" />
                  ) : (
                    <Moon className="size-4" />
                  )}
                </Button>
              </div>
            </div>

            {/* Mobile 3-Domain Switcher Strip */}
            <nav
              aria-label="功能域快捷切换"
              className="grid grid-cols-3 gap-1.5 rounded-[11px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-1"
            >
              {STUDIO_DOMAINS.map((domain) => {
                const Icon = domain.icon
                const isDomainActive = route.view === domain.view
                return (
                  <button
                    key={domain.view}
                    type="button"
                    onClick={() => navigate(domain.view)}
                    aria-current={isDomainActive ? 'page' : undefined}
                    className={cn(
                      'inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-[8px] border px-2 py-1.25 text-xs font-semibold transition-all outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]',
                      isDomainActive
                        ? 'border-[var(--border-nav-active)] bg-[var(--bg-nav-active)] text-[var(--text-primary)] [box-shadow:var(--shadow-nav-active)]'
                        : 'border-transparent bg-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                    )}
                  >
                    <Icon
                      aria-hidden="true"
                      className={cn('size-3.5 shrink-0', domain.iconColorClass)}
                    />
                    <span className="truncate">{domain.shortTitle}</span>
                    {domain.view === 'bili' && activeDownloadsCount > 0 && (
                      <Badge
                        variant="accent"
                        className="px-1.25 py-0 text-[0.62rem] leading-4 font-bold tabular-nums"
                      >
                        {activeDownloadsCount}
                      </Badge>
                    )}
                    {domain.view === 'settings' &&
                      (anyAuthLoggedIn || configuredCookieCount > 0) && (
                        <span
                          aria-hidden="true"
                          className="size-1.75 shrink-0 rounded-full bg-[var(--success)]"
                        />
                      )}
                  </button>
                )
              })}
            </nav>
          </header>

          {/* Sticky Two-Tier Contextual Sub-Workspace Header */}
          <WorkspaceHeader />

          {/* Mobile Navigation Drawer Sheet */}
          <Dialog open={mobileMenuOpen} onOpenChange={setMobileMenuOpen}>
            <DialogContent className="top-0 left-0 h-full max-h-screen w-[280px] max-w-[85vw] translate-x-0 translate-y-0 gap-0 rounded-none border-y-0 border-r border-l-0 border-[var(--border-strong)] p-0 sm:max-w-[280px]">
              <DialogTitle className="sr-only">应用功能域导航菜单</DialogTitle>
              <DialogDescription className="sr-only">
                在媒体解析中心、B 站下载工作站、平台登录与 Cookie 之间切换
              </DialogDescription>
              <AppSidebar
                mode="sheet"
                onNavigate={() => setMobileMenuOpen(false)}
              />
            </DialogContent>
          </Dialog>

          {/* Workspace Stage */}
          <main className="mx-auto w-full max-w-[1220px] flex-1 px-3.5 pt-5 pb-7 sm:px-6 sm:pt-6.5 sm:pb-9 xl:px-9 xl:pt-7.5 xl:pb-10">
            {headerBanner}
            {children}
          </main>

          <AppFooter />
        </div>
      </div>
    </>
  )
}

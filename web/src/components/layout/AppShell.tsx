import { useState, type ReactNode } from 'react'
import { KeyRound, Menu, Moon, Sun } from 'lucide-react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from '@/components/ui/dialog'
import { useApp } from '@/lib/app-context'
import { cn } from '@/lib/utils'

import { AppFooter } from './AppFooter'
import {
  AppSidebar,
  getHealthPresentation,
  STUDIO_NAV_TABS,
} from './AppSidebar'

export interface AppShellProps {
  children: ReactNode
  headerBanner?: ReactNode
  className?: string
}

export function AppShell({ children, headerBanner, className }: AppShellProps) {
  const {
    theme,
    toggleTheme,
    activeTab,
    switchTab,
    hasCredentials,
    openCredentialsModal,
    healthStatus,
    platformCount,
    anyAuthLoggedIn,
    activeDownloadsCount,
  } = useApp()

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
          'relative z-1 grid min-h-screen grid-cols-1 lg:grid-cols-[268px_minmax(0,1fr)]',
          className,
        )}
      >
        {/* Desktop Sidebar */}
        <div className="hidden lg:block">
          <AppSidebar mode="desktop" />
        </div>

        {/* Main Column */}
        <div className="flex min-h-screen min-w-0 flex-col">
          {/* Responsive Mobile / Tablet Topbar + Sheet Trigger */}
          <header className="sticky top-0 z-40 flex flex-col gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-3.5 pt-2.5 pb-2 backdrop-blur-xl backdrop-saturate-140 lg:hidden">
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => setMobileMenuOpen(true)}
                  aria-label="打开导航菜单"
                  className="border border-[var(--border-subtle)] bg-[var(--bg-subtle)]"
                >
                  <Menu className="size-4" />
                </Button>

                <img
                  src="/ui/favicon.svg"
                  alt=""
                  width={30}
                  height={30}
                  className="size-7.5 shrink-0 rounded-[9px] shadow-[0_6px_16px_-6px_var(--accent-glow)]"
                />
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate text-[0.98rem] font-extrabold tracking-tight text-[var(--text-primary)]">
                    OmniClip
                  </span>
                  <span className="rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] px-1.5 py-px text-[0.64rem] font-bold text-[var(--accent-text)]">
                    v1.0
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
                  <span className="hidden max-w-[160px] truncate sm:inline">
                    {health.label}
                  </span>
                </div>

                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  onClick={openCredentialsModal}
                  aria-label="密钥与凭证"
                  title="配置 API Key 访问密钥与可选平台请求凭证"
                  className="relative border border-[var(--border-subtle)] bg-[var(--bg-subtle)]"
                >
                  <KeyRound className="size-4" />
                  {hasCredentials && (
                    <span
                      aria-hidden="true"
                      className="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-[var(--success)] ring-2 ring-[var(--bg-surface-solid)]"
                    />
                  )}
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

            {/* Quick Mobile Horizontal Tab Strip */}
            <div
              role="navigation"
              aria-label="快捷功能切换"
              className="-mx-3.5 flex items-center gap-1.5 overflow-x-auto px-3.5 pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            >
              {STUDIO_NAV_TABS.map((item) => {
                const Icon = item.icon
                const isActive = activeTab === item.id
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => switchTab(item.id)}
                    aria-current={isActive ? 'page' : undefined}
                    className={cn(
                      'inline-flex shrink-0 cursor-pointer items-center gap-1.75 rounded-full border py-1 pr-3 pl-1.5 text-xs font-semibold transition-all outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]',
                      isActive
                        ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
                        : 'border-transparent bg-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
                    )}
                  >
                    <span
                      className={cn(
                        'grid size-6 place-items-center rounded-full border transition-all',
                        isActive
                          ? 'bg-gradient-brand border-transparent text-white'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-secondary)]',
                      )}
                    >
                      <Icon className="size-3.5" />
                    </span>
                    <span>{item.title}</span>
                    {item.id === 'downloads' && activeDownloadsCount > 0 && (
                      <Badge
                        variant="accent"
                        className="px-1.5 py-0 text-[0.65rem] leading-4 font-bold tabular-nums"
                      >
                        {activeDownloadsCount}
                      </Badge>
                    )}
                    {item.id === 'auth' && anyAuthLoggedIn && (
                      <span
                        aria-hidden="true"
                        className="size-1.75 rounded-full bg-[var(--success)]"
                      />
                    )}
                  </button>
                )
              })}
            </div>
          </header>

          {/* Mobile Navigation Sheet */}
          <Dialog open={mobileMenuOpen} onOpenChange={setMobileMenuOpen}>
            <DialogContent className="top-0 left-0 h-full max-h-screen w-[280px] max-w-[85vw] translate-x-0 translate-y-0 gap-0 rounded-none border-y-0 border-r border-l-0 border-[var(--border-strong)] p-0 sm:max-w-[280px]">
              <DialogTitle className="sr-only">应用导航菜单</DialogTitle>
              <DialogDescription className="sr-only">
                切换解析工作台、账号主页与系统凭证设置
              </DialogDescription>
              <AppSidebar
                mode="sheet"
                onNavigate={() => setMobileMenuOpen(false)}
              />
            </DialogContent>
          </Dialog>

          {/* Workspace */}
          <main className="mx-auto w-full max-w-[1180px] flex-1 px-3.5 pt-5 pb-7 sm:px-6 sm:pt-7 sm:pb-9 xl:px-9 xl:pt-8.5 xl:pb-10">
            {headerBanner}
            {children}
          </main>

          <AppFooter />
        </div>
      </div>
    </>
  )
}

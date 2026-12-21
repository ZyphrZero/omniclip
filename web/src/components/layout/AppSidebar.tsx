import { useRef, type ComponentType, type KeyboardEvent } from 'react'
import {
  KeyRound,
  Layers,
  LayoutGrid,
  Moon,
  QrCode,
  Sparkles,
  Sun,
  Zap,
} from 'lucide-react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { useApp } from '@/lib/app-context'
import type { ServerHealthStatus, StudioTab } from '@/lib/types'
import { cn } from '@/lib/utils'

export interface NavTabDefinition {
  id: StudioTab
  group: 'workbench' | 'account'
  title: string
  subtitle: string
  icon: ComponentType<{ className?: string }>
}

export const STUDIO_NAV_TABS: readonly NavTabDefinition[] = [
  {
    id: 'single',
    group: 'workbench',
    title: '单作品解析',
    subtitle: '口令 / 链接 / ID 一键去水印',
    icon: Sparkles,
  },
  {
    id: 'batch',
    group: 'workbench',
    title: '批量解析',
    subtitle: '混排文本提取 · 分批并发',
    icon: Layers,
  },
  {
    id: 'downloads',
    group: 'workbench',
    title: 'B 站高速下载',
    subtitle: '多线程队列 · 断点续传 · 附件',
    icon: Zap,
  },
  {
    id: 'douyinhome',
    group: 'account',
    title: '抖音主页',
    subtitle: '作者作品游标分页拉取',
    icon: LayoutGrid,
  },
  {
    id: 'auth',
    group: 'account',
    title: '扫码会话',
    subtitle: '抖音 · 小红书 · B站 Web 登录',
    icon: QrCode,
  },
] as const

export function getHealthPresentation(
  status: ServerHealthStatus,
  platformCount: number,
): {
  label: string
  pillClass: string
  dotClass: string
} {
  switch (status) {
    case 'online':
      return {
        label: `服务在线 · ${platformCount} 平台`,
        pillClass: 'border-[var(--border-subtle)] bg-[var(--bg-subtle)]',
        dotClass:
          'bg-[var(--success)] shadow-[0_0_0_3px_var(--success-soft)] animate-pulse',
      }
    case 'auth_required':
      return {
        label: '需输入 API Key',
        pillClass: 'border-[var(--warning-border)] bg-[var(--warning-soft)]/40',
        dotClass: 'bg-[var(--warning)] shadow-[0_0_0_3px_var(--warning-soft)]',
      }
    case 'offline':
      return {
        label: '服务离线',
        pillClass: 'border-[var(--danger-border)] bg-[var(--danger-soft)]/40',
        dotClass: 'bg-[var(--danger)] shadow-[0_0_0_3px_var(--danger-soft)]',
      }
    case 'connecting':
    default:
      return {
        label: '连接中...',
        pillClass: 'border-[var(--border-subtle)] bg-[var(--bg-subtle)]',
        dotClass: 'bg-[var(--text-muted)]',
      }
  }
}

export interface AppSidebarProps {
  className?: string
  mode?: 'desktop' | 'sheet'
  onNavigate?: () => void
}

export function AppSidebar({
  className,
  mode = 'desktop',
  onNavigate,
}: AppSidebarProps) {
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

  const tabButtonRefs = useRef<Array<HTMLButtonElement | null>>([])
  const health = getHealthPresentation(healthStatus, platformCount)
  const isSheet = mode === 'sheet'

  const handleSelectTab = (tab: StudioTab, focusIndex?: number) => {
    switchTab(tab)
    if (typeof focusIndex === 'number') {
      tabButtonRefs.current[focusIndex]?.focus({ preventScroll: true })
    }
    onNavigate?.()
  }

  const handleTabKeyDown = (
    e: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    const total = STUDIO_NAV_TABS.length
    if (total === 0) return

    let nextIndex = -1
    if (e.key === 'ArrowDown' || e.key === 'ArrowRight') {
      nextIndex = (index + 1) % total
    } else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
      nextIndex = (index - 1 + total) % total
    } else if (e.key === 'Home') {
      nextIndex = 0
    } else if (e.key === 'End') {
      nextIndex = total - 1
    }

    if (nextIndex >= 0) {
      e.preventDefault()
      const nextTab = STUDIO_NAV_TABS[nextIndex]
      if (nextTab) {
        handleSelectTab(nextTab.id, nextIndex)
      }
    }
  }

  const renderTabButton = (item: NavTabDefinition, index: number) => {
    const Icon = item.icon
    const isActive = activeTab === item.id
    const tabId = isSheet ? undefined : `tab-${item.id}`

    return (
      <button
        key={item.id}
        ref={(el) => {
          tabButtonRefs.current[index] = el
        }}
        type="button"
        id={tabId}
        role="tab"
        aria-selected={isActive}
        aria-controls={`panel-${item.id}`}
        tabIndex={isActive ? 0 : -1}
        data-tab={item.id}
        onClick={() => handleSelectTab(item.id)}
        onKeyDown={(e) => handleTabKeyDown(e, index)}
        className={cn(
          'group relative flex w-full cursor-pointer items-center gap-2.75 rounded-[12px] border px-2.5 py-2 text-left text-[0.88rem] transition-all duration-150 outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]',
          isActive
            ? 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--text-primary)]'
            : 'border-transparent bg-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]',
        )}
      >
        {isActive && (
          <span
            aria-hidden="true"
            className="bg-gradient-brand absolute top-3 bottom-3 -left-3.5 w-[3px] rounded-r-[3px]"
          />
        )}
        <span
          className={cn(
            'grid size-8 shrink-0 place-items-center rounded-[10px] border transition-all duration-180',
            isActive
              ? 'bg-gradient-brand border-transparent text-white shadow-[0_8px_18px_-8px_var(--accent-glow)]'
              : 'border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] group-hover:text-[var(--text-primary)]',
          )}
        >
          <Icon className="size-4" />
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate leading-tight font-semibold">
            {item.title}
          </span>
          <span className="truncate text-[0.7rem] text-[var(--text-muted)]">
            {item.subtitle}
          </span>
        </span>
        {item.id === 'downloads' && activeDownloadsCount > 0 && (
          <Badge
            variant="accent"
            className="px-1.75 py-0 text-[0.66rem] leading-5 font-bold tabular-nums"
          >
            {activeDownloadsCount}
          </Badge>
        )}
        {item.id === 'auth' && anyAuthLoggedIn && (
          <span
            title="已有生效登录会话"
            aria-label="已有生效登录会话"
            className="size-2 shrink-0 rounded-full bg-[var(--success)] shadow-[0_0_0_3px_var(--success-soft)]"
          />
        )}
      </button>
    )
  }

  const workbenchTabs = STUDIO_NAV_TABS.filter((t) => t.group === 'workbench')
  const accountTabs = STUDIO_NAV_TABS.filter((t) => t.group === 'account')

  return (
    <aside
      aria-label="应用导航"
      className={cn(
        'flex flex-col gap-5.5 bg-[var(--bg-sidebar)] px-3.5 pt-5 pb-4 backdrop-blur-xl backdrop-saturate-140',
        !isSheet &&
          'sticky top-0 z-40 h-screen overflow-y-auto border-r border-[var(--border-subtle)]',
        isSheet && 'h-full overflow-y-auto',
        className,
      )}
    >
      {/* Brand Header */}
      <div className="px-1.5">
        <div className="flex min-w-0 items-center gap-2.75">
          <img
            src="/ui/favicon.svg"
            alt=""
            width={36}
            height={36}
            className="size-9 shrink-0 rounded-[11px] shadow-[0_8px_22px_-6px_var(--accent-glow)]"
          />
          <div className="flex min-w-0 flex-col">
            <div className="flex items-center gap-1.75">
              <span className="text-[1.06rem] font-extrabold tracking-tight text-[var(--text-primary)]">
                OmniClip
              </span>
              <span className="rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] px-1.75 py-px text-[0.66rem] font-bold whitespace-nowrap text-[var(--accent-text)]">
                v1.0
              </span>
            </div>
            <span className="truncate text-[0.72rem] text-[var(--text-muted)]">
              聚影 · 13 站聚合去水印解析
            </span>
          </div>
        </div>
      </div>

      {/* Navigation Modules */}
      <nav aria-label="功能模块导航" className="flex flex-1 flex-col gap-4.5">
        <div
          role="tablist"
          aria-orientation="vertical"
          aria-label="功能模块切换"
          className="flex flex-col gap-4.5"
        >
          <div role="presentation" className="flex flex-col gap-1">
            <p
              role="presentation"
              className="mb-1 px-2.5 text-[0.68rem] font-bold tracking-[0.08em] text-[var(--text-muted)]"
            >
              解析工作台
            </p>
            <div role="presentation" className="flex flex-col gap-0.75">
              {workbenchTabs.map((tab) =>
                renderTabButton(
                  tab,
                  STUDIO_NAV_TABS.findIndex((item) => item.id === tab.id),
                ),
              )}
            </div>
          </div>

          <div role="presentation" className="flex flex-col gap-1">
            <p
              role="presentation"
              className="mb-1 px-2.5 text-[0.68rem] font-bold tracking-[0.08em] text-[var(--text-muted)]"
            >
              账号与主页
            </p>
            <div role="presentation" className="flex flex-col gap-0.75">
              {accountTabs.map((tab) =>
                renderTabButton(
                  tab,
                  STUDIO_NAV_TABS.findIndex((item) => item.id === tab.id),
                ),
              )}
            </div>
          </div>
        </div>

        {/* Settings */}
        <div className="flex flex-col gap-1">
          <p className="mb-1 px-2.5 text-[0.68rem] font-bold tracking-[0.08em] text-[var(--text-muted)]">
            设置
          </p>
          <div className="flex flex-col gap-0.75">
            <button
              type="button"
              onClick={() => {
                onNavigate?.()
                openCredentialsModal()
              }}
              title="配置 API Key 访问密钥与可选平台请求凭证"
              className="group flex w-full cursor-pointer items-center gap-2.75 rounded-[12px] border border-transparent bg-transparent px-2.5 py-2 text-left text-[0.88rem] text-[var(--text-secondary)] transition-all duration-150 outline-none hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]"
            >
              <span className="grid size-8 shrink-0 place-items-center rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] transition-colors group-hover:text-[var(--text-primary)]">
                <KeyRound className="size-4" />
              </span>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate leading-tight font-semibold">
                  密钥与凭证
                </span>
                <span className="truncate text-[0.7rem] text-[var(--text-muted)]">
                  API Key · 平台 Cookie
                </span>
              </span>
              {hasCredentials && (
                <Badge
                  variant="success"
                  className="px-1.75 py-0 text-[0.66rem] leading-5 font-bold"
                >
                  已配置
                </Badge>
              )}
            </button>
          </div>
        </div>
      </nav>

      {/* Sidebar Footer: Server Health Pill + Theme Toggle */}
      <div className="flex items-center gap-2 border-t border-[var(--border-subtle)] pt-3.5">
        <div
          title="后端健康状态与已注册平台数量"
          className={cn(
            'inline-flex min-w-0 flex-1 items-center gap-2 rounded-[12px] border px-3 py-1.75 text-[0.78rem] whitespace-nowrap text-[var(--text-secondary)]',
            health.pillClass,
          )}
        >
          <span
            aria-hidden="true"
            className={cn('size-2 shrink-0 rounded-full', health.dotClass)}
          />
          <span className="truncate">{health.label}</span>
        </div>

        <Button
          type="button"
          variant="ghost"
          size="icon"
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
    </aside>
  )
}

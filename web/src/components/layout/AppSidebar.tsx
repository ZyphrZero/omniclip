import { useRef, type ComponentType, type KeyboardEvent } from 'react'
import {
  ArrowDownToLine,
  CheckCircle2,
  Compass,
  GitCommitHorizontal,
  Layers,
  Link2,
  ListVideo,
  Moon,
  QrCode,
  ShieldCheck,
  SlidersHorizontal,
  Sun,
  Tv2,
  UserRoundSearch,
} from 'lucide-react'

import {
  GITHUB_REPO_URL,
  GitHubMarkIcon,
} from '@/components/icons/github-link'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { useApp } from '@/lib/app-context'
import { COMMIT_LOG_META } from '@/lib/commit-log'
import { getConfiguredCredentialPlatforms } from '@/lib/platform-cookies'
import type {
  ServerHealthStatus,
  StudioRoute,
  WorkspaceSubView,
  WorkspaceView,
} from '@/lib/types'
import { cn } from '@/lib/utils'

export interface SubWorkspaceDefinition {
  view: WorkspaceView
  sub: WorkspaceSubView
  title: string
  shortTitle: string
  subtitle: string
  icon: ComponentType<{ className?: string }>
  tileClass: string
  iconColorClass: string
}

export interface DomainDefinition {
  view: WorkspaceView
  title: string
  sidebarGroupTitle?: string
  shortTitle: string
  description: string
  icon: ComponentType<{ className?: string }>
  iconColorClass: string
  /** Standalone single-page entry rendered without a redundant sub-tab bar in WorkspaceHeader. */
  standalone?: boolean
  items: readonly SubWorkspaceDefinition[]
}

export const STUDIO_DOMAINS: readonly DomainDefinition[] = [
  {
    view: 'parse',
    title: '媒体解析中心',
    shortTitle: '解析中心',
    description: '14 站无水印提取 · 在线预览 · 主页采集',
    icon: Compass,
    iconColorClass: 'text-[#2563eb] dark:text-[#60a5fa]',
    items: [
      {
        view: 'parse',
        sub: 'single',
        title: '单作品解析',
        shortTitle: '单作品解析',
        subtitle: '口令 / 链接 / ID 无水印直解',
        icon: Link2,
        tileClass: 'nav-tile-blue',
        iconColorClass: 'text-[#2563eb] dark:text-[#60a5fa]',
      },
      {
        view: 'parse',
        sub: 'batch',
        title: '批量混排提取',
        shortTitle: '批量提取',
        subtitle: '多平台混排去重 · 分批并发',
        icon: Layers,
        tileClass: 'nav-tile-sky',
        iconColorClass: 'text-[#0284c7] dark:text-[#38bdf8]',
      },
      {
        view: 'parse',
        sub: 'author',
        title: '作者主页采集',
        shortTitle: '主页采集',
        subtitle: '抖音 / X 主页与标签游标采集',
        icon: UserRoundSearch,
        tileClass: 'nav-tile-teal',
        iconColorClass: 'text-[#0d9488] dark:text-[#2dd4bf]',
      },
    ],
  },
  {
    view: 'bili',
    title: 'B 站下载工作站',
    shortTitle: 'B站下载器',
    description: '先解析选集 · 配流与附件 · 队列与默认偏好',
    icon: Tv2,
    iconColorClass: 'text-[#e11d48] dark:text-[#ff7da0]',
    items: [
      {
        view: 'bili',
        sub: 'parser',
        title: '链接解析与选集',
        shortTitle: '解析与选集',
        subtitle: 'BV / 番剧 / 收藏夹 / 空间选集',
        icon: ListVideo,
        tileClass: 'nav-tile-rose',
        iconColorClass: 'text-[#e11d48] dark:text-[#fb7185]',
      },
      {
        view: 'bili',
        sub: 'active',
        title: '正在下载',
        shortTitle: '正在下载',
        subtitle: '多线程分片 · 断点续传监控',
        icon: ArrowDownToLine,
        tileClass: 'nav-tile-indigo',
        iconColorClass: 'text-[#4f46e5] dark:text-[#818cf8]',
      },
      {
        view: 'bili',
        sub: 'completed',
        title: '下载完成',
        shortTitle: '下载完成',
        subtitle: '成品取回 · 弹幕字幕封面附件',
        icon: CheckCircle2,
        tileClass: 'nav-tile-emerald',
        iconColorClass: 'text-[#059669] dark:text-[#34d399]',
      },
      {
        view: 'bili',
        sub: 'defaults',
        title: '默认偏好与引擎',
        shortTitle: '偏好与引擎',
        subtitle: '画质 / 附件预设 · 命名模板 · FFmpeg',
        icon: SlidersHorizontal,
        tileClass: 'nav-tile-amber',
        iconColorClass: 'text-[#d97706] dark:text-[#fbbf24]',
      },
    ],
  },
  {
    view: 'settings',
    title: '平台登录与 Cookie',
    sidebarGroupTitle: '账号与登录凭证',
    shortTitle: '登录与 Cookie',
    description: '平台扫码会话 · 分平台临时 Cookie 与令牌',
    icon: ShieldCheck,
    iconColorClass: 'text-[#059669] dark:text-[#34d399]',
    standalone: true,
    items: [
      {
        view: 'settings',
        sub: 'sessions',
        title: '平台登录与 Cookie',
        shortTitle: '登录与 Cookie',
        subtitle: '扫码会话 · 分平台 Cookie 与令牌',
        icon: QrCode,
        tileClass: 'nav-tile-violet',
        iconColorClass: 'text-[#7c3aed] dark:text-[#a78bfa]',
      },
    ],
  },
] as const

export const FLAT_SUB_WORKSPACES: readonly SubWorkspaceDefinition[] =
  STUDIO_DOMAINS.flatMap((d) => d.items)

export function getDomainDefinition(view: WorkspaceView): DomainDefinition {
  return (
    STUDIO_DOMAINS.find((d) => d.view === view) || STUDIO_DOMAINS[0]
  )
}

export function getSubWorkspaceDefinition(
  route: StudioRoute,
): SubWorkspaceDefinition {
  const domain = getDomainDefinition(route.view)
  return (
    domain.items.find((item) => item.sub === route.sub) || domain.items[0]
  )
}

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
    route,
    navigate,
    openCommitLog,
    credentials,
    healthStatus,
    platformCount,
    anyAuthLoggedIn,
    loggedInCount,
    biliHandoff,
    activeDownloadsCount,
    pausedDownloadsCount,
    failedDownloadsCount,
    completedDownloadsCount,
  } = useApp()

  const configuredCookieCount = getConfiguredCredentialPlatforms(credentials).length

  const navButtonRefs = useRef<Array<HTMLButtonElement | null>>([])
  const health = getHealthPresentation(healthStatus, platformCount)
  const isSheet = mode === 'sheet'

  const handleSelectSubWorkspace = (
    view: WorkspaceView,
    sub: WorkspaceSubView,
    focusIndex?: number,
  ) => {
    navigate(view, sub)
    if (typeof focusIndex === 'number') {
      navButtonRefs.current[focusIndex]?.focus({ preventScroll: true })
    }
    onNavigate?.()
  }

  const handleNavKeyDown = (
    e: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    const total = FLAT_SUB_WORKSPACES.length
    if (total === 0) return

    let nextIndex = -1
    if (e.key === 'ArrowDown') {
      nextIndex = (index + 1) % total
    } else if (e.key === 'ArrowUp') {
      nextIndex = (index - 1 + total) % total
    } else if (e.key === 'Home') {
      nextIndex = 0
    } else if (e.key === 'End') {
      nextIndex = total - 1
    }

    if (nextIndex >= 0) {
      e.preventDefault()
      const target = FLAT_SUB_WORKSPACES[nextIndex]
      if (target) {
        handleSelectSubWorkspace(target.view, target.sub, nextIndex)
      }
    }
  }

  const renderTrailingIndicator = (item: SubWorkspaceDefinition) => {
    if (item.view === 'bili' && item.sub === 'parser') {
      if (biliHandoff) {
        return (
          <Badge
            variant="bili"
            className="px-1.5 py-0 text-[0.64rem] leading-4.5 font-bold"
          >
            待选集
          </Badge>
        )
      }
      return null
    }

    if (item.view === 'bili' && item.sub === 'active') {
      if (activeDownloadsCount > 0) {
        return (
          <Badge
            variant="accent"
            className="px-1.75 py-0 text-[0.66rem] leading-5 font-bold tabular-nums"
          >
            {activeDownloadsCount}
          </Badge>
        )
      }
      if (failedDownloadsCount > 0) {
        return (
          <Badge
            variant="danger"
            className="px-1.5 py-0 text-[0.64rem] leading-4.5 font-bold tabular-nums"
          >
            {failedDownloadsCount} 异常
          </Badge>
        )
      }
      if (pausedDownloadsCount > 0) {
        return (
          <Badge
            variant="warn"
            className="px-1.5 py-0 text-[0.64rem] leading-4.5 font-bold tabular-nums"
          >
            {pausedDownloadsCount} 暂停
          </Badge>
        )
      }
      return null
    }

    if (item.view === 'bili' && item.sub === 'completed') {
      if (completedDownloadsCount > 0) {
        return (
          <Badge
            variant="neutral"
            className="px-1.75 py-0 text-[0.66rem] leading-5 font-semibold tabular-nums"
          >
            {completedDownloadsCount}
          </Badge>
        )
      }
      return null
    }

    if (item.view === 'settings' && item.sub === 'sessions') {
      const totalActive = loggedInCount + configuredCookieCount
      if (anyAuthLoggedIn || configuredCookieCount > 0) {
        return (
          <span
            title={`已激活 ${loggedInCount} 个扫码会话、${configuredCookieCount} 个平台临时 Cookie`}
            className="inline-flex items-center gap-1.25 text-[0.68rem] font-semibold text-[var(--success)]"
          >
            <span
              aria-hidden="true"
              className="size-2 shrink-0 rounded-full bg-[var(--success)] shadow-[0_0_0_3px_var(--success-soft)]"
            />
            <span className="tabular-nums">{totalActive}</span>
          </span>
        )
      }
      return null
    }

    return null
  }

  return (
    <aside
      aria-label="工作台侧边栏"
      className={cn(
        'flex flex-col gap-4 bg-[var(--bg-sidebar)] px-3 pt-4 pb-3',
        !isSheet &&
          'sticky top-0 z-40 h-screen overflow-y-auto border-r border-[var(--border-subtle)]',
        isSheet && 'h-full overflow-y-auto',
        className,
      )}
    >
      {/* Brand Header */}
      <div className="px-2 pb-0.5">
        <div className="flex min-w-0 items-center gap-2.75">
          <img
            src="/ui/favicon.svg"
            alt=""
            width={36}
            height={36}
            className="size-9 shrink-0 rounded-[10px] shadow-[0_2px_8px_rgba(15,23,42,0.14)]"
          />
          <div className="flex min-w-0 flex-col gap-0.5">
            <div className="flex items-center gap-1.75">
              <span className="text-[1.03rem] leading-none font-extrabold tracking-tight text-[var(--text-primary)]">
                OmniClip
              </span>
              <span className="rounded-[5px] border border-[var(--border-subtle)] bg-[var(--bg-badge-neutral)] px-1.5 py-0.5 text-[0.66rem] leading-none font-semibold whitespace-nowrap text-[var(--text-secondary)]">
                聚影
              </span>
            </div>
            <span className="truncate text-[0.71rem] leading-snug text-[var(--text-muted)]">
              无水印解析 · 主页采集 · 选集下载
            </span>
          </div>
        </div>
      </div>

      {/* Flat Grouped Functional Domains with Elevated Active Cards */}
      <nav aria-label="工作台功能域" className="flex flex-1 flex-col">
        {STUDIO_DOMAINS.map((domain, domainIdx) => {
          const DomainIcon = domain.icon
          const isDomainActive = route.view === domain.view

          return (
            <div
              key={domain.view}
              data-domain={domain.view}
              className={cn(
                'flex flex-col gap-1',
                domainIdx > 0 &&
                  'mt-3 border-t border-[var(--border-subtle)] pt-3.5',
              )}
            >
              <div className="flex items-center gap-1.75 px-2 pb-1">
                <DomainIcon
                  aria-hidden="true"
                  className={cn('size-3.5 shrink-0', domain.iconColorClass)}
                />
                <span
                  className={cn(
                    'text-[0.73rem] font-bold tracking-[0.02em] transition-colors',
                    isDomainActive
                      ? 'text-[var(--text-primary)]'
                      : 'text-[var(--text-muted)]',
                  )}
                >
                  {domain.sidebarGroupTitle ?? domain.title}
                </span>
              </div>

              <div className="flex flex-col gap-1">
                {domain.items.map((item) => {
                  const flatIndex = FLAT_SUB_WORKSPACES.findIndex(
                    (x) => x.view === item.view && x.sub === item.sub,
                  )
                  const Icon = item.icon
                  const isActive =
                    route.view === item.view && route.sub === item.sub
                  const navId = isSheet
                    ? undefined
                    : `nav-${item.view}-${item.sub}`

                  return (
                    <button
                      key={`${item.view}-${item.sub}`}
                      ref={(el) => {
                        navButtonRefs.current[flatIndex] = el
                      }}
                      type="button"
                      id={navId}
                      data-route={`${item.view}/${item.sub}`}
                      data-active={isActive ? 'true' : undefined}
                      aria-current={isActive ? 'page' : undefined}
                      onClick={() =>
                        handleSelectSubWorkspace(item.view, item.sub)
                      }
                      onKeyDown={(e) => handleNavKeyDown(e, flatIndex)}
                      className={cn(
                        'group relative flex w-full cursor-pointer items-center gap-2.75 rounded-[11px] border px-2.25 py-2 text-left transition-all duration-150 outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]',
                        isActive
                          ? 'border-[var(--border-nav-active)] bg-[var(--bg-nav-active)] text-[var(--text-primary)] [box-shadow:var(--shadow-nav-active)]'
                          : 'border-transparent bg-transparent text-[var(--text-primary)] hover:bg-[var(--bg-hover)]',
                      )}
                    >
                      <span
                        data-active={isActive ? 'true' : undefined}
                        className={cn(
                          'grid size-7.5 shrink-0 place-items-center rounded-[8.5px] transition-colors duration-150',
                          item.tileClass,
                        )}
                      >
                        <Icon aria-hidden="true" className="size-3.75" />
                      </span>

                      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span
                          className={cn(
                            'truncate text-[0.84rem] leading-tight',
                            isActive
                              ? 'font-bold text-[var(--text-primary)]'
                              : 'font-semibold text-[var(--text-nav-title)] group-hover:text-[var(--text-primary)]',
                          )}
                        >
                          {item.title}
                        </span>
                        <span className="truncate text-[0.69rem] leading-tight text-[var(--text-muted)]">
                          {item.subtitle}
                        </span>
                      </span>

                      {renderTrailingIndicator(item)}
                    </button>
                  )
                })}
              </div>
            </div>
          )
        })}
      </nav>

      {/* Sidebar Footer: Commit Changelog Entry + Server Health Pill + GitHub + Theme Toggle */}
      <div className="flex flex-col gap-2 border-t border-[var(--border-subtle)] pt-3">
        <button
          type="button"
          id={isSheet ? undefined : 'btn-open-commit-log'}
          onClick={() => {
            onNavigate?.()
            openCommitLog()
          }}
          className="group flex w-full cursor-pointer items-center justify-between gap-2 rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-nav-active)]/75 px-2.5 py-1.75 text-left text-[0.77rem] font-medium text-[var(--text-secondary)] transition-colors outline-none hover:border-[var(--border-strong)] hover:bg-[var(--bg-nav-active)] hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]"
        >
          <span className="flex min-w-0 items-center gap-2">
            <GitCommitHorizontal
              aria-hidden="true"
              className="size-3.75 shrink-0 text-[var(--accent-text)]"
            />
            <span className="truncate font-semibold">更新记录</span>
          </span>

          <span className="flex shrink-0 items-center gap-1.5">
            {COMMIT_LOG_META.latestCommit && (
              <code className="rounded bg-[var(--bg-subtle)] px-1.5 py-px font-mono text-[0.67rem] text-[var(--text-muted)] transition-colors group-hover:text-[var(--accent-text)]">
                {COMMIT_LOG_META.latestCommit.shortHash}
              </code>
            )}
            {COMMIT_LOG_META.totalCount > 0 && (
              <span className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-1.5 py-px text-[0.65rem] leading-tight font-semibold text-[var(--text-secondary)] tabular-nums">
                {COMMIT_LOG_META.totalCount}
              </span>
            )}
          </span>
        </button>

        <div className="flex items-center gap-1.75">
          <div
            title="后端健康状态与已注册平台数量"
            className={cn(
              'inline-flex min-w-0 flex-1 items-center gap-2 rounded-[10px] border px-2.5 py-1.5 text-[0.75rem] whitespace-nowrap text-[var(--text-secondary)]',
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
            asChild
            variant="ghost"
            size="icon-sm"
            className="border border-[var(--border-subtle)] bg-[var(--bg-nav-active)]/75 hover:bg-[var(--bg-nav-active)]"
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
            className="border border-[var(--border-subtle)] bg-[var(--bg-nav-active)]/75 hover:bg-[var(--bg-nav-active)]"
          >
            {theme === 'dark' ? (
              <Sun className="size-4" />
            ) : (
              <Moon className="size-4" />
            )}
          </Button>
        </div>
      </div>
    </aside>
  )
}

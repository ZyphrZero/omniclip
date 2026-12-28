import {
  CheckCircle2,
  ChevronRight,
  Cpu,
  Tv2,
} from 'lucide-react'

import { PlatformLogo } from '@/components/icons/platform-logos'
import {
  QRPlatformLogo,
  QRPlatformLogoStack,
} from '@/components/icons/qr-platform-logos'
import { Badge } from '@/components/ui/badge'
import { useApp } from '@/lib/app-context'
import {
  getConfiguredCredentialPlatforms,
  validatePlatformCookie,
} from '@/lib/platform-cookies'
import { QR_AUTH_PLATFORMS } from '@/lib/platforms'
import { cn } from '@/lib/utils'

import {
  getDomainDefinition,
  getSubWorkspaceDefinition,
  type SubWorkspaceDefinition,
} from './AppSidebar'

export interface WorkspaceHeaderProps {
  className?: string
}

export function WorkspaceHeader({ className }: WorkspaceHeaderProps) {
  const {
    route,
    navigate,
    authSessions,
    bilibiliLoggedIn,
    douyinLoggedIn,
    loggedInCount,
    openAuthForPlatform,
    openCredentialsSettings,
    biliDownloadConfig,
    biliDownloadEnabled,
    biliConfigLoaded,
    activeDownloadsCount,
    failedDownloadsCount,
    completedDownloadsCount,
    credentials,
  } = useApp()

  const configuredCookieCount = getConfiguredCredentialPlatforms(credentials).length
  const twitterCookieValid =
    validatePlatformCookie('twitter', credentials.platformCookies.twitter || '')
      .status === 'ok'

  const domain = getDomainDefinition(route.view)
  const activeSub = getSubWorkspaceDefinition(route)
  const DomainIcon = domain.icon

  const biliNickname =
    authSessions.bilibili?.user?.nickname ||
    authSessions.bilibili?.user?.user_id ||
    ''
  const douyinNickname =
    authSessions.douyin?.user?.nickname ||
    authSessions.douyin?.user?.user_id ||
    ''

  const renderSubTabBadge = (item: SubWorkspaceDefinition) => {
    if (item.view === 'bili' && item.sub === 'active') {
      if (activeDownloadsCount > 0) {
        return (
          <span className="rounded-full bg-[var(--accent)] px-1.5 py-px text-[0.65rem] leading-3.5 font-bold text-white tabular-nums">
            {activeDownloadsCount}
          </span>
        )
      }
      if (failedDownloadsCount > 0) {
        return (
          <span className="rounded-full bg-[var(--danger)] px-1.5 py-px text-[0.65rem] leading-3.5 font-bold text-white tabular-nums">
            {failedDownloadsCount}
          </span>
        )
      }
    }
    if (
      item.view === 'bili' &&
      item.sub === 'completed' &&
      completedDownloadsCount > 0
    ) {
      return (
        <span className="rounded-full border border-[var(--border-strong)] bg-[var(--bg-surface-solid)] px-1.5 py-px text-[0.65rem] leading-3.5 font-semibold text-[var(--text-secondary)] tabular-nums">
          {completedDownloadsCount}
        </span>
      )
    }
    if (
      item.view === 'settings' &&
      item.sub === 'sessions' &&
      (loggedInCount > 0 || configuredCookieCount > 0)
    ) {
      return (
        <span
          aria-hidden="true"
          className="size-1.75 rounded-full bg-[var(--success)]"
        />
      )
    }
    return null
  }

  return (
    <div
      data-slot="workspace-header"
      className={cn(
        'sticky top-0 z-30 border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)] backdrop-blur-xl backdrop-saturate-140',
        className,
      )}
    >
      <div className="mx-auto flex w-full max-w-[1220px] flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 sm:px-6 xl:px-9">
        {/* Left: Functional Domain Breadcrumb */}
        <div className="flex min-w-0 items-center gap-2 text-xs">
          <span
            className={cn(
              'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-bold',
              route.view === 'bili'
                ? 'plat-badge-bilibili'
                : 'border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]',
            )}
          >
            <DomainIcon className="size-3.5 shrink-0" />
            <span>{domain.title}</span>
          </span>
          {!domain.standalone && (
            <>
              <ChevronRight className="size-3.5 shrink-0 text-[var(--text-muted)]" />
              <span className="truncate font-semibold text-[var(--text-primary)]">
                {activeSub.title}
              </span>
            </>
          )}
        </div>

        {/* Center: Segmented Sub-Workspace Switcher (omitted for standalone single-page entries) */}
        {!domain.standalone && domain.items.length > 1 && (
          <div
            role="tablist"
            aria-label={`${domain.title}子模块切换`}
            className="flex max-w-full items-center gap-1 overflow-x-auto rounded-[11px] border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            {domain.items.map((item) => {
              const Icon = item.icon
              const isSelected = route.sub === item.sub
              return (
                <button
                  key={item.sub}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  onClick={() => navigate(item.view, item.sub)}
                  className={cn(
                    'inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-[8px] border px-2.75 py-1.25 text-xs font-semibold whitespace-nowrap transition-all outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]',
                    isSelected
                      ? item.view === 'bili'
                        ? 'border-[#fb7299]/40 bg-[var(--bg-surface-solid)] text-[#fb7299] shadow-xs'
                        : 'border-[var(--accent-border)] bg-[var(--bg-surface-solid)] text-[var(--accent-text)] shadow-xs'
                      : 'border-transparent bg-transparent text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                  )}
                >
                  <Icon className="size-3.5 shrink-0" />
                  <span>{item.title}</span>
                  {renderSubTabBadge(item)}
                </button>
              )
            })}
          </div>
        )}

        {/* Right: Contextual Domain Status & Shortcut Pills */}
        <div className="hidden items-center gap-2 md:flex">
          {route.view === 'bili' && (
            <>
              <button
                type="button"
                onClick={() =>
                  openAuthForPlatform('bilibili', { returnRoute: route })
                }
                title="点击管理哔哩哔哩扫码会话（解锁 1080P+ / 4K / HDR / 杜比高画质）"
                className={cn(
                  'inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.75 py-1 text-xs font-semibold transition-all hover:brightness-108',
                  bilibiliLoggedIn
                    ? 'border-[var(--success-border)] bg-[var(--success-soft)] text-[var(--success)]'
                    : 'border-[var(--warning-border)] bg-[var(--warning-soft)] text-[var(--warning)]',
                )}
              >
                <QRPlatformLogo
                  platform="bilibili"
                  size="xs"
                  className="size-4 rounded-[4.5px]"
                />
                {bilibiliLoggedIn ? (
                  <>
                    <span className="max-w-[150px] truncate">
                      B站已登录{biliNickname ? ` · ${biliNickname}` : ''}
                    </span>
                    <CheckCircle2 className="size-3.5 shrink-0" />
                  </>
                ) : (
                  <span>B站未登录 · 扫码解锁高画质</span>
                )}
              </button>

              {biliConfigLoaded && (
                <button
                  type="button"
                  onClick={() => navigate('bili', 'defaults')}
                  title="点击查看下载引擎能力与默认命名规则设置"
                  className="cursor-pointer rounded-full outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]"
                >
                  <Badge
                    variant={
                      !biliDownloadEnabled
                        ? 'warn'
                        : biliDownloadConfig.ffmpeg_available
                          ? 'success'
                          : 'accent'
                    }
                  >
                    <Cpu className="size-3" />
                    <span>
                      {!biliDownloadEnabled
                        ? '落盘已关闭'
                        : biliDownloadConfig.ffmpeg_available
                          ? 'FFmpeg 混流'
                          : '纯 Go fMP4'}
                    </span>
                  </Badge>
                </button>
              )}
            </>
          )}

          {route.view === 'parse' && route.sub === 'author' && (
            <>
              <button
                type="button"
                onClick={() =>
                  openAuthForPlatform('douyin', {
                    returnRoute: { view: 'parse', sub: 'author' },
                  })
                }
                title="点击前往平台扫码登录管理抖音会话"
                className={cn(
                  'inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.75 py-1 text-xs font-semibold transition-all hover:brightness-108',
                  douyinLoggedIn
                    ? 'border-[var(--success-border)] bg-[var(--success-soft)] text-[var(--success)]'
                    : 'border-[var(--warning-border)] bg-[var(--warning-soft)] text-[var(--warning)]',
                )}
              >
                <QRPlatformLogo
                  platform="douyin"
                  size="xs"
                  className="size-4 rounded-[4.5px]"
                />
                {douyinLoggedIn ? (
                  <>
                    <span className="max-w-[130px] truncate">
                      抖音已就绪{douyinNickname ? ` · ${douyinNickname}` : ''}
                    </span>
                    <CheckCircle2 className="size-3.5 shrink-0" />
                  </>
                ) : (
                  <span>抖音未扫码</span>
                )}
              </button>

              <button
                type="button"
                onClick={() => openCredentialsSettings('twitter')}
                title="点击配置 X (Twitter) 临时 Cookie 或导入 cookies.txt"
                className={cn(
                  'inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.75 py-1 text-xs font-semibold transition-all hover:brightness-108',
                  twitterCookieValid
                    ? 'border-[var(--success-border)] bg-[var(--success-soft)] text-[var(--success)]'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--text-primary)]',
                )}
              >
                <PlatformLogo
                  platform="twitter"
                  size="xs"
                  className="size-4 rounded-[4.5px]"
                />
                {twitterCookieValid ? (
                  <>
                    <span>X Cookie 已就绪</span>
                    <CheckCircle2 className="size-3.5 shrink-0" />
                  </>
                ) : (
                  <span>X Cookie 配置</span>
                )}
              </button>
            </>
          )}

          {route.view === 'parse' && route.sub !== 'author' && (
            <>
              <button
                type="button"
                onClick={() => navigate('bili', 'parser')}
                title="切换到 B 站下载工作站（先解析选集，再配置画质与弹幕字幕）"
                className="plat-badge-bilibili inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.75 py-1 text-xs font-semibold transition-all hover:brightness-110"
              >
                <Tv2 className="size-3.5 shrink-0" />
                <span>B 站选集下载器</span>
                {activeDownloadsCount > 0 && (
                  <span className="rounded-full bg-[#fb7299] px-1.5 py-px text-[0.64rem] leading-3.5 font-bold text-white tabular-nums">
                    {activeDownloadsCount}
                  </span>
                )}
              </button>

              <button
                type="button"
                onClick={() => navigate('settings', 'sessions')}
                title="管理抖音、小红书、B 站与网易云音乐扫码登录会话"
                className="inline-flex cursor-pointer items-center gap-1.75 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-subtle)] py-1 pr-2.5 pl-1.75 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--accent-border)] hover:text-[var(--text-primary)]"
              >
                <QRPlatformLogoStack
                  activePlatforms={Object.fromEntries(
                    QR_AUTH_PLATFORMS.map((p) => [
                      p,
                      Boolean(authSessions[p]?.logged_in),
                    ]),
                  )}
                />
                <span>
                  {loggedInCount > 0
                    ? `已登录 ${loggedInCount} 站`
                    : '扫码会话'}
                </span>
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

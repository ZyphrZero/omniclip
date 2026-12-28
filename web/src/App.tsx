import { useEffect, useRef } from 'react'

import { AppShell } from '@/components/layout'
import { Toaster } from '@/components/ui/toast'
import {
  ApiKeyPromptDialog,
  AuthAlertBanner,
  AuthGateScreen,
  SettingsWorkspace,
} from '@/features/auth'
import { BatchParsePanel } from '@/features/batch'
import { BilibiliWorkspace } from '@/features/bilibili'
import { CommitLogDialog } from '@/features/changelog'
import { DouyinHomePanel } from '@/features/douyin-home'
import {
  LightboxModal,
  MediaResultCard,
  WorkDetailDialog,
} from '@/features/media'
import {
  SingleParsePanel,
  type RenderMediaCardFn,
} from '@/features/single'
import { disposeMediaWithin } from '@/lib/api'
import { AppProvider, useApp } from '@/lib/app-context'
import type { StudioRoute } from '@/lib/types'
import { cn } from '@/lib/utils'

interface WorkspacePanelRefs {
  parseSingle: HTMLDivElement | null
  parseBatch: HTMLDivElement | null
  parseAuthor: HTMLDivElement | null
  bili: HTMLDivElement | null
  settings: HTMLDivElement | null
}

function getPanelElementForRoute(
  refs: WorkspacePanelRefs,
  route: StudioRoute,
): HTMLDivElement | null {
  if (route.view === 'parse') {
    if (route.sub === 'batch') return refs.parseBatch
    if (route.sub === 'author') return refs.parseAuthor
    return refs.parseSingle
  }
  if (route.view === 'bili') {
    return refs.bili
  }
  return refs.settings
}

function createParseMediaRenderer(returnRoute: StudioRoute): RenderMediaCardFn {
  return function renderParseMediaCard(props) {
    const { onReparseEpisode } = props
    const bridgedReparseWithParams = onReparseEpisode
      ? (params: Record<string, string>) => {
          const parsedPage = params.p ? Number(params.p) : undefined
          const options: {
            page?: number
            quality?: string
            codec?: string
            format?: string
            level?: string
          } = {
            page:
              parsedPage !== undefined &&
              Number.isFinite(parsedPage) &&
              parsedPage > 0
                ? parsedPage
                : undefined,
            quality: params.quality || undefined,
            codec: params.codec,
            format: params.format || undefined,
            level: params.level,
          }
          onReparseEpisode(params.url || '', options)
        }
      : undefined

    return (
      <MediaResultCard
        {...props}
        returnRoute={returnRoute}
        onReparseWithParams={bridgedReparseWithParams}
      />
    )
  }
}

const renderSingleMediaCard: RenderMediaCardFn = createParseMediaRenderer({
  view: 'parse',
  sub: 'single',
})

const renderBatchMediaCard: RenderMediaCardFn = createParseMediaRenderer({
  view: 'parse',
  sub: 'batch',
})

function UnlockedStudioWorkspace() {
  const { route } = useApp()
  const prevRouteRef = useRef<StudioRoute>(route)
  const panelRefs = useRef<WorkspacePanelRefs>({
    parseSingle: null,
    parseBatch: null,
    parseAuthor: null,
    bili: null,
    settings: null,
  })

  // Pause & release active <video>/<audio> `/api/v1/proxy` streams when leaving a domain or sub-workspace
  useEffect(() => {
    const prevRoute = prevRouteRef.current
    if (prevRoute.view !== route.view || prevRoute.sub !== route.sub) {
      disposeMediaWithin(getPanelElementForRoute(panelRefs.current, prevRoute))
      prevRouteRef.current = route
    }
  }, [route])

  const isParseDomain = route.view === 'parse'
  const isParseSingle = isParseDomain && route.sub === 'single'
  const isParseBatch = isParseDomain && route.sub === 'batch'
  const isParseAuthor = isParseDomain && route.sub === 'author'
  const isBiliDomain = route.view === 'bili'
  const isSettingsDomain = route.view === 'settings'

  return (
    <>
      <AppShell headerBanner={<AuthAlertBanner />}>
        {/* Domain 1: 媒体解析中心 (`parse/single`, `parse/batch`, `parse/author`) */}
        <div
          id="domain-parse"
          data-domain="parse"
          hidden={!isParseDomain}
          className={cn(!isParseDomain && 'hidden')}
        >
          <div
            ref={(el) => {
              panelRefs.current.parseSingle = el
            }}
            role="tabpanel"
            aria-label="单作品解析"
            data-subview-panel="parse:single"
            hidden={!isParseSingle}
            className={cn(!isParseSingle && 'hidden')}
          >
            <SingleParsePanel renderMediaCard={renderSingleMediaCard} />
          </div>

          <div
            ref={(el) => {
              panelRefs.current.parseBatch = el
            }}
            role="tabpanel"
            aria-label="批量提取解析"
            data-subview-panel="parse:batch"
            hidden={!isParseBatch}
            className={cn(!isParseBatch && 'hidden')}
          >
            <BatchParsePanel renderMediaCard={renderBatchMediaCard} />
          </div>

          <div
            ref={(el) => {
              panelRefs.current.parseAuthor = el
            }}
            role="tabpanel"
            aria-label="作者主页与搜索采集"
            data-subview-panel="parse:author"
            hidden={!isParseAuthor}
            className={cn(!isParseAuthor && 'hidden')}
          >
            <DouyinHomePanel />
          </div>
        </div>

        {/* Domain 2: B 站下载工作站 (`bili/parser`, `bili/active`, `bili/completed`, `bili/defaults`) */}
        <div
          ref={(el) => {
            panelRefs.current.bili = el
          }}
          id="domain-bili"
          data-domain="bili"
          hidden={!isBiliDomain}
          className={cn(!isBiliDomain && 'hidden')}
        >
          <BilibiliWorkspace />
        </div>

        {/* Standalone Entry: 平台登录与 Cookie (`settings/sessions`) */}
        <div
          ref={(el) => {
            panelRefs.current.settings = el
          }}
          id="domain-settings"
          data-domain="settings"
          hidden={!isSettingsDomain}
          className={cn(!isSettingsDomain && 'hidden')}
        >
          <SettingsWorkspace />
        </div>
      </AppShell>

      {/* Global Overlays & Dialogs */}
      <ApiKeyPromptDialog />
      <CommitLogDialog />
      <WorkDetailDialog />
      <LightboxModal />
      <Toaster />
    </>
  )
}

function StudioWorkspace() {
  const { authGateStatus } = useApp()

  // Fail-closed gate: keep the entire workspace completely unmounted until server auth passes
  if (authGateStatus !== 'unlocked') {
    return (
      <>
        <AuthGateScreen />
        <Toaster />
      </>
    )
  }

  return <UnlockedStudioWorkspace />
}

export function App() {
  return (
    <AppProvider>
      <StudioWorkspace />
    </AppProvider>
  )
}

export default App

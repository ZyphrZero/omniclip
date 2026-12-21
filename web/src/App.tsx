import { useEffect, useRef } from 'react'

import { AppShell } from '@/components/layout'
import { Toaster } from '@/components/ui/toast'
import {
  AuthAlertBanner,
  CredentialsDialog,
  WebQRAuthPanel,
} from '@/features/auth'
import { BatchParsePanel } from '@/features/batch'
import { DouyinHomePanel } from '@/features/douyin-home'
import { BilibiliDownloadsPanel } from '@/features/downloads'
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
import type { StudioTab } from '@/lib/types'
import { cn } from '@/lib/utils'

function createTabMediaRenderer(returnTab: StudioTab): RenderMediaCardFn {
  return function renderTabMediaCard(props) {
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
        returnTab={returnTab}
        onReparseWithParams={bridgedReparseWithParams}
      />
    )
  }
}

const renderSingleMediaCard: RenderMediaCardFn = createTabMediaRenderer('single')
const renderBatchMediaCard: RenderMediaCardFn = createTabMediaRenderer('batch')

function StudioWorkspace() {
  const { activeTab } = useApp()
  const prevTabRef = useRef<StudioTab>(activeTab)
  const panelRefs = useRef<Record<StudioTab, HTMLDivElement | null>>({
    single: null,
    batch: null,
    downloads: null,
    douyinhome: null,
    auth: null,
  })

  // Pause & release active <video>/<audio> proxy streams when leaving a tab
  useEffect(() => {
    const prevTab = prevTabRef.current
    if (prevTab !== activeTab) {
      disposeMediaWithin(panelRefs.current[prevTab])
      prevTabRef.current = activeTab
    }
  }, [activeTab])

  return (
    <>
      <AppShell headerBanner={<AuthAlertBanner />}>
        {/* 1. Single Work Parse (`SingleParsePanel` carries `id="panel-single"`) */}
        <div
          ref={(el) => {
            panelRefs.current.single = el
          }}
          role="tabpanel"
          aria-labelledby="tab-single"
          data-tab-panel="single"
          hidden={activeTab !== 'single'}
          className={cn(activeTab !== 'single' && 'hidden')}
        >
          <SingleParsePanel renderMediaCard={renderSingleMediaCard} />
        </div>

        {/* 2. Batch Multi-Link Parse (`BatchParsePanel` carries `id="panel-batch"`) */}
        <div
          ref={(el) => {
            panelRefs.current.batch = el
          }}
          role="tabpanel"
          aria-labelledby="tab-batch"
          data-tab-panel="batch"
          hidden={activeTab !== 'batch'}
          className={cn(activeTab !== 'batch' && 'hidden')}
        >
          <BatchParsePanel renderMediaCard={renderBatchMediaCard} />
        </div>

        {/* 3. Bilibili High-Speed Downloads (`BilibiliDownloadsPanel` carries `id="panel-downloads"` & `role="tabpanel"`) */}
        <div
          ref={(el) => {
            panelRefs.current.downloads = el
          }}
          data-tab-panel="downloads"
          hidden={activeTab !== 'downloads'}
          className={cn(activeTab !== 'downloads' && 'hidden')}
        >
          <BilibiliDownloadsPanel />
        </div>

        {/* 4. Douyin Homepage Cursor Pagination (`DouyinHomePanel` carries `id="panel-douyinhome"`) */}
        <div
          ref={(el) => {
            panelRefs.current.douyinhome = el
          }}
          role="tabpanel"
          aria-labelledby="tab-douyinhome"
          data-tab-panel="douyinhome"
          hidden={activeTab !== 'douyinhome'}
          className={cn(activeTab !== 'douyinhome' && 'hidden')}
        >
          <DouyinHomePanel />
        </div>

        {/* 5. Web QR Login & Session Manager (`WebQRAuthPanel` carries `id="panel-auth"` & `role="tabpanel"`) */}
        <div
          ref={(el) => {
            panelRefs.current.auth = el
          }}
          data-tab-panel="auth"
          hidden={activeTab !== 'auth'}
          className={cn(activeTab !== 'auth' && 'hidden')}
        >
          <WebQRAuthPanel />
        </div>
      </AppShell>

      {/* Global Overlays & Dialogs */}
      <CredentialsDialog />
      <WorkDetailDialog />
      <LightboxModal />
      <Toaster />
    </>
  )
}

export function App() {
  return (
    <AppProvider>
      <StudioWorkspace />
    </AppProvider>
  )
}

export default App

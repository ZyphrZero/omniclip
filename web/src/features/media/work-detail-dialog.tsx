import { useEffect, useRef, useState } from 'react'
import { Eye, FileJson } from 'lucide-react'

import { Badge } from '@/components/ui/badge'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { disposeMediaWithin } from '@/lib/api'
import { useApp } from '@/lib/app-context'
import { getPlatformLabel } from '@/lib/platforms'
import { JsonViewer } from './json-viewer'
import { MediaResultCard } from './media-result-card'

export function WorkDetailDialog() {
  const { closeWorkDetail, detailModal, route } = useApp()
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const [tabState, setTabState] = useState<{
    forMedia: typeof detailModal.media
    tab: 'preview' | 'json'
  }>({
    forMedia: null,
    tab: 'preview',
  })

  // Deterministically dispose active <video>/<audio> streams when dialog closes
  useEffect(() => {
    if (!detailModal.open) {
      disposeMediaWithin(bodyRef.current)
    }
  }, [detailModal.open])

  const {
    media,
    platform,
    previewOnly,
    rawResponse,
    returnRoute,
    returnTab,
    sourceUrl,
    onReparseWithParams,
  } = detailModal

  const isPreviewOnly = Boolean(previewOnly)

  const viewTab: 'preview' | 'json' =
    tabState.forMedia === media ? tabState.tab : 'preview'

  const setViewTab = (nextTab: 'preview' | 'json') => {
    setTabState({ forMedia: media, tab: nextTab })
  }

  let dialogTitle = isPreviewOnly ? '作品在线预览与 JSON 检视' : '作品详情预览'
  if (media?.title) {
    dialogTitle = media.title.slice(0, 56)
  }

  let effectiveJsonPayload: unknown = null
  if (rawResponse !== undefined) {
    effectiveJsonPayload = rawResponse
  } else if (media) {
    effectiveJsonPayload = { code: 200, msg: '解析成功', data: media }
  }

  return (
    <Dialog
      open={detailModal.open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          disposeMediaWithin(bodyRef.current)
          closeWorkDetail()
        }
      }}
    >
      <DialogContent className="flex max-h-[90vh] w-full max-w-4xl flex-col gap-0 overflow-hidden p-0 sm:max-w-4xl">
        <DialogHeader className="border-b border-[var(--border-subtle)] px-5 py-4 pr-12">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                {platform && platform !== 'auto' && (
                  <Badge platform={platform}>
                    {getPlatformLabel(platform)}
                  </Badge>
                )}
                {isPreviewOnly && <Badge variant="bili">在线预览模式</Badge>}
                <DialogTitle className="truncate text-base sm:text-lg">
                  {dialogTitle}
                </DialogTitle>
              </div>
              <DialogDescription
                className={sourceUrl ? 'mt-1 truncate' : 'sr-only'}
              >
                {sourceUrl
                  ? `来源链接：${sourceUrl}`
                  : isPreviewOnly
                    ? '分集在线音画同步预览与统一 JSON 3.0 载荷检视'
                    : '媒体在线预览、多流切换与统一 JSON 3.0 载荷检视'}
              </DialogDescription>
            </div>

            {media && (
              <Tabs
                value={viewTab}
                onValueChange={(v) => setViewTab(v as 'preview' | 'json')}
              >
                <TabsList className="h-8">
                  <TabsTrigger value="preview" className="px-2.5 text-xs">
                    <Eye className="size-3.5" />
                    <span>{isPreviewOnly ? '在线预览' : '详情预览'}</span>
                  </TabsTrigger>
                  <TabsTrigger value="json" className="px-2.5 text-xs">
                    <FileJson className="size-3.5" />
                    <span>3.0 JSON</span>
                  </TabsTrigger>
                </TabsList>
              </Tabs>
            )}
          </div>
        </DialogHeader>

        <div ref={bodyRef} className="flex-1 overflow-y-auto px-5 py-4.5">
          {media ? (
            <Tabs
              value={viewTab}
              onValueChange={(v) => setViewTab(v as 'preview' | 'json')}
            >
              <TabsContent value="preview" className="m-0">
                <MediaResultCard
                  media={media}
                  platformHint={platform}
                  rawResponse={effectiveJsonPayload}
                  sourceUrl={sourceUrl}
                  returnRoute={returnRoute || route}
                  returnTab={returnTab}
                  previewOnly={isPreviewOnly}
                  onReparseWithParams={onReparseWithParams}
                  compact={true}
                  isolatedImageFormat={true}
                  hideInlineJsonToggle={true}
                  hidePlatformBadge={Boolean(platform && platform !== 'auto')}
                />
              </TabsContent>
              <TabsContent value="json" className="m-0">
                <JsonViewer
                  data={effectiveJsonPayload}
                  defaultExpandedDepth={3}
                />
              </TabsContent>
            </Tabs>
          ) : effectiveJsonPayload !== null ? (
            <JsonViewer data={effectiveJsonPayload} defaultExpandedDepth={3} />
          ) : (
            <p className="py-10 text-center text-sm text-[var(--text-muted)]">
              暂无可展示的作品详情数据
            </p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}

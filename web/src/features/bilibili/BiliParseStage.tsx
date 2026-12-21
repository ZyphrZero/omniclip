import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react'
import {
  AlertCircle,
  BookOpen,
  CheckCircle2,
  ClipboardPaste,
  FolderHeart,
  KeyRound,
  Layers,
  ListVideo,
  Loader2,
  Search,
  StopCircle,
  Trash2,
  Tv2,
  UserCheck,
} from 'lucide-react'

import { QRPlatformLogo } from '@/components/icons/qr-platform-logos'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Textarea } from '@/components/ui/textarea'
import { parseBilibili } from '@/lib/api'
import { useApp } from '@/lib/app-context'
import {
  detectBilibiliSubtypeLabel,
  isBareBilibiliId,
  showToast,
} from '@/lib/platforms'
import { cn } from '@/lib/utils'

import {
  computeDefaultSelectedUids,
  hydrateWorkGroupFromMedia,
  mergePaginatedWorkGroup,
  type ParsedWorkGroup,
} from './bili-helpers'
import { BiliDownloadOptionsDialog } from './BiliDownloadOptionsDialog'
import { BiliEpisodeTable } from './BiliEpisodeTable'

const COLLECTION_PAGE_SIZE = 30

interface ParseFailureItem {
  input: string
  code: number
  msg: string
  isServerApiKeyUnauthorized: boolean
}

export interface BiliParseStageProps {
  onEnqueuedSuccess: () => Promise<void>
}

export function BiliParseStage({ onEnqueuedSuccess }: BiliParseStageProps) {
  const {
    biliHandoff,
    clearBiliHandoff,
    bilibiliLoggedIn,
    authSessions,
    openAuthForPlatform,
    openApiKeyPrompt,
  } = useApp()

  const [inputText, setInputText] = useState('')
  const [workGroups, setWorkGroups] = useState<ParsedWorkGroup[]>([])
  const [selectedUids, setSelectedUids] = useState<Set<string>>(
    () => new Set(),
  )
  const [parsing, setParsing] = useState(false)
  const [parseProgress, setParseProgress] = useState<{
    current: number
    total: number
  }>({ current: 0, total: 0 })
  const [parseFailures, setParseFailures] = useState<ParseFailureItem[]>([])
  const [optionsDialogOpen, setOptionsDialogOpen] = useState(false)

  const abortCtrlRef = useRef<AbortController | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)

  useEffect(() => {
    return () => {
      abortCtrlRef.current?.abort()
    }
  }, [])

  const inputLines = useMemo(
    () =>
      inputText
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean),
    [inputText],
  )

  const detectedSubtypeSummary = useMemo(() => {
    if (inputLines.length === 0) return ''
    if (inputLines.length > 1) {
      return `批量解析模式 · ${inputLines.length} 条链接`
    }
    return detectBilibiliSubtypeLabel(inputLines[0])
  }, [inputLines])

  const executeParseLines = useCallback(
    async (linesToParse: string[], mode: 'replace' | 'append' = 'replace') => {
      const cleaned = linesToParse.map((s) => s.trim()).filter(Boolean)
      if (cleaned.length === 0) {
        showToast(
          '请先粘贴 B 站视频 / 番剧 / 课堂 / 收藏夹 / 合集 / UP 空间链接或 BV/av/ep/ss/md/ml 号',
          'error',
        )
        textareaRef.current?.focus()
        return
      }

      abortCtrlRef.current?.abort()
      const ctrl = new AbortController()
      abortCtrlRef.current = ctrl

      setParsing(true)
      setParseProgress({ current: 0, total: cleaned.length })
      if (mode === 'replace') {
        setParseFailures([])
      }

      const nextGroups: ParsedWorkGroup[] = []
      const nextDefaultUids: string[] = []
      const failures: ParseFailureItem[] = []

      try {
        for (let i = 0; i < cleaned.length; i++) {
          if (ctrl.signal.aborted) break
          const rawLine = cleaned[i]
          if (!rawLine) continue

          setParseProgress({ current: i + 1, total: cleaned.length })

          try {
            const reqParams: {
              url: string
              id?: string
              ps: number
            } = {
              url: rawLine,
              ps: COLLECTION_PAGE_SIZE,
            }
            if (isBareBilibiliId(rawLine)) {
              reqParams.id = rawLine
            }

            const res = await parseBilibili(reqParams, ctrl.signal)
            if (!res.ok) {
              failures.push({
                input: rawLine,
                code: res.code,
                msg: res.msg || '解析失败',
                isServerApiKeyUnauthorized: res.isServerApiKeyUnauthorized,
              })
              continue
            }

            const group = hydrateWorkGroupFromMedia(
              res.data,
              rawLine,
              res.raw,
            )
            nextGroups.push(group)
            nextDefaultUids.push(...computeDefaultSelectedUids(group))
          } catch (err) {
            if (ctrl.signal.aborted) break
            failures.push({
              input: rawLine,
              code: 500,
              msg: err instanceof Error ? err.message : '网络请求异常',
              isServerApiKeyUnauthorized: false,
            })
          }
        }

        if (ctrl.signal.aborted && nextGroups.length === 0) {
          showToast('已取消链接解析', 'info')
          return
        }

        setParseFailures((prev) =>
          mode === 'append' ? [...prev, ...failures] : failures,
        )

        if (nextGroups.length > 0) {
          if (mode === 'append') {
            setWorkGroups((prev) => [...prev, ...nextGroups])
            setSelectedUids((prev) => {
              const merged = new Set(prev)
              for (const uid of nextDefaultUids) merged.add(uid)
              return merged
            })
          } else {
            setWorkGroups(nextGroups)
            setSelectedUids(new Set(nextDefaultUids))
          }

          const totalEps = nextGroups.reduce(
            (sum, g) => sum + g.episodes.length,
            0,
          )
          showToast(
            `解析成功：展开 ${totalEps} 个可选分集，请勾选并配置下载参数`,
            'success',
          )
        } else if (failures.length > 0) {
          showToast(failures[0]?.msg || 'B 站链接解析未成功', 'error')
        }
      } finally {
        if (abortCtrlRef.current === ctrl) {
          abortCtrlRef.current = null
        }
        setParsing(false)
      }
    },
    [],
  )

  // Consume cross-domain `useApp().biliHandoff` (NEVER auto-enqueues downloads!)
  useEffect(() => {
    if (!biliHandoff) return
    const snapshot = biliHandoff

    queueMicrotask(() => {
      clearBiliHandoff()

      if (snapshot.seedMedia) {
        const displaySource =
          snapshot.sourceUrl ||
          String(snapshot.seedMedia.extra?.webpage_url || '') ||
          String(snapshot.seedMedia.extra?.bvid || '')
        const hydrated = hydrateWorkGroupFromMedia(
          snapshot.seedMedia,
          displaySource,
          snapshot.rawResponse,
        )
        const defaults = computeDefaultSelectedUids(hydrated)
        setInputText(displaySource)
        setParseFailures([])
        setWorkGroups([hydrated])
        setSelectedUids(new Set(defaults))
        return
      }

      const handoffUrls =
        Array.isArray(snapshot.urls) && snapshot.urls.length > 0
          ? snapshot.urls
          : snapshot.sourceUrl
            ? [snapshot.sourceUrl]
            : []

      if (handoffUrls.length > 0) {
        const joined = handoffUrls.join('\n')
        setInputText(joined)
        void executeParseLines(handoffUrls, 'replace')
      }
    })
  }, [biliHandoff, clearBiliHandoff, executeParseLines])

  const handleLoadNextCollectionPage = useCallback(
    async (groupId: string): Promise<boolean> => {
      const targetGroup = workGroups.find((g) => g.id === groupId)
      if (!targetGroup || !targetGroup.hasMore) return false

      const nextPn = targetGroup.currentPage + 1
      const reqParams: {
        url: string
        id?: string
        pn: number
        ps: number
      } = {
        url: targetGroup.sourceInput,
        pn: nextPn,
        ps: COLLECTION_PAGE_SIZE,
      }
      if (isBareBilibiliId(targetGroup.sourceInput)) {
        reqParams.id = targetGroup.sourceInput
      }

      const res = await parseBilibili(reqParams)
      if (!res.ok) {
        showToast(res.msg || `加载第 ${nextPn} 页失败`, 'error')
        return false
      }

      const { merged, addedEpisodes } = mergePaginatedWorkGroup(
        targetGroup,
        res.data,
        nextPn,
      )

      setWorkGroups((prev) =>
        prev.map((g) => (g.id === groupId ? merged : g)),
      )

      if (addedEpisodes.length > 0) {
        setSelectedUids((prev) => {
          const next = new Set(prev)
          for (const ep of addedEpisodes) {
            next.add(ep.uid)
          }
          return next
        })
      }

      return merged.hasMore
    },
    [workGroups],
  )

  const handleRemoveGroup = useCallback((groupId: string) => {
    setWorkGroups((prev) => {
      const target = prev.find((g) => g.id === groupId)
      if (target) {
        const removeSet = new Set(target.episodes.map((e) => e.uid))
        setSelectedUids((curr) => {
          const next = new Set(curr)
          for (const uid of removeSet) next.delete(uid)
          return next
        })
      }
      return prev.filter((g) => g.id !== groupId)
    })
  }, [])

  const handlePaste = async () => {
    try {
      const clip = await navigator.clipboard.readText()
      if (clip && clip.trim()) {
        setInputText((prev) =>
          prev.trim() ? `${prev.trim()}\n${clip.trim()}` : clip.trim(),
        )
        textareaRef.current?.focus()
      } else {
        showToast('剪贴板为空', 'info')
      }
    } catch {
      showToast('浏览器未授权读取剪贴板，请使用 Ctrl+V 手动粘贴', 'error')
    }
  }

  const handleClearAll = () => {
    abortCtrlRef.current?.abort()
    setInputText('')
    setWorkGroups([])
    setSelectedUids(new Set())
    setParseFailures([])
    textareaRef.current?.focus()
  }

  const handleTextareaKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault()
      if (parsing) return
      void executeParseLines(inputLines, 'replace')
    }
  }

  const selectedEpisodes = useMemo(
    () =>
      workGroups
        .flatMap((g) => g.episodes)
        .filter((ep) => selectedUids.has(ep.uid)),
    [selectedUids, workGroups],
  )

  const biliNickname =
    authSessions.bilibili?.user?.nickname ||
    authSessions.bilibili?.user?.user_id ||
    ''

  return (
    <div className="flex flex-col gap-4">
      {/* Workflow Step Strip & Bilibili Parse Bar Card */}
      <Card className="flex flex-col gap-3.5 p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          {/* 4-Step Non-Direct-Download Workflow Pill */}
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <span
              className={cn(
                'inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 font-semibold',
                workGroups.length === 0
                  ? 'border-[#fb7299]/50 bg-[#fb7299]/12 text-[#fb7299]'
                  : 'border-[var(--success-border)] bg-[var(--success-soft)] text-[var(--success)]',
              )}
            >
              <span>1. 解析链接</span>
            </span>
            <span className="text-[var(--text-muted)]">→</span>
            <span
              className={cn(
                'inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 font-semibold',
                workGroups.length > 0 && !optionsDialogOpen
                  ? 'border-[#fb7299]/50 bg-[#fb7299]/12 text-[#fb7299]'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-muted)]',
              )}
            >
              <span>2. 勾选分集</span>
            </span>
            <span className="text-[var(--text-muted)]">→</span>
            <span
              className={cn(
                'inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 font-semibold',
                optionsDialogOpen
                  ? 'border-[#fb7299]/50 bg-[#fb7299]/12 text-[#fb7299]'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-muted)]',
              )}
            >
              <span>3. 配置画质与弹幕字幕</span>
            </span>
            <span className="text-[var(--text-muted)]">→</span>
            <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2.5 py-0.5 font-medium text-[var(--text-muted)]">
              <span>4. 确认入队</span>
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {detectedSubtypeSummary && (
              <Badge variant="bili">{detectedSubtypeSummary}</Badge>
            )}

            {bilibiliLoggedIn ? (
              <span className="inline-flex items-center gap-1 text-xs font-medium text-[var(--success)] md:hidden">
                <CheckCircle2 className="size-3.5" />
                <span>已登录{biliNickname ? ` · ${biliNickname}` : ''}</span>
              </span>
            ) : (
              <button
                type="button"
                onClick={() =>
                  openAuthForPlatform('bilibili', {
                    returnRoute: { view: 'bili', sub: 'parser' },
                    autoStartQR: true,
                  })
                }
                className="inline-flex cursor-pointer items-center gap-1.25 rounded-full border border-[var(--warning-border)] bg-[var(--warning-soft)] py-0.5 pr-2.5 pl-1.25 text-xs font-semibold text-[var(--warning)] transition-all hover:brightness-108 md:hidden"
              >
                <QRPlatformLogo
                  platform="bilibili"
                  size="xs"
                  className="size-3.75 rounded-[4px]"
                />
                <span>未登录 · 扫码解锁高画质</span>
              </button>
            )}
          </div>
        </div>

        <Textarea
          ref={textareaRef}
          id="biliWorkstationParseInput"
          rows={2}
          spellCheck={false}
          disabled={parsing}
          value={inputText}
          onChange={(e) => setInputText(e.target.value)}
          onKeyDown={handleTextareaKeyDown}
          placeholder="输入 B 站视频 / 多P / 番剧(ep·ss·md) / 课堂 / 收藏夹(ml) / 合集 / UP空间链接或编号（支持每行一条批量解析展开选集，不会直接下载）..."
          className="min-h-20 resize-y"
        />

        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="subtle"
              size="sm"
              disabled={parsing}
              onClick={() => void handlePaste()}
            >
              <ClipboardPaste className="size-3.75" />
              <span>粘贴</span>
            </Button>

            <Button
              type="button"
              variant="subtle"
              size="sm"
              disabled={parsing && workGroups.length === 0 && !inputText}
              onClick={handleClearAll}
            >
              <Trash2 className="size-3.75" />
              <span>清空</span>
            </Button>

            {workGroups.length > 0 && !parsing && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => void executeParseLines(inputLines, 'append')}
                title="将输入框中的新链接追加到下方选集列表，保留已解析作品"
              >
                <Layers className="size-3.75" />
                <span>追加解析</span>
              </Button>
            )}
          </div>

          <div className="flex w-full items-center justify-end gap-2.5 sm:w-auto">
            {parsing ? (
              <>
                <Badge variant="accent" className="is-live-pill tabular-nums">
                  正在解析 {parseProgress.current} / {parseProgress.total}...
                </Badge>
                <Button
                  type="button"
                  variant="destructive-ghost"
                  size="sm"
                  onClick={() => abortCtrlRef.current?.abort()}
                >
                  <StopCircle className="size-4" />
                  <span>取消</span>
                </Button>
              </>
            ) : (
              <>
                <span className="hidden items-center gap-1 text-xs text-[var(--text-muted)] sm:inline-flex">
                  <kbd className="rounded-[6px] border border-b-2 border-[var(--border-strong)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[0.7rem] text-[var(--text-secondary)]">
                    Ctrl
                  </kbd>
                  <span>+</span>
                  <kbd className="rounded-[6px] border border-b-2 border-[var(--border-strong)] bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[0.7rem] text-[var(--text-secondary)]">
                    Enter
                  </kbd>
                </span>

                <Button
                  type="button"
                  variant="primary"
                  size="lg"
                  onClick={() => void executeParseLines(inputLines, 'replace')}
                  className="flex-1 sm:flex-none"
                >
                  {parsing ? (
                    <Loader2 className="size-4 animate-spin" />
                  ) : (
                    <Search className="size-4" />
                  )}
                  <span>解析链接</span>
                </Button>
              </>
            )}
          </div>
        </div>
      </Card>

      {/* Parse Failures Alert (with 401 Recovery Actions) */}
      {parseFailures.length > 0 && (
        <Alert variant="destructive" className="flex-col items-stretch gap-2.5">
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-start gap-2.5">
              <AlertCircle className="mt-0.5 size-4.5 shrink-0 text-[var(--danger)]" />
              <div className="min-w-0">
                <AlertTitle>
                  {parseFailures.length} 条链接解析未成功
                </AlertTitle>
                <AlertDescription className="mt-1">
                  <ul className="m-0 list-disc space-y-1 pl-4">
                    {parseFailures.map((f) => (
                      <li key={`${f.input}:${f.code}`} className="break-all">
                        <code className="mr-1.5 rounded bg-[var(--bg-subtle)] px-1 py-0.5 text-[0.72rem]">
                          {f.input}
                        </code>
                        <span>
                          ({f.code}) {f.msg}
                        </span>
                      </li>
                    ))}
                  </ul>
                </AlertDescription>
              </div>
            </div>

            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => setParseFailures([])}
            >
              关闭
            </Button>
          </div>

          {parseFailures.some((f) => f.code === 401) && (
            <div className="flex flex-wrap items-center gap-2 pt-1">
              {parseFailures.some((f) => f.isServerApiKeyUnauthorized) ? (
                <Button
                  type="button"
                  variant="primary"
                  size="xs"
                  onClick={openApiKeyPrompt}
                >
                  <KeyRound className="size-3.5" />
                  <span>输入服务端 API Key</span>
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="primary"
                  size="xs"
                  onClick={() =>
                    openAuthForPlatform('bilibili', {
                      returnRoute: { view: 'bili', sub: 'parser' },
                      autoStartQR: true,
                    })
                  }
                >
                  <QRPlatformLogo
                    platform="bilibili"
                    size="xs"
                    className="size-4 rounded-[4.5px]"
                  />
                  <span>前往 B 站扫码登录</span>
                </Button>
              )}
            </div>
          )}
        </Alert>
      )}

      {/* Episode Table (`EPISODE_SELECTION`) vs Guided Empty State (`IDLE`) */}
      {workGroups.length > 0 ? (
        <BiliEpisodeTable
          workGroups={workGroups}
          selectedUids={selectedUids}
          onChangeSelectedUids={setSelectedUids}
          onLoadNextPage={handleLoadNextCollectionPage}
          onRemoveGroup={handleRemoveGroup}
          onOpenOptionsDialog={() => setOptionsDialogOpen(true)}
        />
      ) : (
        <div className="rounded-[20px] border border-dashed border-[var(--border-strong)] px-5 py-8 text-center">
          <p className="m-0 text-[0.98rem] font-bold">
            先解析展开剧集与流信息，再按需选集配置下载
          </p>
          <p className="mx-auto mt-1.5 mb-0 max-w-[640px] text-[0.82rem] text-[var(--text-muted)]">
            支持单条或多行批量解析以下全部 B 站资源类型，绝不直接盲目触发下载：
          </p>

          <div className="mt-5 grid grid-cols-1 gap-2.5 text-left sm:grid-cols-2 lg:grid-cols-4">
            <div className="flex items-start gap-2.75 rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.25">
              <span className="grid size-8 shrink-0 place-items-center rounded-[9px] bg-[#fb7299]/14 text-[#fb7299]">
                <ListVideo className="size-4" />
              </span>
              <div className="min-w-0">
                <strong className="block text-xs">投稿视频 & 多 P</strong>
                <span className="text-[0.72rem] text-[var(--text-muted)]">
                  BV / av 号、b23.tv 短链、全部分 P 展开
                </span>
              </div>
            </div>

            <div className="flex items-start gap-2.75 rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.25">
              <span className="grid size-8 shrink-0 place-items-center rounded-[9px] bg-[#00aeec]/14 text-[#00aeec]">
                <Tv2 className="size-4" />
              </span>
              <div className="min-w-0">
                <strong className="block text-xs">番剧 · 国创 · 影视</strong>
                <span className="text-[0.72rem] text-[var(--text-muted)]">
                  ep / ss / md 编号，自动区分正片与 PV 花絮
                </span>
              </div>
            </div>

            <div className="flex items-start gap-2.75 rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.25">
              <span className="grid size-8 shrink-0 place-items-center rounded-[9px] bg-[var(--accent-soft)] text-[var(--accent-text)]">
                <BookOpen className="size-4" />
              </span>
              <div className="min-w-0">
                <strong className="block text-xs">课堂课程 & 专题合集</strong>
                <span className="text-[0.72rem] text-[var(--text-muted)]">
                  cheese 课程、season / series 视频合集列表
                </span>
              </div>
            </div>

            <div className="flex items-start gap-2.75 rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.25">
              <span className="grid size-8 shrink-0 place-items-center rounded-[9px] bg-[var(--success-soft)] text-[var(--success)]">
                <FolderHeart className="size-4" />
              </span>
              <div className="min-w-0">
                <strong className="block text-xs flex items-center gap-1">
                  <span>收藏夹 & UP 空间</span>
                  <UserCheck className="size-3" />
                </strong>
                <span className="text-[0.72rem] text-[var(--text-muted)]">
                  ml 收藏夹与 space 投稿分页连续加载选集
                </span>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Stream, Sidecar Extras & Filename Template Configurator Modal */}
      <BiliDownloadOptionsDialog
        open={optionsDialogOpen}
        onOpenChange={setOptionsDialogOpen}
        selectedEpisodes={selectedEpisodes}
        workGroups={workGroups}
        onEnqueuedSuccess={onEnqueuedSuccess}
      />
    </div>
  )
}

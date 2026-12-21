import { useMemo, useState } from 'react'
import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Code2,
  Copy,
  Download,
  FileJson,
} from 'lucide-react'

import { Button } from '@/components/ui/button'
import {
  copyTextToClipboard,
  downloadBlobFile,
  showToast,
} from '@/lib/platforms'
import { cn } from '@/lib/utils'

export interface JsonViewerProps {
  data: unknown
  defaultExpandedDepth?: number
  filenamePrefix?: string
  className?: string
}

type ExpandDirective = {
  mode: 'default' | 'all' | 'none'
  generation: number
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val)
}

function renderPrimitiveToken(value: unknown) {
  if (value === null || value === undefined) {
    return <span className="jl">null</span>
  }
  if (typeof value === 'boolean') {
    return <span className="jb">{String(value)}</span>
  }
  if (typeof value === 'number') {
    return (
      <span className="jn">
        {Number.isFinite(value) ? String(value) : 'null'}
      </span>
    )
  }
  if (typeof value === 'string') {
    return <span className="js">{JSON.stringify(value)}</span>
  }
  return <span className="js">{JSON.stringify(String(value))}</span>
}

interface JsonTreeNodeProps {
  keyName?: string
  value: unknown
  depth: number
  isLast: boolean
  defaultExpandedDepth: number
  directive: ExpandDirective
}

function JsonTreeNode({
  keyName,
  value,
  depth,
  isLast,
  defaultExpandedDepth,
  directive,
}: JsonTreeNodeProps) {
  const isArray = Array.isArray(value)
  const isObj = isPlainObject(value)
  const isExpandable = isArray || isObj

  const computeInitialOpen = () => {
    if (directive.mode === 'all') return true
    if (directive.mode === 'none') return depth === 0
    return depth < defaultExpandedDepth
  }

  const [manualState, setManualState] = useState<{
    gen: number
    open: boolean
  } | null>(null)

  const isOpen =
    manualState && manualState.gen === directive.generation
      ? manualState.open
      : computeInitialOpen()

  const toggleOpen = () => {
    setManualState({
      gen: directive.generation,
      open: !isOpen,
    })
  }

  const comma = isLast ? '' : ','

  if (!isExpandable) {
    return (
      <div className="leading-relaxed">
        {keyName !== undefined && (
          <>
            <span className="jk">{JSON.stringify(keyName)}</span>
            <span className="text-slate-400">: </span>
          </>
        )}
        {renderPrimitiveToken(value)}
        {comma && <span className="text-slate-400">{comma}</span>}
      </div>
    )
  }

  const entries: Array<[string | undefined, unknown, string]> = isArray
    ? value.map((item, idx) => [undefined, item, `idx-${idx}`])
    : Object.entries(value).map(([k, v]) => [k, v, `key-${k}`])

  const openBracket = isArray ? '[' : '{'
  const closeBracket = isArray ? ']' : '}'
  const count = entries.length

  if (count === 0) {
    return (
      <div className="leading-relaxed">
        {keyName !== undefined && (
          <>
            <span className="jk">{JSON.stringify(keyName)}</span>
            <span className="text-slate-400">: </span>
          </>
        )}
        <span className="text-slate-300">
          {openBracket}
          {closeBracket}
        </span>
        {comma && <span className="text-slate-400">{comma}</span>}
      </div>
    )
  }

  const summaryLabel = isArray ? `${count} items` : `${count} keys`

  return (
    <div className="leading-relaxed">
      <div className="inline-flex flex-wrap items-center gap-1">
        <button
          type="button"
          onClick={toggleOpen}
          aria-expanded={isOpen}
          className="inline-flex cursor-pointer items-center gap-0.5 rounded px-1 py-0.25 text-left text-slate-300 transition-colors hover:bg-white/10 focus-visible:ring-1 focus-visible:ring-sky-400 focus-visible:outline-none"
        >
          {isOpen ? (
            <ChevronDown className="size-3.5 shrink-0 text-slate-400" />
          ) : (
            <ChevronRight className="size-3.5 shrink-0 text-slate-400" />
          )}
          {keyName !== undefined && (
            <>
              <span className="jk">{JSON.stringify(keyName)}</span>
              <span className="text-slate-400">: </span>
            </>
          )}
          <span className="text-slate-300">{openBracket}</span>
          {!isOpen && (
            <>
              <span className="mx-1 rounded bg-white/8 px-1.5 py-0.25 text-[0.7rem] text-slate-400">
                {summaryLabel}
              </span>
              <span className="text-slate-300">{closeBracket}</span>
              {comma && <span className="text-slate-400">{comma}</span>}
            </>
          )}
        </button>
      </div>

      {isOpen && (
        <>
          <div className="ml-3.5 border-l border-white/10 pl-3">
            {entries.map(([childKey, childVal, stableId], idx) => (
              <JsonTreeNode
                key={stableId}
                keyName={childKey}
                value={childVal}
                depth={depth + 1}
                isLast={idx === count - 1}
                defaultExpandedDepth={defaultExpandedDepth}
                directive={directive}
              />
            ))}
          </div>
          <div className="pl-1 text-slate-300">
            {closeBracket}
            {comma && <span className="text-slate-400">{comma}</span>}
          </div>
        </>
      )}
    </div>
  )
}

function renderHighlightedRawLines(formatted: string) {
  const tokenRegex =
    /("(?:\\u[a-zA-Z0-9]{4}|\\[^u]|[^\\"])*"(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)/g

  const parts: React.ReactNode[] = []
  let lastIndex = 0
  let match = tokenRegex.exec(formatted)
  let tokenIdx = 0

  while (match !== null) {
    if (match.index > lastIndex) {
      parts.push(formatted.slice(lastIndex, match.index))
    }
    const token = match[0]
    let cls = 'jn'
    if (token.startsWith('"')) {
      cls = match[2] ? 'jk' : 'js'
    } else if (token === 'true' || token === 'false') {
      cls = 'jb'
    } else if (token === 'null') {
      cls = 'jl'
    }
    parts.push(
      <span key={`tok-${tokenIdx++}`} className={cls}>
        {token}
      </span>,
    )
    lastIndex = match.index + token.length
    match = tokenRegex.exec(formatted)
  }

  if (lastIndex < formatted.length) {
    parts.push(formatted.slice(lastIndex))
  }

  return parts
}

export function JsonViewer({
  data,
  defaultExpandedDepth = 2,
  filenamePrefix = 'omniclip_3.0',
  className,
}: JsonViewerProps) {
  const [directive, setDirective] = useState<ExpandDirective>({
    mode: 'default',
    generation: 0,
  })
  const [rawMode, setRawMode] = useState(false)
  const [copied, setCopied] = useState(false)

  const formatted = useMemo(() => {
    try {
      return JSON.stringify(data ?? null, null, 2) || 'null'
    } catch {
      return String(data)
    }
  }, [data])

  const highlightedRaw = useMemo(() => {
    if (!rawMode) return null
    return renderHighlightedRawLines(formatted)
  }, [formatted, rawMode])

  const handleExpandAll = () => {
    setRawMode(false)
    setDirective((prev) => ({
      mode: 'all',
      generation: prev.generation + 1,
    }))
  }

  const handleCollapseAll = () => {
    setRawMode(false)
    setDirective((prev) => ({
      mode: 'none',
      generation: prev.generation + 1,
    }))
  }

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(formatted)
    if (ok) {
      setCopied(true)
      setTimeout(() => setCopied(false), 1600)
    }
    showToast(
      ok ? '已复制完整 3.0 JSON 响应' : '复制失败',
      ok ? 'success' : 'error',
    )
  }

  const handleDownload = () => {
    downloadBlobFile(
      formatted,
      `${filenamePrefix}_${Date.now()}.json`,
      'application/json;charset=utf-8',
    )
  }

  return (
    <div
      className={cn(
        'overflow-hidden rounded-[16px] border border-[var(--border-strong)] bg-[#0b0e17] text-[#e2e8f0] shadow-inner',
        className,
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-white/10 bg-white/[0.04] px-3.5 py-2.5 text-xs text-slate-300">
        <div className="flex items-center gap-2 font-medium">
          <FileJson className="size-3.5 text-sky-400" />
          <span>
            统一 JSON 格式 3.0 原始响应 ({formatted.length.toLocaleString()}{' '}
            chars)
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            variant="ghost-light"
            size="xs"
            onClick={handleExpandAll}
            title="展开全部 JSON 节点"
          >
            <ChevronsUpDown className="size-3.5" />
            <span>全部展开</span>
          </Button>
          <Button
            type="button"
            variant="ghost-light"
            size="xs"
            onClick={handleCollapseAll}
            title="折叠全部子节点"
          >
            <ChevronsDownUp className="size-3.5" />
            <span>全部折叠</span>
          </Button>
          <Button
            type="button"
            variant="ghost-light"
            size="xs"
            onClick={() => setRawMode((prev) => !prev)}
            title="切换交互折叠树 / 原始格式化文本"
          >
            <Code2 className="size-3.5" />
            <span>{rawMode ? '折叠树' : '原始文本'}</span>
          </Button>
          <Button
            type="button"
            variant="ghost-light"
            size="xs"
            onClick={handleCopy}
          >
            {copied ? (
              <Check className="size-3.5 text-emerald-400" />
            ) : (
              <Copy className="size-3.5" />
            )}
            <span>{copied ? '已复制' : '复制 JSON'}</span>
          </Button>
          <Button
            type="button"
            variant="ghost-light"
            size="xs"
            onClick={handleDownload}
          >
            <Download className="size-3.5" />
            <span>下载 .json</span>
          </Button>
        </div>
      </div>

      <div className="max-h-[480px] overflow-auto px-4 py-3.5 font-mono text-[0.79rem]">
        {rawMode ? (
          <pre className="m-0 leading-relaxed whitespace-pre-wrap break-all">
            {highlightedRaw}
          </pre>
        ) : (
          <JsonTreeNode
            value={data ?? null}
            depth={0}
            isLast={true}
            defaultExpandedDepth={defaultExpandedDepth}
            directive={directive}
          />
        )}
      </div>
    </div>
  )
}

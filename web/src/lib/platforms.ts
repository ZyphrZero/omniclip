// Platform metadata for all 14 OmniClip platforms, Two-Tier Studio route serializer/migrator,
// Bilibili filename template tokens & AST preview renderer (matching Go `assets/template.go`),
// share text / URL auto-detection, route-mismatch detection, platform-scoped advanced option filters,
// Bilibili download preferences, and formatting helpers.

import { showToast } from '@/components/ui/toast'
import type {
  AdvancedParseOptions,
  BiliFilenameTemplateVars,
  BiliFilenameTokenDef,
  BilibiliDanmakuFormat,
  BilibiliDownloadAudioFormat,
  BilibiliDownloadConfig,
  BilibiliDownloadContainer,
  BilibiliDownloadMode,
  BilibiliDownloadPrefs,
  BilibiliMetadataFormat,
  BilibiliSubtitleFormat,
  BiliSubView,
  CreateBilibiliDownloadPayload,
  ParseSubView,
  PlatformId,
  QRAuthPlatform,
  SettingsSubView,
  SingleRoutePlatform,
  StudioRoute,
  StudioTab,
  WorkspaceSubView,
  WorkspaceView,
} from './types'

export { showToast }

// ==================== Two-Tier 3-Domain / 9-Sub-Workspace Route Helpers ====================

export const DEFAULT_STUDIO_ROUTE: StudioRoute = Object.freeze({
  view: 'parse',
  sub: 'single',
})

export const PARSE_SUBVIEWS: readonly ParseSubView[] = [
  'single',
  'batch',
  'author',
] as const

export const BILI_SUBVIEWS: readonly BiliSubView[] = [
  'parser',
  'active',
  'completed',
  'defaults',
] as const

export const SETTINGS_SUBVIEWS: readonly SettingsSubView[] = [
  'sessions',
] as const

export const WORKSPACE_SUBVIEWS: Record<
  WorkspaceView,
  readonly WorkspaceSubView[]
> = {
  parse: PARSE_SUBVIEWS,
  bili: BILI_SUBVIEWS,
  settings: SETTINGS_SUBVIEWS,
}

export const DEFAULT_SUBVIEW_FOR_VIEW: Record<WorkspaceView, WorkspaceSubView> =
  {
    parse: 'single',
    bili: 'parser',
    settings: 'sessions',
  }

export function isWorkspaceView(raw?: string | null): raw is WorkspaceView {
  return raw === 'parse' || raw === 'bili' || raw === 'settings'
}

export function normalizeStudioRoute(
  view?: WorkspaceView | string | null,
  sub?: WorkspaceSubView | string | null,
): StudioRoute {
  // Backward-compatible migration: `settings/defaults` moved under `bili/defaults`
  if (view === 'settings' && sub === 'defaults') {
    return { view: 'bili', sub: 'defaults' }
  }
  const v: WorkspaceView = isWorkspaceView(view) ? view : 'parse'
  if (v === 'parse') {
    const s: ParseSubView = PARSE_SUBVIEWS.includes(sub as ParseSubView)
      ? (sub as ParseSubView)
      : 'single'
    return { view: 'parse', sub: s }
  }
  if (v === 'bili') {
    const s: BiliSubView = BILI_SUBVIEWS.includes(sub as BiliSubView)
      ? (sub as BiliSubView)
      : 'parser'
    return { view: 'bili', sub: s }
  }
  const s: SettingsSubView = SETTINGS_SUBVIEWS.includes(sub as SettingsSubView)
    ? (sub as SettingsSubView)
    : 'sessions'
  return { view: 'settings', sub: s }
}

export function isSameStudioRoute(
  a?: StudioRoute | null,
  b?: StudioRoute | null,
): boolean {
  return Boolean(a && b && a.view === b.view && a.sub === b.sub)
}

export function legacyTabToRoute(tab?: StudioTab | string | null): StudioRoute {
  switch (String(tab || '').trim().toLowerCase()) {
    case 'batch':
      return { view: 'parse', sub: 'batch' }
    case 'douyinhome':
    case 'author':
      return { view: 'parse', sub: 'author' }
    case 'downloads':
    case 'bili':
      return { view: 'bili', sub: 'parser' }
    case 'auth':
    case 'sessions':
      return { view: 'settings', sub: 'sessions' }
    case 'single':
    default:
      return { view: 'parse', sub: 'single' }
  }
}

export function routeToLegacyTab(route: StudioRoute): StudioTab {
  if (route.view === 'parse') {
    if (route.sub === 'batch') return 'batch'
    if (route.sub === 'author') return 'douyinhome'
    return 'single'
  }
  if (route.view === 'bili') {
    return 'downloads'
  }
  return 'auth'
}

export function parseRouteFromSearch(search: string): StudioRoute {
  const params = new URLSearchParams(search || '')
  const rawView = params.get('view')
  const rawSub = params.get('sub')
  if (isWorkspaceView(rawView)) {
    return normalizeStudioRoute(rawView, rawSub)
  }
  const legacyTab = params.get('tab')
  if (legacyTab) {
    return legacyTabToRoute(legacyTab)
  }
  return { ...DEFAULT_STUDIO_ROUTE }
}

export function readRouteFromLocation(): StudioRoute {
  if (typeof window === 'undefined') {
    return { ...DEFAULT_STUDIO_ROUTE }
  }
  return parseRouteFromSearch(window.location.search)
}

export function serializeRouteToUrl(
  route: StudioRoute,
  baseHref?: string,
): string {
  const normalized = normalizeStudioRoute(route.view, route.sub)
  const href =
    baseHref ||
    (typeof window !== 'undefined' ? window.location.href : 'http://localhost/ui')
  const url = new URL(href)
  // Always clean up legacy `?tab=` parameter on canonical route serialization
  url.searchParams.delete('tab')

  if (normalized.view === 'parse' && normalized.sub === 'single') {
    url.searchParams.delete('view')
    url.searchParams.delete('sub')
  } else {
    url.searchParams.set('view', normalized.view)
    url.searchParams.set('sub', normalized.sub)
  }
  return url.pathname + url.search + url.hash
}

// ==================== Bilibili Filename Template Tokens & Preview Renderer ====================

export const DEFAULT_BILI_FILENAME_TEMPLATE =
  '{title}<_P{page}_{part}>_{bvid}_{quality}'

export const FILENAME_TEMPLATE_TOKENS: readonly BiliFilenameTokenDef[] = [
  {
    token: '{title}',
    label: '作品主标题',
    description: '视频、番剧或课程主标题',
    example: '深度学习与大模型架构导论',
  },
  {
    token: '<_P{page:02d}_{part}>',
    label: '多P可选段 (补零)',
    description: '仅在多 P / 多集时生效，单 P 视频自动整段省略',
    example: '_P02_Transformer核心注意力机制',
  },
  {
    token: '<_P{page}_{part}>',
    label: '多P可选段',
    description: '仅在多 P / 多集时输出分 P 序号与子标题',
    example: '_P2_Transformer核心注意力机制',
  },
  {
    token: '{part}',
    label: '分P / 单集标题',
    description: '当前分 P 或番剧单集子标题',
    example: 'Transformer核心注意力机制',
  },
  {
    token: '{index:02d}',
    label: '列表序号 (补零)',
    description: '选集列表序号（两位补零，如 01、02）',
    example: '02',
  },
  {
    token: '{page:02d}',
    label: '分P号 (补零)',
    description: '分 P 页码（两位补零，如 01、02）',
    example: '02',
  },
  {
    token: '{bvid}',
    label: 'BV 号',
    description: '投稿视频 BV 编号',
    example: 'BV1xx411c7mD',
  },
  {
    token: '{ep_id}',
    label: '番剧 EP 号',
    description: '番剧或课堂单集 ep_id 数字编号',
    example: '785412',
  },
  {
    token: '{quality}',
    label: '清晰度标签',
    description: '实际下载流画质描述（如 4K 超清、1080P 高码率）',
    example: '4K 超清',
  },
  {
    token: '{codec}',
    label: '视频编码',
    description: '视频编码格式（如 h264、h265、av1）',
    example: 'h265',
  },
  {
    token: '{author}',
    label: 'UP 主昵称',
    description: '投稿 UP 主或创作者名称',
    example: 'OmniClip官方',
  },
  {
    token: '{series_title}',
    label: '合集 / 剧集名',
    description: '所属合集、收藏夹或番剧季度标题',
    example: '2026 AI 工程实战系列',
  },
  {
    token: '{publish_date}',
    label: '发布日期',
    description: '作品发布日期（YYYY-MM-DD）',
    example: '2026-05-18',
  },
  {
    token: '{aid}',
    label: 'av 数字号',
    description: '视频 aid 数字编号',
    example: '170001',
  },
  {
    token: '{cid}',
    label: '音视频 CID',
    description: '单集媒体流 cid 数字编号',
    example: '987654321',
  },
  {
    token: '{season_id}',
    label: '季度 SS 号',
    description: '番剧或课程 season_id 编号',
    example: '45201',
  },
  {
    token: '{total_pages}',
    label: '总分P数',
    description: '当前投稿总分 P 数量',
    example: '12',
  },
] as const

export const DEFAULT_BILI_FILENAME_SAMPLE: Required<BiliFilenameTemplateVars> =
  Object.freeze({
    title: '深度学习与大模型架构导论',
    part: 'Transformer核心注意力机制',
    bvid: 'BV1xx411c7mD',
    aid: '170001',
    cid: '987654321',
    ep_id: '',
    season_id: '',
    page: 2,
    total_pages: 12,
    quality: '4K 超清',
    codec: 'h265',
    author: 'OmniClip官方',
    series_title: '2026 AI 工程实战系列',
    publish_date: '2026-05-18',
    index: 2,
  })

const WINDOWS_RESERVED_NAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9',
])

const MAX_TEMPLATE_DEPTH = 8
const MAX_FILENAME_RUNES = 150

interface TemplateNode {
  kind: 'literal' | 'field' | 'optional'
  text?: string
  field?: string
  spec?: string
  children?: TemplateNode[]
}

function trimSpacesAndDots(s: string): string {
  return s.replace(/^[\s.]+|[\s.]+$/g, '')
}

function sanitizeTemplateFieldValue(raw: string): string {
  if (!raw) return ''
  let out = ''
  let lastSpace = false
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0
    if (ch === '\r' || ch === '\n' || ch === '\t') {
      if (!lastSpace) {
        out += ' '
        lastSpace = true
      }
    } else if (code < 0x20 || code === 0x7f) {
      continue
    } else if ('/\\:*?"<>|'.includes(ch)) {
      out += '_'
      lastSpace = false
    } else if (/\s/.test(ch)) {
      if (!lastSpace) {
        out += ' '
        lastSpace = true
      }
    } else {
      out += ch
      lastSpace = false
    }
  }
  while (out.includes('..')) {
    out = out.replaceAll('..', '.')
  }
  return trimSpacesAndDots(out)
}

function sanitizePathSegmentGoParity(raw: string): string {
  let out = sanitizeTemplateFieldValue(raw)
  if (!out) return ''
  const chars = Array.from(out)
  if (chars.length > MAX_FILENAME_RUNES) {
    out = trimSpacesAndDots(chars.slice(0, MAX_FILENAME_RUNES).join(''))
  }
  if (!out) return ''
  const dotIdx = out.indexOf('.')
  const base = (dotIdx >= 0 ? out.slice(0, dotIdx) : out).trim().toUpperCase()
  if (WINDOWS_RESERVED_NAMES.has(base)) {
    const prefixed = Array.from(`_${out}`).slice(0, MAX_FILENAME_RUNES).join('')
    out = trimSpacesAndDots(prefixed)
  }
  return out
}

function formatIntWithSpec(val: number, spec: string): string {
  if (spec && spec.endsWith('d')) {
    let widthSpec = spec.slice(0, -1)
    const zeroPad = widthSpec.startsWith('0')
    if (zeroPad) {
      widthSpec = widthSpec.slice(1)
    }
    const width = Number.parseInt(widthSpec, 10)
    if (Number.isFinite(width) && width > 0 && width <= 12) {
      return String(val).padStart(width, zeroPad ? '0' : ' ')
    }
  }
  return String(val)
}

function parseBiliTemplateNodes(
  tmpl: string,
  pos: number,
  depth: number,
): [TemplateNode[], number] {
  const nodes: TemplateNode[] = []
  let lit = ''
  const flushLit = () => {
    if (lit.length > 0) {
      nodes.push({ kind: 'literal', text: lit })
      lit = ''
    }
  }

  let i = pos
  const n = tmpl.length
  while (i < n) {
    const ch = tmpl[i]
    if (ch === '{') {
      if (i + 1 < n && tmpl[i + 1] === '{') {
        lit += '{'
        i += 2
        continue
      }
      const endRel = tmpl.slice(i + 1).indexOf('}')
      if (endRel < 0) {
        lit += '{'
        i++
        continue
      }
      flushLit()
      const rawField = tmpl.slice(i + 1, i + 1 + endRel)
      const colonIdx = rawField.indexOf(':')
      const name = colonIdx >= 0 ? rawField.slice(0, colonIdx) : rawField
      const spec = colonIdx >= 0 ? rawField.slice(colonIdx + 1) : ''
      nodes.push({
        kind: 'field',
        field: name.trim().toLowerCase(),
        spec: spec.trim(),
      })
      i = i + 1 + endRel + 1
    } else if (ch === '}') {
      if (i + 1 < n && tmpl[i + 1] === '}') {
        lit += '}'
        i += 2
        continue
      }
      lit += '}'
      i++
    } else if (ch === '<') {
      if (depth + 1 > MAX_TEMPLATE_DEPTH) {
        i++
        continue
      }
      flushLit()
      const [children, nextIdx] = parseBiliTemplateNodes(tmpl, i + 1, depth + 1)
      if (nextIdx >= n || tmpl[nextIdx] !== '>') {
        nodes.push(...children)
        i = nextIdx
        continue
      }
      nodes.push({ kind: 'optional', children })
      i = nextIdx + 1
    } else if (ch === '>') {
      if (depth === 0) {
        i++
        continue
      }
      flushLit()
      return [nodes, i]
    } else {
      lit += ch
      i++
    }
  }
  flushLit()
  return [nodes, i]
}

function isBlankTemplateText(s: string): boolean {
  return trimSpacesAndDots(s) === ''
}

function lookupBiliTemplateVar(
  vars: Required<BiliFilenameTemplateVars>,
  name: string,
  spec: string,
): [string, boolean] {
  const page = Number(vars.page) || 0
  const totalPages = Number(vars.total_pages) || 0
  const index = Number(vars.index) || 0
  const singlePage = totalPages <= 1 && page <= 1

  switch (name) {
    case 'title': {
      const v = String(vars.title || '').trim()
      return [v, isBlankTemplateText(v)]
    }
    case 'part': {
      const v = String(vars.part || '').trim()
      const sameAsTitle =
        v.toLowerCase() === String(vars.title || '').trim().toLowerCase()
      return [v, isBlankTemplateText(v) || (singlePage && sameAsTitle)]
    }
    case 'bvid': {
      const v = String(vars.bvid || '').trim()
      return [v, isBlankTemplateText(v)]
    }
    case 'aid': {
      const v = String(vars.aid ?? '').trim()
      return [v, isBlankTemplateText(v) || v === '0']
    }
    case 'cid': {
      const v = String(vars.cid ?? '').trim()
      return [v, isBlankTemplateText(v) || v === '0']
    }
    case 'epid':
    case 'ep_id': {
      const v = String(vars.ep_id ?? '').trim()
      return [v, isBlankTemplateText(v) || v === '0']
    }
    case 'ssid':
    case 'season_id': {
      const v = String(vars.season_id ?? '').trim()
      return [v, isBlankTemplateText(v) || v === '0']
    }
    case 'page':
    case 'p': {
      if (page <= 0) return ['', true]
      return [formatIntWithSpec(page, spec), singlePage]
    }
    case 'totalpages':
    case 'total_pages': {
      if (totalPages <= 0) return ['', true]
      return [formatIntWithSpec(totalPages, spec), totalPages <= 1]
    }
    case 'quality': {
      const v = String(vars.quality || '').trim()
      return [v, isBlankTemplateText(v)]
    }
    case 'codec': {
      const v = String(vars.codec || '').trim()
      return [v, isBlankTemplateText(v)]
    }
    case 'author':
    case 'uploader': {
      const v = String(vars.author || '').trim()
      return [v, isBlankTemplateText(v)]
    }
    case 'seriestitle':
    case 'series_title':
    case 'series': {
      const v = String(vars.series_title || '').trim()
      return [v, isBlankTemplateText(v)]
    }
    case 'publishdate':
    case 'publish_date':
    case 'pubdate':
    case 'pub_date': {
      const v = String(vars.publish_date || '').trim()
      return [v, isBlankTemplateText(v)]
    }
    case 'index': {
      if (index <= 0) return ['', true]
      return [formatIntWithSpec(index, spec), false]
    }
    default:
      return ['', true]
  }
}

interface TemplatePiece {
  text: string
  isField: boolean
  isEmptyVar: boolean
}

function isPureSep(s: string): boolean {
  return s.length > 0 && /^[_-\s]+$/.test(s)
}

function restAllEmptyOrSep(pieces: TemplatePiece[]): boolean {
  for (const p of pieces) {
    if (p.isField) {
      if (!p.isEmptyVar) return false
      continue
    }
    if (!isPureSep(p.text)) return false
  }
  return true
}

function renderBiliTemplateNodes(
  nodes: TemplateNode[],
  vars: Required<BiliFilenameTemplateVars>,
  inOptional: boolean,
): [string, boolean] {
  const pieces: TemplatePiece[] = []
  let anyNonBlank = false

  for (const node of nodes) {
    if (node.kind === 'literal') {
      pieces.push({ text: node.text || '', isField: false, isEmptyVar: false })
    } else if (node.kind === 'field') {
      const [val, optBlank] = lookupBiliTemplateVar(
        vars,
        node.field || '',
        node.spec || '',
      )
      const sanitized = sanitizeTemplateFieldValue(val)
      if (!sanitized) {
        pieces.push({ text: '', isField: true, isEmptyVar: true })
        continue
      }
      if (!inOptional || !optBlank) {
        anyNonBlank = true
      }
      pieces.push({ text: sanitized, isField: true, isEmptyVar: false })
    } else if (node.kind === 'optional') {
      const [subText, subKept] = renderBiliTemplateNodes(
        node.children || [],
        vars,
        true,
      )
      if (subKept && subText) {
        anyNonBlank = true
        pieces.push({ text: subText, isField: true, isEmptyVar: false })
      } else {
        pieces.push({ text: '', isField: true, isEmptyVar: true })
      }
    }
  }

  if (inOptional && !anyNonBlank) {
    return ['', false]
  }

  let out = ''
  for (let i = 0; i < pieces.length; i++) {
    const p = pieces[i]
    if (!p.isField) {
      let lit = p.text
      const prevEmpty = i > 0 && pieces[i - 1].isEmptyVar
      const nextEmpty = i + 1 < pieces.length && pieces[i + 1].isEmptyVar

      if (prevEmpty && nextEmpty && isPureSep(lit)) {
        continue
      }
      if (nextEmpty && restAllEmptyOrSep(pieces.slice(i + 1))) {
        lit = lit.replace(/[_-\s]+$/g, '')
      }
      if (prevEmpty && out.length === 0) {
        lit = lit.replace(/^[_-\s]+/g, '')
      }
      if (prevEmpty && out.length > 0 && isPureSep(lit) && out.endsWith(lit)) {
        continue
      }
      out += lit
      continue
    }
    if (!p.isEmptyVar) {
      out += p.text
    }
  }

  return [out, anyNonBlank]
}

/**
 * Client-side 1:1 port of Go `assets.RenderFilename(tmpl, vars)` (`internal/platforms/bilibili/assets/template.go`).
 * Supports `{var}`, `{page:02d}` / `{index:02d}`, `<...>` optional segments, orphaned separator trimming, and OS-safe path sanitization.
 */
export function renderBiliFilenamePreview(
  template?: string | null,
  sample?: BiliFilenameTemplateVars,
): string {
  const effectiveTemplate = String(template || '').trim()
    ? String(template).trim()
    : DEFAULT_BILI_FILENAME_TEMPLATE

  const mergedVars: Required<BiliFilenameTemplateVars> = {
    ...DEFAULT_BILI_FILENAME_SAMPLE,
    ...sample,
  }

  const [nodes] = parseBiliTemplateNodes(effectiveTemplate, 0, 0)
  const [rendered] = renderBiliTemplateNodes(nodes, mergedVars, false)
  const cleaned = sanitizePathSegmentGoParity(rendered)
  return cleaned || 'bilibili_video'
}

// ==================== Platform Metadata ====================

export interface PlatformMetaItem {
  id: PlatformId
  label: string
  badge: string
  monogram: string
  proxyType: string
  badgeClass: string
  avatarClass: string
  supportsQRAuth: boolean
  domainsHint: string
}

export const PLATFORM_IDS: readonly PlatformId[] = [
  'douyin',
  'douyinhome',
  'xiaohongshu',
  'bilibili',
  'kuaishou',
  'weibo',
  'doubao',
  'jimeng',
  'netease',
  'toutiao',
  'pipixia',
  'pipigx',
  'zuiyou',
  'twitter',
] as const

export const SINGLE_ROUTE_PLATFORMS: readonly Exclude<
  PlatformId,
  'douyinhome'
>[] = [
  'douyin',
  'xiaohongshu',
  'bilibili',
  'kuaishou',
  'weibo',
  'doubao',
  'jimeng',
  'netease',
  'toutiao',
  'pipixia',
  'pipigx',
  'zuiyou',
  'twitter',
] as const

export const QR_AUTH_PLATFORMS: readonly QRAuthPlatform[] = [
  'douyin',
  'xiaohongshu',
  'bilibili',
  'netease',
] as const

export function isQRAuthPlatform(
  platform?: string | null,
): platform is QRAuthPlatform {
  if (!platform) return false
  return (QR_AUTH_PLATFORMS as readonly string[]).includes(
    platform.trim().toLowerCase(),
  )
}

export const PLATFORM_META: Record<PlatformId, PlatformMetaItem> = {
  douyin: {
    id: 'douyin',
    label: '抖音',
    badge: '抖音',
    monogram: '抖',
    proxyType: 'douyin',
    badgeClass: 'plat-badge-douyin',
    avatarClass: 'plat-avatar-douyin',
    supportsQRAuth: true,
    domainsHint: 'douyin.com, v.douyin.com, iesdouyin.com',
  },
  douyinhome: {
    id: 'douyinhome',
    label: '抖音主页',
    badge: '抖音主页',
    monogram: '主',
    proxyType: 'douyin',
    badgeClass: 'plat-badge-douyinhome',
    avatarClass: 'plat-avatar-douyinhome',
    supportsQRAuth: true,
    domainsHint: 'douyin.com/user/*',
  },
  xiaohongshu: {
    id: 'xiaohongshu',
    label: '小红书 / RedNote',
    badge: '小红书',
    monogram: '红',
    proxyType: 'xiaohongshu',
    badgeClass: 'plat-badge-xiaohongshu',
    avatarClass: 'plat-avatar-xiaohongshu',
    supportsQRAuth: true,
    domainsHint: 'xiaohongshu.com, xhslink.com, rednote.com',
  },
  bilibili: {
    id: 'bilibili',
    label: '哔哩哔哩',
    badge: 'B站',
    monogram: 'B',
    proxyType: 'bilibili',
    badgeClass: 'plat-badge-bilibili',
    avatarClass: 'plat-avatar-bilibili',
    supportsQRAuth: true,
    domainsHint: 'bilibili.com, b23.tv, bili2233.cn, bili.im',
  },
  kuaishou: {
    id: 'kuaishou',
    label: '快手',
    badge: '快手',
    monogram: '快',
    proxyType: 'kuaishou',
    badgeClass: 'plat-badge-kuaishou',
    avatarClass: 'plat-avatar-kuaishou',
    supportsQRAuth: false,
    domainsHint: 'kuaishou.com, kwai.com, chenzhongtech.com',
  },
  weibo: {
    id: 'weibo',
    label: '微博',
    badge: '微博',
    monogram: '微',
    proxyType: 'weibo',
    badgeClass: 'plat-badge-weibo',
    avatarClass: 'plat-avatar-weibo',
    supportsQRAuth: false,
    domainsHint: 'weibo.com, weibo.cn, t.cn',
  },
  doubao: {
    id: 'doubao',
    label: '豆包 AI',
    badge: '豆包 AI',
    monogram: '豆',
    proxyType: 'auto',
    badgeClass: 'plat-badge-doubao',
    avatarClass: 'plat-avatar-doubao',
    supportsQRAuth: false,
    domainsHint: 'doubao.com',
  },
  jimeng: {
    id: 'jimeng',
    label: '即梦 AI',
    badge: '即梦 AI',
    monogram: '即',
    proxyType: 'auto',
    badgeClass: 'plat-badge-jimeng',
    avatarClass: 'plat-avatar-jimeng',
    supportsQRAuth: false,
    domainsHint: 'jimeng.jianying.com, jimeng.com, dreamina.capcut.com',
  },
  netease: {
    id: 'netease',
    label: '网易云音乐',
    badge: '网易云音乐',
    monogram: '云',
    proxyType: 'netease',
    badgeClass: 'plat-badge-netease',
    avatarClass: 'plat-avatar-netease',
    supportsQRAuth: true,
    domainsHint: 'music.163.com, 163cn.tv',
  },
  toutiao: {
    id: 'toutiao',
    label: '今日头条',
    badge: '今日头条',
    monogram: '头',
    proxyType: 'toutiao',
    badgeClass: 'plat-badge-toutiao',
    avatarClass: 'plat-avatar-toutiao',
    supportsQRAuth: false,
    domainsHint: 'toutiao.com, ixigua.com, 365yg.com',
  },
  pipixia: {
    id: 'pipixia',
    label: '皮皮虾',
    badge: '皮皮虾',
    monogram: '虾',
    proxyType: 'pipixia',
    badgeClass: 'plat-badge-pipixia',
    avatarClass: 'plat-avatar-pipixia',
    supportsQRAuth: false,
    domainsHint: 'pipix.com, pipixia.com',
  },
  pipigx: {
    id: 'pipigx',
    label: '皮皮搞笑',
    badge: '皮皮搞笑',
    monogram: '皮',
    proxyType: 'auto',
    badgeClass: 'plat-badge-pipigx',
    avatarClass: 'plat-avatar-pipigx',
    supportsQRAuth: false,
    domainsHint: 'ippzone.com, pipigx.com',
  },
  zuiyou: {
    id: 'zuiyou',
    label: '最右',
    badge: '最右',
    monogram: '右',
    proxyType: 'auto',
    badgeClass: 'plat-badge-zuiyou',
    avatarClass: 'plat-avatar-zuiyou',
    supportsQRAuth: false,
    domainsHint: 'izuiyou.com, xiaochuankeji.cn',
  },
  twitter: {
    id: 'twitter',
    label: 'X (Twitter)',
    badge: 'X',
    monogram: 'X',
    proxyType: 'twitter',
    badgeClass: 'plat-badge-twitter',
    avatarClass: 'plat-avatar-twitter',
    supportsQRAuth: false,
    domainsHint: 'x.com, twitter.com, t.co',
  },
}

// ==================== Share Text / URL Auto-Detection ====================

const BARE_BILIBILI_ID_RE =
  /^(?:BV[0-9A-Za-z]{10}|(?:av|ep|ss|md|ml)[1-9]\d*)$/i
const DOUYIN_WORK_QUERY_RE = /[?&](?:modal_id|aweme_id|vid)=[A-Za-z0-9_-]+/i

export function isBareBilibiliId(text?: string | null): boolean {
  return BARE_BILIBILI_ID_RE.test(String(text || '').trim())
}

interface HostHintRule {
  platform: PlatformId
  test?: (s: string) => boolean
  pattern?: RegExp
}

const HOST_HINTS: readonly HostHintRule[] = [
  {
    test: (s) => /douyin\.com\/user\//i.test(s) && !DOUYIN_WORK_QUERY_RE.test(s),
    platform: 'douyinhome',
  },
  {
    pattern:
      /(?:v\.douyin\.com|(?:www\.|m\.|qingtao\.)?douyin\.com|(?:www\.|m\.)?iesdouyin\.com)/i,
    platform: 'douyin',
  },
  {
    pattern:
      /(?:xiaohongshu\.com|xhslink\.com|xhslink\.cn|xhs\.com|rednote\.com)/i,
    platform: 'xiaohongshu',
  },
  {
    pattern:
      /(?:(?:space\.|www\.|m\.)?bilibili\.com|b23\.tv|bili2233\.cn|bili\.im|^(?:BV[0-9A-Za-z]{10}|(?:av|ep|ss|md|ml)[1-9]\d*)$|\bBV1[0-9A-Za-z]{9}\b)/i,
    platform: 'bilibili',
  },
  {
    pattern: /(?:kuaishou\.com|kwai\.com|chenzhongtech\.com|gifshow\.com)/i,
    platform: 'kuaishou',
  },
  { pattern: /(?:weibo\.com|weibo\.cn|t\.cn)/i, platform: 'weibo' },
  { pattern: /doubao\.com/i, platform: 'doubao' },
  {
    pattern:
      /(?:jimeng\.jianying\.com|jimeng\.com|v\.jimeng\.aiseet\.atry\.com|dreamina\.capcut\.com)/i,
    platform: 'jimeng',
  },
  { pattern: /(?:music\.163\.com|163cn\.tv)/i, platform: 'netease' },
  { pattern: /(?:toutiao\.com|ixigua\.com|365yg\.com)/i, platform: 'toutiao' },
  { pattern: /(?:pipix\.com|pipixia\.com)/i, platform: 'pipixia' },
  { pattern: /(?:ippzone\.com|pipigx\.com)/i, platform: 'pipigx' },
  { pattern: /(?:izuiyou\.com|xiaochuankeji\.cn)/i, platform: 'zuiyou' },
  {
    pattern:
      /(?:(?:^|[^A-Za-z0-9-])(?:www\.|mobile\.|m\.|api\.)?(?:x\.com|twitter\.com)(?:\/|$|[?#\s])|(?:^|[^A-Za-z0-9-])t\.co\/[A-Za-z0-9]+|(?:^|[^A-Za-z0-9-])(?:fxtwitter|vxtwitter|fixupx|fixvx)\.com\/[A-Za-z0-9_]{1,20}\/status(?:es)?\/\d+)/i,
    platform: 'twitter',
  },
]

export function detectPlatformHint(text?: string | null): PlatformId | null {
  const s = String(text || '').trim()
  if (!s) return null
  for (const rule of HOST_HINTS) {
    if (typeof rule.test === 'function') {
      if (rule.test(s)) return rule.platform
    } else if (rule.pattern?.test(s)) {
      return rule.platform
    }
  }
  return null
}

export function getPlatformMeta(name?: string | null): PlatformMetaItem | null {
  if (!name) return null
  const key = String(name).trim().toLowerCase() as PlatformId
  return PLATFORM_META[key] || null
}

export function getPlatformLabel(name?: string | null): string {
  if (!name || name === 'auto') return '自动识别'
  const meta = getPlatformMeta(name)
  return meta ? meta.label : name
}

export const BILIBILI_CONTENT_TYPE_LABELS: Record<string, string> = {
  ugc: 'UGC',
  bangumi: '番剧',
  cheese: '课堂',
  space: 'UP空间',
  favlist: '收藏夹',
  season: '合集',
  series: '合集',
}

export function getBilibiliContentTypeLabel(
  contentType?: string | null,
): string {
  if (!contentType) return ''
  const key = String(contentType).toLowerCase()
  return (
    BILIBILI_CONTENT_TYPE_LABELS[key] || String(contentType).toUpperCase()
  )
}

export function detectBilibiliSubtypeLabel(rawInput?: string | null): string {
  const s = String(rawInput || '').trim()
  if (!s) return ''

  if (/^(?:ep|ss|md)[1-9]\d*$/i.test(s)) return '番剧 / 影视'
  if (/^ml[1-9]\d*$/i.test(s)) return '收藏夹'
  if (/^(?:BV[0-9A-Za-z]{10}|av[1-9]\d*)$/i.test(s)) return '投稿视频'

  if (/bilibili\.com\/cheese\/play\/(?:ep|ss)[1-9]\d*/i.test(s)) {
    return '课堂课程'
  }
  if (
    /bilibili\.com\/bangumi\/(?:play\/(?:ep|ss)|media\/md)[1-9]\d*/i.test(s)
  ) {
    return '番剧 / 影视'
  }
  if (/bilibili\.com\/festival\/[A-Za-z0-9_-]+/i.test(s)) return '活动专题'
  if (
    /(?:bilibili\.com\/(?:list\/ml|medialist\/detail\/ml)[1-9]\d*|space\.bilibili\.com\/[1-9]\d*\/favlist)/i.test(
      s,
    )
  ) {
    return '收藏夹'
  }
  if (
    /(?:space\.bilibili\.com\/[1-9]\d*\/(?:lists\/[1-9]\d*|channel\/(?:collectiondetail|seriesdetail))|(?:www\.|m\.)?bilibili\.com\/(?:list\/[1-9]\d*|medialist\/play\/))/i.test(
      s,
    )
  ) {
    return '合集 / 列表'
  }
  if (/space\.bilibili\.com\/[1-9]\d*(?:\/video)?(?:[/?#\s]|$)/i.test(s)) {
    return 'UP 主空间'
  }
  if (/(?:b23\.tv|bili2233\.cn|bili\.im)\/[A-Za-z0-9_-]+/i.test(s)) {
    return '短链分享'
  }
  if (
    /(?:bilibili\.com\/video\/(?:BV[0-9A-Za-z]{10}|av[1-9]\d*)|\bBV1[0-9A-Za-z]{9}\b)/i.test(
      s,
    )
  ) {
    return '投稿视频'
  }

  return ''
}

const TWITTER_RESERVED_ROUTES = new Set([
  'home',
  'explore',
  'notifications',
  'messages',
  'settings',
  'i',
  'search',
  'hashtag',
  'compose',
  'login',
  'logout',
  'signup',
  'tos',
  'privacy',
  'intent',
  'share',
  'account',
  'jobs',
  'grok',
  'communities',
  'lists',
  'bookmarks',
  'about',
])

const TWITTER_STATUS_URL_RE =
  /(?:x\.com|twitter\.com|fxtwitter\.com|vxtwitter\.com|fixupx\.com|fixvx\.com)\/(?:i\/(?:web\/)?status(?:es)?|[A-Za-z0-9_]{1,20}\/status(?:es)?)\/\d{4,25}/i
const TWITTER_SHORT_URL_RE = /(?:^|[^A-Za-z0-9-])t\.co\/[A-Za-z0-9]+/i
const TWITTER_PROFILE_PHOTO_URL_RE =
  /(?:x\.com|twitter\.com)\/[A-Za-z0-9_]{1,15}\/(?:photo|header_photo)(?:\/|$|[?#\s])/i
const TWITTER_SEARCH_URL_RE =
  /(?:x\.com|twitter\.com)\/search(?:\?[^\s]*)?(?:$|\s)/i
const TWITTER_HASHTAG_URL_RE =
  /(?:x\.com|twitter\.com)\/hashtag\/([^/?#\s]+)/i
const TWITTER_SELF_LIKES_URL_RE =
  /(?:x\.com|twitter\.com)\/(?:i\/(?:history\/)?likes|likes|favorites)(?:\/)?(?:$|[?#\s])/i
const TWITTER_USER_TIMELINE_URL_RE =
  /(?:x\.com|twitter\.com)\/([A-Za-z0-9_]{1,15})(?:\/(media|with_replies|highlights|likes|favorites))?(?:\/)?(?:$|[?#\s])/i

export function isTwitterAuthorOrSearchInput(
  rawInput?: string | null,
): boolean {
  const s = String(rawInput || '').trim()
  if (!s) return false
  if (
    TWITTER_STATUS_URL_RE.test(s) ||
    TWITTER_SHORT_URL_RE.test(s) ||
    TWITTER_PROFILE_PHOTO_URL_RE.test(s)
  ) {
    return false
  }
  if (
    TWITTER_HASHTAG_URL_RE.test(s) ||
    TWITTER_SEARCH_URL_RE.test(s) ||
    TWITTER_SELF_LIKES_URL_RE.test(s)
  ) {
    return true
  }
  const userMatch = TWITTER_USER_TIMELINE_URL_RE.exec(s)
  if (userMatch && userMatch[1]) {
    if (!TWITTER_RESERVED_ROUTES.has(userMatch[1].toLowerCase())) {
      return true
    }
  }
  if (/^@[A-Za-z0-9_]{1,15}$/.test(s)) {
    return !TWITTER_RESERVED_ROUTES.has(s.slice(1).toLowerCase())
  }
  if (/^#[^\s#]+$/.test(s)) {
    return true
  }
  return false
}

export function detectTwitterSubtypeLabel(rawInput?: string | null): string {
  const s = String(rawInput || '').trim()
  if (!s) return ''
  if (TWITTER_STATUS_URL_RE.test(s) || /^\d{10,25}$/.test(s)) return '推文'
  if (TWITTER_SHORT_URL_RE.test(s)) return '短链分享'
  if (TWITTER_PROFILE_PHOTO_URL_RE.test(s)) return '账号头像 / 横幅'
  if (TWITTER_HASHTAG_URL_RE.test(s) || /^#[^\s#]+$/.test(s)) return '标签搜索'
  if (TWITTER_SEARCH_URL_RE.test(s)) return '高级搜索'
  if (TWITTER_SELF_LIKES_URL_RE.test(s)) return '我的喜欢'
  const userMatch = TWITTER_USER_TIMELINE_URL_RE.exec(s)
  if (
    userMatch &&
    userMatch[1] &&
    !TWITTER_RESERVED_ROUTES.has(userMatch[1].toLowerCase())
  ) {
    const sub = (userMatch[2] || '').toLowerCase()
    if (sub === 'highlights') return '用户亮点'
    if (sub === 'likes' || sub === 'favorites') return '用户喜欢'
    if (sub === 'with_replies') return '主页含转推'
    return '用户主页媒体'
  }
  if (
    /^@[A-Za-z0-9_]{1,15}$/.test(s) &&
    !TWITTER_RESERVED_ROUTES.has(s.slice(1).toLowerCase())
  ) {
    return '用户主页媒体'
  }
  return ''
}

// ==================== Route-Mismatch & Platform-Scoped Option Filters ====================

export const ADVANCED_OPTION_SCOPES = {
  videoQuality: [
    'bilibili',
    'xiaohongshu',
    'douyin',
    'weibo',
    'toutiao',
    'twitter',
  ],
  codec: ['bilibili', 'xiaohongshu'],
  bilibiliStream: ['bilibili'],
  imageFormat: ['douyin', 'xiaohongshu', 'twitter'],
  xiaohongshuImage: ['xiaohongshu'],
  comments: ['douyin', 'xiaohongshu', 'twitter'],
  neteaseAudio: ['netease'],
  doubaoMode: ['doubao'],
  offlineJson: ['douyin', 'xiaohongshu'],
  offlineInitialState: ['xiaohongshu'],
} as const satisfies Record<string, readonly PlatformId[]>

export const DEFAULT_ADVANCED_PARSE_OPTIONS: AdvancedParseOptions = {
  quality: 'auto',
  codec: '',
  format: 'auto',
  p: '',
  image_format: '',
  probe_size: false,
  include_comments: false,
  comment_max_pages: '',
  level: '',
  mode: '',
  initial_state: '',
  comments_data: '',
}

export function platformMatchesScope(
  effectivePlat: string,
  allowedList: readonly string[],
): boolean {
  if (!effectivePlat || effectivePlat === 'auto') return true
  return allowedList.includes(effectivePlat)
}

export function resolveEffectiveSinglePlatform(
  selectedPlat: SingleRoutePlatform | string = 'auto',
  rawText = '',
  initialState = '',
): {
  selectedPlat: string
  detected: PlatformId | null
  effectivePlat: PlatformId | 'auto' | string
} {
  const sel = selectedPlat || 'auto'
  const trimmed = String(rawText || '').trim()
  const detected = detectPlatformHint(trimmed)

  if (sel !== 'auto') {
    return { selectedPlat: sel, detected, effectivePlat: sel }
  }
  if (detected) {
    return {
      selectedPlat: sel,
      detected,
      effectivePlat: detected === 'douyinhome' ? 'douyin' : detected,
    }
  }
  if (!trimmed && String(initialState || '').trim()) {
    return { selectedPlat: sel, detected: null, effectivePlat: 'xiaohongshu' }
  }
  return { selectedPlat: sel, detected: null, effectivePlat: 'auto' }
}

export interface RouteMismatchCheck {
  mismatch: boolean
  detected: PlatformId | null
  selectedPlat: string
  message: string
}

export function detectRouteMismatch(
  selectedPlat: SingleRoutePlatform | string,
  rawText: string,
): RouteMismatchCheck {
  const sel = selectedPlat || 'auto'
  const detected = detectPlatformHint(rawText)

  if (!detected || sel === 'auto' || sel === detected) {
    return {
      mismatch: false,
      detected,
      selectedPlat: sel,
      message: '',
    }
  }

  const message =
    detected === 'douyinhome'
      ? `当前链接识别为「抖音用户主页」，而解析路由固定为「${getPlatformLabel(sel)}」`
      : `当前链接识别为「${getPlatformLabel(detected)}」，与手动选定的路由「${getPlatformLabel(sel)}」不一致`

  return {
    mismatch: true,
    detected,
    selectedPlat: sel,
    message,
  }
}

export function formatDetectedPlatformHint(rawText: string): {
  detected: PlatformId | null
  text: string
} {
  const detected = detectPlatformHint(rawText)
  if (!detected) {
    return { detected: null, text: '' }
  }
  if (detected === 'douyinhome') {
    return {
      detected,
      text: '已识别：抖音用户主页 → 建议切换至「作者主页采集」批量提取',
    }
  }
  if (detected === 'bilibili') {
    const subtype = detectBilibiliSubtypeLabel(rawText)
    return {
      detected,
      text: subtype
        ? `已识别：${getPlatformLabel(detected)} · ${subtype}`
        : `已识别：${getPlatformLabel(detected)}`,
    }
  }
  if (detected === 'twitter') {
    const subtype = detectTwitterSubtypeLabel(rawText)
    if (isTwitterAuthorOrSearchInput(rawText)) {
      return {
        detected,
        text: `已识别：${getPlatformLabel(detected)} · ${subtype || '主页/搜索'} → 建议切换至「作者主页采集」批量提取`,
      }
    }
    return {
      detected,
      text: subtype
        ? `已识别：${getPlatformLabel(detected)} · ${subtype}`
        : `已识别：${getPlatformLabel(detected)}`,
    }
  }
  return {
    detected,
    text: `已识别：${getPlatformLabel(detected)}`,
  }
}

export interface VisibleAdvancedGroups {
  isScoped: boolean
  visibleGroupCount: number
  videoQuality: boolean
  codec: boolean
  bilibiliStream: boolean
  imageFormat: boolean
  xiaohongshuImage: boolean
  comments: boolean
  neteaseAudio: boolean
  doubaoMode: boolean
  offlineJson: boolean
  offlineInitialState: boolean
  hintText: string
}

export function getVisibleAdvancedGroups(
  effectivePlat: string,
  showAll = false,
): VisibleAdvancedGroups {
  const isScoped = Boolean(effectivePlat && effectivePlat !== 'auto')
  const match = (allowed: readonly string[]) =>
    !isScoped || showAll || allowed.includes(effectivePlat)

  const videoQuality = match(ADVANCED_OPTION_SCOPES.videoQuality)
  const codec = match(ADVANCED_OPTION_SCOPES.codec)
  const bilibiliStream = match(ADVANCED_OPTION_SCOPES.bilibiliStream)
  const imageFormat = match(ADVANCED_OPTION_SCOPES.imageFormat)
  const xiaohongshuImage = match(ADVANCED_OPTION_SCOPES.xiaohongshuImage)
  const comments = match(ADVANCED_OPTION_SCOPES.comments)
  const neteaseAudio = match(ADVANCED_OPTION_SCOPES.neteaseAudio)
  const doubaoMode = match(ADVANCED_OPTION_SCOPES.doubaoMode)
  const offlineJson = match(ADVANCED_OPTION_SCOPES.offlineJson)
  const offlineInitialState = match(ADVANCED_OPTION_SCOPES.offlineInitialState)

  const visibleGroupCount = [
    videoQuality,
    bilibiliStream,
    imageFormat || xiaohongshuImage,
    comments,
    neteaseAudio,
    doubaoMode,
  ].filter(Boolean).length

  const hintText = getAdvancedPlatformHintText(
    effectivePlat,
    showAll,
    visibleGroupCount,
  )

  return {
    isScoped,
    visibleGroupCount,
    videoQuality,
    codec,
    bilibiliStream,
    imageFormat,
    xiaohongshuImage,
    comments,
    neteaseAudio,
    doubaoMode,
    offlineJson,
    offlineInitialState,
    hintText,
  }
}

export function getAdvancedPlatformHintText(
  effectivePlat: string,
  showAll: boolean,
  visibleGroupCount: number,
): string {
  const isScoped = Boolean(effectivePlat && effectivePlat !== 'auto')
  if (!isScoped) {
    return '粘贴链接或选择目标平台后将自动筛选对应参数'
  }
  if (showAll) {
    return `当前显示全部平台参数（发送请求时仍仅携带「${getPlatformLabel(effectivePlat)}」有效参数，防止跨平台串参）`
  }
  if (visibleGroupCount === 0) {
    return `「${getPlatformLabel(effectivePlat)}」无需额外专属参数，默认自动提取最高可用无水印画质`
  }
  return `已按「${getPlatformLabel(effectivePlat)}」筛选可用参数，其他平台无关参数已自动隐藏并隔离`
}

export function hasActiveAdvancedOptions(
  effectivePlat: string,
  opts: AdvancedParseOptions,
): boolean {
  return Boolean(
    (platformMatchesScope(effectivePlat, ADVANCED_OPTION_SCOPES.comments) &&
      (opts.include_comments ||
        opts.comment_max_pages.trim() ||
        opts.comments_data.trim())) ||
      (platformMatchesScope(
        effectivePlat,
        ADVANCED_OPTION_SCOPES.neteaseAudio,
      ) &&
        opts.level) ||
      (platformMatchesScope(
        effectivePlat,
        ADVANCED_OPTION_SCOPES.bilibiliStream,
      ) &&
        (opts.p.trim() || (opts.format && opts.format !== 'auto'))) ||
      (platformMatchesScope(
        effectivePlat,
        ADVANCED_OPTION_SCOPES.videoQuality,
      ) &&
        opts.quality &&
        opts.quality !== 'auto') ||
      (platformMatchesScope(effectivePlat, ADVANCED_OPTION_SCOPES.codec) &&
        opts.codec) ||
      (platformMatchesScope(
        effectivePlat,
        ADVANCED_OPTION_SCOPES.imageFormat,
      ) &&
        opts.image_format) ||
      (platformMatchesScope(
        effectivePlat,
        ADVANCED_OPTION_SCOPES.xiaohongshuImage,
      ) &&
        (opts.probe_size || opts.initial_state.trim())) ||
      (platformMatchesScope(effectivePlat, ADVANCED_OPTION_SCOPES.doubaoMode) &&
        opts.mode),
  )
}

export interface BuiltSingleParseRequest {
  endpoint: string
  selectedPlat: string
  effectivePlat: string
  detected: PlatformId | null
  rawInput: string
  isDouyinHomeRedirect: boolean
  isTwitterHomeRedirect: boolean
  isBareBiliAuto: boolean
  body: Record<string, string>
}

export function buildSingleParseRequest(
  selectedPlat: SingleRoutePlatform | string,
  rawInputText: string,
  opts: AdvancedParseOptions,
  overrideParams: Record<string, string> = {},
): BuiltSingleParseRequest {
  const rawInput = String(rawInputText || '').trim()
  const { effectivePlat, detected } = resolveEffectiveSinglePlatform(
    selectedPlat,
    rawInput,
    opts.initial_state,
  )
  const sel = selectedPlat || 'auto'
  const body: Record<string, string> = {}

  if (rawInput) {
    body.url = rawInput
    if (sel !== 'auto' && !/https?:\/\//i.test(rawInput)) {
      body.id = rawInput
    }
  }

  if (platformMatchesScope(effectivePlat, ADVANCED_OPTION_SCOPES.comments)) {
    if (opts.include_comments) body.include_comments = '1'
    if (opts.comment_max_pages.trim()) {
      body.comment_max_pages = opts.comment_max_pages.trim()
    }
    if (opts.comments_data.trim()) {
      body.comments_data = opts.comments_data.trim()
    }
  }

  if (
    platformMatchesScope(effectivePlat, ADVANCED_OPTION_SCOPES.videoQuality)
  ) {
    if (opts.quality && opts.quality !== 'auto') {
      body.quality = opts.quality
    }
  }

  if (platformMatchesScope(effectivePlat, ADVANCED_OPTION_SCOPES.codec)) {
    if (opts.codec) body.codec = opts.codec
  }

  if (
    platformMatchesScope(effectivePlat, ADVANCED_OPTION_SCOPES.bilibiliStream)
  ) {
    if (opts.p.trim()) body.p = opts.p.trim()
    if (opts.format && opts.format !== 'auto') body.format = opts.format
  }

  if (
    platformMatchesScope(effectivePlat, ADVANCED_OPTION_SCOPES.imageFormat)
  ) {
    if (opts.image_format) body.image_format = opts.image_format
  }

  if (
    platformMatchesScope(effectivePlat, ADVANCED_OPTION_SCOPES.xiaohongshuImage)
  ) {
    if (opts.probe_size) body.probe_size = '1'
    if (opts.initial_state.trim()) {
      body.initial_state = opts.initial_state.trim()
    }
  }

  if (
    platformMatchesScope(effectivePlat, ADVANCED_OPTION_SCOPES.neteaseAudio)
  ) {
    if (opts.level) body.level = opts.level
  }

  if (platformMatchesScope(effectivePlat, ADVANCED_OPTION_SCOPES.doubaoMode)) {
    if (opts.mode) body.mode = opts.mode
  }

  Object.assign(body, overrideParams)

  const effectiveInput = String(body.url || rawInput || '').trim()
  const hinted = detectPlatformHint(effectiveInput)
  const isDouyinHomeRedirect = sel === 'auto' && hinted === 'douyinhome'
  const isTwitterHomeRedirect =
    sel === 'auto' &&
    hinted === 'twitter' &&
    isTwitterAuthorOrSearchInput(effectiveInput)
  const isBareBiliAuto =
    sel === 'auto' && hinted === 'bilibili' && isBareBilibiliId(effectiveInput)

  if (isBareBiliAuto) {
    body.id = effectiveInput
  }

  const endpoint =
    sel === 'auto'
      ? isBareBiliAuto
        ? '/api/v1/parse/bilibili'
        : '/api/v1/parse'
      : `/api/v1/parse/${encodeURIComponent(sel)}`

  return {
    endpoint,
    selectedPlat: sel,
    effectivePlat,
    detected,
    rawInput,
    isDouyinHomeRedirect,
    isTwitterHomeRedirect,
    isBareBiliAuto,
    body,
  }
}

// ==================== Bilibili Download Preferences (Non-Sensitive UI Prefs) ====================

const BILI_DL_PREFS_STORAGE_KEY = 'sv_studio_bili_dl_prefs_v1'

export const DEFAULT_BILI_DOWNLOAD_CONFIG: BilibiliDownloadConfig = {
  enabled: true,
  ffmpeg_available: false,
  ffmpeg_version: '',
  mux_mode: 'fmp4',
  default_threads: 4,
  max_threads: 10,
  chunk_size_mb: 4,
  max_concurrency: 2,
  merge_concurrency: 1,
  speed_limit_kb: 0,
  default_filename_template: DEFAULT_BILI_FILENAME_TEMPLATE,
  cdn_mirror_fallback: true,
}

export const DEFAULT_BILI_DL_PREFS: BilibiliDownloadPrefs = {
  mode: 'video_audio',
  container: 'mp4',
  audio_format: 'original',
  threads: 0,
  speed_limit_kb: 0,
  filename_template: '',
  cdn_mirror_fallback: true,
  quick_collapsed: false,
  extras: {
    cover: false,
    embed_cover: false,
    subtitles: false,
    subtitle_format: 'srt',
    danmaku: false,
    danmaku_format: 'xml',
    chapters: false,
    metadata: false,
    metadata_format: 'nfo',
  },
}

const VALID_DL_MODES = new Set<BilibiliDownloadMode>([
  'video_audio',
  'video_only',
  'audio_only',
])
const VALID_DL_CONTAINERS = new Set<BilibiliDownloadContainer>(['mp4', 'mkv'])
const VALID_DL_AUDIO_FORMATS = new Set<BilibiliDownloadAudioFormat>([
  'original',
  'mp3',
])
const VALID_SUBTITLE_FORMATS = new Set<BilibiliSubtitleFormat>([
  'srt',
  'ass',
  'json',
])
const VALID_DANMAKU_FORMATS = new Set<BilibiliDanmakuFormat>(['xml', 'ass'])
const VALID_METADATA_FORMATS = new Set<BilibiliMetadataFormat>(['nfo', 'json'])

function normalizeNonNegInt(val: unknown, fallback = 0): number {
  const n = Number(val)
  if (!Number.isFinite(n) || n < 0) return fallback
  return Math.floor(n)
}

export function normalizeBiliDownloadPrefs(
  raw: unknown,
): BilibiliDownloadPrefs {
  const src =
    raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const ex =
    src.extras && typeof src.extras === 'object'
      ? (src.extras as Record<string, unknown>)
      : {}

  const mode = VALID_DL_MODES.has(src.mode as BilibiliDownloadMode)
    ? (src.mode as BilibiliDownloadMode)
    : DEFAULT_BILI_DL_PREFS.mode
  const container = VALID_DL_CONTAINERS.has(
    src.container as BilibiliDownloadContainer,
  )
    ? (src.container as BilibiliDownloadContainer)
    : DEFAULT_BILI_DL_PREFS.container
  const audioFormat = VALID_DL_AUDIO_FORMATS.has(
    src.audio_format as BilibiliDownloadAudioFormat,
  )
    ? (src.audio_format as BilibiliDownloadAudioFormat)
    : DEFAULT_BILI_DL_PREFS.audio_format

  return {
    mode,
    container,
    audio_format: audioFormat,
    threads: normalizeNonNegInt(src.threads, DEFAULT_BILI_DL_PREFS.threads),
    speed_limit_kb: normalizeNonNegInt(
      src.speed_limit_kb,
      DEFAULT_BILI_DL_PREFS.speed_limit_kb,
    ),
    filename_template:
      typeof src.filename_template === 'string' ? src.filename_template : '',
    cdn_mirror_fallback:
      typeof src.cdn_mirror_fallback === 'boolean'
        ? src.cdn_mirror_fallback
        : DEFAULT_BILI_DL_PREFS.cdn_mirror_fallback,
    quick_collapsed:
      typeof src.quick_collapsed === 'boolean'
        ? src.quick_collapsed
        : DEFAULT_BILI_DL_PREFS.quick_collapsed,
    extras: {
      cover:
        typeof ex.cover === 'boolean'
          ? ex.cover
          : DEFAULT_BILI_DL_PREFS.extras.cover,
      embed_cover:
        typeof ex.embed_cover === 'boolean'
          ? ex.embed_cover
          : DEFAULT_BILI_DL_PREFS.extras.embed_cover,
      subtitles:
        typeof ex.subtitles === 'boolean'
          ? ex.subtitles
          : DEFAULT_BILI_DL_PREFS.extras.subtitles,
      subtitle_format: VALID_SUBTITLE_FORMATS.has(
        ex.subtitle_format as BilibiliSubtitleFormat,
      )
        ? (ex.subtitle_format as BilibiliSubtitleFormat)
        : DEFAULT_BILI_DL_PREFS.extras.subtitle_format,
      danmaku:
        typeof ex.danmaku === 'boolean'
          ? ex.danmaku
          : DEFAULT_BILI_DL_PREFS.extras.danmaku,
      danmaku_format: VALID_DANMAKU_FORMATS.has(
        ex.danmaku_format as BilibiliDanmakuFormat,
      )
        ? (ex.danmaku_format as BilibiliDanmakuFormat)
        : DEFAULT_BILI_DL_PREFS.extras.danmaku_format,
      chapters:
        typeof ex.chapters === 'boolean'
          ? ex.chapters
          : DEFAULT_BILI_DL_PREFS.extras.chapters,
      metadata:
        typeof ex.metadata === 'boolean'
          ? ex.metadata
          : DEFAULT_BILI_DL_PREFS.extras.metadata,
      metadata_format: VALID_METADATA_FORMATS.has(
        ex.metadata_format as BilibiliMetadataFormat,
      )
        ? (ex.metadata_format as BilibiliMetadataFormat)
        : DEFAULT_BILI_DL_PREFS.extras.metadata_format,
    },
  }
}

export function loadBiliDownloadPrefs(): BilibiliDownloadPrefs {
  try {
    const raw = localStorage.getItem(BILI_DL_PREFS_STORAGE_KEY)
    if (!raw) return normalizeBiliDownloadPrefs(null)
    return normalizeBiliDownloadPrefs(JSON.parse(raw))
  } catch {
    return normalizeBiliDownloadPrefs(null)
  }
}

export type PartialBiliDownloadPrefs = Omit<
  Partial<BilibiliDownloadPrefs>,
  'extras'
> & {
  extras?: Partial<BilibiliDownloadPrefs['extras']>
}

export function saveBiliDownloadPrefs(
  partial: PartialBiliDownloadPrefs = {},
): BilibiliDownloadPrefs {
  const current = loadBiliDownloadPrefs()
  const merged = normalizeBiliDownloadPrefs({
    ...current,
    ...partial,
    extras: {
      ...current.extras,
      ...partial.extras,
    },
  })
  try {
    localStorage.setItem(BILI_DL_PREFS_STORAGE_KEY, JSON.stringify(merged))
  } catch {
    // ignore private-browsing / storage quota failures
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('bili:prefs-updated'))
  }
  return merged
}

export function buildBilibiliQueuePayloadFromPrefs(
  urlsOrSingleUrl: string | string[],
  overrides: Partial<CreateBilibiliDownloadPayload> = {},
): CreateBilibiliDownloadPayload {
  const prefs = loadBiliDownloadPrefs()
  const payload: CreateBilibiliDownloadPayload = {
    mode: prefs.mode,
    container: prefs.container,
    audio_format: prefs.audio_format,
    cdn_mirror_fallback: prefs.cdn_mirror_fallback !== false,
    extras: { ...prefs.extras },
  }

  if (prefs.threads >= 1) {
    payload.threads = Math.floor(prefs.threads)
  }
  if (prefs.speed_limit_kb > 0) {
    payload.speed_limit_kb = Math.floor(prefs.speed_limit_kb)
  }
  if (prefs.filename_template.trim()) {
    payload.filename_template = prefs.filename_template.trim()
  }

  if (Array.isArray(urlsOrSingleUrl)) {
    const cleaned = urlsOrSingleUrl.map((u) => u.trim()).filter(Boolean)
    if (cleaned.length === 1) {
      payload.url = cleaned[0]
    } else {
      payload.urls = cleaned
    }
  } else {
    payload.url = String(urlsOrSingleUrl || '').trim()
  }

  return {
    ...payload,
    ...overrides,
    extras: {
      ...payload.extras,
      ...overrides.extras,
    },
  }
}

// ==================== Filename, Formatting & Clipboard/Blob Helpers ====================

export function sanitizeFilename(
  raw?: string | null,
  fallback = 'media',
): string {
  const s = String(raw || '')
    .replace(
      // eslint-disable-next-line no-control-regex
      /[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g,
      '',
    )
    .replace(/[\\/:*?"<>|;]+/g, '_')
    .replace(/\.\.+/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/_+/g, '_')
    .replace(/^[\s._-]+|[\s._-]+$/g, '')
    .slice(0, 96)
    .replace(/[\s._-]+$/g, '')
  return s || fallback
}

export const sanitizeBilibiliFilename = sanitizeFilename

export function buildSanitizedFilename(
  parts: Array<string | number | null | undefined>,
  fallback = 'media',
): string {
  const seen = new Set<string>()
  const cleanParts: string[] = []
  for (const raw of parts || []) {
    const val = String(raw ?? '').trim()
    if (!val) continue
    const key = val.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    cleanParts.push(val)
  }
  return sanitizeFilename(cleanParts.join('_'), fallback)
}

export function formatBytes(bytes?: number | null): string {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n < 0) return '--'
  if (n === 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let idx = 0
  let val = n
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024
    idx++
  }
  const digits = idx === 0 ? 0 : val >= 100 ? 1 : 2
  return `${val.toFixed(digits)} ${units[idx]}`
}

export function formatSpeed(bytesPerSec?: number | null): string {
  const n = Number(bytesPerSec)
  if (!Number.isFinite(n) || n <= 0) return '0 KB/s'
  if (n >= 1024 * 1024) {
    return `${(n / (1024 * 1024)).toFixed(2)} MB/s`
  }
  return `${Math.max(0.1, n / 1024).toFixed(1)} KB/s`
}

export function formatEta(seconds?: number | null): string {
  const n = Math.round(Number(seconds))
  if (!Number.isFinite(n) || n <= 0) return '--'
  if (n < 60) return `${n}s`
  const hrs = Math.floor(n / 3600)
  const mins = Math.floor((n % 3600) / 60)
  const secs = n % 60
  if (hrs > 0) {
    return `${hrs}h ${String(mins).padStart(2, '0')}m`
  }
  return `${mins}m ${String(secs).padStart(2, '0')}s`
}

export const formatETA = formatEta

export function formatCount(val?: number | string | null): string | null {
  if (
    val === null ||
    val === undefined ||
    val === '' ||
    Number.isNaN(Number(val))
  ) {
    return null
  }
  const n = Number(val)
  if (n >= 100_000_000) return `${(n / 100_000_000).toFixed(2)} 亿`
  if (n >= 10_000) return `${(n / 10_000).toFixed(1)} 万`
  return n.toLocaleString('zh-CN')
}

export function formatDuration(seconds?: number | null): string {
  if (seconds === null || seconds === undefined || Number(seconds) <= 0) {
    return ''
  }
  const total = Math.round(Number(seconds))
  const hrs = Math.floor(total / 3600)
  const mins = Math.floor((total % 3600) / 60)
  const secs = total % 60
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // fall through to textarea fallback
    }
  }
  const ta = document.createElement('textarea')
  ta.value = text
  ta.style.position = 'fixed'
  ta.style.opacity = '0'
  document.body.appendChild(ta)
  ta.focus()
  ta.select()
  let ok = false
  try {
    ok = document.execCommand('copy')
  } catch {
    ok = false
  }
  document.body.removeChild(ta)
  return ok
}

export function downloadBlobFile(
  content: BlobPart,
  filename: string,
  mimeType = 'text/plain;charset=utf-8',
) {
  const blob = new Blob([content], { type: mimeType })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1500)
}

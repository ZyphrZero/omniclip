// Platform metadata for all 13 OmniClip platforms, share text / URL auto-detection,
// route-mismatch detection, platform-scoped advanced option filters, Bilibili download
// preferences, and formatting helpers.

import { showToast } from '@/components/ui/toast'
import type {
  AdvancedParseOptions,
  BilibiliDanmakuFormat,
  BilibiliDownloadAudioFormat,
  BilibiliDownloadConfig,
  BilibiliDownloadContainer,
  BilibiliDownloadMode,
  BilibiliDownloadPrefs,
  BilibiliMetadataFormat,
  BilibiliSubtitleFormat,
  CreateBilibiliDownloadPayload,
  PlatformId,
  QRAuthPlatform,
  SingleRoutePlatform,
} from './types'

export { showToast }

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
] as const

export const SINGLE_ROUTE_PLATFORMS: readonly Exclude<PlatformId, 'douyinhome'>[] = [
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
] as const

export const QR_AUTH_PLATFORMS: readonly QRAuthPlatform[] = [
  'douyin',
  'xiaohongshu',
  'bilibili',
] as const

export function isQRAuthPlatform(platform?: string | null): platform is QRAuthPlatform {
  return (
    platform === 'douyin' ||
    platform === 'xiaohongshu' ||
    platform === 'bilibili'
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
    supportsQRAuth: false,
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
}

// ==================== Share Text / URL Auto-Detection ====================

const BARE_BILIBILI_ID_RE = /^(?:BV[0-9A-Za-z]{10}|(?:av|ep|ss|md|ml)[1-9]\d*)$/i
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
    pattern: /(?:v\.douyin\.com|(?:www\.|m\.|qingtao\.)?douyin\.com|(?:www\.|m\.)?iesdouyin\.com)/i,
    platform: 'douyin',
  },
  {
    pattern: /(?:xiaohongshu\.com|xhslink\.com|xhslink\.cn|xhs\.com|rednote\.com)/i,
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

export function getBilibiliContentTypeLabel(contentType?: string | null): string {
  if (!contentType) return ''
  const key = String(contentType).toLowerCase()
  return BILIBILI_CONTENT_TYPE_LABELS[key] || String(contentType).toUpperCase()
}

export function detectBilibiliSubtypeLabel(rawInput?: string | null): string {
  const s = String(rawInput || '').trim()
  if (!s) return ''

  // Bare IDs
  if (/^(?:ep|ss|md)[1-9]\d*$/i.test(s)) return '番剧 / 影视'
  if (/^ml[1-9]\d*$/i.test(s)) return '收藏夹'
  if (/^(?:BV[0-9A-Za-z]{10}|av[1-9]\d*)$/i.test(s)) return '投稿视频'

  // Explicit Bilibili URL subtypes in specificity order
  if (/bilibili\.com\/cheese\/play\/(?:ep|ss)[1-9]\d*/i.test(s)) return '课堂课程'
  if (/bilibili\.com\/bangumi\/(?:play\/(?:ep|ss)|media\/md)[1-9]\d*/i.test(s)) return '番剧 / 影视'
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
  if (/space\.bilibili\.com\/[1-9]\d*(?:\/video)?(?:[/?#\s]|$)/i.test(s)) return 'UP 主空间'
  if (/(?:b23\.tv|bili2233\.cn|bili\.im)\/[A-Za-z0-9_-]+/i.test(s)) return '短链分享'
  if (/(?:bilibili\.com\/video\/(?:BV[0-9A-Za-z]{10}|av[1-9]\d*)|\bBV1[0-9A-Za-z]{9}\b)/i.test(s)) {
    return '投稿视频'
  }

  return ''
}

// ==================== Route-Mismatch & Platform-Scoped Option Filters ====================

export const ADVANCED_OPTION_SCOPES = {
  videoQuality: ['bilibili', 'xiaohongshu', 'douyin', 'weibo', 'toutiao'],
  codec: ['bilibili', 'xiaohongshu'],
  bilibiliStream: ['bilibili'],
  xiaohongshuImage: ['xiaohongshu'],
  comments: ['douyin', 'xiaohongshu'],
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
      text: '已识别：抖音用户主页 → 建议切换至「抖音主页」批量提取',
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
  const xiaohongshuImage = match(ADVANCED_OPTION_SCOPES.xiaohongshuImage)
  const comments = match(ADVANCED_OPTION_SCOPES.comments)
  const neteaseAudio = match(ADVANCED_OPTION_SCOPES.neteaseAudio)
  const doubaoMode = match(ADVANCED_OPTION_SCOPES.doubaoMode)
  const offlineJson = match(ADVANCED_OPTION_SCOPES.offlineJson)
  const offlineInitialState = match(ADVANCED_OPTION_SCOPES.offlineInitialState)

  const visibleGroupCount = [
    videoQuality,
    bilibiliStream,
    xiaohongshuImage,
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
      (platformMatchesScope(effectivePlat, ADVANCED_OPTION_SCOPES.neteaseAudio) &&
        opts.level) ||
      (platformMatchesScope(effectivePlat, ADVANCED_OPTION_SCOPES.bilibiliStream) &&
        (opts.p.trim() || (opts.format && opts.format !== 'auto'))) ||
      (platformMatchesScope(effectivePlat, ADVANCED_OPTION_SCOPES.videoQuality) &&
        opts.quality &&
        opts.quality !== 'auto') ||
      (platformMatchesScope(effectivePlat, ADVANCED_OPTION_SCOPES.codec) &&
        opts.codec) ||
      (platformMatchesScope(effectivePlat, ADVANCED_OPTION_SCOPES.xiaohongshuImage) &&
        (opts.image_format || opts.probe_size || opts.initial_state.trim())) ||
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

  if (platformMatchesScope(effectivePlat, ADVANCED_OPTION_SCOPES.videoQuality)) {
    if (opts.quality && opts.quality !== 'auto') {
      body.quality = opts.quality
    }
  }

  if (platformMatchesScope(effectivePlat, ADVANCED_OPTION_SCOPES.codec)) {
    if (opts.codec) body.codec = opts.codec
  }

  if (platformMatchesScope(effectivePlat, ADVANCED_OPTION_SCOPES.bilibiliStream)) {
    if (opts.p.trim()) body.p = opts.p.trim()
    if (opts.format && opts.format !== 'auto') body.format = opts.format
  }

  if (platformMatchesScope(effectivePlat, ADVANCED_OPTION_SCOPES.xiaohongshuImage)) {
    if (opts.image_format) body.image_format = opts.image_format
    if (opts.probe_size) body.probe_size = '1'
    if (opts.initial_state.trim()) body.initial_state = opts.initial_state.trim()
  }

  if (platformMatchesScope(effectivePlat, ADVANCED_OPTION_SCOPES.neteaseAudio)) {
    if (opts.level) body.level = opts.level
  }

  if (platformMatchesScope(effectivePlat, ADVANCED_OPTION_SCOPES.doubaoMode)) {
    if (opts.mode) body.mode = opts.mode
  }

  Object.assign(body, overrideParams)

  const effectiveInput = String(body.url || rawInput || '').trim()
  const hinted = detectPlatformHint(effectiveInput)
  const isDouyinHomeRedirect = sel === 'auto' && hinted === 'douyinhome'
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
  default_filename_template: '{title}<_P{page}_{part}>_{bvid}_{quality}',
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

export function normalizeBiliDownloadPrefs(raw: unknown): BilibiliDownloadPrefs {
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
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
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
  if (val === null || val === undefined || val === '' || Number.isNaN(Number(val))) {
    return null
  }
  const n = Number(val)
  if (n >= 100_000_000) return `${(n / 100_000_000).toFixed(2)} 亿`
  if (n >= 10_000) return `${(n / 10_000).toFixed(1)} 万`
  return n.toLocaleString('zh-CN')
}

export function formatDuration(seconds?: number | null): string {
  if (seconds === null || seconds === undefined || Number(seconds) <= 0) return ''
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

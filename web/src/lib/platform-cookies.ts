// Authoritative per-platform Cookie specifications, smart field/raw parsing & formatting,
// DevTools acquisition guidance, and real-time validation aligned with OmniClip Go parsers.
// SECURITY: Never logs or exposes secret values; all helpers return key names or booleans only.

import type {
  CookiePlatformKey,
  CookiePlatformTabKey,
  PlatformCookieMap,
  PlatformId,
  QRAuthPlatform,
  SessionCredentials,
} from './types'

// ==================== Unified Platform Auth Card Registry ====================

export interface PlatformQRAuthCapability {
  /** Canonical QR auth platform ID registered under `/api/v1/auth/{platform}/*`. */
  authPlatform: QRAuthPlatform
  appName: string
  authModeLabel: string
  usesBrowser: boolean
  createButtonLabel: string
  idleHint: string
  /** Optional target site switcher inside the QR login modal (e.g. Xiaohongshu domestic vs RedNote). */
  supportsSiteSwitch?: boolean
}

export interface PlatformAuthCardDefinition {
  id: CookiePlatformTabKey
  label: string
  shortLabel: string
  group: 'primary' | 'secondary'
  capabilities: readonly string[]
  topBarClass: string
  cornerAccentClass: string
  progressBarClass: string
  /** Cookie storage scopes owned by this card (e.g. `['xiaohongshu', 'rednote']`). */
  cookieScopes: readonly CookiePlatformKey[]
  /** Whether this platform also supports `X-Tt-Token-Supplement` (Doubao). */
  supportsTokenSupplement?: boolean
  /**
   * Optional Web QR login capability.
   * To add QR login for another platform later:
   * 1. Add its canonical ID to `QRAuthPlatform` (`types.ts`) and `QR_AUTH_PLATFORMS` (`platforms.ts`).
   * 2. Attach `qrAuth` on its entry here — the unified card, QR dialog, and session polling activate automatically.
   */
  qrAuth?: PlatformQRAuthCapability
}

export const PLATFORM_AUTH_CARDS: readonly PlatformAuthCardDefinition[] = [
  {
    id: 'douyin',
    label: '抖音 / 抖音主页',
    shortLabel: '抖音',
    group: 'primary',
    capabilities: ['作者主页采集', '评论与实况'],
    topBarClass: 'bg-[linear-gradient(90deg,#25f4ee,#fe2c55)]',
    cornerAccentClass: 'border-[#fe2c55]',
    progressBarClass: 'bg-[linear-gradient(90deg,#25f4ee,#fe2c55)]',
    cookieScopes: ['douyin'],
    qrAuth: {
      authPlatform: 'douyin',
      appName: '抖音 App',
      authModeLabel: '本地浏览器 CDP',
      usesBrowser: true,
      createButtonLabel: '扫码登录',
      idleHint: '通过本机浏览器 CDP 生成扫码会话，或直接配置临时 Cookie 覆盖。',
    },
  },
  {
    id: 'xiaohongshu',
    label: '小红书 / RedNote',
    shortLabel: '小红书',
    group: 'primary',
    capabilities: ['笔记增强', '评论实况', 'RedNote'],
    topBarClass: 'bg-[linear-gradient(90deg,#ff2442,#fb7185)]',
    cornerAccentClass: 'border-[#ff2442]',
    progressBarClass: 'bg-[linear-gradient(90deg,#ff2442,#fb7185)]',
    cookieScopes: ['xiaohongshu', 'rednote'],
    qrAuth: {
      authPlatform: 'xiaohongshu',
      appName: '小红书 App',
      authModeLabel: '本地浏览器 CDP',
      usesBrowser: true,
      createButtonLabel: '扫码登录',
      idleHint: '支持小红书主站与国际版 RedNote，扫码或分别配置双域名临时 Cookie。',
      supportsSiteSwitch: true,
    },
  },
  {
    id: 'bilibili',
    label: '哔哩哔哩',
    shortLabel: 'B站',
    group: 'primary',
    capabilities: ['4K / HDR', '杜比 / 会员', '高速下载'],
    topBarClass: 'bg-[linear-gradient(90deg,#fb7299,#00aeec)]',
    cornerAccentClass: 'border-[#fb7299]',
    progressBarClass: 'bg-[linear-gradient(90deg,#fb7299,#00aeec)]',
    cookieScopes: ['bilibili'],
    qrAuth: {
      authPlatform: 'bilibili',
      appName: '哔哩哔哩 App',
      authModeLabel: '官方原生接口 · 免浏览器',
      usesBrowser: false,
      createButtonLabel: '扫码登录',
      idleHint: '直连官方 Passport 接口秒级生成二维码，或直接填入 SESSDATA 临时 Cookie。',
    },
  },
  {
    id: 'netease',
    label: '网易云音乐',
    shortLabel: '网易云',
    group: 'primary',
    capabilities: ['黑胶 VIP', '无损 / Hi-Res', '超清母带'],
    topBarClass: 'bg-[linear-gradient(90deg,#f0142f,#ff6b6b)]',
    cornerAccentClass: 'border-[#e60026]',
    progressBarClass: 'bg-[linear-gradient(90deg,#f0142f,#ff6b6b)]',
    cookieScopes: ['netease'],
    qrAuth: {
      authPlatform: 'netease',
      appName: '网易云音乐 App',
      authModeLabel: '官方原生接口 · 免浏览器',
      usesBrowser: false,
      createButtonLabel: '扫码登录',
      idleHint: '直连官方客户端接口秒级生成二维码，或直接填入 MUSIC_U 临时 Cookie。',
    },
  },
  {
    id: 'doubao',
    label: '豆包 AI',
    shortLabel: '豆包 AI',
    group: 'primary',
    capabilities: ['直接视频分享', '无水印原画'],
    topBarClass: 'bg-[linear-gradient(90deg,#a569ff,#1e37fc,#37e1be)]',
    cornerAccentClass: 'border-[#1e37fc]',
    progressBarClass: 'bg-[linear-gradient(90deg,#a569ff,#1e37fc,#37e1be)]',
    cookieScopes: ['doubao'],
    supportsTokenSupplement: true,
  },
  {
    id: 'twitter',
    label: 'X (Twitter)',
    shortLabel: 'X',
    group: 'primary',
    capabilities: ['敏感推文 / 评论区', '主页 / 亮点 / 搜索'],
    topBarClass: 'bg-[linear-gradient(90deg,#94a3b8,#e2e8f0,#38bdf8)]',
    cornerAccentClass: 'border-[#94a3b8]',
    progressBarClass: 'bg-[linear-gradient(90deg,#94a3b8,#38bdf8)]',
    cookieScopes: ['twitter'],
  },
  {
    id: 'weibo',
    label: '微博',
    shortLabel: '微博',
    group: 'secondary',
    capabilities: ['登录可见博文', '高画质备用'],
    topBarClass: 'bg-[linear-gradient(90deg,#ff8200,#e6162d)]',
    cornerAccentClass: 'border-[#e6162d]',
    progressBarClass: 'bg-[linear-gradient(90deg,#ff8200,#e6162d)]',
    cookieScopes: ['weibo'],
  },
  {
    id: 'kuaishou',
    label: '快手',
    shortLabel: '快手',
    group: 'secondary',
    capabilities: ['滑块风控备用', '主域隔离'],
    topBarClass: 'bg-[linear-gradient(90deg,#ff7024,#ff4906)]',
    cornerAccentClass: 'border-[#ff4906]',
    progressBarClass: 'bg-[linear-gradient(90deg,#ff7024,#ff4906)]',
    cookieScopes: ['kuaishou'],
  },
  {
    id: 'toutiao',
    label: '今日头条',
    shortLabel: '头条',
    group: 'secondary',
    capabilities: ['风控验证备用', '视频 / 微头条'],
    topBarClass: 'bg-[linear-gradient(90deg,#ff373c,#ff6b6b)]',
    cornerAccentClass: 'border-[#ff373c]',
    progressBarClass: 'bg-[linear-gradient(90deg,#ff373c,#ff6b6b)]',
    cookieScopes: ['toutiao'],
  },
  {
    id: 'jimeng',
    label: '即梦 AI',
    shortLabel: '即梦 AI',
    group: 'secondary',
    capabilities: ['分享页风控备用', '原画详情'],
    topBarClass: 'bg-[linear-gradient(90deg,#27b2f0,#30f5fe,#fbc610)]',
    cornerAccentClass: 'border-[#27b2f0]',
    progressBarClass: 'bg-[linear-gradient(90deg,#27b2f0,#30f5fe,#fbc610)]',
    cookieScopes: ['jimeng'],
  },
] as const

export const PLATFORM_AUTH_CARD_BY_ID: Record<
  CookiePlatformTabKey,
  PlatformAuthCardDefinition
> = Object.fromEntries(
  PLATFORM_AUTH_CARDS.map((card) => [card.id, card]),
) as Record<CookiePlatformTabKey, PlatformAuthCardDefinition>

export const PRIMARY_AUTH_CARDS: readonly PlatformAuthCardDefinition[] =
  PLATFORM_AUTH_CARDS.filter((c) => c.group === 'primary')

export const SECONDARY_AUTH_CARDS: readonly PlatformAuthCardDefinition[] =
  PLATFORM_AUTH_CARDS.filter((c) => c.group === 'secondary')

export function getAuthCardByQRPlatform(
  platform: QRAuthPlatform | string,
): PlatformAuthCardDefinition | undefined {
  return PLATFORM_AUTH_CARDS.find(
    (c) => c.qrAuth?.authPlatform === platform,
  )
}

export interface CardCookieSummary {
  hasAny: boolean
  activeScopes: CookiePlatformKey[]
  hasTokenSupplement: boolean
  status: 'empty' | 'ok' | 'warning'
  matchedFields: string[]
  keyNames: string[]
  summaryText: string
  warnings: string[]
}

export function getCardCookieSummary(
  card: PlatformAuthCardDefinition,
  creds: SessionCredentials,
): CardCookieSummary {
  const cookies = creds.platformCookies || {}
  const activeScopes: CookiePlatformKey[] = []
  const matchedFields: string[] = []
  const keyNames: string[] = []
  const warnings: string[] = []
  const seenKeys = new Set<string>()
  let hasWarning = false

  for (const scope of card.cookieScopes) {
    const raw = (cookies[scope] || '').trim()
    if (!raw) continue
    activeScopes.push(scope)
    const v = validatePlatformCookie(scope, raw)
    if (v.status === 'warning') {
      hasWarning = true
      warnings.push(...v.warnings)
    }
    for (const mf of v.matchedFields) {
      if (!matchedFields.includes(mf)) matchedFields.push(mf)
    }
    for (const k of v.keyNames) {
      if (!seenKeys.has(k)) {
        seenKeys.add(k)
        keyNames.push(k)
      }
    }
  }

  const hasTokenSupplement = Boolean(
    card.supportsTokenSupplement && creds.tokenSupplement?.trim(),
  )
  const hasAny = activeScopes.length > 0 || hasTokenSupplement

  if (!hasAny) {
    return {
      hasAny: false,
      activeScopes: [],
      hasTokenSupplement: false,
      status: 'empty',
      matchedFields: [],
      keyNames: [],
      summaryText: '',
      warnings: [],
    }
  }

  let summaryText = ''
  if (card.id === 'xiaohongshu') {
    const scopeNames = activeScopes.map((s) =>
      s === 'rednote' ? 'RedNote 国际版' : '小红书国内版',
    )
    summaryText = hasWarning
      ? `${scopeNames.join(' + ')} 字段待补全`
      : `${scopeNames.join(' + ')} 已就绪`
  } else if (card.id === 'doubao') {
    if (hasTokenSupplement && activeScopes.length > 0) {
      summaryText = '已配置补充令牌 + 豆包 Cookie'
    } else if (hasTokenSupplement) {
      summaryText = '已配置 X-Tt-Token-Supplement 令牌'
    } else {
      summaryText = hasWarning
        ? '豆包 Cookie 格式待检查'
        : `已配置豆包 Cookie（${keyNames.length} 项）`
    }
  } else if (hasWarning) {
    summaryText = warnings[0] || '缺少必填字段'
  } else if (matchedFields.length > 0) {
    summaryText = `已识别 ${matchedFields.join('、')}`
  } else {
    summaryText = `已配置 ${keyNames.length} 个 Cookie 字段`
  }

  return {
    hasAny: true,
    activeScopes,
    hasTokenSupplement,
    status: hasWarning ? 'warning' : 'ok',
    matchedFields,
    keyNames,
    summaryText,
    warnings,
  }
}

export type CookieFieldRequirement = 'required' | 'recommended' | 'optional'

export interface PlatformCookieFieldSpec {
  /** Exact Cookie key name expected by upstream / Go backend. */
  name: string
  /** Acceptable alternative Cookie key names (e.g. `sessionid_ss` for Douyin `sessionid`). */
  aliases?: readonly string[]
  /** Case-insensitive key lookup (e.g. Go Bilibili parser matches `SESSDATA` case-insensitively). */
  caseInsensitive?: boolean
  requirement: CookieFieldRequirement
  /** Short role description shown alongside the field name. */
  role: string
  /** Placeholder shown in guided single-field input mode. */
  placeholder: string
  /** Whether to render a dedicated input box in guided field mode. */
  showInFieldMode: boolean
}

export interface PlatformCookieGuide {
  key: CookiePlatformKey
  tabKey: CookiePlatformTabKey
  platformId: PlatformId
  label: string
  shortLabel: string
  group: 'primary' | 'secondary'
  headerName: 'X-Platform-Cookie' | 'X-Rednote-Cookie'
  envVar: string
  qrPlatform?: QRAuthPlatform
  whenNeeded: string
  sourceDomain: string
  devtoolsPath: string
  defaultInputMode: 'fields' | 'raw'
  supportsFieldMode: boolean
  rawPlaceholder: string
  /** If set, a bare value without `=` is treated as this field (matching Go `netease.go` `MUSIC_U`). */
  acceptsBareValueField?: string
  fields: readonly PlatformCookieFieldSpec[]
}

export const COOKIE_PLATFORM_KEYS: readonly CookiePlatformKey[] = [
  'bilibili',
  'douyin',
  'xiaohongshu',
  'rednote',
  'netease',
  'doubao',
  'twitter',
  'weibo',
  'kuaishou',
  'toutiao',
  'jimeng',
] as const

export const PRIMARY_COOKIE_TABS: readonly CookiePlatformTabKey[] = [
  'bilibili',
  'douyin',
  'xiaohongshu',
  'netease',
  'doubao',
  'twitter',
] as const

export const SECONDARY_COOKIE_TABS: readonly CookiePlatformTabKey[] = [
  'weibo',
  'kuaishou',
  'toutiao',
  'jimeng',
] as const

export const NO_COOKIE_PLATFORM_LABELS: readonly string[] = [
  '皮皮虾',
  '皮皮搞笑',
  '最右',
] as const

export const PLATFORM_COOKIE_GUIDES: Record<
  CookiePlatformKey,
  PlatformCookieGuide
> = {
  bilibili: {
    key: 'bilibili',
    tabKey: 'bilibili',
    platformId: 'bilibili',
    label: '哔哩哔哩',
    shortLabel: 'B站',
    group: 'primary',
    headerName: 'X-Platform-Cookie',
    envVar: 'BILIBILI_COOKIE',
    qrPlatform: 'bilibili',
    whenNeeded:
      '默认免填可解析 720P MP4；填入后解锁 1080P+ / 4K DASH 高画质、无损音轨、大会员番剧与字幕（支持原生扫码，无需本机浏览器）',
    sourceDomain: 'https://www.bilibili.com',
    devtoolsPath:
      '登录 www.bilibili.com → 按 F12 → Application（应用）→ Cookies → https://www.bilibili.com → 复制 SESSDATA（及可选 bili_jct）的 Value',
    defaultInputMode: 'fields',
    supportsFieldMode: true,
    rawPlaceholder: '粘贴 www.bilibili.com 完整 Cookie（须含 SESSDATA=...）',
    fields: [
      {
        name: 'SESSDATA',
        caseInsensitive: true,
        requirement: 'required',
        role: '核心登录凭证（后端据此解锁 1080P+/4K 登录态）',
        placeholder: '粘贴 SESSDATA 的值（通常包含 %2C 等字符）',
        showInFieldMode: true,
      },
      {
        name: 'bili_jct',
        caseInsensitive: true,
        requirement: 'recommended',
        role: 'CSRF 校验令牌（推荐，用于 WBI / bili_ticket）',
        placeholder: '可选：32 位十六进制字符串',
        showInFieldMode: true,
      },
      {
        name: 'DedeUserID',
        requirement: 'optional',
        role: 'B站账号 UID（可选）',
        placeholder: '可选：纯数字 UID',
        showInFieldMode: false,
      },
    ],
  },
  douyin: {
    key: 'douyin',
    tabKey: 'douyin',
    platformId: 'douyin',
    label: '抖音 / 抖音主页',
    shortLabel: '抖音',
    group: 'primary',
    headerName: 'X-Platform-Cookie',
    envVar: 'DOUYIN_COOKIE',
    qrPlatform: 'douyin',
    whenNeeded:
      '单作品无水印解析默认免填；仅「作者主页采集」及单作品「提取评论区」需要登录态（两者自动共用此处 Cookie）',
    sourceDomain: 'https://www.douyin.com',
    devtoolsPath:
      '登录 www.douyin.com → 按 F12 → Network（网络）→ 刷新后点任一 www.douyin.com 请求 → Request Headers → 复制整段 Cookie（主页/评论建议整段粘贴）',
    defaultInputMode: 'raw',
    supportsFieldMode: true,
    rawPlaceholder:
      '推荐粘贴 www.douyin.com 完整 Cookie（须含 sessionid 或 sessionid_ss，建议保留 ttwid / odin_tt）',
    fields: [
      {
        name: 'sessionid',
        aliases: ['sessionid_ss'],
        requirement: 'required',
        role: '核心登录凭证（sessionid 或 sessionid_ss 二选一，后端据此判定登录态）',
        placeholder: '粘贴 sessionid（或 sessionid_ss）的值',
        showInFieldMode: true,
      },
      {
        name: 'ttwid',
        requirement: 'recommended',
        role: '风控设备标识（主页分页与评论接口强烈建议带上）',
        placeholder: '推荐：粘贴 ttwid 的值',
        showInFieldMode: true,
      },
      {
        name: 'odin_tt',
        requirement: 'optional',
        role: '辅助风控会话标识（整段粘贴时自动保留）',
        placeholder: '可选：odin_tt 的值',
        showInFieldMode: false,
      },
    ],
  },
  xiaohongshu: {
    key: 'xiaohongshu',
    tabKey: 'xiaohongshu',
    platformId: 'xiaohongshu',
    label: '小红书（国内版）',
    shortLabel: '小红书',
    group: 'primary',
    headerName: 'X-Platform-Cookie',
    envVar: 'XIAOHONGSHU_COOKIE',
    qrPlatform: 'xiaohongshu',
    whenNeeded:
      '公开笔记默认免填；填入 xiaohongshu.com 登录态可降低风控、解锁评论分页与登录可见笔记（与国际版 rednote.com 严格域隔离）',
    sourceDomain: 'https://www.xiaohongshu.com',
    devtoolsPath:
      '登录 www.xiaohongshu.com → 按 F12 → Application（应用）→ Cookies → https://www.xiaohongshu.com → 复制 web_session 与 a1（须来自同一浏览器会话）',
    defaultInputMode: 'fields',
    supportsFieldMode: true,
    rawPlaceholder:
      '粘贴 www.xiaohongshu.com 完整 Cookie（须同时包含登录态 web_session 与配对 a1）',
    fields: [
      {
        name: 'web_session',
        requirement: 'required',
        role: '核心登录会话（已登录通常以 0400 开头；0300 开头为未登录访客态）',
        placeholder: '粘贴登录后的 web_session 值（如 040069...）',
        showInFieldMode: true,
      },
      {
        name: 'a1',
        requirement: 'required',
        role: '签名配对键（须与 web_session 来自同一浏览器会话）',
        placeholder: '粘贴同会话下的 a1 值',
        showInFieldMode: true,
      },
      {
        name: 'webId',
        requirement: 'optional',
        role: '浏览器设备 ID（可选）',
        placeholder: '可选：webId 的值',
        showInFieldMode: false,
      },
    ],
  },
  rednote: {
    key: 'rednote',
    tabKey: 'xiaohongshu',
    platformId: 'xiaohongshu',
    label: 'RedNote（国际版）',
    shortLabel: 'RedNote',
    group: 'primary',
    headerName: 'X-Rednote-Cookie',
    envVar: 'REDNOTE_COOKIE',
    qrPlatform: 'xiaohongshu',
    whenNeeded:
      '仅在解析国际版 rednote.com 笔记或评论时独立携带（通过 X-Rednote-Cookie 发送，与国内版 xiaohongshu.com 严格隔离）',
    sourceDomain: 'https://www.rednote.com',
    devtoolsPath:
      '登录 www.rednote.com → 按 F12 → Application（应用）→ Cookies → https://www.rednote.com → 复制 web_session 与 a1',
    defaultInputMode: 'fields',
    supportsFieldMode: true,
    rawPlaceholder:
      '粘贴 www.rednote.com 完整 Cookie（须同时包含 web_session 与配对 a1）',
    fields: [
      {
        name: 'web_session',
        requirement: 'required',
        role: 'RedNote 核心登录会话（已登录通常以 0400 开头）',
        placeholder: '粘贴 rednote.com 下的 web_session 值',
        showInFieldMode: true,
      },
      {
        name: 'a1',
        requirement: 'required',
        role: 'RedNote 签名配对键（须与 web_session 同会话）',
        placeholder: '粘贴 rednote.com 下的 a1 值',
        showInFieldMode: true,
      },
    ],
  },
  netease: {
    key: 'netease',
    tabKey: 'netease',
    platformId: 'netease',
    label: '网易云音乐',
    shortLabel: '网易云',
    group: 'primary',
    headerName: 'X-Platform-Cookie',
    envVar: 'NETEASE_COOKIE',
    qrPlatform: 'netease',
    whenNeeded:
      '标准 / 极高音质免填；填入黑胶 VIP 账号的 MUSIC_U 后可解锁完整歌曲与无损 / Hi-Res / 超清母带音质',
    sourceDomain: 'https://music.163.com',
    devtoolsPath:
      '登录 music.163.com → 按 F12 → Application（应用）→ Cookies → https://music.163.com → 只需复制 MUSIC_U 的 Value 即可（后端自动补全 os/appver）',
    defaultInputMode: 'fields',
    supportsFieldMode: true,
    acceptsBareValueField: 'MUSIC_U',
    rawPlaceholder:
      '直接粘贴 MUSIC_U 的值，或粘贴 music.163.com 完整 Cookie（须含 MUSIC_U=...）',
    fields: [
      {
        name: 'MUSIC_U',
        requirement: 'required',
        role: '黑胶 VIP / 登录核心凭证（只需这一个字段即可解锁完整无损）',
        placeholder: '直接粘贴 MUSIC_U 的值（无需手写 MUSIC_U= 前缀）',
        showInFieldMode: true,
      },
    ],
  },
  doubao: {
    key: 'doubao',
    tabKey: 'doubao',
    platformId: 'doubao',
    label: '豆包 AI',
    shortLabel: '豆包 AI',
    group: 'primary',
    headerName: 'X-Platform-Cookie',
    envVar: 'DOUBAO_COOKIE',
    whenNeeded:
      '对话分享（含原图与带 fallback 的视频）默认免填；仅解析「直接视频分享链接」且无内嵌流时需下方两项凭证二选一',
    sourceDomain: 'https://www.doubao.com',
    devtoolsPath:
      '方式一（推荐）：在 www.doubao.com 打开视频分享页 → F12 → Network → 搜索 get_video_model → Request Headers → 复制 x-tt-token-supplement；方式二：登录 www.doubao.com 复制整段 Cookie',
    defaultInputMode: 'raw',
    supportsFieldMode: false,
    rawPlaceholder:
      '备用（与上方补充令牌二选一）：粘贴 www.doubao.com 登录后完整 Cookie（含 sessionid / ttwid 等）',
    fields: [
      {
        name: 'sessionid',
        aliases: ['sessionid_ss'],
        requirement: 'recommended',
        role: '登录态会话标识（Cookie 方式推荐包含）',
        placeholder: 'sessionid 值',
        showInFieldMode: false,
      },
      {
        name: 'ttwid',
        requirement: 'recommended',
        role: '设备风控标识（Cookie 方式推荐包含）',
        placeholder: 'ttwid 值',
        showInFieldMode: false,
      },
    ],
  },
  weibo: {
    key: 'weibo',
    tabKey: 'weibo',
    platformId: 'weibo',
    label: '微博',
    shortLabel: '微博',
    group: 'secondary',
    headerName: 'X-Platform-Cookie',
    envVar: 'WEIBO_COOKIE',
    whenNeeded:
      '默认免填（后端内置自动新浪 Visitor 访客握手）；仅解析登录可见博文、超高画质或遇到风控时备用',
    sourceDomain: 'https://weibo.com',
    devtoolsPath:
      '登录 weibo.com → 按 F12 → Application（应用）→ Cookies → https://weibo.com → 复制 SUB（及可选 SUBP）的 Value',
    defaultInputMode: 'fields',
    supportsFieldMode: true,
    rawPlaceholder: '粘贴 weibo.com 完整 Cookie（须含 SUB=...，推荐同时含 SUBP=...）',
    fields: [
      {
        name: 'SUB',
        requirement: 'required',
        role: '微博核心身份凭证（通常以 _2A 开头）',
        placeholder: '粘贴 SUB 的值（如 _2A25...）',
        showInFieldMode: true,
      },
      {
        name: 'SUBP',
        requirement: 'recommended',
        role: '配套身份校验字段（推荐一并填写）',
        placeholder: '可选：粘贴 SUBP 的值',
        showInFieldMode: true,
      },
    ],
  },
  kuaishou: {
    key: 'kuaishou',
    tabKey: 'kuaishou',
    platformId: 'kuaishou',
    label: '快手',
    shortLabel: '快手',
    group: 'secondary',
    headerName: 'X-Platform-Cookie',
    envVar: 'KUAISHOU_COOKIE',
    whenNeeded:
      '默认免填；仅遇到滑块风控限流时填入备用 Cookie（后端仅发往 kuaishou.com 主域，绝不发往短链域）',
    sourceDomain: 'https://www.kuaishou.com',
    devtoolsPath:
      '登录 www.kuaishou.com → 按 F12 → Network（网络）→ 点任一 www.kuaishou.com 请求 → Request Headers → 复制整段 Cookie',
    defaultInputMode: 'raw',
    supportsFieldMode: false,
    rawPlaceholder:
      '粘贴 www.kuaishou.com 完整 Cookie（推荐含 did / userId / kuaishou.server.web_st）',
    fields: [
      {
        name: 'did',
        requirement: 'recommended',
        role: '设备标识（抗风控核心字段）',
        placeholder: 'did 值',
        showInFieldMode: false,
      },
      {
        name: 'userId',
        requirement: 'recommended',
        role: '登录账号 ID',
        placeholder: 'userId 值',
        showInFieldMode: false,
      },
      {
        name: 'kuaishou.server.web_st',
        aliases: ['kuaishou.server.web_ph', 'passToken'],
        requirement: 'recommended',
        role: 'Web 登录态令牌',
        placeholder: 'web_st 值',
        showInFieldMode: false,
      },
    ],
  },
  toutiao: {
    key: 'toutiao',
    tabKey: 'toutiao',
    platformId: 'toutiao',
    label: '今日头条',
    shortLabel: '头条',
    group: 'secondary',
    headerName: 'X-Platform-Cookie',
    envVar: 'TOUTIAO_COOKIE',
    whenNeeded: '默认免填；仅遇到风控验证或部分视频 / 微头条详情拉取受限时备用',
    sourceDomain: 'https://www.toutiao.com',
    devtoolsPath:
      '打开 www.toutiao.com → 按 F12 → Network（网络）→ 点任一 www.toutiao.com 请求 → Request Headers → 复制整段 Cookie',
    defaultInputMode: 'raw',
    supportsFieldMode: false,
    rawPlaceholder:
      '粘贴 www.toutiao.com 完整 Cookie（推荐含 ttwid / sessionid / s_v_web_id）',
    fields: [
      {
        name: 'ttwid',
        requirement: 'recommended',
        role: '风控设备标识',
        placeholder: 'ttwid 值',
        showInFieldMode: false,
      },
      {
        name: 'sessionid',
        aliases: ['sessionid_ss'],
        requirement: 'optional',
        role: '登录会话标识（可选）',
        placeholder: 'sessionid 值',
        showInFieldMode: false,
      },
      {
        name: 's_v_web_id',
        requirement: 'optional',
        role: '网页风控标识（可选）',
        placeholder: 's_v_web_id 值',
        showInFieldMode: false,
      },
    ],
  },
  jimeng: {
    key: 'jimeng',
    tabKey: 'jimeng',
    platformId: 'jimeng',
    label: '即梦 AI',
    shortLabel: '即梦 AI',
    group: 'secondary',
    headerName: 'X-Platform-Cookie',
    envVar: 'JIMENG_COOKIE',
    whenNeeded: '默认免填；仅分享页触发风控或需登录态访问作品详情时备用',
    sourceDomain: 'https://jimeng.jianying.com',
    devtoolsPath:
      '登录 jimeng.jianying.com → 按 F12 → Network（网络）→ 点任一 jimeng.jianying.com 请求 → Request Headers → 复制整段 Cookie',
    defaultInputMode: 'raw',
    supportsFieldMode: false,
    rawPlaceholder:
      '粘贴 jimeng.jianying.com 完整 Cookie（推荐含 sessionid / ttwid）',
    fields: [
      {
        name: 'sessionid',
        aliases: ['sessionid_ss'],
        requirement: 'recommended',
        role: '登录会话标识',
        placeholder: 'sessionid 值',
        showInFieldMode: false,
      },
      {
        name: 'ttwid',
        requirement: 'recommended',
        role: '风控设备标识',
        placeholder: 'ttwid 值',
        showInFieldMode: false,
      },
    ],
  },
  twitter: {
    key: 'twitter',
    tabKey: 'twitter',
    platformId: 'twitter',
    label: 'X (Twitter)',
    shortLabel: 'X',
    group: 'primary',
    headerName: 'X-Platform-Cookie',
    envVar: 'TWITTER_COOKIE',
    whenNeeded:
      '公开单条推文默认免填即可解析高清 MP4 与原图；填入 auth_token 与 ct0（或导入 Netscape cookies.txt）后解锁年龄敏感推文、评论区回复提取、用户主页/亮点/喜欢时间线与标签高级搜索',
    sourceDomain: 'https://x.com',
    devtoolsPath:
      '登录 x.com → 按 F12 → Application（应用）→ Cookies → https://x.com → 复制 auth_token 与 ct0 的 Value，或直接用 Get cookies.txt LOCALLY 导出并导入 cookies.txt',
    defaultInputMode: 'fields',
    supportsFieldMode: true,
    rawPlaceholder:
      '粘贴 auth_token=xxx; ct0=xxx; 整段 Cookie，或直接粘贴 / 导入 Netscape 格式 cookies.txt 内容',
    fields: [
      {
        name: 'auth_token',
        requirement: 'required',
        role: 'X 登录会话主凭证',
        placeholder: '粘贴 x.com 下的 auth_token 值',
        showInFieldMode: true,
      },
      {
        name: 'ct0',
        requirement: 'required',
        role: 'GraphQL CSRF 校验令牌 (x-csrf-token)',
        placeholder: '粘贴 x.com 下的 ct0 值',
        showInFieldMode: true,
      },
    ],
  },
}

// ==================== Platform Normalization & Scope Helpers ====================

export function normalizeCookiePlatformKey(
  raw?: string | null,
): CookiePlatformKey | null {
  const key = String(raw || '')
    .trim()
    .toLowerCase()
  switch (key) {
    case 'bilibili':
    case 'bili':
    case 'b23':
    case 'bili2233':
      return 'bilibili'
    case 'douyin':
    case 'douyinhome':
    case 'douyin-home':
    case 'dy':
    case 'dyzy':
    case 'iesdouyin':
      return 'douyin'
    case 'xiaohongshu':
    case 'xhs':
    case 'xhsjx':
      return 'xiaohongshu'
    case 'rednote':
      return 'rednote'
    case 'netease':
    case 'wyy':
    case 'music163':
      return 'netease'
    case 'doubao':
    case 'doubao-video':
    case 'doubao-duihua':
      return 'doubao'
    case 'weibo':
    case 'wb':
    case 'weibo_v':
      return 'weibo'
    case 'kuaishou':
    case 'ks':
    case 'ksjx':
      return 'kuaishou'
    case 'toutiao':
      return 'toutiao'
    case 'jimeng':
    case 'jimengai':
    case 'dreamina':
      return 'jimeng'
    case 'twitter':
    case 'x':
    case 'twitter-home':
    case 'x-home':
      return 'twitter'
    default:
      return null
  }
}

export function isExplicitRedNoteUrl(raw?: string | null): boolean {
  const s = String(raw || '').trim()
  if (!s) return false
  return /(?:^|\/\/|\.)rednote\.com(?:[/:?#\s]|$)/i.test(s)
}

// ==================== Cookie Parsing, Normalization & Field Editing ====================

export interface CookiePair {
  name: string
  value: string
}

const VALID_COOKIE_KEY_RE = /^[A-Za-z0-9_.-]+$/
const BILI_TOMBSTONE_VALUES = new Set(['deleted', 'null', 'none', 'undefined'])

function stripControlChars(input: string): string {
  let out = ''
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i)
    if (code >= 0x20 && code !== 0x7f) {
      out += input[i]
    }
  }
  return out
}

/**
 * Parses Netscape HTTP Cookie File (`cookies.txt`) content into `key=value; ...` string,
 * optionally scoped to domains matching `domainFilter` (e.g. `['x.com', 'twitter.com']`).
 */
export function parseNetscapeCookieFileText(
  rawText: string,
  domainSuffixes?: readonly string[],
): string {
  const s = String(rawText || '').replace(/^\ufeff/, '').trim()
  if (!s) return ''
  const pairs: CookiePair[] = []
  const indexByName = new Map<string, number>()

  for (const rawLine of s.split(/\r?\n/)) {
    let line = rawLine.trim()
    if (!line) continue
    if (line.startsWith('#HttpOnly_')) {
      line = line.slice('#HttpOnly_'.length)
    } else if (line.startsWith('#')) {
      continue
    }
    const parts = line.split('\t')
    if (parts.length < 7) continue
    const domain = parts[0].replace(/^\.+/, '').trim().toLowerCase()
    const name = stripControlChars(parts[5]).trim()
    const value = stripControlChars(parts[6]).trim()
    if (!name || !value || !VALID_COOKIE_KEY_RE.test(name)) continue
    if (domainSuffixes && domainSuffixes.length > 0) {
      const matched = domainSuffixes.some(
        (suf) => domain === suf || domain.endsWith(`.${suf}`),
      )
      if (!matched) continue
    }
    const existingIdx = indexByName.get(name)
    if (existingIdx !== undefined) {
      pairs[existingIdx] = { name, value }
    } else {
      indexByName.set(name, pairs.length)
      pairs.push({ name, value })
    }
  }
  return serializeCookieEntries(pairs)
}

function looksLikeNetscapeCookieFile(s: string): boolean {
  if (
    s.includes('# Netscape HTTP Cookie File') ||
    s.includes('# HTTP Cookie File')
  ) {
    return true
  }
  for (const rawLine of s.split(/\r?\n/)) {
    let line = rawLine.trim()
    if (!line) continue
    if (line.startsWith('#HttpOnly_')) {
      line = line.slice('#HttpOnly_'.length)
    } else if (line.startsWith('#')) {
      continue
    }
    if (line.split('\t').length >= 7) {
      return true
    }
  }
  return false
}

/**
 * Strips accidental `Cookie:` header prefixes, outer quotes, Netscape `cookies.txt` tab rows, and HTTP-invalid CR/LF control characters.
 */
export function cleanRawCookieHeader(
  raw: string,
  domainSuffixes?: readonly string[],
): string {
  let s = String(raw || '').trim()
  if (!s) return ''
  if (looksLikeNetscapeCookieFile(s)) {
    return parseNetscapeCookieFileText(s, domainSuffixes)
  }
  // Strip accidental copied header prefix like `Cookie: SESSDATA=...`
  s = s.replace(/^cookie\s*:\s*/i, '').trim()
  // Strip wrapping matching quotes if copied from curl/JSON
  if (
    s.length >= 2 &&
    ((s.startsWith('"') && s.endsWith('"')) ||
      (s.startsWith("'") && s.endsWith("'")))
  ) {
    s = s.slice(1, -1).trim()
  }
  // Convert line breaks (e.g. multi-line copy from DevTools) into `; ` separators and drop control chars
  const lines = s
    .split(/\r?\n/)
    .map((line) => stripControlChars(line).trim())
    .filter(Boolean)
  const joined = lines.join('; ')
  return joined.replace(/;\s*;+/g, '; ').replace(/^;\s*|;\s*$/g, '').trim()
}

/**
 * Parses a raw Cookie header string into ordered deduplicated `{ name, value }` pairs.
 */
export function parseCookieEntries(rawCookie: string): CookiePair[] {
  const cleaned = cleanRawCookieHeader(rawCookie)
  if (!cleaned) return []

  const pairs: CookiePair[] = []
  const indexByName = new Map<string, number>()

  for (const segment of cleaned.split(';')) {
    const trimmed = segment.trim()
    if (!trimmed) continue
    const eqIdx = trimmed.indexOf('=')
    if (eqIdx <= 0) continue
    const name = trimmed.slice(0, eqIdx).trim()
    const value = trimmed.slice(eqIdx + 1).trim()
    if (!name || !value || !VALID_COOKIE_KEY_RE.test(name)) continue
    const existingIdx = indexByName.get(name)
    if (existingIdx !== undefined) {
      pairs[existingIdx] = { name, value }
    } else {
      indexByName.set(name, pairs.length)
      pairs.push({ name, value })
    }
  }
  return pairs
}

export function serializeCookieEntries(entries: readonly CookiePair[]): string {
  return entries
    .filter((e) => e.name && e.value)
    .map((e) => `${e.name}=${e.value}`)
    .join('; ')
}

/**
 * Extracts cookie key names (never values) from a raw Cookie string.
 */
export function extractCookieKeyNames(rawCookie: string): string[] {
  return parseCookieEntries(rawCookie).map((e) => e.name)
}

function matchesFieldSpecName(
  entryName: string,
  targetName: string,
  aliases?: readonly string[],
  caseInsensitive = false,
): boolean {
  const candidates = aliases ? [targetName, ...aliases] : [targetName]
  if (caseInsensitive) {
    const lower = entryName.toLowerCase()
    return candidates.some((c) => c.toLowerCase() === lower)
  }
  return candidates.includes(entryName)
}

/**
 * Reads a specific field value from a platform Cookie string (or bare value if `acceptsBareValueField` matches).
 */
export function getCookieFieldValue(
  rawCookie: string,
  field: Pick<PlatformCookieFieldSpec, 'name' | 'aliases' | 'caseInsensitive'>,
  acceptsBareValueField?: string,
): string {
  const cleaned = cleanRawCookieHeader(rawCookie)
  if (!cleaned) return ''
  const entries = parseCookieEntries(cleaned)
  const hit = entries.find((e) =>
    matchesFieldSpecName(
      e.name,
      field.name,
      field.aliases,
      field.caseInsensitive,
    ),
  )
  if (hit) return hit.value

  if (
    acceptsBareValueField &&
    acceptsBareValueField === field.name &&
    entries.length === 0 &&
    !cleaned.includes('=') &&
    !cleaned.includes(';')
  ) {
    return cleaned
  }
  return ''
}

export interface SetCookieFieldResult {
  cookie: string
  /** Non-empty when user pasted a full multi-key `Cookie:` string into a single field and we auto-parsed it. */
  autoExtractedKeys: string[]
}

/**
 * Updates a single guided field inside a platform Cookie string while preserving any other existing cookies.
 * Also handles common copy-paste habits:
 * - Pasting a full `Cookie: a=1; b=2` string into a single field auto-extracts all pairs.
 * - Pasting `SESSDATA=xxx` into the `SESSDATA` box automatically strips the duplicate `SESSDATA=` prefix.
 */
export function setCookieFieldValue(
  rawCookie: string,
  field: Pick<PlatformCookieFieldSpec, 'name' | 'aliases' | 'caseInsensitive'>,
  nextRawInput: string,
): SetCookieFieldResult {
  const existingEntries = parseCookieEntries(rawCookie)
  const trimmedInput = stripControlChars(String(nextRawInput || '')).trim()

  // 1. Detect accidental full Cookie string paste into a single field
  const looksLikeCookieHeader =
    /^cookie\s*:/i.test(trimmedInput) ||
    looksLikeNetscapeCookieFile(trimmedInput) ||
    (trimmedInput.includes(';') && trimmedInput.includes('='))
  if (looksLikeCookieHeader) {
    const pastedEntries = parseCookieEntries(trimmedInput)
    if (pastedEntries.length > 0) {
      const merged = [...existingEntries]
      for (const pe of pastedEntries) {
        const idx = merged.findIndex((m) =>
          field.caseInsensitive && pe.name.toLowerCase() === field.name.toLowerCase()
            ? m.name.toLowerCase() === pe.name.toLowerCase()
            : m.name === pe.name,
        )
        if (idx >= 0) {
          merged[idx] = pe
        } else {
          merged.push(pe)
        }
      }
      return {
        cookie: serializeCookieEntries(merged),
        autoExtractedKeys: pastedEntries.map((e) => e.name),
      }
    }
  }

  // 2. Strip duplicate `FIELD=` prefix if user pasted `SESSDATA=abc` or `sessionid_ss=abc` into the field box
  let cleanValue = trimmedInput
  const prefixCandidates = field.aliases
    ? [field.name, ...field.aliases]
    : [field.name]
  let chosenName = field.name
  for (const cand of prefixCandidates) {
    const eqPos = cleanValue.indexOf('=')
    if (eqPos > 0) {
      const prefixKey = cleanValue.slice(0, eqPos).trim()
      const matched = field.caseInsensitive
        ? prefixKey.toLowerCase() === cand.toLowerCase()
        : prefixKey === cand
      if (matched) {
        chosenName = cand
        cleanValue = cleanValue.slice(eqPos + 1).trim()
        break
      }
    }
  }
  // Drop trailing semicolon if copied with one
  cleanValue = cleanValue.replace(/;+$/, '').trim()

  // 3. Preserve alias name if user previously had e.g. `sessionid_ss` and edited its value directly
  const existingIdx = existingEntries.findIndex((e) =>
    matchesFieldSpecName(
      e.name,
      field.name,
      field.aliases,
      field.caseInsensitive,
    ),
  )

  const nextEntries = [...existingEntries]
  if (!cleanValue) {
    // Remove matching field and any aliases when cleared
    const filtered = nextEntries.filter(
      (e) =>
        !matchesFieldSpecName(
          e.name,
          field.name,
          field.aliases,
          field.caseInsensitive,
        ),
    )
    return {
      cookie: serializeCookieEntries(filtered),
      autoExtractedKeys: [],
    }
  }

  if (existingIdx >= 0) {
    nextEntries[existingIdx] = {
      name:
        chosenName !== field.name
          ? chosenName
          : existingEntries[existingIdx].name,
      value: cleanValue,
    }
  } else {
    nextEntries.push({ name: chosenName, value: cleanValue })
  }

  return {
    cookie: serializeCookieEntries(nextEntries),
    autoExtractedKeys: [],
  }
}

/**
 * Normalizes a platform Cookie string for storage/transmission.
 * For NetEase, preserves bare `MUSIC_U` token as canonical `MUSIC_U=<val>` so parsing/inspection stays uniform.
 */
export const NETSCAPE_DOMAIN_FILTERS: Partial<
  Record<CookiePlatformKey, readonly string[]>
> = {
  twitter: ['x.com', 'twitter.com'],
  bilibili: ['bilibili.com'],
  douyin: ['douyin.com', 'iesdouyin.com'],
  xiaohongshu: ['xiaohongshu.com'],
  rednote: ['rednote.com'],
  netease: ['music.163.com', '163.com'],
  doubao: ['doubao.com'],
  weibo: ['weibo.com', 'weibo.cn'],
  kuaishou: ['kuaishou.com'],
  toutiao: ['toutiao.com'],
  jimeng: ['jianying.com', 'jimeng.com'],
}

export function normalizePlatformCookieForStorage(
  platform: CookiePlatformKey,
  rawCookie: string,
): string {
  const cleaned = cleanRawCookieHeader(
    rawCookie,
    NETSCAPE_DOMAIN_FILTERS[platform],
  )
  if (!cleaned) return ''
  const guide = PLATFORM_COOKIE_GUIDES[platform]
  if (
    guide.acceptsBareValueField &&
    !cleaned.includes('=') &&
    !cleaned.includes(';')
  ) {
    return `${guide.acceptsBareValueField}=${cleaned}`
  }
  return cleaned
}

// ==================== Real-Time Per-Platform Validation ====================

export interface CookieValidationResult {
  status: 'empty' | 'ok' | 'warning'
  keyNames: string[]
  matchedFields: string[]
  missingRequired: string[]
  warnings: string[]
  summary: string
}

const CROSS_PLATFORM_SIGNATURES: ReadonlyArray<{
  key: string
  platform: CookiePlatformKey
  label: string
}> = [
  { key: 'SESSDATA', platform: 'bilibili', label: '哔哩哔哩' },
  { key: 'bili_jct', platform: 'bilibili', label: '哔哩哔哩' },
  { key: 'MUSIC_U', platform: 'netease', label: '网易云音乐' },
  { key: 'web_session', platform: 'xiaohongshu', label: '小红书 / RedNote' },
  { key: 'SUB', platform: 'weibo', label: '微博' },
  { key: 'kuaishou.server.web_st', platform: 'kuaishou', label: '快手' },
  { key: 'auth_token', platform: 'twitter', label: 'X (Twitter)' },
  { key: 'ct0', platform: 'twitter', label: 'X (Twitter)' },
]

function detectCrossPlatformMistake(
  targetPlatform: CookiePlatformKey,
  entries: readonly CookiePair[],
): string | null {
  for (const sig of CROSS_PLATFORM_SIGNATURES) {
    if (sig.platform === targetPlatform) continue
    // xiaohongshu and rednote share the same cookie schema (`web_session` + `a1`)
    if (
      (targetPlatform === 'xiaohongshu' || targetPlatform === 'rednote') &&
      sig.platform === 'xiaohongshu'
    ) {
      continue
    }
    const found = entries.find(
      (e) => e.name.toLowerCase() === sig.key.toLowerCase(),
    )
    if (found) {
      return `检测到疑似「${sig.label}」的字段 ${found.name}，请确认是否粘贴到了正确的平台`
    }
  }
  return null
}

/**
 * Validates a platform's Cookie string against the exact fields checked by the Go backend parser.
 */
export function validatePlatformCookie(
  platform: CookiePlatformKey,
  rawCookie: string,
): CookieValidationResult {
  const cleaned = cleanRawCookieHeader(
    rawCookie,
    NETSCAPE_DOMAIN_FILTERS[platform],
  )
  if (!cleaned) {
    return {
      status: 'empty',
      keyNames: [],
      matchedFields: [],
      missingRequired: [],
      warnings: [],
      summary: '',
    }
  }

  const guide = PLATFORM_COOKIE_GUIDES[platform]
  const entries = parseCookieEntries(cleaned)

  // Bare value support (e.g., NetEase bare MUSIC_U value)
  const isBareToken =
    entries.length === 0 && !cleaned.includes('=') && !cleaned.includes(';')
  if (isBareToken && guide.acceptsBareValueField) {
    return {
      status: 'ok',
      keyNames: [guide.acceptsBareValueField],
      matchedFields: [guide.acceptsBareValueField],
      missingRequired: [],
      warnings: [],
      summary: `已识别 ${guide.acceptsBareValueField} 纯值，保存后将自动以 ${guide.acceptsBareValueField}=... 格式发送`,
    }
  }

  const keyNames = entries.map((e) => e.name)
  const matchedFields: string[] = []
  const missingRequired: string[] = []
  const warnings: string[] = []

  if (entries.length === 0) {
    warnings.push(
      '未识别到合法的 `键=值` Cookie 格式；若你只复制了单个字段的值，建议切换到「按字段填写」模式直接粘贴',
    )
    return {
      status: 'warning',
      keyNames: [],
      matchedFields: [],
      missingRequired: guide.fields
        .filter((f) => f.requirement === 'required')
        .map((f) => f.name),
      warnings,
      summary: warnings[0],
    }
  }

  for (const field of guide.fields) {
    const match = entries.find((e) =>
      matchesFieldSpecName(
        e.name,
        field.name,
        field.aliases,
        field.caseInsensitive,
      ),
    )
    if (match) {
      matchedFields.push(field.name)
    } else if (field.requirement === 'required') {
      missingRequired.push(field.name)
    }
  }

  // Platform-specific semantic checks matching Go parsers
  if (platform === 'bilibili') {
    const sess = entries.find((e) => e.name.toLowerCase() === 'sessdata')
    if (!sess) {
      warnings.push(
        '未检测到核心字段 SESSDATA（仅含 buvid3 / sid 等访客 Cookie 无法解锁 1080P+ / 4K 登录态）',
      )
    } else if (BILI_TOMBSTONE_VALUES.has(sess.value.toLowerCase())) {
      warnings.push('SESSDATA 为失效占位值，请重新登录 B 站后复制有效的 SESSDATA')
    }
  } else if (platform === 'douyin') {
    const hasSession = entries.some(
      (e) => e.name === 'sessionid' || e.name === 'sessionid_ss',
    )
    if (!hasSession) {
      warnings.push(
        '未检测到 sessionid 或 sessionid_ss（仅有 ttwid 等访客字段无法通过抖音主页采集与评论登录校验）',
      )
    }
  } else if (platform === 'xiaohongshu' || platform === 'rednote') {
    const ws = entries.find((e) => e.name === 'web_session')
    const a1 = entries.find((e) => e.name === 'a1')
    if (!ws) {
      warnings.push('未检测到核心字段 web_session')
    } else if (ws.value.startsWith('0300')) {
      warnings.push(
        '检测到 web_session 以 0300 开头，通常为未登录访客态；请在网页端登录后重新获取（登录态通常以 0400 开头）',
      )
    }
    if (!a1) {
      warnings.push('缺少配对字段 a1，建议从同一浏览器会话同时复制 a1 以降低风控')
    }
  } else if (platform === 'netease') {
    const musicU = entries.find((e) => e.name === 'MUSIC_U')
    if (!musicU) {
      warnings.push('未检测到核心字段 MUSIC_U，缺少该字段无法解锁黑胶 VIP 完整无损音质')
    }
  } else if (platform === 'weibo') {
    const sub = entries.find((e) => e.name === 'SUB')
    if (!sub) {
      warnings.push('未检测到微博核心身份字段 SUB')
    }
  } else if (platform === 'twitter') {
    const hasAuth = entries.some((e) => e.name === 'auth_token')
    const hasCt0 = entries.some((e) => e.name === 'ct0')
    if (!hasAuth) {
      warnings.push('缺少核心字段 auth_token（请在已登录的 x.com 页面复制或导入 cookies.txt）')
    }
    if (!hasCt0) {
      warnings.push('缺少配对 CSRF 字段 ct0（X GraphQL 接口须同时校验 auth_token 与 ct0）')
    }
  }

  // Cross-platform paste mistake hint when required keys are missing (or non-required fallback platforms)
  if (missingRequired.length > 0 || !guide.fields.some((f) => f.requirement === 'required')) {
    const crossHint = detectCrossPlatformMistake(platform, entries)
    if (crossHint) {
      warnings.push(crossHint)
    }
  }

  if (warnings.length > 0) {
    return {
      status: 'warning',
      keyNames,
      matchedFields,
      missingRequired,
      warnings,
      summary: warnings[0],
    }
  }

  const matchedText =
    matchedFields.length > 0
      ? `已就绪：已识别 ${matchedFields.join('、')}`
      : `已识别 ${keyNames.length} 个 Cookie 字段`

  return {
    status: 'ok',
    keyNames,
    matchedFields,
    missingRequired: [],
    warnings: [],
    summary: matchedText,
  }
}

// ==================== Legacy Session Migration & Summary Helpers ====================

/**
 * Attempts to infer which platform a legacy single-box `platformCookie` belonged to
 * when upgrading existing `sessionStorage` data to per-platform storage.
 */
export function inferLegacyPlatformFromCookie(
  rawCookie: string,
): CookiePlatformKey | null {
  const entries = parseCookieEntries(rawCookie)
  if (entries.length === 0) return null
  const names = new Set(entries.map((e) => e.name))
  const lowerNames = new Set(entries.map((e) => e.name.toLowerCase()))

  if (lowerNames.has('sessdata') || lowerNames.has('bili_jct')) {
    return 'bilibili'
  }
  if (names.has('MUSIC_U')) {
    return 'netease'
  }
  if (names.has('web_session') || names.has('a1')) {
    return 'xiaohongshu'
  }
  if (names.has('SUB') || names.has('SUBP')) {
    return 'weibo'
  }
  if (
    names.has('kuaishou.server.web_st') ||
    names.has('kuaishou.server.web_ph') ||
    (names.has('did') && names.has('kpf'))
  ) {
    return 'kuaishou'
  }
  if (names.has('auth_token') && names.has('ct0')) {
    return 'twitter'
  }
  if (names.has('sessionid') || names.has('sessionid_ss')) {
    return 'douyin'
  }
  return null
}

/**
 * Counts how many independent credential slots (API Key + each configured platform Cookie/Token) are active.
 */
export function getConfiguredCredentialPlatforms(
  creds: SessionCredentials,
): CookiePlatformKey[] {
  const out: CookiePlatformKey[] = []
  for (const key of COOKIE_PLATFORM_KEYS) {
    const val = creds.platformCookies?.[key]
    if (typeof val === 'string' && val.trim()) {
      out.push(key)
    } else if (key === 'doubao' && creds.tokenSupplement?.trim()) {
      out.push(key)
    }
  }
  return out
}

export function cleanPlatformCookieMap(
  rawMap?: PlatformCookieMap | null,
): PlatformCookieMap {
  const out: PlatformCookieMap = {}
  if (!rawMap || typeof rawMap !== 'object') return out
  for (const key of COOKIE_PLATFORM_KEYS) {
    const rawVal = rawMap[key]
    if (typeof rawVal === 'string') {
      const normalized = normalizePlatformCookieForStorage(key, rawVal)
      if (normalized) {
        out[key] = normalized
      }
    }
  }
  return out
}

export function arePlatformCookieMapsEqual(
  a?: PlatformCookieMap | null,
  b?: PlatformCookieMap | null,
): boolean {
  for (const key of COOKIE_PLATFORM_KEYS) {
    const av = String(a?.[key] || '').trim()
    const bv = String(b?.[key] || '').trim()
    if (av !== bv) return false
  }
  return true
}

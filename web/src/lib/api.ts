// Unified API client & sessionStorage-only credential store for the OmniClip Go backend.
// SECURITY BOUNDARY: Credentials (`X-API-Key`, `X-Platform-Cookie`, `X-Rednote-Cookie`,
// `X-Tt-Token-Supplement`) are strictly stored in `sessionStorage` and NEVER persisted in `localStorage`.

import {
  cleanPlatformCookieMap,
  COOKIE_PLATFORM_KEYS,
  inferLegacyPlatformFromCookie,
  isExplicitRedNoteUrl,
  normalizeCookiePlatformKey,
  normalizePlatformCookieForStorage,
} from './platform-cookies'
import { detectPlatformHint, isQRAuthPlatform, QR_AUTH_PLATFORMS } from './platforms'
import type {
  ApiEnvelope,
  ApiResult,
  AuthSessionInfo,
  BatchExtractData,
  BatchParseData,
  BatchParseItemResult,
  BilibiliDownloadConfig,
  BilibiliDownloadCreateData,
  BilibiliDownloadDeleteData,
  BilibiliDownloadListData,
  BilibiliDownloadTask,
  CookiePlatformKey,
  CreateBilibiliDownloadPayload,
  DouyinHomePagination,
  DouyinHomeRequestParams,
  HealthzInfo,
  MediaData,
  PlatformCookieMap,
  PlatformId,
  PlatformsDiscoveryData,
  ProxyUrlOptions,
  QRAuthPlatform,
  QRCodeCreateData,
  QRCodeStatusData,
  RootServiceInfo,
  SessionCredentials,
  TwitterTimelineRequestParams,
} from './types'

const SESSION_STORAGE_KEY = 'sv_studio_session_creds_v1'

export const BATCH_CHUNK_SIZE = 10
export const MAX_BATCH_EXTRACT_ITEMS = 50
export const MAX_BATCH_DOWNLOAD_URLS = 50

export const EMPTY_CREDENTIALS: SessionCredentials = Object.freeze({
  apiKey: '',
  platformCookies: Object.freeze({}),
  tokenSupplement: '',
})

type UnauthorizedListener = (message: string) => void
type CredentialsListener = (creds: SessionCredentials) => void

const unauthorizedListeners = new Set<UnauthorizedListener>()
const credentialsListeners = new Set<CredentialsListener>()

export function onUnauthorized(listener: UnauthorizedListener): () => void {
  unauthorizedListeners.add(listener)
  return () => {
    unauthorizedListeners.delete(listener)
  }
}

export function onCredentialsChange(listener: CredentialsListener): () => void {
  credentialsListeners.add(listener)
  return () => {
    credentialsListeners.delete(listener)
  }
}

function notifyUnauthorized(msg: string) {
  for (const fn of unauthorizedListeners) {
    try {
      fn(msg)
    } catch {
      // ignore listener errors
    }
  }
}

function notifyCredentialsChange(creds: SessionCredentials) {
  for (const fn of credentialsListeners) {
    try {
      fn(creds)
    } catch {
      // ignore listener errors
    }
  }
}

// ==================== sessionStorage-Only Credential Store ====================

interface LegacyStoredCredentials extends Partial<SessionCredentials> {
  platformCookie?: string
  rednoteCookie?: string
}

export function loadCredentials(): SessionCredentials {
  try {
    const raw = sessionStorage.getItem(SESSION_STORAGE_KEY)
    if (!raw) {
      return { apiKey: '', platformCookies: {}, tokenSupplement: '' }
    }
    const parsed = JSON.parse(raw) as LegacyStoredCredentials | null
    if (!parsed || typeof parsed !== 'object') {
      return { apiKey: '', platformCookies: {}, tokenSupplement: '' }
    }

    const platformCookies: PlatformCookieMap = cleanPlatformCookieMap(
      parsed.platformCookies,
    )

    // Seamless migration from legacy v1 single-box fields (`rednoteCookie` / `platformCookie`)
    if (
      typeof parsed.rednoteCookie === 'string' &&
      parsed.rednoteCookie.trim() &&
      !platformCookies.rednote
    ) {
      const norm = normalizePlatformCookieForStorage(
        'rednote',
        parsed.rednoteCookie,
      )
      if (norm) platformCookies.rednote = norm
    }
    if (
      typeof parsed.platformCookie === 'string' &&
      parsed.platformCookie.trim()
    ) {
      const inferred = inferLegacyPlatformFromCookie(parsed.platformCookie)
      if (inferred && !platformCookies[inferred]) {
        const norm = normalizePlatformCookieForStorage(
          inferred,
          parsed.platformCookie,
        )
        if (norm) platformCookies[inferred] = norm
      }
    }

    return {
      apiKey: typeof parsed.apiKey === 'string' ? parsed.apiKey.trim() : '',
      platformCookies,
      tokenSupplement:
        typeof parsed.tokenSupplement === 'string'
          ? parsed.tokenSupplement.trim()
          : '',
    }
  } catch {
    return { apiKey: '', platformCookies: {}, tokenSupplement: '' }
  }
}

export function saveCredentials(
  creds: Partial<SessionCredentials>,
): SessionCredentials {
  const clean: SessionCredentials = {
    apiKey: String(creds.apiKey || '').trim(),
    platformCookies: cleanPlatformCookieMap(creds.platformCookies),
    tokenSupplement: String(creds.tokenSupplement || '').trim(),
  }
  try {
    sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(clean))
  } catch {
    // ignore private mode quota issues
  }
  notifyCredentialsChange(clean)
  return clean
}

export function clearCredentials(): SessionCredentials {
  try {
    sessionStorage.removeItem(SESSION_STORAGE_KEY)
  } catch {
    // ignore
  }
  const clean: SessionCredentials = {
    apiKey: '',
    platformCookies: {},
    tokenSupplement: '',
  }
  notifyCredentialsChange(clean)
  return clean
}

export function clearStoredApiKey(): SessionCredentials {
  const current = loadCredentials()
  if (!current.apiKey) {
    return current
  }
  return saveCredentials({
    ...current,
    apiKey: '',
  })
}

export function hasConfiguredCredentials(
  creds: SessionCredentials = loadCredentials(),
): boolean {
  if (creds.apiKey || creds.tokenSupplement) return true
  const map = creds.platformCookies
  if (!map) return false
  return COOKIE_PLATFORM_KEYS.some((k) => Boolean(map[k] && map[k].trim()))
}

// ==================== Anti-Hotlink Proxy & Media URL Builders ====================

export function isSafeHttpUrl(rawUrl?: string | null): rawUrl is string {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false
  try {
    const u = new URL(rawUrl.trim())
    return u.protocol === 'http:' || u.protocol === 'https:'
  } catch {
    return false
  }
}

export function encodeBase64UrlUTF8(str: string): string {
  const bytes = new TextEncoder().encode(str)
  let binary = ''
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/**
 * Builds a same-origin `/api/v1/proxy` streaming URL for CSP-compliant (`img-src 'self'`,
 * `media-src 'self'`), anti-403 playback, image preview, or attachment download.
 */
export function buildProxyUrl(
  targetUrl?: string | null,
  options: ProxyUrlOptions = {},
): string {
  if (!isSafeHttpUrl(targetUrl)) return ''
  const params = new URLSearchParams()
  params.set('proxyurl', encodeBase64UrlUTF8(targetUrl.trim()))
  if (isSafeHttpUrl(options.audioUrl)) {
    params.set('audioproxyurl', encodeBase64UrlUTF8(options.audioUrl.trim()))
  }
  if (options.platform && options.platform !== 'auto') {
    params.set('type', options.platform)
  } else {
    params.set('type', 'auto')
  }
  if (options.mediaType) {
    params.set('mediatype', options.mediaType)
  }
  if (options.download) {
    params.set('dl', '1')
    if (typeof options.filename === 'string' && options.filename.trim()) {
      params.set('filename', options.filename.trim())
    }
  }
  // Native <img>/<video>/<audio> elements cannot attach custom X-API-Key headers;
  // append ?key= only for same-origin proxy requests when an API key is active in sessionStorage.
  const creds = loadCredentials()
  if (creds.apiKey) {
    params.set('key', creds.apiKey)
  }
  return `/api/v1/proxy?${params.toString()}`
}

export function buildAuthImageUrl(
  platform: QRAuthPlatform | string,
  sessionId: string,
): string {
  const params = new URLSearchParams()
  params.set('session_id', sessionId)
  params.set('_t', String(Date.now()))
  const creds = loadCredentials()
  if (creds.apiKey) {
    params.set('key', creds.apiKey)
  }
  return `/api/v1/auth/${encodeURIComponent(platform)}/qrcode/image?${params.toString()}`
}

export function buildBilibiliDownloadFileUrl(
  id: string,
  assetName = '',
): string {
  const params = new URLSearchParams()
  if (typeof assetName === 'string' && assetName.trim()) {
    params.set('asset', assetName.trim())
  }
  const creds = loadCredentials()
  if (creds.apiKey) {
    params.set('key', creds.apiKey)
  }
  const qs = params.toString()
  const base = `/api/v1/bilibili/downloads/${encodeURIComponent(id)}/file`
  return qs ? `${base}?${qs}` : base
}

/**
 * Triggers staggered browser downloads for same-origin proxy hrefs so browsers do not drop rapid multi-file downloads.
 */
export function triggerStaggeredDownloads(
  urls: string[],
  intervalMs = 280,
): void {
  urls.forEach((href, idx) => {
    setTimeout(() => {
      const a = document.createElement('a')
      a.href = href
      a.download = ''
      a.rel = 'noopener'
      document.body.appendChild(a)
      a.click()
      a.remove()
    }, idx * intervalMs)
  })
}

export function collectDirectUrlsFromMedia(
  media?: Partial<MediaData> | null,
): string[] {
  if (!media || typeof media !== 'object') return []
  const urls: string[] = []
  if (isSafeHttpUrl(media.url)) urls.push(media.url)
  if (Array.isArray(media.images)) {
    for (const img of media.images) {
      if (isSafeHttpUrl(img)) urls.push(img)
    }
  }
  if (Array.isArray(media.live_photo)) {
    for (const lp of media.live_photo) {
      if (lp && isSafeHttpUrl(lp.image)) urls.push(lp.image)
      if (lp && isSafeHttpUrl(lp.video)) urls.push(lp.video)
    }
  }
  return urls
}

/**
 * Deterministically pauses and clears active `<video>` and `<audio>` streams within `root`
 * so `/api/v1/proxy` streaming connections close immediately when tabs or modals close.
 */
export function disposeMediaWithin(root?: ParentNode | HTMLElement | null): void {
  if (!root || typeof root.querySelectorAll !== 'function') return
  const mediaElements = new Set<HTMLMediaElement>()
  if (root instanceof HTMLMediaElement) {
    mediaElements.add(root)
  }
  root.querySelectorAll('video, audio').forEach((el) => {
    if (el instanceof HTMLMediaElement) {
      mediaElements.add(el)
    }
  })

  for (const el of mediaElements) {
    try {
      el.pause()
    } catch {
      // ignore
    }
    try {
      if ('srcObject' in el && el.srcObject) {
        el.srcObject = null
      }
    } catch {
      // ignore
    }
    el.querySelectorAll('source').forEach((src) => src.remove())
    el.removeAttribute('src')
    try {
      el.load()
    } catch {
      // ignore
    }
  }
}

// ==================== Core HTTP Client ====================

export interface ApiRequestOptions {
  method?: 'GET' | 'HEAD' | 'POST' | 'DELETE' | string
  headers?: HeadersInit
  query?: Record<string, string | number | boolean | null | undefined>
  body?: unknown
  includePlatformCreds?: boolean
  /** Explicit target platform for strictly isolated per-platform cookie injection. */
  credentialPlatform?: CookiePlatformKey | PlatformId | 'auto' | string | null
  /** Optional target URL / input text used to resolve platform & rednote TLD isolation. */
  credentialUrl?: string | null
  /** Overrides sessionStorage apiKey for explicit verification without mutating stored credentials. */
  overrideApiKey?: string | null
  /** Suppresses global unauthorized listeners (used during controlled bootstrap / candidate key verification). */
  suppressUnauthorizedEvent?: boolean
  signal?: AbortSignal
}

function extractBodyCandidateText(body: unknown): {
  candidateText: string
  hasInitialState: boolean
  hasShareId: boolean
} {
  if (!body || typeof body !== 'object') {
    return { candidateText: '', hasInitialState: false, hasShareId: false }
  }
  const rec = body as Record<string, unknown>
  const parts: string[] = []
  for (const key of ['url', 'text', 'id', 'screen_name', 'query']) {
    if (typeof rec[key] === 'string' && rec[key].trim()) {
      parts.push(rec[key].trim())
    }
  }
  if (Array.isArray(rec.urls)) {
    for (const item of rec.urls) {
      if (typeof item === 'string' && item.trim()) {
        parts.push(item.trim())
        break
      }
    }
  }
  const hasInitialState =
    typeof rec.initial_state === 'string'
      ? rec.initial_state.trim().length > 0
      : Boolean(rec.initial_state && typeof rec.initial_state === 'object')
  const hasShareId =
    typeof rec.share_id === 'string' && rec.share_id.trim().length > 0
  return {
    candidateText: parts.join(' '),
    hasInitialState,
    hasShareId,
  }
}

function inferPlatformFromPath(path: string): CookiePlatformKey | null {
  const cleanPath = path.split('?')[0] || ''
  if (cleanPath.startsWith('/api/v1/bilibili/downloads')) {
    return 'bilibili'
  }
  const parseMatch = /^\/api\/v1\/parse\/([^/]+)$/i.exec(cleanPath)
  if (parseMatch && parseMatch[1]) {
    let seg = parseMatch[1]
    try {
      seg = decodeURIComponent(seg)
    } catch {
      // keep raw segment
    }
    if (seg.toLowerCase() !== 'batch') {
      return normalizeCookiePlatformKey(seg)
    }
  }
  return null
}

/**
 * Resolves strictly platform-scoped credential headers for an outbound API call so
 * one platform's Cookie NEVER leaks into requests targeting a different platform or TLD.
 */
export function resolveScopedCredentialHeaders(
  path: string,
  options: Pick<
    ApiRequestOptions,
    'body' | 'credentialPlatform' | 'credentialUrl'
  >,
  creds: SessionCredentials,
): Record<string, string> {
  const bodyInfo = extractBodyCandidateText(options.body)
  const candidateText = [options.credentialUrl || '', bodyInfo.candidateText]
    .filter(Boolean)
    .join(' ')

  let target: CookiePlatformKey | null = null
  if (options.credentialPlatform && options.credentialPlatform !== 'auto') {
    target = normalizeCookiePlatformKey(options.credentialPlatform)
  }
  if (!target) {
    target = inferPlatformFromPath(path)
  }
  if (!target && candidateText) {
    target = normalizeCookiePlatformKey(detectPlatformHint(candidateText))
  }
  if (!target && bodyInfo.hasInitialState) {
    target = 'xiaohongshu'
  }
  if (!target && bodyInfo.hasShareId) {
    target = 'doubao'
  }

  if (!target) {
    return {}
  }

  const out: Record<string, string> = {}
  const cookies = creds.platformCookies || {}

  if (
    target === 'rednote' ||
    (target === 'xiaohongshu' && isExplicitRedNoteUrl(candidateText))
  ) {
    // Strictly isolate rednote.com from domestic xiaohongshu.com cookies
    if (cookies.rednote) {
      out['X-Rednote-Cookie'] = cookies.rednote
    }
    return out
  }

  if (target === 'xiaohongshu') {
    if (cookies.xiaohongshu) {
      out['X-Platform-Cookie'] = cookies.xiaohongshu
    }
    // Short links (xhslink.com/cn) may redirect to rednote.com; backend url_cookie.go strictly isolates both scopes
    if (cookies.rednote) {
      out['X-Rednote-Cookie'] = cookies.rednote
    }
    return out
  }

  if (target === 'doubao') {
    if (cookies.doubao) {
      out['X-Platform-Cookie'] = cookies.doubao
    }
    if (creds.tokenSupplement) {
      out['X-Tt-Token-Supplement'] = creds.tokenSupplement
    }
    return out
  }

  const platCookie = cookies[target]
  if (platCookie) {
    out['X-Platform-Cookie'] = platCookie
  }
  return out
}

/**
 * Executes an HTTP request against the OmniClip Go 3.0 REST API and validates both transport
 * and business `code === 200`.
 */
export async function apiRequest<T = unknown>(
  path: string,
  options: ApiRequestOptions = {},
): Promise<ApiResult<T>> {
  const method = (options.method || 'GET').toUpperCase()
  const creds = loadCredentials()
  const headers = new Headers(options.headers || {})

  const effectiveApiKey =
    options.overrideApiKey !== undefined
      ? String(options.overrideApiKey || '').trim()
      : creds.apiKey
  if (effectiveApiKey) {
    headers.set('X-API-Key', effectiveApiKey)
  }
  if (options.includePlatformCreds !== false) {
    const scopedHeaders = resolveScopedCredentialHeaders(path, options, creds)
    for (const [k, v] of Object.entries(scopedHeaders)) {
      if (v) {
        headers.set(k, v)
      }
    }
  }

  let url = path
  if (options.query && typeof options.query === 'object') {
    const qs = new URLSearchParams()
    for (const [k, v] of Object.entries(options.query)) {
      if (v !== undefined && v !== null && String(v) !== '') {
        qs.set(k, String(v))
      }
    }
    const qStr = qs.toString()
    if (qStr) {
      url += (url.includes('?') ? '&' : '?') + qStr
    }
  }

  let fetchBody: string | undefined
  if (options.body !== undefined && method !== 'GET' && method !== 'HEAD') {
    headers.set('Content-Type', 'application/json')
    fetchBody = JSON.stringify(options.body)
  }

  headers.set('Accept', 'application/json')

  const resp = await fetch(url, {
    method,
    headers,
    body: fetchBody,
    signal: options.signal,
  })

  const text = await resp.text()
  let payload: ApiEnvelope<T> | null = null
  try {
    payload = text ? (JSON.parse(text) as ApiEnvelope<T>) : null
  } catch {
    throw new Error(`服务端返回非 JSON 响应 (HTTP ${resp.status})`)
  }

  if (!payload || typeof payload !== 'object') {
    throw new Error(`服务端响应为空 (HTTP ${resp.status})`)
  }

  const isServerApiKeyUnauthorized =
    resp.status === 401 ||
    (payload.code === 401 &&
      (path.startsWith('/api/v1/platforms') ||
        payload.msg === '访问密钥缺失或无效' ||
        String(payload.msg || '').startsWith('禁止跨站访问认证接口')))

  if (isServerApiKeyUnauthorized && !options.suppressUnauthorizedEvent) {
    notifyUnauthorized(payload.msg || '访问密钥缺失或无效')
  }

  return {
    ok: payload.code === 200,
    httpStatus: resp.status,
    code: payload.code ?? resp.status,
    msg: payload.msg || '',
    data: payload.data,
    raw: payload,
    isServerApiKeyUnauthorized,
  }
}

// ==================== Service Root, Health & Platform Discovery ====================

export function getRootServiceInfo(signal?: AbortSignal) {
  return apiRequest<RootServiceInfo>('/', {
    method: 'GET',
    includePlatformCreds: false,
    signal,
  })
}

export function getHealthz(signal?: AbortSignal) {
  return apiRequest<HealthzInfo>('/healthz', {
    method: 'GET',
    includePlatformCreds: false,
    signal,
  })
}

export function getPlatforms(signal?: AbortSignal) {
  return apiRequest<PlatformsDiscoveryData>('/api/v1/platforms', {
    method: 'GET',
    includePlatformCreds: false,
    signal,
  })
}

export function probeServerAccess(signal?: AbortSignal) {
  return apiRequest<PlatformsDiscoveryData>('/api/v1/platforms', {
    method: 'GET',
    includePlatformCreds: false,
    suppressUnauthorizedEvent: true,
    signal,
  })
}

export function verifyApiKeyWithServer(
  candidateKey: string,
  signal?: AbortSignal,
) {
  return apiRequest<PlatformsDiscoveryData>('/api/v1/platforms', {
    method: 'GET',
    includePlatformCreds: false,
    overrideApiKey: candidateKey.trim(),
    suppressUnauthorizedEvent: true,
    signal,
  })
}

// ==================== Single Work Parse ====================

export function parseSingleWork<T = MediaData | MediaData[]>(
  endpoint: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
) {
  return apiRequest<T>(endpoint, {
    method: 'POST',
    body,
    signal,
  })
}

export function parseAuto(
  body: Record<string, unknown>,
  signal?: AbortSignal,
) {
  return apiRequest<MediaData>('/api/v1/parse', {
    method: 'POST',
    body,
    signal,
  })
}

export function parseByPlatform<T = MediaData>(
  platform: PlatformId | string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
) {
  return apiRequest<T>(`/api/v1/parse/${encodeURIComponent(platform)}`, {
    method: 'POST',
    body,
    signal,
  })
}

export interface BilibiliParseParams {
  url?: string
  id?: string
  p?: number | string
  pn?: number | string
  ps?: number | string
  quality?: string
  codec?: string
  format?: string
}

/**
 * Parses a Bilibili video, multi-P, bangumi (`ep`/`ss`/`md`), course, favorites (`ml`),
 * collection, or UP space via `POST /api/v1/parse/bilibili` (parse-only; never enqueues downloads).
 */
export function parseBilibili(
  params: BilibiliParseParams | Record<string, unknown>,
  signal?: AbortSignal,
) {
  return apiRequest<MediaData>('/api/v1/parse/bilibili', {
    method: 'POST',
    body: params,
    signal,
  })
}

// ==================== URL Pre-Extraction & Chunked Batch Parse ====================

/**
 * Extracts and deduplicates up to 50 supported platform share links via `POST /api/v1/parse/batch` (`extract_only: "1"`).
 */
export function extractBatchUrls(text: string, signal?: AbortSignal) {
  return apiRequest<BatchExtractData>('/api/v1/parse/batch', {
    method: 'POST',
    body: { text, extract_only: '1' },
    includePlatformCreds: false,
    signal,
  })
}

export const extractUrls = extractBatchUrls

/**
 * Parses a single batch chunk (up to 10 URLs per Go backend limit) via `POST /api/v1/parse/batch`.
 */
export function parseBatchUrls(
  urls: string[],
  extraParams: Record<string, unknown> = {},
  signal?: AbortSignal,
  credentialPlatform?: CookiePlatformKey | '' | null,
) {
  return apiRequest<BatchParseData>('/api/v1/parse/batch', {
    method: 'POST',
    body: { ...extraParams, urls },
    includePlatformCreds: Boolean(credentialPlatform),
    credentialPlatform: credentialPlatform || undefined,
    credentialUrl: urls[0],
    signal,
  })
}

export interface ChunkedBatchOptions {
  chunkSize?: number
  extraParams?: Record<string, unknown>
  signal?: AbortSignal
  onChunkComplete?: (
    chunkItems: BatchParseItemResult[],
    completedCount: number,
    totalCount: number,
  ) => void
}

export function resolveBatchUrlCredentialBucket(
  rawUrl: string,
  creds: SessionCredentials,
): CookiePlatformKey | '' {
  const plat = normalizeCookiePlatformKey(detectPlatformHint(rawUrl))
  if (!plat) return ''
  const cookies = creds.platformCookies || {}
  if (plat === 'xiaohongshu') {
    if (isExplicitRedNoteUrl(rawUrl)) {
      return cookies.rednote ? 'rednote' : ''
    }
    return cookies.xiaohongshu || cookies.rednote ? 'xiaohongshu' : ''
  }
  if (plat === 'doubao') {
    return cookies.doubao || creds.tokenSupplement ? 'doubao' : ''
  }
  return cookies[plat] ? plat : ''
}

export interface PartitionedBatchChunk {
  bucket: CookiePlatformKey | ''
  entries: Array<{ url: string; origIndex: number }>
}

/**
 * Partitions URLs into chunks of at most `chunkSize` where every chunk shares one isolated
 * credential bucket (preventing cross-platform cookie leakage across mixed-platform batches).
 * URLs whose platform has no configured credentials share the empty `''` bucket with zero extra requests.
 */
export function partitionBatchUrlsByCredentialBucket(
  urls: readonly string[],
  creds: SessionCredentials,
  chunkSize: number,
): PartitionedBatchChunk[] {
  const safeChunkSize = Math.max(1, Math.min(BATCH_CHUNK_SIZE, chunkSize || BATCH_CHUNK_SIZE))
  const bucketOrder: Array<CookiePlatformKey | ''> = []
  const byBucket = new Map<
    CookiePlatformKey | '',
    Array<{ url: string; origIndex: number }>
  >()

  urls.forEach((rawUrl, origIndex) => {
    const url = rawUrl.trim()
    if (!url) return
    const bucket = resolveBatchUrlCredentialBucket(url, creds)
    let list = byBucket.get(bucket)
    if (!list) {
      list = []
      byBucket.set(bucket, list)
      bucketOrder.push(bucket)
    }
    list.push({ url, origIndex })
  })

  const chunks: PartitionedBatchChunk[] = []
  for (const bucket of bucketOrder) {
    const list = byBucket.get(bucket) || []
    for (let i = 0; i < list.length; i += safeChunkSize) {
      chunks.push({
        bucket,
        entries: list.slice(i, i + safeChunkSize),
      })
    }
  }
  return chunks
}

/**
 * Splits `urls` into credential-isolated chunks of at most 10 (`BATCH_CHUNK_SIZE`) and executes sequential batch calls.
 */
export async function parseBatchChunked(
  urls: string[],
  options: ChunkedBatchOptions = {},
): Promise<{
  ok: boolean
  msg: string
  items: BatchParseItemResult[]
  succeeded: number
  failed: number
}> {
  const cleanUrls = urls.map((u) => u.trim()).filter(Boolean)
  const creds = loadCredentials()
  const chunks = partitionBatchUrlsByCredentialBucket(
    cleanUrls,
    creds,
    options.chunkSize || BATCH_CHUNK_SIZE,
  )
  const allItems: BatchParseItemResult[] = []

  let completed = 0
  for (const chunk of chunks) {
    const chunkUrls = chunk.entries.map((e) => e.url)
    const res = await parseBatchUrls(
      chunkUrls,
      options.extraParams,
      options.signal,
      chunk.bucket,
    )
    if (!res.ok) {
      const succeeded = allItems.filter((r) => r.code === 200).length
      return {
        ok: false,
        msg: res.msg || '批次解析失败',
        items: allItems,
        succeeded,
        failed: allItems.length - succeeded,
      }
    }
    const rawChunkItems = Array.isArray(res.data?.items) ? res.data.items : []
    const chunkItems = rawChunkItems.map((item, idx) => ({
      ...item,
      index: chunk.entries[idx]?.origIndex ?? item.index,
    }))
    allItems.push(...chunkItems)
    completed += chunkUrls.length
    options.onChunkComplete?.(chunkItems, completed, cleanUrls.length)
  }

  allItems.sort((a, b) => a.index - b.index)
  const succeeded = allItems.filter((r) => r.code === 200).length
  return {
    ok: true,
    msg: '批量解析完成',
    items: allItems,
    succeeded,
    failed: allItems.length - succeeded,
  }
}

// ==================== Douyin Homepage Cursor Pagination ====================

export async function parseDouyinHome(
  params: DouyinHomeRequestParams,
  signal?: AbortSignal,
): Promise<ApiResult<MediaData[]> & { pagination: DouyinHomePagination }> {
  const body: Record<string, unknown> = {
    count: params.count ?? 18,
  }
  if (params.sec_uid) {
    body.sec_uid = params.sec_uid
  }
  if (params.max_cursor !== undefined && params.max_cursor !== '') {
    body.max_cursor = String(params.max_cursor)
  }
  if (params.url) {
    body.url = params.url
  }
  if (params.id) {
    body.id = params.id
  }
  if (params.image_format) {
    body.image_format = params.image_format
  }

  const res = await apiRequest<MediaData[]>('/api/v1/parse/douyinhome', {
    method: 'POST',
    body,
    signal,
  })

  return {
    ...res,
    pagination: (res.raw?.pagination as DouyinHomePagination | undefined) || {},
  }
}

// ==================== X (Twitter) Timeline & Advanced Search Cursor Pagination ====================

export async function parseTwitterTimeline(
  params: TwitterTimelineRequestParams,
  signal?: AbortSignal,
): Promise<ApiResult<MediaData[]> & { pagination: DouyinHomePagination }> {
  const body: Record<string, unknown> = {
    count: params.count ?? 20,
  }
  if (params.mode) {
    body.mode = params.mode
  }
  if (params.url) {
    body.url = params.url
  }
  if (params.id) {
    body.id = params.id
  }
  if (params.screen_name) {
    body.screen_name = params.screen_name
  }
  if (params.user_id) {
    body.user_id = params.user_id
  }
  if (params.query) {
    body.query = params.query
  }
  if (params.filter) {
    body.filter = params.filter
  }
  if (params.cursor) {
    body.cursor = params.cursor
  }
  if (params.time_range) {
    body.time_range = params.time_range
  }
  if (params.image_format) {
    body.image_format = params.image_format
  }

  const res = await apiRequest<MediaData[]>('/api/v1/parse/twitter', {
    method: 'POST',
    body,
    credentialPlatform: 'twitter',
    signal,
  })

  return {
    ...res,
    pagination: (res.raw?.pagination as DouyinHomePagination | undefined) || {},
  }
}

// ==================== Web QR-Code Auth (extensible over `QR_AUTH_PLATFORMS`) ====================

export function normalizeAuthPlatform(rawPlatform?: string | null): QRAuthPlatform {
  const raw = String(rawPlatform || '').trim().toLowerCase()
  if (isQRAuthPlatform(raw)) {
    return raw
  }
  const canonical = normalizeCookiePlatformKey(raw)
  if (canonical === 'rednote') {
    return 'xiaohongshu'
  }
  if (canonical && isQRAuthPlatform(canonical)) {
    return canonical
  }
  return QR_AUTH_PLATFORMS[0]
}

export function getAuthSession(
  platform: QRAuthPlatform | string,
  signal?: AbortSignal,
) {
  const key = normalizeAuthPlatform(platform)
  return apiRequest<AuthSessionInfo>(`/api/v1/auth/${key}/session`, {
    method: 'GET',
    includePlatformCreds: false,
    signal,
  })
}

export function createAuthQRCode(
  platform: QRAuthPlatform | string,
  options: { site?: string } = {},
  signal?: AbortSignal,
) {
  const key = normalizeAuthPlatform(platform)
  const body: Record<string, string> = {}
  if (options.site) {
    body.site = options.site
  }
  return apiRequest<QRCodeCreateData>(`/api/v1/auth/${key}/qrcode/create`, {
    method: 'POST',
    body,
    includePlatformCreds: false,
    signal,
  })
}

export function pollAuthQRCodeStatus(
  platform: QRAuthPlatform | string,
  sessionId: string,
  signal?: AbortSignal,
) {
  const key = normalizeAuthPlatform(platform)
  return apiRequest<QRCodeStatusData>(`/api/v1/auth/${key}/qrcode/status`, {
    method: 'GET',
    query: { session_id: sessionId },
    includePlatformCreds: false,
    signal,
  })
}

export const getAuthQRCodeStatus = pollAuthQRCodeStatus

export function logoutAuthSession(
  platform: QRAuthPlatform | string,
  signal?: AbortSignal,
) {
  const key = normalizeAuthPlatform(platform)
  return apiRequest<AuthSessionInfo>(`/api/v1/auth/${key}/logout`, {
    method: 'POST',
    includePlatformCreds: false,
    signal,
  })
}

// ==================== Bilibili High-Speed Downloads (`/api/v1/bilibili/downloads/*`) ====================

export function getBilibiliDownloadConfig(signal?: AbortSignal) {
  return apiRequest<BilibiliDownloadConfig>('/api/v1/bilibili/downloads/config', {
    method: 'GET',
    includePlatformCreds: false,
    signal,
  })
}

export function createBilibiliDownload(
  payload: CreateBilibiliDownloadPayload,
  signal?: AbortSignal,
) {
  return apiRequest<BilibiliDownloadCreateData>('/api/v1/bilibili/downloads', {
    method: 'POST',
    body: payload,
    signal,
  })
}

/**
 * Submits one or more Bilibili download tasks, automatically chunking `payload.urls` > 50 items.
 */
export async function submitBilibiliDownloadChunked(
  payload: CreateBilibiliDownloadPayload,
  signal?: AbortSignal,
): Promise<{
  ok: boolean
  partial?: boolean
  msg: string
  tasks: BilibiliDownloadTask[]
}> {
  const batchUrls = Array.isArray(payload.urls)
    ? payload.urls.map((u) => u.trim()).filter(Boolean)
    : null

  const chunks: CreateBilibiliDownloadPayload[] = []
  if (batchUrls && batchUrls.length > MAX_BATCH_DOWNLOAD_URLS) {
    for (let i = 0; i < batchUrls.length; i += MAX_BATCH_DOWNLOAD_URLS) {
      chunks.push({
        ...payload,
        urls: batchUrls.slice(i, i + MAX_BATCH_DOWNLOAD_URLS),
      })
    }
  } else {
    chunks.push(payload)
  }

  const created: BilibiliDownloadTask[] = []
  let partialError = ''

  for (const chunk of chunks) {
    const res = await createBilibiliDownload(chunk, signal)
    if (!res.ok) {
      partialError = res.msg || '提交 B 站高速下载任务失败'
      break
    }
    const chunkTasks = Array.isArray(res.data?.tasks)
      ? res.data.tasks
      : res.data?.task
        ? [res.data.task]
        : []
    created.push(...chunkTasks)
  }

  if (created.length === 0 && partialError) {
    return { ok: false, msg: partialError, tasks: [] }
  }
  if (partialError) {
    return {
      ok: false,
      partial: true,
      msg: partialError,
      tasks: created,
    }
  }
  return {
    ok: true,
    msg: 'ok',
    tasks: created,
  }
}

export function listBilibiliDownloads(status = '', signal?: AbortSignal) {
  return apiRequest<BilibiliDownloadListData>('/api/v1/bilibili/downloads', {
    method: 'GET',
    query: status ? { status } : undefined,
    includePlatformCreds: false,
    signal,
  })
}

export function getBilibiliDownload(id: string, signal?: AbortSignal) {
  return apiRequest<BilibiliDownloadTask>(
    `/api/v1/bilibili/downloads/${encodeURIComponent(id)}`,
    {
      method: 'GET',
      includePlatformCreds: false,
      signal,
    },
  )
}

export function pauseBilibiliDownload(id: string, signal?: AbortSignal) {
  return apiRequest<BilibiliDownloadTask>(
    `/api/v1/bilibili/downloads/${encodeURIComponent(id)}/pause`,
    {
      method: 'POST',
      includePlatformCreds: false,
      signal,
    },
  )
}

export function resumeBilibiliDownload(
  id: string,
  body?: Record<string, unknown>,
  signal?: AbortSignal,
) {
  return apiRequest<BilibiliDownloadTask>(
    `/api/v1/bilibili/downloads/${encodeURIComponent(id)}/resume`,
    {
      method: 'POST',
      body,
      signal,
    },
  )
}

export function deleteBilibiliDownload(
  id: string,
  deleteFiles = false,
  signal?: AbortSignal,
) {
  return apiRequest<BilibiliDownloadDeleteData>(
    `/api/v1/bilibili/downloads/${encodeURIComponent(id)}`,
    {
      method: 'DELETE',
      query: { delete_files: deleteFiles ? 'true' : 'false' },
      includePlatformCreds: false,
      signal,
    },
  )
}

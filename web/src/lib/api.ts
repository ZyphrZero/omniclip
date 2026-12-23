// Unified API client & sessionStorage-only credential store for the OmniClip Go backend.
// SECURITY BOUNDARY: Credentials (`X-API-Key`, `X-Platform-Cookie`, `X-Rednote-Cookie`,
// `X-Tt-Token-Supplement`) are strictly stored in `sessionStorage` and NEVER persisted in `localStorage`.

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
  CreateBilibiliDownloadPayload,
  DouyinHomePagination,
  DouyinHomeRequestParams,
  HealthzInfo,
  MediaData,
  PlatformId,
  PlatformsDiscoveryData,
  ProxyUrlOptions,
  QRAuthPlatform,
  QRCodeCreateData,
  QRCodeStatusData,
  RootServiceInfo,
  SessionCredentials,
} from './types'

const SESSION_STORAGE_KEY = 'sv_studio_session_creds_v1'

export const BATCH_CHUNK_SIZE = 10
export const MAX_BATCH_EXTRACT_ITEMS = 50
export const MAX_BATCH_DOWNLOAD_URLS = 50

export const EMPTY_CREDENTIALS: SessionCredentials = Object.freeze({
  apiKey: '',
  platformCookie: '',
  rednoteCookie: '',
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

export function loadCredentials(): SessionCredentials {
  try {
    const raw = sessionStorage.getItem(SESSION_STORAGE_KEY)
    if (!raw) {
      return { ...EMPTY_CREDENTIALS }
    }
    const parsed = JSON.parse(raw) as Partial<SessionCredentials> | null
    if (!parsed || typeof parsed !== 'object') {
      return { ...EMPTY_CREDENTIALS }
    }
    return {
      apiKey: typeof parsed.apiKey === 'string' ? parsed.apiKey.trim() : '',
      platformCookie:
        typeof parsed.platformCookie === 'string' ? parsed.platformCookie.trim() : '',
      rednoteCookie:
        typeof parsed.rednoteCookie === 'string' ? parsed.rednoteCookie.trim() : '',
      tokenSupplement:
        typeof parsed.tokenSupplement === 'string' ? parsed.tokenSupplement.trim() : '',
    }
  } catch {
    return { ...EMPTY_CREDENTIALS }
  }
}

export function saveCredentials(
  creds: Partial<SessionCredentials>,
): SessionCredentials {
  const clean: SessionCredentials = {
    apiKey: String(creds.apiKey || '').trim(),
    platformCookie: String(creds.platformCookie || '').trim(),
    rednoteCookie: String(creds.rednoteCookie || '').trim(),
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
  const clean = { ...EMPTY_CREDENTIALS }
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
  return Boolean(
    creds.apiKey ||
      creds.platformCookie ||
      creds.rednoteCookie ||
      creds.tokenSupplement,
  )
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
  /** Overrides sessionStorage apiKey for explicit verification without mutating stored credentials. */
  overrideApiKey?: string | null
  /** Suppresses global unauthorized listeners (used during controlled bootstrap / candidate key verification). */
  suppressUnauthorizedEvent?: boolean
  signal?: AbortSignal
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
    if (creds.platformCookie) {
      headers.set('X-Platform-Cookie', creds.platformCookie)
    }
    if (creds.rednoteCookie) {
      headers.set('X-Rednote-Cookie', creds.rednoteCookie)
    }
    if (creds.tokenSupplement) {
      headers.set('X-Tt-Token-Supplement', creds.tokenSupplement)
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
) {
  return apiRequest<BatchParseData>('/api/v1/parse/batch', {
    method: 'POST',
    body: { ...extraParams, urls },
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

/**
 * Splits `urls` into chunks of 10 (`BATCH_CHUNK_SIZE`) and executes sequential chunked batch calls.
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
  const chunkSize = Math.max(1, Math.min(BATCH_CHUNK_SIZE, options.chunkSize || BATCH_CHUNK_SIZE))
  const cleanUrls = urls.map((u) => u.trim()).filter(Boolean)
  const allItems: BatchParseItemResult[] = []

  let completed = 0
  for (let i = 0; i < cleanUrls.length; i += chunkSize) {
    const chunk = cleanUrls.slice(i, i + chunkSize)
    const res = await parseBatchUrls(chunk, options.extraParams, options.signal)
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
    const chunkItems = Array.isArray(res.data?.items) ? res.data.items : []
    allItems.push(...chunkItems)
    completed += chunk.length
    options.onChunkComplete?.(chunkItems, completed, cleanUrls.length)
  }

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

// ==================== Web QR-Code Auth (`douyin` / `xiaohongshu` / `bilibili`) ====================

export function normalizeAuthPlatform(rawPlatform?: string | null): QRAuthPlatform {
  const key = String(rawPlatform || 'bilibili').trim().toLowerCase()
  if (key === 'dy' || key === 'douyin' || key === 'douyinhome' || key === 'douyin-home') {
    return 'douyin'
  }
  if (key === 'xhs' || key === 'rednote' || key === 'xiaohongshu') {
    return 'xiaohongshu'
  }
  return 'bilibili'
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

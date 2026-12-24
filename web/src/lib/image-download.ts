import { useCallback, useSyncExternalStore } from 'react'

import { buildProxyUrl, isSafeHttpUrl, triggerStaggeredDownloads } from './api'

export type ImageDownloadFormat = 'jpg' | 'png' | 'webp' | 'original'

export type ImageDownloadScope = 'single' | 'batch' | 'author'

export interface ImageDownloadFormatOption {
  value: ImageDownloadFormat
  label: string
  shortLabel: string
}

export const IMAGE_DOWNLOAD_FORMAT_OPTIONS: ReadonlyArray<ImageDownloadFormatOption> =
  [
    { value: 'jpg', label: 'JPG (通用兼容)', shortLabel: 'JPG' },
    { value: 'png', label: 'PNG (无损位图)', shortLabel: 'PNG' },
    { value: 'webp', label: 'WebP (轻量高画质)', shortLabel: 'WebP' },
    { value: 'original', label: '原始直链格式', shortLabel: '原格式' },
  ]

const SCOPE_STORAGE_KEYS: Readonly<Record<ImageDownloadScope, string>> = {
  single: 'sv_studio_img_dl_fmt_single_v1',
  batch: 'sv_studio_img_dl_fmt_batch_v1',
  author: 'sv_studio_img_dl_fmt_author_v1',
}
const DEFAULT_FORMAT: ImageDownloadFormat = 'jpg'

const scopedListeners: Readonly<Record<ImageDownloadScope, Set<() => void>>> = {
  single: new Set(),
  batch: new Set(),
  author: new Set(),
}

const scopedCachedFormats: Record<
  ImageDownloadScope,
  ImageDownloadFormat | null
> = {
  single: null,
  batch: null,
  author: null,
}

export function normalizeImageDownloadFormat(
  raw: string | null | undefined,
): ImageDownloadFormat {
  switch (String(raw || '').trim().toLowerCase()) {
    case 'jpg':
    case 'jpeg':
      return 'jpg'
    case 'png':
      return 'png'
    case 'webp':
      return 'webp'
    case 'original':
      return 'original'
    default:
      return DEFAULT_FORMAT
  }
}

export function resolveImageDownloadScope(
  route?: { view?: string; sub?: string } | null,
): ImageDownloadScope {
  if (route?.sub === 'author') return 'author'
  if (route?.sub === 'batch') return 'batch'
  return 'single'
}

export function getImageDownloadFormat(
  scope: ImageDownloadScope = 'single',
): ImageDownloadFormat {
  const cached = scopedCachedFormats[scope]
  if (cached) return cached
  try {
    scopedCachedFormats[scope] = normalizeImageDownloadFormat(
      localStorage.getItem(SCOPE_STORAGE_KEYS[scope]),
    )
  } catch {
    scopedCachedFormats[scope] = DEFAULT_FORMAT
  }
  return scopedCachedFormats[scope] || DEFAULT_FORMAT
}

export function setImageDownloadFormat(
  scope: ImageDownloadScope,
  next: ImageDownloadFormat | string,
): void {
  const normalized = normalizeImageDownloadFormat(next)
  if (scopedCachedFormats[scope] === normalized) return
  scopedCachedFormats[scope] = normalized
  try {
    localStorage.setItem(SCOPE_STORAGE_KEYS[scope], normalized)
  } catch {
    // ignore private mode storage restrictions
  }
  for (const listener of scopedListeners[scope]) {
    listener()
  }
}

export function useImageDownloadFormat(
  scope: ImageDownloadScope = 'single',
): readonly [ImageDownloadFormat, (next: ImageDownloadFormat | string) => void] {
  const subscribe = useCallback(
    (listener: () => void) => {
      const bucket = scopedListeners[scope]
      bucket.add(listener)
      return () => {
        bucket.delete(listener)
      }
    },
    [scope],
  )
  const getSnapshot = useCallback(
    () => getImageDownloadFormat(scope),
    [scope],
  )
  const format = useSyncExternalStore(
    subscribe,
    getSnapshot,
    () => DEFAULT_FORMAT,
  )
  const updateFormat = useCallback(
    (next: ImageDownloadFormat | string) => {
      setImageDownloadFormat(scope, next)
    },
    [scope],
  )
  return [format, updateFormat] as const
}

export function getFormatShortLabel(format: ImageDownloadFormat): string {
  switch (format) {
    case 'jpg':
      return 'JPG'
    case 'png':
      return 'PNG'
    case 'webp':
      return 'WebP'
    default:
      return '原图'
  }
}

export function inferImageUrlExt(
  rawUrl?: string | null,
): 'jpg' | 'png' | 'webp' | 'gif' | 'avif' | 'heic' | '' {
  if (!isSafeHttpUrl(rawUrl)) return ''
  try {
    const u = new URL(rawUrl.trim())
    const q = u.search.toLowerCase()
    const fmtMatch = /(?:\/format\/|format[=,])([a-z0-9]+)/i.exec(q)
    if (fmtMatch?.[1]) {
      const ext = fmtMatch[1].toLowerCase()
      if (ext === 'jpg' || ext === 'jpeg') return 'jpg'
      if (ext === 'png') return 'png'
      if (ext === 'webp') return 'webp'
      if (ext === 'gif') return 'gif'
      if (ext === 'avif') return 'avif'
      if (ext === 'heic' || ext === 'heif') return 'heic'
    }
    const p = u.pathname.toLowerCase()
    if (p.endsWith('.jpg') || p.endsWith('.jpeg')) return 'jpg'
    if (p.endsWith('.png')) return 'png'
    if (p.endsWith('.webp')) return 'webp'
    if (p.endsWith('.gif')) return 'gif'
    if (p.endsWith('.avif')) return 'avif'
    if (p.endsWith('.heic') || p.endsWith('.heif')) return 'heic'
  } catch {
    // ignore malformed URLs
  }
  return ''
}

export function canDirectStreamImage(
  rawUrl: string,
  targetFormat: ImageDownloadFormat,
): boolean {
  if (targetFormat === 'original') return true
  const srcExt = inferImageUrlExt(rawUrl)
  return srcExt !== '' && srcExt === targetFormat
}

function targetFormatToMime(
  format: Exclude<ImageDownloadFormat, 'original'>,
): string {
  switch (format) {
    case 'png':
      return 'image/png'
    case 'webp':
      return 'image/webp'
    default:
      return 'image/jpeg'
  }
}

function stripKnownImageExt(name: string): string {
  return name.replace(/\.(?:jpe?g|png|webp|gif|avif|hei[cf])$/i, '')
}

function buildTargetFilename(
  baseName: string | undefined,
  platform: string,
  ext: string,
): string {
  const cleanBase = stripKnownImageExt((baseName || '').trim())
  const stem = cleanBase || `${platform || 'omniclip'}_image_${Date.now()}`
  return `${stem}.${ext}`
}

function saveBlobToDisk(blob: Blob, filename: string): void {
  const objUrl = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = objUrl
  a.download = filename
  a.rel = 'noopener'
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => {
    URL.revokeObjectURL(objUrl)
  }, 30_000)
}

interface DecodedDrawable {
  source: CanvasImageSource
  width: number
  height: number
  dispose: () => void
}

async function decodeBlobToDrawable(blob: Blob): Promise<DecodedDrawable> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(blob)
      return {
        source: bmp,
        width: bmp.width,
        height: bmp.height,
        dispose: () => {
          try {
            bmp.close()
          } catch {
            // ignore
          }
        },
      }
    } catch {
      // fall through to HTMLImageElement
    }
  }

  const objUrl = URL.createObjectURL(blob)
  return new Promise<DecodedDrawable>((resolve, reject) => {
    const img = new Image()
    img.onload = () => {
      resolve({
        source: img,
        width: img.naturalWidth || img.width,
        height: img.naturalHeight || img.height,
        dispose: () => {
          URL.revokeObjectURL(objUrl)
        },
      })
    }
    img.onerror = () => {
      URL.revokeObjectURL(objUrl)
      reject(new Error('图片解码失败'))
    }
    img.src = objUrl
  })
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  mimeType: string,
  quality?: number,
): Promise<Blob> {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) {
          resolve(blob)
        } else {
          reject(new Error('Canvas 导出图片失败'))
        }
      },
      mimeType,
      quality,
    )
  })
}

export interface MediaDownloadItem {
  url: string
  platform: string
  mediaType: 'image' | 'video'
  filename?: string
}

async function transcodeImageToBlob(
  item: MediaDownloadItem,
  targetFormat: Exclude<ImageDownloadFormat, 'original'>,
): Promise<{ blob: Blob; filename: string }> {
  const proxyUrl = buildProxyUrl(item.url, {
    platform: item.platform,
    mediaType: 'image',
  })
  const resp = await fetch(proxyUrl)
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status}`)
  }
  const ct = (resp.headers.get('content-type') || '').toLowerCase()
  if (ct.includes('application/json') || ct.includes('text/html')) {
    throw new Error('上游返回非图像响应')
  }

  const srcBlob = await resp.blob()
  const wantMime = targetFormatToMime(targetFormat)
  const filename = buildTargetFilename(
    item.filename,
    item.platform,
    targetFormat,
  )

  // Zero-reencode fast path if upstream response MIME already matches target format
  const actualMime = (srcBlob.type || ct).split(';')[0]?.trim().toLowerCase()
  if (
    actualMime === wantMime ||
    (wantMime === 'image/jpeg' && actualMime === 'image/jpg')
  ) {
    return { blob: srcBlob, filename }
  }

  const decoded = await decodeBlobToDrawable(srcBlob)
  const canvas = document.createElement('canvas')
  try {
    const w = Math.max(1, decoded.width)
    const h = Math.max(1, decoded.height)
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext('2d')
    if (!ctx) {
      throw new Error('无法初始化 2D 画布上下文')
    }
    if (targetFormat === 'jpg') {
      // Composite transparent pixels onto white before JPEG encoding
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, w, h)
    }
    ctx.drawImage(decoded.source, 0, 0, w, h)
    const quality = targetFormat === 'png' ? undefined : 0.95
    const outBlob = await canvasToBlob(canvas, wantMime, quality)
    return { blob: outBlob, filename }
  } finally {
    decoded.dispose()
    canvas.width = 0
    canvas.height = 0
  }
}

export interface DispatchDownloadsResult {
  directCount: number
  transcodedCount: number
  fallbackCount: number
}

/**
 * Dispatches single or batch media downloads, streaming videos and already-matching images directly
 * via `/api/v1/proxy?dl=1` while transcoding mismatched image formats locally via Canvas.
 */
export async function dispatchMediaDownloads(
  items: readonly MediaDownloadItem[],
  targetImageFormat: ImageDownloadFormat,
  staggerMs = 260,
): Promise<DispatchDownloadsResult> {
  const validItems = items.filter((it) => isSafeHttpUrl(it.url))
  const directHrefs: string[] = []
  const transcodeQueue: MediaDownloadItem[] = []

  for (const it of validItems) {
    if (
      it.mediaType === 'video' ||
      canDirectStreamImage(it.url, targetImageFormat)
    ) {
      const href = buildProxyUrl(it.url, {
        platform: it.platform,
        mediaType: it.mediaType,
        filename: it.filename,
        download: true,
      })
      if (href) directHrefs.push(href)
    } else {
      transcodeQueue.push(it)
    }
  }

  if (directHrefs.length > 0) {
    triggerStaggeredDownloads(directHrefs, staggerMs)
  }

  if (transcodeQueue.length === 0 || targetImageFormat === 'original') {
    return {
      directCount: directHrefs.length,
      transcodedCount: 0,
      fallbackCount: 0,
    }
  }

  let transcodedCount = 0
  let fallbackCount = 0
  let nextSaveAt =
    Date.now() + (directHrefs.length > 0 ? directHrefs.length * staggerMs : 0)

  const scheduleSave = async (fn: () => void) => {
    const now = Date.now()
    const waitMs = Math.max(0, nextSaveAt - now)
    nextSaveAt = Math.max(now, nextSaveAt) + staggerMs
    if (waitMs > 0) {
      await new Promise<void>((r) => setTimeout(r, waitMs))
    }
    fn()
  }

  const concurrency = Math.min(2, transcodeQueue.length)
  let cursor = 0

  const workers = Array.from({ length: concurrency }, async () => {
    while (cursor < transcodeQueue.length) {
      const idx = cursor
      cursor += 1
      const current = transcodeQueue[idx]
      if (!current) continue
      try {
        const { blob, filename } = await transcodeImageToBlob(
          current,
          targetImageFormat,
        )
        transcodedCount += 1
        await scheduleSave(() => saveBlobToDisk(blob, filename))
      } catch {
        fallbackCount += 1
        const fallbackHref = buildProxyUrl(current.url, {
          platform: current.platform,
          mediaType: 'image',
          filename: current.filename,
          download: true,
        })
        if (fallbackHref) {
          await scheduleSave(() => triggerStaggeredDownloads([fallbackHref], 0))
        }
      }
    }
  })

  await Promise.all(workers)

  return {
    directCount: directHrefs.length,
    transcodedCount,
    fallbackCount,
  }
}

import { isSafeHttpUrl } from '@/lib/api'
import {
  buildSanitizedFilename,
  detectPlatformHint,
  formatDuration,
  isBareBilibiliId,
  loadBiliDownloadPrefs,
} from '@/lib/platforms'
import type {
  BilibiliAvailableQuality,
  BilibiliContentType,
  BilibiliDownloadConfig,
  BilibiliDownloadPrefs,
  CreateBilibiliDownloadPayload,
  MediaData,
  MediaExtra,
  NormalizedBilibiliEpisode,
  PlatformId,
} from '@/lib/types'

export const DISABLED_ENGINE_HINT = '服务端已禁用本地落盘下载，请使用右侧流式直下'
export const DISABLED_BATCH_HINT = '服务端已禁用本地落盘下载，请切换单集后使用流式直下'
export const MAX_LOAD_ALL_PAGES = 15
export const MAX_LOAD_ALL_ITEMS = 400

const BILIBILI_CONTENT_TYPES = new Set([
  'ugc',
  'bangumi',
  'cheese',
  'space',
  'favlist',
  'season',
  'series',
])

export function isBilibiliPayload(
  media?: MediaData | null,
  platformHint?: string,
): boolean {
  if (platformHint === 'bilibili') return true
  const ex = media?.extra
  if (!ex || typeof ex !== 'object') return false
  const ct = String(ex.content_type || '').toLowerCase()
  return Boolean(
    ex.bvid ||
      ex.ep_id ||
      ex.season_id ||
      Array.isArray(ex.dash_video) ||
      Array.isArray(ex.dash_audio) ||
      Array.isArray(ex.available_qualities) ||
      BILIBILI_CONTENT_TYPES.has(ct),
  )
}

export function isNeteaseMusicPayload(
  media?: MediaData | null,
  platformHint?: string,
): boolean {
  if (platformHint === 'netease') return true
  const ex = media?.extra
  if (!ex || typeof ex !== 'object') return false
  return (
    typeof ex.level === 'string' &&
    (typeof ex.lyric === 'string' || typeof ex.album === 'string')
  )
}

export function isDouyinPayload(
  media?: MediaData | null,
  platformHint?: string,
  sourceUrl?: string,
): boolean {
  if (platformHint === 'douyin' || platformHint === 'douyinhome') return true
  const ex = media?.extra as Record<string, unknown> | undefined
  if (ex && (typeof ex.aweme_id === 'string' || typeof ex.sec_uid === 'string')) {
    return true
  }
  const detected = detectPlatformHint(sourceUrl || media?.url || media?.cover || '')
  return detected === 'douyin' || detected === 'douyinhome'
}

export function resolveDouyinAuthorTarget(media?: MediaData | null): string {
  if (!media) return ''
  const ex = (media.extra || {}) as Record<string, unknown>
  const candidates = [
    ex.sec_uid,
    ex.author_sec_uid,
    ex.user_home_url,
    media.author?.id,
  ]
  for (const raw of candidates) {
    if (typeof raw === 'string' && raw.trim()) {
      return raw.trim()
    }
  }
  return ''
}

export function resolveMediaPlatform(
  media: MediaData,
  platformHint?: string,
  sourceUrl?: string,
): PlatformId | 'auto' | string {
  if (isBilibiliPayload(media, platformHint)) return 'bilibili'
  if (isNeteaseMusicPayload(media, platformHint)) return 'netease'
  if (platformHint && platformHint !== 'auto') return platformHint
  if (isDouyinPayload(media, platformHint, sourceUrl)) return 'douyin'
  const detected =
    detectPlatformHint(sourceUrl || '') ||
    detectPlatformHint(media.url || '') ||
    detectPlatformHint(media.cover || '')
  return detected || 'auto'
}

export function hasBilibiliDashAudio(
  _media?: MediaData | null,
  extra?: MediaExtra | null,
): boolean {
  if (!extra || typeof extra !== 'object') return false
  if (extra.stream_mode === 'dash') return true
  return Array.isArray(extra.dash_audio) && extra.dash_audio.length > 0
}

// ==================== Video & DASH Audio Stream Normalization ====================

export interface NormalizedVideoStream {
  url: string
  qn: number
  label: string
  width: number
  height: number
  frameRate: string
  codec: string
  format: string
  bitRate: number
  sizeLabel: string
  isPrimary: boolean
}

export interface NormalizedAudioTrack {
  id: number
  label: string
  rawLabel: string
  url: string
  bandwidth: number
  codec: string
  format: string
}

export interface NormalizedAvailableQualityTier {
  id: number
  label: string
  desc: string
  unlocked: boolean
}

export function formatBilibiliAudioTrackLabel(track: {
  id?: number
  label?: string
}): string {
  const id = Number(track?.id || 0)
  switch (id) {
    case 30280:
      return '192K AAC (高码率)'
    case 30232:
      return '132K AAC (标准)'
    case 30216:
      return '64K AAC (流畅)'
    case 30250:
    case 30255:
      return '杜比全景声 (Dolby Atmos)'
    case 30251:
      return 'Hi-Res 无损 FLAC'
    default:
      if (track?.label) return track.label
      return id > 0 ? `音轨 #${id}` : '默认音轨'
  }
}

export function normalizeStandardVideoStreams(
  media: MediaData,
): NormalizedVideoStream[] {
  const streams: NormalizedVideoStream[] = []
  const seenUrls = new Set<string>()

  const pushStream = (
    item: {
      url?: string | null
      id?: number
      label?: string
      quality?: string
      width?: number
      height?: number
      frame_rate?: string
      codec?: string
      format?: string
      bit_rate?: number
      bandwidth?: number
      size_label?: string
    } | null,
    isPrimary: boolean,
  ) => {
    if (!item || !isSafeHttpUrl(item.url) || seenUrls.has(item.url)) return
    seenUrls.add(item.url)
    const fallbackLabel = isPrimary ? media.quality || '默认最高画质' : '备选流'
    streams.push({
      url: item.url,
      qn: Number(item.id || 0),
      label: item.label || item.quality || fallbackLabel,
      width: Number(item.width || 0),
      height: Number(item.height || 0),
      frameRate: item.frame_rate || '',
      codec: item.codec || '',
      format: item.format || 'mp4',
      bitRate: Number(item.bit_rate || item.bandwidth || 0),
      sizeLabel: item.size_label || (isPrimary ? media.size_label : ''),
      isPrimary,
    })
  }

  const primaryBackup = Array.isArray(media.video_backup)
    ? media.video_backup.find((bk) => bk && bk.url === media.url) || null
    : null

  if (isSafeHttpUrl(media.url)) {
    pushStream(
      {
        ...primaryBackup,
        url: media.url,
        label: primaryBackup?.label || media.quality || '主视频直链 (推荐)',
      },
      true,
    )
  }

  if (Array.isArray(media.video_backup)) {
    for (const bk of media.video_backup) {
      pushStream(bk, false)
    }
  }

  return streams
}

export function normalizeBilibiliVideoStreams(
  media: MediaData,
  extra: MediaExtra,
): NormalizedVideoStream[] {
  const streams: NormalizedVideoStream[] = []
  const seenUrls = new Set<string>()
  const dashVideoByUrl = new Map<
    string,
    NonNullable<MediaExtra['dash_video']>[number]
  >()

  if (Array.isArray(extra.dash_video)) {
    for (const dv of extra.dash_video) {
      if (dv && isSafeHttpUrl(dv.url)) {
        dashVideoByUrl.set(dv.url, dv)
      }
    }
  }

  const pushStream = (
    item: {
      url?: string | null
      id?: number
      qn?: number
      label?: string
      quality?: string
      width?: number
      height?: number
      frame_rate?: string
      codec?: string
      format?: string
      bit_rate?: number
      bandwidth?: number
      size_label?: string
    } | null,
    isPrimary: boolean,
  ) => {
    if (!item || !isSafeHttpUrl(item.url) || seenUrls.has(item.url)) return
    seenUrls.add(item.url)
    const dv = dashVideoByUrl.get(item.url)
    const fallbackLabel = isPrimary ? media.quality || '默认最高画质' : '备选流'
    streams.push({
      url: item.url,
      qn: Number(item.id || item.qn || dv?.id || dv?.qn || 0),
      label: item.label || item.quality || dv?.label || fallbackLabel,
      width: Number(item.width || dv?.width || 0),
      height: Number(item.height || dv?.height || 0),
      frameRate: item.frame_rate || dv?.frame_rate || '',
      codec: item.codec || dv?.codec || '',
      format: item.format || dv?.format || 'mp4',
      bitRate: Number(item.bit_rate || item.bandwidth || dv?.bandwidth || 0),
      sizeLabel: item.size_label || (isPrimary ? media.size_label : ''),
      isPrimary,
    })
  }

  const primaryBackup = Array.isArray(media.video_backup)
    ? media.video_backup.find((bk) => bk && bk.url === media.url) || null
    : null
  const primaryDash = isSafeHttpUrl(media.url)
    ? dashVideoByUrl.get(media.url)
    : undefined

  if (isSafeHttpUrl(media.url)) {
    pushStream(
      {
        ...primaryDash,
        ...primaryBackup,
        url: media.url,
        label:
          primaryDash?.label ||
          primaryBackup?.label ||
          media.quality ||
          '主视频直链 (推荐)',
      },
      true,
    )
  }

  if (Array.isArray(extra.dash_video)) {
    for (const dv of extra.dash_video) {
      pushStream(dv, false)
    }
  }

  if (Array.isArray(media.video_backup)) {
    for (const bk of media.video_backup) {
      pushStream(bk, false)
    }
  }

  return streams
}

export function normalizeBilibiliAudioTracks(
  media: MediaData,
  extra: MediaExtra,
): NormalizedAudioTrack[] {
  const tracks: NormalizedAudioTrack[] = []
  const seenUrls = new Set<string>()

  if (Array.isArray(extra.dash_audio)) {
    for (const tr of extra.dash_audio) {
      if (!tr || !isSafeHttpUrl(tr.url) || seenUrls.has(tr.url)) continue
      seenUrls.add(tr.url)
      tracks.push({
        id: Number(tr.id || 0),
        label: formatBilibiliAudioTrackLabel(tr),
        rawLabel: tr.label || '',
        url: tr.url,
        bandwidth: Number(tr.bandwidth || 0),
        codec: tr.codec || '',
        format: tr.format || 'm4s',
      })
    }
  }

  if (
    tracks.length === 0 &&
    extra.stream_mode === 'dash' &&
    isSafeHttpUrl(media.music?.url)
  ) {
    tracks.push({
      id: 0,
      label: '默认 DASH 音轨',
      rawLabel: 'AAC',
      url: media.music.url,
      bandwidth: 0,
      codec: 'aac',
      format: 'm4s',
    })
  }

  return tracks
}

export function normalizeAvailableQualityTiers(
  rawList?: BilibiliAvailableQuality[],
  loadedStreams: NormalizedVideoStream[] = [],
): NormalizedAvailableQualityTier[] {
  if (!Array.isArray(rawList) || rawList.length === 0) return []
  const loadedQNs = new Set(
    loadedStreams.map((s) => s.qn).filter((qn) => qn > 0),
  )

  const result: NormalizedAvailableQualityTier[] = []
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue
    const rec = item as unknown as Record<string, unknown>
    const id = Number(rec.id ?? item.qn ?? 0)
    const label = typeof item.label === 'string' ? item.label : ''
    const desc = typeof rec.desc === 'string' ? rec.desc : ''
    const unlocked = Boolean(item.unlocked)
    if (!unlocked || (id > 0 && !loadedQNs.has(id))) {
      result.push({
        id,
        label,
        desc,
        unlocked,
      })
    }
  }
  return result
}

// ==================== Bilibili URLs, Filenames & Episodes ====================

export function resolveCanonicalBilibiliUrl(
  _media: MediaData,
  extra: MediaExtra,
  sourceUrl?: string,
): string {
  const ct = String(extra.content_type || '').toLowerCase()
  if (ct === 'bangumi' && extra.ep_id) {
    return `https://www.bilibili.com/bangumi/play/ep${extra.ep_id}`
  }
  if (ct === 'cheese' && extra.ep_id) {
    return `https://www.bilibili.com/cheese/play/ep${extra.ep_id}`
  }
  if (extra.bvid) {
    const pageNum = Number(extra.page || 1)
    if (pageNum > 1) {
      return `https://www.bilibili.com/video/${extra.bvid}?p=${pageNum}`
    }
    return `https://www.bilibili.com/video/${extra.bvid}`
  }
  if (extra.aid) {
    const pageNum = Number(extra.page || 1)
    if (pageNum > 1) {
      return `https://www.bilibili.com/video/av${extra.aid}?p=${pageNum}`
    }
    return `https://www.bilibili.com/video/av${extra.aid}`
  }
  if (typeof extra.webpage_url === 'string' && extra.webpage_url.trim()) {
    return extra.webpage_url.trim()
  }
  if (typeof sourceUrl === 'string' && sourceUrl.trim()) {
    return sourceUrl.trim()
  }
  return ''
}

export function buildBilibiliDownloadFilename(
  media: MediaData,
  extra: MediaExtra,
  qualityLabel = '',
): string {
  const pageNum = Number(extra.page || 1)
  const epOrBv = extra.bvid || (extra.ep_id ? `ep${extra.ep_id}` : '')
  return buildSanitizedFilename(
    [
      media.title,
      extra.part && extra.part !== media.title ? extra.part : '',
      pageNum > 1 ? `P${pageNum}` : '',
      epOrBv,
      qualityLabel || media.quality,
    ],
    'bilibili_video',
  )
}

export function buildBilibiliAudioFilename(
  media: MediaData,
  extra: MediaExtra,
  audioTrack?: NormalizedAudioTrack | null,
): string {
  const pageNum = Number(extra.page || 1)
  const epOrBv = extra.bvid || (extra.ep_id ? `ep${extra.ep_id}` : '')
  return buildSanitizedFilename(
    [
      media.title,
      extra.part && extra.part !== media.title ? extra.part : '',
      pageNum > 1 ? `P${pageNum}` : '',
      epOrBv,
      audioTrack?.rawLabel || 'audio',
    ],
    'bilibili_audio',
  )
}

function buildEpisodeFallbackUrl(
  ep: {
    ep_id?: number | string
    content_type?: BilibiliContentType
    bvid?: string
    page?: number
  },
  parentContentType?: BilibiliContentType,
): string {
  const pageNum = Number(ep.page || 0)
  const bvid = ep.bvid || ''
  const ct = ep.content_type || parentContentType || 'ugc'
  if (ep.ep_id && ct === 'bangumi') {
    return `https://www.bilibili.com/bangumi/play/ep${ep.ep_id}`
  }
  if (ep.ep_id && ct === 'cheese') {
    return `https://www.bilibili.com/cheese/play/ep${ep.ep_id}`
  }
  if (bvid) {
    return pageNum > 1
      ? `https://www.bilibili.com/video/${bvid}?p=${pageNum}`
      : `https://www.bilibili.com/video/${bvid}`
  }
  return ''
}

export function normalizeBilibiliEpisodes(
  extra?: MediaExtra | null,
): NormalizedBilibiliEpisode[] {
  if (!extra || typeof extra !== 'object') return []

  if (Array.isArray(extra.episodes) && extra.episodes.length > 0) {
    return extra.episodes.map((ep, idx) => {
      const pageNum = Number(ep.page || 0)
      const bvid = ep.bvid || ''
      const fallbackUrl = buildEpisodeFallbackUrl(
        { ...ep, bvid, page: pageNum },
        extra.content_type,
      )
      return {
        index: ep.index || idx + 1,
        contentType: ep.content_type || extra.content_type || 'ugc',
        section: ep.section || '',
        title: ep.title || ep.part || `第 ${idx + 1} 集`,
        part: ep.part || '',
        bvid,
        aid: ep.aid || '',
        cid: ep.cid || '',
        epId: ep.ep_id || '',
        page: pageNum,
        durationFormat: ep.duration_format || formatDuration(ep.duration),
        cover: ep.cover || '',
        url: ep.url || fallbackUrl,
        badge: ep.badge || '',
        author: ep.author || '',
      }
    })
  }

  if (Array.isArray(extra.pages) && extra.pages.length > 1) {
    const bvid = extra.bvid || ''
    return extra.pages.map((pg, idx) => {
      const pNum = Number(pg.page || idx + 1)
      return {
        index: pg.index || idx + 1,
        contentType: 'ugc',
        section: '',
        title: pg.title || pg.part || `P${pNum}`,
        part: pg.title || pg.part || '',
        bvid,
        aid: extra.aid || '',
        cid: pg.cid || '',
        epId: '',
        page: pNum,
        durationFormat: pg.duration_format || formatDuration(pg.duration),
        cover: '',
        url: bvid ? `https://www.bilibili.com/video/${bvid}?p=${pNum}` : '',
        badge: '',
        author: '',
      }
    })
  }

  if (
    extra.season &&
    Array.isArray(extra.season.episodes) &&
    extra.season.episodes.length > 1
  ) {
    return extra.season.episodes.map((ep, idx) => ({
      index: idx + 1,
      contentType: 'ugc',
      section: ep.section || '',
      title: ep.title || `第 ${idx + 1} 集`,
      part: '',
      bvid: ep.bvid || '',
      aid: ep.aid || '',
      cid: ep.cid || '',
      epId: '',
      page: 1,
      durationFormat: ep.duration_format || formatDuration(ep.duration),
      cover: '',
      url: ep.bvid ? `https://www.bilibili.com/video/${ep.bvid}` : '',
      badge: '',
      author: '',
    }))
  }

  return []
}

export function getEpisodeIdentityKeys(ep: NormalizedBilibiliEpisode): string[] {
  const keys: string[] = []
  if (ep.url && ep.url.trim()) {
    keys.push(`url:${ep.url.trim()}`)
  }
  if (ep.bvid) {
    const p = Number(ep.page) > 0 ? Number(ep.page) : 1
    keys.push(`bv:${String(ep.bvid).toLowerCase()}:p${p}`)
  }
  if (ep.epId) {
    keys.push(`ep:${String(ep.epId)}`)
  }
  return keys
}

export function resolveCollectionPaginationTarget(
  extra: MediaExtra,
  sourceUrl?: string,
): { url: string; id?: string } | null {
  const col =
    extra.collection && typeof extra.collection === 'object'
      ? (extra.collection as Record<string, unknown>)
      : null
  const ct = String(
    col?.content_type || col?.type || extra.content_type || '',
  ).toLowerCase()
  const colId = String(col?.id || '').trim()
  const authorId = String(col?.author_id || col?.mid || '').trim()

  if (ct === 'favlist' && colId) {
    return { url: `https://www.bilibili.com/list/ml${colId}` }
  }
  if ((ct === 'season' || ct === 'series') && authorId && colId) {
    return {
      url: `https://space.bilibili.com/${authorId}/lists/${colId}?type=${ct}`,
    }
  }
  if (ct === 'space' && (colId || authorId)) {
    return { url: `https://space.bilibili.com/${colId || authorId}` }
  }
  const raw = String(sourceUrl || extra.webpage_url || '').trim()
  if (!raw) return null
  if (isBareBilibiliId(raw)) {
    return { url: raw, id: raw }
  }
  return { url: raw }
}

export function buildBilibiliEnginePayloadOptions(
  prefs: BilibiliDownloadPrefs | null,
  cfg: BilibiliDownloadConfig,
  selectedVideo: NormalizedVideoStream | null,
  selectedAudio: NormalizedAudioTrack | null,
): Omit<CreateBilibiliDownloadPayload, 'url' | 'urls'> {
  const effectivePrefs = prefs || loadBiliDownloadPrefs()
  const maxThreads = Number(cfg.max_threads) || 10
  const defaultThreads = Number(cfg.default_threads) || 4

  const opts: Omit<CreateBilibiliDownloadPayload, 'url' | 'urls'> = {
    mode: effectivePrefs.mode || 'video_audio',
    container: effectivePrefs.container || 'mp4',
    audio_format: effectivePrefs.audio_format || 'original',
    cdn_mirror_fallback:
      typeof effectivePrefs.cdn_mirror_fallback === 'boolean'
        ? effectivePrefs.cdn_mirror_fallback
        : cfg.cdn_mirror_fallback !== false,
    extras: {
      cover: Boolean(effectivePrefs.extras?.cover),
      embed_cover: Boolean(effectivePrefs.extras?.embed_cover),
      subtitles: Boolean(effectivePrefs.extras?.subtitles),
      subtitle_format: effectivePrefs.extras?.subtitle_format || 'srt',
      danmaku: Boolean(effectivePrefs.extras?.danmaku),
      danmaku_format: effectivePrefs.extras?.danmaku_format || 'xml',
      chapters: Boolean(effectivePrefs.extras?.chapters),
      metadata: Boolean(effectivePrefs.extras?.metadata),
      metadata_format: effectivePrefs.extras?.metadata_format || 'nfo',
    },
  }

  if (selectedVideo && selectedVideo.qn > 0) {
    opts.qn = selectedVideo.qn
  }
  if (selectedVideo?.label) {
    opts.quality = selectedVideo.label
  }
  if (selectedVideo?.codec) {
    opts.codec = selectedVideo.codec
  }
  if (selectedAudio && selectedAudio.id > 0) {
    opts.audio_id = selectedAudio.id
  }

  const rawThreads =
    Number(effectivePrefs.threads) > 0
      ? Number(effectivePrefs.threads)
      : defaultThreads
  if (Number.isFinite(rawThreads) && rawThreads >= 1) {
    opts.threads = Math.min(maxThreads, Math.max(1, Math.round(rawThreads)))
  }

  const speedVal = Number(effectivePrefs.speed_limit_kb)
  if (Number.isFinite(speedVal) && speedVal >= 0) {
    opts.speed_limit_kb = Math.round(speedVal)
  }

  const tmpl = String(effectivePrefs.filename_template || '').trim()
  if (tmpl) {
    opts.filename_template = tmpl
  }

  return opts
}

// ==================== NetEase Bilingual LRC Parser ====================

export interface ParsedLyricLine {
  key: string
  time: number
  text: string
  trans: string
}

function parseLrcTimestampLines(
  raw?: string,
): Map<string, { time: number; text: string }> {
  const map = new Map<string, { time: number; text: string }>()
  if (typeof raw !== 'string' || !raw.trim()) return map
  const timeRegex = /\[(\d{1,3}):(\d{2})(?:\.(\d{1,3}))?\]/g

  for (const row of raw.split(/\r?\n/)) {
    const times: number[] = []
    timeRegex.lastIndex = 0
    let match = timeRegex.exec(row)
    while (match !== null) {
      const mins = Number(match[1])
      const secs = Number(match[2])
      const frac = match[3] ? Number(match[3].padEnd(3, '0')) / 1000 : 0
      times.push(Math.round((mins * 60 + secs + frac) * 100) / 100)
      match = timeRegex.exec(row)
    }
    const content = row.replace(timeRegex, '').trim()
    if (times.length === 0 || !content) continue
    for (const t of times) {
      const key = t.toFixed(2)
      map.set(key, { time: t, text: content })
    }
  }
  return map
}

export function parseBilingualLyrics(
  lrcText?: string,
  tlyricText?: string,
): ParsedLyricLine[] {
  const mainMap = parseLrcTimestampLines(lrcText)
  const transMap = parseLrcTimestampLines(tlyricText)

  const merged: ParsedLyricLine[] = []
  for (const [key, item] of mainMap.entries()) {
    const trans = transMap.get(key)?.text || ''
    merged.push({
      key,
      time: item.time,
      text: item.text,
      trans,
    })
  }

  return merged.toSorted((a, b) => a.time - b.time)
}

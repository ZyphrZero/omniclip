import { useSyncExternalStore } from 'react'

import {
  formatBilibiliQualityDisplay,
  isBilibiliLoginQuality,
  isBilibiliVipQuality,
} from '@/features/media/media-helpers'
import {
  DEFAULT_BILI_DL_PREFS,
  formatDuration,
  loadBiliDownloadPrefs,
  saveBiliDownloadPrefs,
  type PartialBiliDownloadPrefs,
} from '@/lib/platforms'
import type {
  ApiResult,
  BiliFilenameTemplateVars,
  BilibiliAvailableQuality,
  BilibiliContentType,
  BilibiliDashAudioStream,
  BilibiliDashVideoStream,
  BilibiliDownloadMuxer,
  BilibiliDownloadPrefs,
  BilibiliDownloadStage,
  BilibiliDownloadStatus,
  BilibiliDownloadSummary,
  BilibiliDownloadTask,
  BilibiliEpisodeItem,
  MediaData,
} from '@/lib/types'

// ==================== Reactive `localStorage["sv_studio_bili_dl_prefs_v1"]` Store ====================

const BILI_PREFS_STORAGE_KEY = 'sv_studio_bili_dl_prefs_v1'

let cachedPrefsRaw: string | null = '__uninitialized__'
let cachedPrefsSnapshot: BilibiliDownloadPrefs = DEFAULT_BILI_DL_PREFS
const prefsSubscribers = new Set<() => void>()

function subscribeBiliPrefs(listener: () => void): () => void {
  prefsSubscribers.add(listener)
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', listener)
  }
  return () => {
    prefsSubscribers.delete(listener)
    if (typeof window !== 'undefined') {
      window.removeEventListener('storage', listener)
    }
  }
}

function getBiliPrefsSnapshot(): BilibiliDownloadPrefs {
  let raw: string | null = null
  try {
    raw = localStorage.getItem(BILI_PREFS_STORAGE_KEY)
  } catch {
    raw = null
  }
  if (raw !== cachedPrefsRaw) {
    cachedPrefsRaw = raw
    cachedPrefsSnapshot = loadBiliDownloadPrefs()
  }
  return cachedPrefsSnapshot
}

export function notifyBiliPrefsChanged(): void {
  cachedPrefsRaw = '__dirty__'
  for (const listener of prefsSubscribers) {
    listener()
  }
}

export function updateBiliPrefsStore(
  partial: PartialBiliDownloadPrefs,
): BilibiliDownloadPrefs {
  const saved = saveBiliDownloadPrefs(partial)
  notifyBiliPrefsChanged()
  return saved
}

export function useBiliPrefs(): BilibiliDownloadPrefs {
  return useSyncExternalStore(
    subscribeBiliPrefs,
    getBiliPrefsSnapshot,
    () => DEFAULT_BILI_DL_PREFS,
  )
}

// ==================== Parsed Work Group & Episode Row Models ====================

export interface ParsedEpisodeRow {
  uid: string
  groupId: string
  groupTitle: string
  index: number
  contentType: BilibiliContentType
  section: string
  title: string
  part: string
  bvid: string
  aid: string
  cid: string
  epId: string
  seasonId: string
  page: number
  totalPages: number
  durationSec: number
  durationFormat: string
  cover: string
  canonicalUrl: string
  badge: string
  author: string
  publishDate: string
}

export interface ParsedWorkGroup {
  id: string
  sourceInput: string
  contentType: BilibiliContentType
  title: string
  description: string
  cover: string
  author: string
  authorId: string
  bvid: string
  seasonId: string
  isVipRequired: boolean
  streamMode: string
  availableQualities: BilibiliAvailableQuality[]
  availableCodecs: string[]
  dashAudios: BilibiliDashAudioStream[]
  dashVideos: BilibiliDashVideoStream[]
  episodes: ParsedEpisodeRow[]
  hasMore: boolean
  currentPage: number
  pageSize: number
  totalCount: number
  seedMedia: MediaData
  rawResponse?: unknown
}

let groupCounter = 0

function toIdString(val: unknown): string {
  if (val === null || val === undefined) return ''
  const s = String(val).trim()
  return s === '0' ? '' : s
}

function formatUnixDate(ts?: number | string | null): string {
  if (!ts) return ''
  if (typeof ts === 'string' && /^\d{4}-\d{2}-\d{2}/.test(ts.trim())) {
    return ts.trim().slice(0, 10)
  }
  const n = Number(ts)
  if (!Number.isFinite(n) || n <= 0) return ''
  const ms = n > 10_000_000_000 ? n : n * 1000
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return ''
  const yyyy = d.getFullYear()
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  return `${yyyy}-${mm}-${dd}`
}

/**
 * Builds an explicit per-episode Bilibili URL so `POST /api/v1/bilibili/downloads`
 * always resolves the exact selected episode (`?p=N`, `ep<id>`, or `BV...`).
 */
export function buildCanonicalEpisodeUrl(params: {
  rawUrl?: string
  contentType: BilibiliContentType
  bvid?: string
  aid?: string
  epId?: string
  page?: number
  isMultiPageUgc?: boolean
  fallbackUrl?: string
}): string {
  const ct = String(params.contentType || 'ugc').toLowerCase()
  const epId = toIdString(params.epId)
  const bvid = String(params.bvid || '').trim()
  const aid = toIdString(params.aid)
  const page = Number(params.page) || 1
  const raw = String(params.rawUrl || '').trim()

  if (ct === 'cheese' && epId) {
    return `https://www.bilibili.com/cheese/play/ep${epId}`
  }
  if (ct === 'bangumi' && epId) {
    return `https://www.bilibili.com/bangumi/play/ep${epId}`
  }

  if (raw && /^https?:\/\//i.test(raw)) {
    // Ensure multi-P UGC links carry explicit `?p=N` when page > 1
    if (params.isMultiPageUgc && page > 1 && !/[?&]p=\d+/i.test(raw)) {
      const sep = raw.includes('?') ? '&' : '?'
      return `${raw}${sep}p=${page}`
    }
    return raw
  }

  if (bvid) {
    return params.isMultiPageUgc && page > 1
      ? `https://www.bilibili.com/video/${bvid}?p=${page}`
      : `https://www.bilibili.com/video/${bvid}`
  }

  if (aid) {
    return params.isMultiPageUgc && page > 1
      ? `https://www.bilibili.com/video/av${aid}?p=${page}`
      : `https://www.bilibili.com/video/av${aid}`
  }

  if (epId) {
    return `https://www.bilibili.com/bangumi/play/ep${epId}`
  }

  return String(params.fallbackUrl || '').trim()
}

function buildEpisodeDedupKey(ep: {
  canonicalUrl: string
  epId: string
  bvid: string
  cid: string
  page: number
}): string {
  if (ep.epId) return `ep:${ep.epId}`
  if (ep.bvid && ep.cid) return `bvcid:${ep.bvid}:${ep.cid}`
  if (ep.bvid && ep.page > 0) return `bvp:${ep.bvid}:${ep.page}`
  return `url:${ep.canonicalUrl}`
}

/**
 * Hydrates a `ParsedWorkGroup` from a `POST /api/v1/parse/bilibili` `MediaData` payload.
 */
export function hydrateWorkGroupFromMedia(
  media: MediaData,
  sourceInput = '',
  rawResponse?: unknown,
  existingGroupId?: string,
): ParsedWorkGroup {
  const groupId = existingGroupId || `bili_group_${Date.now()}_${++groupCounter}`
  const extra = media.extra || {}
  const col = extra.collection
  const contentType: BilibiliContentType =
    (col?.type as BilibiliContentType | undefined) ||
    extra.content_type ||
    'ugc'

  const mainBvid = String(extra.bvid || '').trim()
  const mainAid = toIdString(extra.aid)
  const mainCid = toIdString(extra.cid)
  const mainEpId = toIdString(extra.ep_id)
  const mainSeasonId = toIdString(extra.season_id || col?.id)
  const groupAuthor = String(
    col?.author || media.author?.name || '',
  ).trim()
  const groupAuthorId = toIdString(col?.author_id || media.author?.id)
  const groupTitle = String(
    col?.title || extra.series_title || extra.season?.title || media.title || '哔哩哔哩作品',
  ).trim()
  const groupCover = String(col?.cover || media.cover || '').trim()
  const mainPubDate =
    formatUnixDate(media.publish_time) || formatUnixDate(media.create_time)

  const rawEpisodes: BilibiliEpisodeItem[] =
    Array.isArray(extra.episodes) && extra.episodes.length > 0
      ? extra.episodes
      : Array.isArray(extra.pages) && extra.pages.length > 0
        ? extra.pages.map((pg, idx) => ({
            index: pg.index ?? idx + 1,
            content_type: 'ugc',
            title: media.title,
            part: pg.part || pg.title || `P${pg.page || idx + 1}`,
            bvid: mainBvid,
            aid: mainAid,
            cid: pg.cid,
            page: pg.page || idx + 1,
            duration: pg.duration,
            duration_format: pg.duration_format,
            cover: media.cover,
          }))
        : Array.isArray(extra.season?.episodes) &&
            extra.season.episodes.length > 0
          ? extra.season.episodes
          : []

  const totalPagesHint = Math.max(
    Number(extra.total_pages) || 0,
    Array.isArray(extra.pages) ? extra.pages.length : 0,
  )
  const isMultiPageUgc =
    contentType === 'ugc' &&
    (totalPagesHint > 1 ||
      (rawEpisodes.length > 1 &&
        rawEpisodes.every(
          (e) => !e.bvid || !mainBvid || e.bvid === mainBvid,
        )))

  const episodes: ParsedEpisodeRow[] = []
  const seenKeys = new Set<string>()

  if (rawEpisodes.length > 0) {
    for (let i = 0; i < rawEpisodes.length; i++) {
      const item = rawEpisodes[i]
      if (!item) continue
      const epCt: BilibiliContentType = item.content_type || contentType
      const bvid = String(item.bvid || (epCt === 'ugc' ? mainBvid : '') || '').trim()
      const aid = toIdString(item.aid ?? (bvid === mainBvid ? mainAid : ''))
      const cid = toIdString(item.cid)
      const epId = toIdString(item.ep_id)
      const seasonId = toIdString(item.season_id ?? mainSeasonId)
      const page = Number(item.page) || i + 1
      const durSec = Number(item.duration) || 0
      const durFmt =
        String(item.duration_format || '').trim() ||
        (durSec > 0 ? formatDuration(durSec) : '')
      const canonicalUrl = buildCanonicalEpisodeUrl({
        rawUrl: item.url,
        contentType: epCt,
        bvid,
        aid,
        epId,
        page,
        isMultiPageUgc: isMultiPageUgc && bvid === mainBvid,
        fallbackUrl: extra.webpage_url || sourceInput,
      })

      const dedupKey = buildEpisodeDedupKey({
        canonicalUrl,
        epId,
        bvid,
        cid,
        page,
      })
      if (seenKeys.has(dedupKey)) continue
      seenKeys.add(dedupKey)

      const rowIndex = episodes.length + 1
      const rawTitle = String(item.title || media.title || `第 ${rowIndex} 集`).trim()
      const rawPart = String(item.part || '').trim()

      episodes.push({
        uid: `${groupId}__${dedupKey}`,
        groupId,
        groupTitle,
        index: rowIndex,
        contentType: epCt,
        section: String(item.section || '').trim(),
        title: rawTitle,
        part: rawPart,
        bvid,
        aid,
        cid,
        epId,
        seasonId,
        page,
        totalPages: isMultiPageUgc ? Math.max(totalPagesHint, rawEpisodes.length) : 1,
        durationSec: durSec,
        durationFormat: durFmt,
        cover: String(item.cover || groupCover || '').trim(),
        canonicalUrl,
        badge: String(item.badge || '').trim(),
        author: String(item.author || groupAuthor || '').trim(),
        publishDate: formatUnixDate(item.pub_time) || mainPubDate,
      })
    }
  } else {
    // Single-episode fallback row
    const durSec = Number(media.duration) || 0
    const page = Number(extra.page) || 1
    const canonicalUrl = buildCanonicalEpisodeUrl({
      rawUrl: extra.webpage_url || sourceInput,
      contentType,
      bvid: mainBvid,
      aid: mainAid,
      epId: mainEpId,
      page,
      isMultiPageUgc: totalPagesHint > 1,
      fallbackUrl: sourceInput,
    })
    const dedupKey = buildEpisodeDedupKey({
      canonicalUrl,
      epId: mainEpId,
      bvid: mainBvid,
      cid: mainCid,
      page,
    })
    episodes.push({
      uid: `${groupId}__${dedupKey}`,
      groupId,
      groupTitle,
      index: 1,
      contentType,
      section: '',
      title: String(media.title || '单集视频').trim(),
      part: String(extra.part || '').trim(),
      bvid: mainBvid,
      aid: mainAid,
      cid: mainCid,
      epId: mainEpId,
      seasonId: mainSeasonId,
      page,
      totalPages: Math.max(1, totalPagesHint),
      durationSec: durSec,
      durationFormat: durSec > 0 ? formatDuration(durSec) : '',
      cover: groupCover,
      canonicalUrl,
      badge: extra.is_vip_required ? '会员' : '',
      author: groupAuthor,
      publishDate: mainPubDate,
    })
  }

  const hasMore = Boolean(col?.has_more ?? extra.has_more)
  const currentPage = Math.max(1, Number(col?.page ?? extra.current_page ?? 1) || 1)
  const pageSize = Math.max(
    1,
    Number(col?.page_size ?? extra.page_size ?? episodes.length) || 30,
  )
  const totalCount = Math.max(
    episodes.length,
    Number(
      col?.total ?? extra.total_episodes ?? extra.total_count ?? extra.total_pages,
    ) || episodes.length,
  )

  return {
    id: groupId,
    sourceInput: String(sourceInput || extra.webpage_url || mainBvid || '').trim(),
    contentType,
    title: groupTitle,
    description: String(media.desc || '').trim(),
    cover: groupCover,
    author: groupAuthor,
    authorId: groupAuthorId,
    bvid: mainBvid,
    seasonId: mainSeasonId,
    isVipRequired: Boolean(extra.is_vip_required),
    streamMode: String(extra.stream_mode || 'dash'),
    availableQualities: Array.isArray(extra.available_qualities)
      ? extra.available_qualities
      : [],
    availableCodecs: Array.isArray(extra.available_codecs)
      ? extra.available_codecs
      : [],
    dashAudios: Array.isArray(extra.dash_audio) ? extra.dash_audio : [],
    dashVideos: Array.isArray(extra.dash_video) ? extra.dash_video : [],
    episodes,
    hasMore,
    currentPage,
    pageSize,
    totalCount,
    seedMedia: media,
    rawResponse,
  }
}

/**
 * Merges a newly fetched collection page (`pn`) into an existing `ParsedWorkGroup`.
 */
export function mergePaginatedWorkGroup(
  existing: ParsedWorkGroup,
  nextMedia: MediaData,
  requestedPage: number,
): { merged: ParsedWorkGroup; addedEpisodes: ParsedEpisodeRow[] } {
  const nextHydrated = hydrateWorkGroupFromMedia(
    nextMedia,
    existing.sourceInput,
    undefined,
    existing.id,
  )
  const seenUids = new Set(existing.episodes.map((ep) => ep.uid))
  const combined = [...existing.episodes]
  const added: ParsedEpisodeRow[] = []

  for (const ep of nextHydrated.episodes) {
    if (seenUids.has(ep.uid)) continue
    seenUids.add(ep.uid)
    const reindexed: ParsedEpisodeRow = {
      ...ep,
      index: combined.length + 1,
    }
    combined.push(reindexed)
    added.push(reindexed)
  }

  return {
    merged: {
      ...existing,
      episodes: combined,
      hasMore: nextHydrated.hasMore && added.length > 0,
      currentPage: Math.max(requestedPage, nextHydrated.currentPage),
      totalCount: Math.max(existing.totalCount, nextHydrated.totalCount, combined.length),
    },
    addedEpisodes: added,
  }
}

/**
 * Computes default checked episode UIDs for Bilibili staged selection:
 * - Single episode -> select row #1.
 * - Explicit `?p=N` or `ep<ID>` in `sourceInput` -> select the targeted episode.
 * - Multi-section Bangumi/Season with `正片` -> select all `正片` episodes.
 * - Otherwise -> select all episodes in the group.
 */
export function computeDefaultSelectedUids(group: ParsedWorkGroup): string[] {
  const eps = group.episodes
  if (eps.length === 0) return []
  if (eps.length === 1) return [eps[0].uid]

  const src = group.sourceInput
  const epMatch = /(?:\/play\/ep|^ep)([1-9]\d*)/i.exec(src)
  if (epMatch?.[1]) {
    const targetEp = eps.find((e) => e.epId === epMatch[1])
    if (targetEp) return [targetEp.uid]
  }

  const pageMatch = /[?&]p=([1-9]\d*)\b/i.exec(src)
  if (pageMatch?.[1]) {
    const wantPage = Number.parseInt(pageMatch[1], 10)
    const targetPageEp = eps.find((e) => e.page === wantPage)
    if (targetPageEp) return [targetPageEp.uid]
  }

  const mainSectionEps = eps.filter((e) => e.section === '正片')
  if (mainSectionEps.length > 0 && mainSectionEps.length < eps.length) {
    return mainSectionEps.map((e) => e.uid)
  }

  return eps.map((e) => e.uid)
}

/**
 * Parses episode range strings such as `"1-12, 15, 20-24"` or `"5-"` into 1-based indices.
 */
export function parseEpisodeRangeExpression(
  rawExpr: string,
  maxIndex: number,
): Set<number> {
  const result = new Set<number>()
  if (maxIndex <= 0) return result

  const tokens = String(rawExpr || '')
    .split(/[,，;；\s]+/)
    .map((s) => s.trim())
    .filter(Boolean)

  for (const token of tokens) {
    if (/^\d+$/.test(token)) {
      const num = Number.parseInt(token, 10)
      if (num >= 1 && num <= maxIndex) {
        result.add(num)
      }
      continue
    }

    const rangeMatch = /^(\d*)\s*[-~～]\s*(\d*)$/.exec(token)
    if (rangeMatch) {
      const startRaw = rangeMatch[1]
      const endRaw = rangeMatch[2]
      if (!startRaw && !endRaw) continue
      const start = startRaw ? Math.max(1, Number.parseInt(startRaw, 10)) : 1
      const end = endRaw
        ? Math.min(maxIndex, Number.parseInt(endRaw, 10))
        : maxIndex
      const lo = Math.min(start, end)
      const hi = Math.max(start, end)
      for (let idx = lo; idx <= hi; idx++) {
        if (idx >= 1 && idx <= maxIndex) {
          result.add(idx)
        }
      }
    }
  }

  return result
}

export function formatTotalDurationHMS(totalSeconds: number): string {
  const total = Math.max(0, Math.round(totalSeconds))
  if (total <= 0) return '00:00'
  const hrs = Math.floor(total / 3600)
  const mins = Math.floor((total % 3600) / 60)
  const secs = total % 60
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

// ==================== Quality, Codec & Audio Track Catalogs ====================

export interface QualityCatalogOption {
  qn: number
  slug: string
  label: string
  desc: string
  codecs: string[]
  unlocked: boolean
  needVip: boolean
  needLogin: boolean
  advertised: boolean
}

const STANDARD_QUALITY_CATALOG: ReadonlyArray<{
  qn: number
  slug: string
  label: string
}> = [
  { qn: 127, slug: '8k', label: '8K 超高清' },
  { qn: 126, slug: 'dolby', label: '杜比视界' },
  { qn: 125, slug: 'hdr', label: 'HDR 真彩' },
  { qn: 120, slug: '4k', label: '4K 超清' },
  { qn: 116, slug: '1080p60', label: '1080P 60帧' },
  { qn: 112, slug: '1080p+', label: '1080P+ 高码率' },
  { qn: 80, slug: '1080p', label: '1080P 高清' },
  { qn: 64, slug: '720p', label: '720P 高清' },
  { qn: 32, slug: '480p', label: '480P 清晰' },
  { qn: 16, slug: '360p', label: '360P 流畅' },
]

const QN_TO_SLUG = new Map<number, string>(
  STANDARD_QUALITY_CATALOG.map((item) => [item.qn, item.slug]),
)

const QN_TO_LABEL = new Map<number, string>(
  STANDARD_QUALITY_CATALOG.map((item) => [item.qn, item.label]),
)

export function qnToQualitySlug(qn: number): string {
  return QN_TO_SLUG.get(qn) || ''
}

export function buildMergedQualityOptions(
  groups: readonly ParsedWorkGroup[],
): QualityCatalogOption[] {
  const byQn = new Map<number, QualityCatalogOption>()

  for (const g of groups) {
    for (const q of g.availableQualities) {
      const qn = Number(q.id || q.qn) || 0
      if (qn <= 0) continue
      const existing = byQn.get(qn)
      const codecs = Array.isArray(q.codecs) ? q.codecs : []
      const needVip = isBilibiliVipQuality(qn, q.label || q.desc, q.need_vip)
      const needLogin = isBilibiliLoginQuality(
        qn,
        q.label || q.desc,
        q.need_login,
        q.need_vip,
      )
      if (!existing) {
        byQn.set(qn, {
          qn,
          slug: qnToQualitySlug(qn),
          label:
            QN_TO_LABEL.get(qn) ||
            formatBilibiliQualityDisplay(qn, q.desc, q.label),
          desc: q.desc || '',
          codecs: [...codecs],
          unlocked: Boolean(q.unlocked),
          needVip,
          needLogin,
          advertised: true,
        })
      } else {
        existing.unlocked = existing.unlocked || Boolean(q.unlocked)
        existing.needVip = existing.needVip || needVip
        existing.needLogin =
          !existing.needVip && (existing.needLogin || needLogin)
        if (!existing.desc && q.desc) existing.desc = q.desc
        for (const c of codecs) {
          if (!existing.codecs.includes(c)) existing.codecs.push(c)
        }
      }
    }
  }

  if (byQn.size === 0) {
    return STANDARD_QUALITY_CATALOG.map((std) => ({
      qn: std.qn,
      slug: std.slug,
      label: std.label,
      desc: '',
      codecs: [],
      unlocked: std.qn <= 80,
      needVip: isBilibiliVipQuality(std.qn, std.label),
      needLogin: isBilibiliLoginQuality(std.qn, std.label),
      advertised: false,
    }))
  }

  return [...byQn.values()].toSorted((a, b) => b.qn - a.qn)
}

export interface AudioTrackCatalogOption {
  id: number
  label: string
  detail: string
  detected: boolean
}

const STANDARD_AUDIO_TRACKS: ReadonlyArray<{
  id: number
  label: string
  detail: string
}> = [
  { id: 30251, label: 'Hi-Res 无损音质', detail: 'FLAC · 最高无损母带' },
  { id: 30250, label: '杜比全景声', detail: 'Dolby Atmos · E-AC-3' },
  { id: 30280, label: '192K 高品质音频', detail: 'AAC / M4A · 192 kbps' },
  { id: 30232, label: '132K 标准音频', detail: 'AAC / M4A · 132 kbps' },
  { id: 30216, label: '64K 省流音频', detail: 'AAC / M4A · 64 kbps' },
]

export function buildAudioTrackOptions(
  groups: readonly ParsedWorkGroup[],
): AudioTrackCatalogOption[] {
  const detectedMap = new Map<number, BilibiliDashAudioStream>()
  for (const g of groups) {
    for (const a of g.dashAudios) {
      const normId = a.id === 30255 ? 30250 : a.id
      if (normId > 0 && !detectedMap.has(normId)) {
        detectedMap.set(normId, a)
      }
    }
  }

  return STANDARD_AUDIO_TRACKS.map((std) => {
    const found = detectedMap.get(std.id)
    return {
      id: std.id,
      label: found?.label || std.label,
      detail: std.detail,
      detected: Boolean(found),
    }
  })
}

export function buildTemplateSampleFromEpisode(
  ep: ParsedEpisodeRow | undefined,
  group: ParsedWorkGroup | undefined,
  selectedQualityLabel: string,
  selectedCodec: string,
): BiliFilenameTemplateVars {
  if (!ep) {
    return {
      quality: selectedQualityLabel || '自动最高画质',
      codec: selectedCodec || 'h264',
    }
  }
  return {
    title: ep.title || group?.title || '哔哩哔哩视频',
    part: ep.part,
    bvid: ep.bvid || group?.bvid || '',
    aid: ep.aid,
    cid: ep.cid,
    ep_id: ep.epId,
    season_id: ep.seasonId || group?.seasonId || '',
    page: ep.page,
    total_pages: ep.totalPages,
    quality: selectedQualityLabel || '1080P 高清',
    codec: selectedCodec || 'h264',
    author: ep.author || group?.author || '',
    series_title: group && group.episodes.length > 1 ? group.title : '',
    publish_date: ep.publishDate,
    index: ep.index,
  }
}

// ==================== Queue Task Status, Helpers & Bounded Batch ====================

export const ACTIVE_DOWNLOAD_STATUSES = new Set<string>([
  'queued',
  'resolving',
  'downloading',
  'merging',
  'assets',
])

export function isActiveDownloadStatus(status?: string | null): boolean {
  return ACTIVE_DOWNLOAD_STATUSES.has(String(status || '').toLowerCase())
}

const ASSET_KIND_LABELS: Record<string, string> = {
  cover: '封面',
  subtitle: '字幕',
  subtitles: '字幕',
  danmaku: '弹幕',
  chapter: '章节',
  chapters: '章节',
  metadata: '元数据',
  nfo: 'NFO',
  json: 'JSON',
}

export const DOWNLOAD_MODE_LABELS: Record<string, string> = {
  video_audio: '音视频合并',
  video_only: '仅视频',
  audio_only: '仅音频',
}

export interface TaskStatusPresentation {
  text: string
  variant: 'neutral' | 'accent' | 'warn' | 'success' | 'danger'
  active: boolean
}

export function formatTaskStatus(
  status?: BilibiliDownloadStatus | string | null,
  stage?: BilibiliDownloadStage | string | null,
): TaskStatusPresentation {
  const st = String(status || '').toLowerCase()
  const sg = String(stage || '').toLowerCase()

  switch (st) {
    case 'queued':
      return { text: '排队中', variant: 'neutral', active: true }
    case 'resolving':
      return { text: '解析流地址', variant: 'accent', active: true }
    case 'downloading':
      if (sg === 'audio') {
        return { text: '下载音频轨', variant: 'accent', active: true }
      }
      if (sg === 'video') {
        return { text: '下载视频轨', variant: 'accent', active: true }
      }
      return { text: '多线程下载中', variant: 'accent', active: true }
    case 'merging':
      return { text: '混流封装中', variant: 'accent', active: true }
    case 'assets':
      return { text: '处理附加资源', variant: 'accent', active: true }
    case 'paused':
      return { text: '已暂停', variant: 'warn', active: false }
    case 'completed':
      return { text: '已完成', variant: 'success', active: false }
    case 'failed':
      return { text: '失败', variant: 'danger', active: false }
    default:
      return { text: st || '未知', variant: 'neutral', active: false }
  }
}

export function getAssetKindLabel(kind?: string | null): string {
  const key = String(kind || '').toLowerCase()
  return ASSET_KIND_LABELS[key] || (kind ? String(kind) : '附加文件')
}

export function getMuxerLabel(
  muxer?: BilibiliDownloadMuxer | string | null,
): string {
  const m = String(muxer || '').toLowerCase()
  if (m === 'ffmpeg') return 'FFmpeg'
  if (m === 'fmp4') return '纯 Go fMP4'
  if (m === 'direct') return '原流直出'
  return muxer ? String(muxer) : ''
}

export function matchesTaskKeyword(
  task: BilibiliDownloadTask,
  rawQuery: string,
): boolean {
  const q = rawQuery.trim().toLowerCase()
  if (!q) return true
  const haystack = [
    task.title,
    task.part,
    task.author,
    task.bvid,
    task.ep_id ? `ep${task.ep_id}` : '',
    task.aid ? `av${task.aid}` : '',
    task.output_file,
    task.quality,
    task.codec,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
  return haystack.includes(q)
}

export function isSameDownloadSummary(
  a: BilibiliDownloadSummary,
  b: BilibiliDownloadSummary,
): boolean {
  return (
    a.total === b.total &&
    a.queued === b.queued &&
    a.active === b.active &&
    a.paused === b.paused &&
    a.completed === b.completed &&
    a.failed === b.failed
  )
}

export function computeActiveTaskCount(
  sum: BilibiliDownloadSummary,
  list: readonly BilibiliDownloadTask[],
): number {
  const fromSummary = (Number(sum.queued) || 0) + (Number(sum.active) || 0)
  if (fromSummary > 0) return fromSummary
  return list.filter((t) => isActiveDownloadStatus(t.status)).length
}

export interface BoundedBatchOutcome {
  total: number
  okCount: number
  failCount: number
  lastErrMsg: string
}

export async function runBoundedQueueBatch<T>(
  items: readonly string[],
  concurrency: number,
  workerFn: (id: string) => Promise<ApiResult<T>>,
  onProgress?: (done: number, total: number) => void,
): Promise<BoundedBatchOutcome> {
  const total = items.length
  let nextIdx = 0
  let done = 0
  let okCount = 0
  let failCount = 0
  let lastErrMsg = ''

  const workerCount = Math.min(Math.max(1, concurrency), total)
  const workers: Array<Promise<void>> = []

  for (let w = 0; w < workerCount; w++) {
    workers.push(
      (async () => {
        while (true) {
          const idx = nextIdx++
          if (idx >= total) break
          const id = items[idx]
          if (!id) continue
          try {
            const res = await workerFn(id)
            if (res.ok) {
              okCount++
            } else {
              failCount++
              if (res.msg) lastErrMsg = res.msg
            }
          } catch (err) {
            failCount++
            if (err instanceof Error && err.message) {
              lastErrMsg = err.message
            }
          } finally {
            done++
            onProgress?.(done, total)
          }
        }
      })(),
    )
  }

  await Promise.all(workers)
  return { total, okCount, failCount, lastErrMsg }
}

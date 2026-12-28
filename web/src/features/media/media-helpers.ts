import { isSafeHttpUrl } from '@/lib/api'
import {
  detectPlatformHint,
  formatDuration,
  isBareBilibiliId,
} from '@/lib/platforms'
import type {
  BilibiliAvailableQuality,
  BilibiliContentType,
  MediaData,
  MediaExtra,
  NormalizedBilibiliEpisode,
  PlatformId,
} from '@/lib/types'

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

export function isTwitterPayload(
  media?: MediaData | null,
  platformHint?: string,
  sourceUrl?: string,
): boolean {
  if (platformHint === 'twitter') return true
  const ex = media?.extra as Record<string, unknown> | undefined
  if (
    ex &&
    (typeof ex.tweet_id === 'string' ||
      (typeof ex.screen_name === 'string' &&
        typeof ex.author_rest_id === 'string'))
  ) {
    return true
  }
  const probe = [sourceUrl, media?.url, media?.cover, media?.images?.[0]]
    .filter(Boolean)
    .join(' ')
  if (/(?:^|[./])twimg\.com\//i.test(probe)) {
    return true
  }
  return detectPlatformHint(probe) === 'twitter'
}

export function resolveTwitterAuthorTarget(media?: MediaData | null): string {
  if (!media) return ''
  const ex = (media.extra || {}) as Record<string, unknown>
  if (typeof ex.user_home_url === 'string' && isSafeHttpUrl(ex.user_home_url)) {
    return ex.user_home_url.trim()
  }
  const screenNameCandidates = [ex.screen_name, media.author?.id]
  for (const raw of screenNameCandidates) {
    if (typeof raw === 'string') {
      const cleaned = raw.trim().replace(/^@/, '')
      if (/^[A-Za-z0-9_]{1,15}$/.test(cleaned)) {
        return `https://x.com/${cleaned}`
      }
    }
  }
  return ''
}

const EMBEDDED_HTTP_URL_RE = /https?:\/\/[^\s"'<>，。！？；：）】》、]+/i

function extractFirstSafeHttpUrl(raw?: string | null): string {
  if (!raw) return ''
  if (isSafeHttpUrl(raw)) return raw.trim()
  const matched = EMBEDDED_HTTP_URL_RE.exec(raw)
  if (!matched?.[0]) return ''
  const cleaned = matched[0].replace(/[.,;:!?)\]}>]+$/, '')
  return isSafeHttpUrl(cleaned) ? cleaned : ''
}

export function resolveWorkPageUrl(
  media?: MediaData | null,
  sourceUrl?: string,
): string {
  if (media) {
    const extra = (media.extra || {}) as MediaExtra & Record<string, unknown>

    if (typeof extra.share_url === 'string' && isSafeHttpUrl(extra.share_url)) {
      return extra.share_url.trim()
    }
    if (
      typeof extra.canonical_url === 'string' &&
      isSafeHttpUrl(extra.canonical_url)
    ) {
      return extra.canonical_url.trim()
    }

    const awemeId =
      typeof extra.aweme_id === 'string' ? extra.aweme_id.trim() : ''
    if (awemeId && /^\d+$/.test(awemeId)) {
      const pathKind =
        media.type === 'image' || media.type === 'live' ? 'note' : 'video'
      return `https://www.douyin.com/${pathKind}/${awemeId}`
    }

    const noteId = typeof extra.note_id === 'string' ? extra.note_id.trim() : ''
    if (noteId && /^[0-9a-fA-F]{24}$/.test(noteId)) {
      const xsecToken =
        typeof extra.xsec_token === 'string' ? extra.xsec_token.trim() : ''
      const xsecSource =
        typeof extra.xsec_source === 'string' ? extra.xsec_source.trim() : ''
      if (xsecToken) {
        const qs = new URLSearchParams({ xsec_token: xsecToken })
        if (xsecSource) qs.set('xsec_source', xsecSource)
        return `https://www.xiaohongshu.com/explore/${noteId}?${qs.toString()}`
      }
      return `https://www.xiaohongshu.com/explore/${noteId}`
    }

    if (
      typeof extra.webpage_url === 'string' &&
      isSafeHttpUrl(extra.webpage_url)
    ) {
      return extra.webpage_url.trim()
    }

    if (isBilibiliPayload(media)) {
      const biliUrl = resolveCanonicalBilibiliUrl(media, extra, sourceUrl)
      if (isSafeHttpUrl(biliUrl)) return biliUrl
    }

    const songId = typeof extra.song_id === 'string' ? extra.song_id.trim() : ''
    if (songId && isNeteaseMusicPayload(media)) {
      return `https://music.163.com/#/song?id=${songId}`
    }

    const tweetId =
      typeof extra.tweet_id === 'string' ? extra.tweet_id.trim() : ''
    if (tweetId && /^\d+$/.test(tweetId)) {
      const snRaw =
        typeof extra.screen_name === 'string' && extra.screen_name.trim()
          ? extra.screen_name.trim()
          : media.author?.id || ''
      const sn = snRaw.replace(/^@/, '')
      const ownerSeg = /^[A-Za-z0-9_]{1,15}$/.test(sn) ? sn : 'i'
      return `https://x.com/${ownerSeg}/status/${tweetId}`
    }
  }

  return extractFirstSafeHttpUrl(sourceUrl)
}

export function resolveMediaPlatform(
  media: MediaData,
  platformHint?: string,
  sourceUrl?: string,
): PlatformId | 'auto' | string {
  if (isBilibiliPayload(media, platformHint)) return 'bilibili'
  if (isNeteaseMusicPayload(media, platformHint)) return 'netease'
  if (platformHint && platformHint !== 'auto') return platformHint
  if (isTwitterPayload(media, platformHint, sourceUrl)) return 'twitter'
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
  needVip: boolean
  needLogin: boolean
}

export interface UnifiedBilibiliQualityTier {
  qn: number
  label: string
  rawLabel: string
  desc: string
  unlocked: boolean
  needVip: boolean
  needLogin: boolean
  codecs: string[]
  streams: NormalizedVideoStream[]
}

const BILIBILI_QUALITY_LABELS: Readonly<Record<number, string>> = {
  127: '8K 超高清',
  126: '杜比视界',
  125: 'HDR 真彩',
  122: '4K SDR',
  120: '4K 超清',
  116: '1080P 60帧',
  112: '1080P+ 高码率',
  100: 'AI 智能修复',
  80: '1080P 高清',
  74: '720P 60帧',
  64: '720P 高清',
  32: '480P 清晰',
  16: '360P 流畅',
  6: '240P 极速',
}

export function inferBilibiliQN(qn?: number, rawLabel?: string): number {
  const numQn = Number(qn || 0)
  if (Number.isFinite(numQn) && numQn > 0) return numQn
  const s = String(rawLabel || '')
    .trim()
    .toLowerCase()
  if (!s) return 0
  if (/^\d+$/.test(s)) {
    const parsed = Number.parseInt(s, 10)
    return parsed > 0 ? parsed : 0
  }
  if (s.includes('8k')) return 127
  if (s.includes('dolby') || s.includes('杜比')) return 126
  if (s.includes('hdr')) return 125
  if (s.includes('4k sdr') || s.includes('4ksdr') || s.includes('4k_sdr')) {
    return 122
  }
  if (s.includes('4k') || s.includes('2160p')) return 120
  if (s.includes('1080p60') || s.includes('1080p 60')) return 116
  if (s.includes('1080p+') || s.includes('高码率')) return 112
  if (s === 'ai' || s.includes('智能修复')) return 100
  if (s.includes('1080p')) return 80
  if (s.includes('720p60') || s.includes('720p 60')) return 74
  if (s.includes('720p')) return 64
  if (s.includes('480p')) return 32
  if (s.includes('360p')) return 16
  if (s.includes('240p')) return 6
  return 0
}

export function isBilibiliVipQuality(
  qn?: number,
  rawLabel?: string,
  explicitNeedVip?: boolean,
): boolean {
  if (explicitNeedVip === true) return true
  const resolved = inferBilibiliQN(qn, rawLabel)
  return resolved === 100 || resolved >= 112
}

export function isBilibiliLoginQuality(
  qn?: number,
  rawLabel?: string,
  explicitNeedLogin?: boolean,
  explicitNeedVip?: boolean,
): boolean {
  if (isBilibiliVipQuality(qn, rawLabel, explicitNeedVip)) return false
  if (explicitNeedLogin === true) return true
  const resolved = inferBilibiliQN(qn, rawLabel)
  return resolved === 74 || resolved === 80
}

export function isBilibiliVipAudioTrack(id?: number): boolean {
  const numId = Number(id || 0)
  return numId === 30250 || numId === 30251 || numId === 30255
}

export function formatBilibiliQualityDisplay(
  qn?: number,
  desc?: string,
  rawLabel?: string,
): string {
  const resolved = inferBilibiliQN(qn, rawLabel || desc)
  if (resolved > 0 && BILIBILI_QUALITY_LABELS[resolved]) {
    return BILIBILI_QUALITY_LABELS[resolved]
  }
  const cleanDesc = String(desc || '').trim()
  if (cleanDesc) return cleanDesc
  const cleanLabel = String(rawLabel || '').trim()
  if (cleanLabel) return cleanLabel
  return resolved > 0 ? `QN ${resolved}` : '默认画质'
}

export function formatVideoCodecLabel(codec?: string): string {
  const c = String(codec || '')
    .trim()
    .toLowerCase()
  if (!c) return ''
  if (c === 'h264' || c.startsWith('avc')) return 'H.264'
  if (c === 'h265' || c.startsWith('hev') || c.startsWith('hvc')) {
    return 'H.265'
  }
  if (c === 'av1' || c.startsWith('av01')) return 'AV1'
  return c.toUpperCase()
}

export function formatBitrateLabel(bps?: number): string {
  const n = Number(bps || 0)
  if (!Number.isFinite(n) || n <= 0) return ''
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(1)} Mbps`
  }
  return `${Math.round(n / 1000)} kbps`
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
      codecs?: string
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
    const rawLabel = item.label || item.quality || dv?.label || fallbackLabel
    const rawQn = Number(item.id || item.qn || dv?.id || dv?.qn || 0)
    const resolvedQn = inferBilibiliQN(rawQn, rawLabel)
    streams.push({
      url: item.url,
      qn: resolvedQn,
      label: rawLabel,
      width: Number(item.width || dv?.width || 0),
      height: Number(item.height || dv?.height || 0),
      frameRate: item.frame_rate || dv?.frame_rate || '',
      codec: item.codec || item.codecs || dv?.codec || dv?.codecs || '',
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
        codec: tr.codec || tr.codecs || '',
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
    loadedStreams
      .map((s) => inferBilibiliQN(s.qn, s.label))
      .filter((qn) => qn > 0),
  )

  const result: NormalizedAvailableQualityTier[] = []
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue
    const rec = item as unknown as Record<string, unknown>
    const rawId = Number(item.id ?? item.qn ?? rec.id ?? 0)
    const label = typeof item.label === 'string' ? item.label : ''
    const desc = typeof item.desc === 'string' ? item.desc : ''
    const id = inferBilibiliQN(rawId, label || desc)
    const unlocked = Boolean(item.unlocked)
    const needVip = isBilibiliVipQuality(id, label || desc, item.need_vip)
    const needLogin = isBilibiliLoginQuality(
      id,
      label || desc,
      item.need_login,
      item.need_vip,
    )
    if (!unlocked || (id > 0 && !loadedQNs.has(id))) {
      result.push({
        id,
        label: formatBilibiliQualityDisplay(id, desc, label),
        desc,
        unlocked,
        needVip,
        needLogin,
      })
    }
  }
  return result
}

export function buildUnifiedBilibiliQualityTiers(
  availableQualities?: BilibiliAvailableQuality[],
  loadedStreams: NormalizedVideoStream[] = [],
): UnifiedBilibiliQualityTier[] {
  const byQn = new Map<number, UnifiedBilibiliQualityTier>()

  if (Array.isArray(availableQualities)) {
    for (const item of availableQualities) {
      if (!item || typeof item !== 'object') continue
      const rec = item as unknown as Record<string, unknown>
      const rawId = Number(item.id ?? item.qn ?? rec.id ?? 0)
      const rawLabel = typeof item.label === 'string' ? item.label : ''
      const desc = typeof item.desc === 'string' ? item.desc : ''
      const qn = inferBilibiliQN(rawId, rawLabel || desc)
      if (qn <= 0) continue

      const codecs = Array.isArray(item.codecs)
        ? item.codecs.filter((c): c is string => Boolean(c))
        : []
      const needVip = isBilibiliVipQuality(
        qn,
        rawLabel || desc,
        item.need_vip,
      )
      const needLogin = isBilibiliLoginQuality(
        qn,
        rawLabel || desc,
        item.need_login,
        item.need_vip,
      )
      const existing = byQn.get(qn)
      if (!existing) {
        byQn.set(qn, {
          qn,
          label: formatBilibiliQualityDisplay(qn, desc, rawLabel),
          rawLabel: rawLabel || String(qn),
          desc,
          unlocked: Boolean(item.unlocked),
          needVip,
          needLogin,
          codecs: [...codecs],
          streams: [],
        })
      } else {
        existing.unlocked = existing.unlocked || Boolean(item.unlocked)
        existing.needVip = existing.needVip || needVip
        existing.needLogin = !existing.needVip && (existing.needLogin || needLogin)
        if (!existing.desc && desc) existing.desc = desc
        for (const c of codecs) {
          if (!existing.codecs.includes(c)) existing.codecs.push(c)
        }
      }
    }
  }

  let fallbackSyntheticKey = -1
  for (const st of loadedStreams) {
    const inferredQn = inferBilibiliQN(st.qn, st.label)
    const key = inferredQn > 0 ? inferredQn : fallbackSyntheticKey--
    let tier = byQn.get(key)
    if (!tier) {
      const needVip = isBilibiliVipQuality(inferredQn, st.label)
      const needLogin = isBilibiliLoginQuality(inferredQn, st.label)
      tier = {
        qn: inferredQn,
        label:
          inferredQn > 0
            ? formatBilibiliQualityDisplay(inferredQn, '', st.label)
            : st.label || '默认画质',
        rawLabel: st.label || (inferredQn > 0 ? String(inferredQn) : ''),
        desc: '',
        unlocked: true,
        needVip,
        needLogin,
        codecs: [],
        streams: [],
      }
      byQn.set(key, tier)
    } else {
      tier.unlocked = true
    }
    tier.streams.push(st)
    if (st.codec && !tier.codecs.includes(st.codec)) {
      tier.codecs.push(st.codec)
    }
  }

  return [...byQn.values()].toSorted((a, b) => b.qn - a.qn)
}

// ==================== Bilibili URLs & Episodes ====================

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
        seasonId: ep.season_id,
        page: pageNum,
        duration: ep.duration,
        durationFormat: ep.duration_format || formatDuration(ep.duration),
        cover: ep.cover || '',
        url: ep.url || fallbackUrl,
        badge: ep.badge || '',
        author: ep.author || '',
        pubTime: ep.pub_time,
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
        duration: pg.duration,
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
      duration: ep.duration,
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

// ==================== Unified Multi-Resource Slide Extractor (Immersive Stream & Cards) ====================

export interface WorkMediaSlideItem {
  id: string
  kind: 'video' | 'image' | 'live'
  /** Raw upstream video URL (present for `video` and `live`). */
  videoUrl: string
  /** Raw upstream primary image or video poster/cover URL. */
  imageUrl: string
  /** Ordered raw HTTP(S) image fallback candidates (e.g. Twitter ?name=orig -> 4096x4096 -> large). */
  imageFallbacks: string[]
  width?: number
  height?: number
  durationSec?: number
  qualityLabel?: string
  isGif?: boolean
}

export function expandMediaImageFallbacks(rawUrl?: string | null): string[] {
  if (!isSafeHttpUrl(rawUrl)) return []
  const trimmed = rawUrl.trim()
  if (!/pbs\.twimg\.com\/media\//i.test(trimmed)) {
    return [trimmed]
  }
  const out = [trimmed]
  if (/[?&]name=orig\b/i.test(trimmed)) {
    out.push(trimmed.replace(/([?&]name=)orig\b/i, '$14096x4096'))
    out.push(trimmed.replace(/([?&]name=)orig\b/i, '$1large'))
  }
  return out
}

function dedupeSafeHttpUrls(urls: ReadonlyArray<string | undefined | null>): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of urls) {
    if (!isSafeHttpUrl(raw)) continue
    const clean = raw.trim()
    if (!seen.has(clean)) {
      seen.add(clean)
      out.push(clean)
    }
  }
  return out
}

/**
 * Unpacks ALL non-comment media resources contained inside a single `MediaData` work
 * in original sequence order — including multi-video tweets, mixed video + photo tweets,
 * multi-image galleries, and Live Photo pairs.
 */
export function extractWorkMediaSlides(
  work?: MediaData | null,
): WorkMediaSlideItem[] {
  if (!work) return []
  const extra = work.extra && typeof work.extra === 'object' ? work.extra : {}
  const coverUrl = isSafeHttpUrl(work.cover) ? work.cover.trim() : ''
  const contentType = String(extra.content_type || '').toLowerCase()
  const workIsGif = contentType === 'animated_gif' || Boolean(extra.is_gif)

  // 1. Prefer structured `extra.media_items` when non-comment work resources are present
  // (preserves exact interleaving of mixed video + image posts on X / Douyin).
  if (Array.isArray(extra.media_items) && extra.media_items.length > 0) {
    const primaryItems = extra.media_items.filter((it) => {
      if (!it || typeof it !== 'object') return false
      if (it.comment_meta) return false
      const kind = String(it.kind || it.type || '').toLowerCase()
      return !kind.startsWith('comment_')
    })

    if (primaryItems.length > 0) {
      const extracted: WorkMediaSlideItem[] = []
      primaryItems.forEach((item, idx) => {
        const rawKind = String(item.kind || item.type || '').toLowerCase()
        const vidCands = Array.isArray(item.video_candidates)
          ? item.video_candidates
          : []
        const imgCands = Array.isArray(item.image_candidates)
          ? item.image_candidates
          : []

        if (rawKind === 'video' || (rawKind !== 'live' && vidCands.length > 0 && imgCands.length === 0)) {
          const videoUrl =
            (isSafeHttpUrl(item.original_url) ? item.original_url.trim() : '') ||
            (isSafeHttpUrl(vidCands[0]?.url) ? vidCands[0].url.trim() : '') ||
            (idx === 0 && isSafeHttpUrl(work.url) ? work.url.trim() : '')
          if (!videoUrl) return

          const posterRaw =
            (isSafeHttpUrl(item.preview_url) ? item.preview_url.trim() : '') ||
            (idx === 0 ? coverUrl : '')
          const durMs = vidCands[0]?.duration_ms
          const durationSec =
            typeof durMs === 'number' && durMs > 0
              ? Math.round(durMs / 1000)
              : idx === 0
                ? (work.duration ?? undefined)
                : undefined

          extracted.push({
            id: item.id || `vid_${idx + 1}`,
            kind: 'video',
            videoUrl,
            imageUrl: posterRaw,
            imageFallbacks: dedupeSafeHttpUrls([
              ...expandMediaImageFallbacks(posterRaw),
              idx === 0 ? coverUrl : '',
            ]),
            width: item.width || vidCands[0]?.width,
            height: item.height || vidCands[0]?.height,
            durationSec,
            qualityLabel:
              vidCands[0]?.quality || (idx === 0 ? work.quality : undefined),
            isGif: workIsGif && primaryItems.length === 1,
          })
          return
        }

        if (rawKind === 'live') {
          const lpFallback = work.live_photo?.[idx]
          const imageUrl =
            (isSafeHttpUrl(imgCands[0]?.url) ? imgCands[0].url.trim() : '') ||
            (isSafeHttpUrl(item.preview_url) ? item.preview_url.trim() : '') ||
            (isSafeHttpUrl(lpFallback?.image) ? lpFallback.image.trim() : '')
          const videoUrl =
            (isSafeHttpUrl(vidCands[0]?.url) ? vidCands[0].url.trim() : '') ||
            (isSafeHttpUrl(item.original_url) ? item.original_url.trim() : '') ||
            (isSafeHttpUrl(lpFallback?.video) ? lpFallback.video.trim() : '')
          if (!imageUrl && !videoUrl) return

          extracted.push({
            id: item.id || `live_${idx + 1}`,
            kind: 'live',
            videoUrl,
            imageUrl,
            imageFallbacks: dedupeSafeHttpUrls([
              ...expandMediaImageFallbacks(imageUrl),
              ...imgCands.map((c) => c.url),
              item.preview_url,
              idx === 0 ? coverUrl : '',
            ]),
            width: item.width,
            height: item.height,
          })
          return
        }

        const cands = dedupeSafeHttpUrls([
          ...expandMediaImageFallbacks(item.original_url),
          ...imgCands.flatMap((c) => expandMediaImageFallbacks(c.url)),
          ...expandMediaImageFallbacks(item.preview_url),
          idx === 0 ? coverUrl : '',
        ])
        if (cands.length === 0) return

        extracted.push({
          id: item.id || `img_${idx + 1}`,
          kind: 'image',
          videoUrl: '',
          imageUrl: cands[0],
          imageFallbacks: cands,
          width: item.width || imgCands[0]?.width,
          height: item.height || imgCands[0]?.height,
        })
      })

      if (extracted.length > 0) {
        return extracted
      }
    }
  }

  // 2. Live Photo array fallback
  const validLives = Array.isArray(work.live_photo)
    ? work.live_photo.filter(
        (lp) => lp && (isSafeHttpUrl(lp.image) || isSafeHttpUrl(lp.video)),
      )
    : []
  if (work.type === 'live' && validLives.length > 0) {
    return validLives.map((lp, idx) => {
      const img = isSafeHttpUrl(lp.image)
        ? lp.image.trim()
        : isSafeHttpUrl(work.images?.[idx])
          ? work.images[idx].trim()
          : ''
      const vid = isSafeHttpUrl(lp.video) ? lp.video.trim() : ''
      return {
        id: `live_${idx + 1}`,
        kind: 'live' as const,
        videoUrl: vid,
        imageUrl: img,
        imageFallbacks: dedupeSafeHttpUrls([
          ...expandMediaImageFallbacks(img),
          work.images?.[idx],
          idx === 0 ? coverUrl : '',
        ]),
      }
    })
  }

  // 3. Standard Video + Images / Mixed Images fallback
  const slides: WorkMediaSlideItem[] = []
  const isPureAudio = isNeteaseMusicPayload(work)

  if (!isPureAudio && isSafeHttpUrl(work.url)) {
    slides.push({
      id: 'vid_primary',
      kind: 'video',
      videoUrl: work.url.trim(),
      imageUrl: coverUrl,
      imageFallbacks: expandMediaImageFallbacks(coverUrl),
      durationSec: work.duration ?? undefined,
      qualityLabel: work.quality || undefined,
      isGif: workIsGif,
    })
  }

  const rawImages =
    Array.isArray(work.images) && work.images.length > 0
      ? work.images
      : Array.isArray(extra.mixed_images)
        ? extra.mixed_images
        : []

  rawImages.forEach((rawImg, idx) => {
    if (!isSafeHttpUrl(rawImg)) return
    const fallbacks = dedupeSafeHttpUrls([
      ...expandMediaImageFallbacks(rawImg),
      idx === 0 && slides.length === 0 ? coverUrl : '',
    ])
    if (fallbacks.length === 0) return
    slides.push({
      id: `img_${idx + 1}`,
      kind: 'image',
      videoUrl: '',
      imageUrl: fallbacks[0],
      imageFallbacks: fallbacks,
    })
  })

  if (slides.length === 0 && coverUrl) {
    const fallbacks = expandMediaImageFallbacks(coverUrl)
    slides.push({
      id: 'cover_fallback',
      kind: 'image',
      videoUrl: '',
      imageUrl: fallbacks[0] || coverUrl,
      imageFallbacks: fallbacks.length > 0 ? fallbacks : [coverUrl],
    })
  }

  return slides
}

export function isCoarseOrMobileViewport(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false
  }
  return window.matchMedia('(max-width: 767px), (pointer: coarse)').matches
}

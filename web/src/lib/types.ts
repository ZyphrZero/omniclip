// Unified Video Parsing JSON Format 3.0 contracts, 3-Domain / 9-Sub-Workspace Studio routing types,
// staged handoff & filename template types, Bilibili high-speed download DTOs,
// and Web QR authentication session types.

export type PlatformId =
  | 'douyin'
  | 'douyinhome'
  | 'xiaohongshu'
  | 'bilibili'
  | 'kuaishou'
  | 'weibo'
  | 'doubao'
  | 'jimeng'
  | 'netease'
  | 'toutiao'
  | 'pipixia'
  | 'pipigx'
  | 'zuiyou'
  | 'twitter'

export type SingleRoutePlatform = 'auto' | Exclude<PlatformId, 'douyinhome'>

export type QRAuthPlatform = 'douyin' | 'xiaohongshu' | 'bilibili' | 'netease'

// ==================== Two-Tier 3-Domain / 9-Sub-Workspace Routing ====================

export type WorkspaceView = 'parse' | 'bili' | 'settings'

export type ParseSubView = 'single' | 'batch' | 'author'

export type BiliSubView = 'parser' | 'active' | 'completed' | 'defaults'

export type SettingsSubView = 'sessions'

export type WorkspaceSubView = ParseSubView | BiliSubView | SettingsSubView

export interface WorkspaceSubViewMap {
  parse: ParseSubView
  bili: BiliSubView
  settings: SettingsSubView
}

export type StudioRoute =
  | { view: 'parse'; sub: ParseSubView }
  | { view: 'bili'; sub: BiliSubView }
  | { view: 'settings'; sub: SettingsSubView }

/** Legacy flat tab union retained as a compatibility alias during feature migration. */
export type StudioTab =
  | 'single'
  | 'batch'
  | 'downloads'
  | 'douyinhome'
  | 'auth'

export type ThemeMode = 'dark' | 'light'

export type ServerHealthStatus =
  | 'connecting'
  | 'online'
  | 'auth_required'
  | 'offline'

export type AuthGateStatus = 'checking' | 'locked' | 'unlocked' | 'offline'

// ==================== Unified JSON Format 3.0 Envelope ====================

export type StandardStatusCode = 200 | 400 | 401 | 404 | 429 | 500 | 504

export interface ApiEnvelope<T = unknown> {
  code: number
  msg: string
  data: T
  pagination?: DouyinHomePagination
  [key: string]: unknown
}

export interface ApiResult<T = unknown> {
  ok: boolean
  httpStatus: number
  code: number
  msg: string
  data: T
  raw: ApiEnvelope<T>
  isServerApiKeyUnauthorized: boolean
}

// ==================== Unified JSON Format 3.0 MediaData ====================

export type MediaType = 'video' | 'image' | 'live'

export interface MediaAuthor {
  name: string
  id: string
  avatar: string
}

export interface LivePhotoItem {
  image: string
  video: string
}

export interface VideoBackupItem {
  id?: number
  label: string
  quality: string
  url: string
  bit_rate?: number
  bandwidth?: number
  width: number
  height: number
  frame_rate?: string
  format: string
  codec: string
  quality_type?: number
  gear_name?: string
  size: number
  size_label: string
}

export interface MediaMusic {
  title?: string
  author?: string
  url?: string
  cover?: string
}

export interface MediaStatistics {
  play_count?: number | null
  digg_count?: number | null
  comment_count?: number | null
  collect_count?: number | null
  share_count?: number | null
  interact_count?: number | null
  interact_rate?: number | null
  finish_rate?: number | null
}

export interface MediaCopywriting {
  tags?: string[]
  [key: string]: unknown
}

// ==================== Comments & Comment Media ====================

export interface CommentMediaCandidate {
  url: string
  width?: number
  height?: number
  format?: string
  quality?: string
  codec?: string
  bit_rate?: number
  duration_ms?: number
  original?: boolean
}

export interface CommentMediaMeta {
  comment_id?: string
  user_id?: string
  user_name?: string
  content?: string
}

export interface CommentMediaItem {
  id: string
  index?: number
  kind?: string
  type?: string
  width?: number
  height?: number
  original_url?: string
  preview_url?: string
  image_candidates?: CommentMediaCandidate[]
  video_candidates?: CommentMediaCandidate[]
  comment_meta?: CommentMediaMeta
}

export interface CommentItem {
  id?: string
  user_name?: string
  user_id?: string
  avatar?: string
  content?: string
  publish_time?: string
  create_time?: number
  like_count?: number
  ip_location?: string
  media_ids?: string[]
  sub_comments?: CommentItem[]
}

export interface CommentStatus {
  source?: string
  total?: number
  fetched_pages?: number
  has_more?: boolean
  picture_count?: number
  live_photo_count?: number
  error_reason?: string
}

// ==================== Bilibili Extra, Streams & Unified Episode Types ====================

export type BilibiliContentType =
  | 'ugc'
  | 'bangumi'
  | 'cheese'
  | 'space'
  | 'favlist'
  | 'season'
  | 'series'
  | (string & {})

export interface BilibiliDashVideoStream {
  id?: number
  qn?: number
  label?: string
  quality?: string
  url: string
  bandwidth?: number
  bit_rate?: number
  width?: number
  height?: number
  frame_rate?: string
  codec?: string
  codecs?: string
  codecid?: number
  format?: string
  size?: number
  size_label?: string
}

export interface BilibiliDashAudioStream {
  id: number
  label?: string
  url: string
  bandwidth?: number
  codec?: string
  codecs?: string
  format?: string
}

/**
 * Matches Go `AvailableQuality` (`{ id, label, desc, codecs, unlocked }`) returned in
 * `POST /api/v1/parse/bilibili` `data.extra.available_qualities`, with optional `qn` alias.
 */
export interface BilibiliAvailableQuality {
  id: number
  qn?: number
  label: string
  desc?: string
  codecs?: string[]
  unlocked: boolean
  need_login?: boolean
  need_vip?: boolean
}

export interface BilibiliPageItem {
  index?: number
  page: number
  cid?: number | string
  title?: string
  part?: string
  duration?: number
  duration_format?: string
}

/**
 * Matches Go `UnifiedEpisode` returned in `data.extra.episodes` across all 7 Bilibili content types
 * (`ugc`, `bangumi`, `cheese`, `favlist`, `season`, `series`, `space`).
 */
export interface UnifiedBilibiliEpisode {
  index: number
  content_type?: BilibiliContentType
  section?: string
  title: string
  part?: string
  bvid?: string
  aid?: string | number
  cid?: string | number
  ep_id?: string | number
  season_id?: string | number
  page?: number
  duration?: number
  duration_format?: string
  cover?: string
  url: string
  badge?: string
  author?: string
  pub_time?: string
}

export interface BilibiliEpisodeItem {
  index?: number
  content_type?: BilibiliContentType
  section?: string
  title?: string
  part?: string
  bvid?: string
  aid?: number | string
  cid?: number | string
  ep_id?: number | string
  season_id?: number | string
  page?: number
  duration?: number
  duration_format?: string
  cover?: string
  url?: string
  badge?: string
  author?: string
  pub_time?: string
}

export interface NormalizedBilibiliEpisode {
  index: number
  contentType: BilibiliContentType
  section: string
  title: string
  part: string
  bvid: string
  aid: number | string
  cid: number | string
  epId: number | string
  seasonId?: number | string
  page: number
  duration?: number
  durationFormat: string
  cover: string
  url: string
  badge: string
  author: string
  pubTime?: string
}

export interface BilibiliCollectionInfo {
  type?: string
  id?: number | string
  mid?: number | string
  title?: string
  cover?: string
  author?: string
  author_id?: number | string
  total?: number
  page?: number
  page_size?: number
  has_more?: boolean
  [key: string]: unknown
}

export interface BilibiliSeasonInfo {
  title?: string
  episodes?: BilibiliEpisodeItem[]
  [key: string]: unknown
}

export interface MediaExtra {
  // Common 3.0 extensions
  statistics?: MediaStatistics
  copywriting?: MediaCopywriting

  // Comments & comment media (Douyin / Xiaohongshu / X)
  comments?: CommentItem[]
  comment_status?: CommentStatus
  media_items?: CommentMediaItem[]
  mixed_images?: string[]

  // NetEase Cloud Music extensions
  song_id?: string
  album?: string
  br?: number
  encode_type?: string
  level?: string
  level_label?: string
  lyric?: string
  tlyric?: string
  is_trial?: boolean

  // Bilibili extensions (IDs may serialize as strings or numbers in Go)
  content_type?: BilibiliContentType
  bvid?: string
  aid?: number | string
  cid?: number | string
  ep_id?: number | string
  season_id?: number | string
  media_id?: number | string
  page?: number
  total_pages?: number
  total_episodes?: number
  part?: string
  stream_mode?: 'dash' | 'mp4' | string
  is_vip_required?: boolean
  webpage_url?: string
  series_title?: string
  available_codecs?: string[]
  dash_video?: BilibiliDashVideoStream[]
  dash_audio?: BilibiliDashAudioStream[]
  available_qualities?: BilibiliAvailableQuality[]
  episodes?: BilibiliEpisodeItem[]
  pages?: BilibiliPageItem[]
  season?: BilibiliSeasonInfo
  collection?: BilibiliCollectionInfo
  has_more?: boolean
  total_count?: number
  current_page?: number
  page_size?: number

  [key: string]: unknown
}

export interface MediaData {
  type: MediaType
  title: string
  desc: string
  author: MediaAuthor
  cover: string
  url: string | null
  quality: string
  duration: number | null
  size: number
  size_label: string
  create_time: number
  publish_time: string
  images: string[]
  live_photo: LivePhotoItem[]
  video_backup?: VideoBackupItem[]
  music: MediaMusic
  extra: MediaExtra
}

// ==================== Bilibili Staged Parse-First Handoff & Filename Templates ====================

/**
 * Payload passed to `stageToBiliDownloader(...)` when handing Bilibili items from `parse/single`
 * or `parse/batch` into `bili/parser` (`链接解析与选集`).
 * NEVER triggers `POST /api/v1/bilibili/downloads` automatically.
 */
export interface BiliStagedHandoffInput {
  /** Pre-parsed 3.0 MediaData from `parse/single` for zero-refetch hydration into Episode Selection. */
  seedMedia?: MediaData
  /** Optional raw 3.0 response envelope accompanying `seedMedia`. */
  rawResponse?: unknown
  /** Original share text / URL / bare ID associated with `seedMedia` or single link handoff. */
  sourceUrl?: string
  /** Multi-link list (e.g. from `parse/batch`) to populate and parse into episode tables in `bili/parser`. */
  urls?: string[]
}

export interface BiliStagedHandoff extends BiliStagedHandoffInput {
  id: string
  timestamp: number
}

export interface BiliFilenameTemplateVars {
  title?: string
  part?: string
  bvid?: string
  aid?: string | number
  cid?: string | number
  ep_id?: string | number
  season_id?: string | number
  page?: number
  total_pages?: number
  quality?: string
  codec?: string
  author?: string
  series_title?: string
  publish_date?: string
  index?: number
}

export interface BiliFilenameTokenDef {
  token: string
  label: string
  description: string
  example: string
}

// ==================== Single Parse Advanced Options & Session History ====================

export type VideoQualityOption =
  | 'auto'
  | '8k'
  | 'dolby'
  | 'hdr'
  | '4k'
  | '1080p60'
  | '1080p+'
  | '1080p'
  | '720p'
  | '480p'
  | '360p'
  | 'original'

export type VideoCodecOption = '' | 'h264' | 'h265' | 'av1'

export type BilibiliStreamFormatOption = 'auto' | 'dash' | 'mp4'

export type XiaohongshuImageFormatOption = '' | 'orig' | 'png' | 'webp' | 'jpg'

export type NeteaseLevelOption =
  | ''
  | 'standard'
  | 'exhigh'
  | 'lossless'
  | 'hires'
  | 'sky'
  | 'jyeffect'
  | 'jymaster'

export type DoubaoModeOption = '' | 'video' | 'duihua'

export interface AdvancedParseOptions {
  quality: VideoQualityOption | string
  codec: VideoCodecOption | string
  format: BilibiliStreamFormatOption | string
  p: string
  image_format: XiaohongshuImageFormatOption | string
  probe_size: boolean
  include_comments: boolean
  comment_max_pages: string
  level: NeteaseLevelOption | string
  mode: DoubaoModeOption | string
  initial_state: string
  comments_data: string
}

export interface SessionHistoryEntry {
  id: string
  title: string
  media: MediaData
  raw: ApiEnvelope<MediaData>
  platform: PlatformId | 'auto'
  input: string
  timestamp: number
}

// ==================== Server Info, Batch & Douyin Home ====================

export interface RootServiceInfo {
  service: string
  version: string
  endpoints: string[]
}

export interface HealthzInfo {
  status: string
  platforms: number
  timestamp: string
}

export interface RegisteredPlatformInfo {
  name: PlatformId | string
  label: string
  aliases?: string[]
  domains?: string[]
  requires_cookie?: boolean
  supported_types?: string[]
}

export interface PlatformsDiscoveryData {
  count: number
  platforms: RegisteredPlatformInfo[]
}

export interface BatchExtractItem {
  index: number
  raw: string
  url: string
  platform: PlatformId | string
  is_short: boolean
}

export interface BatchExtractData {
  count: number
  items: BatchExtractItem[]
}

export interface BatchParseItemResult {
  index: number
  input_url: string
  platform: PlatformId | string
  code: number
  msg: string
  data: MediaData | unknown[]
}

export interface BatchParseData {
  total: number
  succeeded: number
  failed: number
  items: BatchParseItemResult[]
}

export interface TwitterUserProfile {
  screen_name: string
  rest_id: string
  name: string
  statuses_count: number
  media_count: number
  avatar_url: string
  banner_url?: string
  description: string
}

export interface DouyinHomePagination {
  sec_uid?: string
  max_cursor?: number | string
  has_more?: boolean
  count?: number
  total?: number
  cursor?: string
  mode?: string
  screen_name?: string
  user_id?: string
  query?: string
  profile?: TwitterUserProfile
}

export interface DouyinHomeRequestParams {
  url?: string
  id?: string
  sec_uid?: string
  max_cursor?: string | number
  count?: number
  image_format?: string
}

export type TwitterTimelineMode =
  | 'media'
  | 'retweet'
  | 'highlights'
  | 'likes'
  | 'search'
  | 'media_latest'

export interface TwitterTimelineRequestParams {
  url?: string
  id?: string
  screen_name?: string
  user_id?: string
  query?: string
  filter?: string
  mode?: TwitterTimelineMode | string
  cursor?: string
  time_range?: string
  count?: number
  image_format?: string
}

// ==================== Web QR Authentication Types ====================

export interface AuthSessionUser {
  user_id?: string
  nickname?: string
  avatar?: string
}

export interface AuthSessionInfo {
  platform?: QRAuthPlatform | string
  logged_in: boolean
  browser_available?: boolean
  persisted?: boolean
  updated_at?: string
  user?: AuthSessionUser | null
  primary_scope?: string
  scopes?: string[]
  cookie_names?: string[]
  site?: string
}

export interface QRCodeCreateData {
  session_id: string
  qr_id?: string
  status?: string
  qr_image?: string
  image_url?: string
  qr_url?: string
  expires_in?: number
  created_at?: string
  site?: string
  message?: string
}

export type QRCodePollStatus =
  | 'waiting'
  | 'scanned'
  | 'confirmed'
  | 'expired'
  | 'verification_required'
  | 'network_restricted'
  | (string & {})

export interface QRCodeStatusData {
  session_id?: string
  status: QRCodePollStatus
  message?: string
  expires_in?: number
  logged_in?: boolean
  session?: AuthSessionInfo
}

export interface AuthReturnContext {
  returnRoute?: StudioRoute
  returnTab?: StudioTab
  onLoginSuccess?: () => void
}

export interface OpenAuthOptions extends AuthReturnContext {
  autoStartQR?: boolean
}

// ==================== Bilibili High-Speed Download Types ====================

export type BilibiliDownloadMode = 'video_audio' | 'video_only' | 'audio_only'

export type BilibiliDownloadContainer = 'mp4' | 'mkv'

export type BilibiliDownloadAudioFormat = 'original' | 'mp3'

export type BilibiliSubtitleFormat = 'srt' | 'ass' | 'json'

export type BilibiliDanmakuFormat = 'xml' | 'ass'

export type BilibiliMetadataFormat = 'nfo' | 'json'

export type BilibiliDownloadMuxer = 'ffmpeg' | 'fmp4' | 'direct' | (string & {})

export type BilibiliDownloadStatus =
  | 'queued'
  | 'resolving'
  | 'downloading'
  | 'merging'
  | 'assets'
  | 'paused'
  | 'completed'
  | 'failed'

export type BilibiliDownloadStage =
  | 'queued'
  | 'resolving'
  | 'video'
  | 'audio'
  | 'merging'
  | 'assets'
  | 'done'
  | 'paused'
  | 'failed'

export type BilibiliDownloadFilter =
  | 'all'
  | 'active'
  | 'paused'
  | 'completed'
  | 'failed'

export interface BilibiliDownloadExtras {
  cover: boolean
  embed_cover: boolean
  subtitles: boolean
  subtitle_format: BilibiliSubtitleFormat
  danmaku: boolean
  danmaku_format: BilibiliDanmakuFormat
  chapters: boolean
  metadata: boolean
  metadata_format: BilibiliMetadataFormat
}

export interface BilibiliDownloadPrefs {
  mode: BilibiliDownloadMode
  container: BilibiliDownloadContainer
  audio_format: BilibiliDownloadAudioFormat
  threads: number
  speed_limit_kb: number
  filename_template: string
  cdn_mirror_fallback: boolean
  quick_collapsed: boolean
  extras: BilibiliDownloadExtras
}

export interface BilibiliDownloadConfig {
  enabled: boolean
  ffmpeg_available: boolean
  ffmpeg_version: string
  mux_mode: string
  default_threads: number
  max_threads: number
  chunk_size_mb: number
  max_concurrency: number
  merge_concurrency: number
  speed_limit_kb: number
  default_filename_template: string
  cdn_mirror_fallback: boolean
}

export interface CreateBilibiliDownloadPayload {
  url?: string
  urls?: string[]
  quality?: string
  qn?: number
  codec?: string
  audio_id?: number
  mode?: BilibiliDownloadMode | string
  container?: BilibiliDownloadContainer | string
  audio_format?: BilibiliDownloadAudioFormat | string
  filename_template?: string
  threads?: number
  speed_limit_kb?: number
  cdn_mirror_fallback?: boolean
  prefer_mirror?: boolean
  extras?: Partial<BilibiliDownloadExtras>
}

export interface BilibiliDownloadAssetFile {
  kind: string
  name: string
  size: number
}

export interface BilibiliDownloadSummary {
  total: number
  queued: number
  active: number
  paused: number
  completed: number
  failed: number
}

export interface BilibiliDownloadTask {
  id: string
  url: string
  content_type: string
  title: string
  part: string
  author: string
  bvid: string
  aid: number
  cid: number
  ep_id: number
  page: number
  total_pages: number
  cover_url: string
  status: BilibiliDownloadStatus
  stage: BilibiliDownloadStage
  mode: BilibiliDownloadMode | string
  container: BilibiliDownloadContainer | string
  audio_format: BilibiliDownloadAudioFormat | string
  quality: string
  qn: number
  codec: string
  audio_id: number
  muxer: BilibiliDownloadMuxer
  threads: number
  speed_limit_kb: number
  filename_template: string
  total_bytes: number
  downloaded_bytes: number
  progress: number
  speed_bytes_per_sec: number
  eta_seconds: number
  cdn_host: string
  output_file: string
  output_size: number
  file_ready: boolean
  assets: BilibiliDownloadAssetFile[]
  warnings: string[]
  error: string
  created_at: string
  updated_at: string
  completed_at: string
}

export interface BilibiliDownloadListData {
  summary: BilibiliDownloadSummary
  tasks: BilibiliDownloadTask[]
}

export interface BilibiliDownloadCreateData {
  task: BilibiliDownloadTask | null
  tasks: BilibiliDownloadTask[]
}

export interface BilibiliDownloadDeleteData {
  id: string
  deleted: boolean
  files_removed: boolean
}

// ==================== Credentials, Modals & Lightbox ====================

export type CookiePlatformKey =
  | 'bilibili'
  | 'douyin'
  | 'xiaohongshu'
  | 'rednote'
  | 'netease'
  | 'doubao'
  | 'twitter'
  | 'weibo'
  | 'kuaishou'
  | 'toutiao'
  | 'jimeng'

export type CookiePlatformTabKey = Exclude<CookiePlatformKey, 'rednote'>

export type PlatformCookieMap = Partial<Record<CookiePlatformKey, string>>

export interface SessionCredentials {
  apiKey: string
  /** Strictly platform-isolated temporary cookies sent only to their matching platform requests. */
  platformCookies: PlatformCookieMap
  /** Doubao direct video share header `X-Tt-Token-Supplement` (mutually optional with Doubao Cookie). */
  tokenSupplement: string
}

export interface ProxyUrlOptions {
  audioUrl?: string
  platform?: PlatformId | 'auto' | string
  mediaType?: 'video' | 'image' | 'audio' | string
  download?: boolean
  filename?: string
}

export interface WorkDetailModalOptions {
  platform?: PlatformId | 'auto' | string
  sourceUrl?: string
  rawResponse?: unknown
  returnRoute?: StudioRoute
  returnTab?: StudioTab
  /** When `true` (e.g. from `bili/parser` episode preview), hides download/handoff actions for pure online playback. */
  previewOnly?: boolean
  onReparseWithParams?: (params: Record<string, string>) => void
}

export interface WorkDetailModalState extends WorkDetailModalOptions {
  open: boolean
  media: MediaData | null
}

export interface LightboxMediaItem {
  image: string
  video: string
}

export type LightboxInputItem =
  | string
  | { image?: string | null; video?: string | null }

export interface LightboxModalState {
  open: boolean
  items: LightboxMediaItem[]
  index: number
  platform: PlatformId | 'auto' | string
  liveOn: boolean
  initialFormat?: 'jpg' | 'png' | 'webp' | 'original'
}

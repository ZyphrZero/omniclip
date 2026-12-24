import type { ReactNode } from 'react'

import type {
  MediaData,
  VideoCodecOption,
  VideoQualityOption,
} from '@/lib/types'

export type RenderMediaCardFn = (props: {
  media: MediaData
  platformHint?: string
  rawResponse?: unknown
  onReparseEpisode?: (
    targetUrl: string,
    options?: {
      page?: number
      quality?: string
      codec?: string
      format?: string
    },
  ) => void
  compact?: boolean
  hidePlatformBadge?: boolean
  sourceUrl?: string
  previewOnly?: boolean
}) => ReactNode

export interface SingleParsePanelProps {
  renderMediaCard: RenderMediaCardFn
}

export interface SingleParseErrorState {
  code: number
  msg: string
  platform: string
  isServerApiKeyUnauthorized: boolean
}

export const VIDEO_QUALITY_OPTIONS: ReadonlyArray<{
  value: VideoQualityOption
  label: string
}> = [
  { value: 'auto', label: 'auto · 默认最高可用画质' },
  { value: '8k', label: '8K 超高清 (qn=127 · 大会员)' },
  { value: 'dolby', label: '杜比视界 (qn=126 · 大会员)' },
  { value: 'hdr', label: 'HDR 真彩 (qn=125 · 大会员)' },
  { value: '4k', label: '4K 超清 (qn=120 · 大会员)' },
  { value: '1080p60', label: '1080P 60帧 (qn=116 · 大会员)' },
  { value: '1080p+', label: '1080P+ 高码率 (qn=112 · 大会员)' },
  { value: '1080p', label: '1080P 高清 (qn=80 · 需登录)' },
  { value: '720p', label: '720P 高清 (qn=64)' },
  { value: '480p', label: '480P 清晰 (qn=32)' },
  { value: '360p', label: '360P 流畅 (qn=16)' },
  { value: 'original', label: 'original · 原画最高解锁' },
]

export const KNOWN_VIDEO_QUALITY_SET = new Set<string>(
  VIDEO_QUALITY_OPTIONS.map((item) => item.value),
)

export const VIDEO_CODEC_OPTIONS: ReadonlyArray<{
  value: Exclude<VideoCodecOption, ''>
  label: string
}> = [
  { value: 'h264', label: 'H.264 / AVC (兼容性佳)' },
  { value: 'h265', label: 'H.265 / HEVC' },
  { value: 'av1', label: 'AV1 (新一代高画质)' },
]

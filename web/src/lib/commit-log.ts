// Structured Commit changelog parser, Shanghai-timezone formatter, category filters,
// and date grouping helpers backed by the build-time `virtual:git-commits` snapshot.

import { gitCommitLog, type RawGitCommitEntry } from 'virtual:git-commits'

import { GITHUB_REPO_URL } from '@/components/icons/github-link'

export type CommitType =
  | 'feat'
  | 'fix'
  | 'refactor'
  | 'style'
  | 'docs'
  | 'perf'
  | 'test'
  | 'build'
  | 'ci'
  | 'chore'
  | 'revert'
  | 'other'

export type CommitFilterGroup =
  | 'all'
  | 'feat'
  | 'fix'
  | 'polish'
  | 'maintenance'

export type CommitBodyBlock =
  | { kind: 'paragraph'; text: string }
  | { kind: 'list'; items: string[] }

export interface ParsedCommitEntry {
  hash: string
  shortHash: string
  date: string
  dateKey: string
  timeLabel: string
  fullTimeLabel: string
  author: string
  rawSubject: string
  emoji: string
  type: CommitType
  filterGroup: Exclude<CommitFilterGroup, 'all'>
  scope: string
  breaking: boolean
  summary: string
  body: string
  bodyBlocks: CommitBodyBlock[]
  detailItemCount: number
  commitUrl: string
  searchText: string
}

export interface CommitDateGroup {
  dateKey: string
  commits: ParsedCommitEntry[]
}

export interface CommitLogMeta {
  branch: string
  repoUrl: string
  historyUrl: string
  totalCount: number
  includedCount: number
  latestCommit: ParsedCommitEntry | null
}

export interface CommitTypePresentation {
  label: string
  badgeClass: string
  dotClass: string
}

export const COMMIT_TYPE_META: Record<CommitType, CommitTypePresentation> = {
  feat: {
    label: '新功能',
    badgeClass: 'commit-type-feat',
    dotClass: 'bg-[var(--accent)]',
  },
  fix: {
    label: '修复',
    badgeClass: 'commit-type-fix',
    dotClass: 'bg-[var(--danger)]',
  },
  refactor: {
    label: '重构',
    badgeClass: 'commit-type-refactor',
    dotClass: 'bg-sky-400',
  },
  style: {
    label: '界面优化',
    badgeClass: 'commit-type-style',
    dotClass: 'bg-fuchsia-400',
  },
  perf: {
    label: '性能',
    badgeClass: 'commit-type-perf',
    dotClass: 'bg-[var(--success)]',
  },
  docs: {
    label: '文档',
    badgeClass: 'commit-type-docs',
    dotClass: 'bg-[var(--success)]',
  },
  build: {
    label: '构建',
    badgeClass: 'commit-type-neutral',
    dotClass: 'bg-[var(--warning)]',
  },
  ci: {
    label: 'CI',
    badgeClass: 'commit-type-neutral',
    dotClass: 'bg-[var(--warning)]',
  },
  test: {
    label: '测试',
    badgeClass: 'commit-type-neutral',
    dotClass: 'bg-sky-400',
  },
  chore: {
    label: '维护',
    badgeClass: 'commit-type-neutral',
    dotClass: 'bg-[var(--text-muted)]',
  },
  revert: {
    label: '回退',
    badgeClass: 'commit-type-fix',
    dotClass: 'bg-[var(--warning)]',
  },
  other: {
    label: '更新',
    badgeClass: 'commit-type-neutral',
    dotClass: 'bg-[var(--text-muted)]',
  },
}

export interface CommitFilterTab {
  id: CommitFilterGroup
  label: string
}

export const COMMIT_FILTER_TABS: readonly CommitFilterTab[] = [
  { id: 'all', label: '全部' },
  { id: 'feat', label: '新功能' },
  { id: 'fix', label: '问题修复' },
  { id: 'polish', label: '重构与界面' },
  { id: 'maintenance', label: '文档与维护' },
] as const

const LEADING_EMOJI_RE =
  /^((?:\p{Extended_Pictographic}|\p{Regional_Indicator})(?:\uFE0F|\u200D(?:\p{Extended_Pictographic}|\p{Regional_Indicator}))*)\s+/u

const CONVENTIONAL_RE =
  /^(feat|fix|refactor|style|docs|perf|test|build|ci|chore|revert)(?:\(([^)]+)\))?(!)?[:：]\s*(.+)$/i

const SAFE_HEX_SHA_RE = /^[0-9a-f]{7,40}$/i

const SHANGHAI_DATE_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

const SHANGHAI_TIME_FMT = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Shanghai',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

const SHANGHAI_FULL_FMT = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
})

function mapTypeToFilterGroup(
  type: CommitType,
): Exclude<CommitFilterGroup, 'all'> {
  switch (type) {
    case 'feat':
      return 'feat'
    case 'fix':
    case 'revert':
      return 'fix'
    case 'style':
    case 'refactor':
    case 'perf':
      return 'polish'
    default:
      return 'maintenance'
  }
}

function formatShanghaiTimestamp(isoDate: string): {
  dateKey: string
  timeLabel: string
  fullTimeLabel: string
} {
  if (!isoDate) {
    return { dateKey: '未知日期', timeLabel: '', fullTimeLabel: '' }
  }
  const parsed = new Date(isoDate)
  if (Number.isNaN(parsed.getTime())) {
    return { dateKey: '未知日期', timeLabel: '', fullTimeLabel: isoDate }
  }
  const dateKey = SHANGHAI_DATE_FMT.format(parsed)
  const timeLabel = SHANGHAI_TIME_FMT.format(parsed)
  const fullParts = SHANGHAI_FULL_FMT.formatToParts(parsed)
  const getPart = (partType: Intl.DateTimeFormatPartTypes) =>
    fullParts.find((p) => p.type === partType)?.value ?? ''
  const fullTimeLabel = `${getPart('year')}-${getPart('month')}-${getPart('day')} ${getPart('hour')}:${getPart('minute')}:${getPart('second')} (UTC+8)`
  return { dateKey, timeLabel, fullTimeLabel }
}

function parseCommitBody(rawBody: string): {
  blocks: CommitBodyBlock[]
  detailItemCount: number
} {
  const normalized = rawBody.replace(/\r\n/g, '\n').trim()
  if (!normalized) {
    return { blocks: [], detailItemCount: 0 }
  }

  const blocks: CommitBodyBlock[] = []
  let currentList: string[] = []
  let currentParagraph: string[] = []
  let bulletCount = 0

  const flushList = () => {
    if (currentList.length > 0) {
      blocks.push({ kind: 'list', items: currentList })
      currentList = []
    }
  }

  const flushParagraph = () => {
    if (currentParagraph.length > 0) {
      blocks.push({ kind: 'paragraph', text: currentParagraph.join(' ') })
      currentParagraph = []
    }
  }

  for (const rawLine of normalized.split('\n')) {
    const line = rawLine.trim()
    if (!line) {
      flushList()
      flushParagraph()
      continue
    }

    const bulletMatch = /^[-*•]\s+(.+)$/.exec(line)
    if (bulletMatch) {
      flushParagraph()
      currentList.push(bulletMatch[1].trim())
      bulletCount++
      continue
    }

    flushList()
    currentParagraph.push(line)
  }

  flushList()
  flushParagraph()

  return {
    blocks,
    detailItemCount: bulletCount > 0 ? bulletCount : blocks.length,
  }
}

function resolveSafeRepoUrl(rawUrl?: string): string {
  const candidate = String(rawUrl || '').trim()
  if (/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/i.test(candidate)) {
    return candidate
  }
  return GITHUB_REPO_URL
}

function buildCommitUrl(repoUrl: string, hash: string): string {
  if (!SAFE_HEX_SHA_RE.test(hash)) {
    return repoUrl
  }
  return `${repoUrl}/commit/${hash}`
}

function parseRawCommit(
  entry: RawGitCommitEntry,
  repoUrl: string,
): ParsedCommitEntry {
  const rawSubject = String(entry.subject || '').trim()
  let remaining = rawSubject
  let emoji = ''

  const emojiMatch = LEADING_EMOJI_RE.exec(remaining)
  if (emojiMatch) {
    emoji = emojiMatch[1]
    remaining = remaining.slice(emojiMatch[0].length).trim()
  }

  let type: CommitType = 'other'
  let scope = ''
  let breaking = false
  let summary = remaining || rawSubject

  const convMatch = CONVENTIONAL_RE.exec(remaining)
  if (convMatch) {
    type = convMatch[1].toLowerCase() as CommitType
    scope = (convMatch[2] || '').trim()
    breaking = Boolean(convMatch[3])
    summary = (convMatch[4] || '').trim()
  }

  const { dateKey, timeLabel, fullTimeLabel } = formatShanghaiTimestamp(
    entry.date,
  )
  const { blocks, detailItemCount } = parseCommitBody(entry.body || '')
  const hash = String(entry.hash || '').trim()
  const shortHash = String(entry.shortHash || hash.slice(0, 7)).trim()
  const author = String(entry.author || '').trim()

  const searchText = [
    rawSubject,
    summary,
    scope,
    type,
    COMMIT_TYPE_META[type].label,
    author,
    shortHash,
    hash,
    dateKey,
    entry.body || '',
  ]
    .join(' ')
    .toLowerCase()

  return {
    hash,
    shortHash,
    date: entry.date,
    dateKey,
    timeLabel,
    fullTimeLabel,
    author,
    rawSubject,
    emoji,
    type,
    filterGroup: mapTypeToFilterGroup(type),
    scope,
    breaking,
    summary,
    body: String(entry.body || '').trim(),
    bodyBlocks: blocks,
    detailItemCount,
    commitUrl: buildCommitUrl(repoUrl, hash),
    searchText,
  }
}

const resolvedRepoUrl = resolveSafeRepoUrl(gitCommitLog?.repoUrl)
const resolvedBranch = String(gitCommitLog?.branch || '').trim()

export const COMMIT_LOG_ITEMS: readonly ParsedCommitEntry[] = (
  Array.isArray(gitCommitLog?.commits) ? gitCommitLog.commits : []
).map((entry) => parseRawCommit(entry, resolvedRepoUrl))

export const COMMIT_LOG_META: CommitLogMeta = {
  branch: resolvedBranch,
  repoUrl: resolvedRepoUrl,
  historyUrl: resolvedBranch
    ? `${resolvedRepoUrl}/commits/${encodeURIComponent(resolvedBranch)}`
    : `${resolvedRepoUrl}/commits`,
  totalCount:
    typeof gitCommitLog?.totalCount === 'number' &&
    gitCommitLog.totalCount >= COMMIT_LOG_ITEMS.length
      ? gitCommitLog.totalCount
      : COMMIT_LOG_ITEMS.length,
  includedCount: COMMIT_LOG_ITEMS.length,
  latestCommit: COMMIT_LOG_ITEMS[0] ?? null,
}

export function getCommitFilterCounts(
  items: readonly ParsedCommitEntry[] = COMMIT_LOG_ITEMS,
): Record<CommitFilterGroup, number> {
  const counts: Record<CommitFilterGroup, number> = {
    all: items.length,
    feat: 0,
    fix: 0,
    polish: 0,
    maintenance: 0,
  }
  for (const item of items) {
    counts[item.filterGroup]++
  }
  return counts
}

export function filterCommits(
  items: readonly ParsedCommitEntry[],
  filterGroup: CommitFilterGroup,
  rawQuery: string,
): ParsedCommitEntry[] {
  const tokens = rawQuery
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)

  return items.filter((item) => {
    if (filterGroup !== 'all' && item.filterGroup !== filterGroup) {
      return false
    }
    if (tokens.length === 0) {
      return true
    }
    return tokens.every((tok) => item.searchText.includes(tok))
  })
}

export function groupCommitsByDate(
  items: readonly ParsedCommitEntry[],
): CommitDateGroup[] {
  const groups: CommitDateGroup[] = []
  let current: CommitDateGroup | null = null

  for (const item of items) {
    if (!current || current.dateKey !== item.dateKey) {
      current = { dateKey: item.dateKey, commits: [item] }
      groups.push(current)
    } else {
      current.commits.push(item)
    }
  }
  return groups
}

function parseUtcDay(key: string): number {
  const [y, m, d] = key.split('-').map(Number)
  return Date.UTC(y, m - 1, d)
}

export function formatRelativeDateBadge(dateKey: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
    return ''
  }
  const todayKey = SHANGHAI_DATE_FMT.format(new Date())
  if (!/^\d{4}-\d{2}-\d{2}$/.test(todayKey)) {
    return ''
  }
  const diffDays = Math.round(
    (parseUtcDay(todayKey) - parseUtcDay(dateKey)) / 86_400_000,
  )
  if (diffDays === 0) return '今天'
  if (diffDays === 1) return '昨天'
  if (diffDays > 1 && diffDays <= 30) return `${diffDays} 天前`
  return ''
}

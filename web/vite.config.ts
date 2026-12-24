import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

const rootDir = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(rootDir, '..')

const VIRTUAL_GIT_COMMITS_ID = 'virtual:git-commits'
const RESOLVED_VIRTUAL_GIT_COMMITS_ID = `\0${VIRTUAL_GIT_COMMITS_ID}`
const DEFAULT_GITHUB_REPO_URL = 'https://github.com/ZyphrZero/omniclip'
const MAX_COMMIT_LOG_ENTRIES = 100

interface BuildCommitEntry {
  hash: string
  shortHash: string
  date: string
  author: string
  subject: string
  body: string
}

interface BuildCommitLogSnapshot {
  branch: string
  repoUrl: string
  totalCount: number
  commits: BuildCommitEntry[]
}

function runGit(args: string[]): string {
  return execFileSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 5000,
    maxBuffer: 2 * 1024 * 1024,
  })
}

function normalizeGitHubRepoUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  if (!trimmed) return DEFAULT_GITHUB_REPO_URL

  const sshMatch = /^git@github\.com:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/i.exec(
    trimmed,
  )
  if (sshMatch) {
    return `https://github.com/${sshMatch[1]}`
  }

  try {
    const parsed = new URL(trimmed)
    if (
      parsed.protocol === 'https:' &&
      parsed.hostname.toLowerCase() === 'github.com'
    ) {
      const cleanPath = parsed.pathname.replace(/\.git$/i, '').replace(/\/+$/, '')
      if (/^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(cleanPath)) {
        return `https://github.com${cleanPath}`
      }
    }
  } catch {
    // fallback to default repository URL
  }
  return DEFAULT_GITHUB_REPO_URL
}

function readGitCommitSnapshot(): BuildCommitLogSnapshot {
  try {
    const rawLog = runGit([
      'log',
      '-n',
      String(MAX_COMMIT_LOG_ENTRIES),
      '--date=iso-strict',
      '--format=%H%x1f%h%x1f%aI%x1f%an%x1f%s%x1f%b%x1e',
    ])

    const commits: BuildCommitEntry[] = []
    for (const record of rawLog.split('\x1e')) {
      const trimmedRecord = record.replace(/^\r?\n+/, '')
      if (!trimmedRecord) continue
      const fields = trimmedRecord.split('\x1f')
      if (fields.length < 5) continue

      const hash = (fields[0] ?? '').trim()
      const shortHash = (fields[1] ?? '').trim() || hash.slice(0, 7)
      const date = (fields[2] ?? '').trim()
      const author = (fields[3] ?? '').trim()
      const subject = (fields[4] ?? '').trim()
      const body = (fields.slice(5).join('\x1f') ?? '')
        .replace(/\r\n/g, '\n')
        .trim()

      if (!hash || !subject) continue
      commits.push({ hash, shortHash, date, author, subject, body })
    }

    let totalCount = commits.length
    try {
      const parsedCount = Number.parseInt(
        runGit(['rev-list', '--count', 'HEAD']).trim(),
        10,
      )
      if (Number.isFinite(parsedCount) && parsedCount >= commits.length) {
        totalCount = parsedCount
      }
    } catch {
      // keep commits.length fallback
    }

    let branch = ''
    try {
      const rawBranch = runGit(['rev-parse', '--abbrev-ref', 'HEAD']).trim()
      if (rawBranch && rawBranch !== 'HEAD') {
        branch = rawBranch
      }
    } catch {
      // detached HEAD or unavailable
    }

    let repoUrl = DEFAULT_GITHUB_REPO_URL
    try {
      repoUrl = normalizeGitHubRepoUrl(runGit(['remote', 'get-url', 'origin']))
    } catch {
      // fallback to default repository URL
    }

    return {
      branch,
      repoUrl,
      totalCount,
      commits,
    }
  } catch {
    return {
      branch: '',
      repoUrl: DEFAULT_GITHUB_REPO_URL,
      totalCount: 0,
      commits: [],
    }
  }
}

function gitCommitsPlugin(): Plugin {
  return {
    name: 'omniclip-git-commits',
    resolveId(id) {
      if (id === VIRTUAL_GIT_COMMITS_ID) {
        return RESOLVED_VIRTUAL_GIT_COMMITS_ID
      }
      return undefined
    },
    load(id) {
      if (id === RESOLVED_VIRTUAL_GIT_COMMITS_ID) {
        const snapshot = readGitCommitSnapshot()
        return `export const gitCommitLog = ${JSON.stringify(snapshot)}\n`
      }
      return undefined
    },
  }
}

export default defineConfig({
  base: '/ui/',
  plugins: [react(), tailwindcss(), gitCommitsPlugin()],
  resolve: {
    alias: {
      '@': path.resolve(rootDir, './src'),
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8080',
        changeOrigin: true,
        headers: {
          Origin: 'http://127.0.0.1:8080',
        },
      },
      '/healthz': {
        target: 'http://127.0.0.1:8080',
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: '../internal/webui/static',
    emptyOutDir: true,
    assetsDir: 'assets',
    sourcemap: false,
  },
})

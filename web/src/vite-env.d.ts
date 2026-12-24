declare module 'virtual:git-commits' {
  export interface RawGitCommitEntry {
    readonly hash: string
    readonly shortHash: string
    readonly date: string
    readonly author: string
    readonly subject: string
    readonly body: string
  }

  export interface GitCommitLogSnapshot {
    readonly branch: string
    readonly repoUrl: string
    readonly totalCount: number
    readonly commits: readonly RawGitCommitEntry[]
  }

  export const gitCommitLog: GitCommitLogSnapshot
}

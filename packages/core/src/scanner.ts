import type { Issue, IssueCategory } from "./schema"
import type { ResolvedConfig } from "./config"

/**
 * One line INTRODUCED by a past commit (a `+` line in that commit's diff). Used
 * by the secrets scanner to catch credentials that were committed and later
 * removed from the working tree but still live in history.
 */
export interface HistoryAddition {
  /** short commit sha that introduced the line */
  commit: string
  /** the introducing commit's author date, epoch milliseconds */
  date: number
  /** repo-relative path the line was added to */
  file: string
  /** the added line content (leading `+` stripped) */
  text: string
}

/**
 * Context handed to every scanner. Keep all IO (fs, git, network) behind this
 * object so scanners stay pure and easy to test / swap implementations.
 */
export interface ScanContext {
  /** Whether history-based rules have a complete local history to inspect. */
  history?: "shallow" | "available" | "unavailable"
  /** absolute path to the repository root */
  root: string
  /** repo metadata, usually derived from git remote */
  repo: { owner: string; name: string; defaultBranch: string; commit?: string }
  /** resolved per-project config (.repo-anti-rot.json); defaults when absent */
  config?: ResolvedConfig
  /** resolved list of project files (already glob-filtered, excludes node_modules/.git) */
  files: string[]
  /** read a file relative to root; returns null if missing */
  readFile: (relPath: string) => Promise<string | null>
  /** Optional exact-case existence check for safely resolved files, including symlinks. */
  fileExists?: (relPath: string) => Promise<boolean>
  /**
   * Optional: byte size of a file without reading its contents (fs.stat). Lets
   * scanners flag large/binary blobs cheaply. Returns null if unavailable or on
   * error; scanners must degrade (e.g. fall back to extension-only heuristics).
   */
  fileSize?: (relPath: string) => Promise<number | null>
  /** thin git adapter — wrap simple-git/isomorphic-git so it can be replaced */
  git: {
    blameAgeDays: (relPath: string, line: number) => Promise<number>
    /**
     * Remote branches with decay signals:
     *  - `behind`  : commits this branch is behind the default branch (0 = up to date)
     *  - `ageDays` : days since this branch's last commit (staleness by inactivity)
     */
    listBranches: () => Promise<
      { name: string; lastCommit: string; behind: number; ageDays: number }[]
    >
    /**
     * Optional ownership map for bus-factor analysis: repo-relative file path →
     * distinct author count plus days since its last commit. Built from a single
     * `git log` pass. Omitted when git is unavailable; callers must degrade.
     */
    fileOwnership?: () => Promise<Record<string, { authors: number; ageDays: number }>>
    /**
     * Optional: lines INTRODUCED by past commits (diff additions), newest commit
     * first and bounded by `maxCommits`. Lets the secrets scanner find credentials
     * that were committed and later deleted — gone from the working tree but still
     * recoverable from history. Omitted when git is unavailable, in which case the
     * secrets scanner degrades to a working-tree-only scan.
     */
    /**
     * Optional: non-merge commits of the last year (opaque author key + epoch ms)
     * and the newest commit's time, for the profile's activity summary.
     */
    activity?: () => Promise<{ commits: { author: string; at: number }[]; lastCommitAt: number | null }>
    historyAdditions?: (opts?: { maxCommits?: number }) => Promise<HistoryAddition[]>
  }
  /**
   * Optional network adapter for registry lookups (e.g. npm). Returns parsed JSON
   * or null on any failure. When omitted, network-using scanners run in offline
   * mode (lockfile/static analysis only) instead of failing.
   */
  fetchJson?: (url: string) => Promise<unknown | null>
  /**
   * Optional network adapter for JSON POST requests (e.g. the OSV vulnerability
   * batch API). Returns parsed JSON or null on any failure. When omitted, scanners
   * that need POST run in offline mode (skip the network-derived findings).
   */
  postJson?: (url: string, body: unknown) => Promise<unknown | null>
  /**
   * Optional adapter for checking whether a URL still resolves. Returns the HTTP
   * status, or `null` when the request could not be made at all (DNS failure,
   * connection refused, timeout) — a distinction the dead-link scanner reports
   * differently, because "the domain is gone" and "the page moved" call for
   * different fixes. When omitted, link liveness is not checked.
   */
  headUrl?: (url: string) => Promise<{ status: number; url?: string } | null>
  /**
   * Optional: packages resolved by an external tool (OSV-Scanner), for ecosystems
   * and lockfiles this code does not read. `resolved`:
   * worked out by the tool, not read from a lockfile. Null when it could not run.
   */
  externalPackages?: () => Promise<{ ecosystem: string; name: string; version: string; manifest: string; dev?: boolean; resolved?: boolean }[] | null>
  /** structured logger; no-op in tests */
  log: (msg: string) => void
}

/**
 * Plugin contract. Add a new scanner by implementing this and registering it
 * in the engine — no changes to engine internals required.
 */
export interface Scanner {
  id: string
  category: IssueCategory
  /** return the issues found; throwing is allowed and isolated per-scanner */
  run(ctx: ScanContext): Promise<Issue[]>
}

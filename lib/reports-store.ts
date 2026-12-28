"use client"

import { useSyncExternalStore } from "react"
import { idsOf } from "@repo-anti-rot/core"
import type { RepoProfile } from "@/lib/repo-profile"
import type { Grade, Issue, Severity, StatCard } from "@/lib/mock-data"
import { estimateDebtHours, formatDebtHours } from "@/lib/debt-hours"

/**
 * Client-side persistence for real scan reports.
 *
 * Reports are stored in localStorage so scanned repos survive a reload and
 * populate the sidebar + dashboard. Each repo keeps its latest full report plus
 * a small history of score/severity points, which powers a real trend chart.
 */

export interface ScanReport {
  schemaVersion: number
  repo: { owner: string; name: string; defaultBranch: string; commit?: string }
  generatedAt: string
  score: number
  grade: Grade
  issues: Issue[]
  /** Findings from unreliable rules; out of the score, shown on request. */
  lowConfidence?: Issue[]
  diagnostics?: { completedScanners: string[]; failedScanners: string[]; history: "shallow" | "available" | "unavailable" }
  /** Effective weights the scan used; lets the client recompute the score identically. */
  config?: { weights: { critical: number; warning: number; info: number; infoCap?: number } }
  /** Repo size metrics for normalized comparison (issues per 1000 lines). */
  metrics?: { linesOfCode: number }
  /**
   * What the codebase is made of — language breakdown and detected tooling.
   * Optional: reports produced before profiling shipped won't carry it (the
   * About tab prompts for a rescan in that case).
   */
  profile?: RepoProfile
}

export interface TrendPoint {
  at: string // ISO timestamp of the scan
  score: number
  critical: number
  warning: number
  info: number
}

export interface StoredRepo {
  id: string // `${owner}/${name}`
  url?: string
  owner: string
  name: string
  defaultBranch: string
  latest: ScanReport
  history: TrendPoint[]
  scannedAt: string // ISO of latest scan
  /**
   * Issue ids from the PREVIOUS scan, captured when `latest` was last replaced.
   * Lets the UI diff scans ("+N new / −M fixed"); undefined after the first scan.
   * Kept for back-compat with reports stored before `prevIssues` shipped.
   */
  prevIssueIds?: string[]
  /**
   * Full findings from the PREVIOUS scan. Lets the UI show *which* findings were
   * fixed (not just a count) and flag new ones. Undefined after the first scan or
   * for reports stored before this shipped (the UI falls back to `prevIssueIds`).
   */
  prevIssues?: Issue[]
}

const KEY = "repo-anti-rot:reports:v1"
const EVENT = "repo-anti-rot:reports:changed"
const MAX_HISTORY = 50

const EMPTY: StoredRepo[] = []

// ---------------------------------------------------------------------------
// Low-level storage
// ---------------------------------------------------------------------------

function readFresh(): StoredRepo[] {
  if (typeof window === "undefined") return []
  try {
    const raw = window.localStorage.getItem(KEY)
    return raw ? (JSON.parse(raw) as StoredRepo[]) : []
  } catch {
    return []
  }
}

function writeAll(list: StoredRepo[]): void {
  if (typeof window === "undefined") return
  window.localStorage.setItem(KEY, JSON.stringify(list))
  // notify same-tab subscribers (the native `storage` event only fires cross-tab)
  window.dispatchEvent(new Event(EVENT))
}

// ---------------------------------------------------------------------------
// useSyncExternalStore plumbing (referentially stable snapshots)
// ---------------------------------------------------------------------------

let cachedString: string | null = null
let cachedValue: StoredRepo[] = EMPTY

function getSnapshot(): StoredRepo[] {
  if (typeof window === "undefined") return EMPTY
  const raw = window.localStorage.getItem(KEY)
  if (raw === cachedString) return cachedValue
  cachedString = raw
  try {
    cachedValue = raw ? (JSON.parse(raw) as StoredRepo[]) : EMPTY
  } catch {
    cachedValue = EMPTY
  }
  return cachedValue
}

function getServerSnapshot(): StoredRepo[] {
  return EMPTY
}

function subscribe(callback: () => void): () => void {
  if (typeof window === "undefined") return () => {}
  window.addEventListener("storage", callback)
  window.addEventListener(EVENT, callback)
  return () => {
    window.removeEventListener("storage", callback)
    window.removeEventListener(EVENT, callback)
  }
}

/** React hook: the live list of scanned repos, sorted most-recent first. */
export function useRepos(): StoredRepo[] {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)
}

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

export function countSeverity(issues: Issue[], sev: Severity): number {
  return issues.filter((i) => i.severity === sev).length
}

/** Upsert a scan report: updates the repo's latest report and appends a trend point. */
export function saveReport(report: ScanReport, url?: string): void {
  const { owner, name, defaultBranch } = report.repo
  const id = `${owner}/${name}`
  const at = report.generatedAt || new Date().toISOString()
  const point: TrendPoint = {
    at,
    score: report.score,
    critical: countSeverity(report.issues, "critical"),
    warning: countSeverity(report.issues, "warning"),
    info: countSeverity(report.issues, "info"),
  }

  const list = readFresh()
  const existing = list.find((r) => r.id === id)
  if (existing) {
    // Snapshot the outgoing scan's findings so the UI can diff old vs new.
    // Saving the same scan again (with AI answers added) is not a new scan.
    if (existing.latest.generatedAt !== report.generatedAt) {
      existing.prevIssues = existing.latest.issues
      existing.prevIssueIds = existing.latest.issues.flatMap(idsOf)
    }
    existing.latest = report
    existing.defaultBranch = defaultBranch
    existing.scannedAt = at
    if (url) existing.url = url
    // de-dupe a point with the identical timestamp, then cap history length
    existing.history = [...existing.history.filter((p) => p.at !== at), point].slice(-MAX_HISTORY)
    writeAll(list)
  } else {
    list.unshift({ id, url, owner, name, defaultBranch, latest: report, history: [point], scannedAt: at })
    writeAll(list)
  }
}

/**
 * Add fields to findings of the scan taken at `generatedAt`. A newer scan that
 * arrived meanwhile is left alone. Throws when the browser's storage is full.
 */
export function patchIssues(repoId: string, generatedAt: string, patch: Map<string, Partial<Issue>>): boolean {
  const list = readFresh()
  const repo = list.find((r) => r.id === repoId)
  if (!repo || repo.latest.generatedAt !== generatedAt || patch.size === 0) return false
  repo.latest.issues = repo.latest.issues.map((i) => (patch.has(i.id) ? { ...i, ...patch.get(i.id) } : i))
  writeAll(list)
  return true
}

/**
 * Fold historical scan results into a repo's trend, dated by COMMIT date.
 *
 * Scanning old commits produces real measurements of the past, and they belong
 * on the same timeline as the present. `saveReport` cannot do this: it stamps
 * every point with the moment the scan ran, so a hundred commits scanned this
 * afternoon would pile up on today and describe nothing.
 *
 * Two rules make this safe to call with anything:
 *
 *  - `latest` is never touched. Scanning a commit from 2019 says what the repo
 *    looked like in 2019; treating it as the current state would be a lie the
 *    grade, the sidebar and every diff would then repeat.
 *  - points are merged by timestamp and re-sorted. Consumers read `history` as
 *    chronological — the sparkline takes the last entry as the most recent — so
 *    inserting mid-timeline without sorting would draw a line that zig-zags
 *    through time.
 *
 * Does nothing when the repo is not in the store: there is no timeline to
 * insert into, and inventing an entry with no `latest` report would produce a
 * repo the dashboard cannot render.
 */
export function mergeHistoryPoints(repoId: string, points: TrendPoint[]): boolean {
  if (points.length === 0) return false
  const list = readFresh()
  const repo = list.find((r) => r.id === repoId)
  if (!repo) return false

  const byAt = new Map(repo.history.map((p) => [p.at, p]))
  let changed = false
  for (const p of points) {
    const existing = byAt.get(p.at)
    if (existing && existing.score === p.score) continue
    byAt.set(p.at, p)
    changed = true
  }
  if (!changed) return false

  repo.history = [...byAt.values()].sort((a, b) => a.at.localeCompare(b.at)).slice(-MAX_HISTORY)
  writeAll(list)
  return true
}

/** Build a trend point from a report measured AT a given time (e.g. a commit date). */
export function trendPointAt(report: ScanReport, at: string): TrendPoint {
  return {
    at,
    score: report.score,
    critical: countSeverity(report.issues, "critical"),
    warning: countSeverity(report.issues, "warning"),
    info: countSeverity(report.issues, "info"),
  }
}

/**
 * Merge server-stored repos (from `/api/reports`) into the local store. Used on
 * load so CI-ingested reports appear in the UI. Histories are unioned by timestamp
 * and the newer scan wins as `latest`, so local scans and server ingests coexist.
 * Returns true when anything changed (avoids a redundant write/notify).
 */
export function mergeServerRepos(serverRepos: StoredRepo[]): boolean {
  if (!serverRepos || serverRepos.length === 0) return false
  const list = readFresh()
  let changed = false

  for (const incoming of serverRepos) {
    const existing = list.find((r) => r.id === incoming.id)
    if (!existing) {
      list.unshift(incoming)
      changed = true
      continue
    }

    // union history by timestamp, sorted ascending, capped
    const seen = new Set(existing.history.map((p) => p.at))
    const merged = [...existing.history]
    for (const p of incoming.history) {
      if (!seen.has(p.at)) {
        merged.push(p)
        changed = true
      }
    }
    merged.sort((a, b) => a.at.localeCompare(b.at))
    existing.history = merged.slice(-MAX_HISTORY)

    // newer scan wins as latest
    if (incoming.scannedAt > existing.scannedAt) {
      existing.prevIssues = existing.latest.issues
      existing.prevIssueIds = existing.latest.issues.flatMap(idsOf)
      existing.latest = incoming.latest
      existing.scannedAt = incoming.scannedAt
      existing.defaultBranch = incoming.defaultBranch
      changed = true
    }
  }

  if (changed) writeAll(list)
  return changed
}

export function removeRepo(id: string): void {
  writeAll(readFresh().filter((r) => r.id !== id))
}

// ---------------------------------------------------------------------------
// Selectors (pure — derive dashboard data from a stored repo)
// ---------------------------------------------------------------------------

/**
 * Derive the four dashboard stat cards.
 *
 * `liveIssues`/`liveScore` let the caller pass snooze-adjusted values so the
 * cards reflect muted findings; they default to the stored report otherwise.
 * Trend deltas always come from history (stored scans), so they stay stable.
 */
export function repoStats(
  repo: StoredRepo,
  liveIssues: Issue[] = repo.latest.issues,
  liveScore: number = repo.latest.score,
): StatCard[] {
  const issues = liveIssues
  const h = repo.history
  const last = h[h.length - 1]
  const prev = h.length > 1 ? h[h.length - 2] : undefined
  const critical = countSeverity(issues, "critical")
  const open = issues.length
  const scoreDelta = prev ? last.score - prev.score : 0
  const critDelta = prev ? last.critical - prev.critical : 0
  const openDelta = prev ? last.critical + last.warning + last.info - (prev.critical + prev.warning + prev.info) : 0
  const debtH = estimateDebtHours(issues)

  return [
    {
      label: "Health Score",
      value: String(liveScore),
      delta: scoreDelta,
      deltaLabel: prev ? "vs last scan" : "first scan",
      tone: scoreDelta > 0 ? "good" : scoreDelta < 0 ? "bad" : "neutral",
    },
    {
      label: "Critical Issues",
      value: String(critical),
      delta: critDelta,
      deltaLabel: critical > 0 ? "needs attention" : "all clear",
      tone: critical > 0 ? "bad" : "good",
    },
    {
      label: "Open Issues",
      value: String(open),
      delta: openDelta,
      deltaLabel: "tracked",
      tone: open === 0 ? "good" : "neutral",
    },
    {
      label: "Est. debt",
      value: formatDebtHours(debtH),
      delta: 0,
      deltaLabel: debtH === 0 ? "nothing to fix" : "rough fix time",
      tone: debtH === 0 ? "good" : debtH >= 8 ? "bad" : "neutral",
    },
  ]
}

/**
 * Issue density: findings per 1000 lines of code. Lets you compare repos of very
 * different sizes fairly (raw issue count favours small repos). Returns null when
 * the scan didn't record a usable LOC count. Pass the live (snooze-adjusted)
 * issue count so it stays consistent with the displayed score.
 */
export function issueDensity(
  repo: StoredRepo,
  issueCount: number,
): { perKloc: number; loc: number } | null {
  const loc = repo.latest.metrics?.linesOfCode
  if (!loc || loc <= 0) return null
  return { perKloc: (issueCount / loc) * 1000, loc }
}

export interface ScanDiff {
  /** findings present now but not in the previous scan */
  added: number
  /** findings present in the previous scan but gone now (fixed) */
  fixed: number
  /** false when there's no previous scan to compare against */
  hasPrev: boolean
}

/** Issue ids from the previous scan, preferring full `prevIssues` and falling back
 * to the legacy `prevIssueIds`. Returns null when there's no previous scan. */
function prevIds(repo: StoredRepo): Set<string> | null {
  if (repo.prevIssues) return new Set(repo.prevIssues.flatMap(idsOf))
  if (repo.prevIssueIds) return new Set(repo.prevIssueIds)
  return null
}

/** New itself, or found in a place it was not in before. */
const isNewSince = (prev: Set<string>, issue: Issue): boolean => idsOf(issue).some((id) => !prev.has(id))

/**
 * Diff the latest scan against the previous one by issue id (ids are stable and
 * content-derived, so they survive rescans). Returns added/fixed counts.
 */
export function repoDiff(repo: StoredRepo): ScanDiff {
  const prevSet = prevIds(repo)
  if (!prevSet) return { added: 0, fixed: 0, hasPrev: false }
  const curSet = new Set(repo.latest.issues.flatMap(idsOf))
  const added = repo.latest.issues.filter((i) => isNewSince(prevSet, i)).length
  let fixed = 0
  for (const id of prevSet) if (!curSet.has(id)) fixed++
  return { added, fixed, hasPrev: true }
}

/** Per-finding diff: which current findings are new vs carried over, and which
 * previous findings were fixed. `fixed` is only populated when the full previous
 * findings were stored (`prevIssues`); legacy id-only history yields an empty list. */
export interface ScanDiffDetail {
  /** current findings not present in the previous scan */
  added: Issue[]
  /** current findings that were also in the previous scan */
  unchanged: Issue[]
  /** previous findings gone from the latest scan (resolved) */
  fixed: Issue[]
  /** false when there's no previous scan to compare against */
  hasPrev: boolean
}

export function repoDiffDetail(repo: StoredRepo): ScanDiffDetail {
  const prevSet = prevIds(repo)
  if (!prevSet) {
    return { added: [], unchanged: repo.latest.issues, fixed: [], hasPrev: false }
  }
  const added: Issue[] = []
  const unchanged: Issue[] = []
  for (const issue of repo.latest.issues) {
    if (isNewSince(prevSet, issue)) added.push(issue)
    else unchanged.push(issue)
  }
  const curSet = new Set(repo.latest.issues.flatMap(idsOf))
  const fixed = (repo.prevIssues ?? []).filter((i) => !idsOf(i).some((id) => curSet.has(id)))
  return { added, unchanged, fixed, hasPrev: true }
}

/** Ids of findings new in the latest scan, for per-row "New" badges. Empty on a
 * first scan (nothing to compare against). */
export function newIssueIds(repo: StoredRepo): Set<string> {
  const prevSet = prevIds(repo)
  if (!prevSet) return new Set()
  return new Set(repo.latest.issues.filter((i) => isNewSince(prevSet, i)).map((i) => i.id))
}

export interface ChartPoint {
  date: string
  score: number
  critical: number
  warning: number
  info: number
}

function trendLabel(at: string): string {
  const d = new Date(at)
  if (Number.isNaN(d.getTime())) return at
  const p = (n: number) => String(n).padStart(2, "0")
  return `${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

export function repoTrend(repo: StoredRepo): ChartPoint[] {
  return repo.history.map((p) => ({
    date: trendLabel(p.at),
    score: p.score,
    critical: p.critical,
    warning: p.warning,
    info: p.info,
  }))
}

export interface PortfolioPoint {
  date: string
  /** Average health score across all repos scanned by this point. */
  avgScore: number
  /** Total open issues across all repos as of this point. */
  issues: number
  /** Number of repos contributing to this point. */
  repos: number
}

/**
 * Cross-repo health over time. Repos are scanned at different moments, so for each
 * distinct timestamp we forward-fill every repo's most recent score as of that
 * moment and average them — a true portfolio trend rather than a jagged union.
 * Returns at most the last `MAX_HISTORY` points; empty when nothing has history.
 */
export function portfolioTrend(repos: StoredRepo[]): PortfolioPoint[] {
  // All distinct scan timestamps across the portfolio, ascending.
  const times = [...new Set(repos.flatMap((r) => r.history.map((p) => p.at)))].sort((a, b) =>
    a.localeCompare(b),
  )
  if (times.length === 0) return []

  // Pre-sort each repo's history once for the forward-fill lookups.
  const sorted = repos.map((r) => [...r.history].sort((a, b) => a.at.localeCompare(b.at)))

  const points: PortfolioPoint[] = times.map((t) => {
    let scoreSum = 0
    let issues = 0
    let count = 0
    for (const hist of sorted) {
      // latest point at or before t
      let chosen: TrendPoint | undefined
      for (const p of hist) {
        if (p.at <= t) chosen = p
        else break
      }
      if (chosen) {
        scoreSum += chosen.score
        issues += chosen.critical + chosen.warning + chosen.info
        count++
      }
    }
    return {
      date: trendLabel(t),
      avgScore: count ? Math.round(scoreSum / count) : 0,
      issues,
      repos: count,
    }
  })

  return points.slice(-MAX_HISTORY)
}

/** Relative time like "3 hours ago" from an ISO timestamp. */
/**
 * "3 hours ago", in the reader's language.
 *
 * Built on `Intl.RelativeTimeFormat` rather than string concatenation, because
 * the concatenated version was English-only and leaked into a localized UI: the
 * grade card said "Скан 1 month ago" — the label translated, the value not,
 * which is worse than leaving the whole thing in English.
 *
 * Locale defaults to English so the many call sites that have no locale to hand
 * keep behaving exactly as before.
 */
export function timeAgo(iso: string, locale: string = "en"): string {
  const then = new Date(iso).getTime()
  if (Number.isNaN(then)) return iso
  const secs = Math.max(0, Math.floor((Date.now() - then) / 1000))

  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "auto" })
  if (secs < 60) return rtf.format(0, "second")
  const mins = Math.floor(secs / 60)
  if (mins < 60) return rtf.format(-mins, "minute")
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return rtf.format(-hrs, "hour")
  const days = Math.floor(hrs / 24)
  if (days < 30) return rtf.format(-days, "day")
  const months = Math.floor(days / 30)
  if (months < 12) return rtf.format(-months, "month")
  return rtf.format(-Math.floor(months / 12), "year")
}

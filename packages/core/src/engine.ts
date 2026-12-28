import { mergeSameCause } from "./scanners/same-cause"
import { sharingTrees } from "./ast"
import type { Scanner, ScanContext } from "./scanner"
import { scanReportSchema, SCHEMA_VERSION, type Grade, type Issue, type RepoProfile, type ScanReport } from "./schema"
import { extToLanguage, detectTools, detectChecklist, summarizeActivity } from "./profile"
import { ruleOf } from "./rules"
import { confidenceOf, vouched } from "./confidence"
import { DEFAULT_WEIGHTS, INLINE_IGNORE_MARKER, INLINE_IGNORE_NEXT_LINE_MARKER, isMuted } from "./config"
import { envLifecycleScanner } from "./scanners/env-lifecycle"
import { staleBranchScanner } from "./scanners/stale-branch"
import { todoDebtScanner } from "./scanners/todo-debt"
import { secretsScanner } from "./scanners/secrets"
import { dependencyFuneralScanner } from "./scanners/dependency-funeral"
import { vulnerableDepsScanner } from "./scanners/vulnerable-deps"
import { outdatedDepsScanner } from "./scanners/outdated-deps"
import { lockfileDriftScanner } from "./scanners/lockfile-drift"
import { projectHygieneScanner } from "./scanners/project-hygiene"
import { leftoverDebugScanner } from "./scanners/leftover-debug"
import { brokenDocLinksScanner } from "./scanners/broken-doc-links"
import { busFactorScanner } from "./scanners/bus-factor"
import { deadCodeScanner } from "./scanners/dead-code"
import { repoBloatScanner } from "./scanners/repo-bloat"
import { dockerfileScanner } from "./scanners/dockerfile"
import { iacSecurityScanner } from "./scanners/iac-security"
import { skippedTestsScanner } from "./scanners/skipped-tests"
import { commentedCodeScanner } from "./scanners/commented-code"
import { insecureCodeScanner } from "./scanners/insecure-code"
import { deadLinksScanner } from "./scanners/dead-links"
import { workflowSecurityScanner } from "./scanners/workflow-security"
import { eolRuntimeScanner } from "./scanners/eol-runtime"
import { docsDriftScanner } from "./scanners/docs-drift"
import { configConflictScanner } from "./scanners/config-conflict"
import { licenseRiskScanner } from "./scanners/license-risk"
import { ciHealthScanner } from "./scanners/ci-health"
import { duplicateCodeScanner } from "./scanners/duplicate-code"
import { phpTaintScanner } from "./scanners/php-taint"
import { jsTaintScanner } from "./scanners/js-taint"
import { profileRepo } from "./repo-profile"
import { pyTaintScanner } from "./scanners/py-taint"
import { supplyChainScanner } from "./scanners/supply-chain"

/** Default scanner registry. Add new scanners here as they are implemented. */
export const defaultScanners: Scanner[] = [
  envLifecycleScanner,
  staleBranchScanner,
  todoDebtScanner,
  secretsScanner,
  dependencyFuneralScanner,
  vulnerableDepsScanner,
  outdatedDepsScanner,
  lockfileDriftScanner,
  deadCodeScanner,
  projectHygieneScanner,
  leftoverDebugScanner,
  brokenDocLinksScanner,
  busFactorScanner,
  repoBloatScanner,
  dockerfileScanner,
  iacSecurityScanner,
  skippedTestsScanner,
  commentedCodeScanner,
  insecureCodeScanner,
  deadLinksScanner,
  workflowSecurityScanner,
  eolRuntimeScanner,
  docsDriftScanner,
  configConflictScanner,
  licenseRiskScanner,
  ciHealthScanner,
  duplicateCodeScanner,
  supplyChainScanner,
]

/**
 * Deep engines: slower, whole-program analysis, off unless asked for
 * (`--only php-taint`, or withAddons()). Their findings carry a data-flow path.
 */
export const addonScanners: Scanner[] = [phpTaintScanner, jsTaintScanner, pyTaintScanner]

/** Severity penalties per finding, before the per-tier discount in
 * {@link SEVERITY_CURVE}. info is deliberately near-cosmetic — a quarter of a
 * point — so a pile of low-signal notes cannot meaningfully move the grade; a
 * repo can override these via .repo-anti-rot.json. */
export type SeverityWeights = { critical: number; warning: number; info: number; infoCap?: number; sizeFactor?: number }

/** Severity tiers taper after their full-weight stretch. Informational findings
 * additionally have a 10-point budget: their volume measures maintenance work,
 * not evidence of serious defects. Warning and critical tiers remain uncapped.
 */
export interface PenaltyCurve {
  /** How many findings are charged at full weight before the discount begins. */
  full: number
  /** Tail exponent, 0 < alpha < 1. Lower is a steeper discount. */
  alpha: number
}

export const SEVERITY_CURVE: Record<"critical" | "warning" | "info", PenaltyCurve> = {
  critical: { full: 2, alpha: 0.7 },
  warning: { full: 8, alpha: 0.5 },
  info: { full: 20, alpha: 0.4 },
}

/**
 * Points one severity tier subtracts for `count` findings.
 *
 * Continuous at the join — the (full+1)-th finding still costs a full weight,
 * and only the ones after it are discounted — so there is no cliff where adding
 * a finding suddenly becomes cheap.
 */
export function tierPenalty(count: number, weight: number, curve: PenaltyCurve): number {
  if (count <= 0) return 0
  const raw = count <= curve.full
    ? count * weight
    : weight * (curve.full + Math.pow(count - curve.full, curve.alpha))
  return raw
}

/**
 * 0–100 score: starts at 100, subtracts each severity tier's penalty, rounds,
 * clamps to 0.
 */
export function computeScore(issues: Issue[], weights: SeverityWeights = DEFAULT_WEIGHTS): number {
  const counts: Record<"critical" | "warning" | "info", number> = { critical: 0, warning: 0, info: 0 }
  // Low-confidence findings are shown on request but never cost points.
  for (const i of issues) if (i.confidence !== "low") counts[i.severity]++
  let penalty = 0
  for (const sev of ["critical", "warning", "info"] as const) {
    // Criticals are never discounted: a vulnerability is no smaller in a big repo.
    const n = sev === "critical" ? counts[sev] : counts[sev] * (weights.sizeFactor ?? 1)
    const raw = tierPenalty(n, weights[sev], SEVERITY_CURVE[sev])
    penalty += sev === "info" ? Math.min(raw, weights.infoCap ?? Infinity) : raw
  }
  return Math.max(0, Math.round(100 - penalty))
}

/** Lines of code up to which no size discount applies. */
export const SIZE_REFERENCE_LOC = 20_000

/**
 * Discount on warning and info counts for big codebases: sqrt(20k / LOC), never
 * above 1. A 200k-line project carries ten times the code of a 20k one, and
 * across the 812-repo benchmark it collected findings in proportion, so raw
 * counts graded size rather than care (medians by size band were 89 / 67 / 52 /
 * 41). The square root flattens that to 89 / 68 / 61 / 60 without rewarding
 * size: a big repo still needs proportionally fewer findings to score well.
 */
export function sizeFactor(linesOfCode: number | undefined): number {
  if (!linesOfCode || linesOfCode <= SIZE_REFERENCE_LOC) return 1
  return Math.round(Math.sqrt(SIZE_REFERENCE_LOC / linesOfCode) * 1000) / 1000
}

export function scoreToGrade(score: number): Grade {
  if (score >= 90) return "A"
  if (score >= 75) return "B"
  if (score >= 60) return "C"
  if (score >= 40) return "D"
  return "F"
}

/** Progress event emitted as each scanner finishes — powers a real progress bar. */
export interface ScanProgress {
  /** scanner that just ran (undefined for the initial "start" tick) */
  scanner?: string
  /** scanners completed so far */
  completed: number
  /** total scanners that will run */
  total: number
}

/**
 * One read pass over source files that yields BOTH the lines-of-code metric and
 * the language breakdown for the repo profile, plus the detected tooling (from
 * the file list alone). Best-effort: a file that can't be read still counts
 * toward its language's file tally, just with zero lines. Languages are sorted
 * by lines of code descending.
 */
async function buildMetricsAndProfile(
  ctx: ScanContext,
): Promise<{ linesOfCode: number; profile: RepoProfile }> {
  const langs = new Map<string, { files: number; loc: number }>()

  for (const file of ctx.files) {
    const language = extToLanguage(file)
    if (!language) continue
    const entry = langs.get(language) ?? { files: 0, loc: 0 }
    entry.files++
    const content = await ctx.readFile(file)
    if (content) {
      for (const line of content.split("\n")) if (line.trim()) entry.loc++
    }
    langs.set(language, entry)
  }

  const languages = [...langs.entries()]
    .map(([language, v]) => ({ language, files: v.files, loc: v.loc }))
    .sort((a, b) => b.loc - a.loc || b.files - a.files || a.language.localeCompare(b.language))

  let activity: RepoProfile["activity"]
  if (ctx.history === "available" && ctx.git.activity) {
    try {
      const raw = await ctx.git.activity()
      activity = summarizeActivity(raw.commits, raw.lastCommitAt)
    } catch {
      activity = undefined
    }
  }

  return {
    linesOfCode: languages.reduce((sum, l) => sum + l.loc, 0),
    profile: {
      totalFiles: ctx.files.length,
      languages,
      tools: detectTools(ctx.files),
      checklist: detectChecklist(ctx.files),
      ...(activity ? { activity } : {}),
    },
  }
}

const LOCATION_RE = /^(.+?):(\d+)$/

/**
 * Drop findings whose flagged line — or the line directly above it — carries the
 * inline ignore marker (`// repo-anti-rot-ignore`). Centralized here so scanners
 * stay marker-agnostic. Only findings with a `file:line` location can be inline-
 * ignored; the rest pass through untouched. Files are read once and cached.
 */
async function applyInlineIgnores(issues: Issue[], ctx: ScanContext): Promise<Issue[]> {
  const cache = new Map<string, string[] | null>()
  const out: Issue[] = []
  for (const issue of issues) {
    const m = issue.location.match(LOCATION_RE)
    const line = m ? parseInt(m[2], 10) : 0
    if (!m || !line) {
      out.push(issue)
      continue
    }
    const file = m[1]
    let lines = cache.get(file)
    if (lines === undefined) {
      const content = await ctx.readFile(file)
      lines = content ? content.split(/\r?\n/) : null
      cache.set(file, lines)
    }
    const onLine = lines?.[line - 1] ?? ""
    const above = lines?.[line - 2] ?? ""
    // Same-line marker (but not the -next-line variant, which targets the line below).
    const sameLine = onLine.includes(INLINE_IGNORE_MARKER) && !onLine.includes(INLINE_IGNORE_NEXT_LINE_MARKER)
    const nextLine = above.includes(INLINE_IGNORE_NEXT_LINE_MARKER)
    if (sameLine || nextLine) continue
    out.push(issue)
  }
  return out
}

/**
 * Run all scanners against a context and assemble a validated ScanReport.
 * Each scanner is isolated: a thrown error is logged and skipped, not fatal.
 *
 * `onProgress` fires once at the start and again after every scanner, so callers
 * (CLI/route/UI) can report genuine per-scanner progress instead of faking it.
 */
export async function runScan(
  ctx: ScanContext,
  scanners: Scanner[] = defaultScanners,
  onProgress?: (p: ScanProgress) => void,
): Promise<ScanReport> {
  return sharingTrees(() => scanAll(keepingFiles(ctx), scanners, onProgress))
}

/** Characters of source kept in memory during a scan. */
const MAX_KEPT_FILES = 24_000_000

/** The same context, reading each file from disk once: some twenty-five scanners go over the same list. */
function keepingFiles(ctx: ScanContext): ScanContext {
  const files = new Map<string, Promise<string | null>>()
  let size = 0
  const readFile = (file: string): Promise<string | null> => {
    const known = files.get(file)
    if (known) return known
    const reading = ctx.readFile(file)
    if (size < MAX_KEPT_FILES) {
      files.set(file, reading)
      reading.then(
        (text) => { size += text?.length ?? 0; if (size > MAX_KEPT_FILES) files.delete(file) },
        () => files.delete(file),
      )
    }
    return reading
  }
  return Object.assign(Object.create(ctx) as ScanContext, { readFile })
}

async function scanAll(
  ctx: ScanContext,
  scanners: Scanner[],
  onProgress?: (p: ScanProgress) => void,
): Promise<ScanReport> {
  const issues: Issue[] = []
  const completedScanners: string[] = []
  const failedScanners: string[] = []
  const durations: Record<string, number> = {}
  const skippedScanners: { id: string; reason: string }[] = []
  // Deep engines analyse applications in full; a generated, copied or dumped
  // repository gets the fast scanners only (see repo-profile.ts).
  const deep = new Set<Scanner>(addonScanners)
  if (scanners.some((s) => deep.has(s))) {
    const profile = await profileRepo(ctx)
    if (profile.junk) {
      const reason = `not an application to analyse in depth: ${profile.reasons.join("; ")}`
      for (const s of scanners) if (deep.has(s)) skippedScanners.push({ id: s.id, reason })
      scanners = scanners.filter((s) => !deep.has(s))
      ctx.log(`[repo-anti-rot] deep analysis skipped — ${reason}`)
    }
  }
  const total = scanners.length
  onProgress?.({ completed: 0, total })
  let completed = 0
  for (const scanner of scanners) {
    const started = Date.now()
    try {
      // Stamp the producing scanner here rather than asking every scanner to set
      // it: one place, impossible to forget, and a scanner cannot claim to be
      // another one.
      for (const issue of await scanner.run(ctx)) {
        const stamped = { ...issue, scanner: scanner.id }
        const rule = stamped.rule ?? ruleOf(stamped)
        issues.push({ ...stamped, rule, confidence: stamped.confidence ? vouched(rule, stamped.confidence) : confidenceOf(rule) })
      }
      completedScanners.push(scanner.id)
    } catch (err) {
      failedScanners.push(scanner.id)
      ctx.log(`[repo-anti-rot] scanner "${scanner.id}" failed: ${String(err)}`)
    }
    durations[scanner.id] = Date.now() - started
    completed++
    onProgress?.({ scanner: scanner.id, completed, total })
  }

  const baseWeights = ctx.config?.weights ?? DEFAULT_WEIGHTS
  const mute = ctx.config?.mute ?? []
  // Two suppression layers: inline markers in source, then config `mute` rules
  // (reviewed/accepted findings). Both drop findings before they reach the score.
  const inlineVisible = await applyInlineIgnores(issues, ctx)
  const visible = mute.length ? inlineVisible.filter((i) => !isMuted(i, mute)) : inlineVisible
  const lowConfidence = visible.filter((i) => i.confidence === "low")
  // After the suppressions: a place that was accepted must not take the others with it.
  const confident = await mergeSameCause(visible.filter((i) => i.confidence !== "low"), (f) => ctx.readFile(f))
  const { linesOfCode, profile } = await buildMetricsAndProfile(ctx)
  const factor = sizeFactor(linesOfCode)
  const weights = factor < 1 ? { ...baseWeights, sizeFactor: factor } : baseWeights
  const score = computeScore(confident, weights)
  const report: ScanReport = {
    schemaVersion: SCHEMA_VERSION,
    repo: ctx.repo,
    generatedAt: new Date().toISOString(),
    score,
    grade: scoreToGrade(score),
    issues: confident,
    ...(lowConfidence.length ? { lowConfidence } : {}),
    diagnostics: { completedScanners, failedScanners, history: ctx.history ?? "unavailable", durations, ...(skippedScanners.length ? { skippedScanners } : {}) },
    // Echo effective weights so the dashboard recomputes the score identically.
    config: { weights },
    metrics: { linesOfCode },
    profile,
  }

  // fail loudly if we ever drift from the shared schema
  return scanReportSchema.parse(report)
}

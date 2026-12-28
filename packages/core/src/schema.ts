import { z } from "zod"

/**
 * Versioned report schema — single source of truth shared by CLI, GitHub Action
 * and the dashboard. The shape intentionally matches the dashboard mock data in
 * `lib/mock-data.ts` so the UI can consume real reports without changes.
 *
 * Bump SCHEMA_VERSION on any breaking change and keep a migration note in HANDOFF.md.
 */
export const SCHEMA_VERSION = 1

export const gradeSchema = z.enum(["A", "B", "C", "D", "F"])
export type Grade = z.infer<typeof gradeSchema>

export const severitySchema = z.enum(["critical", "warning", "info"])
export type Severity = z.infer<typeof severitySchema>

export const categorySchema = z.enum([
  "env",
  "dependency",
  "branch",
  "todo",
  // Umbrella for security findings: committed secrets (working tree + git
  // history) and dependencies with known vulnerabilities (CVE/GHSA).
  "security",
  "dead-code",
  // Umbrella for repo/code hygiene: missing standard files, no tests/CI,
  // leftover debug statements, broken doc links, bus-factor risk.
  "hygiene",
])
export type IssueCategory = z.infer<typeof categorySchema>

/**
 * Back-compat for reports written before the `secret` category was folded into
 * the broader `security` category (schema stayed v1 — only an enum value was
 * renamed). Old ingested reports carry `"secret"`; map it forward on parse so
 * they still validate and render under the new category.
 */
const categoryInput = z.preprocess(
  (v) => (v === "secret" ? "security" : v),
  categorySchema,
)

export const flowStepSchema = z.object({
  role: z.enum(["source", "step", "guard", "sink"]),
  /** The expression or call, as written in the code. */
  text: z.string(),
  file: z.string().optional(),
  line: z.number().int().optional(),
})

export const issueSchema = z.object({
  id: z.string(),
  category: categoryInput,
  severity: severitySchema,
  title: z.string(),
  /** human-readable location, e.g. "src/server/db.ts:42" or "package.json" */
  location: z.string(),
  /** age in days since the problem was introduced (from git blame when available) */
  ageDays: z.number().int().nonnegative(),
  /** short explanation of why this is flagged */
  detail: z.string(),
  /**
   * Optional one-line snippet showing the offending code. For secrets this is
   * REDACTED (the credential is masked) so the report never leaks the value.
   */
  evidence: z.string().optional(),
  /** Stable input for an optional, separately requested deep analysis. */
  analysisRef: z.object({
    kind: z.literal("dependency"),
    ecosystem: z.string(),
    package: z.string(),
    version: z.string(),
    advisoryId: z.string(),
  }).optional(),
  /**
   * Optional AI-generated assessment. Attached client-side by the dashboard when
   * AI analysis is enabled; the core scanners never populate it.
   */
  aiNote: z.string().optional(),
  /**
   * Id of the scanner that produced this finding, stamped by the engine.
   *
   * Consumers that need to group findings by their source — the dashboard's
   * per-mode views, for one — would otherwise have to infer it from the shape of
   * `id`, which silently breaks the day an id format changes. Optional because
   * reports written before this field existed are still valid.
   */
  scanner: z.string().optional(),
  /** Specific check within the scanner (see rules.ts); stamped by the engine. */
  rule: z.string().optional(),
  /**
   * How often this kind of finding is right, measured on the labelled benchmark
   * (see confidence.ts). `low` findings are hidden by default and left out of
   * the score. Stamped by the engine; optional for older reports.
   */
  confidence: z.enum(["high", "medium", "low"]).optional(),
  /**
   * Data-flow path for injection findings from a deep engine: where untrusted
   * input enters (source), what carries it (step), what would have made it safe
   * (guard, when one was seen but did not apply), and where it lands (sink).
   * Absent for single-line rules, which cannot see a path.
   */
  flow: z.array(flowStepSchema).optional(),
  /** Other paths into the same sink (each starts at a different place to fix). */
  altFlows: z.array(z.array(flowStepSchema)).optional(),
  /**
   * Other places the same cause shows up at (`file:line`): one unchecked value
   * used by four calls is one finding with three more places.
   */
  places: z.array(z.string()).optional(),
})
export type Issue = z.infer<typeof issueSchema>

/** `src/a.ts:10`, or `src/a.ts:10 (+4 places)` when one cause shows up in several. */
export function locationText(issue: Pick<Issue, "location" | "places">): string {
  const n = issue.places?.length ?? 0
  return n ? `${issue.location} (+${n} ${n === 1 ? "place" : "places"})` : issue.location
}

/** The ids a finding answers to: its own, and what each of its other places would be called on its own. */
export function idsOf(issue: Pick<Issue, "id" | "location" | "places">): string[] {
  if (!issue.places?.length || !issue.id.endsWith(issue.location)) return [issue.id]
  const prefix = issue.id.slice(0, issue.id.length - issue.location.length)
  return [issue.id, ...issue.places.map((p) => prefix + p)]
}
export type FlowStep = z.infer<typeof flowStepSchema>

/**
 * Repo "profile" — what the codebase is made of: a language breakdown (by file
 * count and non-blank lines) and the ecosystems/tooling detected from manifest
 * files. Optional, so reports produced before profiling shipped still validate.
 */
export const repoProfileSchema = z.object({
  /** Total files the scan walked (after ignore globs). */
  totalFiles: z.number().int().nonnegative(),
  /** Source languages, sorted by lines of code descending. */
  languages: z.array(
    z.object({
      language: z.string(),
      files: z.number().int().nonnegative(),
      loc: z.number().int().nonnegative(),
    }),
  ),
  /** Detected ecosystems/tooling (e.g. "Node.js", "Docker", "GitHub Actions"). */
  tools: z.array(z.string()),
  /** Community-standard files present (README, LICENSE, CI, tests…). */
  checklist: z.record(z.string(), z.boolean()).optional(),
  /**
   * Commit activity over the last year. Counts only — no author identities.
   * Present only when the scan had the full history.
   */
  activity: z
    .object({
      lastCommitAt: z.string().optional(),
      commitsLastYear: z.number().int().nonnegative(),
      months: z.array(z.object({ month: z.string(), commits: z.number().int().nonnegative() })),
      authors: z.number().int().nonnegative(),
      coreAuthors: z.number().int().nonnegative(),
    })
    .optional(),
})
export type RepoProfile = z.infer<typeof repoProfileSchema>

export const scanReportSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  repo: z.object({
    owner: z.string(),
    name: z.string(),
    defaultBranch: z.string(),
    /** HEAD commit SHA at scan time — powers stable GitHub permalinks. */
    commit: z.string().optional(),
  }),
  generatedAt: z.string(), // ISO timestamp
  score: z.number().int().min(0).max(100),
  grade: gradeSchema,
  issues: z.array(issueSchema),
  /**
   * Findings from rules the benchmark shows are often wrong. Kept out of
   * `issues` (and so out of the score, counts and gates) but shipped so a
   * reader can still opt in to see them.
   */
  lowConfidence: z.array(issueSchema).optional(),
  diagnostics: z.object({
    completedScanners: z.array(z.string()),
    failedScanners: z.array(z.string()),
    history: z.enum(["shallow", "available", "unavailable"]),
    /** Wall time of each scanner in milliseconds, to find the slow ones. */
    durations: z.record(z.string(), z.number()).optional(),
    /** Scanners not run on purpose, with the reason (deep analysis of a generated or dumped repository). */
    skippedScanners: z.array(z.object({ id: z.string(), reason: z.string() })).optional(),
  }).optional(),
  /**
   * Effective scan configuration echoed into the report. Lets the dashboard
   * recompute the score client-side (for Snooze) with the SAME weights the scan
   * used, even when a repo overrides them via .repo-anti-rot.json.
   */
  config: z
    .object({
      weights: z.object({
        critical: z.number().nonnegative(),
        warning: z.number().nonnegative(),
        info: z.number().nonnegative(),
        // Absent in legacy reports: preserve their uncapped informational curve.
        infoCap: z.number().nonnegative().optional(),
        // Size discount on warning/info counts (see sizeFactor in engine.ts).
        // Absent in reports from before it existed: those scored at factor 1.
        sizeFactor: z.number().positive().max(1).optional(),
      }),
    })
    .optional(),
  /**
   * Repo size metrics, for normalized comparison (e.g. issues per 1000 lines) so
   * a big repo isn't unfairly compared to a small one on raw issue count.
   */
  metrics: z
    .object({
      /** non-blank lines across recognised source files */
      linesOfCode: z.number().int().nonnegative(),
    })
    .optional(),
  /** What the codebase is made of — languages and detected tooling. */
  profile: repoProfileSchema.optional(),
})
export type ScanReport = z.infer<typeof scanReportSchema>

"use client"

import { saveReport, type ScanReport, type StoredRepo } from "@/lib/reports-store"
import { applyCachedNotes } from "@/lib/ai-enrich"
import { applyCachedReviews } from "@/lib/ai-review-client"
import { runScanStream } from "@/lib/scan-client"
import { refreshPublishedShare } from "@/lib/share-refresh"

/**
 * Shared re-scan pipeline used by the manual Rescan button AND the background
 * scheduler: clone → scan (streamed progress) → saved AI answers → persist.
 *
 * Keeping it in one place means both entry points apply saved AI answers, progress
 * and persistence identically.
 */

export interface RescanHooks {
  /** progress in [0,1] plus a human-readable status line */
  onProgress?: (fraction: number, label: string) => void
  signal?: AbortSignal
}

/**
 * Re-scan a single stored repo and save the fresh report. Returns the saved
 * report, or `null` if the repo has no source URL (e.g. ingested from CI, so
 * there's nothing local to clone). Throws if the scan itself fails.
 */
export async function rescanRepo(repo: StoredRepo, hooks: RescanHooks = {}): Promise<ScanReport | null> {
  const url = repo.url
  if (!url) return null

  const results = await runScanStream([url], {
    signal: hooks.signal,
    onProgress: (s) => hooks.onProgress?.(s.fraction, s.label),
  })

  const result = results[0]
  if (!result?.ok || !result.report) {
    throw new Error(result?.error ?? "Scan failed")
  }

  // Nobody confirmed spending here, and the scheduler runs this unattended:
  // reuse what this browser already has, never ask a model.
  const report = applyCachedReviews(applyCachedNotes(result.report))

  const previous = {
    grade: repo.latest.grade,
    score: repo.latest.score,
    critical: repo.latest.issues.filter((i) => i.severity === "critical").length,
  }

  saveReport(report, url)
  // Keep a previously published README badge / share URL on this browser in sync.
  await refreshPublishedShare(report, url).catch(() => "failed")

  // Same webhook as CI ingest — browser rescans used to be silent.
  if (report.score < previous.score) {
    const critical = report.issues.filter((i) => i.severity === "critical").length
    void fetch("/api/notify-drop", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        owner: report.repo.owner,
        name: report.repo.name,
        previous,
        current: {
          grade: report.grade,
          score: report.score,
          critical,
        },
      }),
    }).catch(() => {})
  }

  return report
}

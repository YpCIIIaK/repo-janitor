import { NextResponse } from "next/server"
import { bearerToken, safeEqual } from "@/lib/api-auth"
import { limitsFromEnv, withScanSlot } from "@/lib/scan-limits"
import { sendMail } from "@/lib/mail"
import { buildDropDigest } from "@/lib/watch-email"
import { isSignificantDrop } from "@/lib/watch-drop"
import { scanWatchedRepo } from "@/lib/watch-scan"
import { listDueWatches, updateWatchCheckpoint } from "@/lib/watch-store"
import { isPublicGitUrl } from "@/lib/url-guard"
import { buildRegressionStory, idsOf, toStoryIssues } from "@repo-anti-rot/core"

/**
 * Server cron: rescan due watches, email on significant drop.
 *
 * Auth: `Authorization: Bearer $CRON_SECRET` only. A query `?secret=` used
 * to be accepted for cron hosts that cannot set headers; that puts the secret
 * in access logs, Referer, browser history and any reverse-proxy dump. Those
 * hosts can send a header. Unset CRON_SECRET → 503 (fail closed; this
 * endpoint spends real CPU).
 */

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 300

function cronBatch(): number {
  const n = Number.parseInt(process.env.WATCH_CRON_BATCH ?? "", 10)
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 10) : 3
}

function authorized(request: Request): boolean {
  const expected = process.env.CRON_SECRET?.trim()
  if (!expected) return false
  const bearer = bearerToken(request)
  return Boolean(bearer) && safeEqual(bearer, expected)
}

function absolute(origin: string, path: string): string {
  return `${origin.replace(/\/$/, "")}${path.startsWith("/") ? path : `/${path}`}`
}

const processState = globalThis as typeof globalThis & { rarWatchCronRunning?: boolean }
async function runCron(request: Request) {
  if (!authorized(request)) {
    const configured = Boolean(process.env.CRON_SECRET?.trim())
    return NextResponse.json(
      {
        error: configured ? "Unauthorized" : "CRON_SECRET is not set",
      },
      { status: configured ? 401 : 503 },
    )
  }

  if (processState.rarWatchCronRunning) return NextResponse.json({ ok: true, skipped: "already running" }, { status: 202 })
  processState.rarWatchCronRunning = true
  try { return await runBatch(request) } finally { processState.rarWatchCronRunning = false }
}

async function runBatch(request: Request) {

  const origin =
    process.env.REPO_ANTI_ROT_DASHBOARD_URL?.trim().replace(/\/$/, "") ||
    new URL(request.url).origin

  const batch = cronBatch()
  const due = await listDueWatches(batch)
  const limits = limitsFromEnv()
  const results: {
    id: string
    repo: string
    ok: boolean
    dropped?: boolean
    mailed?: boolean
    error?: string
  }[] = []

  for (const sub of due) {
    const repo = `${sub.owner}/${sub.name}`
    const urlOk = await isPublicGitUrl(sub.repoUrl)
    if (!urlOk.ok) {
      await updateWatchCheckpoint(sub.id, {
        lastGrade: sub.lastGrade,
        lastScore: sub.lastScore,
        lastSha: sub.lastSha,
        lastCheckedAt: new Date().toISOString(),
      })
      results.push({ id: sub.id, repo, ok: false, error: urlOk.reason })
      continue
    }

    try {
      const scan = await withScanSlot(limits, () =>
        scanWatchedRepo(sub.repoUrl, sub.lastSha),
      )
      const checkedAt = new Date().toISOString()

      if (!scan.ok) {
        await updateWatchCheckpoint(sub.id, {
          lastGrade: sub.lastGrade,
          lastScore: sub.lastScore,
          lastSha: sub.lastSha,
          lastCheckedAt: checkedAt,
        })
        results.push({ id: sub.id, repo, ok: false, error: scan.error })
        continue
      }

      const verdict = isSignificantDrop(
        { grade: sub.lastGrade, score: sub.lastScore },
        { grade: scan.grade, score: scan.score },
      )

      const storyIssues = toStoryIssues(scan.issues)
      const prevIds = sub.lastIssueIds ?? []
      const story = buildRegressionStory(
        { score: sub.lastScore, grade: sub.lastGrade, issueIds: prevIds },
        { score: scan.score, grade: scan.grade, issues: storyIssues },
      )
      // Without a stored baseline, "new" is everything — prefer top findings instead.
      const hasBaseline = prevIds.length > 0

      let mailed = false
      if (verdict.dropped) {
        const mail = buildDropDigest({
          owner: sub.owner,
          name: sub.name,
          prevGrade: sub.lastGrade,
          prevScore: sub.lastScore,
          nextGrade: scan.grade,
          nextScore: scan.score,
          critical: scan.critical,
          warning: scan.warning,
          commits: scan.commits,
          scanUrl: absolute(origin, `/?url=${encodeURIComponent(sub.repoUrl)}`),
          manageUrl: absolute(origin, `/watch/${sub.manageToken}`),
          unsubUrl: absolute(
            origin,
            `/api/watch?token=${encodeURIComponent(sub.unsubToken)}`,
          ),
          storyHeadline: story.headline,
          newFindings: hasBaseline ? story.newFindings : undefined,
          topFindings: hasBaseline
            ? undefined
            : storyIssues
                .filter((i) => i.severity === "critical" || i.severity === "warning")
                .slice(0, 5),
        })
        const sent = await sendMail({ to: sub.email, ...mail })
        mailed = sent.ok
      }

      await updateWatchCheckpoint(sub.id, {
        // Failed delivery keeps the old baseline so the drop is retried on the
        // next daily check. Advancing it would silently lose the notification.
        lastGrade: verdict.dropped && !mailed ? sub.lastGrade : scan.grade,
        lastScore: verdict.dropped && !mailed ? sub.lastScore : scan.score,
        lastSha: verdict.dropped && !mailed ? sub.lastSha : scan.sha,
        lastCheckedAt: checkedAt,
        lastNotifiedAt: mailed ? checkedAt : undefined,
        lastIssueIds: verdict.dropped && !mailed ? sub.lastIssueIds : storyIssues.flatMap(idsOf),
      })

      results.push({
        id: sub.id,
        repo,
        ok: true,
        dropped: verdict.dropped,
        mailed,
      })
    } catch (err) {
      results.push({
        id: sub.id,
        repo,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  return NextResponse.json({
    ok: true,
    checked: results.length,
    results,
  })
}

export async function POST(request: Request) {
  return runCron(request)
}

/** GET for simple uptime cron services that only GET. */
export async function GET(request: Request) {
  return runCron(request)
}

import { NextResponse } from "next/server"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isSecretFile, maskSecrets } from "@repo-anti-rot/core"
import { aiReviewMode, modelInfo, MODEL_ID } from "@/lib/ai-models"
import { Budget, LimitReached } from "@/lib/ai-review/budget"
import { AskError, openRouterAsk } from "@/lib/ai-review/openrouter"
import { openProject } from "@/lib/ai-review/project"
import type { ReviewFinding } from "@/lib/ai-review/prompt"
import { reviewFinding } from "@/lib/ai-review/run"
import { MAX_REVIEW_FINDINGS, REVIEW_LIMITS, type ReviewEvent } from "@/lib/ai-review/types"
import { dirSizeExceeds, MAX_CLONE_BYTES, run, SIZE_POLL_MS } from "@/lib/clone-runner"
import { isOwner } from "@/lib/owner"
import { readJson } from "@/lib/request-json"
import { clientIp, limitsFromEnv, withScanSlot } from "@/lib/scan-limits"
import { isPublicGitUrl } from "@/lib/url-guard"
import { allowRate } from "@/lib/watch-rate"

/**
 * AI review of findings, paid by the visitor.
 *
 * Runs only with the visitor's own key and an explicit `consent`; the server's
 * key is never used here. Clones the scanned commit, lets the model read it
 * through two read-only tools, and streams one verdict per finding as NDJSON.
 * Repository code is never executed. The key is neither logged nor stored.
 */
export const runtime = "nodejs"
export const maxDuration = 720

const JOBS = 6
const GIT_ENV = {
  GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "echo", GIT_PROTOCOL_FROM_USER: "0", GIT_LFS_SKIP_SMUDGE: "1",
  GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "protocol.file.allow", GIT_CONFIG_VALUE_0: "never", GIT_CONFIG_KEY_1: "http.followRedirects", GIT_CONFIG_VALUE_1: "false",
}

const str = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "")

function readFindings(raw: unknown): ReviewFinding[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_REVIEW_FINDINGS) return null
  const out: ReviewFinding[] = []
  for (const x of raw as Record<string, unknown>[]) {
    if (!x || typeof x !== "object" || typeof x.id !== "string" || !x.id || typeof x.title !== "string" || typeof x.location !== "string") return null
    out.push({
      id: str(x.id, 300), title: maskSecrets(str(x.title, 500)), rule: str(x.rule, 100), location: str(x.location, 500),
      flow: (Array.isArray(x.flow) ? x.flow.slice(0, 30) as Record<string, unknown>[] : []).filter((s) => s && typeof s === "object")
        .map((s) => ({ text: maskSecrets(str(s.text, 300)), file: str(s.file, 400) || undefined, line: Number.isInteger(s.line) ? Number(s.line) : undefined })),
    })
  }
  return new Set(out.map((f) => f.id)).size === out.length ? out : null
}

export async function POST(request: Request) {
  const bad = (error: string, status = 400) => NextResponse.json({ error }, { status, headers: { "Cache-Control": "no-store" } })
  if (aiReviewMode() === "local") return bad("Paid AI review is switched off on this installation.", 403)
  let body: Record<string, unknown>
  try { body = (await readJson(request, 512 * 1024)) as Record<string, unknown> } catch { return bad("Invalid JSON body") }
  if (!body || typeof body !== "object") return bad("Invalid JSON body")
  if (body.consent !== true) return bad("The review has to be confirmed first.")
  const apiKey = str(body.apiKey, 300).trim(), model = str(body.model, 120).trim(), repoUrl = str(body.repoUrl, 500).trim(), commit = str(body.commit, 64)
  if (!apiKey || /[^\x21-\x7e]/.test(apiKey)) return bad("Add your own OpenRouter key.")
  if (!MODEL_ID.test(model) || model.endsWith(":online")) return bad("Unknown model id.")
  const limit = Number(body.limitUsd)
  if (!(limit >= REVIEW_LIMITS.min && limit <= REVIEW_LIMITS.max)) return bad(`The limit must be between $${REVIEW_LIMITS.min} and $${REVIEW_LIMITS.max}.`)
  if (commit && !/^[0-9a-f]{40}$/i.test(commit)) return bad("Commit must be a full 40-character SHA.")
  const findings = readFindings(body.findings)
  if (!findings) return bad(`Send 1 to ${MAX_REVIEW_FINDINGS} findings.`)
  const locale = body.locale === "ru" ? "ru" : "en"
  const safe = await isPublicGitUrl(repoUrl)
  if (!safe.ok) return bad(`Unsafe repository URL: ${safe.reason}`)
  const limits = limitsFromEnv()
  if (!isOwner(request) && !allowRate(`ai-review:${clientIp(request, limits.trustedProxyHops)}`, 10, 60 * 60_000)) return bad("Too many AI reviews. Try again later.", 429)
  let info
  try { info = await modelInfo(model) } catch { return bad("OpenRouter's catalogue is not reachable. Nothing was spent.", 502) }
  if (!info) return bad("OpenRouter no longer offers this model. Choose another one.", 422)
  if (!info.tools) return bad("This model cannot look things up in the code. Choose another one.", 422)

  const cancelled = new AbortController()
  const stop = new AbortController() // our own reasons to stop: limit, refused key
  const signal = AbortSignal.any([request.signal, cancelled.signal, stop.signal, AbortSignal.timeout(690_000)])
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    cancel() { cancelled.abort() },
    async start(controller) {
      const send = (e: ReviewEvent) => { try { controller.enqueue(encoder.encode(JSON.stringify(e) + "\n")) } catch { cancelled.abort() } }
      const heartbeat = setInterval(() => send({ type: "heartbeat" }), 15_000)
      const budget = new Budget(limit)
      let workspace: string | null = null
      let reason: Extract<ReviewEvent, { type: "done" }>["reason"] = "finished"
      let checked = 0
      try {
        workspace = await mkdtemp(join(tmpdir(), "repo-anti-rot-review-"))
        const dir = join(workspace, "checkout")
        send({ type: "phase", phase: "clone" })
        const cloned = await withScanSlot(limits, () => checkout(repoUrl, commit, dir, signal), signal)
        if (cloned !== "ok") { reason = cloned; return }
        send({ type: "phase", phase: "review" })
        const project = await openProject(dir, maskSecrets, isSecretFile)
        const ask = openRouterAsk({ apiKey, model, max: info.max, budget, signal })
        const queue = [...findings]
        let failures = 0
        await Promise.all(Array.from({ length: Math.min(JOBS, queue.length) }, async () => {
          for (let f = queue.shift(); f && !signal.aborted; f = queue.shift()) {
            try {
              const review = await reviewFinding(project, f, ask, locale)
              if (review.verdict !== "none") checked++
              send({ type: "result", id: f.id, review, spentUsd: budget.spent })
            } catch (err) {
              if (signal.aborted) return
              if (err instanceof LimitReached) reason = "limit"
              else if (err instanceof AskError && err.code !== "unavailable") reason = err.code
              else if (++failures < 3) continue
              else reason = "unavailable"
              if (reason === "limit") { queue.length = 0; return } // running ones have their money set aside
              stop.abort()
            }
          }
        }))
        if (reason === "finished" && failures > 0 && checked === 0) reason = "unavailable"
      } catch { if (reason === "finished") reason = "unavailable" } finally {
        if (signal.aborted && !stop.signal.aborted) reason = "cancelled"
        send({ type: "done", reason, checked, total: findings.length, spentUsd: budget.spent })
        clearInterval(heartbeat)
        if (workspace) await rm(workspace, { recursive: true, force: true }).catch(() => {})
        try { controller.close() } catch { /* the visitor left */ }
      }
    },
  })
  return new Response(stream, { headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store, no-transform" } })
}

async function checkout(url: string, commit: string, dir: string, signal: AbortSignal): Promise<"ok" | "clone" | "commit"> {
  const big = new AbortController()
  const watchdog = setInterval(async () => { if (await dirSizeExceeds(dir, MAX_CLONE_BYTES)) big.abort() }, SIZE_POLL_MS)
  const both = AbortSignal.any([signal, big.signal])
  try {
    if ((await run("git", ["clone", "--depth", "1", "--single-branch", url, dir], { timeoutMs: 120_000, signal: both, env: GIT_ENV })).code !== 0) return "clone"
    if (!commit) return "ok"
    if ((await run("git", ["-C", dir, "fetch", "--depth", "1", "origin", commit], { timeoutMs: 60_000, signal: both, env: GIT_ENV })).code !== 0) return "commit"
    return (await run("git", ["-C", dir, "checkout", "--detach", commit], { timeoutMs: 30_000, signal: both, env: GIT_ENV })).code === 0 ? "ok" : "commit"
  } finally { clearInterval(watchdog) }
}

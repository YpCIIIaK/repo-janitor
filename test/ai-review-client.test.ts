import { afterEach, describe, expect, it, vi } from "vitest"
import { applyCachedReviews, estimateReview, reviewTargets, runAiReview } from "@/lib/ai-review-client"
import { DEFAULT_SETTINGS } from "@/lib/ai-settings"
import { patchIssues, saveReport, type StoredRepo } from "@/lib/reports-store"
import { rescanRepo } from "@/lib/rescan"
import { installWindow, issue, report } from "./helpers"

vi.mock("@/lib/share-refresh", () => ({ refreshPublishedShare: vi.fn(async () => "skipped") }))
afterEach(() => vi.unstubAllGlobals())

const deep = (id: string, over = {}) => issue({ id, scanner: "js-taint", category: "security", severity: "warning", ...over })
const commit = "b".repeat(40)
const withCommit = (issues: ReturnType<typeof issue>[], c = commit) => report(issues, { repo: { owner: "acme", name: "widget", defaultBranch: "main", commit: c } })
const review = { verdict: "real", chance: 80, why: "w", quotes: [], quotesTrue: false }
const settings = { ...DEFAULT_SETTINGS, apiKey: "k", categories: { ...DEFAULT_SETTINGS.categories, security: true } }
const stream = (...e: object[]) => new Response(e.map((x) => JSON.stringify(x)).join("\n") + "\n")

describe("reviewTargets", () => {
  it("takes dangerous code findings only, critical first", () => {
    const r = report([deep("w"), deep("c", { severity: "critical" }), deep("i", { severity: "info" }), deep("l", { confidence: "low" }), deep("n", { location: "package.json" }), issue({ id: "s", scanner: "secrets", category: "security" }), deep("d", { aiReview: { ...review, model: "m", at: "" } })])
    expect(reviewTargets(r).map((i) => i.id)).toEqual(["c", "w"])
  })
})

describe("runAiReview", () => {
  it("merges verdicts and does not pay twice for the same commit", async () => {
    installWindow()
    const f = vi.fn(async () => stream({ type: "phase", phase: "review" }, { type: "result", id: "1", review, spentUsd: 0.001 }, { type: "done", reason: "finished", checked: 1, total: 1, spentUsd: 0.001 }))
    vi.stubGlobal("fetch", f)
    const out = await runAiReview(withCommit([deep("1")]), "https://x/y", { settings, limitUsd: 0.1, locale: "en" })
    expect(out).toMatchObject({ reason: "finished", checked: 1, left: 0, spentUsd: 0.001 })
    expect(out.report.issues[0].aiReview).toMatchObject({ verdict: "real", model: settings.model })
    const again = await runAiReview(withCommit([deep("1")]), "https://x/y", { settings, limitUsd: 0.1, locale: "en" })
    expect(again.spentUsd).toBe(0)
    expect(f).toHaveBeenCalledTimes(1)
    expect(applyCachedReviews(withCommit([deep("1")], "c".repeat(40)), settings.model).issues[0].aiReview).toBeUndefined()
  })
  it("keeps what arrived when the stream breaks off", async () => {
    installWindow()
    vi.stubGlobal("fetch", vi.fn(async () => stream({ type: "result", id: "1", review, spentUsd: 0.001 })))
    expect(await runAiReview(withCommit([deep("1"), deep("2")]), "u", { settings, limitUsd: 0.1, locale: "en" })).toMatchObject({ reason: "unavailable", checked: 1, left: 1 })
  })
  it("shows the server's refusal", async () => {
    installWindow()
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "no" }, { status: 422 })))
    expect(await runAiReview(withCommit([deep("1")]), "u", { settings, limitUsd: 0.1, locale: "en" })).toMatchObject({ error: "no", checked: 0, spentUsd: 0 })
  })
})

it("estimates about a tenth of a cent for the measured model", () => {
  expect(estimateReview(1, { price: { prompt: 0.1, completion: 0.4 } })).toBeCloseTo(0.0011, 4)
})

it("a repeated scan never asks a model, even with a key and categories on", async () => {
  const storage = installWindow()
  storage.setItem("repo-anti-rot:ai-settings:v1", JSON.stringify(settings))
  const f = vi.fn(async (url: string) => { expect(url).toBe("/api/scan"); return stream({ type: "repo-done", url: "u", ok: true, report: withCommit([deep("1")]) }, { type: "done" }) })
  vi.stubGlobal("fetch", f)
  await rescanRepo({ id: "acme/widget", url: "u", owner: "acme", name: "widget", defaultBranch: "main", latest: withCommit([]), history: [], scannedAt: "" } satisfies StoredRepo)
  expect(f).toHaveBeenCalledTimes(1)
})

it("saving one scan twice keeps the comparison with the scan before it", () => {
  const storage = installWindow()
  const read = () => (JSON.parse(storage.getItem("repo-anti-rot:reports:v1")!) as StoredRepo[])[0]
  saveReport(report([issue({ id: "old" })]))
  const next = report([issue({ id: "new" })], { generatedAt: "2026-02-01T00:00:00.000Z" })
  saveReport(next); saveReport(next)
  expect(read().prevIssueIds).toEqual(["old"])
  expect(patchIssues("acme/widget", next.generatedAt, new Map([["new", { aiNote: "n" }]]))).toBe(true)
  expect(read().latest.issues[0].aiNote).toBe("n")
  expect(patchIssues("acme/widget", "older", new Map([["new", {}]]))).toBe(false)
})

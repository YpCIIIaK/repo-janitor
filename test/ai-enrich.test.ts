import { describe, it, expect, afterEach, beforeEach, vi } from "vitest"

// Mock the transport so no real network/proxy is hit; assert on what we'd send.
const fetchCompletion = vi.fn()
vi.mock("@/lib/ai-client", () => ({ fetchCompletion: (...a: unknown[]) => fetchCompletion(...a) }))

import { enrichReport, aiTargetCount, analyzeOneIssue } from "@/lib/ai-enrich"
import { Budget } from "@/lib/ai-review/budget"
import { saveAiSettings, DEFAULT_SETTINGS } from "@/lib/ai-settings"
import { clearAiCache } from "@/lib/ai-cache"
import { issue, report, installWindow } from "./helpers"

beforeEach(() => {
  installWindow()
  fetchCompletion.mockReset()
})
afterEach(() => vi.unstubAllGlobals())

/** Configure AI on with the given enabled categories. */
function enableAi(categories: string[]) {
  saveAiSettings({
    ...DEFAULT_SETTINGS,
    apiKey: "sk-test",
    model: "m",
    categories: { ...DEFAULT_SETTINGS.categories, ...Object.fromEntries(categories.map((c) => [c, true])) } as never,
  })
  clearAiCache()
}

describe("enrichReport", () => {
  it("sends only what a confirmed spending limit covers", async () => {
    enableAi(["hygiene"])
    fetchCompletion.mockImplementation(async (_b, _s, onCost) => { onCost(0.001); return "1: Add it" })
    const max = { prompt: 1, completion: 1 }, r = report([issue({ id: "a" })])
    expect((await enrichReport(r, { spending: { budget: new Budget(0.0001), max } })).issues[0].aiError).toBeUndefined()
    expect(fetchCompletion).not.toHaveBeenCalled()
    const budget = new Budget(0.1)
    expect((await enrichReport(r, { spending: { budget, max } })).issues[0].aiNote).toBe("Add it")
    expect(fetchCompletion.mock.calls[0][0].maxPrice).toEqual(max)
    expect(budget.spent).toBe(0.001)
  })

  it("skips info notes even when their category is enabled", async () => {
    enableAi(["security"])
    const r = report([issue({ id: "note", category: "security", severity: "info" })])
    expect(aiTargetCount(r)).toBe(0)
    expect(await enrichReport(r)).toBe(r)
    expect(await analyzeOneIssue(r.issues[0], { ...DEFAULT_SETTINGS, apiKey: "test" })).toBeNull()
    expect(fetchCompletion).not.toHaveBeenCalled()
  })

  it("marks malformed warning answers as failed without caching them", async () => {
    enableAi(["security"])
    fetchCompletion.mockResolvedValue("1. **Analyze the User's Request:**")
    const r = report([issue({ category: "security" })])
    const out = await enrichReport(r)
    expect(out.issues[0].aiNote).toBeUndefined()
    expect(out.issues[0].aiError).toContain("failed")
    expect(aiTargetCount(r)).toBe(1)
    fetchCompletion.mockResolvedValue("1: Upgrade now — verify the affected dependency path.")
    const retry = await enrichReport(out)
    expect(retry.issues[0].aiNote).toContain("Upgrade now")
    expect(retry.issues[0].aiError).toBeUndefined()
  })

  it("preserves successful answers and marks missing batch answers as failed", async () => {
    enableAi(["hygiene"])
    fetchCompletion.mockResolvedValue("1: Add it")
    const out = await enrichReport(report([issue({ id: "a" }), issue({ id: "b", severity: "critical" })]))
    expect(out.issues[0].aiNote).toBe("Add it")
    expect(out.issues[1].aiError).toContain("failed")
  })

  it("is a no-op without an API key", async () => {
    const r = report([issue({ category: "hygiene" })])
    expect(await enrichReport(r)).toBe(r)
    expect(fetchCompletion).not.toHaveBeenCalled()
  })

  it("is a no-op when no category is enabled", async () => {
    saveAiSettings({ ...DEFAULT_SETTINGS, apiKey: "sk-test" })
    const r = report([issue({ category: "hygiene" })])
    expect(await enrichReport(r)).toBe(r)
    expect(fetchCompletion).not.toHaveBeenCalled()
  })

  it("attaches a verdict per finding in enabled categories", async () => {
    enableAi(["hygiene"])
    fetchCompletion.mockResolvedValue("1: Add it\n2: Safe to ignore")
    const r = report([
      issue({ id: "a", category: "hygiene" }),
      issue({ id: "b", category: "hygiene" }),
    ])
    const out = await enrichReport(r)
    expect(out.issues.find((i) => i.id === "a")?.aiNote).toBe("Add it")
    expect(out.issues.find((i) => i.id === "b")?.aiNote).toBe("Safe to ignore")
    expect(fetchCompletion).toHaveBeenCalledOnce() // one batched request
  })

  it("leaves findings in disabled categories untouched", async () => {
    enableAi(["hygiene"])
    fetchCompletion.mockResolvedValue("1: Add it")
    const out = await enrichReport(
      report([issue({ id: "a", category: "hygiene" }), issue({ id: "b", category: "security" })]),
    )
    expect(out.issues.find((i) => i.id === "b")?.aiNote).toBeUndefined()
  })

  it("re-uses cached verdicts on a second run without re-asking", async () => {
    enableAi(["hygiene"])
    fetchCompletion.mockResolvedValue("1: Add it")
    const r = report([issue({ id: "a", category: "hygiene" })])
    await enrichReport(r)
    fetchCompletion.mockClear()
    const out = await enrichReport(r)
    expect(fetchCompletion).not.toHaveBeenCalled()
    expect(out.issues[0].aiNote).toBe("Add it")
  })

  it("reports progress for the new analyses", async () => {
    enableAi(["hygiene"])
    fetchCompletion.mockResolvedValue("1: Add it")
    const onProgress = vi.fn()
    await enrichReport(report([issue({ id: "a", category: "hygiene" })]), { onProgress })
    expect(onProgress).toHaveBeenCalledWith(0, 1)
    expect(onProgress).toHaveBeenLastCalledWith(1, 1)
  })
})

describe("web search", () => {
  function enableAiWeb(categories: string[], webSearch: boolean) {
    saveAiSettings({
      ...DEFAULT_SETTINGS,
      apiKey: "sk-test",
      model: "m",
      webSearch,
      categories: { ...DEFAULT_SETTINGS.categories, ...Object.fromEntries(categories.map((c) => [c, true])) } as never,
    })
    clearAiCache()
  }

  it("requests web search for security findings when enabled", async () => {
    enableAiWeb(["security"], true)
    fetchCompletion.mockResolvedValue("1: Upgrade now")
    await enrichReport(report([issue({ id: "a", category: "security" })]))
    expect(fetchCompletion.mock.calls[0][0]).toMatchObject({ web: true })
  })

  it("does NOT request web search for repo-internal categories (hygiene)", async () => {
    enableAiWeb(["hygiene"], true)
    fetchCompletion.mockResolvedValue("1: Fix it")
    await enrichReport(report([issue({ id: "a", category: "hygiene" })]))
    expect(fetchCompletion.mock.calls[0][0]).toMatchObject({ web: false })
  })

  it("does NOT request web search when the toggle is off", async () => {
    enableAiWeb(["security"], false)
    fetchCompletion.mockResolvedValue("1: Upgrade now")
    await enrichReport(report([issue({ id: "a", category: "security" })]))
    expect(fetchCompletion.mock.calls[0][0]).toMatchObject({ web: false })
  })

  it("caches web verdicts separately from non-web (toggling re-asks)", async () => {
    enableAiWeb(["security"], false)
    fetchCompletion.mockResolvedValue("1: Low risk here")
    const r = report([issue({ id: "a", category: "security" })])
    await enrichReport(r)
    // Flip web ON *without* clearing the cache: the non-web verdict lives under a
    // different namespace, so the model must be asked again.
    saveAiSettings({
      ...DEFAULT_SETTINGS,
      apiKey: "sk-test",
      model: "m",
      webSearch: true,
      categories: { ...DEFAULT_SETTINGS.categories, security: true } as never,
    })
    fetchCompletion.mockClear()
    fetchCompletion.mockResolvedValue("1: Upgrade now")
    const out = await enrichReport(r)
    expect(fetchCompletion).toHaveBeenCalledOnce()
    expect(out.issues[0].aiNote).toBe("Upgrade now")
  })
})

describe("aiTargetCount", () => {
  it("is 0 without a key or enabled category", () => {
    expect(aiTargetCount(report([issue()]))).toBe(0)
  })

  it("counts uncached findings in enabled categories", async () => {
    enableAi(["hygiene"])
    const r = report([issue({ id: "a", category: "hygiene" }), issue({ id: "b", category: "security" })])
    expect(aiTargetCount(r)).toBe(1) // only the hygiene one
    fetchCompletion.mockResolvedValue("1: Add it")
    await enrichReport(r)
    expect(aiTargetCount(r)).toBe(0) // now cached
  })
})

describe("analyzeOneIssue", () => {
  it("returns null without a key", async () => {
    const settings = { ...DEFAULT_SETTINGS, apiKey: "" }
    expect(await analyzeOneIssue(issue(), settings)).toBeNull()
  })

  it("returns the single verdict, ignoring category toggles", async () => {
    fetchCompletion.mockResolvedValue("Rotate now")
    const settings = { ...DEFAULT_SETTINGS, apiKey: "sk-test" }
    expect(await analyzeOneIssue(issue({ id: "x", category: "security" }), settings)).toBe("Rotate now")
  })
})

import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ReviewEvent } from "@/lib/ai-review/types"

const mocks = vi.hoisted(() => ({ run: vi.fn() }))
vi.mock("server-only", () => ({}))
vi.mock("@/lib/url-guard", () => ({ isPublicGitUrl: vi.fn(async (u: string) => (u.includes("127.0.0.1") ? { ok: false, reason: "private" } : { ok: true })) }))
vi.mock("@/lib/clone-runner", () => ({ MAX_CLONE_BYTES: 1e9, SIZE_POLL_MS: 2000, dirSizeExceeds: vi.fn(async () => false), run: mocks.run }))

import { POST } from "@/app/api/ai/review/route"
import { GET } from "@/app/api/ai/models/route"
import { resetModelCache } from "@/lib/ai-models"
import { resetWatchRate } from "@/lib/watch-rate"

const endpoints = (tools = true) => ({ data: { name: "M", endpoints: [{ context_length: 1000, supported_parameters: tools ? ["tools"] : [], pricing: { prompt: "0.0000001", completion: "0.0000004" } }] } })
const good = JSON.stringify({ verdict: "false", chance_real: 5, quotes: ["db.query(id)"], why: "bound" })
let chats: RequestInit[] = []
let chat: () => Response
const body = (o: object = {}) => ({ consent: true, apiKey: "sk-user", model: "v/m", limitUsd: 0.1, repoUrl: "https://github.com/a/b", commit: "a".repeat(40), findings: [{ id: "1", title: "t", rule: "r", location: "src/a.js:1", flow: [] }, { id: "2", title: "t", rule: "r", location: "src/a.js:1", flow: [] }], ...o })
const post = (o: object = {}) => POST(new Request("http://localhost/api/ai/review", { method: "POST", body: JSON.stringify(body(o)) }))
const events = async (r: Response) => (await r.text()).trim().split("\n").map((l) => JSON.parse(l) as ReviewEvent)

beforeEach(() => {
  resetModelCache(); resetWatchRate(); chats = []
  chat = () => Response.json({ choices: [{ message: { role: "assistant", content: good } }], usage: { cost: 0.001 } })
  mocks.run.mockReset().mockImplementation(async (_c: string, args: string[]) => {
    if (args[0] === "clone") { const dir = args.at(-1)!; mkdirSync(join(dir, "src"), { recursive: true }); writeFileSync(join(dir, "src/a.js"), "db.query(id)\n") }
    return { code: 0, stdout: "", stderr: "" }
  })
  vi.stubEnv("OPENROUTER_API_KEY", "sk-server")
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    if (url.includes("/endpoints")) return url.includes("gone") ? new Response("{}", { status: 404 }) : Response.json(endpoints(!url.includes("notools")))
    chats.push(init); return chat()
  }))
})
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

describe("POST /api/ai/review", () => {
  it.each([
    ["no consent", { consent: false }, 400], ["no key, although the server has one", { apiKey: "" }, 400], ["limit too high", { limitUsd: 1000 }, 400], ["limit missing", { limitUsd: undefined }, 400],
    ["nothing to review", { findings: [] }, 400], ["an unsafe address", { repoUrl: "http://127.0.0.1/x" }, 400], ["a short commit", { commit: "abc" }, 400], ["a removed model", { model: "v/gone" }, 422], ["a model without tools", { model: "v/notools" }, 422],
  ])("refuses %s without spending", async (_n, o, status) => {
    expect((await post(o)).status).toBe(status)
    expect(chats).toHaveLength(0)
    expect(mocks.run).not.toHaveBeenCalled()
  })
  it("refuses everything in local mode", async () => {
    vi.stubEnv("REPO_ANTI_ROT_AI_REVIEW", "local")
    expect((await post()).status).toBe(403)
    expect(chats).toHaveLength(0)
  })
  it("streams a verdict per finding, on the visitor's key", async () => {
    const e = await events(await post())
    expect(e.filter((x) => x.type === "result").map((x) => x.type === "result" && [x.id, x.review.verdict, x.review.quotesTrue])).toEqual([["1", "false", true], ["2", "false", true]])
    expect(e.at(-1)).toEqual({ type: "done", reason: "finished", checked: 2, total: 2, spentUsd: 0.002 })
    for (const c of chats) expect((c.headers as Record<string, string>).Authorization).toBe("Bearer sk-user")
  })
  it("stops at the limit", async () => {
    chat = () => Response.json({ choices: [{ message: { role: "assistant", content: good } }], usage: { cost: 0.049 } })
    const findings = Array.from({ length: 20 }, (_, i) => ({ id: String(i), title: "t", rule: "r", location: "src/a.js:1", flow: [] }))
    const done = (await events(await post({ findings, limitUsd: 0.05 }))).at(-1)
    expect(done).toMatchObject({ type: "done", reason: "limit" })
    expect(chats.length).toBeLessThan(20)
  })
  it("tells a refused key apart, and does not repeat it", async () => {
    chat = () => Response.json({ error: { code: 401 } }, { status: 401 })
    expect((await events(await post())).at(-1)).toMatchObject({ reason: "key", checked: 0, spentUsd: 0 })
  })
  it("asks nobody when the repository or the commit is gone", async () => {
    mocks.run.mockResolvedValueOnce({ code: 128, stdout: "", stderr: "" })
    expect((await events(await post())).at(-1)).toMatchObject({ reason: "clone", spentUsd: 0 })
    mocks.run.mockResolvedValueOnce({ code: 0, stdout: "", stderr: "" }).mockResolvedValueOnce({ code: 1, stdout: "", stderr: "" })
    expect((await events(await post())).at(-1)).toMatchObject({ reason: "commit", spentUsd: 0 })
    expect(chats).toHaveLength(0)
  })
})

it("GET /api/ai/models tells the price and whether a model exists", async () => {
  const get = async (id: string) => (await GET(new Request(`http://localhost/api/ai/models?id=${id}`))).json() as Promise<{ review: string; model: { price: object } | null }>
  expect((await get("v/m")).model?.price).toEqual({ prompt: expect.closeTo(0.1), completion: expect.closeTo(0.4) })
  expect((await get("v/gone")).model).toBeNull()
  expect((await get("../../x")).model).toBeNull()
})

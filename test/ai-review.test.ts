import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { isSecretFile, maskSecrets } from "@repo-anti-rot/core"
import { Budget, LimitReached, worstCost } from "@/lib/ai-review/budget"
import { AskError, openRouterAsk } from "@/lib/ai-review/openrouter"
import { openProject } from "@/lib/ai-review/project"
import { readVerdict, REVIEW_ROUNDS } from "@/lib/ai-review/prompt"
import { reviewFinding, type ChatMessage } from "@/lib/ai-review/run"

const dirs: string[] = []
afterEach(() => { vi.unstubAllGlobals(); dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })) })
function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "rar-review-")); dirs.push(root)
  for (const [f, s] of Object.entries(files)) { mkdirSync(dirname(join(root, f)), { recursive: true }); writeFileSync(join(root, f), s) }
  return root
}
const open = (root: string) => openProject(root, maskSecrets, isSecretFile)
const finding = { id: "a", title: "SQL injection", rule: "r", location: "src/a.js:2", flow: [{ text: "req.query.id", file: "src/a.js", line: 1 }] }
const say = (content: string): ChatMessage => ({ role: "assistant", content })
const answer = (o: object = {}) => JSON.stringify({ verdict: "real", chance_real: 90, quotes: ["db.query(id)"], why: "x", ...o })

describe("maskSecrets", () => {
  it("hides credentials and keeps code", () => {
    // Built from parts, so that no scanner takes this file for a leak.
    const aws = "AKIA" + "ABCDEFGHIJKLMNOP"
    const out = maskSecrets(`const k = "${aws}"\npassword: 'hunter2hunter2'\n$c = ['api_key' => "abcdefghij"];\nurl = "postgres://bob:s3cretpw@db/x"\nconst token = req.query.token`)
    for (const s of [aws, "hunter2hunter2", "abcdefghij", "s3cretpw"]) expect(out).not.toContain(s)
    expect(out).toContain("const token = req.query.token")
  })
  it("hides a private key body", () => {
    const head = "-----BEGIN RSA " + "PRIVATE KEY-----"
    expect(maskSecrets(`${head}\nMIIabc\n-----END RSA ${"PRIVATE KEY-----"}\nafter`)).not.toContain("MIIabc")
  })
  it("knows files that hold credentials", () => {
    for (const f of [".env", "a/.env.production", "x/server.pem", "config/credentials.json", "id_rsa"]) expect(isSecretFile(f)).toBe(true)
    for (const f of [".env.example", "src/env.ts", "credentials.ts"]) expect(isSecretFile(f)).toBe(false)
  })
})

describe("openProject", () => {
  it("does not leave the checkout", async () => {
    const root = tree({ "src/a.js": "one\ntwo", ".env": "A=1" }), other = tree({ "s.js": "outside" })
    symlinkSync(join(other, "s.js"), join(root, "link.js"))
    symlinkSync(other, join(root, "dir"))
    const p = await open(root)
    expect(p.files).toEqual(["src/a.js"])
    for (const f of ["../s.js", "/etc/passwd", "link.js", "dir/s.js", ".env"]) expect(await p.read(f)).toMatch(/^no such file/)
    expect(await p.grep("outside")).toBe("nothing found")
    expect(await p.read("src/a.js", 2, 2)).toBe("src/a.js (2 lines)\n2: two")
  })
})

describe("reviewFinding", () => {
  const root = () => tree({ "src/a.js": "const id = req.query.id\ndb.query(id)\n", "README.md": "# App" })
  it("looks up, then answers, and checks the quotes", async () => {
    const seen: ChatMessage[][] = []
    const v = await reviewFinding(await open(root()), finding, async (m) => {
      seen.push([...m])
      return seen.length === 1 ? { role: "assistant", content: "", tool_calls: [{ id: "1", function: { name: "grep", arguments: '{"text":"db.query"}' } }] } : say(answer())
    })
    expect(v).toMatchObject({ verdict: "real", chance: 90, quotesTrue: true })
    expect(seen[1].at(-1)).toMatchObject({ role: "tool", content: "src/a.js:2: db.query(id)" })
  })
  it("flags invented quotes", () => {
    expect(readVerdict(answer({ quotes: ["db.exec(evil)"] }), ["1: db.query(id)"])?.quotesTrue).toBe(false)
    expect(readVerdict(answer({ verdict: "maybe" }), [])).toBeNull()
  })
  it("stops a model that only looks things up", async () => {
    const tools: boolean[] = []
    const v = await reviewFinding(await open(root()), finding, async (_m, o) => { tools.push(o.tools); return { role: "assistant", content: "", tool_calls: [{ id: "1", function: { name: "read", arguments: "not json" } }] } })
    expect(v.verdict).toBe("none")
    expect(tools).toHaveLength(REVIEW_ROUNDS + 2)
    expect(tools.filter(Boolean)).toHaveLength(REVIEW_ROUNDS)
  })
})

describe("Budget", () => {
  it("never lets parallel requests pass the limit together", async () => {
    const b = new Budget(0.1)
    const settle = await b.take(0.06)
    let second = false
    const waiting = b.take(0.06).then((s) => { second = true; return s })
    await new Promise((r) => setTimeout(r, 5))
    expect(second).toBe(false)
    settle(0.01)
    ;(await waiting)(0.06)
    expect(b.spent).toBeCloseTo(0.07)
    await expect(b.take(0.06)).rejects.toBeInstanceOf(LimitReached)
  })
})

describe("openRouterAsk", () => {
  const max = { prompt: 1, completion: 1 }
  const make = (budget = new Budget(1)) => ({ budget, ask: openRouterAsk({ apiKey: "sk-user", model: "v/m", max, budget, signal: new AbortController().signal, pauseMs: 0 }) })
  const reply = (body: object, status = 200) => vi.fn(async (_u: string, _i: RequestInit) => new Response(JSON.stringify(body), { status }))
  const messages: ChatMessage[] = [{ role: "user", content: "q" }]

  it("refuses data keeping and higher prices, and counts the real cost", async () => {
    const f = reply({ choices: [{ message: say("hi") }], usage: { cost: 0.002 } }); vi.stubGlobal("fetch", f)
    const { ask, budget } = make()
    expect((await ask(messages, { tools: true, quick: false })).content).toBe("hi")
    expect(JSON.parse(String(f.mock.calls[0][1].body)).provider).toEqual({ data_collection: "deny", max_price: max })
    expect(budget.spent).toBe(0.002)
  })
  it("counts the worst price when none is told", async () => {
    vi.stubGlobal("fetch", reply({ choices: [{ message: say("hi") }] }))
    const { ask, budget } = make()
    await ask(messages, { tools: false, quick: true })
    expect(budget.spent).toBeGreaterThan(worstCost(1, 700, max))
  })
  it.each([[401, "key"], [402, "credits"], [404, "provider"]])("status %i stops at once", async (status, code) => {
    const f = reply({ error: {} }, status); vi.stubGlobal("fetch", f)
    const { ask, budget } = make()
    const err = await ask(messages, { tools: false, quick: false }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AskError)
    expect((err as AskError).code).toBe(code)
    expect(f).toHaveBeenCalledTimes(1)
    expect(budget.spent).toBe(0)
  })
  it("sends nothing the limit does not cover", async () => {
    const f = reply({}); vi.stubGlobal("fetch", f)
    await expect(make(new Budget(0.0001)).ask(messages, { tools: false, quick: false })).rejects.toBeInstanceOf(LimitReached)
    expect(f).not.toHaveBeenCalled()
  })
})

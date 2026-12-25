import { describe, it, expect } from "vitest"
import { jsTaintScanner, saidOpen } from "../../src/scanners/js-taint/index"
import { makeContext } from "../helpers"

const run = async (files: Record<string, string>) => (await jsTaintScanner.run(makeContext({ files }))).filter((i) => i.confidence !== "low").map((i) => `${i.rule!.replace("js-taint-", "")}@${i.location}`)
const one = (src: string) => run({ "a.js": src })
/** Out of reach of the text check that looks a few lines up. */
const far = "\n".repeat(45)
const fs = `const fs = require('fs')\nconst path = require('path')\n`

describe("js-taint — checks that hold (120 unseen apps, 2026-12)", () => {
  it("every element checked by a predicate; any other test proves nothing", async () => {
    const src = (m: string, p = "mongoose.isObjectIdOrHexString(v)") => `${fs}app.post('/x', (req, res) => {\n  const { ids } = req.body\n  if (!ids.${m}((v) => ${p})) return res.end()\n${far}  for (const n of ids) fs.unlinkSync(path.join(dir, n))\n})\n`
    expect(await one(src("every"))).toEqual([])
    expect(await one(src("every", "v.length < 9"))).toHaveLength(1)
  })

  it("the project's own one-line check, by what it does and not by its name", async () => {
    const src = (body: string) => `${fs}const NAME = /[a-z0-9-]+/\nconst fine = (f) => ${body}\nfunction where(f) {\n  if (!fine(f)) {\n    throw new Error('no')\n  }\n${far}  return path.join(dir, f)\n}\napp.get('/x', (req, res) => {\n  fs.readFileSync(where(req.query.f))\n})\n`
    expect(await one(src("typeof f === 'string' && NAME.exec(f)?.[0] === f"))).toEqual([])
    expect(await one(src("typeof f === 'string' && f.length < 100"))).toHaveLength(1)
  })

  it("a helper that throws for anything else vouches for the argument it was given", async () => {
    const src = (re: string) => `${fs}function demand(f) {\n  if (!${re}.test(f)) throw new Error('no')\n  log(f)\n}\napp.get('/x', (req, res) => {\n  const f = req.query.f\n  demand(f)\n${far}  fs.readFileSync(path.join(dir, f))\n})\n`
    expect(await one(src("/^[a-z]+$/"))).toEqual([])
    expect(await one(src("/[a-z]+/"))).toHaveLength(1)
  })

  it("a wrapper that returns a handler is read like any other function", async () => {
    const src = `${fs}const wrap = (fn) => (req, res, next) => {\n  Promise.resolve(fn(req, res, next)).catch(next)\n}\napp.get('/x', wrap(async (req, res) => {\n  const f = req.query.f\n  const g = wrap(f)\n  fs.readFileSync(path.join(dir, f))\n}))\n`
    expect(await one(src)).toHaveLength(1)
  })

  it("the same getter tested and read", async () => {
    const src = (k: string) => `${fs}app.get('/x', (req, res) => {\n  const u = new URL(req.url, base)\n  const d = /^\\d{4}$/.test(u.searchParams.get('d') || '') ? u.searchParams.get('${k}') : ''${far}\n  fs.readFileSync(path.join(dir, d))\n})\n`
    expect(await one(src("d"))).toEqual([])
    expect(await one(src("e"))).toHaveLength(1)
  })

  it("what an unseal helper returns carries our signature", async () => {
    const src = (check: string) => `const { createHmac, timingSafeEqual } = require('crypto')\nfunction unseal(raw) {\n  const [body, sig] = raw.split('.')\n  ${check}\n  return JSON.parse(Buffer.from(body, 'base64url').toString())\n}\napp.get('/cb', (req, res) => {\n  const state = unseal(req.query.state)\n  res.redirect(state.to)\n})\n`
    expect(await one(src("if (!timingSafeEqual(Buffer.from(sig), createHmac('sha256', KEY).update(body).digest())) return null"))).toEqual([])
    expect(await one(src("if (!sig) return null"))).toHaveLength(1)
  })
})

describe("js-taint — Mongo filters an operator cannot change", () => {
  const find = (body: string) => one(`app.post('/x', async (req, res) => {\n${body}\n})\n`)

  it("text, and values that already sit under an operator", async () => {
    const f = (init: string, call = "deleteMany") => find(`  const { v } = req.body\n  const f = ${init}\n  await User.${call}(f)`)
    expect(await f("{ type: String(v) }")).toEqual([])
    expect(await f("{ at: { $gte: v } }")).toEqual([])
    expect(await f("{ _id: { $in: v } }")).toEqual([])
    expect(await f("{ _id: { $not: v } }")).toHaveLength(1)
    expect(await f("{ token: v }", "findOne")).toHaveLength(1)
    expect(await f("JSON.parse(String(v))", "findOne")).toHaveLength(1)
  })

  it("an optional filter of a paged list; a single record or a required field stays", async () => {
    const list = (end: string, set = "if (status) f.status = status") => find(`  const { status } = req.query\n  const f = { owner: 1 }\n  ${set}\n  res.json(await Order.${end})`)
    expect(await list("find(f).sort({ at: -1 }).skip(10).limit(5)")).toEqual([])
    expect(await list("find(f).skip(10).limit(5)", "f.status = status")).toHaveLength(1)
    expect(await list("findOne(f)")).toHaveLength(1)
    expect(await list("deleteMany(f)")).toHaveLength(1)
  })
})

describe("js-taint — values that are not the client's", () => {
  it("a lookup by a request key returns ours; the key itself does not", async () => {
    const src = (pick: string) => `app.get('/x', (req, res) => {\n  const key = req.query.key\n  const to = ${pick}\n  res.redirect(to)\n})\n`
    expect(await one(src("key && links.get(key)"))).toEqual([])
    expect(await one(src("key || '/'"))).toHaveLength(1)
  })

  it("a container's ctx.get('store') is not a header", async () => {
    const src = (k: string) => `${fs}async function f(ctx) {\n  const s = ctx.get('${k}')\n  fs.readFileSync(path.join(s, 'a'))\n}\n`
    expect(await one(src("store"))).toEqual([])
    expect(await one(src("X-Folder"))).toHaveLength(1)
  })

  it("the temporary path of an upload, not its name", async () => {
    const src = (k: string) => `${fs}app.post('/x', (req, res) => {\n  const { ${k} } = req.files\n  fs.copyFileSync(${k}, dest)\n})\n`
    expect(await one(src("filepath"))).toEqual([])
    expect(await one(src("avatar"))).toHaveLength(1)
  })

  it("client headers in the options of a request do not choose the host", async () => {
    const src = (o: string) => `const https = require('https')\napp.get('/x', (req, res) => {\n  const options = ${o}\n  https.request(options)\n})\n`
    expect(await one(src("{ host: OURS, headers: req.query.h }"))).toEqual([])
    expect(await one(src("{ host: req.query.h, headers: {} }"))).toHaveLength(1)
  })

  it("the temporary path of a decorated upload is the server's, one in the body the client's", async () => {
    const src = (dec: string) => `import { createReadStream } from 'fs'\n@Controller('x')\nexport class C {\n  @Post()\n  up(@${dec}() file) {\n    const { path } = file\n    createReadStream(path)\n  }\n}\n`
    expect(await run({ "a.ts": src("UploadedFile") })).toEqual([])
    expect(await run({ "a.ts": src("Body") })).toHaveLength(1)
  })

  it("redirect({ href, locale }) goes where href says", async () => {
    const src = (o: string) => `app.get('/x', (req, res) => {\n  const locale = req.query.l\n  res.redirect(${o})\n})\n`
    expect(await one(src("{ href: '/sign-up', locale }"))).toEqual([])
    expect(await one(src("{ href: locale }"))).toHaveLength(1)
  })

  it("client.delete() of a store asks no server", async () => {
    const src = (head: string) => `${head}\napp.get('/x', async (req, res) => {\n  await client.delete(req.query.k)\n})\n`
    expect(await one(src("import { client } from './store'"))).toEqual([])
    expect(await one(src("import axios from 'axios'\nconst client = axios.create()"))).toHaveLength(1)
  })

  it("importing a .json picked by the request runs nothing", async () => {
    const src = (end: string) => `app.get('/x', async (req, res) => {\n  await import(\`./locales/\${req.query.l}${end}\`)\n})\n`
    expect(await one(src("/common.json"))).toEqual([])
    expect(await one(src(".js"))).toHaveLength(1)
  })
})

describe("js-taint — routes their author calls open", () => {
  it("reads the comment right above the route", () => {
    expect(saidOpen("// Public: job details\nrouter.get('/:id', f)", 2)).toBe(true)
    expect(saidOpen("/*\n * Redeem. NO requireAuth: the code is the credential.\n */\nrouter.post('/r', f)", 4)).toBe(true)
    expect(saidOpen("/**\n * @access Public\n */\nrouter.post('/r', f)", 4)).toBe(true)
  })
  it("not a comment further up, a public key or a note to add the check", () => {
    expect(saidOpen("// Public: list\nrouter.get('/', a)\nrouter.get('/:id', f)", 3)).toBe(false)
    expect(saidOpen("// Public key upload\nrouter.post('/key', f)", 2)).toBe(false)
    expect(saidOpen("// TODO: no auth here\nrouter.post('/key', f)", 2)).toBe(false)
    expect(saidOpen("// no auth check yet\nrouter.post('/key', f)", 2)).toBe(false)
  })
})

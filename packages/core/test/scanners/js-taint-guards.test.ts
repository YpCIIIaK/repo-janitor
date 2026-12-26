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

  it("an id found among our own things is one of ours", async () => {
    const src = (from: string) => `${fs}app.get('/x', (req, res) => {\n  const id = req.query.id\n  const m = ${from}.find((x) => x.id === id)\n  if (!m?.ready) throw new Error('no')\n${far}  fs.readFileSync(path.join(dir, id))\n})\n`
    expect(await one(src("models()"))).toEqual([])
    expect(await one(src("req.body.items"))).toHaveLength(1)
  })

  it("a quoted word for the shell", async () => {
    const src = (f: string) => `const { exec } = require('child_process')\napp.get('/x', (req, res) => {\n  exec(\`cat \${${f}(req.query.f)}\`)\n})\n`
    expect(await one(src("shQuote"))).toEqual([])
    expect(await one(src("decodeURIComponent"))).toHaveLength(1)
  })

  it("an address whose beginning is settled", async () => {
    const src = (cond: string) => `app.get('/x', async (req, res) => {\n  const u = req.query.u\n  if (!${cond}) return res.end()\n${far}  res.json(await fetch(new URL(u, base)))\n})\n`
    expect(await one(src("u.startsWith('/api/')"))).toEqual([])
    expect(await one(src("u.startsWith('/')"))).toHaveLength(1)
    expect(await one(src("/^https:\\/\\/([a-z]+)\\.ours\\.com\\/.*/.test(u)"))).toEqual([])
    expect(await one(src("/^https:\\/\\/.*ours\\.com/.test(u)"))).toHaveLength(1)
    expect(await one(src("/^https:\\/\\/ours\\.com/.test(u)"))).toHaveLength(1)
  })

  it("an object of ours that happens to be called context", async () => {
    const src = (d: string) => `app.get('*', (req, res) => {\n  ${d}\n  render(context)\n  if (context.url) return res.redirect(303, context.url)\n  return res.redirect(req.query.to)\n})\n`
    expect(await one(src("const context = {}"))).toEqual(["open-redirect@a.js:5"])
  })

  it("our base first, then their path", async () => {
    const src = (a: string) => `const path = require('path')\napp.get('*', (req, res) => {\n  res.redirect(path.posix.join(${a}, req.query.p))\n})\n`
    expect(await one(src("base"))).toEqual([])
    expect(await one(src("''"))).toHaveLength(1)
  })

  it("pairs written in the loop keep names and values apart", async () => {
    const src = (pair: string) => `app.post('/x', async (req, res) => {\n  const set = []\n  for (const [column, value] of [["name", req.body.name], ${pair}]) {\n    set.push(\`\${column} = $1\`)\n  }\n  await pool.query(\`UPDATE t SET \${set.join(', ')} WHERE id = 1\`)\n})\n`
    expect(await one(src(`["slug", req.body.slug]`))).toEqual([])
    expect(await one(src(`[req.body.column, 1]`))).toHaveLength(1)
  })

  it("a schema that ran before the query keeps operators out", async () => {
    const src = (check: string) => `app.post('/x', async (req, res) => {\n  ${check}\n  res.json(await User.findOne({ email: req.body.email }))\n})\n`
    expect(await one(src("const { error } = login.validate(req.body)\n  if (error) return res.end()"))).toEqual([])
    expect(await one(src("req.body = matchedData(req)"))).toEqual([])
    expect(await one(src("log(req.body)"))).toHaveLength(1)
  })

  it("a socket file of the machine is no network client", async () => {
    const src = (at: string) => `const fs = require('fs')\nconst net = require('net')\nconst server = net.createServer((conn) => {\n  conn.on('data', (chunk) => { fs.writeFileSync(String(chunk), 'x') })\n})\nserver.listen(${at})\n`
    expect(await one(src("sockPath"))).toEqual([])
    expect(await one(src("8080"))).toHaveLength(1)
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

describe("js-taint — maps and methods that throw (102 unseen apps, 2026-12-26)", () => {
  it("a key of our own Map is one of ours, unless the request fills it", async () => {
    const src = (set: string, map = "new Map()") => `${fs}const jobs = ${map}\napp.post('/n', (req, res) => { jobs.set(${set}, 1) })\napp.get('/x', (req, res) => {\n  const id = req.query.id\n  const job = jobs.get(id)\n  if (!job) return res.end()\n${far}  fs.readFile(path.join(dir, id), cb)\n})\n`
    expect(await one(src("uuid()"))).toEqual([])
    expect(await one(src("req.body.id"))).toHaveLength(1)
    expect(await one(src("uuid()", "remote()"))).toHaveLength(1)
  })

  it("get() of a Map runs no SQL", async () => {
    const src = (map: string) => `const db = ${map}\napp.get('/x', (req, res) => {\n  const s = 'SELECT * FROM t WHERE a = ' + req.query.a\n  db.get(s)\n})\n`
    expect(await one(src("new Map()"))).toEqual([])
    expect(await one(src("new sqlite3.Database('a')"))).toHaveLength(1)
  })

  it("this.dir(id) that throws for a bad id vouches for it", async () => {
    const src = (re: string) => `${fs}class S {\n  dir(id) {\n    if (!${re}.test(id)) throw new Error('no')\n    return path.join(root, id)\n  }\n  meta(id) { return path.join(root, id, 'meta') }\n  drop(id) {\n    const d = path.join(this.dir(id), 'x')\n    log(d)\n    fs.rmSync(this.meta(id))\n  }\n}\nconst s = new S()\napp.get('/x', (req, res) => { s.drop(req.query.id) })\n`
    expect(await one(src("/^[a-z]+$/"))).toEqual([])
    expect((await one(src("/[a-z]+/"))).length).toBeGreaterThan(0)
  })

  it("res.send({…}) goes out as JSON", async () => {
    const src = (body: string) => `const express = require('express')\nconst app = express()\napp.get('/x', (req, res) => {\n  res.send(${body})\n})\n`
    expect(await one(src("{ name: `a-${req.query.n}` }"))).toEqual([])
    expect(await one(src("`a-${req.query.n}`"))).toHaveLength(1)
  })

  it("what follows prepare() is bound", async () => {
    const src = (sql: string, arg: string) => `app.get('/x', (req, res) => {\n  const s = 'SELECT ' + req.query.s\n  db.prepare(${sql}).run(${arg})\n})\n`
    expect(await one(src("'UPDATE t SET a = ?'", "s"))).toEqual([])
    expect(await one(src("s", "1"))).toHaveLength(1)
  })

  it("isAllowedTarget(url) and assertAllowedUrl(url) that look at the host", async () => {
    const src = (body: string, use: string) => `const HOSTS = ['a.com']\nfunction isAllowedTarget(u) {\n  try {\n    ${body}\n  } catch { return false }\n}\nfunction assertAllowedUrl(u) {\n  const h = u.hostname\n  if (!HOSTS.includes(h)) { throw new Error('no') }\n}\napp.get('/x', async (req, res) => {\n  const target = req.query.u\n  const parsed = new URL(target)\n  ${use}\n})\n`
    const host = "return HOSTS.includes(new URL(u).hostname)"
    expect(await one(src(host, "if (!isAllowedTarget(parsed)) return\n  await fetch(target)"))).toEqual([])
    expect(await one("function isAllowedTarget(u) {\n  return u.length > 3\n}\napp.get('/x', async (req, res) => {\n  const target = req.query.u\n  if (!isAllowedTarget(target)) return\n  await fetch(target)\n})\n")).toHaveLength(1)
    expect(await one(src(host, "assertAllowedUrl(parsed)\n  await fetch(parsed)"))).toEqual([])
    expect(await one(src(host, "await fetch(parsed)"))).toHaveLength(1)
  })

  it("FILES.some((f) => f === name)", async () => {
    const src = (test: string) => `${fs}const FILES = ['a', 'b']\napp.get('/x', (req, res) => {\n  const n = req.query.n\n  if (!${test}) return\n  fs.readFileSync(path.join(root, n))\n})\n`
    expect(await one(src("FILES.some((f) => f === n)"))).toEqual([])
    expect(await one(src("FILES.some((f) => f !== n)"))).toHaveLength(1)
  })
})

describe("js-taint — 185 unseen apps, 2026-12-26", () => {
  it("a query value in Next.js or Fastify cannot be an operator; in Express it can, and a body always", async () => {
    const next = (from: string) => `export default async function handler(req, res) {\n  await Model.deleteOne({ _id: req.${from}.id })\n}\n`
    expect(await run({ "pages/api/t.js": next("query") })).toEqual([])
    expect(await run({ "pages/api/t.js": next("body") })).toEqual(["nosqli@pages/api/t.js:2"])
    const app = (lib: string) => `const app = require('${lib}')()\napp.get('/x', async (req, res) => {\n  await Model.deleteOne({ _id: req.query.id })\n})\n`
    expect(await one(app("fastify"))).toEqual([])
    expect(await one(app("express"))).toEqual(["nosqli@a.js:3"])
  })
  it("a shell command that looks like SQL is still a shell command", async () => {
    const src = `import { exec } from 'child_process'\napp.post('/x', (req, res) => {\n  const c = \`tool "select from where \${req.body.k}"\`\n  exec(c, () => res.end())\n})\n`
    expect(await one(src)).toEqual(["cmdi@a.js:4"])
  })
})

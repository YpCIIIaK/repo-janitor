import { describe, it, expect } from "vitest"
import { jsTaintScanner } from "../../src/scanners/js-taint"
import { makeContext } from "../helpers"

const run = async (files: Record<string, string>) => jsTaintScanner.run(makeContext({ files }))
const rules = async (files: Record<string, string>) => (await run(files)).map((i) => `${i.rule}@${i.location}`)

describe("js-taint — name resolution", () => {
  it("renamed imports: join, promisify(exec), readFile from fs/promises", async () => {
    const src = `import { join as j } from 'node:path'
import { readFile as rf } from 'node:fs/promises'
import { promisify } from 'util'
import cp from 'child_process'
const sh = promisify(cp.exec)
export async function handler(req, res) {
  await rf(j('/data', req.query.name))
  await sh('ls ' + req.query.dir)
}
`
    const out = await rules({ "src/a.js": src })
    expect(out).toContain("js-taint-path-traversal@src/a.js:7")
    expect(out).toContain("js-taint-cmdi@src/a.js:8")
  })

  it("a method of an injected service, by its type", async () => {
    const ctl = `import { FilesService } from './files.service'
export class FilesController {
  constructor(private readonly files: FilesService) {}
  @Get(':name')
  read(@Param('name') name: string) { return this.files.get(name) }
}
`
    const svc = `import * as fs from 'fs'
export class FilesService {
  get(name: string) { return fs.readFileSync('/srv/' + name) }
}
`
    const out = await run({ "src/files.controller.ts": ctl, "src/files.service.ts": svc })
    expect(out.map((i) => `${i.rule}@${i.location}`)).toContain("js-taint-path-traversal@src/files.service.ts:3")
  })

  it("our own exec() is not the shell's", async () => {
    const src = `import { exec } from './queue'\nimport x from 'child_process'\napp.get('/', (req, res) => { exec(req.query.job) })\n`
    expect(await rules({ "a.js": src, "queue.js": `export function exec(job) { jobs.push(job) }\n` })).toEqual([])
  })
})

describe("js-taint — sources", () => {
  it("destructured handler parameters", async () => {
    const src = `const fs = require('fs')\nrouter.get('/f', ({ query, params }, res) => {\n  fs.readFile('/data/' + query.name, () => {})\n})\n`
    expect(await rules({ "a.js": src })).toContain("js-taint-path-traversal@a.js:3")
  })
  it("a numeric Nest parameter is not text", async () => {
    const src = `import * as fs from 'fs'\nexport class C {\n  @Get()\n  a(@Param('id') id: number) { return fs.readFileSync('/srv/' + id) }\n}\n`
    expect(await rules({ "c.ts": src })).toEqual([])
  })
  it("websocket messages", async () => {
    const src = `const { exec } = require('child_process')\nio.on('connection', (socket) => {\n  socket.on('ping', () => {})\n  socket.on('run', (host) => { exec('ping ' + host) })\n})\n`
    expect(await rules({ "ws.js": src })).toContain("js-taint-cmdi@ws.js:4")
  })
  it("MCP tool arguments reach a shell", async () => {
    const src = `import { exec } from 'child_process'\nserver.tool('ping', { host: z.string() }, async ({ host }) => { exec(\`ping \${host}\`) })\n`
    const out = await run({ "src/index.ts": src })
    expect(out.map((i) => i.rule)).toContain("js-taint-cmdi")
  })
})

describe("js-taint — HTML responses", () => {
  it("markup built in a variable and sent later", async () => {
    const src = `app.get('/', (req, res) => {\n  let page = '<h1>'\n  page += '<p>' + req.query.q + '</p>'\n  res.send(page)\n})\n`
    expect(await rules({ "a.js": src })).toContain("js-taint-xss@a.js:4")
  })
  it("the same text served as JSON or escaped is fine", async () => {
    const json = `app.get('/', (req, res) => {\n  res.type('json')\n  res.send('x' + req.query.q)\n})\n`
    expect(await rules({ "a.js": json })).toEqual([])
    const esc = `const escapeHtml = require('escape-html')\napp.get('/', (req, res) => {\n  res.send('<p>' + escapeHtml(req.query.q) + '</p>')\n})\n`
    expect(await rules({ "b.js": esc })).toEqual([])
  })
})

describe("js-taint — control flow", () => {
  it("a branch that returns does not leak its values below", async () => {
    const src = `app.get('/', (req, res) => {\n  let to = '/home'\n  if (req.query.x) { to = req.query.x; return res.json(to) }\n  res.redirect(to)\n})\n`
    expect(await rules({ "a.js": src })).toEqual([])
  })
  it("spawn('sh', ['-c', text]) is a shell, spawn('git', [arg]) is not", async () => {
    const src = `const { spawn } = require('child_process')\napp.get('/', (req, res) => {\n  spawn('sh', ['-c', 'ls ' + req.query.d])\n  spawn('git', ['log', req.query.d])\n})\n`
    expect(await rules({ "a.js": src })).toEqual(["js-taint-cmdi@a.js:3", "js-taint-arg-injection@a.js:4"])
  })
  it("a redirect to the raw path can leave the site, a fixed prefix cannot", async () => {
    const bad = `module.exports = (req, res) => {\n  res.redirect(req.url.replace(/\\/$/, ''))\n}\n`
    expect(await rules({ "a.js": bad })).toContain("js-taint-open-redirect@a.js:2")
    const ok = `module.exports = (req, res) => {\n  res.redirect('/en' + req.url)\n}\n`
    expect(await rules({ "a.js": ok })).toEqual([])
  })
})

describe("js-taint — robustness", () => {
  it("an if whose body is a bare loop does not stop the scan", async () => {
    const src = `if (list) for (const a of list) { a.go() }\napp.get('/', (req, res) => { eval(req.query.c) })\n`
    expect(await rules({ "a.js": src, "b.js": "if (x) function f() {}\n" })).toContain("js-taint-code-injection@a.js:2")
  })
})

describe("js-taint — shapes from the web-app review (2026-12-24)", () => {
  const h = (body: string) => `const fs = require('fs')\napp.get('/', async (req, res) => {\n  ${body}\n})\n`
  it("a value behind our own base URL does not choose the host", async () => {
    expect(await rules({ "a.js": h("await fetch(`${API}/users/${req.query.id}`)") })).toEqual([])
    expect(await rules({ "a.js": h("await fetch(API + '/users/' + req.query.id)") })).toEqual([])
    expect(await rules({ "a.js": h("const u = new URL(API); u.searchParams.set('q', req.query.q); u.search = req.query.s; await fetch(u)") })).toEqual([])
    expect(await rules({ "a.js": h("await fetch(`${proto}://${req.query.host}/x`)") })).toContain("js-taint-ssrf@a.js:3")
    expect(await rules({ "a.js": h("await fetch('http://' + req.query.host)") })).toContain("js-taint-ssrf@a.js:3")
  })
  it("character allowlists and placeholders", async () => {
    expect(await rules({ "a.js": h("fs.readFileSync('/d/' + req.query.f.replace(/[^\\w.-]/g, '_'))") })).toEqual([])
    expect(await rules({ "a.js": h("fs.readFileSync('/d/' + req.query.f.replace(/[^\\w./-]/g, '_'))") })).toContain("js-taint-path-traversal@a.js:3")
    expect(await rules({ "a.js": h("db.query(`SELECT * FROM t WHERE id IN (${req.body.ids.map(() => '?').join()})`, req.body.ids)") })).toEqual([])
  })
  it("an upload's temporary path is ours, its name is the client's", async () => {
    expect(await rules({ "a.js": h("fs.createReadStream(req.file.path)") })).toEqual([])
    expect(await rules({ "a.js": h("fs.createWriteStream('/up/' + req.file.originalname)") })).toContain("js-taint-path-traversal@a.js:3")
  })
})

describe("js-taint — shapes from missed advisories (2026-12-24)", () => {
  it("follows text captured from the request path into the host", async () => {
    expect(await rules({ "a.js": "module.exports = async (req, res) => {\n  const parts = req.url.match(/\\/([^/]*)\\/(.*)/)\n  await fetch(`https://${parts[1]}/${parts[2]}`)\n}\n" })).toContain("js-taint-ssrf@a.js:3")
    expect(await rules({ "a.js": "module.exports = async (req, res) => {\n  const m = /url=(.+?)$/.exec(req.url)\n  await fetch(m[1])\n}\n" })).toContain("js-taint-ssrf@a.js:3")
    // Every captured group is digits: nothing left to steer with.
    expect(await rules({ "a.js": "module.exports = async (req, res) => {\n  const m = /id=(\\d+)$/.exec(req.url)\n  await fetch(m[1])\n}\n" })).toEqual([])
  })
  it("a prefix check without a separator is its own finding", async () => {
    const src = (check: string) => `const root = path.resolve('./public')\napp.get('/f/*', (req, res) => {\n  const full = path.resolve(root, req.params[0])\n  if (!${check}) return res.sendStatus(403)\n  fs.createReadStream(full).pipe(res)\n})\n`
    expect(await rules({ "a.js": src("full.startsWith(root)") })).toEqual(["js-taint-path-prefix@a.js:5"])
    expect(await rules({ "a.js": src("full.startsWith(root + path.sep)") })).not.toContain("js-taint-path-prefix@a.js:5")
  })
})

describe("js-taint — callbacks and Location headers", () => {
  it("follows request data into the callback a helper is given", async () => {
    const helper = "function proxy(req, res, cb) { cb(req.url.substring(1)) }\n"
    expect(await rules({ "a.js": `const request = require('request')\n${helper}app.get('/p/*', (req, res) => proxy(req, res, function (u) { request({ url: u }) }))\n` })).toContain("js-taint-ssrf@a.js:3")
    // The second callback of the same helper is analysed too, not answered from the first one's result.
    expect(await rules({ "a.js": `const request = require('request')\n${helper}app.get('/n', (req, res) => proxy(req, res, function (u) { log(u) }))\napp.get('/p', (req, res) => proxy(req, res, function (u) { request({ url: u }) }))\n` })).toContain("js-taint-ssrf@a.js:4")
  })
  it("redirects written as a Location header, and Koa 1's this.redirect", async () => {
    const h = (b: string) => `const koa = require('koa')\nhttp.createServer((req, res) => { const u = new URL(req.url, 'http://x'); ${b} })\n`
    expect(await rules({ "a.js": h("res.writeHead(302, { Location: u.searchParams.get('next') })") })).toContain("js-taint-open-redirect@a.js:2")
    expect(await rules({ "a.js": h("res.writeHead(302, { Location: '/login', 'X-A': u.searchParams.get('next') })") })).toEqual([])
    expect(await rules({ "a.js": "const koa = require('koa')\napp.use(function *(next) { this.redirect(this.request.url + '/') })\n" })).toContain("js-taint-open-redirect@a.js:2")
  })
})

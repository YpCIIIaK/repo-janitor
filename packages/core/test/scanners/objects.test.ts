import { describe, it, expect } from "vitest"
import { addonScanners } from "../../src/index"

/** Findings that follow a request, not "some caller of this function might": those are low. */
async function traces(id: string, files: Record<string, string>): Promise<string[]> {
  const found = await addonScanners.find((x) => x.id === id)!.run({
    files: Object.keys(files), readFile: async (f: string) => files[f] ?? null, fileSize: async (f: string) => files[f]?.length ?? 0,
    log: () => {}, git: { blameAgeDays: async () => 0 },
  } as never)
  return found.filter((i) => i.confidence !== "low").map((i) => `${i.confidence} ${i.rule} ${i.location}`)
}

type Form = [want: 0 | 1, name: string, files: Record<string, string>]

describe("Python: which object's method runs", () => {
const repo = `import sqlite3
conn = sqlite3.connect('x')
class Repo:
    def find(self, q):
        return conn.execute("SELECT * FROM t WHERE a = '%s'" % q)
    def __enter__(self):
        return self
    @classmethod
    def create(cls):
        return cls()
class Safe:
    def find(self, q):
        return conn.execute("SELECT * FROM t WHERE a = ?", (q,))
`
const plain = `class Service:\n    def __init__(self, repo):\n        self.repo = repo\n    def search(self, q):\n        return self.repo.find(q)\n    def find(self, q):\n        return None\n`
const imp = "from app.repo import Repo, Safe\nfrom typing import Optional\nfrom dataclasses import dataclass\n"
const app = (svc: string, top: string, body = "svc.search(q)") => ({ "app/__init__.py": "", "app/repo.py": repo, "app/service.py": imp + svc,
  "app/web.py": `from flask import Flask, request\nfrom app.repo import Repo, Safe\nfrom app.service import *\nfrom app import service\napp = Flask(__name__)\n${top}\n@app.route('/a')\ndef a():\n    q = request.args.get('q')\n${body.split("\n").map((l) => "    " + l).join("\n")}\n    return ''\n` })
const api = (svc: string, top: string, param: string) => ({ "app/__init__.py": "", "app/repo.py": repo, "app/service.py": imp + svc,
  "app/web.py": `from fastapi import FastAPI, Depends\nfrom typing import Annotated\nfrom app.repo import Repo, Safe\nfrom app.service import *\napp = FastAPI()\n${top}\n@app.get('/a')\ndef a(q: str, ${param}):\n    svc.search(q)\n    return ''\n` })
const init = (sig: string, body: string) => `class Service:\n    def __init__(self, ${sig}):\n        ${body.split("\n").join("\n        ")}\n    def search(self, q):\n        return self.repo.find(q)\n`
const forms: Form[] = [
 [1, "nested constructor", app(plain, "svc = Service(Repo())")],
 [0, "nested constructor, the safe one", app(plain, "svc = Service(Safe())")],
 [1, "through a variable", app(plain, "repo = Repo()\nsvc = Service(repo)")],
 [0, "through a variable, the safe one", app(plain, "repo = Safe()\nsvc = Service(repo)")],
 [1, "by keyword", app(plain, "svc = Service(repo=Repo())")],
 [1, "built in the handler", app(plain, "", "svc = Service(Repo())\nsvc.search(q)")],
 [1, "built and called at once", app(plain, "", "Service(Repo()).search(q)")],
 [1, "annotated", app(init("repo: Repo", "self.repo = repo"), "svc = Service(x)")],
 [0, "annotated, the safe one", app(init("repo: Safe", "self.repo = repo"), "svc = Service(x)")],
 [1, "Optional", app(init("repo: Optional[Repo] = None", "self.repo = repo"), "svc = Service(x)")],
 [1, "| None and or", app(init("repo: Repo | None = None", "self.repo = repo or Repo()"), "svc = Service()")],
 [1, "or alone", app(init("repo=None", "self.repo = repo or Repo()"), "svc = Service()")],
 [1, "if else", app(init("repo=None", "self.repo = repo if repo else Repo()"), "svc = Service()")],
 [1, "if statement", app(init("repo=None", "if repo is None:\n    repo = Repo()\nself.repo = repo"), "svc = Service()")],
 [1, "text annotation", app(init("repo: 'Repo'", "self.repo = repo"), "svc = Service(x)")],
 [1, "annotated attribute", app(init("repo", "self.repo: Repo = repo"), "svc = Service(x)")],
 [1, "dataclass", app("@dataclass\nclass Service:\n    repo: Repo\n    def search(self, q):\n        return self.repo.find(q)\n", "svc = Service(x)")],
 [1, "class attribute", app("class Service:\n    repo = Repo()\n    def search(self, q):\n        return self.repo.find(q)\n", "svc = Service()")],
 [1, "class kept in an attribute", app("class Service:\n    repo_class = Repo\n    def search(self, q):\n        return self.repo_class().find(q)\n", "svc = Service()")],
 [1, "set in another method", app("class Service:\n    def setup(self):\n        self.repo = Repo()\n    def search(self, q):\n        return self.repo.find(q)\n", "svc = Service()")],
 [1, "base class constructor", app("class Base:\n    def __init__(self, repo):\n        self.repo = repo\nclass Service(Base):\n    def __init__(self):\n        super().__init__(Repo())\n    def search(self, q):\n        return self.repo.find(q)\n", "svc = Service()")],
 [1, "instance of another module", app(plain + "svc = Service(Repo())\n", "")],
 [1, "instance as module member", app(plain + "main = Service(Repo())\n", "", "service.main.search(q)")],
 [1, "factory", app(plain + "def make():\n    return Service(Repo())\n", "svc = make()")],
 [1, "factory with a declared result", app(plain + "def make() -> Service:\n    s = Service(Repo())\n    return s\n", "", "make().search(q)")],
 [1, "alias of an attribute", app(plain.replace("return self.repo.find(q)", "repo = self.repo\n        return repo.find(q)"), "svc = Service(Repo())")],
 [1, "property", app("class Service:\n    @property\n    def repo(self):\n        return Repo()\n    def search(self, q):\n        return self.repo.find(q)\n", "svc = Service()")],
 [1, "classmethod constructor", app(plain, "", "r = Repo.create()\nr.find(q)")],
 [1, "with", app(plain, "", "with Repo() as r:\n    r.find(q)")],
 [1, "two steps down", app("class Inner:\n    def __init__(self):\n        self.repo = Repo()\nclass Service:\n    def __init__(self):\n        self.inner = Inner()\n    def search(self, q):\n        return self.inner.repo.find(q)\n", "svc = Service()")],
 [1, "wrapper around a wrapper", app(plain + "class Cache:\n    def __init__(self, parent):\n        self.parent = parent\n    def search(self, q):\n        return self.parent.search(q)\n", "svc = Cache(Service(Repo()))")],
 [1, "Depends, annotated", api(init("repo: Repo", "self.repo = repo"), "", "svc: Service = Depends()")],
 [1, "Depends on a factory", api(plain + "def get():\n    return Service(Repo())\n", "", "svc = Depends(get)")],
 [1, "Annotated", api(plain + "def get():\n    return Service(Repo())\n", "", "svc: Annotated[Service, Depends(get)] = None")],
 [1, "Annotated alias", api(plain + "def get():\n    return Service(Repo())\n", "Svc = Annotated[Service, Depends(get)]", "svc: Svc")],
 [1, "Depends inside the constructor", api(init("repo: Repo = Depends(Repo)", "self.repo = repo"), "", "svc: Service = Depends(Service)")],
 [0, "Depends, the safe one", api(plain + "def get():\n    return Service(Safe())\n", "", "svc = Depends(get)")],
]
  it.each(forms)("%i %s", async (want, _name, files) => {
    expect((await traces("py-taint", files)).length > 0).toBe(!!want)
  })
})

describe("JS/TS: which object's method runs", () => {
const repo = `import mysql from 'mysql2'
const db = mysql.createConnection({})
export class Repo {
  static create() { return new Repo() }
  static instance = new Repo()
  find(q) { return db.query("SELECT * FROM t WHERE a = '" + q + "'") }
}
export class Safe {
  find(q) { return db.query("SELECT * FROM t WHERE a = ?", [q]) }
}
`
const cjs = `const mysql = require('mysql2')
const db = mysql.createConnection({})
class Repo { find(q) { return db.query("SELECT * FROM t WHERE a = '" + q + "'") } }
class Safe { find(q) { return db.query("SELECT * FROM t WHERE a = ?", [q]) } }
`
const imp = "import { Repo, Safe } from './repo'\n"
const app = (svc: string, top: string, body = "await svc.search(q)") => ({ "src/repo.ts": repo, "src/service.ts": imp + svc,
  "src/web.ts": `import express from 'express'\nimport { Repo, Safe } from './repo'\nimport * as service from './service'\nimport def, { Service, make, main } from './service'\nconst app = express()\n${top}\napp.get('/a', async (req, res) => {\n  const q = req.query.q as string\n  ${body}\n  res.json({})\n})\n` })
const S = (ctor: string, field = "this.repo") => `export class Service {\n  ${ctor}\n  search(q: string) { return ${field}.find(q) }\n  find(q: string) { return null }\n}\n`
const plain = S("constructor(repo) { this.repo = repo }")
const nest = (svc: string, ctor = "constructor(private readonly svc: Service) {}", more = "") => ({ "src/repo.ts": repo, "src/service.ts": imp + "import { Injectable, Inject } from '@nestjs/common'\n@Injectable()\n" + svc,
  "src/a.controller.ts": `import { Controller, Get, Query, Inject } from '@nestjs/common'\nimport { Service } from './service'\n@Controller('a')\nexport class AController {\n  ${ctor}\n  @Get()\n  list(@Query('q') q: string) { return this.svc.search(q) }\n}\n${more}` })
const forms: Form[] = [
 [1, "nested constructor", app(plain, "const svc = new Service(new Repo())")],
 [0, "nested constructor, the safe one", app(plain, "const svc = new Service(new Safe())")],
 [1, "through a variable", app(plain, "const repo = new Repo()\nconst svc = new Service(repo)")],
 [0, "through a variable, the safe one", app(plain, "const repo = new Safe()\nconst svc = new Service(repo)")],
 [1, "built in the handler", app(plain, "", "const svc = new Service(new Repo())\n  await svc.search(q)")],
 [1, "built and called at once", app(plain, "", "await new Service(new Repo()).search(q)")],
 [1, "options object", app(S("constructor({ repo }) { this.repo = repo }"), "const svc = new Service({ repo: new Repo() })")],
 [1, "typed parameter", app(S("private repo: Repo\n  constructor(repo: Repo) { this.repo = repo }"), "const svc = new Service(x)")],
 [1, "parameter property", app(S("constructor(private repo: Repo) {}"), "const svc = new Service(x)")],
 [0, "parameter property, the safe one", app(S("constructor(private repo: Safe) {}"), "const svc = new Service(x)")],
 [1, "field with a value", app(S("private repo = new Repo()"), "const svc = new Service()")],
 [1, "private #field", app(S("#repo = new Repo()", "this.#repo"), "const svc = new Service()")],
 [1, "or in the constructor", app(S("constructor(repo) { this.repo = repo || new Repo() }"), "const svc = new Service()")],
 [1, "?? in the constructor", app(S("constructor(repo?: Repo) { this.repo = repo ?? new Repo() }"), "const svc = new Service()")],
 [1, "default parameter", app(S("constructor(repo = new Repo()) { this.repo = repo }"), "const svc = new Service()")],
 [1, "set in another method", app(S("init() { this.repo = new Repo() }"), "const svc = new Service()")],
 [1, "base class constructor", app("class Base { constructor(repo) { this.repo = repo } }\nexport class Service extends Base {\n  constructor() { super(new Repo()) }\n  search(q) { return this.repo.find(q) }\n}\n", "const svc = new Service()")],
 [1, "exported instance", app(plain + "export const main = new Service(new Repo())\n", "", "await main.search(q)")],
 [1, "default exported instance", app(plain + "export default new Service(new Repo())\n", "", "await def.search(q)")],
 [1, "instance as module member", app(plain + "export const main = new Service(new Repo())\n", "", "await service.main.search(q)")],
 [1, "factory", app(plain + "export function make() { return new Service(new Repo()) }\n", "const svc = make()")],
 [1, "arrow factory", app(plain + "export const make = () => new Service(new Repo())\n", "", "await make().search(q)")],
 [1, "async factory", app(plain + "export async function make() { const s = new Service(new Repo()); return s }\n", "", "const svc = await make()\n  await svc.search(q)")],
 [1, "destructured from this", app(plain.replace("return this.repo.find(q)", "const { repo } = this; return repo.find(q)"), "const svc = new Service(new Repo())")],
 [1, "alias of a field", app(plain.replace("return this.repo.find(q)", "const r = this.repo; return r.find(q)"), "const svc = new Service(new Repo())")],
 [1, "getter", app(S("get repo() { return new Repo() }"), "const svc = new Service()")],
 [1, "static create", app(plain, "", "await Repo.create().find(q)")],
 [1, "static instance", app(plain, "", "await Repo.instance.find(q)")],
 [1, "two steps down", app("class Inner { repo = new Repo() }\nexport class Service {\n  inner = new Inner()\n  search(q) { return this.inner.repo.find(q) }\n}\n", "const svc = new Service()")],
 [1, "wrapper around a wrapper", app(plain + "export class Cache { constructor(parent) { this.parent = parent }\n search(q) { return this.parent.search(q) } }\n", "const svc = new service.Cache(new Service(new Repo()))")],
 [1, "object of services", app(plain, "const services = { svc: new Service(new Repo()) }", "await services.svc.search(q)")],
 [1, "controller class, bound handler", { "src/repo.ts": repo, "src/web.ts": `import express from 'express'\nimport { Repo } from './repo'\nclass Ctl {\n  constructor(repo) { this.repo = repo }\n  list = async (req, res) => { res.json(await this.repo.find(req.query.q)) }\n}\nconst app = express()\nconst ctl = new Ctl(new Repo())\napp.get('/a', ctl.list)\n` }],
 [1, "controller class, bind", { "src/repo.ts": repo, "src/web.ts": `import express from 'express'\nimport { Repo } from './repo'\nclass Ctl {\n  constructor(repo) { this.repo = repo }\n  async list(req, res) { res.json(await this.repo.find(req.query.q)) }\n}\nconst app = express()\nconst ctl = new Ctl(new Repo())\napp.get('/a', ctl.list.bind(ctl))\n` }],
 [1, "commonjs instance", { "repo.js": cjs + "module.exports = new Repo()\n", "web.js": `const express = require('express')\nconst repo = require('./repo')\nconst app = express()\napp.get('/a', (req, res) => { res.json(repo.find(req.query.q)) })\n` }],
 [1, "commonjs class", { "repo.js": cjs + "module.exports = { Repo, Safe }\n", "web.js": `const express = require('express')\nconst { Repo } = require('./repo')\nconst repo = new Repo()\nconst app = express()\napp.get('/a', (req, res) => { res.json(repo.find(req.query.q)) })\n` }],
 [1, "nest service", nest(S("constructor(private readonly repo: Repo) {}"))],
 [0, "nest service, the safe one", nest(S("constructor(private readonly repo: Safe) {}"))],
 [1, "nest @Inject field", nest(S("@Inject() private readonly repo: Repo"), "@Inject(Service) private svc: Service")],
 [1, "nest @Inject parameter", nest(S("constructor(@Inject('REPO') private repo: Repo) {}"))],
 [1, "nest interface with one class", { ...nest(S("constructor(private readonly repo: IRepo) {}")+ "interface IRepo { find(q: string): any }\n"), "src/repo.ts": repo.replace("export class Repo", "export class Repo implements IRepo") }],
 [1, "app.locals", app(plain, "app.locals.svc = new Service(new Repo())", "await req.app.locals.svc.search(q)")],
 [1, "functions made with dependencies", app("export const make = (repo) => ({ search: (q) => repo.find(q) })\n", "const svc = make(new Repo())")],
]
  it.each(forms)("%i %s", async (want, _name, files) => {
    expect((await traces("js-taint", files)).length > 0).toBe(!!want)
  })
})

describe("Express: dependencies handed over by functions", () => {
const repo = `const mysql = require('mysql2')
const db = mysql.createConnection({})
class Repo { find(q) { return db.query("SELECT * FROM t WHERE a = '" + q + "'") } }
class Safe { find(q) { return db.query("SELECT * FROM t WHERE a = ?", [q]) } }
module.exports = { Repo, Safe }
`
const head = "const express = require('express')\nconst { Repo, Safe } = require('./repo')\nconst app = express()\n"
const w = (index: string, more: Record<string, string>): Record<string, string> => ({ "repo.js": repo, "index.js": head + index, ...more })
const h = "(req, res) => { res.json(repo.find(req.query.q)) }"
const forms: Form[] = [
 [1, "routes(app, repo)", w("require('./routes')(app, new Repo())\n", { "routes.js": `module.exports = (app, repo) => {\n  app.get('/a', ${h})\n}\n` })],
 [0, "routes(app, repo), the safe one", w("require('./routes')(app, new Safe())\n", { "routes.js": `module.exports = (app, repo) => {\n  app.get('/a', ${h})\n}\n` })],
 [1, "routes(app, { repo })", w("const repo = new Repo()\nrequire('./routes')(app, { repo })\n", { "routes.js": `module.exports = (app, { repo }) => {\n  app.get('/a', ${h})\n}\n` })],
 [1, "routes(app, deps)", w("require('./routes')(app, { repo: new Repo() })\n", { "routes.js": `module.exports = function (app, deps) {\n  app.get('/a', (req, res) => { res.json(deps.repo.find(req.query.q)) })\n}\n` })],
 [1, "router factory", w("app.use('/x', require('./routes')(new Repo()))\n", { "routes.js": `const { Router } = require('express')\nmodule.exports = (repo) => {\n  const r = Router()\n  r.get('/a', ${h})\n  return r\n}\n` })],
 [1, "router factory, named", w("const { makeRouter } = require('./routes')\nconst repo = new Repo()\napp.use(makeRouter({ repo }))\n", { "routes.js": `const { Router } = require('express')\nfunction makeRouter({ repo }) {\n  const r = Router()\n  r.get('/a', ${h})\n  return r\n}\nmodule.exports = { makeRouter }\n` })],
 [1, "service factory", w("const svc = require('./svc')(new Repo())\napp.get('/a', (req, res) => { res.json(svc.search(req.query.q)) })\n", { "svc.js": "module.exports = (repo) => ({ search: (q) => repo.find(q) })\n" })],
 [0, "service factory, the safe one", w("const svc = require('./svc')(new Safe())\napp.get('/a', (req, res) => { res.json(svc.search(req.query.q)) })\n", { "svc.js": "module.exports = (repo) => ({ search: (q) => repo.find(q) })\n" })],
 [1, "service factory, inner functions", w("const { makeService } = require('./svc')\nconst svc = makeService({ repo: new Repo() })\napp.get('/a', (req, res) => { res.json(svc.search(req.query.q)) })\n", { "svc.js": "function makeService({ repo }) {\n  async function search(q) { return repo.find(q) }\n  return { search }\n}\nmodule.exports = { makeService }\n" })],
 [1, "handler factory", w("const ctl = require('./ctl')\napp.get('/a', ctl(new Repo()))\n", { "ctl.js": `module.exports = (repo) => ${h}\n` })],
 [1, "controller factory", w("const ctl = require('./ctl')(new Repo())\napp.get('/a', ctl.list)\n", { "ctl.js": `module.exports = (repo) => ({\n  list(req, res) { res.json(repo.find(req.query.q)) }\n})\n` })],
 [1, "request carries it", w("const repo = new Repo()\napp.use((req, res, next) => { req.repo = repo; next() })\napp.get('/a', (req, res) => { res.json(req.repo.find(req.query.q)) })\n", {})],
 [1, "app.locals", w("app.locals.repo = new Repo()\napp.get('/a', (req, res) => { res.json(req.app.locals.repo.find(req.query.q)) })\n", {})],
 [1, "fastify.decorate", { "repo.js": repo, "index.js": "const fastify = require('fastify')()\nconst { Repo } = require('./repo')\nfastify.decorate('repo', new Repo())\nfastify.get('/a', async function (req, reply) { return fastify.repo.find(req.query.q) })\n" }],
]
  it.each(forms)("%i %s", async (want, _name, files) => {
    expect((await traces("js-taint", files)).length > 0).toBe(!!want)
  })

  it("a field made from itself does not stop the file", async () => {
    const files = { "a.js": "const express = require('express')\nconst fs = require('fs')\nclass Job {\n  constructor() { this.next = null }\n  step() { const next = this.next.run(); this.next = next.done(); return next }\n}\nconst job = new Job()\nconst app = express()\napp.get('/a', (req, res) => { job.next.go(req.query.q); fs.createReadStream('/srv' + req.query.q).pipe(res) })\n" }
    expect((await traces("js-taint", files)).length).toBe(1)
  })

  it("a request field made from itself does not stop the file", async () => {
    expect((await traces("js-taint", { "a.js": "const express = require('express')\nconst fs = require('fs')\nconst app = express()\napp.use((req, res, next) => { req.url = req.url.slice(3) || '/'; next() })\napp.get('/a', (req, res) => { fs.createReadStream('/srv' + decodeURIComponent(req.url)).pipe(res) })\n" })).length).toBe(1)
  })
})

describe("what looks like a trace and is not", () => {
  it("a regular expression kept in an object runs exec() on text, not on a database", async () => {
    expect(await traces("js-taint", { "a.js": "const express = require('express')\nconst app = express()\nconst rules = [{ match: /select (.+) from where/ }]\napp.get('/a', (req, res) => {\n  const w = `SELECT ${req.query.q}`\n  for (const rule of rules) { const m = rule.match.exec(w); if (m) return res.json({ ok: 1 }) }\n  res.json({})\n})\n" })).toEqual([])
    expect((await traces("js-taint", { "a.js": "const express = require('express')\nconst app = express()\napp.get('/a', (req, res) => {\n  db.exec(`SELECT ${req.query.q} FROM t`)\n  res.json({})\n})\n" })).length).toBe(1)
  })

  it("a name whose slashes were replaced stays in its folder", async () => {
    const app = (name: string) => ({ "a.py": `from flask import Flask, request\napp = Flask(__name__)\n@app.route('/a')\ndef a():\n    q = request.args.get('q')\n    return open('/srv/' + ${name}).read()\n` })
    expect(await traces("py-taint", app("q.replace('/', '_')"))).toEqual([])
    expect((await traces("py-taint", app("q.replace('a', 'b')"))).length).toBe(1)
  })
})

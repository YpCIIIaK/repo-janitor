import { describe, expect, it } from "vitest"
import { roles, type Lang } from "../../src/scanners/roles"
import { jsTaintScanner } from "../../src/scanners/js-taint/index"
import { pyTaintScanner } from "../../src/scanners/py-taint/index"
import { phpTaintScanner } from "../../src/scanners/php-taint"
import { makeContext } from "../helpers"

const scan = async (lang: Lang, files: Record<string, string>) =>
  (await { js: jsTaintScanner, py: pyTaintScanner, php: phpTaintScanner }[lang].run(makeContext({ files }))).map((i) => `${i.rule!.split("-taint-")[1]}:${i.confidence}`)

const route = (mw: string, use = "fs.readdirSync(req.body.folder)") => `const fs = require('fs')\nconst path = require('path')\nrouter.post('/x', ${mw}(req, res) => {\n  ${use}\n})\n`

describe("roles — JavaScript", () => {
  it.each(["requireAdmin, ", "auth, adminAuth, ", "requireRole('admin'), ", "requirePermission('server.install'), ", "authorize(['admin']), "])("a folder an administrator types is a feature: %s", async (mw) => {
    expect(await scan("js", { "a.js": route(mw) })).toEqual(["path-traversal:low"])
  })
  it("the same without a check, with a login only, or with a permission anyone may hold", async () => {
    for (const mw of ["", "auth, ", "requirePermission('posts.read'), ", "requireRole('member'), "]) expect(await scan("js", { "a.js": route(mw) }), mw).toEqual(["path-traversal:high"])
  })
  it("an administrator's id pasted behind a folder is still a bug, one step less sure", async () => {
    expect(await scan("js", { "a.js": route("requireAdmin, ", "fs.rmSync(path.join(dir, req.body.name), { recursive: true })") })).toEqual(["path-traversal:medium"])
    expect(await scan("js", { "a.js": `const fs = require('fs')\nrouter.delete('/f/:id', requireAdmin, (req, res) => {\n  fs.unlinkSync(req.params.id)\n})\n` })).toEqual(["path-traversal:medium"])
  })
  it("a check in the handler counts when it ends the request and nobody else gets through", async () => {
    const src = (check: string) => route("", `${check}\n  fs.readdirSync(req.body.folder)`)
    expect(await scan("js", { "a.js": src("if (!req.user.isAdmin) return res.sendStatus(403)") })).toEqual(["path-traversal:low"])
    expect(await scan("js", { "a.js": src("if (req.user.role !== 'admin') {\n    return res.sendStatus(403)\n  }") })).toEqual(["path-traversal:low"])
    expect(await scan("js", { "a.js": src("if (!req.user.isAdmin && req.user.id !== req.body.id) return res.sendStatus(403)") })).toEqual(["path-traversal:high"])
    expect(await scan("js", { "a.js": src("if (!req.user.isAdmin) log('someone')") })).toEqual(["path-traversal:high"])
  })
  it("a check in the route before this one says nothing", async () => {
    expect(await scan("js", { "a.js": `const fs = require('fs')\nrouter.get('/a', requireAdmin, (req, res) => {\n  if (!req.user.isAdmin) return res.end()\n})\nrouter.get('/b', (req, res) => {\n  fs.readdirSync(req.query.folder)\n})\n` })).toEqual(["path-traversal:high"])
  })
  it("one open way in is enough", async () => {
    const lib = `const fs = require('fs')\nfunction list(folder) {\n  return fs.readdirSync(folder)\n}\n`
    const a = `router.get('/a', requireAdmin, (req, res) => {\n  list(req.query.folder)\n})\n`
    expect(await scan("js", { "a.js": lib + a })).toEqual(["path-traversal:low"])
    expect(await scan("js", { "a.js": `${lib}${a}${a.replace("requireAdmin, ", "").replace("/a", "/b")}` })).not.toContain("path-traversal:low")
  })
  it("a victim's role is no comfort: a redirect stays as it was", async () => {
    const src = (mw: string) => `router.get('/x', ${mw}(req, res) => {\n  res.redirect(req.query.to)\n})\n`
    expect(await scan("js", { "a.js": src("requireAdmin, ") })).toEqual(await scan("js", { "a.js": src("") }))
  })
  it("a server that answers on this machine only, and one that does not", async () => {
    const src = (listen: string) => `${route("")}const host = process.env.HOST || '127.0.0.1'\napp.listen(${listen})\n`
    expect(await scan("js", { "a.js": src("3000, '127.0.0.1'") })).toEqual(["path-traversal:low"])
    expect(await scan("js", { "a.js": src("3000, host") })).toEqual(["path-traversal:low"])
    expect(await scan("js", { "a.js": src("3000") })).toEqual(["path-traversal:high"])
    expect(await scan("js", { "a.js": src("3000, '0.0.0.0'") })).toEqual(["path-traversal:high"])
    // Another program of the repository listens locally; this one is open.
    expect(await scan("js", { "web/a.js": src("3000"), "tool/b.js": "app.listen(1, '127.0.0.1')\n" })).toEqual(["path-traversal:high"])
  })
})

describe("roles — Python", () => {
  const flask = (deco: string, use: string, body = "") => `import os\nfrom flask import request\n\n@app.route('/x', methods=['POST'])\n${deco}def x():\n${body}    ${use}\n`
  it("decorators, dependencies and checks", async () => {
    const list = "return os.listdir(request.form['folder'])"
    expect(await scan("py", { "a.py": flask("", list) })).toEqual(["path-traversal:high"])
    expect(await scan("py", { "a.py": flask("@admin_required\n", list) })).toEqual(["path-traversal:low"])
    expect(await scan("py", { "a.py": flask("@login_required\n", list) })).toEqual(["path-traversal:high"])
    expect(await scan("py", { "a.py": flask("", list, "    if not current_user.is_admin:\n        abort(403)\n") })).toEqual(["path-traversal:low"])
    expect(await scan("py", { "a.py": flask("@admin_required\n", "return open('/srv/' + request.form['name']).read()") })).toEqual(["path-traversal:medium"])
  })
  it("the decorator of the function above is not ours", async () => {
    expect(await scan("py", { "a.py": `${flask("@admin_required\n", "return 'x'")}\n${flask("", "return os.listdir(request.form['folder'])").split("\n").slice(3).join("\n")}` })).toEqual(["path-traversal:high"])
  })
})

describe("roles — PHP", () => {
  const cls = (ctor: string, body = "") => `<?php\nclass FilesController {\n  public function __construct() {\n    ${ctor}\n  }\n  public function show(Request $request) {\n${body}    return file_get_contents($request->input('path'));\n  }\n}\n`
  it("a constructor, an attribute, a group of routes", async () => {
    expect(await scan("php", { "a.php": cls("") })).toEqual(["path-traversal:high"])
    expect(await scan("php", { "a.php": cls("$this->middleware('admin');") })).toEqual(["path-traversal:low"])
    expect(await scan("php", { "a.php": cls("$this->middleware('admin')->only('index');") })).toEqual(["path-traversal:high"])
    const routes = (extra: string) => `<?php\nuse App\\FilesController;\nRoute::middleware(['auth', 'role:admin'])->group(function () {\n  Route::get('/f', [FilesController::class, 'show']);\n});\n${extra}`
    expect(await scan("php", { "a.php": cls(""), "routes/web.php": routes("") })).toEqual(["path-traversal:low"])
    expect(await scan("php", { "a.php": cls(""), "routes/web.php": routes("Route::get('/open', [FilesController::class, 'show']);\n") })).toEqual(["path-traversal:high"])
  })
})

describe("roles — the query itself", () => {
  const judge = (src: string, line: number) => roles("js", new Map([["a.js", src]]))([{ kind: "sql", steps: [{ file: "a.js", line, text: "req.body.q" }] }])?.most
  it("a console for whoever logged in; a value pasted into our query is not one", () => {
    expect(judge("router.post('/q', auth, (req, res) => {\n  db.query(req.body.q)\n})", 2)).toBe("low")
    expect(judge("router.post('/q', auth, (req, res) => {\n  db.query('SELECT a FROM t WHERE b = ' + req.body.q)\n})", 2)).toBeUndefined()
    expect(judge("router.post('/q', (req, res) => {\n  db.query(req.body.q)\n})", 2)).toBeUndefined()
  })
})

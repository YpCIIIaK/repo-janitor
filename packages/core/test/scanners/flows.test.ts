import { describe, expect, it } from "vitest"
import { addonScanners } from "../../src/index.js"
import type { ScanContext } from "../../src/types.js"
import safe from "../fixtures/taint-safe.json"
import sinks from "../fixtures/taint-sinks.json"
import ways from "../fixtures/taint-ways.json"

/**
 * Two tables, one small app per entry.
 * taint-sinks: the popular calls that hurt (SQL drivers, ORMs, HTTP clients, template engines, file calls…).
 * taint-ways: how a value gets from the request to such a call (objects, containers, callbacks, other files…).
 * taint-safe: the popular ways to do the same things right; nothing may be reported there.
 * An entry that stops being found is a library or a way of writing code the engine went blind to.
 */
type Table = Record<string, Record<string, { rule: string; files: Record<string, string | undefined> }>>

async function run(id: string, files: Record<string, string | undefined>) {
  const ctx = {
    root: "/", files: Object.keys(files), readFile: async (f: string) => files[f] ?? null, fileSize: async (f: string) => files[f]?.length ?? 0,
    git: { blameAgeDays: async () => 0 }, log: () => {},
  } as unknown as ScanContext
  return addonScanners.find((s) => s.id === id)!.run(ctx)
}
const cmdi = async (id: string, files: Record<string, string>) => (await run(id, files)).some((i) => /cmdi/.test(i.rule!))

describe.each([["calls that hurt", sinks as unknown as Table], ["ways there", ways as unknown as Table]])("%s", (_name, table) => {
  for (const [id, forms] of Object.entries(table))
    it(`${id} sees all ${Object.keys(forms).length}`, async () => {
      const missed: string[] = []
      for (const [name, f] of Object.entries(forms)) if (!(await run(id, f.files)).some((i) => i.rule === f.rule)) missed.push(name)
      expect(missed).toEqual([])
    })
})

describe("code that is right", () => {
  for (const [id, forms] of Object.entries(safe as unknown as Record<string, Record<string, { files: Record<string, string> }>>))
    it(`${id} is silent on all ${Object.keys(forms).length}`, async () => {
      const said: string[] = []
      for (const [name, f] of Object.entries(forms)) for (const i of await run(id, f.files)) said.push(`${i.rule}: ${name}`)
      expect(said).toEqual([])
    })
})

describe("objects", () => {
  const js = (cls: string, body: string) => ({ "a.ts": `const { exec } = require('child_process')\n${cls}\napp.post('/a', async (req, res) => {\n  ${body}\n})\n` })
  const py = (cls: string, body: string) => ({ "a.py": `import os\nfrom flask import request\n${cls}\n@app.route('/a')\ndef view():\n    ${body}\n` })

  it.each([
    ["given to the constructor", "class A { constructor(y) { this.y = y } run() { exec(this.y) } }", "new A(req.query.x).run()"],
    ["options", "class A { constructor(o) { this.o = o } run() { exec(this.o.cmd) } }", "const a = new A({ cmd: req.query.x }); await a.run()"],
    ["Object.assign(this)", "class A { constructor(o) { Object.assign(this, o) } run() { exec(this.cmd) } }", "const a = new A(req.body); a.run()"],
    ["parameter property", "class A { constructor(private y: string) {} run() { exec(this.y) } }", "new A(req.query.x).run()"],
    ["chain", "class A { set(y) { this.y = y; return this } run() { exec(this.y) } }", "new A().set(req.query.x).run()"],
    ["between methods", "class A { run(y) { this.y = y; this.go() } go() { exec(this.y) } }", "new A().run(req.query.x)"],
    ["base class", "class B { constructor(y) { this.y = y } }\nclass A extends B { run() { exec(this.y) } }", "new A(req.query.x).run()"],
    ["super()", "class B { constructor(y) { this.y = y } }\nclass A extends B { constructor(z) { super(z) } run() { exec(this.y) } }", "new A(req.query.x).run()"],
    ["template method", "class B { go(y) { this.run(y) } }\nclass A extends B { run(y) { exec(y) } }", "new A().go(req.query.x)"],
    ["getter", "class A { constructor(y) { this.y = y } get cmd() { return this.y } run() { exec(this.cmd) } }", "new A(req.query.x).run()"],
    ["prototype", "function A(y) { this.y = y }\nA.prototype.run = function () { exec(this.y) }", "new A(req.query.x).run()"],
  ])("js: %s", async (_n, cls, body) => expect(await cmdi("js-taint", js(cls, body))).toBe(true))

  it.each([
    ["given to the constructor", "class A:\n    def __init__(self, y):\n        self.y = y\n    def run(self):\n        os.system(self.y)\n", "A(request.args['x']).run()"],
    ["keyword", "class A:\n    def __init__(self, y=None, **kw):\n        self.y = y\n    def run(self):\n        os.system(self.y)\n", "a = A(y=request.args['x'])\n    a.run()"],
    ["set from outside", "class A:\n    def run(self):\n        os.system(self.y)\n", "a = A()\n    a.y = request.args['x']\n    a.run()"],
    ["between methods", "class A:\n    def run(self, y):\n        self.y = y\n        self.go()\n    def go(self):\n        os.system(self.y)\n", "A().run(request.args['x'])"],
    ["property", "class A:\n    def __init__(self, y):\n        self._y = y\n    @property\n    def y(self):\n        return self._y\n    def run(self):\n        os.system(self.y)\n", "A(request.args['x']).run()"],
    ["super().__init__", "class B:\n    def __init__(self, y):\n        self.y = y\nclass A(B):\n    def __init__(self, y):\n        super().__init__(y)\n    def run(self):\n        os.system(self.y)\n", "A(request.args['x']).run()"],
    ["model", "class A(BaseModel):\n    y: str\n", "a = A(**request.json)\n    os.system(a.y)"],
  ])("py: %s", async (_n, cls, body) => expect(await cmdi("py-taint", py(cls, body))).toBe(true))

  it("another field of the same object stays clean", async () => {
    expect(await cmdi("js-taint", js("class A { constructor(y, z) { this.y = y; this.z = z } run() { exec(this.z) } }", "new A(req.query.x, 'ls').run()"))).toBe(false)
    expect(await cmdi("py-taint", py("class A:\n    def __init__(self, y, z):\n        self.y = y\n        self.z = z\n    def run(self):\n        os.system(self.z)\n", "A(request.args['x'], 'ls').run()"))).toBe(false)
    expect(await cmdi("py-taint", py("class A(BaseModel):\n    n: int\n", "a = A(**request.json)\n    os.system('nice ' + str(a.n))"))).toBe(false)
  })
})

describe("php", () => {
  const php = (src: string) => cmdi("php-taint", { "a.php": `<?php\n${src}\n` })
  it("global variables", async () => {
    expect(await php("function f() {\n  global $g;\n  system($g);\n}\nfunction h() { f(); }\n$g = $_GET['x'];\nh();")).toBe(true)
    expect(await php("function f() {\n  global $g;\n  system($g);\n}\n$g = $_GET['x'];\n$g = 'ls';\nf();")).toBe(false)
  })
  it("named arguments go by name", async () => {
    expect(await php("function f($a, $b) { system($b); }\nf(b: $_GET['x'], a: 1);")).toBe(true)
    expect(await php("function f($a, $b) { system($b); }\nf(b: 'ls', a: $_GET['x']);")).toBe(false)
  })
  it("`if ($x) { $x = one of two }` leaves nothing of the visitor's", async () =>
    expect(await php("$d = $_GET['x'];\nif ($d) { $d = $d === 'desc' ? 'desc' : 'asc'; }\nsystem($d);")).toBe(false))
  it("names and values of a list are different things: Drupal's 2014 hole and its one-line fix", async () => {
    const app = (inner: string, value: string) => php(`class Db {
  function expand(&$query, &$args) {
    foreach (array_filter($args, 'is_array') as $key => $data) {
      $new_keys = array();
      foreach (${inner} as $i => $value) { $new_keys[$key . '_' . $i] = $value; }
      $query = preg_replace('#' . $key . '#', implode(', ', array_keys($new_keys)), $query);
      $args += $new_keys;
    }
  }
  function run($query, $args = array()) { $this->expand($query, $args); system($query); }
}
$db = new Db;
$db->run('a :x', array(':x' => ${value}));`)
    expect(await app("$data", "$_POST['x']")).toBe(true)
    expect(await app("array_values($data)", "$_POST['x']")).toBe(false)
    expect(await app("$data", "explode('/', $_GET['x'])")).toBe(false)
  })
})

describe("a check above the sink", () => {
  const T: [string, string, string, string][] = [
 ["py-taint", "high", "inside the failed check", "from django.http import HttpResponseBadRequest\nKEYS = load()\ndef a(request):\n    lexer = request.POST.get('lexer')\n    if lexer and lexer not in KEYS:\n        return HttpResponseBadRequest(\n            'Invalid \"%s\"' % lexer\n        )\n"],
 ["py-taint", "", "after the check", "from django.http import HttpResponse\nKEYS = load()\ndef a(request):\n    lexer = request.POST.get('lexer')\n    if lexer not in KEYS:\n        return None\n    return HttpResponse('<b>%s</b>' % lexer)\n"],
 ["js-taint", "high", "inside the failed check", "app.get('/a', (req, res) => {\n  const type = req.query.type\n  if (!TYPES.includes(type)) {\n    return res.send('<b>unknown ' + type + '</b>')\n  }\n  res.end()\n})\n"],
 ["js-taint", "", "after the check", "app.get('/a', (req, res) => {\n  const type = req.query.type\n  if (!TYPES.includes(type)) {\n    return res.end()\n  }\n  res.send('<b>' + type + '</b>')\n})\n"],
  ]
  it.each(T)("%s: %s confidence %s", async (id, want, _name, src) => {
    const got = await run(id, { [id === "js-taint" ? "a.js" : "a.py"]: src })
    expect(got.map((i) => i.confidence).filter((c) => c !== "low").join()).toBe(want)
  })
})

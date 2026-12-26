import { describe, expect, it } from "vitest"
import { jsTaintScanner } from "../../src/scanners/js-taint/index"
import { pyTaintScanner } from "../../src/scanners/py-taint/index"
import { phpTaintScanner } from "../../src/scanners/php-taint"
import { makeContext } from "../helpers"
const engines = { js: jsTaintScanner, py: pyTaintScanner, php: phpTaintScanner }
/** Two reads of one object: the field the client filled, and the one next to it. */
const run = async (l: keyof typeof engines, c: string) => (await engines[l].run(makeContext({ files: { ["a." + l]: c } }))).map((i) => i.rule!.split("-taint-")[1] ).join()
// [name, code with READ, safe read, tainted read]
const py = (defs: string, body: string) => `from flask import request, jsonify\nimport json\n${defs}\n\n@app.route('/x', methods=['POST'])\ndef x():\n    v = request.form['v']\n    ${body.replace(/\n/g, "\n    ")}\n    return ''\n`
const P: [string, string, string, string, string][] = [
  ["nested attr write", "", "cfg = load()\ncfg.config[1] = v\nopen(READ)", "cfg.path", "cfg.config"],
  ["nested 2 dyn", "", "cfg = load()\nk = pickk()\ncfg.config[k]['z'] = v\nopen(READ)", "cfg.path", "cfg.config"],
  ["nested str sub", "", "s = load()\nk = pickk()\ns['c'][k] = v\nopen(READ)", "s['p']", "s['c']"],
  ["nested str sub deep", "", "s = load()\ns['c']['a'] = v\nopen(READ)", "s['c']['b']", "s['c']['a']"],
  ["dict in dict by var", "", "recs = {}\nk = pickk()\nrecs[k] = {'t': v, 'f': '/a'}\nr = recs[k]\nopen(READ)", "r['f']", "r['t']"],
  ["dict get by var", "", "recs = {}\nk = pickk()\nrecs[k] = {'t': v, 'f': '/a'}\nr = recs.get(k)\nopen(READ)", "r['f']", "r['t']"],
  ["values loop", "", "recs = {}\nk = pickk()\nrecs[k] = {'t': v, 'f': '/a'}\nfor r in recs.values():\n    open(READ)", "r['f']", "r['t']"],
  ["items loop", "", "recs = {}\nk = pickk()\nrecs[k] = {'t': v, 'f': '/a'}\nfor n, r in recs.items():\n    open(READ)", "r['f']", "r['t']"],
  ["list of dicts", "", "rows = [{'t': v, 'f': '/a'}]\nfor r in rows:\n    open(READ)", "r['f']", "r['t']"],
  ["append dicts", "", "rows = []\nrows.append({'t': v, 'f': '/a'})\nfor r in rows:\n    open(READ)", "r['f']", "r['t']"],
  ["listcomp dicts", "", "rows = [{'t': v, 'f': a} for a in names()]\nr = rows[0]\nopen(READ)", "r['f']", "r['t']"],
  ["tuple ret", "def mk(v):\n    s = {'t': v, 'f': '/a'}\n    return s, True\n", "r, ok = mk(v)\nopen(READ)", "r['f']", "r['t']"],
  ["self rec", "class S:\n    def __init__(self):\n        self.recs = {}\n    def put(self, k, v):\n        self.recs[k] = {'t': v, 'f': '/a'}\n        self.drop(k)\n    def drop(self, k):\n        r = self.recs.get(k)\n        open(READ)\n", "S().put(1, v)", "r['f']", "r['t']"],
  ["object tuple ret", "class S:\n    def __init__(self, t):\n        self.t = t\n        self.f = '/a'\ndef mk(v):\n    s = S(v)\n    return 'x', s\n", "k, r = mk(v)\nopen(READ)", "r.f", "r.t"],
  ["object in dict", "class S:\n    def __init__(self, t):\n        self.t = t\n        self.f = '/a'\n", "d = {'s': S(v)}\nopen(READ)", "d['s'].f", "d['s'].t"],
  ["get helper", "def gv(k, d):\n    return d.get(k)\n", "d = {'t': v, 'f': '/a'}\nopen(READ)", "gv('f', d)", "gv('t', d)"],
  ["get default merge", "", "d = {'t': v, 'f': '/a'} if v else {}\ne = {**d, 'g': 1}\nopen(READ)", "e['f']", "e['t']"],
  ["update", "", "d = load()\nd.update({'t': v})\nopen(READ)", "d['f']", "d['t']"],
  ["update kw", "", "d = load()\nd.update(t=v)\nopen(READ)", "d['f']", "d['t']"],
  ["setdefault", "", "d = load()\nd.setdefault('t', v)\nopen(READ)", "d['f']", "d['t']"],
  ["dict copy", "", "d = dict({'t': v})\nopen(READ)", "d['f']", "d['t']"],
  ["loop const keys", "", "d = {}\nfor k in ('t', 'u'):\n    d[k] = request.form[k]\nopen(READ)", "d['f']", "d['t']"],
  ["list in dict 2", "", "d = {'a': [{'t': v}]}\nopen(READ)", "d['b']", "d['a'][0]['t']"],
  ["list in dict loop", "", "d = {'a': [{'t': v}]}\nfor q in d['a']:\n    open(READ)", "q['z']", "q['t']"],
  ["nested list", "", "d = [[v]]\nopen(READ)", "'/a'", "d[0][0]"],
  ["comp of comp", "", "d = [{'t': x} for x in [v]]\ne = [q['t'] for q in d]\nfor z in e:\n    open(READ)", "'/a'", "z"],
  ["comp name", "", "d = [{'t': x} for x in [v]]\ne = [q for q in d if q]\nfor z in e:\n    open(READ)", "z['f']", "z['t']"],
  ["sorted", "", "d = [{'t': x} for x in [v]]\nfor z in sorted(d, key=lambda q: 1):\n    open(READ)", "z['f']", "z['t']"],
  ["enumerate", "", "d = [{'t': v}]\nfor i, z in enumerate(d):\n    open(READ)", "z['f']", "z['t']"],
  ["zip", "", "d = [{'t': v}]\nfor i, z in zip(names(), d):\n    open(READ)", "z['f']", "z['t']"],
  ["dict listed", "", "d = [{'t': v}]\nm = {q['i']: q for q in d}\nopen(READ)", "m['a']['f']", "m['a']['t']"],
  ["path obj", "", "d = {'t': v}\nopen(READ)", "'/a'", "'/x/' + list(d.values())[0]"],
  ["tuple list", "", "rows = []\nrows.append(('a', v))\nfor a, b in rows:\n    open(READ)", "a", "b"],
  ["tuple list items", "", "d = {'t': {'u': v}}\nfor a, b in d.items():\n    open(READ)", "a", "b['u']"],
  ["next", "", "d = [{'t': v}]\nr = next(q for q in d if q)\nopen(READ)", "r['f']", "r['t']"],
  ["slice loop", "", "d = [{'t': v}]\ne = d[:3]\nfor q in e:\n    open(READ)", "q['f']", "q['t']"],
  ["concat", "", "d = [] + [{'t': v}]\nfor q in d:\n    open(READ)", "q['f']", "q['t']"],
  ["named", "", "k = 'a'\nd = {}\nd[k] = v\nopen(READ)", "'/a'", "d['a']"],
  ["alias obj", "", "c = load()\nc.a.b = v\nq = c.a\nopen(READ)", "q.z", "q.b"],
  ["unknown list", "", "rows = load()\nrows[0] = v\nfor q in rows:\n    open(READ)", "'/a'", "q"],
  ["unknown dyn", "", "rows = load()\nrows[k()] = v\nfor q in rows:\n    open(READ)", "'/a'", "q"],
  ["tainted key", "", "d = {}\nd[v] = 1\nd[v] = v\nfor q in d:\n    open(READ)", "'/a'", "q"],
  ["pop", "", "d = {'t': v, 'f': 1}\nopen(READ)", "d.pop('f')", "d.pop('t')"],
]
const js = (defs: string, body: string) => `const fs = require('fs')\nfunction go(f) {\n  return fs.readFileSync(f)\n}\n${defs}\nrouter.post('/x', (req, res) => {\n  const { v } = req.body\n  ${body}\n})\n`
const J: [string, string, string, string, string][] = [
  ["nested write", "", "const c = load()\n c.a.b = v\n go(READ)", "c.p", "c.a.b"],
  ["nested other", "", "const c = load()\n c.a.b = v\n go(READ)", "c.a.p", "c.a.b"],
  ["dyn write", "", "const c = load()\n const k = pk()\n c.a[k] = v\n go(READ)", "c.p", "c.a.z"],
  ["rec by var", "", "const c = {}\n const k = pk()\n c[k] = { t: v, f: '/a' }\n const r = c[k]\n go(READ)", "r.f", "r.t"],
  ["map set get", "", "const c = new Map()\n const k = pk()\n c.set(k, { t: v, f: '/a' })\n const r = c.get(k)\n go(READ)", "r.f", "r.t"],
  ["push", "", "const c = []\n c.push({ t: v, f: '/a' })\n for (const r of c) go(READ)", "r.f", "r.t"],
  ["array literal", "", "const c = [{ t: v, f: '/a' }]\n c.forEach((r) => go(READ))", "r.f", "r.t"],
  ["map cb", "", "const c = names.map((n) => ({ t: v, f: n }))\n const r = c[0]\n go(READ)", "r.f", "r.t"],
  ["array of pair", "function mk(v) { return [{ t: v, f: '/a' }, 1] }", "const [r, n] = mk(v)\n go(READ)", "r.f", "r.t"],
  ["obj ret", "function mk(v) { return { ok: 1, r: { t: v, f: '/a' } } }", "const { r } = mk(v)\n go(READ)", "r.f", "r.t"],
  ["spread", "", "const a = { t: v, f: '/a' }\n const r = { ...a, g: 1 }\n go(READ)", "r.f", "r.t"],
  ["assign", "", "const r = load()\n Object.assign(r, { t: v })\n go(READ)", "r.f", "r.t"],
  ["assign2", "", "const r = Object.assign({}, load(), { t: v })\n go(READ)", "r.f", "r.t"],
  ["class", "class S { constructor(t) { this.t = t; this.f = '/a' } }", "const r = new S(v)\n go(READ)", "r.f", "r.t"],
  ["class nested", "class S { constructor(o) { this.o = o } }", "const r = new S({ t: v, f: '/a' })\n go(READ)", "r.o.f", "r.o.t"],
  ["json clone", "", "const r = JSON.parse(JSON.stringify({ t: v, f: '/a' }))\n go(READ)", "r.f", "r.t"],
  ["structuredClone", "", "const r = structuredClone({ t: v, f: '/a' })\n go(READ)", "r.f", "r.t"],
  ["find", "", "const c = [{ t: v, f: '/a' }]\n const r = c.find((x) => x.id)\n go(READ)", "r.f", "r.t"],
  ["getter fn", "const gv = (o, k) => o[k]", "const r = { t: v, f: '/a' }\n go(READ)", "gv(r, 'f')", "gv(r, 't')"],
  ["await promise all", "", "const [r, q] = await Promise.all([{ t: v, f: '/a' }, 1])\n go(READ)", "r.f", "r.t"],
  ["arr write", "", "const c = []\n c[0] = v\n for (const q of c) go(READ)", "'/a'", "q"],
  ["values", "", "const c = {}\n c[i()] = { t: v }\n for (const q of Object.values(c)) go(READ)", "q.f", "q.t"],
  ["by name", "", "const c = {}\n c[i()] = { t: v }\n go(READ)", "c.z.f", "c.z.t"],
  ["lit key", "", "const c = { t: v, f: 1 }\n go(READ)", "c['f']", "c['t']"],
  ["loop keys", "", "const c = {}\n for (const k of ['a', 'b']) c[k] = req.body[k]\n go(READ)", "c.f", "c.a"],
  ["callback", "", "const c = {}\n c[i()] = { t: v }\n Object.values(c).forEach((q) => go(READ))", "q.f", "q.t"],
  ["entries", "", "const c = {}\n c[i()] = { t: v }\n for (const [k, q] of Object.entries(c)) go(READ)", "k", "q.t"],
  ["or default", "", "const r = { t: v, f: '/a' } || {}\n go(READ)", "r.f", "r.t"],
]
const php = (defs: string, body: string) => `<?php\n${defs}\n$v = $_GET['v'];\n${body}\n`
const H: [string, string, string, string, string][] = [
  ["key", "", "$r = ['t' => $v, 'f' => '/a'];\ninclude READ;", "$r['f']", "$r['t']"],
  ["nested write", "", "$r = load();\n$r['a']['b'] = $v;\ninclude READ;", "$r['p']", "$r['a']['b']"],
  ["nested other", "", "$r = load();\n$r['a']['b'] = $v;\ninclude READ;", "$r['a']['p']", "$r['a']['b']"],
  ["dyn write", "", "$r = load();\n$r['a'][$k] = $v;\ninclude READ;", "$r['p']", "$r['a']['z']"],
  ["rec by var", "", "$c = [];\n$c[$k] = ['t' => $v, 'f' => '/a'];\n$r = $c[$k];\ninclude READ;", "$r['f']", "$r['t']"],
  ["push rec", "", "$c = [];\n$c[] = ['t' => $v, 'f' => '/a'];\nforeach ($c as $r) { include READ; }", "$r['f']", "$r['t']"],
  ["list ret", "function mk($v) { return [['t' => $v, 'f' => '/a'], 1]; }", "[$r, $n] = mk($v);\ninclude READ;", "$r['f']", "$r['t']"],
  ["ret", "function mk($v) { return ['t' => $v, 'f' => '/a']; }", "$r = mk($v);\ninclude READ;", "$r['f']", "$r['t']"],
  ["param", "function rd($r) { include READ; }", "rd(['t' => $v, 'f' => '/a']);", "$r['f']", "$r['t']"],
  ["merge", "", "$r = array_merge(load(), ['t' => $v]);\ninclude READ;", "$r['f']", "$r['t']"],
  ["filters", "", "$r = apply_filters('x', ['t' => $v]);\ninclude READ;", "$r['f']", "$r['t']"],
  ["class", "class S { public $t; public $f = '/a'; function __construct($t) { $this->t = $t; } }", "$r = new S($v);\ninclude READ;", "$r->f", "$r->t"],
  ["obj prop", "", "$r = load();\n$r->t = $v;\ninclude READ;", "$r->f", "$r->t"],
  ["this arr", "class S { private $o = []; function __construct($t) { $this->o = ['t' => $t, 'f' => '/a']; } function go() { include READ; } }", "$r = new S($v);\n$r->go();", "$this->o['f']", "$this->o['t']"],
  ["getter fn", "function gv($k, $a) { return isset($a[$k]) ? $a[$k] : ''; }", "$r = ['t' => $v, 'f' => '/a'];\ninclude READ;", "gv('f', $r)", "gv('t', $r)"],
  ["getter plain", "function gv($k, $a) { return $a[$k]; }", "$r = ['t' => $v, 'f' => '/a'];\ninclude READ;", "gv('f', $r)", "gv('t', $r)"],
  ["getter if", "function gv($k, $a) { if (isset($a[$k])) { return $a[$k]; } return ''; }", "$r = ['t' => $v, 'f' => '/a'];\ninclude READ;", "gv('f', $r)", "gv('t', $r)"],
  ["getter two", "function gw($k, $a) { return $a[$k]; }\nfunction gv($k, $a) { return gw($k, $a); }", "$r = ['t' => $v, 'f' => '/a'];\ninclude READ;", "gv('f', $r)", "gv('t', $r)"],
  ["getter method", "class R { private $o = []; function __construct($t) { $this->o = ['t' => $t, 'f' => '/a']; } function gv($k, $d = null) { return $this->o[$k] ?? $d; } }", "$r = new R($v);\ninclude READ;", "$r->gv('f')", "$r->gv('t')"],
  ["getter sink", "function gv($k, $a) { include $a[$k]; }", "$r = ['t' => $v, 'f' => '/a'];\ngv(READ, $r);", "'f'", "'t'"],
  ["getter var", "function gv($k, $a) { return $a[$k]; }", "$r = ['t' => $v, 'f' => '/a'];\ninclude READ;", "'/a'", "gv($zz, $r)"],
  ["insert whole", "", "$a = $_POST;\nwp_insert_user(READ);", "['user_login' => $a['x']]", "$a"],
  ["session", "", "$_SESSION['t'] = $v;\ninclude READ;", "$_SESSION['f']", "$_SESSION['t']"],
]
for (const [l, wrap, cases] of [["py", py, P], ["js", js, J], ["php", php, H]] as const) describe(`fields of an object, ${l}`, () => {
  it.each(cases)("%s", async (_, defs, body, ours, theirs) => {
    const read = (r: string) => run(l, wrap(defs, body).replaceAll("READ", r))
    expect(await read(ours)).toBe("")
    expect(await read(theirs)).not.toBe("")
  })
})

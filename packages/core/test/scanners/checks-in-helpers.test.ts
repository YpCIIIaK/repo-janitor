/**
 * Checks a project writes as functions of its own: a helper that hands back the path only when it is in the folder, a
 * decorator, a loop over what is allowed, a function that quotes a name. Each comes with a weak twin that has to be reported.
 */
import { describe, expect, it } from "vitest"
import { jsTaintScanner } from "../../src/scanners/js-taint/index"
import { pyTaintScanner } from "../../src/scanners/py-taint/index"
import { phpTaintScanner } from "../../src/scanners/php-taint"
import { makeContext } from "../helpers"
const engines = { js: jsTaintScanner, py: pyTaintScanner, php: phpTaintScanner }
const run = async (l: keyof typeof engines, files: Record<string, string>) => (await engines[l].run(makeContext({ files }))).filter((i) => i.confidence !== "low").map((i) => i.rule!.split("-taint-")[1]).join()
type C = [string, Record<string, string>, Record<string, string>]
const js = (defs: string, body: string, x = {}) => ({ "a.js": `const fs = require('fs')\nconst path = require('path')\n${defs}\nrouter.post('/x', (req, res) => {\n  const { v } = req.body\n  ${body}\n})\n`, ...x })
const J: C[] = [
  ["null-or-path", js("function rf(d, p) {\n const f = path.resolve(d, p)\n if (!f.startsWith(d + path.sep)) return null\n return f\n}", "const f = rf(ROOT, v)\n if (!f) return res.end()\n fs.createReadStream(f)"), js("function rf(d, p) {\n const f = path.resolve(d, p)\n if (!f) return null\n return f\n}", "const f = rf(ROOT, v)\n fs.createReadStream(f)")],
  ["resolve by its own name", { "a.js": "import fs from 'fs'\nimport { resolve, sep } from 'node:path'\nfunction rf(d, p) {\n const f = resolve(d, p)\n return f.startsWith(d + sep) ? f : null\n}\nrouter.post('/x', (req, res) => {\n const { v } = req.body\n const f = rf(ROOT, v)\n fs.createReadStream(f)\n})\n" }, { "a.js": "import fs from 'fs'\nimport { resolve } from 'node:path'\nfunction rf(d, p) {\n const f = resolve(d, p)\n return f\n}\nrouter.post('/x', (req, res) => {\n const { v } = req.body\n const f = rf(ROOT, v)\n fs.createReadStream(f)\n})\n" }],
  ["loop return ok", js("function rf(d, p) {\n for (const c of cands(p)) {\n const f = path.resolve(d, c)\n if (f.startsWith(`${d}${path.sep}`) && isFile(f)) return f\n }\n return undefined\n}\nfunction cands(p) { return [`${p}.html`, `${p}/index.html`] }", "const f = rf(ROOT, v)\n fs.createReadStream(f)"), js("function rf(d, p) {\n for (const c of cands(p)) {\n const f = path.resolve(d, c)\n if (isFile(f)) return f\n }\n return undefined\n}\nfunction cands(p) { return [`${p}.html`, `${p}/index.html`] }", "const f = rf(ROOT, v)\n fs.createReadStream(f)")],
  ["ternary return", js("function ok(x) {\n return /^[a-z]+$/.test(x) ? x : null\n}", "fs.readFileSync(ok(v))"), js("function ok(x) {\n return /[a-z]+/.test(x) ? x : null\n}", "fs.readFileSync(ok(v))")],
  ["ternary reversed path", js("function ok(x) {\n if (typeof x !== 'string' || !x.startsWith('/')) return null\n return /^\\/[/\\\\]|[\\x00-\\x1F]/.test(x) ? null : x\n}", "res.redirect(ok(v))"), js("function ok(x) {\n if (typeof x !== 'string') return null\n return /^\\/[/\\\\]|[\\x00-\\x1F]/.test(x) ? null : x\n}", "res.redirect(ok(v))")],
  ["joi route", { "a.js": "const db = require('mongoose')\nconst c = require('./c')\nconst { s } = require('./v')\nconst validate = require('express-validation')\nrouter.route('/p').post(validate(s), c.reset)\n", "c.js": "const T = require('./t.model')\nexports.reset = async (req, res) => {\n const { token } = req.body\n res.json(await T.findOne({ token }))\n}\n", "t.model.js": "const mongoose = require('mongoose')\nmodule.exports = mongoose.model('T', new mongoose.Schema({ k: String }))\n", "v.js": "const Joi = require('joi')\nmodule.exports = { s: { body: { token: Joi.string().required() } } }\n" }, { "a.js": "const db = require('mongoose')\nconst c = require('./c')\nconst { s } = require('./v')\nconst validate = require('express-validation')\nrouter.route('/p').post(validate(s), c.reset)\n", "c.js": "const T = require('./t.model')\nexports.reset = async (req, res) => {\n const { token } = req.body\n res.json(await T.findOne({ token }))\n}\n", "t.model.js": "const mongoose = require('mongoose')\nmodule.exports = mongoose.model('T', new mongoose.Schema({ k: String }))\n", "v.js": "const Joi = require('joi')\nmodule.exports = { s: { body: { z: Joi.string().required() } } }\n" }],
  ["all keys known", js("const NAMES = new Set(['a', 'b'])\nconst bad = (m) => { throw new Error(m) }", "if (Object.keys(v).some((k) => !NAMES.has(k))) return bad('x')\n const keys = Object.keys(v)\n db.prepare(`INSERT INTO t (${keys.join(', ')}) VALUES (1)`).run()"), js("const NAMES = new Set(['a', 'b'])", "const keys = Object.keys(v)\n db.prepare(`INSERT INTO t (${keys.join(', ')}) VALUES (1)`).run()")],
  ["every key known", js("const NAMES = new Set(['a', 'b'])", "if (!Object.keys(v).every((k) => NAMES.has(k))) return res.end()\n const keys = Object.keys(v)\n db.prepare(`INSERT INTO t (${keys.join(', ')}) VALUES (1)`).run()"), js("const NAMES = new Set(['a', 'b'])", "if (!Object.keys(v).every((k) => k.length)) return res.end()\n const keys = Object.keys(v)\n db.prepare(`INSERT INTO t (${keys.join(', ')}) VALUES (1)`).run()")],
  ["quote ident", js("const q = (n) => `\"${String(n).replace(/\"/g, '\"\"')}\"`", "client.query(`SELECT ${q(v)} FROM t`)"), js("const q = (n) => `\"${String(n).replace(/\"/, '\"\"')}\"`", "client.query(`SELECT ${q(v)} FROM t`)")],
  ["quote ident obj", js("function q(n) {\n return `\"${String(n).replace(/\"/g, '\"\"')}\"`\n}", "const w = v.map((k, i) => `${q(k.c)} = $${i + 1}`).join(' AND ')\n client.query({ text: `SELECT a FROM t WHERE ${w}` })"), js("function q(n) {\n return `\"${n}\"`\n}", "const w = v.map((k, i) => `${q(k.c)} = $${i + 1}`).join(' AND ')\n client.query({ text: `SELECT a FROM t WHERE ${w}` })")],
]
const py = (defs: string, body: string) => ({ "a.py": `import re, os\nfrom flask import request\n${defs}\n\n@app.route('/x', methods=['POST'])\ndef x():\n    v = request.form['v']\n    ${body.replace(/\n/g, "\n    ")}\n    return ''\n` })
const deco = (t: string, leave = "return flask.redirect('/en')") => ({
  "common.py": `import functools, flask\nLANGS = {'en': 1}\ndef known(h):\n    @functools.wraps(h)\n    def wrapper(lang='', *args, **kw):\n        lang = lang.lower()\n        flask.g.x = lang\n        if ${t}:\n            ${leave}\n        return h(lang, *args, **kw)\n    return wrapper\n`,
  "a.py": "import flask\nfrom common import *\n\n@app.route('/<lang>/x')\n@known\ndef x(lang):\n    cursor.execute('SELECT 1 FROM t_%s' % lang)\n    return ''\n",
})
const P: C[] = [
  ["decorator", deco("lang not in LANGS"), deco("not lang")],
  ["plain name", py("from pathlib import Path\ndef plain(n):\n    return n not in ('', '..') and Path(n).name == n\n", "if not plain(v):\n    raise ValueError(v)\nopen('/d/' + v)"), py("from pathlib import Path\ndef plain(n):\n    return n not in ('', '..')\n", "if not plain(v):\n    raise ValueError(v)\nopen('/d/' + v)")],
  ["plain name in loop", py("from pathlib import Path\ndef plain(n):\n    return n not in ('', '..') and Path(n).name == n\n", "files = request.get_json()\nfor n, c in files.items():\n    if not plain(n):\n        raise ValueError(n)\n    open('/d/' + n)"), py("", "files = request.get_json()\nfor n, c in files.items():\n    open('/d/' + n)")],
  ["enum raise", py("KINDS = ('s3', 'gcs')\ndef check(d):\n    kind = d.get('kind')\n    if kind is not None and kind not in KINDS:\n        raise ValueError(kind)\n", "d = request.get_json()\ncheck(d)\ncursor.execute('CREATE SECRET (TYPE %s)' % d['kind'])"), py("KINDS = ('s3', 'gcs')\ndef check(d):\n    kind = d.get('kind')\n    if kind is None:\n        raise ValueError(kind)\n", "d = request.get_json()\ncheck(d)\ncursor.execute('CREATE SECRET (TYPE %s)' % d['kind'])")],
  ["table exists", py("def quoted(n):\n    return '\"' + n.replace('\"', '\"\"') + '\"'\n", "cursor.execute(f'SELECT * FROM {quoted(v)}')"), py("def quoted(n):\n    return '\"' + n + '\"'\n", "cursor.execute(f'SELECT * FROM {quoted(v)}')")],
  ["quote value", py("def q(n):\n    return \"'\" + str(n).replace(\"'\", \"''\") + \"'\"\n", "cursor.execute(f\"SET a = [{', '.join(q(p) for p in [v])}]\")"), py("def q(n):\n    return \"'\" + str(n) + \"'\"\n", "cursor.execute(f\"SET a = [{', '.join(q(p) for p in [v])}]\")")],
]
const ctl = (defs: string, body: string) => ({ "a.php": `<?php\nuse Illuminate\\Http\\Request;\nclass AController extends Controller {\n  public function show(Request $request) {\n    ${body}\n  }\n${defs}\n}\n` })
const php = (defs: string, body: string) => ({ "a.php": `<?php\n${defs}\n$v = $_GET['v'];\n${body}\n` })
const vetted = (name: string, h: string) => `  private function ${name}(?string $url): bool {\n    if (! $url) {\n      return false;\n    }\n    return ${h};\n  }`
const onRecord = (which: string) => `  private function redirectUriAllowed(Client $client, string $uri): bool {\n    return $client->redirectUris()->where('type', 'logout')${which}->exists();\n  }`
const away = "$u = $request->input('u');\n if ($u && $this->redirectUriAllowed($c, $u)) {\n return redirect()->away($u);\n }"
const H: C[] = [
  ["uri allowed", ctl("  private function redirectUriAllowed(Client $client, string $uri): bool {\n    foreach ($client->redirect_uris as $a) {\n      if ($a === $uri) { return true; }\n    }\n    return false;\n  }", "$u = $request->input('u');\n if ($u && $this->redirectUriAllowed($c, $u)) {\n $t = $u;\n } else {\n $t = route('login');\n }\n return redirect()->away($t);"), ctl("", "$u = $request->input('u');\n if ($u) {\n $t = $u;\n } else {\n $t = route('login');\n }\n return redirect()->away($t);")],
  ["safe redirect", ctl(vetted("isSafeRedirect", "parse_url(url($url), PHP_URL_HOST) === request()->getHost()"), "return $this->isSafeRedirect($request->_r)\n ? redirect($request->_r)->with('a')\n : back();"), ctl(vetted("hasTarget", "strlen($url) > 3"), "return $this->hasTarget($request->_r)\n ? redirect($request->_r)->with('a')\n : back();")],
  ["uri on record", ctl(onRecord("->where('uri', $uri)"), away), ctl(onRecord(""), away)],
  ["regex host rule", ctl("", "$request->validate(['u' => 'required|url|regex:#^https://api\\.unsplash\\.com/photos/#']);\n $l = $request->input('u');\n return Http::withHeaders(['a' => 'b'])->get($l, ['c' => 1]);"), ctl("", "$request->validate(['u' => 'required|url|regex:#^https://#']);\n $l = $request->input('u');\n return Http::withHeaders(['a' => 'b'])->get($l, ['c' => 1]);")],
  ["strpos root", php("", "$root = rtrim(realpath('/tmp/x'), '/').'/';\nforeach ((array) $_POST['files'] as $f) {\n $r = realpath($f);\n $n = $r ? str_replace('\\\\', '/', $r) : '';\n if (!$r || !is_file($r) || strpos($n, $root) !== 0) {\n throw new \\RuntimeException('x');\n }\n unlink($r);\n}"), php("", "$root = rtrim(realpath('/tmp/x'), '/').'/';\nforeach ((array) $_POST['files'] as $f) {\n $r = realpath($f);\n if (!$r || !is_file($r)) {\n throw new \\RuntimeException('x');\n }\n unlink($r);\n}")],
  ["subpage", php("function sub() {\n if (!empty($_GET['p'])) {\n $i = substr($_GET['p'], 3);\n if (!empty($i) && is_sub($i)) { return $i; }\n }\n return false;\n}\nfunction is_sub($i) {\n $s = ['config' => 1, 'log' => 1];\n return !empty($s[$i]);\n}", "echo '<a href=\"' . sub() . '\">';"), php("function sub() {\n if (!empty($_GET['p'])) {\n $i = substr($_GET['p'], 3);\n if (!empty($i)) { return $i; }\n }\n return false;\n}", "echo '<a href=\"' . sub() . '\">';")],
  ["own prepare", php("class Db { private $pdo; function prepare($p) { return $this->pdo->quote($p); } }\nfunction database() { return new Db(); }\nfunction prepare($p) { return database()->prepare((string) $p); }", "$q = '`a` LIKE ' . prepare('%'.$v.'%');\nmysqli_query($c, 'SELECT * FROM t WHERE ' . $q);"), php("function prepare($p) { return trim((string) $p); }", "$q = '`a` LIKE ' . prepare('%'.$v.'%');\nmysqli_query($c, 'SELECT * FROM t WHERE ' . $q);")],
  ["sql + bindings", ctl("", "$s = $request->query('q');\n User::query()->whereRaw(...like_sql('name', $s));"), ctl("", "$s = $request->query('q');\n User::query()->whereRaw('name = ' . $s);")],
]
H.find(([n]) => n === "sql + bindings")![1]["b.php"] = "<?php\nfunction like_sql(string $c, string $value): array {\n  $value = str_replace(['%'], ['!%'], $value);\n  return [\n    $c . \" like ? escape '!'\",\n    [$value . '%'],\n  ];\n}\n"
describe.each([["js", J], ["py", P], ["php", H]] as const)("%s: a check in a function of its own", (l, cases) => {
  it.each(cases.map(([name, good, bad]) => ({ name, good, bad })))("$name", async ({ good, bad }) => {
    expect(await run(l, good)).toBe("")
    expect(await run(l, bad)).not.toBe("")
  })
})

describe("a check that looks like one and lets it through", () => {
  const Q = "const NAMES = new Set(['a', 'b'])"
  const keys = "const keys = Object.keys(v)\n db.prepare(`INSERT INTO t (${keys.join(', ')}) VALUES (1)`).run()"
  it.each<[string, keyof typeof engines, Record<string, string>]>([
    ["the path was never resolved", "js", js("function rf(d, p) {\n const f = d + '/' + p\n if (!f.startsWith(d + path.sep)) return null\n return f\n}", "const f = rf(ROOT, v)\n fs.createReadStream(f)")],
    ["the pieces were glued, not resolved", "js", js("function rf(d, p) {\n const f = [d, p].join('/')\n if (!f.startsWith(d + path.sep)) return null\n return f\n}", "const f = rf(ROOT, v)\n fs.createReadStream(f)")],
    ["the wrong keys are let through", "js", js(Q, `if (Object.keys(v).some((k) => NAMES.has(k))) return res.end()\n ${keys}`)],
    ["the names are known, the values are not", "js", js(Q, "if (!Object.keys(v).every((k) => NAMES.has(k))) return res.end()\n db.prepare(`INSERT INTO t VALUES ('${v.a}')`).run()")],
    ["doubled, but not between quotes", "js", js("const q = (n) => String(n).replace(/\"/g, '\"\"')", "client.query(`SELECT ${q(v)} FROM t`)")],
    ["doubled quotes of a text in MySQL", "js", js("const mysql = require('mysql')\nconst q = (n) => `'${String(n).replace(/'/g, \"''\")}'`", "client.query(`SELECT ${q(v)} FROM t`)")],
    ["only one of the two slashes", "js", js("function ok(x) {\n if (!x.startsWith('/')) return null\n return /^\\/\\d/.test(x) ? null : x\n}", "res.redirect(ok(v))")],
    ["another field was checked", "py", py("KINDS = ('s3', 'gcs')\ndef check(d):\n    kind = d.get('kind')\n    if kind not in KINDS:\n        raise ValueError(kind)\n", "d = request.get_json()\ncheck(d)\ncursor.execute('CREATE SECRET (TYPE %s)' % d['name'])")],
    ["checked, then another object", "py", py("KINDS = ('s3', 'gcs')\ndef check(d):\n    kind = d.get('kind')\n    if kind not in KINDS:\n        raise ValueError(kind)\n", "d = request.get_json()\ncheck(d)\nd = request.get_json()\ncursor.execute('CREATE SECRET (TYPE %s)' % d['kind'])")],
    ["doubled, but not between quotes", "py", py("def quoted(n):\n    return n.replace('\"', '\"\"')\n", "cursor.execute(f'SELECT * FROM {quoted(v)}')")],
    ["the decorator calls the handler either way", "py", { "a.py": deco("lang not in LANGS")["a.py"]!.replace("return flask.redirect('/en')", "flask.g.odd = True") }],
    ["a yes for the ones that differ", "php", ctl("  private function redirectUriAllowed(Client $client, string $uri): bool {\n    foreach ($client->redirect_uris as $a) {\n      if ($a !== $uri) { return true; }\n    }\n    return false;\n  }", "$u = $request->input('u');\n if ($this->redirectUriAllowed($c, $u)) {\n $t = $u;\n } else {\n $t = route('login');\n }\n return redirect()->away($t);")],
    ["a map the request filled", "php", php("function is_sub($i) {\n $s = $_POST['all'];\n return !empty($s[$i]);\n}", "if (is_sub($v)) { echo '<b>' . $v; }")],
  ])("%s", async (_, l, files) => {
    expect(await run(l, files)).not.toBe("")
  })
})

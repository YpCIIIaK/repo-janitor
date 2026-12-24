import { describe, expect, it } from "vitest"
import { addonScanners } from "../../src/index.js"
import type { ScanContext } from "../../src/types.js"

/** The ways data is handed on inside a program: each engine must follow all of them. */
async function rules(id: string, files: Record<string, string>): Promise<string[]> {
  const ctx = {
    root: "/", files: Object.keys(files), readFile: async (f: string) => files[f] ?? null, fileSize: async (f: string) => files[f]?.length ?? 0,
    git: { blameAgeDays: async () => 0 }, log: () => {},
  } as unknown as ScanContext
  return (await addonScanners.find((s) => s.id === id)!.run(ctx)).filter((i) => i.confidence !== "low").map((i) => i.rule!)
}
const missed = async (forms: Record<string, string>, run: (body: string) => Promise<string[]>) => {
  const out: string[] = []
  for (const [name, body] of Object.entries(forms)) if (!(await run(body)).length) out.push(name)
  return out
}

describe("js-taint — ways of handing data on", () => {
  const run = (body: string) => rules("js-taint", {
    "a.ts": `import fs from 'fs'\nimport path from 'path'\nimport express from 'express'\nconst app = express()\nclass A { constructor(a) { this.a = a } get() { return this.a } set(v) { this.a = v } }\nclass B { static sget(a) { return a } }\napp.get('/a', async (req, res) => {\n  const x = req.query.n\n  let y\n  ${body}\n  fs.readFileSync(y)\n})\n`,
  })
  it("follows them", async () => {
    expect(await missed({
      "outer variable set in a callback": "[x].forEach((i) => { y = i })", "stream chunks": "let d = ''; x.on('data', (c) => { d += x }); y = d", "Set": "y = [...new Set([x])][0]",
      "literal.concat": "y = '/a/'.concat(x)", "await": "y = await Promise.resolve(x)", "Promise.all": "const [q] = await Promise.all([x]); y = q", "new Promise": "y = await new Promise((r) => r(x))",
      "try": "try { y = x } catch { y = '' }", "switch": "switch (1) { case 1: y = x; break; default: y = 'a' }", "constructor": "y = new A(x).a", "getter": "const k = new A(x); y = k.get()", "setter": "const k = new A(''); k.set(x); y = k.get()",
      "static": "y = B.sget(x)", "call": "function f(a) { return a } y = f.call(null, x)", "apply": "function f(a) { return a } y = f.apply(null, [x])", "fromEntries": "y = Object.fromEntries([['a', x]]).a", "nested object": "const o = { a: { b: x } }; y = o.a.b",
    }, run)).toEqual([])
  })
  it("keeps the other fields of a nested object clean", async () => {
    expect(await run("const o = { a: { b: x, c: '/etc/motd' }, d: 'k' }; y = o.a.c")).toEqual([])
    expect(await run("const k = new A({ p: x, q: 'k' }); y = k.a.q")).toEqual([])
    expect(await run("try { y = x } catch { return }\n  y = 'k'")).toEqual([])
  })
})

describe("py-taint — ways of handing data on", () => {
  const run = (body: string) => rules("py-taint", {
    "a.py": `import os, asyncio, functools\nfrom threading import Thread\nfrom flask import Flask, request\napp = Flask(__name__)\ndef g(a):\n  return a\ndef rd(a):\n  open(a)\n@app.route('/a')\ndef h():\n  x = request.args.get('n')\n${body.split("\n").map((l) => `  ${l}`).join("\n")}\n  return open(y).read()\n`,
  })
  it("follows them", async () => {
    expect(await missed({
      realpath: "y = os.path.realpath(os.path.join('/a', x))", "list append": "l = []\nl.append(x)\ny = l[0]", "dict update": "d = {}\nd.update(a=x)\ny = d['a']", setdefault: "d = {}\ny = d.setdefault('a', x)",
      try: "try:\n  y = x\nexcept Exception:\n  y = ''", lambda: "f = lambda a: a\ny = f(x)", to_thread: "y = asyncio.run(asyncio.to_thread(os.path.join, '/a', x))", "**": "y = g(**{'a': x})", "os.sep.join": "y = os.sep.join(['a', x])",
      partial: "y = functools.partial(g, x)", thread: "y = 'k'\nThread(target=rd, args=(x,)).start()", format_map: "y = '{a}'.format_map({'a': x})",
    }, run)).toEqual([])
  })
  it("knows the project's own containment check by its body", async () => {
    const lib = (check: string) => ({
      "u.py": `import os\ndef inside_dir(base, p):\n  ${check}\n`,
      "a.py": "import os\nfrom flask import Flask, request\nfrom u import inside_dir\napp = Flask(__name__)\n@app.route('/a')\ndef h():\n  p = os.path.realpath(os.path.join('/a', request.args.get('n')))\n  if not inside_dir('/a', p):\n    return ''\n  return open(p).read()\n",
    })
    expect(await rules("py-taint", lib("return os.path.commonpath([base, p]) == base"))).toEqual([])
    expect(await rules("py-taint", lib("return len(p) > len(base)"))).toEqual(["py-taint-path-traversal"])
  })
})

describe("php-taint — ways of handing data on", () => {
  const run = (body: string) => rules("php-taint", {
    "a.php": `<?php\nfunction f($a) { return $a; }\nfunction r($a, &$b) { $b = $a; }\nfunction two($a, $b) { return ['one' => $a, 'two' => $b]; }\nfunction hook($d) { return $d; }\n$x = $_GET['n'];\n${body}\nreadfile($y);\n`,
  })
  it("follows them", async () => {
    expect(await missed({
      list: "list($y, $z) = explode('/', $x);", "keyed list": "['a' => $y] = ['a' => $x];", "??=": "$y ??= $x;", array_push: "$l = []; array_push($l, $x); $y = $l[0];", preg_match: "preg_match('/a(.*)/', $x, $m); $y = $m[1];", "named group": "preg_match('/a(?<p>.*)/', $x, $m); $y = $m['p'];",
      preg_split: "$y = preg_split('/a/', $x)[0];", closure: "$g = function ($a) { return $a; }; $y = $g($x);", use: "$g = function () use ($x) { return $x; }; $y = $g();", arrow: "$g = fn($a) => $a; $y = $g($x);", call_user_func: "$y = call_user_func('f', $x);", call_user_func_array: "$y = call_user_func_array('f', [$x]);",
      "by reference": "r($x, $y);", compact: "$z = compact('x'); $y = $z['x'];", extract: "extract(['y' => $x]);", parse_str: "parse_str($x, $o); $y = $o['a'];", "element of a result": "$y = two($x, 'k')['one'];", "through a hook": "list($y, $z) = hook([$x, 'k']);",
    }, run)).toEqual([])
  })
  it("keeps the other elements of an array clean", async () => {
    expect(await run("$y = two($x, 'k')['two'];")).toEqual([])
    expect(await run("list($z, $y) = hook([$x, 'k']);")).toEqual([])
    expect(await run("$o = ['a' => ['b' => $x, 'c' => 'k']]; $y = $o['a']['c'];")).toEqual([])
    expect(await run("preg_match('/^(\\d+)-(.*)$/', $x, $m); $y = $m[1];")).toEqual([])
    expect(await run("foreach (['a' => $x] as $y => $v) {}")).toEqual([])
  })
})

describe("php-taint — data kept in objects", () => {
  const run = (body: string) => rules("php-taint", {
    "a.php": `<?php\nclass K { public $a; private $b = 'k'; function __construct($a = '') { $this->a = $a; } function getA() { return $this->a; } function getB() { return $this->b; } function setA($v) { $this->a = $v; return $this; } function show() { readfile($this->a); } function both() { $this->show(); } }\n$x = $_GET['n'];\n${body}\n`,
  })
  it("follows constructor, setter, getter, chain and method", async () => {
    expect(await missed({
      property: "$k = new K($x); readfile($k->a);", getter: "$k = new K($x); readfile($k->getA());", inline: "readfile((new K($x))->getA());", method: "$k = new K($x); $k->show();", "method through a method": "$k = new K($x); $k->both();",
      setter: "$k = new K(''); $k->setA($x); $k->show();", chain: "$k = new K(''); $k->setA($x)->show();", argument: "function t($k) { $k->show(); } t(new K($x));",
    }, run)).toEqual([])
  })
  it("another object of the class and another property stay clean", async () => {
    expect(await run("$k = new K($x); $j = new K('k'); $j->both();")).toEqual([])
    expect(await run("$k = new K($x); readfile($k->getB());")).toEqual([])
  })
})

describe("py-taint — dangerous calls by library", () => {
  const run = (kind: string, imports: string) => async (body: string) =>
    (await rules("py-taint", { "a.py": `${imports}\nfrom flask import Flask, request\napp = Flask(__name__)\n@app.route('/a')\ndef h():\n  x = request.args.get('n')\n${body.split("\n").map((l) => `  ${l}`).join("\n")}\n` })).filter((r) => r.includes(kind))
  it("outgoing requests", async () => {
    expect(await missed({
      "client by name": "zz = httpx.Client(timeout=3)\nzz.get(x)", "client in with": "with httpx.Client() as zz:\n  zz.get(x)", stream: "httpx.stream('GET', x)", base_url: "zz = httpx.Client(base_url=x)", socket: "socket.create_connection((x, 80))", clone: "git.Repo.clone_from(x, '/tmp/a')",
    }, run("ssrf", "import httpx, socket, git"))).toEqual([])
    expect(await run("ssrf", "import httpx")("zz = {}\nzz.get(x)")).toEqual([])
  })
  it("redirects by header", async () => {
    expect(await missed({ headers: "r = make_response('')\nr.headers['Location'] = x\nreturn r", dict: "return Response('', 302, {'Location': x})", keyword: "return redirect(location=x)" }, run("redirect", "from flask import redirect, Response, make_response"))).toEqual([])
    expect(await run("redirect", "from flask import make_response")("r = make_response('')\nr.headers['X-Name'] = x\nreturn r")).toEqual([])
  })
  it("commands", async () => {
    expect(await missed({ split: "subprocess.run(x.split())", ssh: "zz = paramiko.SSHClient()\nzz.exec_command(x)" }, run("cmdi", "import subprocess, paramiko"))).toEqual([])
  })
  it("an address the model's validator pins to a host is clean", async () => {
    const app = (check: string) => rules("py-taint", { "a.py": `import httpx\nfrom urllib.parse import urlsplit\nfrom fastapi import APIRouter\nfrom pydantic import BaseModel, model_validator\nrouter = APIRouter()\nclass Imp(BaseModel):\n    url: str\n\n    @model_validator(mode="after")\n    def only(self):\n        p = urlsplit(self.url)\n        if ${check}:\n            raise ValueError("no")\n        return self\n\n@router.post("/a")\nasync def a(body: Imp):\n    return httpx.get(body.url)\n` })
    expect(await app(`p.netloc not in {"github.com"}`)).toEqual([])
    expect((await app(`p.scheme != "https"`)).join()).toContain("ssrf")
  })
})

describe("js-taint — dangerous calls by library", () => {
  const run = (kind: string, imports: string) => async (body: string) =>
    (await rules("js-taint", { "a.ts": `${imports}\nimport express from 'express'\nconst app = express()\napp.get('/a', async (req, res) => {\n  const x = req.query.n\n  ${body}\n})\n` })).filter((r) => r.includes(kind))
  it("outgoing requests", async () => {
    expect(await missed({ create: "const zz = axios.create({}); await zz.get(x)", baseURL: "const zz = axios.create({ baseURL: x })", socket: "new WebSocket(x)", net: "net.connect(80, x)", "net host": "net.connect({ host: x })", Request: "await fetch(new Request(x))" }, run("ssrf", "import axios from 'axios'\nimport net from 'net'\nimport WebSocket from 'ws'"))).toEqual([])
    expect(await run("ssrf", "")("const zz = new Map(); zz.get(x)")).toEqual([])
  })
  it("code, commands, SQL and redirects", async () => {
    expect(await missed({ "new Function()()": "new Function(x)()", import: "await import(x)", "template()()": "_.template(x)()" }, run("code", "import _ from 'lodash'"))).toEqual([])
    expect(await missed({ "sh -c": "cp.spawn('sh', ['-c', x])" }, run("cmdi", "import cp from 'child_process'"))).toEqual([])
    expect(await missed({ text: "await pool.query({ text: 'SELECT * FROM a WHERE b=' + x })" }, run("sqli", ""))).toEqual([])
    expect(await run("sqli", "")("await pool.query({ text: 'SELECT * FROM a WHERE b=$1', values: [x] })")).toEqual([])
    expect(await missed({ location: "res.location(x)", Response: "return new Response(null, { status: 302, headers: { Location: x } })" }, run("redirect", ""))).toEqual([])
  })
})

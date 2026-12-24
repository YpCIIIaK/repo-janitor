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

describe("py-taint — Django class views", () => {
  const run = (base: string, method: string, body: string) => rules("py-taint", { "a.py": `from django.views.generic import ${base}\nclass C(${base}):\n  def ${method}(self):\n    ${body}\n` })
  it("redirect to what the method returns or puts in self.url", async () => {
    expect((await run("RedirectView", "get_redirect_url", "return self.request.GET.get('next')")).join()).toContain("redirect")
    expect((await run("RedirectView", "get_redirect_url", "self.url = self.request.GET.get('next')")).join()).toContain("redirect")
    expect((await run("FormView", "get_success_url", "return self.request.GET.get('next')")).join()).toContain("redirect")
    expect(await run("FormView", "get_success_url", "return '/items/' + self.request.GET.get('id')")).toEqual([])
    expect(await run("FormView", "get_title", "return self.request.GET.get('next')")).toEqual([])
  })
})

describe("js-taint — data a framework hands in", () => {
  const X = "execSync('ls ' + x)"
  const run = (file: string) => async (src: string) => (await rules("js-taint", { [file]: `import { execSync } from 'child_process'\n${src}` })).filter((r) => r.includes("cmdi"))
  it("by the place of the function, not the names of its parameters", async () => {
    expect(await missed({
      "odd names": `import express from 'express'\nconst app = express()\napp.post('/a', (q, s) => { const x = q.body.n; ${X} })`, elysia: `new Elysia().post('/a', ({ body: { x } }) => { ${X} })`,
      graphql: `const resolvers = { Mutation: { a: async (_, { x }) => { ${X} } } }`, onCall: `import * as functions from 'firebase-functions'\nexport const f = functions.https.onCall((data, context) => { const x = data.x; ${X} })`,
      "bare node": `import http from 'http'\nhttp.createServer((req, res) => { let b = ''; req.on('data', (c) => { b += c }); req.on('end', () => { const x = JSON.parse(b).x; ${X} }) })`,
      "for await": `import http from 'http'\nhttp.createServer(async (req, res) => { let x = ''; for await (const c of req) x += c; ${X} })`,
      meteor: `import { Meteor } from 'meteor/meteor'\nMeteor.methods({ 'a.run'(x) { ${X} } })`,
    }, run("a.ts"))).toEqual([])
    expect(await missed({ params: `export async function GET(request: Request, { params }: { params: { x: string } }) { const x = params.x; ${X} }` }, run("app/a/[x]/route.ts"))).toEqual([])
    expect(await missed({ load: `export async function load({ url }) { const x = url.searchParams.get('x'); ${X} }`, actions: `export const actions = { default: async ({ request }) => { const d = await request.formData(); const x = d.get('x'); ${X} } }` }, run("src/routes/a/+page.server.ts"))).toEqual([])
    expect((await rules("js-taint", { "app/actions.ts": `'use server'\nimport { execSync } from 'child_process'\nexport async function act(x: string) { ${X} }` })).join()).toContain("cmdi")
  })
  it("an answer to our own request is not a request", async () => {
    expect(await run("a.ts")(`api.get('/a', (q, s) => { const x = q.body.n; ${X} })`)).toEqual([])
    expect(await run("a.ts")(`$.get('/a', (data) => { const x = data.n; ${X} })`)).toEqual([])
    expect(await run("a.ts")(`export async function act(x: number) { ${X} }`)).toEqual([])
  })
})

describe("py-taint — data a framework hands in", () => {
  const S = "os.system('ls ' + x)"
  const run = async (src: string) => (await rules("py-taint", { "a.py": `import os\n${src}\n` })).filter((r) => r.includes("cmdi"))
  it("in parameters, forms and messages", async () => {
    expect(await missed({
      "flask kwargs": `from flask import Flask\n@app.route('/a/<x>')\ndef a(**kw):\n  x = kw['x']\n  ${S}`, add_url_rule: `from flask import Flask\ndef a(x):\n  ${S}\napp.add_url_rule('/a/<x>', view_func=a)`,
      wtf: `from flask_wtf import FlaskForm\ndef a():\n  form = F()\n  x = form.x.data\n  ${S}`, "django url": `from django.urls import path\ndef a(request, x):\n  ${S}\nurlpatterns = [path('a/<str:x>', a)]`,
      "self.kwargs": `from django.views import View\nclass A(View):\n  def get(self, request, *args, **kwargs):\n    x = self.kwargs['x']\n    ${S}`, cleaned_data: `from django import forms\ndef a(request):\n  form = F(request.POST)\n  x = form.cleaned_data['x']\n  ${S}`,
      ninja: `from ninja import NinjaAPI\n@api.get('/a')\ndef a(request, x: str):\n  ${S}`, websocket: `from fastapi import WebSocket\n@app.websocket('/a')\nasync def a(ws: WebSocket):\n  x = await ws.receive_text()\n  ${S}`,
      depends: `from fastapi import FastAPI, Depends\ndef p(x: str):\n  return x\n@app.get('/a')\ndef a(x = Depends(p)):\n  ${S}`, falcon: `import falcon\nclass A:\n  def on_post(self, req, resp):\n    x = req.media['x']\n    ${S}`,
      cherrypy: `import cherrypy\nclass A:\n  @cherrypy.expose\n  def a(self, x):\n    ${S}`, odoo: `from odoo import http\nclass A(http.Controller):\n  @http.route('/a', auth='public')\n  def a(self, **kw):\n    x = kw.get('x')\n    ${S}`, frappe: `import frappe\n@frappe.whitelist()\ndef a(x):\n  ${S}`,
      lambda: `def lambda_handler(event, context):\n  x = event['queryStringParameters']['x']\n  ${S}`, socketio: `from flask_socketio import SocketIO\n@socketio.on('run')\ndef run(data):\n  x = data['x']\n  ${S}`, gradio: `import gradio as gr\ndef go(x):\n  ${S}\ngr.Interface(fn=go, inputs='text', outputs='text')`,
      streamlit: `import streamlit as st\nx = st.text_input('a')\n${S}`, telegram: `from telegram.ext import CommandHandler\nasync def run(update, context):\n  x = ' '.join(context.args)\n  ${S}`, socket: `import socket\ns = socket.socket()\nc, a = s.accept()\nx = c.recv(1024).decode()\n${S}`,
    }, run)).toEqual([])
  })
  it("a number, a slug, a database key and a client's own socket are not", async () => {
    expect(await run(`from django.urls import path\ndef a(request, x):\n  ${S}\nurlpatterns = [path('a/<int:x>', a)]`)).toEqual([])
    expect(await run(`from django import forms\nclass F(forms.Form):\n  n = forms.IntegerField()\ndef a(request):\n  form = F(request.POST)\n  x = form.cleaned_data['n']\n  ${S}`)).toEqual([])
    expect(await run(`import socket\ns = socket.socket()\ns.connect(('h', 1))\nx = s.recv(1024).decode()\n${S}`)).toEqual([])
    expect(await run(`def lambda_handler(event, context):\n  x = event['Records'][0]['s3']\n  y = event['queryStringParameters']\n  ${S}`)).toEqual([])
  })
})

describe("Location without a redirect", () => {
  it("201 Created is not one", async () => {
    const js = (code: number) => rules("js-taint", { "a.ts": `import http from 'http'\nhttp.createServer((req, res) => { const x = new URL(req.url, 'http://a').searchParams.get('x'); res.writeHead(${code}, { Location: x }) })` })
    expect(await js(201)).toEqual([])
    expect((await js(302)).join()).toContain("redirect")
    const py = (code: number) => rules("py-taint", { "a.py": `from flask import Response, request\n@app.route('/a')\ndef a():\n  return Response('', status=${code}, headers={'Location': request.args.get('x')})\n` })
    expect(await py(201)).toEqual([])
    expect((await py(302)).join()).toContain("redirect")
  })
  it("a store of the project's own called fs is not the file system", async () => {
    const run = (decl: string) => rules("js-taint", { "a.ts": `import express from 'express'\n${decl}\nconst app = express()\napp.get('/a', (req, res) => { fs.rmSync(req.query.n) })` })
    expect(await run("const fs = teamSpace(actor)")).toEqual([])
    expect((await run("const fs = require('fs')")).join()).toContain("path-traversal")
  })
})

describe("php-taint — data a framework hands in", () => {
  const X = "system('ls ' . $x);"
  const run = async (src: string) => (await rules("php-taint", { "app/a.php": `<?php\n${src}\n` })).filter((r) => r.includes("cmdi"))
  const laravel = (body: string) => `use Illuminate\\Http\\Request; class C { function a(Request $request) { ${body} ${X} } }`
  it("arguments, helpers and properties", async () => {
    expect(await missed({
      validate: laravel("$d = $request->validate(['a' => 'required|string']); $x = $d['a'];"), property: laravel("$x = $request->a;"),
      validated: `use App\\Http\\Requests\\StoreThing; class StoreThing { function rules() { return ['a' => 'required']; } } class C { function a(StoreThing $request) { $x = $request->validated()['a']; ${X} } }`,
      "route closure": `Route::get('/a/{x}', function ($x) { ${X} });`, "slim args": `$app->get('/a/{x}', function ($request, $response, $args) { $x = $args['x']; ${X} });`,
      livewire: `use Livewire\\Component; class C extends Component { public $x = ''; function save() { $x = $this->x; ${X} } }`, codeigniter: `class C extends CI_Controller { public function a($x) { ${X} } }`,
      "cakephp 2": `class C extends AppController { function a() { $x = $this->request->data['a']; ${X} } }`, prestashop: `$x = Tools::getValue('a'); ${X}`, laminas: `class C { function aAction() { $x = $this->params()->fromQuery('a'); ${X} } }`,
      "WP_REST_Request": `function cb(WP_REST_Request $request) { $x = $request['a']; ${X} }`, drupal: `class C { function submitForm(array &$form, $form_state) { $x = $form_state->getValue('a'); ${X} } }`, moodle: `$x = required_param('a', PARAM_RAW); ${X}`,
    }, run)).toEqual([])
  })
  it("a typed rule, a locked property, a typed parameter and a private method are not", async () => {
    expect(await run(laravel("$d = $request->validate(['a' => 'required|integer']); $x = $d['a'];"))).toEqual([])
    expect(await run(`use Livewire\\Component; class C extends Component { #[Locked] public $x = ''; function save() { $x = $this->x; ${X} } }`)).toEqual([])
    expect(await run(`$x = required_param('a', PARAM_INT); ${X}`)).toEqual([])
    expect(await run(`class C extends CI_Controller { private function a($x) { ${X} } }`)).toEqual([])
    expect(await run(`Route::get('/a/{x}', function (int $x) { ${X} });`)).toEqual([])
  })
})

describe("py-taint — values that cannot carry text", () => {
  const S = "os.system('ls ' + x)"
  const run = async (src: string) => (await rules("py-taint", { "a.py": `import os, re\n${src}\n` }))
  const flask = (body: string) => run(`from flask import request\n@app.route('/a')\ndef a():\n${body.split("\n").map((l) => `  ${l}`).join("\n")}`)
  it("a group of an anchored pattern", async () => {
    expect(await flask(`m = re.search(r'^(rs\\d+)$', request.form['a'])\nx = m.group(1)\n${S}`)).toEqual([])
    expect((await flask(`m = re.search(r'^(.*)$', request.form['a'])\nx = m.group(1)\n${S}`)).join()).toContain("cmdi")
    expect((await flask(`m = re.search(r'(rs\\d+)', request.form['a'])\nx = m.string\n${S}`)).join()).toContain("cmdi")
  })
  it("the keys of a dict written in the code", async () => {
    const sql = (it: string) => flask(`u = {}\nu['email'] = request.form['a']\nc = ', '.join(f"{k} = ?" for k in ${it})\ncursor.execute(f"UPDATE t SET {c} WHERE id = 1")`)
    expect(await sql("u")).toEqual([])
    expect(await sql("u.keys()")).toEqual([])
    expect((await sql("u.values()")).join()).toContain("sqli")
    expect((await sql("request.form")).join()).toContain("sqli")
  })
  it("a number field of a model", async () => {
    const app = (type: string) => run(`from fastapi import FastAPI\nfrom pydantic import BaseModel\napp = FastAPI()\nclass M(BaseModel):\n  a: ${type}\n@app.post('/a')\ndef a(m: M):\n  x = f"{m.a}"\n  ${S}`)
    expect(await app("int")).toEqual([])
    expect((await app("str")).join()).toContain("cmdi")
  })
  it("a store called s, a language model's engine", async () => {
    expect(await run(`from fastapi import FastAPI\napp = FastAPI()\n@app.get('/a/{x}')\ndef a(x: str):\n  s = store()\n  return s.get(x)`)).toEqual([])
    expect(await flask("p = f'ask {request.form[\"a\"]}'\nreturn_ = query_engine.query(p)")).toEqual([])
  })
})

describe("php-taint — redirects and fixed lists", () => {
  const run = (body: string) => rules("php-taint", { "a.php": `<?php\n$x = $_GET['a'];\n${body}\n` })
  it("a path of our own in front keeps the visitor on the site", async () => {
    expect(await run("header('Location: /items/' . $x);")).toEqual([])
    expect(await run("redirect('items/view/' . $x);")).toEqual([])
    expect((await run("redirect($x);")).join()).toContain("redirect")
    expect((await run("redirect('/' . $x);")).join()).toContain("redirect")
  })
  it("array_search in a fixed list pins the value", async () => {
    expect(await run("if (is_numeric(array_search($x, ['a', 'b'], true))) { system($x); }")).toEqual([])
    expect(await run("if (array_search($x, ['a', 'b'], true) !== false) { system($x); }")).toEqual([])
  })
  it("one shared reader called from many pages is one finding", async () => {
    const files = (n: number) => ({ "lib.php": "<?php\nfunction show() { $f = $_GET['f']; load($f); }\nfunction load($f) { readfile($f); }", ...Object.fromEntries(Array.from({ length: n }, (_, i) => [`p${i}.php`, "<?php\n$f = $_GET['f'];\nload($f);"])) })
    expect((await rules("php-taint", files(3))).length).toBe(4)
    expect((await rules("php-taint", files(12))).length).toBeLessThanOrEqual(3)
    // Each page builds its own query for a shared wrapper: each is a hole of its own.
    const pages = { "db.php": "<?php\nfunction run($sql) { return mysqli_query($GLOBALS['c'], $sql); }", ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`p${i}.php`, `<?php\nrun("SELECT * FROM t${i} WHERE a = '" . $_GET['f'] . "'");`])) }
    expect((await rules("php-taint", pages)).length).toBe(12)
  })
})

describe("what a condition proves about a value", () => {
  const js = async (body: string) => (await rules("js-taint", { "a.ts": `import express from 'express'\nimport { exec } from 'child_process'\nimport { z } from 'zod'\nconst app = express()\nconst SAFE = /^[a-z]+$/\nconst BAD = /[a-z]+/\napp.get('/a', async (req, res) => {\n  let value = req.query.name\n  ${body}\n})` })).join()
  const py = async (body: string) => (await rules("py-taint", { "a.py": `import os, re, requests\nfrom urllib.parse import urlparse\nfrom flask import Flask, request, abort\napp = Flask(__name__)\nSAFE = re.compile(r'^[a-z]+$')\n@app.route('/a')\ndef a():\n  value = request.args.get('name')\n${body.split("\n").map((l) => `  ${l}`).join("\n")}` })).join()
  const php = async (body: string) => (await rules("php-taint", { "a.php": `<?php\n$value = $_GET['name'];\n${body}` })).join()
  const J = "exec('ls ' + value)", P = "os.system('ls ' + value)", H = "system('ls ' . $value);"

  it.each([
    `if (value !== 'a' && value !== 'b') return; ${J}`,
    `if (!['a', 'b'].includes(value)) return; ${J}`,
    `if (!SAFE.test(value)) return; ${J}`,
    `if (/[^a-z]/.test(value)) return; ${J}`,
    `if (!validator.isInt(value)) return; ${J}`,
    `value === 'a' && ${J}`,
    `if (req.query.k !== 'a') return; exec('ls ' + req.query.k)`,
    `const { name } = z.object({ name: z.enum(['a', 'b']) }).parse(req.query); exec('ls ' + name)`,
    `for (const v of [value]) { if (!SAFE.test(v)) continue; exec('ls ' + v) }`,
    `const u = new URL(value); if (u.hostname !== 'api.x.com') return; await fetch(u)`,
  ])("JS: %s is fine", async (b) => { expect(await js(b)).toBe("") })
  it.each([
    `if (value === 'root') return; ${J}`,
    `if (value === 'a' || req.query.f) ${J}`,
    `if (value === 'a') { res.end() } ${J}`,
    `if (value !== 'a') { value = req.query.q } ${J}`,
    `if (!BAD.test(value)) return; ${J}`,
    `if (!/^a|b$/.test(value)) return; ${J}`,
    `if (!/^[a-z]+$/m.test(value)) return; ${J}`,
    `if (req.query.k !== 'a') return; exec('ls ' + req.query.j)`,
    `const { name } = z.object({ name: z.string(), n: z.number() }).parse(req.query); exec('ls ' + name)`,
    `const u = new URL(value); if (u.hostname === 'localhost') return; await fetch(u)`,
  ])("JS: %s is not", async (b) => { expect(await js(b)).toMatch(/cmdi|ssrf/) })
  it.each([
    `if value not in ('a', 'b'):\n  abort(400)\n${P}`,
    `if not SAFE.match(value):\n  return 'no'\n${P}`,
    `if not value.isdigit():\n  return 'no'\n${P}`,
    `y = value if value in ('a', 'b') else 'a'\nos.system('ls ' + y)`,
    `for v in [value]:\n  if v != 'a':\n    continue\n  os.system('ls ' + v)`,
    `if urlparse(value).hostname != 'api.x.com':\n  abort(400)\nrequests.get(value)`,
  ])("Python: %s is fine", async (b) => { expect(await py(b)).toBe("") })
  it.each([
    `if value == 'root':\n  abort(400)\n${P}`,
    `if value == 'a':\n  y = 1\n${P}`,
    `if not re.match(r'[a-z]+', value):\n  abort(400)\n${P}`,
    `if not re.match(r'^a.*$', value):\n  abort(400)\n${P}`,
  ])("Python: %s is not", async (b) => { expect(await py(b)).toContain("cmdi") })
  it.each([
    `$y = in_array($value, ['a', 'b']) ? $value : 'a'; system('ls ' . $y);`,
    `$allowed = ['a' => 1]; if (!isset($allowed[$value])) exit; ${H}`,
    `if (!preg_match('/^[a-z]+\\z/', $value)) exit; ${H}`,
    `if (strpos($value, '..') !== false) exit; readfile('/up/' . $value);`,
    `file_get_contents('https://api.x.com/' . $value);`,
  ])("PHP: %s is fine", async (b) => { expect(await php(b)).toBe("") })
  it.each([
    `$y = in_array($value, ['a']) ? 'a' : $value; system('ls ' . $y);`,
    `if (!isset($_GET[$value])) exit; ${H}`,
    `if (!preg_match('/^a|b$/', $value)) exit; ${H}`,
    `if (!preg_match('/^[a-z]+$/m', $value)) exit; ${H}`,
    `if (strpos($value, '..') !== false) exit; ${H}`,
    `if (strpos($value, '..') !== false) exit; readfile($value);`,
  ])("PHP: %s is not", async (b) => { expect(await php(b)).toMatch(/cmdi|path/) })
})

describe("php-taint — a check on the scheme is not a check on the site", () => {
  const php = async (body: string) => (await rules("php-taint", { "a.php": `<?php\n${body}\n` })).join()
  it.each([
    `$u = $_GET['url']; if (!preg_match('#^https?://#i', $u)) exit; echo file_get_contents($u);`,
    `$u = parse_url($_GET['b']); if (!in_array($u['scheme'], ['http', 'https'])) exit; $x = file_get_contents($u['scheme'] . '://' . $u['host'] . $u['path']);`,
    `$d = new DOMDocument; $d->load($_GET['u']);`,
    `$i = new Imagick($_GET['u']);`,
  ])("%s", async (b) => { expect(await php(b)).toMatch(/ssrf|path-traversal/) })
  it("a shell command line given to Symfony Process", async () => {
    expect(await php(`use Symfony\\Component\\Process\\Process;\nProcess::fromShellCommandline('ls ' . $_GET['c']);`)).toContain("cmdi")
  })
  it("a client that refuses private networks is a check", async () => {
    expect(await php(`use Symfony\\Component\\HttpClient\\NoPrivateNetworkHttpClient;\nclass F { function __construct($h) { $this->http = new NoPrivateNetworkHttpClient($h); }\n function go() { return $this->http->request('GET', $_GET['u']); } }`)).toBe("")
  })
  it("a pattern that names the site is a check", async () => {
    expect(await php(`$u = $_GET['url']; if (!preg_match('#^https://api\\.example\\.com/#', $u)) exit; echo file_get_contents($u);`)).toBe("")
  })
})

describe("py-taint — frameworks that hand data in without naming themselves", () => {
  const py = async (file: string, body: string) => (await rules("py-taint", { [file]: body })).join()
  it.each([
    ["web2py query field", "applications/a/controllers/default.py", "def f():\n    redirect(request.get_vars.next)\n"],
    ["web2py positional part", "applications/a/controllers/default.py", "import os\ndef f():\n    os.system('ls ' + request.args(0))\n"],
    ["Tornado handler with its base elsewhere", "a.py", "from .base import IPythonHandler\nclass L(IPythonHandler):\n    def get(self):\n        self.redirect(self.get_argument('next', default='/'))\n"],
    ["CherryPy redirect", "a.py", "import cherrypy\nclass R:\n    @cherrypy.expose\n    def go(self, url):\n        raise cherrypy.HTTPRedirect(url)\n"],
    ["Sanic redirect", "a.py", "from sanic import Sanic, response\napp = Sanic('a')\n@app.get('/a')\nasync def a(request):\n    return response.redirect(request.args.get('u'))\n"],
  ])("%s", async (_n, f, b) => { expect(await py(f, b)).toMatch(/redirect|cmdi/) })
  it("a request object of the project's own in a controllers folder is not web2py", async () => {
    expect(await py("app/controllers/a.py", "from app.models import request\ndef f():\n    redirect(request.vars.next)\n")).toBe("")
  })
})

describe("a redirect target put together from pieces: does our own text name the site?", () => {
  // JavaScript, PHP, Python; Q is the request value.
  const open = [["'/' + Q", "'/' . Q", "'/' + Q"], ["`/${Q}`", "\"/{Q}\"", "f'/{Q}'"], ["'//' + Q", "'//' . Q", "'//' + Q"], ["Q + '/x'", "Q . '/x'", "Q + '/x'"]]
  const fixed = [
    ["'/a/' + Q", "'/a/' . Q", "'/a/' + Q"], ["`/a/${Q}`", "\"/a/{Q}\"", "f'/a/{Q}'"], ["'/?x=' + Q", "'/?x=' . Q", "'/?x=' + Q"], ["'page?id=' + Q", "'index.php?id=' . Q", "'page?id=' + Q"],
    ["'https://x.com/' + Q", "'https://x.com/' . Q", "'https://x.com/' + Q"], ["'/' + Q.replace(/^\\/+/, '')", "'/' . ltrim(Q, '/')", "'/' + Q.lstrip('/')"], ["'/' + lang + '/' + Q", "'/' . $lang . '/' . Q", "'/' + lang + '/' + Q"],
  ]
  const seen = async ([j, p, y]: string[]) => {
    const J = j!.replaceAll("Q", "req.query.x"), P = p!.replaceAll("{Q}", "{$_GET['x']}").replaceAll("Q", "$_GET['x']"), Y = y!.replaceAll("{Q}", '{request.args.get("x")}').replaceAll("Q", "request.args.get('x')")
    const js = (b: string) => rules("js-taint", { "a.js": `const app = require('express')();\napp.get('/r', (req, res) => { ${b} })\n` })
    const php = (b: string) => rules("php-taint", { "a.php": `<?php\n${b}\n` })
    const py = (b: string) => rules("py-taint", { "a.py": `from flask import Flask, request, redirect\napp = Flask(__name__)\n@app.route('/r')\ndef f():\n    ${b}\n` })
    return (await Promise.all([js(`res.redirect(${J})`), js(`const u = ${J}; res.redirect(u)`), php(`header('Location: ' . ${P});`), php(`$u = ${P}; header("Location: $u");`), py(`return redirect(${Y})`), py(`u = ${Y}\n    return redirect(u)`)])).map((r) => r.filter((x) => x.endsWith("redirect")).length)
  }
  it.each(open)("%s leaves it open", async (...f) => { expect(await seen(f)).toEqual([1, 1, 1, 1, 1, 1]) })
  it.each(fixed)("%s fixes it", async (...f) => { expect(await seen(f)).toEqual([0, 0, 0, 0, 0, 0]) })
})

describe("php-taint — where in the page an escaped value lands", () => {
  const Q = "$_GET['q']"
  const php = async (src: string) => (await rules("php-taint", { "a.php": src })).join()
  it.each([
    `<a href="<?= strip_tags(${Q}) ?>">x</a>`,
    `<?php $a = 1; ?>\n<a class="b" href="<?= htmlspecialchars(${Q}) ?>">x</a>`,
    `<script>var a = <?= htmlspecialchars(${Q}) ?>;</script>`,
    `<div class="<?= $c ?>" data-x='<?= strip_tags(${Q}) ?>'>`,
    `<input value="<?= htmlspecialchars(${Q}, ENT_NOQUOTES) ?>">`,
    `<p><?= html_entity_decode(htmlspecialchars(${Q})) ?></p>`,
  ])("%s", async (s) => { expect(await php(s)).toContain("xss") })
  it.each([
    `<input value="<?= htmlspecialchars(${Q}) ?>">`,
    `<p class="<?= $c ?>"><?= strip_tags(${Q}) ?></p>`,
    `<a href="/x?<?= htmlspecialchars(${Q}) ?>">x</a>`,
    `<script src="a.js"></script>\n<b><?= htmlspecialchars(${Q}) ?></b>`,
  ])("%s is fine", async (s) => { expect(await php(s)).toBe("") })
})

describe("one shared line that builds the path is one finding", () => {
  const uses = (n: number, line: (i: number) => string) => Array.from({ length: n }, (_, i) => line(i)).join("\n  ")
  const js = (n: number) => rules("js-taint", {
    "p.js": "const path = require('path')\nfunction wikiPath(d) { return path.join('/data', d, 'wiki') }\nmodule.exports = { wikiPath }\n",
    "a.js": `const fs = require('fs'), path = require('path')\nconst { wikiPath } = require('./p')\napp.get('/x', (req, res) => {\n  const d = req.query.d\n  ${uses(n, (i) => `fs.readFile(path.join(wikiPath(d), 'f${i}'))`)}\n})\n`,
  })
  const py = (n: number) => rules("py-taint", {
    "p.py": "import os\ndef wiki_path(d):\n    return os.path.join('/data', d, 'wiki')\n",
    "a.py": `from flask import Flask, request\nfrom p import wiki_path\napp = Flask(__name__)\n@app.route('/x')\ndef x():\n    d = request.args.get('d')\n    ${uses(n, (i) => `  open(wiki_path(d) + '/f${i}')`.trim()).replaceAll("\n  ", "\n    ")}\n`,
  })
  it("many uses become one", async () => { expect((await js(9)).length).toBe(1); expect((await py(9)).length).toBe(1) })
  it("a few stay as they are", async () => { expect((await js(3)).length).toBe(3); expect((await py(3)).length).toBe(3) })
})

describe("js-taint — an address looked up and checked before connecting", () => {
  it("a pinned lookup is a check", async () => {
    expect(await rules("js-taint", { "a.js": "const { fetch: undiciFetch, Agent } = require('undici')\napp.get('/x', async (req, res) => {\n  const url = req.query.url\n  const dispatcher = new Agent({ connect: { lookup: pinnedLookup(url) } })\n  await undiciFetch(url, { dispatcher })\n})\n" })).toEqual([])
  })
})

describe("names that only look alike", () => {
  const php = async (b: string) => (await rules("php-taint", { "a.php": `<?php\n${b}\n` })).join()
  it("$_files is a local variable, $_FILES is the upload", async () => {
    expect(await php("$_files = get_included_files(); foreach ($_files as $f) echo $f;")).toBe("")
    expect(await php("$_post = load(); echo $_post['a'];")).toBe("")
    expect(await php("foreach ($_FILES as $f) echo $f['name'];")).toContain("xss")
  })
  it("taking out every < is enough between tags, not inside one", async () => {
    expect(await php(`$m = preg_replace('/\\</', '', $_GET['m']); echo '<p>' . $m . '</p>';`)).toBe("")
    expect(await php(`$m = preg_replace('/\\</', '', $_GET['m']); echo '<a title="' . $m . '">';`)).toContain("xss")
  })
  it("a function given as a parameter is not another file's function of that name", async () => {
    const other = "import requests\ndef is_admin(url):\n    return requests.get(url)\n"
    const gate = (def: string) => `from fastapi import Request\n${def}\n    def gate(request: Request):\n        s = request.headers.get('x-user')\n        return is_admin(s)\n    return gate\n`
    expect(await rules("py-taint", { "b.py": other, "a.py": gate("def install(app, is_admin):") })).toEqual([])
  })
})

describe("php-taint — who chose the name", () => {
  const php = async (b: string) => (await rules("php-taint", { "a.php": `<?php\n${b}\n` })).join()
  const Q = "$_POST['v']"
  it.each([
    `foreach (load_fields() as $f) $out[$f['col']] = ${Q}; foreach ($out as $k => $v) $db->query("UPDATE t SET $k = 1");`,
    `call_user_func([$this, 'run' . ucfirst(${Q})]);`,
    `$file = $request->file('zip'); copy($file['tmp_name'], '/tmp/x');`,
    `class S { static function sanitize_identifier($n) { return preg_match('/x/', $n) ? $n : ''; } } $c = S::sanitize_identifier($_POST['c']); $db->query("SELECT $c FROM t");`,
    `header('Location: ' . $_SERVER['HTTP_REFERER']);`,
    `function up($db, $data) { $set = implode(',', array_keys($data)); $db->query("UPDATE t SET $set"); } up($db, ['a' => ${Q}]);`,
    `function up($db, $data) { foreach ($data as $k => $v) $db->query("UPDATE t SET $k = 1"); } up($db, ['a' => ${Q}]);`,
    `const BAD = '/[^a-zA-Z0-9_]/'; function name($r) { if (preg_match(BAD, $r)) { throw new Exception('x'); } return $r; } $p = name(${Q}); $db->query("SELECT 1 FROM $p");`,
  ])("%s is fine", async (b) => { expect(await php(b)).toBe("") })
  it.each([
    `foreach ($_POST as $k => $v) $db->query("UPDATE t SET $k = 1");`,
    `$out[$_POST['k']] = 1; $out[$_POST['k']] = ${Q}; foreach ($out as $k => $v) $db->query("UPDATE t SET $k = 1");`,
    `foreach (load_fields() as $f) $out[$f['col']] = ${Q}; foreach ($out as $k => $v) $db->query("UPDATE t SET a = '$v'");`,
    `$out[] = ${Q}; $db->query("SELECT " . $out[0]);`,
    `call_user_func(${Q});`,
    `function up($db, $data) { $set = implode(',', array_keys($data)); $db->query("UPDATE t SET $set"); } up($db, $_POST);`,
    `function up($db, $data) { foreach ($data as $k => $v) $db->query("UPDATE t SET $k = 1"); } up($db, $_POST['row']);`,
    `function up($db, $data) { foreach ($data as $k => $v) $db->query("UPDATE t SET x = '$v'"); } up($db, ['a' => ${Q}]);`,
    `if (preg_match('/[^a-z\\'"]/', ${Q})) die; $db->query("SELECT 1 FROM t WHERE a = '" . ${Q} . "'");`,
  ])("%s is not", async (b) => { expect(await php(b)).toMatch(/sqli|code/) })
})

describe("js-taint — the type of a response", () => {
  const js = async (b: string) => (await rules("js-taint", { "a.js": `const app = require('express')()\napp.get('/', (req, res) => { ${b} })\n` })).join()
  it("text is not a page", async () => {
    for (const t of ["type('text')", "type('text/plain')", "set('Content-Type', 'text/plain; charset=utf-8')"]) expect(await js(`res.${t}.send('<b>' + req.query.x)`)).toBe("")
    expect(await js("res.type('html').send('<b>' + req.query.x)")).toContain("xss")
    expect(await js("res.status(200).send('<b>' + req.query.x + \".type('text')\")")).toContain("xss")
  })
})

describe("whose field names", () => {
  const js = async (b: string) => (await rules("js-taint", { "a.js": `const app = require('express')(), db = require('better-sqlite3')('x')\napp.post('/', (req, res) => { ${b} })\n` })).join()
  const set = "db.prepare(`UPDATE t SET ${Object.keys(v).join(',')}`)"
  it.each([
    `const v = { a: req.body.a }; ${set}`,
    `const v = { ...{ a: req.body.a }, b: 1 }; ${set}`,
    `const v = Object.fromEntries(FIELDS.map(f => [f, req.body[f]])); ${set}`,
    "for (const [k, x] of Object.entries({ a: req.body.a })) db.prepare(`UPDATE t SET ${k} = ?`)",
    "let u = API + '/accounts/' + ID + '?a=1'; u += '&c=' + req.query.c; fetch(u)",
  ])("ours: %s", async (b) => { expect(await js(b)).toBe("") })
  it.each([
    `const v = req.body; ${set}`,
    `const v = { ...req.body, b: 1 }; ${set}`,
    `const v = Object.fromEntries(req.body.list.map(f => [f, 1])); ${set}`,
    "for (const [k, x] of Object.entries(req.body)) db.prepare(`UPDATE t SET ${k} = ?`)",
    "for (const [k, x] of Object.entries({ a: req.body.a })) db.prepare(`UPDATE t SET a = '${x}'`)",
    "db.prepare(`UPDATE t SET ${Object.values({ a: req.body.a }).join(',')}`)",
    "let u = ''; u += req.query.c; fetch(u)",
    "let u; u += req.query.c; fetch(u + '/x')",
  ])("the client's: %s", async (b) => { expect(await js(b)).toMatch(/sqli|ssrf/) })
  const py = async (b: string) => (await rules("py-taint", { "a.py": `import requests\nfrom flask import Flask, request\napp = Flask(__name__)\n@app.route('/')\ndef v():\n    cur = db.cursor()\n    x = request.args.get('x')\n    ${b}\n` })).join()
  it.each([
    "requests.get('{}/var/{}'.format(BASE, x))",
    "requests.get('%s/var/%s' % (BASE, x))",
    "cur.execute('SELECT %d' % x)",
    "for k, v in {'a': x}.items():\n        cur.execute('UPDATE t SET %s = 1' % k)",
  ])("python, ours: %s", async (b) => { expect(await py(b)).toBe("") })
  it.each([
    "requests.get('{}/var/{}'.format(x, 1))",
    "requests.get('https://%s/var/%s' % (x, 1))",
    "requests.get('{1}/{0}'.format(1, x))",
    "cur.execute('SELECT {a} {b}'.format(a=1, b=x))",
    "cur.execute('SELECT %(a)s' % {'a': x})",
    "for k, v in request.get_json().items():\n        cur.execute('UPDATE t SET %s = 1' % k)",
    "for k, v in {'a': x}.items():\n        cur.execute('UPDATE t SET a = %s' % v)",
  ])("python, the client's: %s", async (b) => { expect(await py(b)).toMatch(/sqli|ssrf/) })
})

describe("an address checked once, and redirects", () => {
  const js = async (call: string) => (await rules("js-taint", { "a.js": `const app = require('express')()\napp.get('/', async (req, res) => {\n  const url = req.query.url\n  if (await isPrivateAddress(url)) return res.sendStatus(400)\n  const r = await ${call}\n  res.json(await r.json())\n})\n` })).join()
  const py = async (call: string) => (await rules("py-taint", { "a.py": `import requests, httpx\nfrom flask import Flask, request\napp = Flask(__name__)\n@app.route('/')\ndef v():\n    url = request.args.get('url')\n    if is_private_url(url):\n        abort(400)\n    r = ${call}\n    return r.json()\n` })).join()
  const php = async (call: string) => (await rules("php-taint", { "a.php": `<?php\n$url = $_GET['url'];\nif (!isSSRFSafeURL($url)) { exit; }\n${call}\n` })).join()
  it("are followed by default or on request", async () => {
    expect(await js("fetch(url)")).toBe("js-taint-ssrf-redirect")
    expect(await py("requests.get(url, timeout=5)")).toBe("py-taint-ssrf-redirect")
    expect(await py("httpx.get(url, follow_redirects=True)")).toBe("py-taint-ssrf-redirect")
    expect(await php("$h = get_headers($url);")).toBe("php-taint-ssrf-redirect")
    expect(await php("$ch = curl_init($url); curl_setopt($ch, CURLOPT_FOLLOWLOCATION, true);")).toBe("php-taint-ssrf-redirect")
  })
  it("a check in the function next to it is not about this address", async () => {
    const src = `import requests, ipaddress\nfrom flask import Flask, request\napp = Flask(__name__)\ndef parse(t):\n    ip = ipaddress.ip_address(t)\n    return None if ip.is_private else ip\n@app.route('/')\ndef v():\n    url = request.args.get('url')\n    if not validate_url(url):\n        abort(400)\n    return requests.get(url).text\n`
    expect(await rules("py-taint", { "a.py": src })).not.toContain("py-taint-ssrf-redirect")
  })
  it("are off, or each hop is checked", async () => {
    expect(await js("fetch(url, { redirect: 'manual' })")).toBe("")
    expect(await js("fetch(url, { dispatcher: guardedAgent })")).toBe("")
    expect(await py("requests.get(url, allow_redirects=False)")).toBe("")
    expect(await py("httpx.get(url)")).toBe("")
    expect(await php("$ch = curl_init($url);")).toBe("")
    expect(await php("$c = stream_context_create(['http' => ['follow_location' => 0]]); $h = get_headers($url, 1, $c);")).toBe("")
  })
})

describe("files written by a driven browser", () => {
  const where = async (id: string, file: string, src: string) => {
    const ctx = { root: "/", files: [file], readFile: async () => src, fileSize: async () => src.length, git: { blameAgeDays: async () => 0 }, log: () => {} } as unknown as ScanContext
    return (await addonScanners.find((s) => s.id === id)!.run(ctx)).filter((i) => /path/.test(i.rule!)).map((i) => i.location).sort()
  }
  it("a download saved where the request says, a screenshot path, a file put into a form", async () => {
    expect(await where("js-taint", "a.js", `const { chromium } = require('playwright')
app.post('/d', async (req, res) => {
  const page = await open()
  const download = await page.waitForEvent('download')
  await download.saveAs?.(req.body.path)
  await page.screenshot({ path: req.body.shot, fullPage: req.body.full })
  await page.locator('input').setInputFiles(req.body.files)
  await page.screenshot({ path: '/tmp/a.png', type: req.body.type })
})`)).toEqual(["a.js:5", "a.js:6", "a.js:7"])
    expect(await where("py-taint", "a.py", `from flask import request
from playwright.sync_api import sync_playwright
@app.post("/d")
def d():
    page = open_page()
    page.screenshot(path=request.json["shot"])
    download = page.wait_for_download()
    download.save_as(request.json["path"])
    page.screenshot(path="/tmp/a.png", type=request.json["type"])
`)).toEqual(["a.py:6", "a.py:8"])
  })
  it("the request handed to a helper that returns part of it", async () => {
    const helper = (h: string, call = "readBody(req)") => where("js-taint", "a.js", `import fs from 'fs'
${h}
app.post('/w', async (req, res) => { const body = await ${call}
  fs.readFileSync(body.path)
})`)
    for (const h of [
      "function readBody(req) { return req.body }",
      "function readBody(request) { const b = request.body; if (!b || Array.isArray(b)) { return {} } return b }",
      "const readBody = async ({ body }) => body",
      "function inner(r) { return r.body }\nfunction readBody(q) { return inner(q) }",
    ]) expect([h, (await helper(h)).length]).toEqual([h, 1])
    expect(await helper("function readBody(req) { return { path: '/x' } }")).toEqual([])
    expect(await helper("function readBody(req) { log(req.url); return store.find(1) }")).toEqual([])
  })
})

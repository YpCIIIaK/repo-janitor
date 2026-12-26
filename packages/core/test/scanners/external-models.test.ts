import { describe, it, expect } from "vitest"
import { jsTaintScanner } from "../../src/scanners/js-taint/index"
import { phpTaintScanner } from "../../src/scanners/php-taint/index"
import { pyTaintScanner } from "../../src/scanners/py-taint/index"
import { scanSource } from "../../src/index"
import type { Scanner } from "../../src/scanner"
import { makeContext } from "../helpers"

/** Sinks, sources and checks found missing by benchmark/external-cases.mjs (CodeQL, Psalm, Progpilot). */
const run = async (s: Scanner, file: string, src: string) =>
  (await s.run(makeContext({ files: { [file]: src } }))).filter((i) => i.confidence !== "low").map((i) => `${i.rule!.replace(/^\w+-taint-/, "")}:${i.location!.split(":").pop()}`)
const js = (src: string) => run(jsTaintScanner, "a.js", src)
const py = (src: string) => run(pyTaintScanner, "app.py", src)
const php = (src: string) => run(phpTaintScanner, "app/a.php", `<?php\n${src}`)
const route = (body: string, head = "") => `const express = require('express')\n${head}const app = express()\napp.post('/x', async (req, res) => {\n${body}\n})\n`
const flask = (body: string, head = "") => `from flask import Flask, request, make_response\n${head}app = Flask(__name__)\n@app.route('/x')\ndef x():\n${body.split("\n").map((l) => `    ${l}`).join("\n")}\n`

describe("js: found through CodeQL's cases", () => {
  it("a secret in a MongoDB filter, also through a variable; not when operators are stripped", async () => {
    const src = (field: string, lib = "") => route(`  const { ${field} } = req.body\n  const u = await User.findOne({ ${field} })`, `const mongoose = require('mongoose')\n${lib}`)
    expect(await js(src("resetToken"))).toEqual(["nosqli:6"])
    expect(await js(src("city"))).toEqual([])
    expect(await js(src("resetToken", "const s = require('express-mongo-sanitize')\n"))).toEqual([])
  })

  it("pg-promise, and AWS statements given as a field", async () => {
    expect(await js(route("  await db.any(\"SELECT * FROM t WHERE a = '\" + req.body.a + \"'\")"))).toEqual(["sqli:4"])
    expect(await js(route("  await db.any('SELECT * FROM t WHERE a = $1', [req.body.a])"))).toEqual([])
    const aws = (sql: string) => route(`  await client.send(new ExecuteStatementCommand({ sql: ${sql} }))`)
    expect(await js(aws("`SELECT * FROM t WHERE a = '${req.body.a}'`"))).toEqual(["sqli:4"])
    expect(await js(aws("'SELECT 1', parameters: [req.body.a]"))).toEqual([])
  })

  it("an argument that can pass for an option of git", async () => {
    const src = (args: string) => route(`  cp.execFileSync('git', [${args}])`, "const cp = require('child_process')\n")
    expect(await js(src("'clone', req.body.url, dir"))).toEqual(["arg-injection:5"])
    expect(await js(src("'clone', '--', req.body.url, dir"))).toEqual([])
    expect(await js(src("'commit', '-m', req.body.message"))).toEqual([])
  })

  it("the fields formidable reads", async () => {
    const src = (cmd: string) => route(`  form.parse(req, (err, fields, files) => {\n    cp.exec(${cmd})\n  })`, "const formidable = require('formidable')\nconst cp = require('child_process')\n")
    expect(await js(src("'touch ' + fields.name"))).toEqual(["cmdi:7"])
    expect(await js(src("'touch a'"))).toEqual([])
  })

  it("url.parse(req.url, true).query.next is one parameter, .pathname is our own", async () => {
    const src = (part: string) => `const http = require('http'), url = require('url'), request = require('request')\nhttp.createServer((req, res) => {\n  const u = url.parse(req.url, true)${part}\n  request(u)\n})\n`
    expect(await js(src(".query.next"))).toEqual(["ssrf:4"])
    expect(await js(src(".pathname"))).toEqual([])
  })

  it("a piece of the page's address chooses where the browser goes; the address itself does not", async () => {
    expect(await js("location.href = location.hash.substring(1)\n")).toEqual(["open-redirect:1"])
    expect(await js("location.href = /next=([^&]*)/.exec(location.href)[1]\n")).toEqual(["open-redirect:1"])
    expect(await js("location.href = location.href.split('?')[0]\n")).toEqual([])
    expect(await js("location.href = '/login' + location.search.substring(1)\n")).toEqual([])
  })

  it("$('<b>' + x) is markup, $('.' + x) a selector", async () => {
    expect(await js("$('<b>' + location.hash + '</b>')\n")).toEqual(["xss:1"])
    expect(await js("$('.' + location.hash)\n")).toEqual([])
    expect(await js("$(location.hash.slice(1))\n")).toEqual(["xss:1"])
    expect(await js("$(location.hash)\n")).toEqual([])
  })

  it("Next's router.query, and state set from it", async () => {
    const page = (body: string) => `import { useRouter } from 'next/router'\nimport { useState } from 'react'\nexport default function P() {\n  const router = useRouter()\n${body}\n}\n`
    expect(await js(page("  const { q } = router.query\n  return <div dangerouslySetInnerHTML={{ __html: q }} />"))).toHaveLength(1)
    expect(await js(page("  router.push(router.query.next)"))).toEqual(["open-redirect:5"])
    expect(await js(page("  router.push({ pathname: '/done', query: { next: router.query.next } })"))).toEqual([])
    expect(await js(page("  router.push(`/${router.query.id}/edit`)"))).toEqual([])
    expect(await js(page("  const [h, setH] = useState('')\n  setH(router.query.h)\n  return <div dangerouslySetInnerHTML={{ __html: h }} />"))).toHaveLength(1)
  })

  it("res.send() of a parameter as it came, but not a webhook's challenge", async () => {
    expect(await js(route("  res.send(req.query.name)"))).toEqual(["xss:4"])
    expect(await js(route("  res.send(req.query['hub.challenge'])"))).toEqual([])
    expect(await js(route("  res.json(req.query.name)"))).toEqual([])
  })

  it("an archive entry's own name as a path", () => {
    const src = (check: string) => `const unzipper = require('unzipper')\nz.on('entry', (entry) => {\n  const to = path.join(dir, entry.path)\n${check}  entry.pipe(fs.createWriteStream(to))\n})\n`
    const rules = (s: string) => scanSource(s, "js").map((h) => h.rule.id)
    expect(rules(src(""))).toContain("js-archive-path-traversal")
    expect(rules(src("  if (!to.startsWith(dir + path.sep)) return\n"))).not.toContain("js-archive-path-traversal")
  })
})

describe("py: found through CodeQL's cases", () => {
  it("LDAP filters", async () => {
    const src = (v: string) => flask(`f = "(uid=%s)" % ${v}\nreturn str(conn.search_s(base, ldap.SCOPE_SUBTREE, f))`, "import ldap\nfrom ldap.filter import escape_filter_chars\n")
    expect(await py(src("request.args['u']"))).toEqual(["ldapi:8"])
    expect(await py(src("escape_filter_chars(request.args['u'])"))).toEqual([])
  })

  it("XPath text, and XPath variables", async () => {
    const src = (call: string) => flask(`return str(tree.xpath(${call}))`, "from lxml import etree\n")
    expect(await py(src("\"//u[@id='%s']\" % request.args['u']"))).toEqual(["xpathi:6"])
    expect(await py(src("'//u[@id=$i]', i=request.args['u']"))).toEqual([])
  })

  it("a token out of a JSON body in a MongoDB filter", async () => {
    const src = (v: string, field = "token") => flask(`u = db.users.find_one({"${field}": ${v}})\nreturn "ok"`, "from pymongo import MongoClient\n")
    expect(await py(src("request.json['token']"))).toEqual(["nosqli:6"])
    expect(await py(src("str(request.json['token'])"))).toEqual([])
    expect(await py(src("request.args['token']"))).toEqual([])
    expect(await py(src("request.json['city']", "city"))).toEqual([])
  })

  it("options of git, commands for a network device", async () => {
    const git = (args: string) => flask(`subprocess.run([${args}])\nreturn "ok"`, "import subprocess\n")
    expect(await py(git(`"git", "clone", request.args["u"], "/tmp/x"`))).toEqual(["arg-injection:6"])
    expect(await py(git(`"git", "clone", "--", request.args["u"], "/tmp/x"`))).toEqual([])
    expect(await py(flask(`return conn.send_command("show " + request.args["c"])`, "from netmiko import ConnectHandler\n"))).toContain("cmdi:6")
  })

  it("make_response(text) is a page unless a type is set", async () => {
    expect(await py(flask(`return make_response("Hello " + request.args["n"])`))).toContain("xss:5")
    expect(await py(flask(`r = make_response("Hello " + request.args["n"])\nr.headers["Content-Type"] = "text/plain"\nreturn r`))).toEqual([])
  })
})

describe("php: found through Psalm's and Progpilot's cases", () => {
  it("printf() conversions to a number", async () => {
    expect(await php("printf('%d', $_GET['x']);")).toEqual([])
    expect(await php("printf('%2$s %1$05.2f', $_GET['x'], 'a');")).toEqual([])
    expect(await php("printf('%1$s', $_GET['x']);")).toEqual(["xss:2"])
    expect(await php("echo vsprintf('%d items', [$_GET['x']]);")).toEqual([])
    expect(await php("echo vsprintf('%s items', [$_GET['x']]);")).toEqual(["xss:2"])
  })

  it("settype(), ctype_lower(), a declared int result", async () => {
    expect(await php("$x = $_GET['x'];\nsettype($x, 'int');\necho $x;")).toEqual([])
    expect(await php("$x = $_GET['x'];\nsettype($x, 'string');\necho $x;")).toEqual(["xss:4"])
    expect(await php("$x = $_GET['x'];\nif (ctype_lower($x)) unlink('/tmp/' . $x);")).toEqual([])
    expect(await php("function id(): int { return $_GET['x']; }\necho id();")).toEqual([])
    expect(await php("function id(): string { return $_GET['x']; }\necho id();")).toHaveLength(1)
  })

  it("a path that starts with a folder can still climb out of it, unless it was resolved", async () => {
    const f = (x: string) => php(`$p = ${x};\nif (!str_starts_with($p, '/srv/files/')) exit;\nfile_put_contents($p, 'data');`)
    expect(await f("$_GET['p']")).toEqual(["path-traversal:4"])
    expect(await f("realpath($_GET['p'])")).toEqual([])
  })

  it("the host taken out of the address and matched against a list", async () => {
    const f = (re: string) => php(`$url = $_GET['u'];\n$host = parse_url($url, PHP_URL_HOST);\nif (!preg_match('${re}', $host)) exit;\nfsockopen($url, 80);`)
    expect(await f("#^(a\\.example\\.com|b\\.example\\.com)$#")).toEqual([])
    expect(await f("#example#")).toEqual(["ssrf:5"])
    expect(await php("$url = $_GET['u'];\n$h = parse_url($url, PHP_URL_HOST);\n$url = $_GET['v'];\nif ($h !== 'a.example.com') exit;\nfsockopen($url, 80);")).toEqual(["ssrf:6"])
  })

  it("below a check that this is the command line", async () => {
    expect(await php("if (PHP_SAPI !== 'cli') { exit(1); }\necho $_GET['f'];")).toEqual([])
    expect(await php("if (php_sapi_name() === 'cli') { echo $_GET['f']; }")).toEqual([])
    expect(await php("if (PHP_SAPI !== 'cli') { echo $_GET['f']; }")).toEqual(["xss:2"])
  })

  it("letters, digits and spaces: safe inside quotes only", async () => {
    const f = (q: string, to = "''") => php(`$x = preg_replace('/[^a-z0-9 ]/', ${to}, $_GET['x']);\n$db->query("SELECT * FROM t WHERE a = ${q}$x${q}");`)
    expect(await f("'")).toEqual([])
    expect(await f("")).toEqual(["sqli:3"])
    expect(await php("$x = preg_replace('/[^a-z0-9]/', '-', $_GET['x']);\n$db->query(\"SELECT * FROM t WHERE a = $x\");")).toEqual([])
  })

  it("array_map(escapeshellarg(...), $list), pg_query_params() without a connection", async () => {
    expect(await php("shell_exec('ls ' . implode(' ', array_map(escapeshellarg(...), $_GET['a'])));")).toEqual([])
    expect(await php("shell_exec('ls ' . implode(' ', array_map(trim(...), $_GET['a'])));")).toEqual(["cmdi:2"])
    expect(await php("pg_query_params('SELECT * FROM t WHERE id = $1', [$_GET['id']]);")).toEqual([])
    expect(await php("pg_query_params('SELECT * FROM ' . $_GET['t'], [1]);")).toEqual(["sqli:2"])
  })
})

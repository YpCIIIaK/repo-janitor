import { describe, expect, it } from "vitest"
import { jsTaintScanner } from "../../src/scanners/js-taint/index"
import { phpTaintScanner } from "../../src/scanners/php-taint/index"
import { pyTaintScanner } from "../../src/scanners/py-taint/index"
import { makeContext } from "../helpers"

/** Shapes that raised false alarms on applications the engines had never seen, each next to its dangerous twin. */
const ENGINE = { js: jsTaintScanner, php: phpTaintScanner, py: pyTaintScanner }
const CASES: [keyof typeof ENGINE, string, Record<string, string>, string][] = [
  ["js", "useParams push", {"src/a.ts":"import { useRouter, useParams } from 'next/navigation'\nexport function P(){ const router = useRouter(); const { orgId } = useParams(); router.push(`/${orgId}/x`) }\n"}, ""],
  ["js", "query push", {"src/a.ts":"import { useRouter, useSearchParams } from 'next/navigation'\nexport function P(){ const router = useRouter(); const q = useSearchParams(); router.push(q.get('next')) }\n"}, "open-redirect@2"],
  ["js", "group ok", {"src/a.ts":"const app = require('express')(); const fs = require('fs'); const path = require('path')\napp.get('/x', (req, res) => { const m = req.query.f.match(/^(\\w+):(.*)$/); fs.readFileSync('/d/' + m[1]) })\n"}, ""],
  ["js", "group bad", {"src/a.ts":"const app = require('express')(); const fs = require('fs'); const path = require('path')\napp.get('/x', (req, res) => { const m = req.query.f.match(/^(\\w+):(.*)$/); fs.readFileSync('/d/' + m[2]) })\n"}, "path-traversal@2"],
  ["js", "group destruct ok", {"src/a.ts":"const app = require('express')(); const fs = require('fs'); const path = require('path')\napp.get('/x', (req, res) => { const [, a, b] = req.query.f.match(/^(\\w+):(.*)$/); fs.readFileSync('/d/' + a) })\n"}, ""],
  ["js", "group destruct bad", {"src/a.ts":"const app = require('express')(); const fs = require('fs'); const path = require('path')\napp.get('/x', (req, res) => { const [, a, b] = req.query.f.match(/^(\\w+):(.*)$/); fs.readFileSync('/d/' + b) })\n"}, "path-traversal@2"],
  ["js", "group nested bad", {"src/a.ts":"const app = require('express')(); const fs = require('fs'); const path = require('path')\napp.get('/x', (req, res) => { const m = req.query.f.match(/^((\\w+)\\/.*)$/); fs.readFileSync('/d/' + m[1]) })\n"}, "path-traversal@2"],
  ["js", "group nested ok", {"src/a.ts":"const app = require('express')(); const fs = require('fs'); const path = require('path')\napp.get('/x', (req, res) => { const m = req.query.f.match(/^((\\w+)\\/.*)$/); fs.readFileSync('/d/' + m[2]) })\n"}, ""],
  ["js", "group whole", {"src/a.ts":"const app = require('express')(); const fs = require('fs'); const path = require('path')\napp.get('/x', (req, res) => { const m = req.query.f.match(/(\\w+):(.*)/); fs.readFileSync('/d/' + m[0]) })\n"}, "path-traversal@2"],
  ["js", "named bad", {"src/a.ts":"const app = require('express')(); const fs = require('fs'); const path = require('path')\napp.get('/x', (req, res) => { const m = req.query.f.match(/^(\\w+):(?<p>.*)$/); fs.readFileSync('/d/' + m.groups.p) })\n"}, "path-traversal@2"],
  ["js", "group var idx", {"src/a.ts":"const app = require('express')(); const fs = require('fs'); const path = require('path')\napp.get('/x', (req, res) => { const m = req.query.f.match(/^(\\w+):(.*)$/); fs.readFileSync('/d/' + m[i]) })\n"}, "path-traversal@2"],
  ["js", "const re", {"src/a.ts":"const app = require('express')(); const fs = require('fs'); const path = require('path')\nconst NAME_RE = /^([a-z]+)$/\napp.get('/x', (req, res) => { const m = NAME_RE.exec(req.query.f); fs.readFileSync('/d/' + m[1]) })\n"}, ""],
  ["js", "dto int", {"src/a.ts":"import * as fs from 'fs'\nimport { MakeDto } from './dto'\n@Controller('x')\nexport class C {\n  @Post()\n  make(@Body() dto: MakeDto) {\n    return fs.readFileSync('/d/' + dto.id)\n  }\n}\n","src/dto.ts":"import { IsInt, IsString, Min } from 'class-validator'\nexport class MakeDto {\n  @IsInt()\n  @Min(1)\n  id!: number;\n\n  @IsString()\n  name!: string;\n}\n","src/main.ts":"app.useGlobalPipes(new ValidationPipe({ transform: true }))\n"}, ""],
  ["js", "dto string", {"src/a.ts":"import * as fs from 'fs'\nimport { MakeDto } from './dto'\n@Controller('x')\nexport class C {\n  @Post()\n  make(@Body() dto: MakeDto) {\n    return fs.readFileSync('/d/' + dto.name)\n  }\n}\n","src/dto.ts":"import { IsInt, IsString, Min } from 'class-validator'\nexport class MakeDto {\n  @IsInt()\n  @Min(1)\n  id!: number;\n\n  @IsString()\n  name!: string;\n}\n","src/main.ts":"app.useGlobalPipes(new ValidationPipe({ transform: true }))\n"}, "path-traversal@7"],
  ["js", "dto no pipe", {"src/a.ts":"import * as fs from 'fs'\nimport { MakeDto } from './dto'\n@Controller('x')\nexport class C {\n  @Post()\n  make(@Body() dto: MakeDto) {\n    return fs.readFileSync('/d/' + dto.id)\n  }\n}\n","src/dto.ts":"import { IsInt, IsString, Min } from 'class-validator'\nexport class MakeDto {\n  @IsInt()\n  @Min(1)\n  id!: number;\n\n  @IsString()\n  name!: string;\n}\n","src/main.ts":""}, "path-traversal@7"],
  ["js", "own request", {"src/a.ts":"import * as fs from 'fs'\ninterface CopyRequest { path: string; size: number }\nexport function go(request: CopyRequest) { fs.readFileSync(request.path) }\n"}, ""],
  ["js", "http-like own type", {"src/a.ts":"import * as fs from 'fs'\ninterface HttpReq { body: any; headers: any }\nexport function go(request: HttpReq) { fs.readFileSync(request.body.path) }\n"}, "path-traversal@3"],
  ["js", "augmented request", {"src/a.ts":"import * as fs from 'fs'\nimport { FastifyRequest } from 'fastify'\nexport function go(request: FastifyRequest) { fs.readFileSync(request.query.path) }\n","src/t.ts":"declare module 'fastify' {\n  interface FastifyRequest { user: string }\n}\n"}, "path-traversal@3"],
  ["js", "const request", {"src/a.ts":"import * as fs from 'fs'\nexport function go(m) { const request = parseOpen(m); fs.readFileSync(request.path) }\n"}, ""],
  ["js", "shadow", {"src/a.ts":"const app = require('express')(); const fs = require('fs'); const path = require('path')\napp.get('/x', (request, res) => { fs.readFileSync('/d/' + request.query.f) })\nfunction q() { const request = { path: 'x' }; fs.readFileSync(request.path) }\n"}, "path-traversal@2"],
  ["js", "assert", {"src/a.ts":"const app = require('express')(); const fs = require('fs'); const path = require('path')\nfunction isOk(id) { const l = parse(id); return l.ok }\nfunction assertSafeAppId(id) { if (!isOk(id)) { throw new Error('x') } }\napp.get('/x', (req, res) => { const id = req.query.f; assertSafeAppId(id); fs.readFileSync(path.join('/d', id)) })\n"}, ""],
  ["js", "template eq", {"src/a.ts":"const app = require('express')(); const fs = require('fs'); const path = require('path')\napp.get('/x', (req, res) => { const f = req.query.f; if (f !== `${c.id}-logo.png`) return; fs.readFileSync(path.join('/d', f)) })\n"}, ""],
  ["js", "template eq own", {"src/a.ts":"const app = require('express')(); const fs = require('fs'); const path = require('path')\napp.get('/x', (req, res) => { const f = req.query.f; if (f !== `${query.id}-logo.png`) return; fs.readFileSync(path.join('/d', f)) })\n"}, "path-traversal@2"],
  ["php", "key", {"app/a.php":"<?php\n$o = sanitize_key($_GET['o']);\n$wpdb->get_results(\"SELECT * FROM t ORDER BY {$o}\");\n"}, ""],
  ["php", "text attr", {"app/a.php":"<?php\n$o = sanitize_text_field($_GET['o']);\necho '<a href=\"x\" title=\"' . $o . '\">';\n"}, "xss@3"],
  ["php", "text body", {"app/a.php":"<?php\n$o = sanitize_text_field($_GET['o']);\necho '<p>' . $o . '</p>';\n"}, ""],
  ["php", "user url", {"app/a.php":"<?php\nfunction s($user_id) {\n$v = sanitize_text_field($_POST[$k]);\nwp_update_user(['ID' => $user_id, 'user_url' => $v]);\n}\ns(3);\n"}, ""],
  ["php", "user id", {"app/a.php":"<?php\nwp_update_user(['ID' => $_POST['u'], 'user_pass' => $_POST['p']]);\n"}, "account-takeover@2"],
  ["php", "user all", {"app/a.php":"<?php\nwp_update_user($_POST);\n"}, "privilege-escalation@2,account-takeover@2"],
  ["php", "referer", {"app/a.php":"<?php\nuse Illuminate\\Http\\Request;\nreturn redirect(request()->header('Referer'));\n"}, ""],
  ["php", "toInteger", {"app/a.php":"<?php\n$c = explode(',', $_GET['c']);\nJArrayHelper::toInteger($c);\n$db->setQuery('SELECT * FROM t WHERE id IN (' . implode(',', $c) . ')');\n"}, ""],
  ["php", "inside", {"app/a.php":"<?php\n$p = realpath('/d/' . $_GET['p']);\nif (!F::isInside($p, $root)) { exit; }\nunlink($p);\n"}, ""],
  ["php", "starts", {"app/a.php":"<?php\n$p = realpath($root . '/' . $_GET['p']);\nif (!string_starts_with($p, $root)) { exit; }\nunlink($p);\n"}, ""],
  ["php", "no check", {"app/a.php":"<?php\n$p = realpath($root . '/' . $_GET['p']);\nunlink($p);\n"}, "path-traversal@3"],
  ["php", "yii console", {"app/a.php":"<?php\nuse yii\\console\\Controller;\nclass HelloController extends Controller {\npublic function actionIndex($message) {\necho $message;\n}\n}\n"}, ""],
  ["php", "yii web", {"app/a.php":"<?php\nuse yii\\web\\Controller;\nclass HelloController extends Controller {\npublic function actionIndex($message) {\necho $message;\n}\n}\n"}, "xss@5"],
  ["py", "typer", {"app/a.py":"import typer\n# discord bot\napp = typer.Typer()\n@app.command()\ndef go(ctx, path: str = typer.Option(None)):\n    open(path)\n"}, ""],
  ["py", "discord", {"app/a.py":"import discord, os\nfrom discord.ext import commands\n@bot.command()\nasync def go(ctx, cmd: str):\n    os.system(cmd)\n"}, "cmdi@5"],
  ["py", "char filter", {"app/a.py":"from flask import Flask, request\nimport os, string\napp = Flask(__name__)\n@app.route('/x')\ndef x():\n    d = request.args.get('d')\n    s = ''.join(c for c in d if c.isalnum() or c in '.-')\n    return open(os.path.join('/d', s + '.yaml')).read()\n"}, ""],
  ["py", "char filter ascii", {"app/a.py":"from flask import Flask, request\nimport os, string\napp = Flask(__name__)\n@app.route('/x')\ndef x():\n    d = request.args.get('d')\n    s = ''.join(c for c in d if c in string.ascii_letters + '-_')\n    return open(os.path.join('/d', s + '.yaml')).read()\n"}, ""],
  ["py", "char filter reversed", {"app/a.py":"from flask import Flask, request\nimport os, string\napp = Flask(__name__)\n@app.route('/x')\ndef x():\n    d = request.args.get('d')\n    s = ''.join(c for c in d if c not in '.-')\n    return open(os.path.join('/d', s + '.yaml')).read()\n"}, "path-traversal@8"],
  ["py", "substring of theirs", {"app/a.py":"from flask import Flask, request\nimport os, string\napp = Flask(__name__)\n@app.route('/x')\ndef x():\n    d = request.args.get('d')\n    q = request.args.get('q')\n    if d in q:\n        return open(os.path.join('/d', d)).read()\n"}, "path-traversal@9"],
  ["py", "own provider", {"app/a.py":"from fastapi import FastAPI, Form\nimport requests\napp = FastAPI()\n@app.post('/test')\ndef t(base_url: str = Form(''), api_key: str = Form('')):\n    return requests.get(base_url + '/models', headers={'Authorization': api_key}).json()\n"}, ""],
  ["py", "any address", {"app/a.py":"from fastapi import FastAPI, Form\nimport requests\napp = FastAPI()\n@app.post('/test')\ndef t(url: str = Form('')):\n    return requests.get(url).text\n"}, "ssrf@6"],
  ["js", "useParams location", {"src/a.ts":"import { useParams } from 'next/navigation'\nexport function P(){ const { orgId } = useParams(); window.location.href = `/${orgId}/x` }\n"}, ""],
  ["js", "same address", {"src/a.ts":"import { NextResponse } from 'next/server'\nexport function GET(request){ return NextResponse.redirect(request.url, 302) }\n"}, ""],
  ["js", "own find", {"src/a.ts":"const app = require('express')(); const fs = require('fs'); const path = require('path')\nconst Audit = {}\nAudit.find = async function (f) { return sql(f) }\nconst m = require('mongoose')\napp.get('/x', async (req, res) => { res.json(await Audit.find(req.query)) })\n"}, ""],
  ["js", "driver find", {"src/a.ts":"const app = require('express')(); const fs = require('fs'); const path = require('path')\nconst m = require('mongoose')\napp.get('/x', async (req, res) => { res.json(await Audit.find(req.query)) })\n"}, "nosqli@3"],
  ["js", "check without return", {"src/a.ts":"const app = require('express')(); const fs = require('fs'); const path = require('path')\napp.get('/x/*', (req, res) => {\n  const f = path.join('/srv/www', req.params[0])\n  if (f.indexOf('/srv/www') !== 0) { res.sendStatus(404) }\n  res.sendFile(f)\n})\n"}, "path-traversal@5"],
  ["js", "check with return", {"src/a.ts":"const app = require('express')(); const fs = require('fs'); const path = require('path')\napp.get('/x/*', (req, res) => {\n  const f = path.join('/srv/www', req.params[0])\n  if (f.indexOf('/srv/www') !== 0) { return res.sendStatus(404) }\n  res.sendFile(f)\n})\n"}, ""],
]

describe("deep engines: forms from unseen applications", () => {
  it.each(CASES)("%s %s", async (engine, _label, files, want) => {
    const found = await ENGINE[engine].run(makeContext({ files }))
    expect(found.filter((i) => i.confidence !== "low").map((i) => `${i.rule!.replace(/^\w+-taint-/, "")}@${i.location!.split(":").pop()}`).join(",")).toBe(want)
  })
})

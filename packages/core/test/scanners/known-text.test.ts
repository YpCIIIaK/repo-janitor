import { describe, expect, it } from "vitest"
import { addonScanners } from "../../src/index"
import { knownText } from "../../src/scanners/known-text"
import { worthReading } from "../../src/scanners/big-files"

type Files = Record<string, string>
async function run(id: string, files: Files) {
  const s = addonScanners.find((x) => x.id === id)!
  const found = await s.run({ files: Object.keys(files), readFile: async (f: string) => files[f] ?? null, fileSize: async (f: string) => files[f]?.length ?? 0, log: () => {}, git: { blameAgeDays: async () => 0 } } as never)
  return found.map((i) => i.rule)
}
const py = (b: string, more: Files = {}, top = ""): Files => ({ "a/views.py": `from django.db import connection\nfrom django.http import HttpResponse\n${top}\ndef page(request):\n    q = request.GET.get("q")\n    cursor = connection.cursor()\n${b.split("\n").map((l) => "    " + l).join("\n")}\n`, ...more })
const php = (b: string, more: Files = {}, top = ""): Files => ({ "a.php": `<?php\n${top}\n$q = $_GET['q'];\n$db = new mysqli('a','b','c','d');\n${b}\n`, ...more })
const js = (b: string, more: Files = {}, top = ""): Files => ({ "a.js": `const express = require('express'); const mysql = require('mysql'); const app = express(); const db = mysql.createConnection({})\n${top}\napp.get('/a', async (req, res) => {\n  const q = req.query.q\n${b}\n})\n`, ...more })

const T: [string, number, string, Files][] = [
 ["py-taint", 1, "format, triple", py(`sql = """\n  SELECT a FROM b\n  WHERE x = '{}'\n"""\ncursor.execute(sql.format(q))`)],
 ["py-taint", 1, "percent, variable", py(`sql = "SELECT a FROM b WHERE x = '%s'"\ncursor.execute(sql % q)`)],
 ["py-taint", 1, "percent, tuple", py(`sql = "SELECT a FROM b WHERE x = '%s' LIMIT %d"\ncursor.execute(sql % (q, 5))`)],
 ["py-taint", 0, "percent, number", py(`sql = "SELECT a FROM b LIMIT %d"\ncursor.execute(sql % q)`)],
 ["py-taint", 1, "module constant", py(`cursor.execute(FIND.format(name=q))`, {}, `FIND = "SELECT a FROM b WHERE x = '{name}'"`)],
 ["py-taint", 1, "imported constant", py(`cursor.execute(queries.FIND_USER.format(name=q))`, { "a/queries.py": `FIND_USER = "SELECT a FROM b WHERE x = '{name}'"\n` }, `from . import queries`)],
 ["py-taint", 1, "imported name", py(`cursor.execute(FIND_USER % q)`, { "a/queries.py": `FIND_USER = "SELECT a FROM b WHERE x = '%s'"\n` }, `from .queries import FIND_USER`)],
 ["py-taint", 1, "dict of queries", py(`cursor.execute(SQL["find"].format(q))`, {}, `SQL = {"find": "SELECT a FROM b WHERE x = '{}'"}`)],
 ["py-taint", 1, "replace a mark", py(`sql = "SELECT a FROM b WHERE x = '__Q__'"\ncursor.execute(sql.replace("__Q__", q))`)],
 ["py-taint", 1, "string.Template", py(`t = Template("SELECT a FROM b WHERE x = '$q'")\ncursor.execute(t.substitute(q=q))`, {}, `from string import Template`)],
 ["py-taint", 1, "plus equals", py(`sql = "SELECT a FROM b WHERE 1=1"\nif q:\n    sql += " AND x = '%s'" % q\ncursor.execute(sql)`)],
 ["py-taint", 1, "list of parts", py(`parts = ["SELECT a FROM b"]\nparts.append("WHERE x = '" + q + "'")\ncursor.execute(" ".join(parts))`)],
 ["py-taint", 1, "conditions joined", py(`where = []\nwhere.append(f"x = '{q}'")\nsql = "SELECT a FROM b WHERE " + " AND ".join(where)\ncursor.execute(sql)`)],
 ["py-taint", 1, "comprehension", py(`ids = q.split(",")\nsql = "SELECT a FROM b WHERE x IN (%s)" % ",".join("'%s'" % i for i in ids)\ncursor.execute(sql)`)],
 ["py-taint", 0, "comprehension of marks", py(`ids = q.split(",")\nsql = "SELECT a FROM b WHERE x IN (%s)" % ",".join("%s" for i in ids)\ncursor.execute(sql, ids)`)],
 ["py-taint", 0, "comprehension of ints", py(`ids = q.split(",")\nsql = "SELECT a FROM b WHERE x IN (%s)" % ",".join(str(int(i)) for i in ids)\ncursor.execute(sql)`)],
 ["py-taint", 0, "name twice, other in between", py(`sql = "SELECT a FROM b WHERE x = %s"\ncursor.execute(sql, [q])`)],
 ["py-taint", 0, "format of the table, ours", py(`sql = "SELECT a FROM {t} WHERE x = %s"\ncursor.execute(sql.format(t="b"), [q])`)],
 ["py-taint", 1, "helper builds", py(`cursor.execute(build(q))`, {}, `def build(name):\n    sql = "SELECT a FROM b WHERE x = '{0}'"\n    return sql.format(name)\n`)],
 ["py-taint", 1, "html template variable", py(`html = "<p>{}</p>"\nreturn HttpResponse(html.format(q))`)],
 ["py-taint", 1, "command template variable", py(`cmd = "ping -c 1 {}"\nos.system(cmd.format(q))`, {}, `import os`)],
 ["php-taint", 1, "sprintf, variable", php(`$sql = "SELECT a FROM b WHERE x = '%s'";\n$db->query(sprintf($sql, $q));`)],
 ["php-taint", 0, "sprintf %d, variable", php(`$sql = "SELECT a FROM b WHERE x = %d";\n$db->query(sprintf($sql, $q));`)],
 ["php-taint", 1, "constant template", php(`$db->query(sprintf(FIND, $q));`, {}, `define('FIND', "SELECT a FROM b WHERE x = '%s'");`)],
 ["php-taint", 1, "str_replace a mark", php(`$sql = "SELECT a FROM b WHERE x = ':q'";\n$db->query(str_replace(':q', $q, $sql));`)],
 ["php-taint", 1, "strtr", php(`$sql = "SELECT a FROM b WHERE x = ':q'";\n$db->query(strtr($sql, [':q' => $q]));`)],
 ["php-taint", 1, "implode parts", php(`$w = [];\n$w[] = "x = '" . $q . "'";\n$db->query("SELECT a FROM b WHERE " . implode(' AND ', $w));`)],
 ["php-taint", 1, "array_map quotes", php(`$ids = array_map(function ($i) { return "'" . $i . "'"; }, explode(',', $q));\n$db->query("SELECT a FROM b WHERE x IN (" . implode(',', $ids) . ")");`)],
 ["php-taint", 0, "array_map intval", php(`$ids = array_map('intval', explode(',', $q));\n$db->query("SELECT a FROM b WHERE x IN (" . implode(',', $ids) . ")");`)],
 ["php-taint", 0, "array_fill of marks", php(`$ids = explode(',', $q);\n$in = implode(',', array_fill(0, count($ids), '?'));\n$s = $db->prepare("SELECT a FROM b WHERE x IN ($in)"); $s->execute($ids);`)],
 ["php-taint", 1, "heredoc", php(`$sql = <<<SQL\nSELECT a FROM b WHERE x = '$q'\nSQL;\n$db->query($sql);`)],
 ["php-taint", 1, "vsprintf", php(`$db->query(vsprintf("SELECT a FROM b WHERE x = '%s'", [$q]));`)],
 ["js-taint", 1, "util.format", js(`  const sql = util.format("SELECT a FROM b WHERE x = '%s'", q); db.query(sql)`, {}, `const util = require('util')`)],
 ["js-taint", 1, "replace a mark", js(`  const sql = "SELECT a FROM b WHERE x = '__Q__'"\n  db.query(sql.replace('__Q__', q))`)],
 ["js-taint", 1, "template function", js(`  db.query(find(q))`, {}, "const find = (n) => `SELECT a FROM b WHERE x = '${n}'`")],
 ["js-taint", 1, "object of builders", js(`  db.query(SQL.find(q))`, {}, "const SQL = { find: (n) => `SELECT a FROM b WHERE x = '${n}'` }")],
 ["js-taint", 1, "imported builders", js(`  db.query(SQL.find(q))`, { "sql.js": "module.exports = { find: (n) => `SELECT a FROM b WHERE x = '${n}'` }" }, `const SQL = require('./sql')`)],
 ["js-taint", 1, "array joined", js("  const w = []\n  w.push(`x = '${q}'`)\n  db.query('SELECT a FROM b WHERE ' + w.join(' AND '))")],
 ["js-taint", 1, "map quotes", js("  const ids = q.split(',').map((i) => `'${i}'`).join(',')\n  db.query(`SELECT a FROM b WHERE x IN (${ids})`)")],
 ["js-taint", 0, "map of marks", js("  const ids = q.split(',')\n  db.query(`SELECT a FROM b WHERE x IN (${ids.map(() => '?').join(',')})`, ids)")],
 ["js-taint", 0, "map of numbered marks", js("  const ids = q.split(',')\n  db.query(`SELECT a FROM b WHERE x IN (${ids.map((_, i) => `$${i + 1}`).join(',')})`, ids)")],
 ["js-taint", 0, "map of numbers", js("  const ids = q.split(',').map(Number)\n  db.query(`SELECT a FROM b WHERE x IN (${ids.join(',')})`)")],
 ["js-taint", 1, "reduce", js("  const w = Object.keys(req.query).reduce((s, k) => s + ` AND ${k} = '${req.query[k]}'`, '')\n  db.query('SELECT a FROM b WHERE 1=1' + w)")],
 ["js-taint", 1, "concat method", js(`  db.query("SELECT a FROM b WHERE x = '".concat(q, "'"))`)],
]

describe("text put together in steps", () => {
  it.each(T)("%s %i %s", async (id, want, _name, files) => {
    expect((await run(id, files)).length > 0).toBe(!!want)
  })
})

describe("files of 300 KB and more", () => {
  const route = "def page(request):\n    q = request.GET.get('q')\n    cursor.execute(\"SELECT a FROM b WHERE x = '\" + q + \"'\")\n"
  const filler = "def helper(value):\n    return value + 1\n\n"
  it("reads what a person wrote", async () => {
    expect(await run("py-taint", { "app/views.py": "from django.db import connection\ncursor = connection.cursor()\n" + filler.repeat(9000) + route })).toEqual(["py-taint-sqli"])
  })
  it("leaves out bundles, generated files, types and pages", () => {
    const js = "const a = req.query.a\n".repeat(20_000)
    expect(worthReading("server.js", js)).toBe(true)
    expect(worthReading("api.d.ts", js)).toBe(false)
    expect(worthReading("server.js", "// Code generated by x. DO NOT EDIT\n" + js)).toBe(false)
    expect(worthReading("page.js", "const a = b.c\n".repeat(30_000))).toBe(false)
    expect(worthReading("app.js", "req.query.a;".repeat(40_000))).toBe(false)
    expect(worthReading("server.js", js.repeat(4))).toBe(false)
  })
})

describe("knownText", () => {
  const code = "const a = 'one'\nuse(a)\na = `two`\nuse(a)\na = f()\nuse(a)\n"
  it("is the last text above the line", () => {
    expect([2, 4, 6].map((l) => knownText(code, "a", l))).toEqual(["one", "two", undefined])
    expect(knownText("b.a = 'x'\nif (a == 'y') use(a)", "a", 2)).toBeUndefined()
  })
})

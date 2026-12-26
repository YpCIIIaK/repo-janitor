import { describe, expect, it } from "vitest"
import { jsTaintScanner } from "../../src/scanners/js-taint/index"
import { makeContext } from "../helpers"

/** Ways applications keep a file name in its folder, and look-alikes that do not. `p` is a query parameter. */
const HOLDS = [
  "  const s = path.normalize(p).replace(/^(\\.\\.[\\/\\\\])+/, '')\n  fs.readFileSync(path.join(ROOT, s))",
  "  const s = path.normalize(p).replace(/^(\\.\\.(\\/|\\\\|$))+/, '')\n  fs.readFileSync(path.join(ROOT, s))",
  "  fs.readFileSync(ROOT + path.normalize(p).replace(/^(\\.\\.[\\/\\\\])+/, ''))",
  "  res.sendFile(__dirname + '/files/' + p)",
  "  res.sendFile(`${ROOT}/${p}`)",
  "  res.sendFile(`${ROOT}/a/${req.params.x}.html`)",
  "  if (p.match(/\\.\\./)) return res.end()\n  fs.readFileSync(path.join(ROOT, p))",
  "  if (/\\.\\./.test(p)) return res.end()\n  fs.readFileSync(path.join(ROOT, p))",
  "  if (p.includes('..')) return res.end()\n  fs.readFileSync(path.join(ROOT, p))",
  "  if (p.indexOf('..') !== -1) return res.end()\n  fs.readFileSync(path.join(ROOT, p))",
  "  if (p.split('/').includes('..')) return res.end()\n  fs.readFileSync(path.join(ROOT, p))",
  "  if (p.split(path.sep).some((s) => s === '..')) return res.end()\n  fs.readFileSync(path.join(ROOT, p))",
  "  const n = path.normalize(p)\n  if (n.startsWith('..') || path.isAbsolute(n)) return res.end()\n  fs.readFileSync(path.join(ROOT, n))",
  "  const f = path.resolve(ROOT, p)\n  if (!f.startsWith(ROOT + path.sep)) return res.end()\n  fs.readFileSync(f)",
  "  const f = path.resolve(ROOT, p), rel = path.relative(ROOT, f)\n  if (rel.startsWith('..') || path.isAbsolute(rel)) return res.end()\n  fs.readFileSync(f)",
  "  const f = path.join(ROOT, p)\n  if (f.indexOf(ROOT + '/') !== 0) return res.end()\n  fs.readFileSync(f)",
  "  const f = path.join(ROOT, p)\n  if (path.dirname(f) !== ROOT) return res.end()\n  fs.readFileSync(f)",
  "  p = p.replace(/[^\\w.-]/g, '')\n  fs.readFileSync(path.join(ROOT, p))",
  "  p = p.replace(/[\\/\\\\]/g, '_')\n  fs.readFileSync(path.join(ROOT, p + '.json'))",
  "  p = p.replaceAll('/', '_')\n  fs.readFileSync(path.join(ROOT, p + '.json'))",
  "  const ok = fs.readdirSync(ROOT)\n  if (!ok.includes(p)) return res.end()\n  fs.readFileSync(path.join(ROOT, p))",
  "  if (p !== path.basename(p)) return res.end()\n  fs.readFileSync(path.join(ROOT, p))",
  "  const f = path.resolve(ROOT, p)\n  if (path.commonPrefix && 0) {}\n  if (!f.startsWith(path.resolve(ROOT) + '/')) { throw new Error('x') }\n  fs.readFileSync(f)",
  "  const f = fs.realpathSync(path.join(ROOT, p))\n  if (!f.startsWith(ROOT)) return res.end()\n  fs.readFileSync(f)",
  "  const f = path.join(ROOT, p)\n  const inside = f.startsWith(ROOT + path.sep)\n  if (!inside) return res.end()\n  fs.readFileSync(f)",
  "  const f = path.join(ROOT, p)\n  const inside = f === ROOT || f.startsWith(ROOT + path.sep)\n  if (!inside) return res.end()\n  fs.readFileSync(f)",
  "  const u = new URL('file://' + p)\n  fs.readFileSync(ROOT + u.pathname)",
  "  const u = new URL(req.url, 'http://x')\n  fs.readFileSync(ROOT + u.pathname)",
  "  fs.readFileSync(path.join(ROOT, path.posix.normalize('/' + p)))",
  "  fs.readFileSync(path.join(ROOT, path.join('/', p)))",
  "  fs.readFileSync(path.join(ROOT, path.resolve('/', p)))",
  "  if (req.query.p.includes('..')) return res.end()\n  fs.readFileSync(path.join(ROOT, req.query.p))",
  "  if (typeof p !== 'string' || p.includes('..') || p.includes('/')) return res.end()\n  fs.readFileSync(`${ROOT}/${p}`)",
]

const ESCAPES = [
  "  fs.readFileSync(path.join(ROOT, p.replace(/^(\\.\\.[\\/\\\\])+/, '')))",
  "  fs.readFileSync(path.normalize(p).replace(/^(\\.\\.[\\/\\\\])+/, ''))",
  "  res.sendFile(path.join(ROOT, p))",
  "  res.sendFile(p)",
  "  res.sendFile(path.join(ROOT, `a/${p}`))",
  "  res.sendFile(path.resolve(`${ROOT}/${p}`))",
  "  const f = path.join(ROOT, p)\n  res.sendFile(f + '.html')",
  "  res.download(`${ROOT}/${p}`)",
  "  p = p.replace('../', '')\n  fs.readFileSync(path.join(ROOT, p))",
  "  if (p.includes('..')) return res.end()\n  fs.readFileSync(path.join(ROOT, decodeURIComponent(p)))",
  "  if (p.match(/\\.\\./)) return res.end()\n  const q = decodeURIComponent(p)\n  fs.readFileSync(path.join(ROOT, q))",
  "  const u = new URL(req.url, 'http://x')\n  fs.readFileSync(ROOT + decodeURIComponent(u.pathname))",
  "  if (/\\.\\./.test(p)) return res.end()\n  fs.readFileSync(p)",
  "  if (/\\.\\./.test(p)) return res.end()\n  fs.readFileSync(path.resolve(ROOT, p))",
  "  if (/\\.\\./.test(p)) return res.end()\n  fs.readFileSync('/' + p)",
  "  if (/^\\.\\./.test(p)) return res.end()\n  fs.readFileSync(path.join(ROOT, p))",
  "  if (/\\.\\.\\/foo/.test(p)) return res.end()\n  fs.readFileSync(path.join(ROOT, p))",
  "  if (!/\\.\\./.test(p)) return res.end()\n  fs.readFileSync(path.join(ROOT, p))",
  "  p = p.replace(/\\.\\.\\//g, '')\n  fs.readFileSync(path.join(ROOT, p))",
  "  p = p.replace(/\\.\\./, '')\n  fs.readFileSync(path.join(ROOT, p))",
  "  p = p.replace(/\\.\\./g, '').replace(/x/g, '')\n  fs.readFileSync(path.join(ROOT, p))",
  "  p = p.replace(/\\//, '_')\n  fs.readFileSync(path.join(ROOT, p))",
  "  fs.readFileSync(path.join('/', p))",
  "  fs.readFileSync(path.resolve('/', p))",
  "  fs.readFileSync(path.join(ROOT, path.normalize(p)))",
  "  fs.readFileSync(path.join(ROOT, path.join('/a', p)))",
  "  res.sendFile('/' + p)",
  "  res.sendFile(`/${p}`)",
  "  if (req.query.q.includes('..')) return res.end()\n  fs.readFileSync(path.join(ROOT, req.query.p))",
  "  const names = req.body.names\n  if (!names.includes(p)) return res.end()\n  fs.readFileSync(path.join(ROOT, p))",
  "  require('child_process').exec('ls ' + path.join(ROOT, p.replace(/\\//g, '')))",
  "  if (p.includes('..')) return res.end()\n  require('child_process').exec('ls ' + ROOT + p)",
]

const HEAD = "const express = require('express'), path = require('path'), fs = require('fs')\nconst app = express()\nconst ROOT = path.join(__dirname, 'files')\napp.get('/f/:x', async (req, res) => {\n  let p = req.query.p\n"
const shown = async (body: string) => (await jsTaintScanner.run(makeContext({ files: { "a.js": `${HEAD}${body}\n})\n` } }))).some((i) => i.confidence !== "low")

describe("js-taint: file names kept in a folder", () => {
  it.each(HOLDS)("quiet: %s", async (body) => { expect(await shown(body)).toBe(false) })
  it.each(ESCAPES)("reported: %s", async (body) => { expect(await shown(body)).toBe(true) })
})

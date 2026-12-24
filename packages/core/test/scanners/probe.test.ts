import { describe, expect, it } from "vitest"
import { defaultScanners, addonScanners } from "../../src/index"
import type { ScanContext } from "../../src/scanner"

async function run(id: string, files: Record<string, string>) {
  const scanner = [...defaultScanners, ...addonScanners].find((s) => s.id === id)!
  const ctx = { files: Object.keys(files), readFile: async (f: string) => files[f] ?? null, log() {}, git: { blameAgeDays: async () => 0 } } as unknown as ScanContext
  const got = (await scanner.run(ctx)).filter((i) => /redirect|ssrf/.test(i.rule ?? "") && i.confidence !== "low")
  return got.map((i) => /lets `([^`]+)` through/.exec(i.detail ?? "")?.[1] ?? i.rule).join(" ")
}
const js = (check: string, more = "", sink = "res.redirect(next)") =>
  run("js-taint", { "a.js": `const app = require('express')()\n${more}\napp.get('/', (req, res) => {\n  const next = req.query.next\n  ${check}\n  ${sink}\n})\n` })
const py = (check: string, more = "", sink = "return redirect(target)", also: Record<string, string> = {}) =>
  run("py-taint", { ...also, "a.py": `import re, requests\nfrom urllib.parse import urlparse, urljoin\nfrom flask import Flask, request, redirect, abort\napp = Flask(__name__)\n${more}\n@app.route('/')\ndef v():\n    target = request.args.get('next')\n    ${check}\n    ${sink}\n` })

describe("checks are tried, not trusted (JavaScript)", () => {
  it("a helper that looks for two slashes misses a backslash", async () => {
    const f = "function isSafeRedirect(url) {\n  if (typeof url !== 'string') throw new TypeError('x')\n  if (/\\/\\//.test(url)) return false\n  return !/^[a-z][a-z\\d+\\-.]*:/i.test(url)\n}"
    expect(await js("if (!isSafeRedirect(next)) return res.sendStatus(400)", f)).toBe("/\\evil.example")
  })
  it("the same helper in another file", async () => {
    const files = {
      "a.ts": "import { isSafeUrl } from './u'\nimport express from 'express'\nconst app = express()\napp.get('/', (req, res) => {\n  const next = req.query.next as string\n  if (!isSafeUrl(next)) { res.status(400).end(); return }\n  res.redirect(next)\n})\n",
      "u.ts": "export const isSafeUrl = (u: string): boolean => u.startsWith('/') && !u.startsWith('//')\n",
    }
    expect(await run("js-taint", files)).toBe("/\\evil.example")
    files["u.ts"] = "export const isSafeUrl = (u: string): boolean => u.startsWith('/') && !u.startsWith('//') && !u.startsWith('/\\\\')\n"
    expect(await run("js-taint", files)).toBe("")
  })
  it("a check that compares the parsed origin holds", async () => {
    expect(await js("if (!isSafeUrl(next)) return res.sendStatus(400)", "function isSafeUrl(u) { try { return new URL(u, 'https://my.app').origin === 'https://my.app' } catch { return false } }")).toBe("")
  })
  it("a site named without its end", async () => {
    expect(await js("if (!isAllowedUrl(next)) return res.sendStatus(400)", "const OK = [/^https?:\\/\\/(www\\.)?good\\.com/i]\nfunction isAllowedUrl(u) { return OK.some((p) => p.test(u)) }")).toBe("https://good.com.evil.example/")
    expect(await js("if (!isAllowedUrl(next)) return res.sendStatus(400)", "const OK = [/^https?:\\/\\/(www\\.)?good\\.com\\//i]\nfunction isAllowedUrl(u) { return OK.some((p) => p.test(u)) }")).toBe("")
  })
  it("internal addresses the list forgot", async () => {
    const f = (list: string) => `function isPrivateUrl(u) { const h = new URL(u).hostname; return ${list} }`
    expect(await js("if (isPrivateUrl(next)) return res.sendStatus(400)", f("h === 'localhost' || h.startsWith('127.')"), "fetch(next, { redirect: 'manual' })")).toBe("http://[::1]/")
    const all = "h === 'localhost' || h.startsWith('[') || /^(127|10|0)\\.|^169\\.254\\.|^192\\.168\\.|^172\\.(1[6-9]|2\\d|3[01])\\./.test(h)"
    expect(await js("if (isPrivateUrl(next)) return res.sendStatus(400)", f(all), "fetch(next, { redirect: 'manual' })")).toBe("")
  })
  it("a check that rests on something unknown is left alone", async () => {
    expect(await js("if (!isSafeUrl(next)) return res.sendStatus(400)", "function isSafeUrl(u) { return config.allowed.some((h) => u.startsWith(h)) }")).toBe("")
    expect(await js("if (!isSafeUrl(next)) return res.sendStatus(400)", "const { isSafeUrl } = require('some-lib')")).toBe("")
  })
})

describe("checks are tried, not trusted (Python)", () => {
  it("no scheme and no host, as urlparse sees it: a hole only where the backslash is sent raw", async () => {
    const f = "def is_safe_url(url):\n    parts = urlparse(url)\n    return not parts.netloc and not parts.scheme\n"
    expect(await py("if not is_safe_url(target):\n        abort(400)", f)).toBe("")
    for (const [pin, want] of [["Flask==2.3.2", "/\\evil.example"], ["werkzeug>=2.0,<3", "/\\evil.example"], ["Flask==3.1.0", ""], ["flask>=2.0", ""]])
      expect(await py("if not is_safe_url(target):\n        abort(400)", f, undefined, { "requirements.txt": `requests==2.0.1\n${pin}\n` })).toBe(want)
  })
  it("no host is not enough: a scheme with three slashes", async () => {
    expect(await py("if not is_safe_url(target):\n        abort(400)", "def is_safe_url(url):\n    return not urlparse(url).netloc\n")).toBe("https:///evil.example")
  })
  it("urljoin with our own host", async () => {
    const f = "def is_safe_url(t):\n    ref = urlparse(request.host_url)\n    test = urlparse(urljoin(request.host_url, t))\n    return test.scheme in ('http', 'https') and ref.netloc == test.netloc\n"
    expect(await py("if not is_safe_url(target):\n        return abort(400)", f)).toBe("https:///evil.example")
    expect(await py("if not is_safe_url(target):\n        return abort(400)", f.replace("def is_safe_url(t):\n", "def is_safe_url(t):\n    t = t.replace('\\\\', '/')\n"))).toBe("https:///evil.example")
  })
  it("a check that holds, a list, and an unknown", async () => {
    expect(await py("if not is_safe_url(target):\n        abort(400)", "def is_safe_url(u):\n    return re.match(r'^/[a-z]', u) is not None\n")).toBe("")
    expect(await py("if target not in ('/a', '/b'):\n        abort(400)")).toBe("")
    expect(await py("if not is_safe_url(target):\n        abort(400)", "def is_safe_url(u):\n    return urlparse(u).netloc in app.config['HOSTS']\n")).toBe("")
  })
})

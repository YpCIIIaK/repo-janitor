import { describe, expect, it } from "vitest"
import { pinnedSite, weakRedirectCheck } from "../../src/scanners/redirect-check"
import { jsTaintScanner } from "../../src/scanners/js-taint"
import { pyTaintScanner } from "../../src/scanners/py-taint"
import { makeContext } from "../helpers"

const rules = async (files: Record<string, string>) =>
  [...(await jsTaintScanner.run(makeContext({ files }))), ...(await pyTaintScanner.run(makeContext({ files })))].filter((i) => i.confidence !== "low").map((i) => `${i.rule}@${i.location}`)

describe("redirect checks that let another site through", () => {
  it("a leading slash or a missing netloc is not enough; a second look is", () => {
    expect(weakRedirectCheck(`if (next.startsWith('/')) res.redirect(next)`)).toBe(true)
    expect(weakRedirectCheck(`if not urlparse(next).netloc:\n  return redirect(next)`)).toBe(true)
    expect(weakRedirectCheck(`if (next.startsWith('/') && !next.startsWith('//')) res.redirect(next)`)).toBe(false)
    expect(weakRedirectCheck(`if (next.startsWith('/') && next[1] !== '/') res.redirect(next)`)).toBe(false)
    expect(weakRedirectCheck(`if urlparse(next).netloc != request.host:\n  abort(400)`)).toBe(false)
    expect(weakRedirectCheck(`if (next.startsWith('/app/')) res.redirect(next)`)).toBe(false)
    expect(weakRedirectCheck(`if (isSafeRedirect(next) && next.startsWith('/')) res.redirect(next)`)).toBe(false)
    expect(weakRedirectCheck(`// must startsWith('/')\nres.redirect(next)`)).toBe(false)
  })

  it("JavaScript and Python handlers", async () => {
    const js = (c: string) => ({ "a.js": `const app = require('express')()\napp.get('/l', (req, res) => {\n  const next = req.query.next\n  if (${c}) return res.redirect(next)\n  res.redirect('/')\n})\n` })
    expect(await rules(js(`next.startsWith('/')`))).toEqual(["js-taint-open-redirect-weak-check@a.js:4"])
    // Express sends `/\\evil.com` as it is, and a browser reads the backslash as a slash.
    expect(await rules(js(`next.startsWith('/') && !next.startsWith('//')`))).toEqual(["js-taint-open-redirect-weak-check@a.js:4"])
    expect(await rules(js(`next.startsWith('/') && !next.startsWith('//') && !next.includes('\\\\')`))).toEqual([])
    const py = (c: string) => ({ "a.py": `from flask import Flask, request, redirect\nfrom urllib.parse import urlparse\napp = Flask(__name__)\n@app.route('/l')\ndef l():\n  next_url = request.args.get('next')\n  if ${c}:\n    return redirect(next_url)\n  return redirect('/')\n` })
    expect(await rules(py(`next_url.startswith('/')`))).toEqual(["py-taint-open-redirect-weak-check@a.py:8"])
    expect(await rules(py(`not urlparse(next_url).netloc`))).toEqual(["py-taint-open-redirect-weak-check@a.py:8"])
    expect(await rules(py(`url_has_allowed_host_and_scheme(next_url, None)`))).toEqual([])
  })

  it("Tornado: the request's own path can start with two slashes", async () => {
    const t = (e: string) => ({ "a.py": `import tornado.web\nclass S(tornado.web.RequestHandler):\n  def get(self):\n    self.redirect(${e})\n` })
    expect(await rules(t(`self.request.uri.rstrip('/')`))).toEqual(["py-taint-open-redirect@a.py:4"])
    expect(await rules(t(`"/" + self.request.path.strip("/")`))).toEqual([])
    expect(await rules({ "a.py": `from django.shortcuts import redirect\nclass V(View):\n  def get(self, request):\n    return redirect(self.request.path)\n` })).toEqual([])
  })

  it("a client router and the project's own check are not reported; a capture with fixed punctuation is narrow", async () => {
    expect(await rules({ "a.tsx": `import { useRouter } from "next/navigation"\nexport function C() {\n  const router = useRouter()\n  const n = new URLSearchParams(window.location.search).get("next")\n  if (n.startsWith("/")) router.push(n)\n}\n` })).toEqual([])
    const own = `from flask import Flask, request, redirect\n@app.route('/l')\ndef l():\n  next_url = request.args.get('next')\n  if next_url and is_safe_redirect_url(next_url):\n    return redirect(next_url)\n`
    expect(await rules({ "a.py": own })).toEqual([])
    const dl = (re: string) => ({ "a.js": `const fs = require('fs')\nconst app = require('express')()\napp.use((req, res) => {\n  const m = req.url.match(${re})\n  fs.createReadStream('/data/' + m[1]).pipe(res)\n})\n` })
    expect(await rules(dl(String.raw`/^\/b\/(journal-\d{4}-\d{2}\.json)$/`))).toEqual([])
    expect(await rules(dl(String.raw`/^\/b\/([^/]+)$/`))).toEqual([])
    expect(await rules({ "a.js": dl(String.raw`/^\/b\/([^/]+)$/`)["a.js"].replace("'/data/' + m[1]", "'/data/' + decodeURIComponent(m[1])") })).toEqual(["js-taint-path-traversal@a.js:5"])
    expect(await rules(dl(String.raw`/^\/b\/(.+\.json)$/`))).toEqual(["js-taint-path-traversal@a.js:5"])
    expect(await rules(dl(String.raw`/^\/b\/(\w*\.\.\w*)$/`))).toEqual(["js-taint-path-traversal@a.js:5"])
  })
})

describe("py-taint — Tornado URL groups", () => {
  const app = (pattern: string, imp = "") => ({
    "srv/h.py": `import os\nimport tornado.web\nclass FileHandler(tornado.web.RequestHandler):\n  def get(self, path):\n    with open(os.path.join("/data", path)) as f:\n      self.write(f.read())\n`,
    "srv/app.py": `import tornado.web\nfrom .h import FileHandler\n${imp}app = tornado.web.Application([(r"${pattern}", FileHandler)])\n`,
  })
  it("an open group reaches any file; one segment or word characters do not", async () => {
    expect(await rules(app("/files/(.*)"))).toEqual(["py-taint-path-traversal@srv/h.py:5"])
    expect(await rules(app("/files/(?P<path>.+)"))).toEqual(["py-taint-path-traversal@srv/h.py:5"])
    expect(await rules(app("/files/([^/]+)"))).toEqual([])
    expect(await rules(app("/files/([\\w-]+)"))).toEqual([])
    expect(await rules({ "srv/h.py": app("x")["srv/h.py"] })).toEqual([])
  })
})

describe("checks that hold a redirect to one site", () => {
  it("accepts a whole origin, a dotted suffix and a look at the second slash", () => {
    for (const w of [`if (!x.startsWith('https://good.com/')) x = '/'`, `if not urlparse(x).netloc.endswith('.good.com'):`, `if (/^\\/[a-z]/.test(x)) go(x)`, `if (/^\\/(?!\\/)/.test(x)) go(x)`, `if (!str_starts_with($x, '/') || str_starts_with($x, '//')) $x = '/';`])
      expect(pinnedSite(w), w).toBe(true)
  })
  it("rejects an origin without the slash, a suffix without the dot and a lone slash", () => {
    for (const w of [`if (!x.startsWith('https://good.com')) x = '/'`, `if not urlparse(x).netloc.endswith('good.com'):`, `if (/^\\//.test(x)) go(x)`, `if (x.startsWith('/')) go(x)`, `if (strpos($x, '/') !== 0) $x = '/';`])
      expect(pinnedSite(w), w).toBe(false)
  })
})

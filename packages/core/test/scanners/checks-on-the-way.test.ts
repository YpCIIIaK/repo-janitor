import { describe, expect, it } from "vitest"
import { jsTaintScanner } from "../../src/scanners/js-taint/index"
import { pyTaintScanner } from "../../src/scanners/py-taint/index"
import { phpTaintScanner } from "../../src/scanners/php-taint"
import { makeContext } from "../helpers"

const engines = { js: jsTaintScanner, py: pyTaintScanner, php: phpTaintScanner }
const shown = async (lang: keyof typeof engines, files: Record<string, string>) =>
  (await engines[lang].run(makeContext({ files }))).filter((i) => i.confidence !== "low").map((i) => i.rule!.split("-taint-")[1])

describe("checks on the way — JavaScript", () => {
  const app = (check: string, defs = "", extra: Record<string, string> = {}) =>
    shown("js", { "a.js": `const fs = require('fs')\nfunction go(f) {\n  return fs.readFileSync(f)\n}\n${defs}\nrouter.post('/x', (req, res) => {\n  const { slug, mode } = req.body\n  ${check}\n  go(slug)\n})\n`, ...extra })

  it("a value that is there and bad ends the request", async () => {
    expect(await app("")).toEqual(["path-traversal"])
    expect(await app("if (slug && !/^\\w+$/.test(slug)) return res.end()")).toEqual([])
    expect(await app("if (slug !== undefined && !/^\\w+$/.test(slug)) return res.end()")).toEqual([])
    expect(await app("const updating = slug !== undefined\n  if (!mode || (updating && !/^\\w+$/.test(slug))) return res.end()")).toEqual([])
  })
  it("the same words about another value prove nothing", async () => {
    expect(await app("if (mode && !/^\\w+$/.test(slug)) return res.end()")).toEqual(["path-traversal"])
    expect(await app("const updating = mode !== undefined\n  if (updating && !/^\\w+$/.test(slug)) return res.end()")).toEqual(["path-traversal"])
    expect(await app("if (slug || !/^\\w+$/.test(slug)) return res.end()")).toEqual([]) // empty from here on
    expect(await app("if (!slug || !/\\w+/.test(slug)) return res.end()")).toEqual(["path-traversal"])
  })
  it("a check of several statements", async () => {
    const def = (body: string) => `function isGood(x) {\n${body}\n}`
    const use = "if (!isGood(slug)) return res.end()"
    expect(await app(use, def("  if (typeof x !== 'string') return false\n  const t = x.trim()\n  if (!t) return false\n  return /^[a-z]+$/.test(t)"))).toEqual([])
    expect(await app(use, def("  if (!/^[a-z]+$/.test(x)) return false\n  return true"))).toEqual([])
    expect(await app(use, def("  if (/^[a-z]+$/.test(x)) return true\n  return false"))).toEqual([])
    expect(await app(use, def("  try {\n    return /^[a-z]+$/.test(x)\n  } catch {\n    return false\n  }"))).toEqual([])
    // One way to a yes that proves nothing is enough.
    expect(await app(use, def("  if (x.length > 5) return true\n  return /^[a-z]+$/.test(x)"))).toEqual(["path-traversal"])
    expect(await app(use, def("  if (!/^[a-z]+$/.test(x)) console.log('odd')\n  return true"))).toEqual(["path-traversal"])
    expect(await app(use, def("  for (const c of x) { if (c === '/') return true }\n  return /^[a-z]+$/.test(x)"))).toEqual(["path-traversal"])
  })
  it("a pattern and a check from other files", async () => {
    const files = { "check.js": "const { NAME_RE } = require('./consts')\nfunction matches(x) {\n  return NAME_RE.test(x)\n}\nmodule.exports = { matches }\n", "consts.js": "const PART = '[a-z]+'\nconst NAME_RE = new RegExp(`^v-(${PART})$`)\nmodule.exports = { NAME_RE }\n" }
    expect(await app("if (!matches(slug)) return res.end()", "const { matches } = require('./check')", files)).toEqual([])
    expect(await app("if (!matches(slug)) return res.end()", "const { matches } = require('./check')", { ...files, "consts.js": "const NAME_RE = new RegExp('[a-z]+')\nmodule.exports = { NAME_RE }\n" })).toEqual(["path-traversal"])
  })
  it("a message whose sender was asked for", async () => {
    const page = (check: string) => shown("js", { "a.js": `window.addEventListener('message', (event) => {\n  ${check}\n  const data = event.data\n  document.body.innerHTML = data.html\n})\n` })
    expect(await page("")).toEqual(["xss"])
    expect(await page("if (event.origin !== config.api.url) return")).toEqual([])
    expect(await page("if (event.origin === 'null') return")).toEqual(["xss"])
  })
})

describe("checks on the way — Python", () => {
  const app = (check: string, defs = "", extra: Record<string, string> = {}) =>
    shown("py", { "a.py": `import re\nfrom flask import request\n${defs}\n\ndef go(f):\n    return open(f).read()\n\n@app.route('/x', methods=['POST'])\ndef x():\n    slug = request.form['slug']\n    mode = request.form['mode']\n    ${check}\n    return go(slug)\n`, ...extra })

  it("a value that is there and bad ends the request", async () => {
    expect(await app("pass")).toContain("path-traversal")
    expect(await app("if slug and not re.fullmatch(r'[a-z]+', slug): return ''")).toEqual([])
    expect(await app("if slug is not None and not re.fullmatch(r'[a-z]+', slug): return ''")).toEqual([])
    expect(await app("if mode and not NAME.fullmatch(mode): return ''", "NAME = re.compile(r'[a-z]+')")).toContain("path-traversal")
  })
  it("the project's own check, read to its end", async () => {
    const def = (body: string) => `def good(x):\n${body}\n`
    const use = "if not good(slug): return ''"
    expect(await app(use, def("    if not x:\n        return False\n    x2 = x.strip()\n    return bool(NAME.match(x2))"))).toContain("path-traversal")
    expect(await app(use, `NAME = re.compile(r'^[a-z]+$')\n${def("    if not x:\n        return False\n    t = x.strip()\n    return NAME.match(t)")}`)).toEqual([])
    expect(await app(use, def("    if len(x) > 5:\n        return True\n    return re.fullmatch(r'[a-z]+', x)"))).toContain("path-traversal")
    expect(await app(use, def("    try:\n        return re.fullmatch(r'[a-z]+', x)\n    except ValueError:\n        return False"))).toEqual([])
  })
  it("one that raises", async () => {
    const def = (cond: string) => `def settle(x):\n    if ${cond}:\n        raise ValueError(x)\n`
    expect(await app("settle(slug)", def("not re.fullmatch(r'[a-z]+', x)"))).not.toContain("path-traversal")
    expect(await app("settle(slug)", def("not re.search(r'[a-z]+', x)"))).toContain("path-traversal")
    expect(await app("settle(mode)", def("not re.fullmatch(r'[a-z]+', x)"))).toContain("path-traversal")
  })
})

describe("checks on the way — PHP", () => {
  const open = "path-traversal"
  it("a value that is there and bad ends the request", async () => {
    const page = (check: string) => shown("php", { "a.php": `<?php\n$f = $_GET['folder'];\n${check}\necho file_get_contents($f);\n` })
    expect(await page("")).toContain(open)
    expect(await page("if ($f && !preg_match('/^[a-z]+$/', $f)) die();")).not.toContain(open)
    expect(await page("if (isset($f) && !preg_match('/^[a-z]+$/', $f)) die();")).not.toContain(open)
    expect(await page("if ($f !== '' && !in_array($f, ['a', 'b'], true)) die();")).not.toContain(open)
    expect(await page("if ($g && !preg_match('/^[a-z]+$/', $g)) die();")).toContain(open)
    expect(await page("if (!isset($f)) { echo 'none'; }")).toContain(open)
    expect(await page("if ($f === '') { echo 'none'; }")).toContain(open)
  })
  const ctl = (head: string, body: string) => `<?php\nclass FilesController {\n  public function show(${head}) {\n${body}\n  }\n}\n`
  it("Laravel: rules that hold for a closure, and rules merged with others", async () => {
    const read = (rule: string) => shown("php", { "a.php": ctl("Request $request", `    $request->validate(['f' => ['nullable', '${rule}']]);\n    return cache()->remember('k', 5, function () use ($request) {\n      return file_get_contents($request->input('f'));\n    });`) })
    expect(await read("in:a,b")).toEqual([])
    expect(await read("max:20")).toContain(open)
    const form = (rule: string, field = "f") => shown("php", {
      "a.php": ctl("FileRequest $request", `    $data = $request->validated();\n    return file_get_contents($data['${field}']);`),
      "FileRequest.php": `<?php\nclass FileRequest extends FormRequest {\n  public function rules(): array {\n    return array_merge(['f' => ['required', '${rule}']], $this->common());\n  }\n}\n`,
    })
    expect(await form("regex:/^[a-z]+$/")).toEqual([])
    expect(await form("max:20")).toContain(open)
    expect(await form("regex:/^[a-z]+$/", "other")).toContain(open)
  })
  it("Laravel: the type of a file, asked in the request of whoever hands it over", async () => {
    const run = (rule: string) => shown("php", {
      "app/StoreFile.php": "<?php\nclass StoreFile {\n  public function handle($file) {\n    return $file->storeAs('x', 'a.'.$file->getClientOriginalExtension(), 'public');\n  }\n}\n",
      "app/FileController.php": "<?php\nclass FileController {\n  public function store(FileRequest $request, StoreFile $store) {\n    return $store->handle($request->file('f'));\n  }\n}\n",
      "app/FileRequest.php": `<?php\nclass FileRequest extends FormRequest {\n  public function rules(): array {\n    return ['f' => ['required', '${rule}']];\n  }\n}\n`,
    })
    expect(await run("max:20")).toContain("unrestricted-upload")
    expect(await run("mimes:jpg,png")).not.toContain("unrestricted-upload")
  })
  it("Symfony: a constraint on the field of the form", async () => {
    const run = (rule: string) => shown("php", { "a.php": ctl("Request $request", `    $form = $this->createFormBuilder()->add('dir', TextType::class, [${rule}])->add('other', TextType::class)->getForm();\n    $form->handleRequest($request);\n    $name = $form->get('dir')->getData();\n    mkdir('/srv/'.$name);`) })
    expect(await run("")).toContain(open)
    expect(await run("'constraints' => [new Assert\\\\NotBlank()]".replace("\\\\", "\\"))).toContain(open)
    expect(await run("'constraints' => [new Assert\\\\Regex(pattern: self::NAME)]".replace("\\\\", "\\"))).toEqual([])
  })
})

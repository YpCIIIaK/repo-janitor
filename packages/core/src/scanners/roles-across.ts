/**
 * The check for an administrator often stands in another file: the route that names the handler, the place that
 * mounts the router, a parent class, a page included at the top, the only page that includes this one.
 *
 * Only a check counts. A folder or a class called `admin` says what its author had in mind, not who gets in: a
 * router mounted under `/api/admin` with nothing in front of it is open to everyone. And every way in has to be
 * checked; one open route is enough for an attacker.
 */
export type Contents = ReadonlyMap<string, string>
/** The text that shows a check for an administrator, or nothing. */
export type Shows = (text: string) => string | undefined

const esc = (s: string) => s.replace(/[$.*+?^{}()|[\]\\]/g, "\\$&")
const indentOf = (l: string) => /^\s*/.exec(l)![0].replace(/\t/g, "    ").length
const dirOf = (file: string) => file.split("/").slice(0, -1).join("/")
function joined(dir: string, rel: string): string {
  const out = dir ? dir.split("/") : []
  for (const p of rel.split("/")) if (p === "..") out.pop(); else if (p && p !== ".") out.push(p)
  return out.join("/")
}
function memo<T extends object, R>(make: (key: T) => R): (key: T) => R {
  const kept = new WeakMap<T, R>()
  return (key) => { if (!kept.has(key)) kept.set(key, make(key)); return kept.get(key)! }
}

// ── JavaScript ──────────────────────────────────────────────────────────────────────────────────────────────

const stem = (file: string) => file.replace(/\.[cm]?[jt]sx?$/, "").replace(/\/index$/, "")
interface Import { from: string; spec: string; names: string }
/** Who imports a module of the project, by the module's path without its extension. */
const importers = memo((contents: Contents) => {
  const own = new Map<string, string>(), out = new Map<string, Import[]>()
  for (const f of contents.keys()) if (/\.[cm]?[jt]sx?$/.test(f)) own.set(stem(f), f)
  for (const [from, c] of contents) {
    if (!/\.[cm]?[jt]sx?$/.test(from) || !/\.(?:get|post|put|patch|delete|all|use|route)\s*\(/.test(c)) continue
    for (const m of c.matchAll(/(?:(?:import|const|let|var)\s+([^;'"=]{1,900}?)\s*(?:from|=\s*(?:await\s+)?(?:require|import)\()\s*|\brequire\(\s*)['"]([^'"\n]+)['"]/g)) {
      const spec = m[2]!, path = stem(joined(dirOf(from), spec))
      const to = spec.startsWith(".") ? own.get(path) : /^[@~]\//.test(spec) ? [...own].find(([s]) => s.endsWith(`/${stem(spec.slice(2))}`))?.[1] : undefined
      if (to && to !== from) out.set(to, [...(out.get(to) ?? []), { from, spec, names: m[1] ?? "" }])
    }
  }
  return out
})

const VERB = /([\w$]+)\s*\.\s*(get|post|put|patch|delete|all|route|use)\s*\(\s*(?:(['"`])([^'"`]*)\3)?/
/** `/:any/admin{/*rest}` covers `/1/admin/users`. */
function covers(guard: string, verb: string, path: string): boolean {
  const cut = guard.replace(/\/?(?:\{|\*|\(\.\*\)).*$/, ""), open = verb === "use" || cut !== guard
  const re = cut.split("/").map((p) => p.startsWith(":") ? "[^/]+" : esc(p)).join("/")
  return new RegExp(`^${re.replace(/\/$/, "")}${open ? "(?:/|$)" : "/?$"}`).test(path)
}
/** `app.use(requireAdmin)` or `app.all("/admin/*", requireAdmin)` above a route of the same router. */
function guardAbove(lines: string[], at: number, router: string, path: string, shows: Shows): string | undefined {
  for (let i = 0; i < at; i++) {
    const m = VERB.exec(lines[i]!)
    if (!m || m[1] !== router || m[2] !== "use" && m[2] !== "all" || /^\s*(?:\/\/|\*)/.test(lines[i]!)) continue
    if (m[4] !== undefined ? !covers(m[4], m[2]!, path) : m[2] !== "use") continue
    // `app.use("/admin", requireAdmin, adminRouter)` guards what it mounts; the rest of the address as well.
    const why = shows(lines[i]!.slice(m.index + m[0].length))
    if (why) return why
  }
  return undefined
}
/** The names a module goes by in a file that imports it: `users`, `users.update`, `{ update }`, `require("./users").update`. */
function mentions(content: string, imp: Import, name: string | undefined): RegExp | undefined {
  const forms: string[] = [], n = imp.names.trim()
  if (name) forms.push(`require\\(\\s*['"]${esc(imp.spec)}['"]\\s*\\)\\.${esc(name)}\\b`)
  else forms.push(`require\\(\\s*['"]${esc(imp.spec)}['"]\\s*\\)`)
  const braces = /\{([^}]*)\}/.exec(n)?.[1]
  if (braces) for (const part of braces.split(",")) {
    const [a, b] = part.trim().replace(/^type\s+/, "").split(/\s+as\s+|\s*:\s*/)
    if (a && (!name || a === name)) forms.push(`(?<![.\\w$'"/-])${esc(b ?? a)}\\b`)
  }
  const whole = /^(?:\*\s+as\s+)?([\w$]+)/.exec(n)?.[1]
  if (whole) {
    const all = [whole, ...[...content.matchAll(new RegExp(`([\\w$]+)\\s*=\\s*new\\s+${esc(whole)}\\b`, "g"))].map((m) => m[1]!)]
    for (const w of all) forms.push(name ? `(?<![.\\w$'"/-])${esc(w)}\\.${esc(name)}\\b` : `(?<![.\\w$'"/-])${esc(w)}\\b`)
  }
  return forms.length ? new RegExp(forms.join("|")) : undefined
}

/** Every route of other files that names this handler (or mounts this router) stands behind a check. */
function everyUse(contents: Contents, file: string, name: string | undefined, path: string, shows: Shows, depth: number): string | undefined {
  let why: string | undefined
  for (const imp of importers(contents).get(file) ?? []) {
    const content = contents.get(imp.from)!, re = mentions(content, imp, name)
    if (!re) continue
    const lines = content.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i]!
      if (/^\s*(?:\/\/|\*|import\b)/.test(l) || !re.test(l)) continue
      let from = i
      while (from >= 0 && i - from < 14 && !VERB.test(lines[from]!)) from--
      const route = from >= 0 && i - from < 14 ? VERB.exec(lines[from]!) : null
      // The import itself, `const users = new Users()`, one name of a list.
      if (!route) { if (/\brequire\(|=\s*new\s/.test(l) || /^\s*[\w$]+(?:\s*:\s*[\w$]+)?,?\s*$/.test(l)) continue; return undefined }
      const text = [lines[from]!.slice(route.index + route[0].length), ...lines.slice(from + 1, i + 1)].join("\n")
      const upto = text.slice(0, Math.max(0, text.search(re)))
      const full = `${route[4] ?? ""}${name ? "" : path}`
      const hit = shows(upto) ?? guardAbove(lines, from, route[1]!, full, shows) ?? (depth < 3 ? everyUse(contents, imp.from, undefined, full, shows, depth + 1) : undefined)
      if (!hit) return undefined
      why = hit
    }
  }
  return why
}

const NAMED = /^\s*(?:export\s+)?(?:default\s+)?(?:(?:const|let|var)\s+|(?:module\.)?exports\.|(?:public\s+|static\s+)*(?:async\s+)?(?:function\s+)?)([\w$]+)\s*(?:(?::[^=]+)?=\s*(?:[\w.]+\(\s*)?(?:async\s*)?(?:function\b[^(]*)?|:\s*(?:async\s*)?(?:function\b[^(]*)?)?\(?\s*\(?[^)]*\b(?:req|request|ctx|context)\b/

export function jsAcross(contents: Contents, file: string, lines: string[], at: number, shows: Shows): string | undefined {
  // A route of this file: the guard has a path, or stands where the router is mounted.
  let seen = indentOf(lines[at] ?? "") + 1, handler: string | undefined
  for (let i = at; i >= 0 && at - i < 500; i--) {
    const l = lines[i]!
    if (!l.trim() || indentOf(l) >= seen) continue
    seen = indentOf(l)
    const route = VERB.exec(l)
    if (route && route[4]?.startsWith("/") && route[2] !== "use") return guardAbove(lines, i, route[1]!, route[4], shows) ?? everyUse(contents, file, undefined, route[4], shows, 0)
    const named = NAMED.exec(l)?.[1]
    if (named && !/^(?:if|for|while|switch|catch|return|await)$/.test(named)) handler = named
    if (!seen) break
  }
  return handler && everyUse(contents, file, handler, "", shows, 0)
}

// ── PHP ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** `check_status(ACCESS_ADMINISTRATOR);`, `$this->requireAdmin();`: nobody reads the answer, so the call itself ends the request. */
const DEMANDS = /^\s*(?:(?:\$?\w+|\\?[\w\\]+)(?:->|::))*(?:\w*(?:check|require|verify|ensure|assert|restrict|level|auth|allow|access|must)\w*\([^;=]*(?<![\w$>])\w*(?:ADMIN|SUPER_?USER)\w*[^;]*\)|(?:check|require|verify|ensure|assert|restrict|must\w*)_?\w{0,8}(?:[aA]dmin|[sS]uper[uU]ser)\w*\([^;]*\))\s*;/
type Turns = (lines: string[], from: number, to: number) => string | undefined

/** Read once for a project: big ones have thousands of pages that include each other. */
const pages = memo((contents: Contents) => {
  const lines = new Map<string, string[]>(), includes: { from: string; line: number; text: string }[] = []
  for (const [from, c] of contents) {
    if (!from.endsWith(".php")) continue
    const all = c.split(/\r?\n/)
    lines.set(from, all)
    if (/\b(?:require|include)/.test(c)) all.forEach((text, line) => { if (/\b(?:require|include)(?:_once)?\b/.test(text) && !/^\s*(?:\/\/|#|\*)/.test(text)) includes.push({ from, line, text }) })
  }
  return { lines, includes, known: new Map<string, string | undefined>() }
})
/** What a page checks before a line of it, outside its functions and conditions. */
function pageCheck(contents: Contents, file: string, upto: number, turns: Turns, depth: number): string | undefined {
  if (depth > 3) return undefined
  const { known } = pages(contents), key = `${file}:${upto}:${depth}`
  if (!known.has(key)) known.set(key, readPage(contents, file, upto, turns, depth))
  return known.get(key)
}
function readPage(contents: Contents, file: string, upto: number, turns: Turns, depth: number): string | undefined {
  const { lines: every, includes } = pages(contents), lines = every.get(file) ?? [], end = Math.min(upto, lines.length)
  for (let i = 0; i < end; i++) {
    const l = lines[i]!
    if (/^\S/.test(l)) {
      if (DEMANDS.test(l.replace(/^<\?php\s*/, ""))) return l.trim().slice(0, 80)
      const own = turns(lines, i, i + 1)
      if (own) return own
      const inc = /^(?:<\?php\s*)?(?:require|include)(?:_once)?\b[^;]*?(['"])([^'"$]+\.php)\1\s*\)?\s*;/.exec(l)?.[2]
      const to = inc && [joined(dirOf(file), inc), inc.replace(/^(?:\.{0,2}\/)+/, "")].find((p) => contents.has(p))
      const by = to && pageCheck(contents, to, Infinity, turns, depth + 1)
      if (by) return by
    }
  }
  // `if (!defined("ROOT")) die();`: opened only through the pages that include it.
  if (!/\bdefined\s*\(\s*['"]\w+['"]\s*\)[^;]{0,40}\b(?:die|exit)\b/.test(lines.slice(0, 40).join("\n"))) return undefined
  const parts = file.split("/"), base = parts.pop()!, dir = parts.pop()
  if (!dir) return undefined
  const named = new RegExp(`\\b(?:require|include)(?:_once)?\\b[^;\\n]*(?:['"/]${esc(dir)}/(?:${esc(base)}['"]|['"]\\s*\\.|[^'"\\n]*\\$)|['"]/?${esc(base)}['"])`)
  let why: string | undefined
  for (const { from, line, text } of includes) {
    if (from === file || !text.includes(dir) && !text.includes(base) || !named.test(text)) continue
    const by = pageCheck(contents, from, line, turns, depth + 1)
    if (!by) return undefined
    why = by
  }
  return why
}
export function phpPage(contents: Contents, file: string, at: number, turns: Turns): string | undefined {
  return pageCheck(contents, file, at, turns, 0)
}

const CLASS = /^\s*(?:(?:abstract|final|readonly)\s+)*class\s+(\w+)(?:\s+extends\s+([\\\w]+))?/
const phpClasses = memo((contents: Contents) => {
  const out = new Map<string, { file: string; line: number }>()
  for (const [file, c] of contents) if (file.endsWith(".php") && /\bclass\s/.test(c) && !/(?:^|\/)tests?\//i.test(file)) c.split(/\r?\n/).forEach((l, line) => {
    const n = CLASS.exec(l)?.[1]
    if (n && !out.has(n)) out.set(n, { file, line })
  })
  return out
})
/** What runs before any method of a controller. */
const BEFORE = /\bfunction\s+(?:__construct|initialize|init|beforeFilter|beforeAction|preDispatch|boot|_initialize)\s*\(/
/** Parents of the framework that let only administrators in. */
const OF_ADMINS = /^(?:Mage_Adminhtml_Controller_\w+|\\?Magento\\Backend\\App\\\w+|ModuleAdminController)$/

/** A check in a parent class, or a parent of the admin area that asks for its own login. */
export function phpParents(contents: Contents, lines: string[], at: number, turns: Turns, shows: Shows): string | undefined {
  let here = lines, line = at
  for (let depth = 0; depth < 6; depth++) {
    const m = CLASS.exec(here[line]!)
    if (!m) return undefined
    for (let i = line + 1; i < here.length && !CLASS.test(here[i]!); i++) {
      if (!BEFORE.test(here[i]!)) continue
      const own = indentOf(here[i]!)
      let end = i + 1
      while (end < here.length && !(indentOf(here[end]!) <= own && /^\s*\}/.test(here[end]!))) end++
      const body = here.slice(i, end), flat = body.filter((l) => !/->(?:only|except)\(/.test(l) && !/^\s*(?:\/\/|\*|#)/.test(l))
      const by = turns(here, i, end) ?? shows(flat.join("\n")) ?? flat.find((l) => DEMANDS.test(l))?.trim().slice(0, 80)
      if (by) return by
      if (/Admin|Backend/.test(m[1]!) && /['"]Authentication\.Authentication['"]|\b(?:requireLogin|checkLogin|requireAuth\w*)\s*\(/.test(flat.join("\n"))) return m[1]!
    }
    if (!m[2]) return undefined
    if (OF_ADMINS.test(m[2])) return m[2]
    const next = phpClasses(contents).get(m[2].split("\\").pop()!)
    if (!next) return undefined
    here = contents.get(next.file)!.split(/\r?\n/); line = next.line
  }
  return undefined
}

// ── Python ──────────────────────────────────────────────────────────────────────────────────────────────────

const pyClasses = memo((contents: Contents) => {
  const out = new Map<string, { file: string; line: number }[]>()
  for (const [file, c] of contents) if (file.endsWith(".py") && /^class\s/m.test(c)) c.split(/\r?\n/).forEach((l, line) => {
    const n = /^class\s+(\w+)/.exec(l)?.[1]
    if (n) out.set(n, [...(out.get(n) ?? []), { file, line }])
  })
  return out
})
/** `class View(StaffView)`, where the parent lets only staff in. */
export function pyParents(contents: Contents, file: string, line: string, shows: Shows, depth = 0): string | undefined {
  const parents = /^\s*class\s+\w+\s*\(([^)]*)\)/.exec(line)?.[1]?.split(",").map((p) => p.trim().split(".").pop()!) ?? []
  for (const p of parents) {
    const all = pyClasses(contents).get(p) ?? [], def = all.find((d) => d.file === file) ?? (all.length === 1 ? all[0] : undefined)
    if (!def || depth > 4) continue
    const lines = contents.get(def.file)!.split(/\r?\n/), body: string[] = []
    for (let k = def.line + 1; k < lines.length && (!lines[k]!.trim() || indentOf(lines[k]!) > 0); k++) body.push(lines[k]!)
    const deco: string[] = []
    for (let k = def.line - 1; k >= 0 && /^@/.test(lines[k]!); k--) deco.push(lines[k]!)
    // Only what covers every request: the class itself, `dispatch`, the list of permissions.
    const before = body.flatMap((l, k) => /^\s+def\s+dispatch\b/.test(l) ? body.slice(Math.max(0, k - 3), k).filter((x) => /^\s*@/.test(x)) : /^\s+permission_classes\b/.test(l) ? [l] : [])
    const by = shows([...deco, lines[def.line]!, ...before].join("\n")) ?? pyParents(contents, def.file, lines[def.line]!, shows, depth + 1)
    if (by) return by
  }
  return undefined
}
/** `app.include_router(users.router, dependencies=[Depends(require_admin)])`, wherever this file's router is included. */
export function pyIncluded(contents: Contents, file: string, shows: Shows): string | undefined {
  const known = included(contents)
  if (!known.has(file)) known.set(file, whereIncluded(contents, file, shows))
  return known.get(file)
}
const included = memo((_: Contents) => new Map<string, string | undefined>())
function whereIncluded(contents: Contents, file: string, shows: Shows): string | undefined {
  const mod = file.replace(/(?:\/__init__)?\.py$/, "").split("/").pop()!, own = contents.get(file) ?? ""
  if (!/\bAPIRouter\(/.test(own)) return undefined
  let why: string | undefined
  for (const [from, c] of contents) {
    if (from === file || !from.endsWith(".py") || !c.includes("include_router") || !new RegExp(`\\b${esc(mod)}\\b`).test(c)) continue
    const alias = new RegExp(`from\\s+[\\w.]*\\b${esc(mod)}\\s+import\\s+\\w+\\s+as\\s+(\\w+)`).exec(c)?.[1]
    for (const m of c.matchAll(/\binclude_router\(((?:[^()]|\((?:[^()]|\([^()]*\))*\))*)\)/g)) {
      const first = m[1]!.trim().split(/[\s,]/)[0]!
      if (first !== alias && !new RegExp(`(?:^|\\.)${esc(mod)}(?:\\.\\w+$|_router$|$)`).test(first)) continue
      const by = shows(m[1]!)
      if (!by) return undefined
      why = by
    }
  }
  return why
}

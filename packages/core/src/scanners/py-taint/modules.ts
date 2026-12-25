import type { Expr, PyNode, Stmt } from "./parse"

/**
 * What a name in a Python file stands for: a library member under its real name
 * (`from os import system as s` → `os.system`), one of the project's functions
 * (across `from .x import y`, `import a.b as c`), a class or a method of one.
 *
 * Only what the text says for certain: an unresolved name stays unresolved, and
 * the engine falls back to its lookup by unique name.
 */
export interface FnDef { name: string; node: Stmt; file: string; content: string; cls?: string }
interface ClassDef { name: string; file: string; content: string; bases: string[]; methods: Map<string, FnDef>; attrs: Map<string, string> }
interface Import { module: string; name?: string }
interface FileInfo { imports: Map<string, Import>; fns: Map<string, FnDef>; classes: Map<string, ClassDef> }

/** Libraries whose members the engine knows by their full name. */
const LIBS = /^(?:os|os\.path|posixpath|ntpath|subprocess|shutil|pickle|cPickle|_pickle|dill|cloudpickle|joblib|marshal|shelve|jsonpickle|yaml|importlib|tarfile|zipfile|io|codecs|aiofiles|torch|numpy|pandas|asyncio|shlex|pipes|html|markupsafe|requests|httpx|urllib|urllib\.request|urllib\.parse|urllib2|base64|binascii|json|copy|pathlib|sqlalchemy|commands|builtins|re|textwrap|PIL|PIL\.Image|hashlib|random|uuid|secrets|time|math)$/

function dotted(n: Expr | undefined): string {
  if (n?.type === "Name") return String(n.id)
  if (n?.type === "Attribute") { const l = dotted(n.value as Expr); return l ? `${l}.${n.attr}` : "" }
  return ""
}

export class Modules {
  private files = new Map<string, FileInfo>()
  private classes = new Map<string, ClassDef[]>()
  private bySuffix = new Map<string, string[]>()
  private reads = new Map<Stmt, boolean>()

  add(file: string, content: string, body: Stmt[]) {
    const info: FileInfo = { imports: new Map(), fns: new Map(), classes: new Map() }
    this.files.set(file, info)
    const mod = file.replace(/\.py$/, "").replace(/\/__init__$/, "")
    const parts = mod.split("/")
    for (let i = 0; i < parts.length; i++) {
      const k = parts.slice(i).join(".")
      const l = this.bySuffix.get(k) ?? []
      l.push(file)
      this.bySuffix.set(k, l)
    }
    const walk = (stmts: Stmt[], top: boolean) => {
      for (const s of stmts ?? []) {
        if (s.type === "Import") {
          for (const a of (s.names as PyNode[]) ?? []) {
            const name = String(a.name)
            if (a.as) info.imports.set(String(a.as), { module: name })
            else info.imports.set(name.split(".")[0], { module: name.split(".")[0] })
          }
        } else if (s.type === "ImportFrom") {
          for (const a of (s.names as PyNode[]) ?? []) info.imports.set(String(a.as ?? a.name), { module: String(s.module ?? ""), name: String(a.name) })
        } else if (s.type === "FunctionDef") {
          if (top) info.fns.set(String(s.name), { name: String(s.name), node: s, file, content })
          // Imports inside a function are the usual way around a cycle.
          walk((s.body as Stmt[]) ?? [], false)
        } else if (s.type === "ClassDef") {
          if (top) this.addClass(info, s, file, content)
        } else for (const k of ["body", "orelse", "final"]) if (Array.isArray(s[k])) walk(s[k] as Stmt[], top)
      }
    }
    walk(body, true)
  }

  private addClass(info: FileInfo, s: Stmt, file: string, content: string) {
    const name = String(s.name)
    const cls: ClassDef = { name, file, content, bases: ((s.bases as PyNode[]) ?? []).map((b) => dotted(b.value as Expr)).filter(Boolean), methods: new Map(), attrs: new Map() }
    for (const m of (s.body as Stmt[]) ?? []) {
      if (m.type !== "FunctionDef") continue
      cls.methods.set(String(m.name), { name: String(m.name), node: m, file, content, cls: name })
      if (m.name !== "__init__") continue
      const types = new Map(((m.params as PyNode[]) ?? []).map((p) => [String(p.name), dotted(p.annotation as Expr)]))
      for (const a of (m.body as Stmt[]) ?? []) {
        if (a.type !== "Assign") continue
        const v = a.value as Expr
        const made = v?.type === "Call" ? dotted(v.func as Expr) : v?.type === "Name" ? types.get(String(v.id)) : ""
        if (made) for (const t of (a.targets as Expr[]) ?? []) if (t.type === "Attribute" && dotted(t.value as Expr) === "self") cls.attrs.set(String(t.attr), made)
      }
    }
    info.classes.set(name, cls)
    const l = this.classes.get(name) ?? []
    l.push(cls)
    this.classes.set(name, l)
  }

  /** `sp.run` → `subprocess.run` after `import subprocess as sp`; anything that is not a known library stays as written. */
  canonical(name: string, file: string): string {
    const [head, ...rest] = name.split(".")
    const imp = this.files.get(file)?.imports.get(head)
    if (!imp) return name
    const full = imp.name ? `${imp.module}.${imp.name}` : imp.module
    if (!LIBS.test(imp.module) && !LIBS.test(full)) return name
    return [full, ...rest].join(".")
  }

  private fileOf(module: string, from: string): string | undefined {
    const dots = /^\.*/.exec(module)![0].length
    if (dots) {
      const dir = from.split("/").slice(0, -dots)
      const base = [...dir, ...module.slice(dots).split(".").filter(Boolean)].join("/")
      return [`${base}.py`, `${base}/__init__.py`].find((f) => this.files.has(f))
    }
    const l = this.bySuffix.get(module)
    if (!l) return undefined
    if (l.length === 1) return l[0]
    // Several packages with the same module name: the one closest to the importing file.
    const near = (f: string) => { const a = f.split("/"), b = from.split("/"); let i = 0; while (a[i] === b[i] && i < a.length) i++; return i }
    return [...l].sort((a, b) => near(b) - near(a) || a.length - b.length)[0]
  }

  private member(file: string, name: string, hops = 0): FnDef | ClassDef | undefined {
    const info = this.files.get(file)
    if (!info || hops > 4) return undefined
    const own = info.fns.get(name) ?? info.classes.get(name)
    if (own) return own
    const imp = info.imports.get(name)
    if (!imp?.name) return undefined
    const f = this.fileOf(imp.module, file)
    return f ? this.member(f, imp.name, hops + 1) : undefined
  }

  private find(name: string, file: string): FnDef | ClassDef | undefined {
    const parts = name.split(".")
    if (parts.length === 1) return this.member(file, name)
    const imp = this.files.get(file)?.imports.get(parts[0])
    if (!imp) return undefined
    // `import a.b` … `a.b.c()`, `from a import b` … `b.c()`: the longest prefix that is a file.
    const full = [...(imp.name ? `${imp.module}${/\.$/.test(imp.module) || !imp.module ? "" : "."}${imp.name}` : imp.module).split(/(?<=[^.])\./), ...parts.slice(1)]
    const target = this.fileOf(full.slice(0, -1).join("."), file)
    return target ? this.member(target, parts.at(-1)!) : undefined
  }

  private classNamed(name: string, file: string): ClassDef | undefined {
    const found = this.find(name, file)
    if (found && "methods" in found) return found
    const l = this.classes.get(name.split(".").pop() ?? "")
    return l?.length === 1 ? l[0] : undefined
  }

  private method(cls: ClassDef | undefined, name: string, hops = 0): FnDef | undefined {
    if (!cls || hops > 5) return undefined
    const own = cls.methods.get(name)
    if (own) return own
    for (const b of cls.bases) {
      const m = this.method(this.classNamed(b, cls.file), name, hops + 1)
      if (m) return m
    }
    return undefined
  }

  /** The function a call runs, or the constructor of the class it instantiates. */
  resolve(func: Expr | undefined, file: string, cls: string | undefined, types: Map<string, string>): { fn: FnDef; on?: string } | { ctor: FnDef | undefined; fn?: undefined; on: string } | undefined {
    const name = dotted(func)
    // super().run(x): the class above the one this text is written in.
    if (!name && cls && func?.type === "Attribute" && (func.value as Expr)?.type === "Call" && dotted((func.value as Expr).func as Expr) === "super") {
      const from = this.files.get(file)?.classes.get(cls) ?? this.classNamed(cls, file)
      for (const b of from?.bases ?? []) {
        const m = this.method(this.classNamed(b, from!.file), String(func.attr), 1)
        if (m) return { fn: m, on: cls }
      }
      return undefined
    }
    if (!name) {
      // Service().run(x)
      if (func?.type === "Attribute" && (func.value as Expr)?.type === "Call") {
        const made = this.classOf(func.value as Expr, file)
        const m = made ? this.method(this.classNamed(made, file), String(func.attr)) : undefined
        return m ? { fn: m, on: made?.split(".").pop() } : undefined
      }
      return undefined
    }
    const parts = name.split(".")
    const last = parts.at(-1)!
    if (parts.length >= 2) {
      let owner: ClassDef | undefined
      if ((parts[0] === "self" || parts[0] === "cls") && cls) {
        owner = this.files.get(file)?.classes.get(cls) ?? this.classNamed(cls, file)
        if (parts.length === 3 && owner) { const t = this.attrType(owner, parts[1]); owner = t ? this.classNamed(t, owner.file) : undefined }
        else if (parts.length > 3) owner = undefined
      } else if (parts.length === 2) {
        const t = types.get(parts[0])
        const direct = t ? undefined : this.member(file, parts[0])
        owner = t ? this.classNamed(t, file) : direct && "methods" in direct ? direct : undefined
      }
      const m = this.method(owner, last)
      if (m) return { fn: m, on: owner?.name }
    }
    const found = this.find(name, file)
    if (!found) return undefined
    return "methods" in found ? { ctor: this.method(found, "__init__"), on: found.name } : { fn: found }
  }

  private attrType(cls: ClassDef, attr: string, hops = 0): string | undefined {
    if (hops > 4) return undefined
    const own = cls.attrs.get(attr)
    if (own) return own
    for (const b of cls.bases) {
      const c = this.classNamed(b, cls.file)
      const t = c && this.attrType(c, attr, hops + 1)
      if (t) return t
    }
    return undefined
  }

  /** The project class an expression instantiates (`Service(db)`), by name. */
  classOf(e: Expr | undefined, file: string): string | undefined {
    const v = e?.type === "Await" || e?.type === "Paren" ? (e.value as Expr) : e
    if (v?.type !== "Call") return undefined
    const name = dotted(v.func as Expr)
    const found = name ? this.find(name, file) : undefined
    return found && "methods" in found ? name : undefined
  }

  isClass(name: string): boolean { return this.classes.has(name.split(".").pop() ?? "") }

  /** A Pydantic model of the project, through its base classes. */
  isModel(name: string, hops = 0): boolean {
    if (/^(?:BaseModel|SQLModel|Schema)$/.test(name)) return hops > 0
    if (hops > 5) return false
    return (this.classes.get(name) ?? []).some((c) => c.bases.some((b) => this.isModel(b.split(".").pop() ?? "", hops + 1)))
  }

  private texts = new Map<string, string>()
  /** The body of the only class of that name, as written. */
  private classText(name: string): string {
    const known = this.texts.get(name)
    if (known !== undefined) return known
    const l = this.classes.get(name) ?? []
    let body = ""
    if (l.length === 1) {
      const lines = l[0].content.split(/\r?\n/)
      const start = lines.findIndex((x) => new RegExp(`^\\s*class\\s+${name}\\b`).test(x))
      const len = lines.slice(start + 1).findIndex((x) => /^\S/.test(x))
      if (start >= 0) body = lines.slice(start + 1, len < 0 ? undefined : start + 1 + len).join("\n")
    }
    this.texts.set(name, body)
    return body
  }

  /** The declared type of a model's field (`pid: int`), looked up through its base classes. */
  fieldType(model: string, field: string, hops = 0): string {
    const own = new RegExp(`^\\s+${field}\\s*:\\s*([^=#\\n]+)`, "m").exec(this.classText(model))?.[1]?.trim()
    if (own || hops > 4) return own ?? ""
    const l = this.classes.get(model) ?? []
    return l.length === 1 ? l[0].bases.map((x) => this.fieldType(x.split(".").pop() ?? "", field, hops + 1)).find(Boolean) ?? "" : ""
  }

  /**
   * The model's own validator holds the address to a fixed list of hosts and raises otherwise.
   * Only for a model with a single address: with two, the text does not say which one was checked.
   */
  pinsHost(name: string): boolean {
    const body = this.classText(name)
    if (!body) return false
    const addresses = body.match(/^\s+\w*(?:ur[li]|host|endpoint|address|domain|webhook|callback|server|link|src|image)\w*\s*:/gim) ?? []
    return addresses.length === 1 && /@(?:\w+\.)?(?:field_validator|model_validator|validator|root_validator)\b/.test(body) && /\braise\b/.test(body) &&
      /\.(?:netloc|hostname)(?:\.lower\(\))?\s*(?:not\s+in\s*(?:[{([]\s*["']|[A-Z_]+\b)|!=\s*["'])/.test(body)
  }

  /** The function reads the web request itself (Flask's global, Tornado's self). */
  readsRequest(def: FnDef, depth = 0): boolean {
    const known = this.reads.get(def.node)
    if (known !== undefined) return known
    const names = new Set(((def.node.params as PyNode[]) ?? []).map((p) => String(p.name)))
    let found = false
    this.reads.set(def.node, false)
    const walk = (n: unknown) => {
      if (found || !n || typeof n !== "object") return
      if (Array.isArray(n)) { for (const c of n) walk(c); return }
      const node = n as PyNode
      if (node.type === "Name" && node.id === "request" && !names.has("request")) { found = true; return }
      // flask.request, self.request
      if (node.type === "Attribute" && node.attr === "request" && (node.value as PyNode)?.type === "Name") { found = true; return }
      // A helper of a helper.
      if (node.type === "Call" && !((node.args as PyNode[]) ?? []).length && depth < 3) {
        const next = this.resolve(node.func as Expr, def.file, def.cls, new Map())
        if (next?.fn && next.fn.node !== def.node && this.readsRequest(next.fn, depth + 1)) { found = true; return }
      }
      if (node.type === "Attribute" && /^get_(?:query_|body_)?arguments?$/.test(String(node.attr))) { found = true; return }
      for (const [k, v] of Object.entries(node)) if (k !== "line" && v && typeof v === "object") walk(v)
    }
    walk(def.node.body)
    this.reads.set(def.node, found)
    return found
  }
}

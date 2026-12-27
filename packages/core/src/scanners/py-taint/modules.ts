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
interface ClassDef { name: string; file: string; content: string; bases: string[]; methods: Map<string, FnDef>; attrs: Map<string, string>; kept: Map<string, Kept[]> }
interface Import { module: string; name?: string }
interface FileInfo { imports: Map<string, Import>; fns: Map<string, FnDef>; classes: Map<string, ClassDef>; vars: Map<string, Expr>; stars: string[] }
/** What a class keeps under one attribute: the value or the declared type, and the method that set it. */
interface Kept { value?: Expr; ann?: Expr; fn?: FnDef }
/** Where an expression stands: the names it uses mean what they mean there. `types` holds "" for a local that is known not to be the module's. */
interface Place { file: string; cls?: ClassDef; fn?: FnDef; types?: Map<string, string> }
/** An object of a class that some call hands to a constructor. */
interface Site { args: PyNode[]; at: Place }

/** Libraries whose members the engine knows by their full name. */
const LIBS = /^(?:os|os\.path|posixpath|ntpath|subprocess|shutil|pickle|cPickle|_pickle|dill|cloudpickle|joblib|marshal|shelve|jsonpickle|yaml|importlib|tarfile|zipfile|io|codecs|aiofiles|torch|numpy|pandas|asyncio|shlex|pipes|html|markupsafe|requests|httpx|urllib|urllib\.request|urllib\.parse|urllib2|base64|binascii|json|copy|pathlib|sqlalchemy|commands|builtins|re|textwrap|PIL|PIL\.Image|hashlib|random|uuid|secrets|time|math)$/

function dotted(n: Expr | undefined): string {
  if (n?.type === "Name") return String(n.id)
  if (n?.type === "Attribute") { const l = dotted(n.value as Expr); return l ? `${l}.${n.attr}` : "" }
  return ""
}

/** Every statement of a body, not going into nested functions and classes. */
function eachStmt(stmts: Stmt[] | undefined, see: (s: Stmt) => void) {
  for (const s of stmts ?? []) {
    if (!s) continue
    see(s)
    if (s.type === "FunctionDef" || s.type === "ClassDef") continue
    for (const k of ["body", "orelse", "final"]) if (Array.isArray(s[k])) eachStmt(s[k] as Stmt[], see)
    for (const h of (s.handlers as Stmt[]) ?? []) eachStmt(h.body as Stmt[], see)
    for (const c of (s.cases as Stmt[][]) ?? []) eachStmt(c, see)
  }
}

export class Modules {
  private files = new Map<string, FileInfo>()
  private classes = new Map<string, ClassDef[]>()
  private bySuffix = new Map<string, string[]>()
  private reads = new Map<Stmt, boolean>()
  private bodies: [string, Stmt[]][] = []

  add(file: string, content: string, body: Stmt[]) {
    const info: FileInfo = { imports: new Map(), fns: new Map(), classes: new Map(), vars: new Map(), stars: [] }
    this.files.set(file, info)
    this.bodies.push([file, body])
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
          for (const a of (s.names as PyNode[]) ?? []) {
            info.imports.set(String(a.as ?? a.name), { module: String(s.module ?? ""), name: String(a.name) })
            if (a.name === "*") info.stars.push(String(s.module ?? ""))
          }
        } else if (s.type === "FunctionDef") {
          if (top) info.fns.set(String(s.name), { name: String(s.name), node: s, file, content })
          // Imports inside a function are the usual way around a cycle.
          walk((s.body as Stmt[]) ?? [], false)
        } else if (s.type === "ClassDef") {
          if (top) this.addClass(info, s, file, content)
        } else if (top && s.type === "Assign") {
          for (const t of (s.targets as Expr[]) ?? []) if (t.type === "Name") info.vars.set(String(t.id), s.value as Expr)
        } else for (const k of ["body", "orelse", "final"]) if (Array.isArray(s[k])) walk(s[k] as Stmt[], top)
      }
    }
    walk(body, true)
  }

  private addClass(info: FileInfo, s: Stmt, file: string, content: string) {
    const name = String(s.name)
    const cls: ClassDef = { name, file, content, bases: ((s.bases as PyNode[]) ?? []).map((b) => dotted(b.value as Expr)).filter(Boolean), methods: new Map(), attrs: new Map(), kept: new Map() }
    const keep = (name: string, k: Kept) => cls.kept.set(name, [...cls.kept.get(name) ?? [], k])
    for (const m of (s.body as Stmt[]) ?? []) {
      if (m.type === "Assign") for (const t of (m.targets as Expr[]) ?? []) if (t.type === "Name") keep(String(t.id), { value: m.value as Expr, ann: m.annotation as Expr })
      if (m.type === "AnnAssign" && (m.target as Expr)?.type === "Name") keep(String((m.target as Expr).id), { ann: m.annotation as Expr })
      if (m.type !== "FunctionDef") continue
      const fn: FnDef = { name: String(m.name), node: m, file, content, cls: name }
      cls.methods.set(fn.name, fn)
      eachStmt(m.body as Stmt[], (a) => {
        if (a.type !== "Assign") return
        for (const t of (a.targets as Expr[]) ?? []) if (t.type === "Attribute" && dotted(t.value as Expr) === "self") keep(String(t.attr), { value: a.value as Expr, ann: a.annotation as Expr, fn })
      })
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
    // `from .common import *`: the last one that has it.
    if (!imp && !name.startsWith("_")) for (const module of [...info.stars].reverse()) {
      const f = this.fileOf(module, file), found = f && f !== file ? this.member(f, name, hops + 1) : undefined
      if (found) return found
    }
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
    const exact = name.lastIndexOf("#")
    if (exact >= 0) return this.files.get(name.slice(0, exact))?.classes.get(name.slice(exact + 1))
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
    const at: Place = { file, cls: cls ? this.files.get(file)?.classes.get(cls) ?? this.classNamed(cls, file) : undefined, types }
    if (!name) {
      // Service().run(x), make().run(x)
      const owner = func?.type === "Attribute" ? this.typeOf(func.value as Expr, at) : undefined
      const m = owner && this.implemented(owner, String(func!.attr))
      return m ? { fn: m, on: owner.name } : undefined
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
      owner ??= this.typeOf(func!.value as Expr, at)
      const m = owner && this.implemented(owner, last)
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

  /** The project class of the object an expression stands for, as a name that means the same in every file. */
  classOf(e: Expr | undefined, file: string, cls?: string, types?: Map<string, string>): string | undefined {
    const t = this.typeOf(e, { file, cls: cls ? this.files.get(file)?.classes.get(cls) ?? this.classNamed(cls, file) : undefined, types })
    return t && `${t.file}#${t.name}`
  }

  /** The class of what a parameter gets: declared, injected (`= Depends(get_service)`), or handed to the constructor. */
  classOfParam(fn: Stmt, name: string, file: string, cls?: string): string | undefined {
    const owner = cls ? this.files.get(file)?.classes.get(cls) : undefined
    const def: FnDef = owner?.methods.get(String(fn.name)) ?? { name: String(fn.name), node: fn, file, content: "", cls }
    const t = this.paramType(def.node === fn ? def : { ...def, node: fn }, name, { file, cls: owner }, 0)
    return t && `${t.file}#${t.name}`
  }

  /** The method, or where it is only declared (`raise NotImplementedError`), the one class that has it. */
  private implemented(cls: ClassDef, name: string): FnDef | undefined {
    const m = this.method(cls, name)
    const only = ((m?.node.body as Stmt[]) ?? []).filter((s) => !(s.type === "ExprStmt" && /^(?:Str|Const)$/.test((s.value as Expr)?.type)))
    if (!m || only.length > 1 || only[0] && !/^(?:Pass|Raise)$/.test(only[0].type)) return m
    const real = [...this.classes.values()].flat().filter((c) => c !== cls && c.methods.has(name) && c.bases.some((b) => this.classNamed(b, c.file)?.name === cls.name))
    return real.length === 1 ? real[0].methods.get(name) : m
  }

  /** The class an expression names (not an object of it). */
  private classRef(e: Expr | undefined, at: Place, depth: number): ClassDef | undefined {
    if (!e || depth > 8) return undefined
    if (e.type === "Name" && e.id === "cls") return at.cls
    const name = dotted(e)
    if (!name) return undefined
    const found = this.find(name, at.file)
    if (found) return "methods" in found ? found : undefined
    const head = name.split(".")[0]
    const info = this.files.get(at.file)
    // `from .services import *`: the name must be the only one in the project.
    if (head === name && info?.imports.has("*") && !info.imports.has(name) && !info.vars.has(name)) { const l = this.classes.get(name); return l?.length === 1 ? l[0] : undefined }
    // self.repo_class = Repo
    if (e.type === "Attribute") {
      const owner = dotted(e.value as Expr) === "self" ? at.cls : this.typeOf(e.value as Expr, at, depth + 1)
      for (const [c, k] of owner ? this.keeps(owner, String(e.attr)) : []) { const t = k.value && this.classRef(k.value, { file: c.file, cls: c, fn: k.fn }, depth + 1); if (t) return t }
    }
    return undefined
  }

  /** What a class and its bases keep under an attribute. */
  private keeps(cls: ClassDef, attr: string, hops = 0): [ClassDef, Kept][] {
    if (hops > 4) return []
    const own = (cls.kept.get(attr) ?? []).map((k): [ClassDef, Kept] => [cls, k])
    return own.length ? own : cls.bases.flatMap((b) => { const c = this.classNamed(b, cls.file); return c && c !== cls ? this.keeps(c, attr, hops + 1) : [] })
  }

  /** `Repo`, `"Repo"`, `Optional[Repo]`, `Repo | None`, `Annotated[Repo, …]`, `Iterator[Repo]`, or a name given to one of these. */
  private declared(e: Expr | undefined, file: string, depth = 0): ClassDef | undefined {
    if (!e || depth > 6) return undefined
    if (e.type === "Str") { const t = String(e.value ?? "").replace(/^Optional\[(.*)\]$/, "$1").split("|")[0].trim(); return /^[\w.]+$/.test(t) ? this.classNamed(t, file) : undefined }
    if (e.type === "Paren") return this.declared(e.value as Expr, file, depth + 1)
    if (e.type === "BinOp") return this.declared(e.left as Expr, file, depth + 1) ?? this.declared(e.right as Expr, file, depth + 1)
    if (e.type === "Subscript") {
      if (!/(?:^|\.)(?:Optional|Annotated|Union|Final|ClassVar|(?:Async)?(?:Iterator|Generator|Iterable)|Awaitable|Coroutine|Provide|FromDishka|Injected?)$/.test(dotted(e.value as Expr))) return undefined
      const i = e.index as Expr
      return this.declared(i?.type === "Tuple" ? ((i.elts as Expr[]) ?? [])[0] : i, file, depth + 1)
    }
    const name = dotted(e)
    if (!name) return undefined
    const alias = this.variable(name, file)
    return alias?.value.type === "Subscript" ? this.declared(alias.value, alias.file, depth + 1) : this.classNamed(name, file)
  }

  /** A module's variable by the name it has in `file`: its own, or imported. */
  private variable(name: string, file: string, hops = 0): { value: Expr; file: string } | undefined {
    const info = this.files.get(file)
    if (!info || hops > 4) return undefined
    const [head, ...rest] = name.split(".")
    if (!rest.length) {
      const own = info.vars.get(name)
      if (own) return { value: own, file }
    }
    const imp = info.imports.get(head)
    if (!imp) {
      const star = rest.length || info.fns.has(name) || info.classes.has(name) ? undefined : info.imports.get("*")
      const f = star && this.fileOf(star.module, file)
      return f ? this.variable(name, f, hops + 1) : undefined
    }
    if (!rest.length) { const f = imp.name ? this.fileOf(imp.module, file) : undefined; return f ? this.variable(imp.name!, f, hops + 1) : undefined }
    if (rest.length > 1) return undefined
    const f = this.fileOf(imp.name ? `${imp.module}${/\.$/.test(imp.module) || !imp.module ? "" : "."}${imp.name}` : imp.module, file)
    return f ? this.variable(rest[0], f, hops + 1) : undefined
  }

  private known = new Map<object, Map<string, ClassDef | undefined>>()
  /** Worked out once; a question that leads back to itself has no answer. */
  private once(of: object, what: string, find: () => ClassDef | undefined): ClassDef | undefined {
    let m = this.known.get(of)
    if (!m) this.known.set(of, (m = new Map()))
    if (m.has(what)) return m.get(what)
    m.set(what, undefined)
    const t = find()
    m.set(what, t)
    return t
  }

  /** What a function gives back: declared, or made in its `return` / `yield`. */
  private result(fn: FnDef, on: ClassDef | undefined, depth: number): ClassDef | undefined {
    const inside: Place = { file: fn.file, fn, cls: on ?? (fn.cls ? this.files.get(fn.file)?.classes.get(fn.cls) : undefined) }
    return this.once(fn.node, `returns ${on?.name ?? ""}`, () => {
      const said = this.declared(fn.node.returns as Expr, fn.file)
      if (said) return said
      let t: ClassDef | undefined
      eachStmt(fn.node.body as Stmt[], (s) => {
        const v = s.type === "Return" ? (s.value as Expr) : s.type === "ExprStmt" && (s.value as Expr)?.type === "Yield" ? ((s.value as Expr).value as Expr) : undefined
        if (v) t ??= this.typeOf(v, inside, depth + 1)
      })
      return t
    })
  }

  /** The function an expression names. */
  private fnRef(e: Expr | undefined, at: Place, depth: number): { fn: FnDef; on?: ClassDef } | undefined {
    if (e?.type === "Attribute") {
      const owner = dotted(e.value as Expr) === "self" ? at.cls : this.classRef(e.value as Expr, at, depth + 1) ?? this.typeOf(e.value as Expr, at, depth + 1)
      const m = owner && this.implemented(owner, String(e.attr))
      if (m) return { fn: m, on: owner }
    }
    const name = dotted(e)
    const f = name ? this.find(name, at.file) : undefined
    if (f) return "methods" in f ? undefined : { fn: f }
    const star = e?.type === "Name" && this.files.get(at.file)?.imports.get("*")
    const from = star && this.fileOf(star.module, at.file)
    const g = from ? this.member(from, name) : undefined
    return g && !("methods" in g) ? { fn: g } : undefined
  }

  private sites: Map<Stmt, Site[]> | undefined
  /** Every call that builds an object of a class with a constructor, by that constructor. */
  private sitesOf(init: Stmt): Site[] {
    if (!this.sites) {
      const sites = (this.sites = new Map<Stmt, Site[]>())
      const add = (m: FnDef | undefined, args: PyNode[], at: Place) => {
        if (!m || !args.length) return
        const l = sites.get(m.node)
        if (!l) sites.set(m.node, [{ args, at }])
        else if (l.length < 20) l.push({ args, at })
      }
      const walk = (n: unknown, at: Place) => {
        if (!n || typeof n !== "object") return
        if (Array.isArray(n)) { for (const c of n) walk(c, at); return }
        const node = n as PyNode
        let here = at
        if (node.type === "ClassDef" && !at.fn) here = { file: at.file, cls: this.files.get(at.file)?.classes.get(String(node.name)) }
        else if (node.type === "FunctionDef") here = { ...at, fn: { name: String(node.name), node: node as Stmt, file: at.file, content: "", cls: at.cls?.name } }
        else if (node.type === "Call") {
          const f = node.func as Expr
          // super().__init__(Repo())
          if (f?.type === "Attribute" && f.attr === "__init__" && (f.value as Expr)?.type === "Call") {
            for (const b of at.cls?.bases ?? []) { const m = this.method(this.classNamed(b, at.file), "__init__"); if (m) { add(m, node.args as PyNode[], at); break } }
          } else if (this.classes.has(dotted(f).split(".").pop() ?? "")) add(this.method(this.classRef(f, at, 0), "__init__"), node.args as PyNode[], at)
        }
        for (const [k, v] of Object.entries(node)) if (k !== "line" && v && typeof v === "object") walk(v, here)
      }
      for (const [file, body] of this.bodies) walk(body, { file })
    }
    return this.sites.get(init) ?? []
  }

  private paramType(fn: FnDef, name: string, at: Place, depth: number): ClassDef | undefined {
    const params = (fn.node.params as PyNode[]) ?? []
    const i = params.findIndex((p) => String(p.name) === name)
    if (i < 0) return undefined
    return this.once(fn.node, `param ${name}`, () => {
      const p = params[i]
      const said = this.declared(p.annotation as Expr, fn.file)
      if (said) return said
      const usual = p.default ? this.typeOf(p.default as Expr, { file: at.file, cls: at.cls }, depth + 1) : undefined
      if (usual || fn.name !== "__init__") return usual
      // Whoever builds it says what it gets; two answers are none.
      const got = new Set<ClassDef>()
      for (const s of this.sitesOf(fn.node)) {
        const a = s.args.find((x) => x.name === name) ?? (s.args.slice(0, i).some((x) => x.star || x.name) ? undefined : s.args[i - 1])
        const t = a && !a.star && (!a.name || a.name === name) ? this.typeOf(a.value as Expr, s.at, depth + 1) : undefined
        if (t) got.add(t)
      }
      return got.size === 1 ? [...got][0] : undefined
    })
  }

  /** The class of the object an expression stands for. Only what the text says: no guess where two answers fit. */
  private typeOf(e: Expr | undefined, at: Place, depth = 0): ClassDef | undefined {
    if (!e || depth > 10) return undefined
    const next = (x: unknown) => this.typeOf(x as Expr, at, depth + 1)
    switch (e.type) {
      case "Await": case "Paren": case "NamedExpr": return next(e.value)
      case "BoolOp": for (const v of (e.values as Expr[]) ?? []) { const t = next(v); if (t) return t } return undefined
      case "IfExp": return next(e.body) ?? next(e.orelse)
      case "Name": {
        const id = String(e.id)
        if (id === "self") return at.cls
        const local = at.types?.get(id)
        if (local !== undefined) return local ? this.classNamed(local, at.file) : undefined
        if (at.fn) {
          const own = this.paramType(at.fn, id, at, depth)
          if (own) return own
          let set = ((at.fn.node.params as PyNode[]) ?? []).some((p) => String(p.name) === id)
          let t: ClassDef | undefined
          const here = at.fn
          this.once(here.node, `local ${id}`, () => {
            eachStmt(here.node.body as Stmt[], (s) => {
              if (s.type !== "Assign" || !((s.targets as Expr[]) ?? []).some((x) => x.type === "Name" && x.id === id)) return
              set = true
              t ??= this.declared(s.annotation as Expr, at.file) ?? next(s.value)
            })
            return t
          })
          t ??= this.known.get(here.node)?.get(`local ${id}`)
          if (t || set) return t
        }
        const v = this.variable(id, at.file)
        return v && this.once(v.value, "value", () => this.typeOf(v.value, { file: v.file }, depth + 1))
      }
      case "Attribute": {
        const mod = this.variable(dotted(e), at.file)
        if (mod) return this.once(mod.value, "value", () => this.typeOf(mod.value, { file: mod.file }, depth + 1))
        const owner = next(e.value) ?? this.classRef(e.value as Expr, at, depth + 1)
        if (!owner) return undefined
        const attr = String(e.attr)
        return this.once(owner, attr, () => {
          for (const [c, k] of this.keeps(owner, attr)) {
            const t = this.declared(k.ann, c.file) ?? (k.value && !this.classRef(k.value, { file: c.file, cls: c }, depth + 1) ? this.typeOf(k.value, { file: c.file, cls: c, fn: k.fn }, depth + 1) : undefined)
            if (t) return t
          }
          const m = this.method(owner, attr)
          return m && ((m.node.decorators as Expr[]) ?? []).some((d) => /(?:^|\.)(?:cached_)?property$/.test(dotted(d))) ? this.result(m, owner, depth + 1) : undefined
        })
      }
      case "Call": {
        const f = e.func as Expr, first = (((e.args as PyNode[]) ?? [])[0]?.value) as Expr | undefined
        if (/(?:^|\.)(?:Depends|Security|Provide|Inject)$/.test(dotted(f))) {
          const c = first && this.classRef(first, at, depth + 1)
          const g = !c && first ? this.fnRef(first, at, depth + 1) : undefined
          return c ?? (g && this.result(g.fn, g.on, depth + 1))
        }
        if (/^(?:typing\.)?cast$/.test(dotted(f))) return this.declared(first, at.file)
        const c = this.classRef(f, at, depth + 1)
        if (c) return c
        const g = this.fnRef(f, at, depth + 1)
        return g && this.result(g.fn, g.on, depth + 1)
      }
    }
    return undefined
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

  /** A model of ours that declares its fields has no such field: `f(**body.model_dump())` never passes it. */
  lacks(model: string, field: string, hops = 0): boolean {
    if (/^(?:pydantic\.)?(?:BaseModel|SQLModel)$/.test(model)) return true
    const l = this.classes.get(model) ?? [], body = this.classText(model)
    return hops < 5 && l.length === 1 && l[0].bases.length > 0 && !/\bextra\b/.test(body) && !new RegExp(`^\\s+${field}\\s*[:=]`, "m").test(body) && l[0].bases.every((x) => this.lacks(x, field, hops + 1))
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

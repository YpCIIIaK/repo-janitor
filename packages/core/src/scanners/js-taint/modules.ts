import type { Node } from "../../ast"

/**
 * What a name means, across files: the module layer of js-taint.
 *
 * Every file gets a table of its top-level names. An expression in callee
 * position (`svc.run`, `this.repo.find`, `execAsync`) is resolved through
 * imports, re-exports, CommonJS exports, object literals, `new X()`, class
 * fields and constructor parameter types to one of:
 *
 *   fn     — a function of this project, analysed with the caller's arguments;
 *   class / inst / obj / module — something to look a member up in;
 *   lib    — a package member under its canonical name: `const run = promisify(cp.exec)`
 *            is `child_process.exec`, whatever the file calls it.
 *
 * Resolution is lazy and never guesses: an unknown name is undefined.
 */

/** `cls` is the class of the object it runs on; `own` the class it is written in, when that is above `cls`. */
/** `scope`: what the names around a function mean, when it was made inside another one. */
export interface FnDef { node: Node; file: string; cls?: ClassDef; own?: ClassDef; scope?: Scope }
export interface ClassDef { name: string; node: Node; file: string; methods: Map<string, Node>; statics: Map<string, Node>; fields: Map<string, { type?: string; init?: Node; by?: Node }>; superName?: string; superNode?: Node; ctor?: Node }
export type Entity =
  | { t: "fn"; def: FnDef }
  | { t: "class"; cls: ClassDef }
  | { t: "inst"; cls: ClassDef }
  | { t: "obj"; node: Node; file: string; scope?: Scope }
  | { t: "module"; file: string }
  | { t: "lib"; path: string }
export type Scope = Pick<Map<string, Entity | null>, "has" | "get">

interface Binding { node?: Node; spec?: string; name?: string; cls?: ClassDef }
interface ModuleInfo {
  file: string
  names: Map<string, Binding>
  /** Exported name → local name or expression. "default" and "=" (module.exports = …) included. */
  exports: Map<string, { local?: string; node?: Node; spec?: string; name?: string }>
  stars: string[]
}

const MAX_HOPS = 20
const MAX_DEEP = 120
const isFn = (n: Node | undefined) => !!n && /^(?:FunctionDeclaration|FunctionExpression|ArrowFunctionExpression|ObjectMethod|ClassMethod|ClassPrivateMethod)$/.test(String(n.type))
const keyName = (n: Node | undefined): string | undefined =>
  n?.type === "Identifier" ? String(n.name) : n?.type === "StringLiteral" ? String(n.value) : n?.type === "PrivateName" ? `#${String((n.id as Node)?.name)}` : undefined
const unwrap = (n: Node | undefined): Node | undefined => {
  let x = n
  while (x && /^(?:TSAsExpression|TSNonNullExpression|TSSatisfiesExpression|TSTypeAssertion|ParenthesizedExpression|AwaitExpression|TypeCastExpression)$/.test(String(x.type))) x = (x.expression ?? x.argument) as Node
  return x
}
/** `foo: FooService`, `foo?: Repository<Foo>` → the type's own name. */
export function typeName(n: Node | undefined): string | undefined {
  const ann = (n?.typeAnnotation as Node | undefined)
  const t = ann?.type === "TSTypeAnnotation" ? (ann.typeAnnotation as Node) : ann
  if (t?.type !== "TSTypeReference") return undefined
  const id = t.typeName as Node
  return id?.type === "Identifier" ? String(id.name) : undefined
}

/** Package name → canonical module: node: prefix and promise variants dropped, drop-in replacements merged. */
export function libName(spec: string): string {
  const s = spec.replace(/^node:/, "")
  if (/^(?:fs\/promises|fs-extra|graceful-fs|mz\/fs)$/.test(s)) return "fs"
  if (/^(?:mz\/child_process|child-process-promise|cross-spawn)$/.test(s)) return s === "cross-spawn" ? "child_process.spawn" : "child_process"
  if (/^(?:node-fetch|cross-fetch|undici|isomorphic-fetch)$/.test(s)) return s === "undici" ? "undici" : "fetch"
  if (/^path\/(?:posix|win32)$/.test(s)) return "path"
  return s
}

const EXTS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"]

/** The request, the app, and what they carry for every handler. */
const CARRIER = /^(?:req|request|ctx|context|c|app|server|fastify|instance|res)(?:\.(?:app|server|locals|state|context|instance))*$/
const NOBODY = { type: "Nobody" } as unknown as Node
/** `req.app.locals` as text; "" for anything but names and dots. */
function pathOf(n: Node | undefined): string {
  if (n?.type === "Identifier") return String(n.name)
  if (n?.type !== "MemberExpression" && n?.type !== "OptionalMemberExpression" || n.computed) return ""
  const l = pathOf(n.object as Node)
  return l ? `${l}.${keyName(n.property as Node) ?? ""}` : ""
}

/** Every node of a function's own body, not going into nested functions and classes. */
function ownNodes(n: unknown, see: (n: Node) => void) {
  if (!n || typeof n !== "object") return
  if (Array.isArray(n)) { for (const c of n) ownNodes(c, see); return }
  const node = n as Node
  if (typeof node.type !== "string") return
  see(node)
  if (isFn(node) || /^Class(?:Declaration|Expression)$/.test(String(node.type))) return
  for (const k in node) if (!SKIP_KEYS.has(k)) ownNodes(node[k], see)
}
const SKIP_KEYS = new Set(["loc", "start", "end", "leadingComments", "trailingComments", "innerComments", "extra", "typeAnnotation", "returnType"])

/** The parameters and variables of a function as seen from inside it, looked up when asked for. */
class FnScope {
  private locals: Map<string, Node[]> | undefined
  private found = new Map<string, Entity | null>()
  private epoch = -1
  constructor(private mods: Modules, readonly fn: Node, private file: string, private cls?: ClassDef, private outer?: Scope) {}

  private own(): Map<string, Node[]> {
    if (this.locals) return this.locals
    const l = (this.locals = new Map<string, Node[]>())
    const add = (name: string, n: Node) => l.set(name, [...(l.get(name) ?? []), n])
    for (const p of (this.fn.params as Node[]) ?? []) for (const n of patternNames(((p.type === "TSParameterProperty" ? p.parameter : p) as Node))) l.set(n, [])
    ownNodes(this.fn.body, (n) => {
      if (n.type === "FunctionDeclaration" && n.id && n !== this.fn) add(String((n.id as Node).name), n)
      else if (n.type === "VariableDeclarator") {
        const id = n.id as Node
        for (const name of patternNames(id)) if (!l.has(name)) l.set(name, [])
        if (id?.type === "Identifier" && n.init) add(String(id.name), n.init as Node)
        else if (id?.type === "ObjectPattern" && n.init) for (const [local, key] of picked(id)) add(local, { type: "MemberExpression", object: n.init, property: key, computed: false } as unknown as Node)
      } else if (n.type === "AssignmentExpression" && (n.left as Node)?.type === "Identifier" && l.has(String((n.left as Node).name))) add(String((n.left as Node).name), n.right as Node)
    })
    return l
  }

  has(name: string): boolean { return this.own().has(name) || !!this.outer?.has(name) }

  get(name: string): Entity | null | undefined {
    const inits = this.own().get(name)
    if (!inits) return this.outer?.get(name)
    if (this.epoch !== this.mods.epoch) { this.found.clear(); this.epoch = this.mods.epoch }
    if (this.found.has(name)) return this.found.get(name)
    // Asked again while being worked out: no answer.
    this.found.set(name, null)
    let e = this.mods.paramOf(this.fn, name, this.file, this.cls, this.outer)
    for (const n of inits) e ??= this.mods.entity(n, this.file, this, this.cls, 4)
    this.found.set(name, e ?? null)
    return e ?? null
  }
}

export class Modules {
  private programs: [string, Node][] = []
  private mods = new Map<string, ModuleInfo>()
  private files = new Set<string>()
  /** File name without extension → files, for path aliases. */
  private tails = new Map<string, string[]>()
  private packages = new Map<string, string>()
  private classesByName = new Map<string, ClassDef[]>()
  private implementers = new Map<string, ClassDef[]>()

  /** `package.json` names of the repository's own packages. */
  addPackage(name: string, dir: string) { if (name) this.packages.set(name, dir) }

  add(file: string, program: Node) {
    const mod: ModuleInfo = { file, names: new Map(), exports: new Map(), stars: [] }
    this.mods.set(file, mod)
    this.programs.push([file, program])
    this.files.add(file)
    const bare = file.replace(/\.[^./]+$/, "")
    const tail = bare.split("/").pop() === "index" ? (bare.split("/").slice(-2)[0] ?? "") : (bare.split("/").pop() ?? "")
    this.tails.set(tail, [...(this.tails.get(tail) ?? []), file])
    for (const s of (program.body as Node[]) ?? []) this.statement(mod, s)
  }

  private statement(mod: ModuleInfo, s: Node) {
    switch (s.type) {
      case "ImportDeclaration": {
        const spec = String((s.source as Node).value)
        for (const p of (s.specifiers as Node[]) ?? [])
          mod.names.set(String((p.local as Node).name), { spec, name: p.type === "ImportDefaultSpecifier" ? "default" : p.type === "ImportNamespaceSpecifier" ? "*" : keyName(p.imported as Node) })
        return
      }
      case "TSImportEqualsDeclaration": {
        const ref = s.moduleReference as Node
        if (ref?.type === "TSExternalModuleReference") mod.names.set(String((s.id as Node).name), { spec: String((ref.expression as Node)?.value ?? ""), name: "*" })
        return
      }
      case "FunctionDeclaration": if (s.id) mod.names.set(String((s.id as Node).name), { node: s }); return
      case "ClassDeclaration": if (s.id) mod.names.set(String((s.id as Node).name), { cls: this.defineClass(s, mod.file) }); return
      case "VariableDeclaration":
        for (const d of (s.declarations as Node[]) ?? []) this.declare(mod.names, d)
        return
      case "ExportNamedDeclaration": {
        const d = s.declaration as Node | undefined
        if (d) {
          this.statement(mod, d)
          if (d.id && (d.id as Node).name) mod.exports.set(String((d.id as Node).name), { local: String((d.id as Node).name) })
          for (const v of (d.declarations as Node[]) ?? []) for (const n of patternNames(v.id as Node)) mod.exports.set(n, { local: n })
        }
        const spec = s.source ? String((s.source as Node).value) : undefined
        for (const p of (s.specifiers as Node[]) ?? []) {
          const out = keyName((p.exported ?? p.local) as Node) ?? ""
          if (p.type === "ExportNamespaceSpecifier") mod.exports.set(out, { spec, name: "*" })
          else mod.exports.set(out, spec ? { spec, name: keyName(p.local as Node) } : { local: keyName(p.local as Node) })
        }
        return
      }
      case "ExportDefaultDeclaration": {
        const d = s.declaration as Node
        if (d.id && /Declaration$/.test(String(d.type))) { this.statement(mod, d); mod.exports.set("default", { local: String((d.id as Node).name) }) }
        else mod.exports.set("default", { node: d })
        return
      }
      case "ExportAllDeclaration": mod.stars.push(String((s.source as Node).value)); return
      case "TSExportAssignment": mod.exports.set("=", { node: s.expression as Node }); return
      case "ExpressionStatement": this.commonjs(mod, s.expression as Node); return
      case "IfStatement":
      case "TryStatement": {
        const b = (s.type === "TryStatement" ? s.block : s.consequent) as Node
        // `if (x) stmt` has no block: its own `body` may be a function's or a class's.
        if (b?.type === "BlockStatement") for (const x of (b.body as Node[]) ?? []) this.statement(mod, x)
        else if (b) this.statement(mod, b)
        return
      }
    }
  }

  /** module.exports = …, exports.a = …, Foo.prototype.m = function. */
  private commonjs(mod: ModuleInfo, e: Node | undefined) {
    if (e?.type !== "AssignmentExpression") return
    const left = e.left as Node, right = e.right as Node
    // var a = exports.b = function …
    if (right.type === "AssignmentExpression") this.commonjs(mod, right)
    if (left.type !== "MemberExpression") return
    const obj = left.object as Node, prop = keyName(left.property as Node) ?? ""
    const isExports = obj.type === "Identifier" && obj.name === "exports"
    const isModule = obj.type === "Identifier" && obj.name === "module" && prop === "exports"
    const isModuleProp = obj.type === "MemberExpression" && (obj.object as Node).name === "module" && keyName(obj.property as Node) === "exports"
    if (isModule) mod.exports.set("=", { node: right })
    else if (isExports || isModuleProp) mod.exports.set(prop, { node: right })
    else if (obj.type === "MemberExpression" && keyName(obj.property as Node) === "prototype" && (obj.object as Node).type === "Identifier" && isFn(right)) {
      const name = String((obj.object as Node).name)
      const b = mod.names.get(name)
      const cls: ClassDef = b?.cls ?? { name, node: b?.node ?? right, file: mod.file, methods: new Map(), statics: new Map(), fields: new Map() }
      cls.methods.set(prop, right)
      // function Job(cmd) { this.cmd = cmd }
      if (!cls.ctor && b?.node && isFn(b.node)) cls.ctor = b.node
      mod.names.set(name, { ...b, cls })
    }
  }

  private declare(names: Map<string, Binding>, d: Node) {
    const id = d.id as Node, init = unwrap(d.init as Node | undefined)
    if (id?.type === "Identifier" && init) names.set(String(id.name), { node: init })
    else if (id?.type === "ObjectPattern" && init)
      for (const p of (id.properties as Node[]) ?? []) {
        const local = p.type === "ObjectProperty" ? keyName(((p.value as Node)?.type === "AssignmentPattern" ? (p.value as Node).left : p.value) as Node) : undefined
        const key = keyName(p.key as Node)
        if (local && key) names.set(local, { node: { type: "MemberExpression", object: init, property: p.key, computed: false } as Node })
      }
  }

  private defineClass(n: Node, file: string): ClassDef {
    const cls: ClassDef = { name: String((n.id as Node)?.name ?? ""), node: n, file, methods: new Map(), statics: new Map(), fields: new Map(), superNode: n.superClass as Node | undefined }
    for (const m of (((n.body as Node)?.body as Node[]) ?? [])) {
      const key = keyName(m.key as Node)
      if (!key) continue
      if (m.type === "ClassMethod" || m.type === "ClassPrivateMethod") {
        if (m.static) cls.statics.set(key, m)
        else if (m.kind !== "constructor") cls.methods.set(key, m)
        else cls.ctor = m
        if (m.kind === "constructor") {
          for (const p of (m.params as Node[]) ?? []) {
            const inner = (p.type === "TSParameterProperty" ? p.parameter : p) as Node
            const id = (inner?.type === "AssignmentPattern" ? inner.left : inner) as Node
            const type = typeName(id)
            if (p.type === "TSParameterProperty" && id?.name) cls.fields.set(String(id.name), { type })
          }
        }
      }
      if (/^Class(?:Private)?Method$/.test(String(m.type)) && !m.static) {
        // this.svc = svc, this.svc = new Service(): the constructor's word comes before that of the other methods.
        ownNodes(m.body, (e) => {
          const l = e.left as Node | undefined
          if (e.type !== "AssignmentExpression" || l?.type !== "MemberExpression" || (l.object as Node)?.type !== "ThisExpression") return
          const f = keyName(l.property as Node), init = unwrap(e.right as Node)
          if (!f || /^(?:Null|Boolean|Numeric|String)Literal$/.test(String(init?.type))) return
          const had = cls.fields.get(f)
          if (!had || !had.init && !had.type || m.kind === "constructor" && had.by !== m) cls.fields.set(f, { type: had?.by ? undefined : had?.type, init, by: m })
        })
      } else if (/^Class(?:Private|Accessor)?Property$/.test(String(m.type))) {
        const v = unwrap(m.value as Node | undefined)
        if (isFn(v)) (m.static ? cls.statics : cls.methods).set(key, v!)
        else cls.fields.set(key, { type: typeName(m), init: v && v.type !== "NullLiteral" ? v : cls.fields.get(key)?.init, by: v ? undefined : cls.fields.get(key)?.by })
      }
    }
    if (cls.name) {
      this.classesByName.set(cls.name, [...(this.classesByName.get(cls.name) ?? []), cls])
      for (const i of (n.implements as Node[]) ?? []) {
        const name = keyName(i.expression as Node) ?? ""
        this.implementers.set(name, [...(this.implementers.get(name) ?? []), cls])
      }
    }
    return cls
  }

  // --- files ---------------------------------------------------------------

  private tryFile(base: string): string | undefined {
    if (this.files.has(base)) return base
    const swap = base.replace(/\.[cm]?jsx?$/, "")
    for (const b of swap === base ? [base] : [base, swap])
      for (const e of EXTS) {
        if (this.files.has(b + e)) return b + e
        const idx = b ? `${b}/index${e}` : `index${e}`
        if (this.files.has(idx)) return idx
      }
    return undefined
  }

  resolveFile(from: string, spec: string): { file?: string; dir?: string } {
    if (spec.startsWith(".")) {
      const parts = from.split("/").slice(0, -1)
      for (const seg of spec.split("/")) { if (seg === "..") parts.pop(); else if (seg !== "." && seg) parts.push(seg) }
      return { file: this.tryFile(parts.join("/")) }
    }
    // A package of this repository: its folder, and the sub-path inside it.
    const segs = spec.split("/")
    const pkg = spec.startsWith("@") ? segs.slice(0, 2).join("/") : segs[0]
    const dir = this.packages.get(pkg)
    if (dir !== undefined) {
      const sub = segs.slice(spec.startsWith("@") ? 2 : 1).join("/")
      const at = (p: string) => this.tryFile([dir, p].filter(Boolean).join("/"))
      return { file: sub ? at(sub) ?? at(`src/${sub}`) : at("src/index") ?? at("index") ?? at("src/main") ?? at("lib/index"), dir }
    }
    // A path alias (@/x, ~/x, src/x, #x): the file whose path ends with the rest, nearest to the importer.
    if (/^(?:@|~|#|src|app|lib|server)\/|^[~#]\w/.test(spec)) {
      const rest = spec.replace(/^(?:@|~|#)\/?/, "")
      const last = rest.split("/").pop()?.replace(/\.[cm]?[jt]sx?$/, "") ?? ""
      const want = `/${rest.replace(/\.[cm]?[jt]sx?$/, "")}`
      const cands = (this.tails.get(last) ?? []).filter((f) => { const b = `/${f.replace(/\.[^./]+$/, "")}`; return b.endsWith(want) || b.endsWith(`${want}/index`) })
      const shared = (f: string) => { const a = f.split("/"), b = from.split("/"); let i = 0; while (i < a.length && a[i] === b[i]) i++; return i }
      return { file: cands.sort((a, b) => shared(b) - shared(a) || a.length - b.length)[0] }
    }
    return {}
  }

  // --- names ---------------------------------------------------------------

  private importEntity(from: string, spec: string, name: string | undefined, hops: number): Entity | undefined {
    const r = this.resolveFile(from, spec)
    if (r.file) {
      const found = name === "*" ? { t: "module" as const, file: r.file } : this.exportOf(r.file, name ?? "default", hops + 1)
      if (found || !r.dir) return found
    }
    if (r.dir !== undefined && name && name !== "*" && name !== "default") return this.inPackage(r.dir, name, hops)
    if (r.dir !== undefined || spec.startsWith(".")) return undefined
    const lib = libName(spec)
    return { t: "lib", path: !name || name === "default" || name === "*" ? lib : join(lib, name) }
  }

  /** A name exported somewhere in one of our packages, when exactly one file defines it. */
  private inPackage(dir: string, name: string, hops: number): Entity | undefined {
    let hit: Entity | undefined
    for (const [file, mod] of this.mods) {
      if (dir && !file.startsWith(`${dir}/`)) continue
      const e = mod.exports.get(name)
      if (!e || e.spec) continue
      const ent = this.exportOf(file, name, hops + 1)
      if (ent && hit) return undefined
      hit = ent ?? hit
    }
    return hit
  }

  exportOf(file: string, name: string, hops = 0): Entity | undefined {
    const mod = this.mods.get(file)
    if (!mod || hops > MAX_HOPS) return undefined
    const e = mod.exports.get(name)
    if (e) {
      if (e.spec) return this.importEntity(file, e.spec, e.name, hops + 1)
      return e.local ? this.nameOf(file, e.local, hops + 1) : this.entity(e.node, file, undefined, undefined, hops + 1)
    }
    const whole = mod.exports.get("=")
    if (whole) {
      const ent = this.entity(whole.node, file, undefined, undefined, hops + 1)
      return name === "default" ? ent : ent && this.member(ent, name, hops + 1)
    }
    for (const s of mod.stars) {
      const ent = this.importEntity(file, s, name, hops + 1)
      if (ent && ent.t !== "lib") return ent
    }
    return name === "default" && !mod.exports.size ? undefined : name === "default" ? { t: "module", file } : undefined
  }

  nameOf(file: string, name: string, hops = 0): Entity | undefined {
    const b = this.mods.get(file)?.names.get(name)
    if (!b || hops > MAX_HOPS) return undefined
    if (b.spec !== undefined) return this.importEntity(file, b.spec, b.name, hops + 1)
    if (b.cls) return { t: "class", cls: b.cls }
    return this.entity(b.node, file, undefined, undefined, hops + 1)
  }

  /** The class a type name stands for: declared or imported here, else the only class (or implementer) of that name. */
  classOfType(name: string | undefined, file: string): ClassDef | undefined {
    if (!name) return undefined
    const here = this.nameOf(file, name)
    if (here?.t === "class") return here.cls
    const all = this.classesByName.get(name) ?? this.implementers.get(name) ?? []
    return all.length === 1 ? all[0] : undefined
  }

  private scopes = new Map<Node, Map<ClassDef, FnScope>>()
  /** The names inside a method: one scope for each, so that a question that comes back to itself is seen. */
  private within(fn: Node, cls: ClassDef): FnScope {
    let m = this.scopes.get(fn)
    if (!m) this.scopes.set(fn, (m = new Map()))
    let s = m.get(cls)
    if (!s) m.set(cls, (s = new FnScope(this, fn, cls.file, cls)))
    return s
  }

  private deep = 0
  /** What an expression stands for, in `file`, with local names from `scope` and `this` from `cls`. */
  entity(node: Node | undefined, file: string, scope?: Scope, cls?: ClassDef, hops = 0): Entity | undefined {
    // `hops` starts over in every function a question passes through; this does not.
    if (this.deep > MAX_DEEP) return undefined
    this.deep++
    try { return this.meaning(node, file, scope, cls, hops) } finally { this.deep-- }
  }

  private meaning(node: Node | undefined, file: string, scope: Scope | undefined, cls: ClassDef | undefined, hops: number): Entity | undefined {
    const n = unwrap(node)
    if (!n || hops > MAX_HOPS) return undefined
    if (isFn(n)) return { t: "fn", def: { node: n, file, cls, scope } }
    switch (n.type) {
      case "Identifier": {
        const name = String(n.name)
        if (scope?.has(name)) return scope.get(name) ?? undefined
        return this.nameOf(file, name, hops + 1)
      }
      case "ThisExpression": return cls && { t: "inst", cls }
      case "ClassExpression": return { t: "class", cls: this.defineClass(n, file) }
      case "ObjectExpression": return { t: "obj", node: n, file, scope }
      case "NewExpression": {
        const c = this.entity(n.callee as Node, file, scope, cls, hops + 1)
        return c?.t === "class" ? { t: "inst", cls: c.cls } : undefined
      }
      case "MemberExpression":
      case "OptionalMemberExpression": {
        const key = n.computed ? ((n.property as Node)?.type === "StringLiteral" ? String((n.property as Node).value) : undefined) : keyName(n.property as Node)
        const obj = key ? this.entity(n.object as Node, file, scope, cls, hops + 1) : undefined
        if (!obj && key && CARRIER.test(pathOf(n.object as Node))) return this.carried(key)
        const got = obj && this.member(obj, key!, hops + 1)
        return got?.t === "fn" && got.def.node.kind === "get" ? this.result(got.def) ?? got : got
      }
      case "LogicalExpression":
        return n.operator === "&&" ? this.entity(n.right as Node, file, scope, cls, hops + 1) : this.entity(n.left as Node, file, scope, cls, hops + 1) ?? this.entity(n.right as Node, file, scope, cls, hops + 1)
      case "ConditionalExpression":
        return this.entity(n.consequent as Node, file, scope, cls, hops + 1) ?? this.entity(n.alternate as Node, file, scope, cls, hops + 1)
      case "AssignmentExpression": return this.entity(n.right as Node, file, scope, cls, hops + 1)
      case "CallExpression":
      case "OptionalCallExpression": {
        const callee = n.callee as Node, a0 = (n.arguments as Node[])?.[0]
        if (callee?.type === "Identifier" && callee.name === "require" && a0?.type === "StringLiteral") {
          const spec = String(a0.value), r = this.resolveFile(file, spec)
          if (r.file) return this.exportOf(r.file, "=", hops + 1) ?? { t: "module", file: r.file }
          return spec.startsWith(".") || r.dir !== undefined ? undefined : { t: "lib", path: libName(spec) }
        }
        // app.get('repo') after app.set('repo', …)
        if (callee?.type === "MemberExpression" && keyName(callee.property as Node) === "get" && a0?.type === "StringLiteral" && (n.arguments as Node[]).length === 1 && CARRIER.test(pathOf(callee.object as Node))) return this.carried(`set:${String(a0.value)}`)
        const c = this.entity(callee, file, scope, cls, hops + 1)
        // promisify(exec) is still exec; util.promisify, pify, bluebird's promisify alike.
        if (a0 && ((c?.t === "lib" && /(?:^|\.)(?:promisify|pify)$/.test(c.path)) || (callee?.type === "MemberExpression" && keyName(callee.property as Node) === "promisify"))) return this.entity(a0, file, scope, cls, hops + 1)
        // fn.bind(x) is fn.
        if (callee?.type === "MemberExpression" && keyName(callee.property as Node) === "bind") return this.entity(callee.object as Node, file, scope, cls, hops + 1)
        // Foo.getInstance(): the singleton pattern.
        if (callee?.type === "MemberExpression" && /^(?:getInstance|instance|shared)$/.test(keyName(callee.property as Node) ?? "")) {
          const k = this.entity(callee.object as Node, file, scope, cls, hops + 1)
          if (k?.t === "class") return { t: "inst", cls: k.cls }
        }
        // new Query().where(x).run(): a method that ends in `return this`.
        if (c?.t === "fn" && c.def.cls && callee?.type === "MemberExpression") {
          const last = (((c.def.node.body as Node)?.body as Node[]) ?? []).at?.(-1)
          if (last?.type === "ReturnStatement" && (last.argument as Node)?.type === "ThisExpression") return { t: "inst", cls: c.def.cls }
        }
        return c?.t === "fn" ? this.result(c.def) : undefined
      }
    }
    return undefined
  }

  private params = new Map<Node, Map<string, Entity | undefined>>()
  /** What a parameter gets: its declared class, its default, or what the code that calls the function hands in. */
  paramOf(fn: Node, name: string, file: string, cls?: ClassDef, outer?: Scope): Entity | undefined {
    let m = this.params.get(fn)
    if (!m) this.params.set(fn, (m = new Map()))
    if (m.has(name)) return m.get(name)
    m.set(name, undefined)
    let e: Entity | undefined
    for (const [i, raw] of ((fn.params as Node[]) ?? []).entries()) {
      const p = (raw.type === "TSParameterProperty" ? raw.parameter : raw) as Node
      const id = (p?.type === "AssignmentPattern" ? p.left : p) as Node
      const key = id?.type === "ObjectPattern" ? picked(id).find(([local]) => local === name)?.[1] : undefined
      if (!key && !(id?.type === "Identifier" && id.name === name)) continue
      const type = key ? undefined : this.classOfType(typeName(id), file)
      if (type) { e = { t: "inst", cls: type }; break }
      if (!key && p.type === "AssignmentPattern") e = this.entity(p.right as Node, file, outer, cls, 4)
      if (e) break
      // Whoever calls it says what it gets; two different answers are none.
      const got = new Map<unknown, Entity>()
      for (const s of this.sitesOf(fn)) {
        if (s.args.slice(0, i + 1).some((a) => a?.type === "SpreadElement")) continue
        const whole = s.args[i] && this.entity(s.args[i], s.file, s.scope, s.cls, 4)
        const g = key && whole ? this.member(whole, String(key.name ?? key.value), 4) : whole
        if (g) got.set(g.t === "inst" || g.t === "class" ? g.cls : g.t === "fn" ? g.def.node : g.t === "obj" ? g.node : JSON.stringify(g), g)
      }
      if (got.size === 1) e = [...got.values()][0]
      break
    }
    m.set(name, e)
    return e
  }

  /** Goes up when more is known: what was worked out before that is asked again. */
  epoch = 0
  private sites: Map<Node, { args: Node[]; file: string; scope?: Scope; cls?: ClassDef }[]> | undefined
  /** `req.repo = …`, `app.locals.repo = …`, `fastify.decorate('repo', …)`, `app.set('repo', …)`: the object every handler finds under that name. */
  private shared = new Map<string, { node: Node; file: string; scope?: Scope; cls?: ClassDef }[]>()

  /** Every call of one of the project's functions and constructors, by the function it runs. */
  private sitesOf(fn: Node) {
    if (this.sites) return this.sites.get(fn) ?? []
    const sites = (this.sites = new Map())
    const calls: { node: Node; file: string; scope?: Scope; cls?: ClassDef }[] = []
    const share = (key: string, at: { node: Node; file: string; scope?: Scope; cls?: ClassDef }) => { const l = this.shared.get(key) ?? []; if (l.length < 8) l.push(at); this.shared.set(key, l) }
    const walk = (n: unknown, file: string, scope: Scope | undefined, cls: ClassDef | undefined) => {
      if (!n || typeof n !== "object") return
      if (Array.isArray(n)) { for (const c of n) walk(c, file, scope, cls); return }
      const node = n as Node
      if (typeof node.type !== "string") return
      if (/^Class(?:Declaration|Expression)$/.test(node.type)) cls = (this.classesByName.get(String((node.id as Node)?.name ?? "")) ?? []).find((c) => c.node === node)
      else if (isFn(node)) scope = new FnScope(this, node, file, cls, scope)
      else if (/^(?:New|Call|OptionalCall)Expression$/.test(node.type)) {
        const args = (node.arguments as Node[]) ?? [], callee = node.callee as Node
        if (args.some((a) => /^(?:Identifier|NewExpression|ObjectExpression|MemberExpression|CallExpression|ThisExpression|LogicalExpression|AwaitExpression|FunctionExpression|ArrowFunctionExpression)$/.test(String(a?.type)))) calls.push({ node, file, scope, cls })
        const how = callee?.type === "MemberExpression" ? keyName(callee.property as Node) : undefined
        if (args.length === 2 && args[0].type === "StringLiteral" && /^(?:decorate|decorateRequest|set)$/.test(how ?? "") && CARRIER.test(pathOf(callee.object as Node)))
          share(`${how === "set" ? "set:" : ""}${String(args[0].value)}`, { node: args[1], file, scope, cls })
      } else if (node.type === "AssignmentExpression" && (node.left as Node)?.type === "MemberExpression" && !(node.left as Node).computed && CARRIER.test(pathOf((node.left as Node).object as Node)))
        share(keyName((node.left as Node).property as Node) ?? "", { node: node.right as Node, file, scope, cls })
      for (const k in node) if (!SKIP_KEYS.has(k)) walk(node[k], file, scope, cls)
    }
    for (const [file, program] of this.programs) walk(program, file, undefined, undefined)
    for (const { node, file, scope, cls } of calls) {
      const callee = node.callee as Node
      const c = callee.type === "Super" ? undefined : this.entity(callee, file, scope, cls)
      const to = node.type === "NewExpression" ? this.ctorOf(c?.t === "class" ? c.cls : undefined) : callee.type === "Super" ? this.ctorOf(cls && this.above(cls)) : c?.t === "fn" ? c.def : undefined
      if (!to) continue
      const l = sites.get(to.node) ?? []
      if (l.length < 20) l.push({ args: node.arguments as Node[], file, scope, cls })
      sites.set(to.node, l)
    }
    // Answers given while this was being put together knew only half of it.
    this.params.clear()
    this.results.clear()
    this.carriedBy.clear()
    this.epoch++
    return this.sites!.get(fn) ?? []
  }

  private carriedBy = new Map<string, Entity | undefined>()
  /** The one object kept under a name on the request or the app. */
  private carried(key: string): Entity | undefined {
    this.sitesOf(NOBODY)
    if (this.carriedBy.has(key)) return this.carriedBy.get(key)
    // `req.url = req.url.slice(3)` asks for itself.
    this.carriedBy.set(key, undefined)
    const got = new Map<unknown, Entity>()
    for (const x of this.shared.get(key) ?? []) {
      const e = this.entity(x.node, x.file, x.scope, x.cls, 2)
      if (e?.t === "inst") got.set(e.cls, e)
      else if (e?.t === "obj") got.set(e.node, e)
      else if (e?.t === "fn") got.set(e.def.node, e)
    }
    const only = got.size === 1 ? [...got.values()][0] : undefined
    this.carriedBy.set(key, only)
    return only
  }

  private results = new Map<Node, Map<ClassDef | undefined, Entity | undefined>>()
  /** The object a function gives back: `make()`, `Repo.create()`, a getter. */
  private result(def: FnDef, scope?: Scope): Entity | undefined {
    let m = this.results.get(def.node)
    if (!m) this.results.set(def.node, (m = new Map()))
    if (m.has(def.cls)) return m.get(def.cls)
    m.set(def.cls, undefined)
    const inside = new FnScope(this, def.node, def.file, def.cls, scope ?? def.scope)
    const body = def.node.body as Node
    let e: Entity | undefined
    if (body?.type !== "BlockStatement") e = this.entity(body, def.file, inside, def.cls, 4)
    else ownNodes(body.body, (n) => { if (n.type === "ReturnStatement") e ??= this.entity(n.argument as Node, def.file, inside, def.cls, 4) })
    // Text, a promise of a row, a library's object: only our own objects have methods to follow.
    if (e?.t !== "inst" && e?.t !== "obj" && e?.t !== "fn") e = undefined
    m.set(def.cls, e)
    return e
  }

  /** The class above, and the constructor `new X()` runs: its own or the nearest inherited one. */
  above(cls: ClassDef): ClassDef | undefined {
    const sup = cls.superNode ? this.entity(cls.superNode, cls.file) : undefined
    return sup?.t === "class" && sup.cls !== cls ? sup.cls : undefined
  }
  ctorOf(cls: ClassDef | undefined, on: ClassDef | undefined = cls, hops = 0): FnDef | undefined {
    if (!cls || hops > 5) return undefined
    return cls.ctor ? { node: cls.ctor, file: cls.file, cls: on, own: cls } : this.ctorOf(this.above(cls), on, hops + 1)
  }

  member(ent: Entity, prop: string, hops = 0): Entity | undefined {
    if (hops > MAX_HOPS) return undefined
    switch (ent.t) {
      case "lib": return { t: "lib", path: prop === "default" || (prop === "promises" && ent.path === "fs") || (prop === "posix" && ent.path === "path") ? ent.path : join(ent.path, prop) }
      case "module": return this.exportOf(ent.file, prop, hops + 1)
      case "obj":
        for (const p of (ent.node.properties as Node[]) ?? []) {
          if (keyName(p.key as Node) !== prop) continue
          if (p.type === "ObjectMethod") return { t: "fn", def: { node: p, file: ent.file, scope: ent.scope } }
          return this.entity(p.value as Node, ent.file, ent.scope, undefined, hops + 1)
        }
        return undefined
      case "class": {
        const m = ent.cls.statics.get(prop)
        if (m) return { t: "fn", def: { node: m, file: ent.cls.file, cls: ent.cls } }
        const f = ent.cls.fields.get(prop)
        return f?.init ? this.entity(f.init, ent.cls.file, undefined, ent.cls, hops + 1) : undefined
      }
      case "inst": {
        const m = ent.cls.methods.get(prop)
        if (m) return { t: "fn", def: { node: m, file: ent.cls.file, cls: ent.cls } }
        const f = ent.cls.fields.get(prop)
        if (f) {
          const c = this.classOfType(f.type, ent.cls.file)
          return c ? { t: "inst", cls: c } : f.init ? this.entity(f.init, ent.cls.file, f.by && this.within(f.by, ent.cls), ent.cls, hops + 1) : undefined
        }
        const sup = ent.cls.superNode ? this.entity(ent.cls.superNode, ent.cls.file, undefined, undefined, hops + 1) : undefined
        const up = sup?.t === "class" && sup.cls !== ent.cls ? this.member({ t: "inst", cls: sup.cls }, prop, hops + 1) : undefined
        // An inherited method runs on this object: what it calls on `this` starts from our class.
        return up?.t === "fn" && up.def.cls ? { t: "fn", def: { ...up.def, own: up.def.own ?? up.def.cls, cls: ent.cls } } : up
      }
      case "fn": return undefined
    }
  }
}

const join = (lib: string, name: string) => (lib === name ? lib : `${lib}.${name}`)

/** `{ a, b: c = 1 }` → [local name, key]. */
function picked(n: Node): [string, Node][] {
  return ((n.properties as Node[]) ?? []).flatMap((p): [string, Node][] => {
    const v = (p.value as Node)?.type === "AssignmentPattern" ? ((p.value as Node).left as Node) : (p.value as Node)
    return p.type === "ObjectProperty" && v?.type === "Identifier" ? [[String(v.name), p.key as Node]] : []
  })
}

export function patternNames(n: Node | undefined): string[] {
  if (!n) return []
  if (n.type === "Identifier") return [String(n.name)]
  if (n.type === "ObjectPattern") return ((n.properties as Node[]) ?? []).flatMap((p) => patternNames((p.value ?? p.argument) as Node))
  if (n.type === "ArrayPattern") return ((n.elements as Node[]) ?? []).flatMap((e) => patternNames(e))
  if (n.type === "AssignmentPattern") return patternNames(n.left as Node)
  return []
}

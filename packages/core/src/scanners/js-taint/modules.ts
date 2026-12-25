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
export interface FnDef { node: Node; file: string; cls?: ClassDef; own?: ClassDef }
export interface ClassDef { name: string; node: Node; file: string; methods: Map<string, Node>; statics: Map<string, Node>; fields: Map<string, { type?: string; init?: Node }>; superName?: string; superNode?: Node; ctor?: Node }
export type Entity =
  | { t: "fn"; def: FnDef }
  | { t: "class"; cls: ClassDef }
  | { t: "inst"; cls: ClassDef }
  | { t: "obj"; node: Node; file: string }
  | { t: "module"; file: string }
  | { t: "lib"; path: string }
export type Scope = Map<string, Entity | null>

interface Binding { node?: Node; spec?: string; name?: string; cls?: ClassDef }
interface ModuleInfo {
  file: string
  names: Map<string, Binding>
  /** Exported name → local name or expression. "default" and "=" (module.exports = …) included. */
  exports: Map<string, { local?: string; node?: Node; spec?: string; name?: string }>
  stars: string[]
}

const MAX_HOPS = 12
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

export class Modules {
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
          // this.svc = svc (typed parameter) or this.svc = new Service().
          const types = new Map(((m.params as Node[]) ?? []).map((p) => [String((p as Node).name ?? ""), typeName(p)]))
          for (const s of (((m.body as Node)?.body as Node[]) ?? [])) {
            const e = s.expression as Node | undefined
            const l = e?.left as Node | undefined
            if (e?.type !== "AssignmentExpression" || l?.type !== "MemberExpression" || (l.object as Node)?.type !== "ThisExpression") continue
            const f = keyName(l.property as Node), r = unwrap(e.right as Node)
            if (f) cls.fields.set(f, r?.type === "Identifier" && types.get(String(r.name)) ? { type: types.get(String(r.name)) } : { init: r })
          }
        }
      } else if (/^Class(?:Private|Accessor)?Property$/.test(String(m.type))) {
        const v = unwrap(m.value as Node | undefined)
        if (isFn(v)) (m.static ? cls.statics : cls.methods).set(key, v!)
        else cls.fields.set(key, { type: typeName(m), init: v })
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

  /** What an expression stands for, in `file`, with local names from `scope` and `this` from `cls`. */
  entity(node: Node | undefined, file: string, scope?: Scope, cls?: ClassDef, hops = 0): Entity | undefined {
    const n = unwrap(node)
    if (!n || hops > MAX_HOPS) return undefined
    if (isFn(n)) return { t: "fn", def: { node: n, file, cls } }
    switch (n.type) {
      case "Identifier": {
        const name = String(n.name)
        if (scope?.has(name)) return scope.get(name) ?? undefined
        return this.nameOf(file, name, hops + 1)
      }
      case "ThisExpression": return cls && { t: "inst", cls }
      case "ClassExpression": return { t: "class", cls: this.defineClass(n, file) }
      case "ObjectExpression": return { t: "obj", node: n, file }
      case "NewExpression": {
        const c = this.entity(n.callee as Node, file, scope, cls, hops + 1)
        return c?.t === "class" ? { t: "inst", cls: c.cls } : undefined
      }
      case "MemberExpression":
      case "OptionalMemberExpression": {
        const key = n.computed ? ((n.property as Node)?.type === "StringLiteral" ? String((n.property as Node).value) : undefined) : keyName(n.property as Node)
        const obj = key ? this.entity(n.object as Node, file, scope, cls, hops + 1) : undefined
        return obj && this.member(obj, key!, hops + 1)
      }
      case "CallExpression":
      case "OptionalCallExpression": {
        const callee = n.callee as Node, a0 = (n.arguments as Node[])?.[0]
        if (callee?.type === "Identifier" && callee.name === "require" && a0?.type === "StringLiteral") {
          const spec = String(a0.value), r = this.resolveFile(file, spec)
          if (r.file) return this.exportOf(r.file, "=", hops + 1) ?? { t: "module", file: r.file }
          return spec.startsWith(".") || r.dir !== undefined ? undefined : { t: "lib", path: libName(spec) }
        }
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
        return undefined
      }
    }
    return undefined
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
          if (p.type === "ObjectMethod") return { t: "fn", def: { node: p, file: ent.file } }
          return this.entity(p.value as Node, ent.file, undefined, undefined, hops + 1)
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
          return c ? { t: "inst", cls: c } : f.init ? this.entity(f.init, ent.cls.file, undefined, ent.cls, hops + 1) : undefined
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

function patternNames(n: Node | undefined): string[] {
  if (!n) return []
  if (n.type === "Identifier") return [String(n.name)]
  if (n.type === "ObjectPattern") return ((n.properties as Node[]) ?? []).flatMap((p) => patternNames((p.value ?? p.argument) as Node))
  if (n.type === "ArrayPattern") return ((n.elements as Node[]) ?? []).flatMap((e) => patternNames(e))
  if (n.type === "AssignmentPattern") return patternNames(n.left as Node)
  return []
}

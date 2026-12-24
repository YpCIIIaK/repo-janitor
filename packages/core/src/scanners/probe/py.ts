import type { Expr, PyNode, Stmt } from "../py-taint/parse"
import type { Modules } from "../py-taint/modules"
import type { E, Fn, P, S, World } from "./run"

const kids = (v: unknown) => ((v as PyNode[]) ?? []).filter(Boolean)
const ESC: Record<string, string> = { n: "\n", r: "\r", t: "\t", "\\": "\\", "'": "'", '"': '"', "0": "\0", "\n": "" }
/** The text of a literal; an escape Python does not know stays as written. */
const cook = (s: string) => s.replace(/\\(?:x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|([\s\S]))/g, (all, x, u, c) => (x || u ? String.fromCharCode(parseInt(x ?? u, 16)) : ESC[c] ?? all))

function target(n: Expr | undefined): P {
  switch (n?.type) {
    case "Name": return ["name", String(n.id)]
    case "Paren": return target(n.value as Expr)
    case "Tuple": case "List": return ["items", kids(n.elts).map(target)]
  }
  return ["other", null]
}

const fns = new WeakMap<object, Fn>()
export function pyFn(n: Stmt, file: string, cls?: string): Fn {
  const had = fns.get(n)
  if (had) return had
  const fn: Fn = { params: [], body: [], node: n, file, cls }
  fns.set(n, fn)
  fn.params = kids(n.params).map((p) => ({ p: [/args$/.test(String(p.kind)) ? "rest" : "name", String(p.name)], init: p.default ? expr(p.default as Expr, file) : null }))
  fn.body = block(n.body, file)
  return fn
}
const block = (v: unknown, file: string): S[] => kids(v).flatMap((s) => stmt(s, file))

function stmt(n: Stmt, file: string): S[] {
  const x = (e: unknown) => expr(e as Expr, file)
  switch (n.type) {
    case "ExprStmt": return [["do", x(n.value)]]
    case "Assign": { const [first, ...rest] = kids(n.targets); const p = target(first); return [["let", p, x(n.value), n.line], ...rest.map((t): S => ["let", target(t), p[0] === "name" ? ["name", p[1]] : x(n.value)])] }
    case "AugAssign": return [["let", target(n.target as Expr), ["bin", String(n.op).replace(/=$/, ""), x(n.target), x(n.value)]]]
    case "Return": return [["ret", n.value ? x(n.value) : null]]
    case "Raise": return [["throw"]]
    case "Assert": return [["if", x(n.test), [], [["throw"]]]]
    case "Break": return [["break"]]
    case "Continue": return [["continue"]]
    case "If": return [["if", x(n.test), block(n.body, file), block(n.orelse, file)]]
    case "While": return [["while", x(n.test), block(n.body, file)]]
    case "For": return [["for", target(n.target as Expr), x(n.iter), block(n.body, file)], ...block(n.orelse, file)]
    case "With": return [...kids(n.items).map((i): S => (i.as ? ["let", target(i.as as Expr), x(i.expr)] : ["do", x(i.expr)])), ...block(n.body, file)]
    case "Try": { const h = kids(n.handlers); return [["try", [...block(n.body, file), ...block(n.orelse, file)], h.length ? block(h[0].body, file) : null, block(n.final, file)]] }
    case "FunctionDef": return [["let", ["name", String(n.name)], ["fn", pyFn(n, file)]]]
    case "Match": return [["do", ["?", [x(n.subject)]]]]
  }
  return []
}

function expr(n: Expr | undefined, file: string): E {
  const x = (e: unknown) => expr(e as Expr, file)
  if (!n) return ["lit", null]
  switch (n.type) {
    case "Paren": case "Await": return x(n.value)
    case "Const": return ["lit", n.value === "True" ? true : n.value === "False" ? false : null]
    case "Num": return ["lit", Number(String(n.value).replace(/_/g, ""))]
    case "Name": return ["name", String(n.id)]
    case "Str": {
      const text = (s: string) => (n.raw ? s : cook(s))
      if (!n.f) return ["lit", text(String(n.value))]
      const holes = kids(n.parts), bits = String(n.value).split("{}")
      if (bits.length !== holes.length + 1) return ["?", holes.map(x)]
      return ["str", bits.flatMap((b, i) => [text(b), ...(holes[i] ? [x(holes[i])] : [])])]
    }
    case "Attribute": return ["get", x(n.value), String(n.attr), n.line]
    case "Subscript": {
      const i = n.index as Expr
      if (i.type === "Slice") return i.step ? ["?", [x(n.value)]] : ["slice", x(n.value), i.lower ? x(i.lower) : null, i.upper ? x(i.upper) : null]
      return i.type === "Str" && !i.f ? ["get", x(n.value), String(i.value), n.line] : ["at", x(n.value), x(i), n.line]
    }
    case "BoolOp": { const [a, b] = kids(n.values); return [n.op === "or" ? "or" : "and", x(a), x(b)] }
    case "UnaryOp": return n.op === "not" ? ["not", x(n.operand)] : n.op === "-" ? ["neg", x(n.operand)] : ["?", [x(n.operand)]]
    case "Compare": {
      const all = [n.left as Expr, ...kids(n.comparators)], ops = (n.ops as string[]) ?? []
      return ops.map((op, i): E => ["bin", String(op), x(all[i]), x(all[i + 1])]).reduce((a, b) => ["and", a, b])
    }
    case "BinOp": {
      const l = n.left as Expr
      if (n.op === "%" && l.type === "Str" && !l.f) {
        const r = n.right as Expr, args = r.type === "Tuple" ? kids(r.elts) : [r], bits = String(l.value).split("%s")
        if (bits.length === args.length + 1 && !bits.some((b) => b.includes("%"))) return ["str", bits.flatMap((b, i) => [l.raw ? b : cook(b), ...(args[i] ? [x(args[i])] : [])])]
      }
      return n.op === "+" || n.op === "-" ? ["bin", String(n.op), x(l), x(n.right)] : ["?", [x(l), x(n.right)]]
    }
    case "IfExp": return ["if", x(n.test), x(n.body), x(n.orelse)]
    case "NamedExpr": return ["set", target(n.target as Expr), x(n.value)]
    case "Tuple": case "List": return ["list", kids(n.elts).map((e): E => (e.type === "Starred" ? ["?", [x(e.value)]] : x(e)))]
    case "Set": return ["call", ["name", "set"], [["list", kids(n.elts).map(x)]], {}, 0, undefined]
    case "Dict": { const v = kids(n.values); return ["dict", kids(n.keys).flatMap((k, i): [string, E][] => (k.type === "Str" && v[i] ? [[String(k.value), x(v[i])]] : []))] }
    case "Lambda": return ["fn", { params: kids(n.params).map((p) => ({ p: ["name", String(p.name)], init: null })), body: [["ret", x(n.body)]], file }]
    case "GeneratorExp": case "ListComp": case "SetComp": {
      const [g, more] = kids(n.gens)
      const t = g && target(g.target as Expr)
      if (!g || more || t[0] !== "name") break
      const fn = (e: E): E => ["fn", { params: [{ p: t, init: null }], body: [["ret", e]], file }]
      const over = kids(g.ifs).reduce<E>((o, c) => ["call", ["get", o, "filter", 0], [fn(x(c))], {}, 0, undefined], x(g.iter))
      return ["call", ["get", over, "map", 0], [fn(x(n.elt))], {}, 0, undefined]
    }
    case "Call": {
      const args = kids(n.args)
      const kw = Object.fromEntries(args.filter((a) => a.name).map((a) => [String(a.name), x(a.value)]))
      return ["call", x(n.func), args.filter((a) => !a.name).map((a): E => (a.star ? ["?", [x(a.value)]] : x(a.value))), kw, n.line, n.func]
    }
  }
  return ["?", []]
}

export function pyWorld(modules: Modules, bodies: Map<string, Stmt[]>): World {
  const tables = new Map<string, Map<string, Expr>>()
  return {
    lang: "py",
    resolve(c, file, cls) {
      const r = modules.resolve(c as Expr | undefined, file, cls as string | undefined, new Map())
      if (!r?.fn) return undefined
      const still = kids(r.fn.node.decorators).some((d) => /staticmethod/.test(JSON.stringify(d)))
      return { fn: pyFn(r.fn.node, r.fn.file, r.fn.cls), method: !!r.fn.cls && !still }
    },
    constant(name, file) {
      let t = tables.get(file)
      if (!t) {
        tables.set(file, (t = new Map()))
        for (const s of bodies.get(file) ?? []) if (s.type === "Assign") for (const x of kids(s.targets)) if (x.type === "Name") t.set(String(x.id), s.value as Expr)
      }
      const n = t.get(name)
      const compiled = n?.type === "Call" && /"attr":"compile"/.test(JSON.stringify(n.func))
      if (!n || !(compiled || /^(?:Str|Num|Const|Tuple|List|Set|Dict)$/.test(n.type))) return undefined
      return { e: expr(n, file), file }
    },
  }
}

export function pyRoot(body: Stmt[], file: string, at: number): Fn[] {
  const around: { n: Stmt; cls?: string }[] = []
  const last = (n: PyNode): number => {
    let m = n.line
    for (const v of Object.values(n)) for (const c of Array.isArray(v) ? v : [v]) if (c && typeof c === "object" && typeof (c as PyNode).line === "number") m = Math.max(m, last(c as PyNode))
    return m
  }
  const visit = (list: Stmt[], cls?: string) => {
    for (const s of list) {
      if (s.type === "FunctionDef" && s.line <= at + 3 && last(s) >= at) around.push({ n: s, cls })
      for (const k of ["body", "orelse", "final"]) if (Array.isArray(s[k])) visit(s[k] as Stmt[], s.type === "ClassDef" ? String(s.name) : cls)
      for (const h of kids(s.handlers)) visit(kids(h.body), cls)
    }
  }
  visit(body)
  return around.reverse().slice(0, 2).map((x) => pyFn(x.n, file, x.cls))
}

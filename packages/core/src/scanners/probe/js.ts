import type { Node } from "../../ast"
import type { Modules } from "../js-taint/modules"
import type { E, Fn, P, S, World } from "./run"

const line = (n: Node) => (n.loc as { start: { line: number } } | undefined)?.start.line ?? 0
const str = (n: Node | undefined): string | undefined => (n?.type === "Identifier" ? String(n.name) : n?.type === "StringLiteral" || n?.type === "NumericLiteral" ? String(n.value) : n?.type === "PrivateName" ? String((n.id as Node)?.name) : undefined)
const kids = (v: unknown) => ((v as Node[]) ?? []).filter(Boolean)
const FN = /^(?:FunctionDeclaration|FunctionExpression|ArrowFunctionExpression|ObjectMethod|ClassMethod|ClassPrivateMethod)$/

function pattern(n: Node | undefined): P {
  switch (n?.type) {
    case "Identifier": return ["name", String(n.name)]
    case "AssignmentPattern": return pattern(n.left as Node)
    case "TSParameterProperty": return pattern(n.parameter as Node)
    case "RestElement": return ["rest", str(n.argument as Node) ?? ""]
    case "ArrayPattern": return ["items", ((n.elements as Node[]) ?? []).map((x) => (x ? pattern(x) : null))]
    case "ObjectPattern":
      return ["fields", kids(n.properties).filter((p) => p.type === "ObjectProperty").map((p): [string, P, E | null] => {
        const v = p.value as Node
        return [str(p.key as Node) ?? "", pattern(v), v.type === "AssignmentPattern" ? expr(v.right as Node) : null]
      })]
  }
  return ["other", n ? expr(n) : null]
}

const fns = new WeakMap<object, Fn>()
export function jsFn(n: Node, file: string, cls?: unknown): Fn {
  const had = fns.get(n)
  if (had) return had
  const fn: Fn = { params: [], body: [], node: n, file, cls }
  fns.set(n, fn)
  current.push(file)
  try {
    fn.params = kids(n.params).map((p) => ({ p: pattern(p), init: p.type === "AssignmentPattern" ? expr(p.right as Node) : null }))
    const b = n.body as Node
    fn.body = b.type === "BlockStatement" ? kids(b.body).flatMap(stmt) : [["ret", expr(b)]]
    // Declared functions are there from the first line.
    fn.body.sort((x, y) => Number(hoisted(y)) - Number(hoisted(x)))
  } finally { current.pop() }
  return fn
}
const hoisted = (s: S) => s[0] === "let" && s[2][0] === "fn" && (s[2][1].node as Node | undefined)?.type === "FunctionDeclaration"
/** The file being translated: closures remember where they are from. */
const current: string[] = []

const block = (n: Node | undefined): S[] => (!n ? [] : n.type === "BlockStatement" ? kids(n.body).flatMap(stmt) : stmt(n))

function stmt(n: Node): S[] {
  switch (n.type) {
    case "ExpressionStatement": return [["do", expr(n.expression as Node)]]
    case "VariableDeclaration": return kids(n.declarations).map((d): S => ["let", pattern(d.id as Node), d.init ? expr(d.init as Node) : ["lit", undefined], line(d)])
    case "FunctionDeclaration": return [["let", ["name", str(n.id as Node) ?? ""], ["fn", jsFn(n, current.at(-1) ?? "")]]]
    case "ReturnStatement": return [["ret", n.argument ? expr(n.argument as Node) : null]]
    case "ThrowStatement": return [["throw"]]
    case "BreakStatement": return [["break"]]
    case "ContinueStatement": return [["continue"]]
    case "BlockStatement": return block(n)
    case "IfStatement": return [["if", expr(n.test as Node), block(n.consequent as Node), block(n.alternate as Node | undefined)]]
    case "TryStatement": return [["try", block(n.block as Node), n.handler ? block((n.handler as Node).body as Node) : null, block(n.finalizer as Node | undefined)]]
    case "ForOfStatement": { const l = n.left as Node; return [["for", pattern(l.type === "VariableDeclaration" ? (kids(l.declarations)[0].id as Node) : l), expr(n.right as Node), block(n.body as Node)]] }
    case "WhileStatement": return [["while", expr(n.test as Node), block(n.body as Node)]]
    case "ForStatement": case "ForInStatement": case "DoWhileStatement": return [["for", ["other", null], ["?", []], block(n.body as Node)]]
    case "SwitchStatement": {
      // Cases in order, each tried against the value; falling through is rare enough to leave out.
      const d = expr(n.discriminant as Node)
      return kids(n.cases).reduceRight<S[]>((rest, c) => {
        const body = kids(c.consequent).flatMap(stmt).filter((s) => s[0] !== "break")
        return c.test ? [["if", ["bin", "===", d, expr(c.test as Node)], body, rest]] : body
      }, [])
    }
  }
  return []
}

const item = (n: Node): E => (n.type === "SpreadElement" ? ["?", [expr(n.argument as Node)]] : expr(n))

function expr(n: Node): E {
  switch (n.type) {
    case "StringLiteral": case "NumericLiteral": case "BooleanLiteral": return ["lit", n.value]
    case "NullLiteral": return ["lit", null]
    case "Identifier": return ["name", String(n.name)]
    case "ThisExpression": return ["name", "this"]
    case "RegExpLiteral": try { return ["re", new RegExp(String(n.pattern), String(n.flags ?? ""))] } catch { return ["?", []] }
    case "TSAsExpression": case "TSNonNullExpression": case "TSSatisfiesExpression": case "TSTypeAssertion": case "ParenthesizedExpression": case "TypeCastExpression": case "ChainExpression": return expr(n.expression as Node)
    case "AwaitExpression": return expr(n.argument as Node)
    case "TemplateLiteral": {
      const q = kids(n.quasis), e = kids(n.expressions)
      return ["str", q.flatMap((x, i) => [String((x.value as { cooked?: string }).cooked ?? ""), ...(e[i] ? [expr(e[i])] : [])])]
    }
    case "MemberExpression": case "OptionalMemberExpression": {
      const o = expr(n.object as Node), p = n.property as Node
      const got: E = n.computed && p.type !== "StringLiteral" ? ["at", o, expr(p), line(n)] : ["get", o, str(p) ?? "", line(n)]
      return n.optional ? ["if", ["bin", "==", o, ["lit", null]], ["lit", undefined], got] : got
    }
    case "CallExpression": case "OptionalCallExpression": {
      const c = n.callee as Node
      if (c.type === "Import" || c.type === "Super") return ["?", []]
      const call: E = ["call", callee(c), kids(n.arguments).map(item), {}, line(n), c]
      return c.optional && c.object ? ["if", ["bin", "==", expr(c.object as Node), ["lit", null]], ["lit", undefined], call] : call
    }
    case "NewExpression": return ["new", expr(n.callee as Node), kids(n.arguments).map(item), line(n)]
    case "LogicalExpression": return [n.operator === "&&" ? "and" : n.operator === "||" ? "or" : "??", expr(n.left as Node), expr(n.right as Node)]
    case "UnaryExpression":
      if (n.operator === "!") return ["not", expr(n.argument as Node)]
      if (n.operator === "-") return ["neg", expr(n.argument as Node)]
      if (n.operator === "typeof") return ["call", ["name", "typeof"], [expr(n.argument as Node)], {}, 0, undefined]
      return ["?", [expr(n.argument as Node)]]
    case "BinaryExpression": return n.operator === "in" || n.operator === "instanceof" ? ["?", [expr(n.left as Node), expr(n.right as Node)]] : ["bin", String(n.operator), expr(n.left as Node), expr(n.right as Node)]
    case "ConditionalExpression": return ["if", expr(n.test as Node), expr(n.consequent as Node), expr(n.alternate as Node)]
    case "AssignmentExpression": {
      const op = String(n.operator), l = n.left as Node, r = expr(n.right as Node)
      const p = pattern(l)
      if (op === "=") return ["set", p, r]
      return ["set", p, op === "||=" ? ["or", expr(l), r] : op === "&&=" ? ["and", expr(l), r] : op === "??=" ? ["??", expr(l), r] : ["bin", op.slice(0, -1), expr(l), r]]
    }
    case "ArrayExpression": return ["list", kids(n.elements).map(item)]
    case "ObjectExpression": return ["dict", kids(n.properties).filter((p) => p.type === "ObjectProperty" && !p.computed).map((p): [string, E] => [str(p.key as Node) ?? "", expr(p.value as Node)])]
    case "SequenceExpression": { const x = kids(n.expressions).map(expr); return x.reduce((a, b) => ["if", ["bin", "===", a, a], b, b]) }
  }
  if (FN.test(String(n.type))) return ["fn", jsFn(n, current.at(-1) ?? "")]
  return ["?", []]
}
/** `a?.b()`: the test for null is made once, around the call. */
function callee(c: Node): E {
  const e = expr(c)
  return c.optional && e[0] === "if" ? e[3] : e
}

export function jsWorld(modules: Modules, programs: Map<string, Node>): World {
  const tables = new Map<string, Map<string, Node>>()
  const table = (file: string) => {
    let t = tables.get(file)
    if (!t) {
      tables.set(file, (t = new Map()))
      for (const s of kids(programs.get(file)?.body)) {
        const d = s.type === "ExportNamedDeclaration" ? (s.declaration as Node | undefined) : s
        if (d?.type === "VariableDeclaration" && d.kind === "const") for (const v of kids(d.declarations)) if (v.init && (v.id as Node).type === "Identifier") t.set(String((v.id as Node).name), v.init as Node)
      }
    }
    return t
  }
  return {
    lang: "js",
    resolve(c, file, cls) {
      const ent = modules.entity(c as Node, file, undefined, cls as never)
      return ent?.t === "fn" ? { fn: jsFn(ent.def.node, ent.def.file, ent.def.cls), method: false } : undefined
    },
    constant(name, file) {
      const n = table(file).get(name)
      // Only what is written out: a list, a pattern, a string, a set of them.
      if (!n || !/^(?:StringLiteral|NumericLiteral|BooleanLiteral|RegExpLiteral|ArrayExpression|ObjectExpression|TemplateLiteral|NewExpression|TSAsExpression)$/.test(String(n.type))) return undefined
      return { e: expr(n), file }
    },
  }
}

/** The outermost function around a line that is still a handler, not a wrapper of the whole file. */
export function jsRoot(program: Node, file: string, at: number, classOf?: (n: Node) => unknown): Fn[] {
  const around: Node[] = []
  const visit = (n: Node, depth: number) => {
    const loc = n.loc as { start: { line: number }; end: { line: number } } | undefined
    if (depth > 80 || (loc && (loc.start.line > at || loc.end.line < at))) return
    if (FN.test(String(n.type))) around.push(n)
    for (const [k, v] of Object.entries(n)) {
      if (k === "loc" || /omments$/.test(k) || k === "extra" || k === "errors" || k === "tokens") continue
      for (const c of Array.isArray(v) ? v : [v]) if (c && typeof c === "object" && (c as Node).type) visit(c as Node, depth + 1)
    }
  }
  visit(program, 0)
  return around.reverse().slice(0, 2).map((n) => jsFn(n, file, classOf?.(n)))
}

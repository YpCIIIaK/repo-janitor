/**
 * Functions a framework calls with data from outside, found by where they stand in the file rather than by the
 * names of their parameters: route callbacks, GraphQL resolvers, server actions, loaders, callable cloud functions.
 */
import type { Node } from "../../ast"

/** What the framework puts in a parameter: the request object itself, or a value (under `field`, when only that part is outside data). */
export type Given = { as: "request" } | { as: "value"; src: string; field?: string }

const isFn = (n: Node | undefined): boolean => /^(?:FunctionDeclaration|FunctionExpression|ArrowFunctionExpression|ObjectMethod)$/.test(String(n?.type ?? ""))
const nameOf = (n: Node | undefined): string => String(n?.name ?? n?.value ?? "")
const plain = (n: Node | undefined): Node | undefined => (/^TS(?:As|Satisfies|NonNull)Expression$|^ParenthesizedExpression$/.test(String(n?.type)) ? plain(n!.expression as Node) : n)
const usesServer = (n: Node | undefined): boolean => ((n?.directives as Node[]) ?? []).some((d) => (d.value as Node)?.value === "use server")

/** Objects whose `.get("/x", fn)` sends a request or looks something up instead of answering one. */
const CALLER = /^(?:\$|jQuery|axios|http|https|request|superagent|got|ky|needle|client|api|\w*[aA]pi|\w*[cC]lient|\w*[mM]ock\w*|nock|agent|supertest|cy|page|cache|map|store|fetcher|this)$/
const METHODS = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/

function rootName(n: Node | undefined): string {
  if (!n) return ""
  if (n.type === "Identifier") return nameOf(n)
  if (/MemberExpression$/.test(String(n.type))) return nameOf(n.property as Node)
  if (/CallExpression$/.test(String(n.type))) return rootName((n.callee as Node)?.object as Node ?? (n.callee as Node))
  if (n.type === "NewExpression") return `new ${nameOf(n.callee as Node)}`
  return n.type === "ThisExpression" ? "this" : ""
}

export function handlerParams(program: Node | undefined, file: string, content: string): Map<Node, Map<number, Given>> {
  const out = new Map<Node, Map<number, Given>>()
  const give = (fn: Node, i: number, g: Given) => { const m = out.get(fn) ?? new Map<number, Given>(); if (!m.has(i)) m.set(i, g); out.set(fn, m) }
  const graphql = /graphql|apollo|\bgql\b|resolvers?\b/i.test(content)
  const callable = /\bfirebase-functions\b/.test(content)
  const svelte = /(?:^|\/)\+(?:page|layout)\.server\.[cm]?[jt]s$|(?:^|\/)\+server\.[cm]?[jt]s$/.test(file)
  const served = svelte || /(?:^|\/)(?:route|pages\/.*)\.[cm]?[jt]sx?$|@remix-run|react-router|\bAPIRoute\b/.test(file) || /@remix-run|react-router|\bAPIRoute\b/.test(content) || /(?:^|\/)(?:routes|pages)\//.test(file)

  const action = (fn: Node) => ((fn.params as Node[]) ?? []).forEach((_, i) => give(fn, i, { as: "value", src: "server action argument" }))
  const exported = (name: string, v: Node | undefined) => {
    const value = plain(v)
    if (value && isFn(value)) {
      if (served && (METHODS.test(name) || /^(?:loader|action)$/.test(name) || (svelte && name === "load"))) {
        give(value, 0, { as: "request" })
        if (METHODS.test(name)) give(value, 1, { as: "request" })
      }
      if (usesServer(program)) action(value)
    } else if (svelte && name === "actions" && value?.type === "ObjectExpression") for (const p of (value.properties as Node[]) ?? []) {
      const f = p.type === "ObjectMethod" ? p : plain(p.value as Node)
      if (f && isFn(f)) give(f, 0, { as: "request" })
    }
  }

  const visit = (n: Node | undefined, depth: number) => {
    if (!n || typeof n !== "object" || depth > 80) return
    if (n.type === "ExportNamedDeclaration") {
      const d = n.declaration as Node | undefined
      if (d?.type === "FunctionDeclaration") exported(nameOf(d.id as Node), d)
      if (d?.type === "VariableDeclaration") for (const x of (d.declarations as Node[]) ?? []) exported(nameOf(x.id as Node), x.init as Node)
    }
    if (isFn(n) && usesServer(n.body as Node)) action(n)
    if (/^(?:Optional)?CallExpression$/.test(String(n.type))) {
      const callee = n.callee as Node, args = (n.arguments as Node[]) ?? []
      const method = /MemberExpression$/.test(String(callee?.type)) ? nameOf(callee.property as Node) : nameOf(callee)
      if (/MemberExpression$/.test(String(callee?.type)) && /^(?:get|post|put|patch|delete|all)$/.test(method) && args.length > 1 && !CALLER.test(rootName(callee.object as Node))) {
        const path = args[0]
        const text = path?.type === "StringLiteral" ? String(path.value) : path?.type === "TemplateLiteral" ? "/" : ""
        if (/^[/*]/.test(text)) for (const a of args.slice(1)) {
          const ps = isFn(a) ? (a.params as Node[]) ?? [] : []
          if (!ps.length || ps.length > 4) continue
          // `(data) =>` and `(err, res) =>` receive an answer.
          if (/^(?:data|res|response|result|err|error|e|body|html|json)$/.test(nameOf(ps[0])) && ps.length < 4) continue
          give(a!, ps.length === 4 ? 1 : 0, { as: "request" })
        }
      }
      if (callable && method === "onCall") {
        const f = args.at(-1)
        if (f && isFn(f)) give(f, 0, ((f.params as Node[]) ?? []).length > 1 || nameOf(((f.params as Node[]) ?? [])[0]) === "data" ? { as: "value", src: "callable data" } : { as: "value", src: "callable data", field: "data" })
      }
    }
    if (graphql && n.type === "ObjectProperty" && /^(?:Query|Mutation)$/.test(nameOf(n.key as Node)) && (plain(n.value as Node))?.type === "ObjectExpression")
      for (const p of ((plain(n.value as Node)!.properties as Node[]) ?? [])) {
        const f = p.type === "ObjectMethod" ? p : plain(p.value as Node)
        if (f && isFn(f)) give(f, 1, { as: "value", src: "graphql args" })
      }
    for (const [k, v] of Object.entries(n)) {
      if (k === "loc" || k === "start" || k === "end" || k === "leadingComments" || k === "trailingComments" || k === "extra") continue
      if (Array.isArray(v)) for (const c of v) visit(c as Node, depth + 1)
      else if (v && typeof v === "object" && (v as Node).type) visit(v as Node, depth + 1)
    }
  }
  visit(program, 0)
  return out
}

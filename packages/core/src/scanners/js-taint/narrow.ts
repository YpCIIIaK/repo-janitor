/** What a JavaScript condition proves, and which fields a schema leaves without free text. */
import type { Node } from "../../ast"
import { both, either, fixesSite, isNarrow, isNegated, KNOWN_LIST, not, NOTHING, pin, type Pins, readsHost, SITE_CHECK } from "../narrow"


/** The pattern of `const SAFE = /^\w+$/`, when this file holds it. */
export function constPattern(name: string, content: string): string | undefined {
  const m = new RegExp(`\\b${name.replace(/\W/g, "\\$&")}\\s*(?::\\s*RegExp\\s*)?=\\s*/((?:[^/\\\\\\n[]|\\\\.|\\[(?:[^\\]\\\\\\n]|\\\\.)*\\])+)/([a-z]*)`).exec(content)
  return m ? m[1] + (m[2].includes("m") ? "m" : "") : undefined
}

const LITERAL = /^(?:StringLiteral|NumericLiteral)$/
const strip = (n: Node | undefined): Node | undefined => {
  while (n && /^(?:ParenthesizedExpression|TSAsExpression|TSNonNullExpression|AwaitExpression)$/.test(String(n.type))) n = (n.expression ?? n.argument) as Node
  return n
}

/** A function of the project a condition calls, with the text of its file. */
export type FnOf = (callee: Node) => { node: Node; content: string } | undefined

/** `searchParams.get('date')`: read twice, it is the same value. */
export function getterKey(n: Node | undefined, text: (n: Node | undefined) => string): string | undefined {
  if (n?.type !== "CallExpression" || !/(?:^|\.)(?:get|query|param)$/.test(text(n.callee as Node))) return undefined
  const args = (n.arguments as Node[]) ?? []
  return args.length === 1 && args[0].type === "StringLiteral" ? `${text(n.callee as Node)}('${String(args[0].value)}')` : undefined
}

/** What a function that is one condition returns: `(x) => RE.test(x)`, `function ok(x) { return RE.test(x) }`. */
function answer(fn: Node): Node | undefined {
  const body = fn.body as Node | undefined
  if (body?.type !== "BlockStatement") return body
  const only = (body.body as Node[]) ?? []
  return only.length === 1 && only[0].type === "ReturnStatement" ? (only[0].argument as Node) : undefined
}

/** The parameters a function throws for unless they are what it wants: `if (!NAME.test(name)) throw …` at its top level. */
export function assertedParams(fn: Node, text: (n: Node | undefined) => string, content: string, fnOf?: FnOf): number[] {
  const params = ((fn.params as Node[]) ?? []).map((p) => (p.type === "Identifier" ? String(p.name) : ""))
  const out = new Set<number>()
  // `(f) => (req, res) => …` has no statements of its own.
  if ((fn.body as Node | undefined)?.type !== "BlockStatement") return []
  for (const s of ((fn.body as Node).body as Node[]) ?? []) {
    if (s.type !== "IfStatement") continue
    const then = s.consequent as Node, last = then.type === "BlockStatement" ? (then.body as Node[]).at(-1) : then
    if (last?.type !== "ThrowStatement") continue
    for (const k of pinsOf(s.test as Node, text, content, fnOf).no) if (params.includes(k)) out.add(params.indexOf(k))
  }
  return [...out]
}

/** `const parsed = new URL(target)`: a check of `parsed` is one of `target`. */
const madeFrom = (name: string, content: string, end: number): string[] => {
  const m = /^\w+$/.test(name) ? [...content.slice(Math.max(0, end - 2000), end).matchAll(new RegExp(`\\b${name}\\s*=\\s*new URL\\(\\s*(\\w+)\\s*\\)`, "g"))].pop() : undefined
  return m ? [m[1]!] : []
}

const last = (name: string) => name.split(".").pop()!.replace(/\$/g, "\\$")

/** `const jobs = new Map()`, `private jobs: Map<string, Job>`, `this.jobs = new Map()`. */
export const isMap = (name: string, content: string): boolean => !!name && new RegExp(`(?:^|[^\\w$])${last(name)}\\??\\s*(?:[:=]\\s*(?:new\\s+|Readonly)?Map\\b|:[^=\\n]*=\\s*new\\s+Map\\b)`, "m").test(content)

export function pinsOf(test: Node | undefined, text: (n: Node | undefined) => string, content: string, fnOf?: FnOf): Pins {
  const n = strip(test)
  if (!n) return NOTHING
  /** The tested expression; `new URL(x).hostname` is the site of x, `x.toLowerCase()` still x. */
  const subject = (e: Node | undefined): string[] => {
    e = strip(e)
    if (!e) return []
    // `x || ''`: the value, or something of ours.
    if (e.type === "LogicalExpression" && e.operator !== "&&" && LITERAL.test(String((e.right as Node)?.type))) return subject(e.left as Node)
    if (e.type === "CallExpression") {
      const key = getterKey(e, text)
      if (key) return [key]
      const c = e.callee as Node, args = (e.arguments as Node[]) ?? []
      if (c?.type === "MemberExpression" && !args.length && /^(?:toLowerCase|toUpperCase|trim|toString)$/.test(text(c.property as Node))) return subject(c.object as Node)
      if (/^String$/.test(text(c)) && args.length === 1) return subject(args[0])
      return []
    }
    if (e.type === "MemberExpression") {
      const o = strip(e.object as Node)
      if (o?.type === "NewExpression" && text(o.callee as Node) === "URL" && /^(?:hostname|host|origin)$/.test(text(e.property as Node)))
        return subject((o.arguments as Node[])?.[0]).filter((k) => !k.startsWith("host:")).map((k) => `host:${k}`)
    }
    return e.type === "Identifier" || e.type === "MemberExpression" || e.type === "OptionalMemberExpression" ? pin(text(e)) : []
  }
  const known = (e: Node | undefined): boolean => {
    e = strip(e)
    if (!e) return false
    if (LITERAL.test(String(e.type))) return e.value !== ""
    if (e.type === "TemplateLiteral") return !(e.expressions as Node[])?.length
    return /^[A-Z]\w*\.[A-Z]\w*$|^[A-Z][A-Z0-9_]+$/.test(text(e))
  }
  const list = (e: Node | undefined): boolean => {
    e = strip(e)
    if (!e) return false
    if (e.type === "ArrayExpression") return ((e.elements as Node[]) ?? []).every((x) => known(x))
    if (e.type === "NewExpression" && text(e.callee as Node) === "Set") return list((e.arguments as Node[])?.[0])
    if (e.type === "CallExpression" && /^(?:Object\.(?:keys|values)|fs\.readdirSync|readdirSync)$/.test(text(e.callee as Node))) return true
    return KNOWN_LIST.test(text(e))
  }

  // `const model = this.models().find((m) => m.id === id)`: something of ours was found, so id is one of ours.
  const looked = (e: Node | undefined): Node | undefined => (e && /^(?:Optional)?MemberExpression$/.test(String(e.type)) ? looked(strip(e.object as Node)) : e)
  const held = /^(?:Identifier|(?:Optional)?MemberExpression)$/.test(String(n.type)) ? looked(n) : undefined
  if (held?.type === "Identifier" && typeof held.start === "number") {
    const before = content.slice(Math.max(0, held.start - 3000), held.start)
    const at = [...before.matchAll(new RegExp(`\\b(?:const|let)\\s+${String(held.name).replace(/\$/g, "\\$")}\\s*=\\s*([^;\\n]{1,160})`, "g"))].pop()
    // `const job = this.jobs.get(id)`: a key of a Map we fill ourselves.
    const kept = at && /^([\w$.]+)\.get\(\s*([\w$.]+)\s*\)$/.exec(at[1]!.trim())
    if (kept && isMap(kept[1]!, content) && ![...content.matchAll(new RegExp(`\\b${last(kept[1]!)}\\.set\\(\\s*([^,]{1,80}),`, "g"))].some((m) => /\b(?:req|request|body|query|params|input|payload|ctx)\b/.test(m[1]!))) return { yes: pin(kept[2]!), no: [] }
    const found = at && /^([\w$.()]+)\.find\(\s*\(?(\w+)\)?\s*=>\s*\2\.\w+\s*===\s*([\w$.]+)\s*\)$/.exec(at[1]!.trim())
    if (found && !/\b(?:req|request|body|query|params|input|payload|ctx)\b/.test(found[1]!)) return { yes: pin(found[3]!), no: [] }
  }
  if (n.type === "UnaryExpression" && n.operator === "!") return not(pinsOf(n.argument as Node, text, content, fnOf))
  if (n.type === "LogicalExpression" && n.operator !== "??") {
    const l = pinsOf(n.left as Node, text, content, fnOf), r = pinsOf(n.right as Node, text, content, fnOf)
    return n.operator === "&&" ? both(l, r) : either(l, r)
  }
  if (n.type === "BinaryExpression") {
    const op = String(n.operator), l = n.left as Node, r = n.right as Node
    if (/^[!=]==?$/.test(op)) {
      const lt = strip(l)
      // typeof x === 'number'
      if (lt?.type === "UnaryExpression" && lt.operator === "typeof") {
        const yes = /^(?:number|boolean|bigint)$/.test(String((r as Node)?.value ?? "")) ? subject(lt.argument as Node) : []
        return op[0] === "!" ? { yes: [], no: yes } : { yes, no: [] }
      }
      // BASE.indexOf(x) !== -1
      if (strip(r)?.type === "UnaryExpression" && lt?.type === "CallExpression" && /\.indexOf$/.test(text(lt.callee as Node)) && list((lt.callee as Node).object as Node)) {
        const names = subject((lt.arguments as Node[])?.[0])
        return op[0] === "!" ? { yes: names, no: [] } : { yes: [], no: names }
      }
      // NAME.exec(x)?.[0] === x: the pattern takes all of it.
      const got = strip(l)
      if (/^(?:Optional)?MemberExpression$/.test(String(got?.type)) && got!.computed && (got!.property as Node)?.value === 0) {
        const c = strip(got!.object as Node), re = c?.type === "CallExpression" && /\.exec$/.test(text(c.callee as Node)) ? strip((c.callee as Node).object as Node) : undefined
        const arg = ((c?.arguments as Node[]) ?? [])[0]
        const pattern = re?.type === "RegExpLiteral" ? String(re.pattern) : re?.type === "Identifier" ? constPattern(String(re.name), content) : undefined
        if (pattern && arg?.type === "Identifier" && text(arg) === text(r) && isNarrow(`^(?:${pattern.replace(/^\^|\$$/g, "")})$`)) return op[0] === "!" ? { yes: [], no: subject(arg) } : { yes: subject(arg), no: [] }
      }
      const names = known(r) ? subject(l) : known(l) ? subject(r) : []
      return op[0] === "!" ? { yes: [], no: names } : { yes: names, no: [] }
    }
    if (op === "in" && list(r)) return { yes: subject(l), no: [] }
    return NOTHING
  }
  if (n.type !== "CallExpression" && n.type !== "OptionalCallExpression") return NOTHING
  const callee = strip(n.callee as Node), args = (n.arguments as Node[]) ?? [], ct = text(callee)
  const member = callee?.type === "MemberExpression" || callee?.type === "OptionalMemberExpression"
  const method = member ? text(callee!.property as Node) : ct
  const on = member ? strip(callee!.object as Node) : undefined
  // `x.startsWith("/api/")`, `x.startsWith("https://ours.com/")`: the site is settled.
  if (method === "startsWith" && args.length === 1 && args[0].type === "StringLiteral" && /^(?:https?:\/\/[^/]+)?\/[\w.-]+\/|^https?:\/\/[^/]+\/$/.test(String(args[0].value)))
    return { yes: subject(on).filter((k) => !k.startsWith("host:")).map((k) => `host:${k}`), no: [] }
  // FILES.some((f) => f === name)
  if (method === "some" && args.length === 1 && list(on) && /Function|Arrow/.test(String(args[0].type))) {
    const one = ((args[0].params as Node[]) ?? [])[0], says = strip(answer(args[0]))
    if (one?.type === "Identifier" && says?.type === "BinaryExpression" && /^={2,3}$/.test(String(says.operator))) {
      const l = says.left as Node, r = says.right as Node
      return { yes: text(l) === one.name ? subject(r) : text(r) === one.name ? subject(l) : [], no: [] }
    }
  }
  if (/^(?:includes|has)$/.test(method) && args.length === 1 && list(on)) return { yes: subject(args[0]), no: [] }
  if (ct === "Object.hasOwn" && args.length === 2 && list(args[0])) return { yes: subject(args[1]), no: [] }
  if (method === "hasOwnProperty" && args.length === 1 && list(on)) return { yes: subject(args[0]), no: [] }
  if (method === "test" && args.length === 1 || method === "match" && args.length === 1 && member) {
    const re = method === "test" ? on : strip(args[0])
    const pattern = re?.type === "RegExpLiteral" ? String(re.pattern) + (/m/.test(String(re.flags ?? "")) ? "m" : "")
      : re?.type === "Identifier" ? constPattern(String(re.name), content) ?? "" : ""
    const names = subject(method === "test" ? args[0] : on)
    return isNarrow(pattern) ? { yes: names, no: [] } : isNegated(pattern) ? { yes: [], no: names }
      : fixesSite(pattern) && !pattern.endsWith("m") ? { yes: names.filter((k) => !k.startsWith("host:")).map((k) => `host:${k}`), no: [] } : NOTHING
  }
  if (/^validator\.is(?:Alphanumeric|Alpha|Int|Numeric|UUID|Hexadecimal|MongoId|IP|Decimal|Float|Boolean|Port|Slug)$/.test(ct) || /^(?:isUUID|isUuid|uuidValidate|isValidUUID|validateUuid|(?:mongoose\.)?(?:Types\.)?ObjectId\.isValid|(?:mongoose\.)?(?:isValidObjectId|isObjectIdOrHexString)|Number\.isInteger|Number\.isFinite|net\.isIP|isIP)$/.test(ct)
    || ct === "validate" && /\bvalidate\b[^;\n]*from\s+['"]uuid['"]/.test(content)) return { yes: subject(args[0]), no: [] }
  // `ids.every((id) => isUUID(id))`: every one of them.
  if (method === "every" && args.length === 1 && member && /Function|Arrow/.test(String(args[0].type)) && ((args[0].params as Node[]) ?? [])[0]?.type === "Identifier") {
    const one = String((args[0].params as Node[])[0].name), says = answer(args[0])
    return says && pinsOf(says, text, content, fnOf).yes.includes(one) ? { yes: subject(on), no: [] } : NOTHING
  }
  // `if (!validFilename(name)) throw`: the project's own one-line check, read where it is written.
  const def = callee?.type === "Identifier" ? fnOf?.(callee) : undefined
  if (def) {
    const says = answer(def.node)
    if (args.length && SITE_CHECK.test(ct) && readsHost(def.content.slice(Number(def.node.start ?? 0), Number(def.node.end ?? 0))))
      return { yes: subject(args[0]).filter((k) => !k.startsWith("host:")).flatMap((k) => [k, ...madeFrom(k, content, Number(n.start ?? 0))]).map((k) => `host:${k}`), no: [] }
    if (!says || says.type === "BlockStatement") return NOTHING
    const p = pinsOf(says, text, def.content), at = ((def.node.params as Node[]) ?? []).map((x) => (x.type === "Identifier" ? String(x.name) : ""))
    const back = (names: string[]) => names.flatMap((k) => (at.includes(k) ? subject(args[at.indexOf(k)]) : []))
    return { yes: back(p.yes), no: back(p.no) }
  }
  if (/^(?:Number\.)?isNaN$/.test(ct) && ct === "isNaN") return { yes: [], no: subject(args[0]) }
  return NOTHING
}

/** The fields of `z.object({ … })` that hold no free text: numbers, enums, ids. */
export function schemaFields(source: string): Set<string> {
  const out = new Set<string>()
  const open = /\b(?:z|zod|yup|Joi|v|t)\s*\.\s*(?:strict)?[oO]bject\s*\(\s*\{/.exec(source)
  if (!open) return out
  let depth = 0, start = open.index + open[0].length
  const end = Math.min(source.length, start + 8000)
  for (let i = start; i < end; i++) {
    const c = source[i]
    if (c === "'" || c === '"' || c === "`") { const q = source.indexOf(c, i + 1); if (q < 0) return out; i = q; continue }
    if (/[([{]/.test(c)) depth++
    const last = depth === 0 && c === "}"
    if (depth === 0 && (c === "," || last)) {
      const m = /^\s*(?:\/\/[^\n]*\s*)*['"]?(\w+)['"]?\s*:\s*([\s\S]+)$/.exec(source.slice(start, i))
      if (m && /^\s*(?:z|zod|yup|v|t|Joi)\s*\.\s*(?:coerce\s*\.\s*)?(?:number|int|bigint|boolean|bool|date|enum|nativeEnum|literal|picklist|uuid|cuid2?|ulid|nanoid|iso)\b|\.\s*(?:uuid|cuid2?|ulid|nanoid|datetime|ip)\s*\(/.test(m[2]) && !/\.\s*(?:catchall|or|transform)\s*\(|\bunion\s*\(/.test(m[2])) out.add(m[1])
      start = i + 1
    }
    if (last) break
    if (/[)\]}]/.test(c)) depth--
  }
  return out
}

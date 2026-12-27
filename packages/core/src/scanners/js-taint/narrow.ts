/** What a JavaScript condition proves, and which fields a schema leaves without free text. */
import type { Node } from "../../ast"
import { both, either, fixesSite, isNarrow, isNegated, KNOWN_LIST, meet, not, NOTHING, pin, type Pins, readsHost, SITE_CHECK } from "../narrow"


/** `root + path.sep`, `${root}/`, `root + "/"`: a folder of ours, closed with a separator. */
function endsWithSeparator(n: Node, text: (n: Node | undefined) => string): boolean {
  const sep = (e: Node | undefined) => e?.type === "StringLiteral" && /^[/\\]$/.test(String(e.value)) || /^(?:path\.)?sep$/.test(text(e))
  if (n.type === "BinaryExpression" && n.operator === "+") return sep(n.right as Node) && (n.left as Node).type !== "StringLiteral"
  if (n.type !== "TemplateLiteral") return false
  const holes = (n.expressions as Node[]) ?? [], lits = ((n.quasis as Node[]) ?? []).map((q) => String((q.value as { cooked?: string })?.cooked ?? ""))
  return holes.length > 1 && lits.at(-1) === "" && lits.at(-2) === "" && sep(holes.at(-1)) || holes.length > 0 && lits.at(-1) === "/"
}

/** It matches `//host` and `/\\host`, and a path of ours not. Tried out rather than read. */
function findsSecondSlash(pattern: string): boolean {
  if (!pattern.includes("/") || pattern.length > 80) return false
  try {
    const re = new RegExp(pattern)
    return re.test("//h.co") && re.test("/\\h.co") && !re.test("/a/b?c=1")
  } catch { return false }
}

/** The pattern of `const SAFE = /^\w+$/`, when this file holds it. */
export function constPattern(name: string, content: string): string | undefined {
  const m = new RegExp(`\\b${name.replace(/\W/g, "\\$&")}\\s*(?::\\s*RegExp\\s*)?=\\s*/((?:[^/\\\\\\n[]|\\\\.|\\[(?:[^\\]\\\\\\n]|\\\\.)*\\])+)/([a-z]*)`).exec(content)
  if (m) return m[1] + (m[2].includes("m") ? "m" : "")
  // new RegExp('^\\d+$'), new RegExp(`^cc-(${MONTH})$`), with MONTH written down next to it.
  const made = new RegExp(`\\b${name.replace(/\W/g, "\\$&")}\\s*(?::\\s*RegExp\\s*)?=\\s*new\\s+RegExp\\(\\s*(["'\`])((?:(?!\\1)[^\\\\\\n]|\\\\.)+)\\1\\s*\\)`).exec(content)
  if (!made) return undefined
  let whole = true
  const filled = made[2].replace(/\$\{(\w+)\}/g, (_, k: string) => {
    const v = made[1] === "`" ? new RegExp(`\\bconst\\s+${k}\\s*=\\s*(["'\`])((?:(?!\\1)[^\\\\\\n$]|\\\\.)+)\\1`).exec(content)?.[2] : undefined
    if (v === undefined) whole = false
    return v ?? ""
  })
  return whole && !filled.includes("${") ? filled.replace(/\\\\/g, "\\") : undefined
}

const LITERAL = /^(?:StringLiteral|NumericLiteral)$/
const strip = (n: Node | undefined): Node | undefined => {
  while (n && /^(?:ParenthesizedExpression|TSAsExpression|TSNonNullExpression|AwaitExpression)$/.test(String(n.type))) n = (n.expression ?? n.argument) as Node
  return n
}

/** A function of the project a condition calls, with the text of its file. */
export interface FnOf {
  (callee: Node): { node: Node; content: string; fnOf?: FnOf } | undefined
  /** The pattern of a constant kept in another file. */
  pattern?: (name: string) => string | undefined
  /** `const updating = slug !== undefined`: what a name asked about stands for. */
  cond?: (name: Node) => Node | undefined
}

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

const names = (fn: Node) => ((fn.params as Node[]) ?? []).map((p) => { const id = p.type === "AssignmentPattern" ? (p.left as Node) : p; return id.type === "Identifier" ? String(id.name) : "" })
const leavesWith = (n: Node | undefined): Node | undefined => { const l = n?.type === "BlockStatement" ? (n.body as Node[]).at(-1) : n; return l && /^(?:Return|Throw)Statement$/.test(String(l.type)) ? l : undefined }

/**
 * What a yes from a check of several statements proves about its parameters: known on every way that ends in a yes.
 * `if (!x) return false; const t = x.trim(); if (BAD.test(t)) return false; return NAME.test(t)`.
 */
function provedBy(fn: Node, text: (n: Node | undefined) => string, content: string, fnOf: FnOf | undefined, depth: number): string[] {
  if ((fn.body as Node | undefined)?.type !== "BlockStatement") return []
  const ways: string[][] = [], from = new Map<string, string>()
  const pins = (n: Node) => pinsOf(n, text, content, fnOf, depth + 1)
  const says = (n: Node | undefined): "no" | "yes" | "maybe" => {
    n = strip(n)
    return !n || n.type === "NullLiteral" || n.type === "Identifier" && n.name === "undefined" || n.type === "BooleanLiteral" && !n.value ? "no" : n.type === "BooleanLiteral" ? "yes" : "maybe"
  }
  const way = (known: string[], n: Node | undefined) => { const s = says(n); if (s !== "no") ways.push(s === "yes" ? known : [...known, ...pins(n!).yes]) }
  /** Reads a block; what holds after it, or null when nothing comes after. False: something in it we cannot read. */
  const read = (stmts: Node[], known: string[]): string[] | null | false => {
    for (const s of stmts) {
      if (s.type === "ReturnStatement") { way(known, s.argument as Node | undefined); return null }
      if (s.type === "ThrowStatement") return null
      if (s.type === "VariableDeclaration") {
        for (const d of (s.declarations as Node[]) ?? []) {
          const init = strip(d.init as Node | undefined), id = d.id as Node
          if (id?.type !== "Identifier" || !init) continue
          const arg = init.type === "NewExpression" && text(init.callee as Node) === "URL" || init.type === "CallExpression" && text(init.callee as Node) === "String" ? strip(((init.arguments as Node[]) ?? [])[0]) :
            init.type === "CallExpression" && (init.callee as Node)?.type === "MemberExpression" && !((init.arguments as Node[]) ?? []).length && /\.(?:trim|toLowerCase|toUpperCase|toString)$/.test(text(init.callee as Node)) ? strip((init.callee as Node).object as Node) : init
          if (arg?.type === "Identifier") from.set(String(id.name), String(arg.name))
        }
        continue
      }
      if (s.type === "IfStatement") {
        const p = pins(s.test as Node), then = s.consequent as Node, other = s.alternate as Node | undefined
        if (other || !leavesWith(then)) { if (/\breturn\b/.test(content.slice(Number(s.start), Number(s.end)))) return false; continue }
        if (read(then.type === "BlockStatement" ? (then.body as Node[]) : [then], [...known, ...p.yes]) === false) return false
        known = [...known, ...p.no]
        continue
      }
      if (s.type === "TryStatement") {
        const caught = ((s.handler as Node | undefined)?.body as Node | undefined)?.body as Node[] | undefined
        if (caught && read(caught, known) === false || s.finalizer) return false
        const after = read(((s.block as Node).body as Node[]) ?? [], known)
        if (after === false || after === null) return after
        // The block may have been left halfway: what it settled holds only when the catch ends the function.
        known = leavesWith({ type: "BlockStatement", body: caught ?? [] } as unknown as Node) ? after : known
        continue
      }
      if (s.type === "ExpressionStatement" && !/^AssignmentExpression$/.test(String((s.expression as Node).type))) continue
      return false
    }
    // Falls off the end: undefined, a no.
    return known
  }
  if (read(((fn.body as Node).body as Node[]) ?? [], []) === false || !ways.length) return []
  const own = names(fn)
  const back = (k: string) => {
    const m = /^((?:host|path|dir|keys|root|single):)?(.*)$/.exec(k)!
    let n = m[2]!
    for (let i = 0; i < 4 && from.has(n) && !own.includes(n); i++) n = from.get(n)!
    return own.includes(n) ? [(m[1] ?? "") + n] : []
  }
  return ways.map((w) => w.flatMap(back)).reduce((a, b) => meet(a, b))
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

/** A pattern that finds a `..` wherever it stands: `/\.\./`, `/(^|[\\/])\.\.([\\/]|$)/`. */
/** The capturing groups of a pattern, outer before inner, each as it is written. */
export function groupsOf(pattern: string): string[] {
  const out: string[] = [], open: number[] = []
  for (let i = 0, cls = false; i < pattern.length; i++) {
    const c = pattern[i]
    if (c === "\\") i++
    else if (cls) cls = c !== "]"
    else if (c === "[") cls = true
    else if (c === "(") { const own = pattern[i + 1] !== "?" || /^\(\?<\w/.test(pattern.slice(i, i + 5)); open.push(own ? out.push(String(i)) - 1 : -1) }
    else if (c === ")") { const at = open.pop(); if (at !== undefined && at >= 0) out[at] = pattern.slice(Number(out[at]), i + 1) }
  }
  return open.length ? [] : out
}

export function findsDots(pattern: string): boolean {
  const one = /^\(?(?:\((?:\?:)?\^\|(?:\[[\\/]+\]|\\?\/)\))?\(?(?:\\\.\\\.|\\\.\{2,?\}|\[\.\]\{2,?\})(?:\\?\/|\[[\\/]+\]|\\\\|\((?:\?:)?(?:\[[\\/]+\]|\\?\/|\\\\|\||\$)+\))?\)?$/
  if (one.test(pattern)) return true
  // `\.\.|\0`: any branch will do, as long as the bar is not inside a group.
  return !/[()[\]]/.test(pattern) && pattern.split("|").some((x) => one.test(x))
}

const last = (name: string) => name.split(".").pop()!.replace(/\$/g, "\\$")

/** `const jobs = new Map()`, `private jobs: Map<string, Job>`, `this.jobs = new Map()`. */
export const isMap = (name: string, content: string): boolean => !!name && new RegExp(`(?:^|[^\\w$])${last(name)}\\??\\s*(?:[:=]\\s*(?:new\\s+|Readonly)?Map\\b|:[^=\\n]*=\\s*new\\s+Map\\b)`, "m").test(content)

export function pinsOf(test: Node | undefined, text: (n: Node | undefined) => string, content: string, fnOf?: FnOf, depth = 0): Pins {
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
    // `${c.id}-logo.png`: a name put together from what is ours.
    if (e.type === "TemplateLiteral") return !(e.expressions as Node[])?.length || ((e.quasis as Node[]) ?? []).some((q) => /\w/.test(String((q.value as { cooked?: string })?.cooked ?? ""))) &&
      (e.expressions as Node[]).every((x) => /^\w+\.(?:id|key|name|slug|code)$/.test(text(x)) && !/^(?:req|request|ctx|context|params|query|body|input|data|event|args)\./.test(text(x)))
    return /^[A-Z]\w*\.[A-Z]\w*$|^[A-Z][A-Z0-9_]+$/.test(text(e))
  }
  const list = (e: Node | undefined): boolean => {
    e = strip(e)
    if (!e) return false
    if (e.type === "ArrayExpression") return ((e.elements as Node[]) ?? []).every((x) => known(x))
    if (e.type === "NewExpression" && text(e.callee as Node) === "Set") return list((e.arguments as Node[])?.[0])
    if (e.type === "CallExpression" && /^(?:Object\.(?:keys|values)|fs\.readdirSync|readdirSync)$/.test(text(e.callee as Node))) return true
    // `const names = await readdir(DIR)`
    if (e.type === "Identifier" && new RegExp(`\\b(?:const|let)\\s+${String(e.name).replace(/\$/g, "\\$")}\\s*=\\s*(?:await\\s+)?(?:\\w+\\.)*readdir(?:Sync)?\\(`).test(content)) return true
    // this.columns = ['id', 'name']: written down in the class.
    const own = /^this\.(\w+)$/.exec(text(e))?.[1]
    if (own && new RegExp(`\\b${own}\\s*(?::[^=\\n;]+)?=\\s*(?:new Set\\(\\s*)?\\[\\s*['"][^\\]]*\\]`).test(content)) return true
    return KNOWN_LIST.test(text(e))
  }
  /** `x` without a `..` that climbs: `path:x`. */
  const dotless = (e: Node | undefined): string[] => {
    e = strip(e)
    const c = e?.type === "CallExpression" ? (e.callee as Node) : undefined
    return subject(c?.type === "MemberExpression" && text(c.property as Node) === "split" ? (c.object as Node) : e).filter((k) => !k.startsWith("host:")).map((k) => `path:${k}`)
  }
  const isDots = (e: Node | undefined) => e?.type === "StringLiteral" && e.value === ".."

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
  const named = n.type === "Identifier" && depth < 4 ? fnOf?.cond?.(n) : undefined
  if (named) return pinsOf(named, text, content, fnOf, depth + 1)
  // `if (x)`: where it fails x is empty, and nothing harmful is.
  if (/^(?:Identifier|(?:Optional)?MemberExpression)$/.test(String(n.type))) return { yes: [], no: subject(n).filter((k) => !k.startsWith("host:")) }
  if (n.type === "UnaryExpression" && n.operator === "!") return not(pinsOf(n.argument as Node, text, content, fnOf, depth))
  if (n.type === "LogicalExpression" && n.operator !== "??") {
    const l = pinsOf(n.left as Node, text, content, fnOf, depth), r = pinsOf(n.right as Node, text, content, fnOf, depth)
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
        const pattern = re?.type === "RegExpLiteral" ? String(re.pattern) : re?.type === "Identifier" ? constPattern(String(re.name), content) ?? fnOf?.pattern?.(String(re.name)) : undefined
        if (pattern && arg?.type === "Identifier" && text(arg) === text(r) && isNarrow(`^(?:${pattern.replace(/^\^|\$$/g, "")})$`)) return op[0] === "!" ? { yes: [], no: subject(arg) } : { yes: subject(arg), no: [] }
      }
      // x.indexOf('..') !== -1
      if (lt?.type === "CallExpression" && /\.indexOf$/.test(text(lt.callee as Node)) && isDots(((lt.arguments as Node[]) ?? [])[0]) && strip(r)?.type === "UnaryExpression") {
        const names = dotless((lt.callee as Node).object as Node)
        return op[0] === "!" ? { yes: [], no: names } : { yes: names, no: [] }
      }
      // path.basename(x) === x
      for (const [a, b] of [[l, r], [r, l]].map((x) => x.map(strip))) if (a?.type === "CallExpression" && /(?:^|\.)basename$/.test(text(a.callee as Node)) && text(((a.arguments as Node[]) ?? [])[0]) === text(b))
        return op[0] === "!" ? { yes: [], no: dotless(b) } : { yes: dotless(b), no: [] }
      // window.onmessage: `if (event.origin !== OUR_ORIGIN) return` settles who sent it.
      const sender = [l, r].map((x) => /^(\w+)\.origin$/.exec(text(strip(x)))?.[1]).find((x) => x && /^(?:e|ev|evt|event|msg|message)$/.test(x))
      if (sender && ![l, r].some((x) => /^(?:NullLiteral|StringLiteral)$/.test(String(strip(x)?.type)) && !/^https?:/.test(String(strip(x)?.value ?? "")))) return op[0] === "!" ? { yes: [], no: [`${sender}.data`] } : { yes: [`${sender}.data`], no: [] }
      const none = (e: Node | undefined) => { e = strip(e); return e?.type === "NullLiteral" || e?.type === "Identifier" && e.name === "undefined" || e?.type === "StringLiteral" && e.value === "" }
      const names = known(r) ? subject(l) : known(l) ? subject(r) : none(r) ? subject(l).filter((k) => !k.startsWith("host:")) : []
      return op[0] === "!" ? { yes: [], no: names } : { yes: names, no: [] }
    }
    // x.indexOf('..') >= 0, > -1
    const found = strip(l)
    if (/^>=?$/.test(op) && found?.type === "CallExpression" && /\.indexOf$/.test(text(found.callee as Node)) && isDots(((found.arguments as Node[]) ?? [])[0])) return { yes: [], no: dotless((found.callee as Node).object as Node) }
    if (op === "in" && list(r)) return { yes: subject(l), no: [] }
    return NOTHING
  }
  if (n.type !== "CallExpression" && n.type !== "OptionalCallExpression") return NOTHING
  const callee = strip(n.callee as Node), args = (n.arguments as Node[]) ?? [], ct = text(callee)
  const member = callee?.type === "MemberExpression" || callee?.type === "OptionalMemberExpression"
  const method = member ? text(callee!.property as Node) : ct
  const on = member ? strip(callee!.object as Node) : undefined
  const plain = (e: Node | undefined) => subject(e).filter((k) => !k.startsWith("host:"))
  /** All elements of a list are known: the list itself, or the names of the object's fields. */
  const every = (e: Node | undefined) => (e?.type === "CallExpression" && text(e.callee as Node) === "Object.keys" ? plain(((e.arguments as Node[]) ?? [])[0]).map((k) => `keys:${k}`) : subject(e))
  // `x.startsWith("/api/")`, `x.startsWith("https://ours.com/")`: the site is settled.
  if (method === "startsWith" && args.length === 1 && args[0].type === "StringLiteral" && /^(?:https?:\/\/[^/]+)?\/[\w.-]+\/|^https?:\/\/[^/]+\/$/.test(String(args[0].value)))
    return { yes: subject(on).filter((k) => !k.startsWith("host:")).map((k) => `host:${k}`), no: [] }
  // `file.startsWith(root + path.sep)`: a resolved path stays in the folder. Without the separator `/srv/files-old` passes too.
  if (method === "startsWith" && args.length === 1 && endsWithSeparator(args[0], text)) return { yes: plain(on).map((k) => `dir:${k}`), no: [] }
  if (method === "startsWith" && args.length === 1 && args[0].type === "StringLiteral" && args[0].value === "/") return { yes: plain(on).map((k) => `root:${k}`), no: [] }
  // `path.relative(root, file).startsWith("..")`, also under a name of its own.
  if (method === "startsWith" && args.length === 1 && args[0].type === "StringLiteral" && /^\.\.[/\\]?$/.test(String(args[0].value))) {
    const rel = on?.type === "Identifier" ? new RegExp(`\\b${on.name}\\s*=\\s*path\\.relative\\(\\s*[^,;\\n]+,\\s*(\\w+)\\s*\\)`).exec(content.slice(0, Number(n.start ?? 0)).split(/\bfunction\b/).at(-1) ?? "")?.[1]
      : on?.type === "CallExpression" && text(on.callee as Node) === "path.relative" ? text(((on.arguments as Node[]) ?? [])[1]) : undefined
    return rel && /^\w+$/.test(rel) ? { yes: [], no: [`dir:${rel}`] } : NOTHING
  }
  if (method === "includes" && args.length === 1 && member && isDots(args[0])) return { yes: [], no: dotless(on) }
  // x.split('/').some((part) => part === '..')
  if (method === "some" && args.length === 1 && /Function|Arrow/.test(String(args[0].type)) && /\.split$/.test(text(on?.callee as Node | undefined))) {
    const says = strip(answer(args[0]))
    if (says?.type === "BinaryExpression" && /^={2,3}$/.test(String(says.operator)) && (isDots(says.left as Node) || isDots(says.right as Node))) return { yes: [], no: dotless(on) }
  }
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
      : re?.type === "Identifier" || re?.type === "MemberExpression" ? constPattern(last(text(re)), content) ?? fnOf?.pattern?.(last(text(re))) ?? "" : ""
    const names = subject(method === "test" ? args[0] : on)
    // `/^\/[/\\]/`: what it does not find does not lead to another site, once it starts with a slash.
    if (findsSecondSlash(pattern)) return { yes: [], no: names.filter((k) => !k.startsWith("host:")).map((k) => `single:${k}`) }
    if (findsDots(pattern)) return { yes: [], no: names.filter((k) => !k.startsWith("host:")).map((k) => `path:${k}`) }
    return isNarrow(pattern) ? { yes: names, no: [] } : isNegated(pattern) ? { yes: [], no: names }
      : fixesSite(pattern) && !pattern.endsWith("m") ? { yes: names.filter((k) => !k.startsWith("host:")).map((k) => `host:${k}`), no: [] } : NOTHING
  }
  if (/^validator\.is(?:Alphanumeric|Alpha|Int|Numeric|UUID|Hexadecimal|MongoId|IP|Decimal|Float|Boolean|Port|Slug)$/.test(ct) || /^(?:isUUID|isUuid|uuidValidate|isValidUUID|validateUuid|(?:mongoose\.)?(?:Types\.)?ObjectId\.isValid|(?:mongoose\.)?(?:isValidObjectId|isObjectIdOrHexString)|Number\.isInteger|Number\.isFinite|net\.isIP|isIP)$/.test(ct)
    || ct === "validate" && /\bvalidate\b[^;\n]*from\s+['"]uuid['"]/.test(content)) return { yes: subject(args[0]), no: [] }
  // `ids.every((id) => isUUID(id))`: every one of them.
  if (method === "every" && args.length === 1 && member && /Function|Arrow/.test(String(args[0].type)) && ((args[0].params as Node[]) ?? [])[0]?.type === "Identifier") {
    const one = String((args[0].params as Node[])[0].name), says = answer(args[0])
    return says && pinsOf(says, text, content, fnOf, depth + 1).yes.includes(one) ? { yes: every(on), no: [] } : NOTHING
  }
  // `Object.keys(o).some((k) => !NAMES.has(k))`: where it fails, every one of them is known.
  if (method === "some" && args.length === 1 && member && /Function|Arrow/.test(String(args[0].type)) && ((args[0].params as Node[]) ?? [])[0]?.type === "Identifier") {
    const one = String((args[0].params as Node[])[0].name), says = answer(args[0])
    return says && pinsOf(says, text, content, fnOf, depth + 1).no.includes(one) ? { yes: [], no: every(on) } : NOTHING
  }
  // `if (!validFilename(name)) throw`: the project's own one-line check, read where it is written.
  const def = callee && depth < 4 ? fnOf?.(callee) : undefined
  if (def) {
    const says = answer(def.node)
    if (args.length && SITE_CHECK.test(method) && readsHost(def.content.slice(Number(def.node.start ?? 0), Number(def.node.end ?? 0))))
      return { yes: subject(args[0]).filter((k) => !k.startsWith("host:")).flatMap((k) => [k, ...madeFrom(k, content, Number(n.start ?? 0))]).map((k) => `host:${k}`), no: [] }
    const p = says && says.type !== "BlockStatement" ? pinsOf(says, text, def.content, def.fnOf, depth + 1) : { yes: provedBy(def.node, text, def.content, def.fnOf, depth), no: [] }, at = names(def.node)
    const back = (ks: string[]) => ks.flatMap((k) => {
      const m = /^((?:host|path|dir|keys|root|single):)?(.*)$/.exec(k)!
      return at.includes(m[2]!) ? subject(args[at.indexOf(m[2]!)]).filter((x) => !m[1] || !x.startsWith("host:")).map((x) => (m[1] ?? "") + x) : []
    })
    return { yes: back(p.yes), no: back(p.no) }
  }
  if (/^(?:Number\.)?isNaN$/.test(ct) && ct === "isNaN") return { yes: [], no: subject(args[0]) }
  return NOTHING
}

/** The fields of `z.object({ … })` that hold no free text: numbers, enums, ids. */
/** Fields of a class whose class-validator decorators leave no free text: `@IsInt() page: number`. */
export function dtoFields(name: string, contents: Iterable<string>): Set<string> | null {
  const head = new RegExp(`\\bclass\\s+${name}\\b[^{]*\\{`)
  for (const c of contents) {
    const open = c.includes(`class ${name}`) ? head.exec(c) : null
    if (!open) continue
    const body = c.slice(open.index + open[0].length, open.index + 8000).split(/\n\}/)[0]!
    const out = new Set<string>()
    for (const m of body.matchAll(/((?:@\w+\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)\s*)+)(?:public\s+|readonly\s+)*(\w+)\s*[?!]?\s*:/g))
      if (/@Is(?:Int|Number|NumberString|Boolean|BooleanString|Enum|UUID|In|Date|DateString|ISO8601|MongoId|IP|Alpha|Alphanumeric|Positive|Hexadecimal|ULID)\(/.test(m[1]!)) out.add(m[2]!)
    return out.size ? out : null
  }
  return null
}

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

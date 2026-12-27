/** What a Python condition proves about the values it tests. */
import type { Expr, PyNode, Stmt } from "./parse"
import { both, either, fixesSite, isNarrow, KNOWN_LIST, meet, not, NOTHING, pin, type Pins } from "../narrow"


/** The pattern of `SAFE = re.compile(r"^\w+$")`, when this file holds it. */
export const constPattern = (name: string, content: string): string | undefined =>
  name ? new RegExp(`\\b${name.replace(/\W/g, "")}\\s*(?::[^=\\n]+)?=\\s*re\\.compile\\(\\s*r?(["'])((?:(?!\\1)[^\\\\\\n]|\\\\.)+)\\1`).exec(content)?.[2] : undefined

const strip = (n: Expr | undefined): Expr | undefined => {
  while (n && /^(?:Paren|Await)$/.test(n.type)) n = n.value as Expr
  return n
}

/** match() starts at the beginning, fullmatch() takes everything. */
export const whole = (method: string, pattern: string): string =>
  method === "fullmatch" ? `^(?:${pattern})$` : method === "match" && !pattern.startsWith("^") ? `^${pattern}` : pattern

/** What the project knows that the file does not say: its functions, and patterns kept in other files. */
export interface Known {
  fn?(callee: Expr): { node: Stmt; content: string; known?: Known } | undefined
  pattern?(name: string): string | undefined
}

const holds = (n: unknown, type: string): boolean => Array.isArray(n) ? n.some((x) => holds(x, type)) : !!n && typeof n === "object" && ((n as PyNode).type === type || (n as PyNode).type !== "FunctionDef" && Object.values(n as object).some((x) => holds(x, type)))
const paramsOf = (fn: Stmt) => ((fn.params as PyNode[]) ?? []).map((p) => String(p.name)).filter((n) => n !== "self" && n !== "cls")

/** `data.get("kind")`, `data["kind"]`: that field of `data`, written one way. */
function fieldOf(n: Expr | undefined): string | undefined {
  const at = n?.type === "Subscript" ? strip(n.index as Expr) : undefined, func = n?.type === "Call" ? strip(n.func as Expr) : undefined
  const key = at ?? (func?.type === "Attribute" && func.attr === "get" ? strip((((n!.args as PyNode[]) ?? [])[0]?.value) as Expr | undefined) : undefined)
  const of = strip((at ? n!.value : func?.value) as Expr | undefined)
  return key?.type === "Str" && of?.type === "Name" && /^\w+$/.test(String(key.value)) ? `${of.id}["${key.value}"]` : undefined
}
const callOf = (n: Expr | undefined, name: string) => n?.type === "Call" && strip(n.func as Expr)?.type === "Name" && strip(n.func as Expr)!.id === name

/**
 * What a function of several statements proves about its parameters: `says`, when it answers yes; `passes`, when it
 * comes back at all (`if not NAME.match(x): raise …`). Known on every way that leads there. With `calls`, a name the
 * function was given another one by, `says` is what holds where that one is called.
 */
export function provedBy(fn: Stmt, text: (n: Expr | undefined) => string, content: string, known?: Known, depth = 0, calls?: string): { says: string[]; passes: string[] } {
  const yes: string[][] = [], back: string[][] = [], from = new Map<string, string>(), none = { says: [], passes: [] }
  const pins = (n: Expr) => pinsOf(n, text, content, undefined, undefined, known, depth + 1)
  const read = (stmts: Stmt[], have: string[]): string[] | null | false => {
    for (const s of stmts) {
      if (s.type === "Raise") return null
      if (s.type === "Return") {
        const v = strip(s.value as Expr | undefined), said = v?.type === "Const" ? String(v.value) : ""
        back.push(have)
        if (calls) { if (callOf(v, calls)) yes.push(have) }
        else if (v && !/^(?:None|False)$/.test(said)) yes.push(said === "True" ? have : [...have, ...pins(v).yes])
        return null
      }
      if (s.type === "Assign") {
        const t = (s.targets as Expr[])[0], v = strip(s.value as Expr)
        if (calls && callOf(v, calls)) yes.push(have)
        const func = v?.type === "Call" ? strip(v.func as Expr) : undefined, args = v?.type === "Call" ? ((v.args as PyNode[]) ?? []).filter((a) => !a.name).map((a) => (a.value ?? a) as Expr) : []
        const of = func?.type === "Attribute" && !args.length && /^(?:lower|upper|strip|casefold)$/.test(String(func.attr)) ? strip(func.value as Expr) : v?.type === "Call" && text(func) === "str" && args.length === 1 ? strip(args[0]) : v
        const at = fieldOf(v)
        if (t?.type === "Name" && at && !paramsOf(fn).includes(String(t.id))) from.set(String(t.id), at)
        else if (t?.type === "Name" && of?.type === "Name") { if (t.id !== of.id) from.set(String(t.id), String(of.id)) } else if (t?.type === "Name" && paramsOf(fn).includes(String(t.id))) return false
        continue
      }
      if (s.type === "If") {
        const p = pins(s.test as Expr), other = (s.orelse as Stmt[]) ?? []
        const a = read(s.body as Stmt[], [...have, ...p.yes]), b = read(other, [...have, ...p.no])
        if (a === false || b === false) return false
        if (a === null && b === null) return null
        have = a === null ? b! : b === null ? a : meet(a, b)
        continue
      }
      if (s.type === "Try") {
        if ((s.final as Stmt[])?.length || (s.orelse as Stmt[])?.length) return false
        const after = read(s.body as Stmt[], have)
        if (after === false) return false
        let on: string[] | null = after
        for (const h of (s.handlers as PyNode[]) ?? []) {
          const c = read(h.body as Stmt[], have)
          if (c === false) return false
          if (c) on = on ? meet(on, c) : c
        }
        if (on === null) return null
        have = on
        continue
      }
      if (s.type === "ExprStmt" || s.type === "Pass") continue
      if (holds(s, "Return")) return false
    }
    return have
  }
  const end = read((fn.body as Stmt[]) ?? [], [])
  if (end === false) return none
  if (end) back.push(end)
  const own = paramsOf(fn)
  const home = (k: string) => {
    const m = /^(host:|path:)?(.*)$/.exec(k)!
    let n = m[2]!
    for (let i = 0; i < 4 && from.has(n) && !own.includes(n); i++) n = from.get(n)!
    return own.includes(n.split("[")[0]!) ? [(m[1] ?? "") + n] : []
  }
  const all = (ways: string[][]) => (ways.length ? ways.map((w) => w.flatMap(home)).reduce((a, b) => meet(a, b)) : [])
  return { says: all(yes), passes: all(back) }
}

/**
 * What a decorator proves about the parameters of the function below it: `if lang not in LANGS: return redirect(…)`
 * in its wrapper, before `return handler(lang, *args, **kwargs)`.
 */
export function provedAround(decorator: Stmt, handler: Stmt, text: (n: Expr | undefined) => string, content: string, known?: Known, made = false): string[] {
  const inner = ((decorator.body as Stmt[]) ?? []).filter((s) => s.type === "FunctionDef"), given = paramsOf(decorator)[0]
  if (inner.length !== 1 || !given && !made) return []
  // `@needs("x")`: the function that is called gives back the decorator.
  if (made) return provedAround(inner[0]!, handler, text, content, known)
  const wrapper = inner[0]!, says = provedBy(wrapper, text, content, known, 0, given).says
  if (!says.length) return []
  const own = ((handler.params as PyNode[]) ?? []).map((p) => String(p.name)), calls: Expr[] = []
  const find = (n: unknown): void => {
    if (Array.isArray(n)) { n.forEach(find); return }
    if (!n || typeof n !== "object") return
    if ((n as PyNode).type === "Call" && text((n as Expr).func as Expr) === given) calls.push(n as Expr)
    Object.values(n as object).forEach(find)
  }
  find(wrapper.body)
  if (calls.length !== 1) return []
  const args = ((calls[0]!.args as PyNode[]) ?? [])
  return says.flatMap((k) => {
    const m = /^(host:|path:)?(\w+)(?:\["(\w+)"\])?$/.exec(k)
    if (!m) return []
    // handler(*args, **kwargs) after a look at `kwargs["lang"]`.
    if (m[3]) return args.some((a) => a.star && text(a.value as Expr) === m[2]) && own.includes(m[3]) ? [(m[1] ?? "") + m[3]] : []
    const i = args.findIndex((a) => !a.star && text((a.value ?? a) as Expr) === m[2]), to = i < 0 ? undefined : args[i]!.name ?? (args.slice(0, i).some((a) => a.star || a.name) ? undefined : own[i])
    return to && own.includes(String(to)) ? [(m[1] ?? "") + String(to)] : []
  })
}

/** The arguments of a call that what is proved about the parameters speaks of. */
export function handBack(fn: Stmt, call: Expr, names: string[], subject: (e: Expr | undefined) => string[]): string[] {
  const own = paramsOf(fn), args = ((call.args as PyNode[]) ?? [])
  return names.flatMap((k) => {
    const m = /^(host:|path:)?(.*)$/.exec(k)!
    // `check(settings)` looks at `settings["kind"]`.
    const [, root, field] = /^(\w+)(\[.*)?$/.exec(m[2]!) ?? [undefined, m[2]!]
    const a = args.find((x) => x.name === root) ?? args.filter((x) => !x.name)[own.indexOf(root!)]
    if (a && field) return subject((a.value ?? a) as Expr).filter((x) => /^\w+$/.test(x)).map((x) => (m[1] ?? "") + x + field)
    return a ? subject((a.value ?? a) as Expr).filter((x) => !m[1] || !x.startsWith("host:")).map((x) => (m[1] ?? "") + x) : []
  })
}

export function pinsOf(test: Expr | undefined, text: (n: Expr | undefined) => string, content: string, ours?: (e: Expr) => boolean, site?: (name: string) => boolean, project?: Known, depth = 0): Pins {
  const n = strip(test)
  if (!n) return NOTHING
  const positional = (c: Expr): Expr[] => ((c.args as { value?: unknown; name?: unknown }[]) ?? []).filter((a) => !a.name).map((a) => (a.value ?? a) as Expr)
  const subject = (e: Expr | undefined): string[] => {
    e = strip(e)
    if (!e) return []
    if (e.type === "Call") {
      const c = strip(e.func as Expr), args = positional(e)
      if (c?.type === "Attribute" && !args.length && /^(?:lower|upper|strip|casefold)$/.test(String(c.attr))) return subject(c.value as Expr)
      if (text(c) === "str" && args.length === 1) return subject(args[0])
      // request.GET.get('next') and request.GET['next'] are one value.
      if (c?.type === "Attribute" && String(c.attr) === "get" && args.length && strip(args[0])?.type === "Str") return [...pin(text(e)), ...pin(text({ type: "Subscript", line: e.line, value: c.value, index: strip(args[0]) } as Expr))]
      return []
    }
    if (e.type === "Attribute" && /^(?:hostname|netloc)$/.test(String(e.attr))) {
      const o = strip(e.value as Expr)
      if (o?.type === "Call" && /(?:^|\.)url(?:parse|split)$/.test(text(o.func as Expr))) return subject(positional(o)[0]).filter((k) => !k.startsWith("host:")).map((k) => `host:${k}`)
    }
    return e.type === "Name" || e.type === "Attribute" || e.type === "Subscript" ? pin(text(e)) : []
  }
  const known = (e: Expr | undefined): boolean => {
    e = strip(e)
    if (!e) return false
    if (e.type === "Str") return String(e.value) !== "" && !String(e.value).includes("{}")
    return e.type === "Num" || /^[A-Z]\w*\.[A-Z]\w*(?:\.value)?$|^[A-Z][A-Z0-9_]+$/.test(text(e))
  }
  const list = (e: Expr | undefined): boolean => {
    e = strip(e)
    if (!e) return false
    if (/^(?:List|Tuple|Set)$/.test(e.type)) { const l = (e.elts ?? e.elements ?? e.items) as Expr[] | undefined; return !!l?.length && l.every(known) }
    if (e.type === "Call") return /^(?:os\.listdir|set|frozenset|list|tuple)$/.test(text(e.func as Expr)) && (text(e.func as Expr) === "os.listdir" || list(positional(e)[0]))
    // {t.upper() for t in KINDS}: the same list, written another way.
    if (/^(?:SetComp|ListComp)$/.test(e.type)) {
      const g = (e.gens as { target: Expr; iter: Expr }[]) ?? [], x = strip(e.elt as Expr)
      const each = x?.type === "Call" && !positional(x).length && strip(x.func as Expr)?.type === "Attribute" && /^(?:lower|upper|strip|casefold)$/.test(String(strip(x.func as Expr)!.attr)) ? strip(x.func as Expr)!.value as Expr : x
      return g.length === 1 && text(each) === text(g[0]!.target) && list(g[0]!.iter)
    }
    // langs = available_languages(); if cookie in langs: a collection of ours, by its name and by what is in it.
    // `c in "-_."`, `c in string.ascii_letters + "-_"`: a piece of a text of ours.
    if (e.type === "Str" && !String(e.value).includes("{}") || /^string\.(?:ascii\w*|digits|hexdigits|octdigits)$/.test(text(e))) return true
    if (e.type === "BinOp" && e.op === "+") return list(e.left as Expr) && list(e.right as Expr)
    return KNOWN_LIST.test(text(e)) || e.type === "Name" && /(?:[^s]s|list|set|map|choices)$/i.test(text(e)) && !!ours?.(e)
  }

  // `if x:`: where it fails x is empty.
  if (n.type === "Name" || n.type === "Attribute" || n.type === "Subscript") return { yes: [], no: subject(n).filter((k) => !k.startsWith("host:")) }
  if (n.type === "UnaryOp") return n.op === "not" ? not(pinsOf(n.operand as Expr, text, content, ours, site, project, depth)) : NOTHING
  if (n.type === "BoolOp") {
    const parts = ((n.values as Expr[]) ?? []).map((v) => pinsOf(v, text, content, ours, site, project, depth))
    return parts.length ? parts.reduce(n.op === "and" ? both : either) : NOTHING
  }
  if (n.type === "Compare") {
    const ops = n.ops as string[], right = (n.comparators as Expr[])?.[0], left = n.left as Expr
    if (ops.length !== 1) return NOTHING
    if (/^(?:==|!=|is|is not)$/.test(ops[0]!) && (strip(right)?.type === "Const" && strip(right)!.value === "None" || strip(right)?.type === "Str" && strip(right)!.value === "")) {
      const names = subject(left).filter((k) => !k.startsWith("host:"))
      return ops[0] === "==" || ops[0] === "is" ? { yes: names, no: [] } : { yes: [], no: names }
    }
    if (ops[0] === "==" || ops[0] === "!=") {
      // Path(name).name == name, os.path.basename(name) == name: a name without folders.
      const alone = (a: Expr | undefined, b: Expr | undefined): string[] => {
        a = strip(a)
        const made = a?.type === "Attribute" && a.attr === "name" ? strip(a.value as Expr) : a
        return made?.type === "Call" && (made === a ? /(?:^|\.)basename$/ : /(?:^|\.)(?:Pure)?(?:Posix|Windows)?Path$/).test(text(made.func as Expr)) && positional(made).length === 1 && text(positional(made)[0]) === text(b)
          ? subject(b).filter((k) => !k.startsWith("host:")).map((k) => `path:${k}`) : []
      }
      const one = [...alone(left, right), ...alone(right, left)]
      if (one.length) return ops[0] === "==" ? { yes: one, no: [] } : { yes: [], no: one }
      const names = known(right) ? subject(left) : known(left) ? subject(right) : []
      return ops[0] === "==" ? { yes: names, no: [] } : { yes: [], no: names }
    }
    if (ops[0] === "in" || ops[0] === "not in") {
      const names = list(right) ? subject(left) : []
      return ops[0] === "in" ? { yes: names, no: [] } : { yes: [], no: names }
    }
    return NOTHING
  }
  if (n.type !== "Call") return NOTHING
  const func = strip(n.func as Expr), args = positional(n), ct = text(func)
  // path_is_child_of(p, base), is_within(p, root): `path:p` — nothing climbs out by it.
  if (args.length === 2 && /(?:^|[._])(?:path_)?(?:is_)?(?:child_of|sub_?path(?:_of)?|sub_?dir(?:ectory)?(?:_of)?|inside|within(?:_\w+)?|under|contained(?:_in)?|relative_to)$/.test(ct) && /is_|path/.test(ct)) return { yes: subject(args[0]).filter((k) => !k.startsWith("host:")).map((k) => `path:${k}`), no: [] }
  if (func?.type === "Attribute" && !args.length && /^(?:isdigit|isnumeric|isdecimal|isalnum|isalpha|isidentifier)$/.test(String(func.attr))) return { yes: subject(func.value as Expr), no: [] }
  // Django's own check. One of the project's (`is_safe_url`) is tried, not trusted by its name.
  if (args.length && /(?:^|\.)url_has_allowed_host_and_scheme$/.test(ct)) return { yes: subject(args[0]).filter((k) => !k.startsWith("host:")).map((k) => `host:${k}`), no: [] }
  // if not _allowed_base(url): raise
  if (args.length && func?.type === "Name" && site?.(ct)) return { yes: subject(args[0]).filter((k) => !k.startsWith("host:")).map((k) => `host:${k}`), no: [] }
  const m = /^(?:(\w+)\.)?(match|fullmatch|search)$/.exec(ct)
  if (m) {
    const own = m[1] !== "re"
    const pattern = own ? constPattern(m[1] ?? "", content) ?? project?.pattern?.(m[1] ?? "") ?? "" : strip(args[0])?.type === "Str" ? String(strip(args[0])!.value) : ""
    if (isNarrow(whole(m[2], pattern))) return { yes: subject(args[own ? 0 : 1]), no: [] }
    if (m[2] !== "search" && fixesSite(whole(m[2]!, pattern).replace(/^\^\(\?:\^/, "^"))) return { yes: subject(args[own ? 0 : 1]).filter((k) => !k.startsWith("host:")).map((k) => `host:${k}`), no: [] }
    return NOTHING
  }
  // `if not valid_name(x): abort(400)`: the project's own check, read where it is written.
  const def = func && depth < 4 && /^(?:Name|Attribute)$/.test(func.type) ? project?.fn?.(func) : undefined
  if (def) return { yes: handBack(def.node, n, provedBy(def.node, text, def.content, def.known, depth).says, subject), no: [] }
  return NOTHING
}

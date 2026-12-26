/** What a Python condition proves about the values it tests. */
import type { Expr } from "./parse"
import { both, either, fixesSite, isNarrow, KNOWN_LIST, not, NOTHING, pin, type Pins } from "../narrow"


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

export function pinsOf(test: Expr | undefined, text: (n: Expr | undefined) => string, content: string, ours?: (e: Expr) => boolean, site?: (name: string) => boolean): Pins {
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

  if (n.type === "UnaryOp") return n.op === "not" ? not(pinsOf(n.operand as Expr, text, content, ours, site)) : NOTHING
  if (n.type === "BoolOp") {
    const parts = ((n.values as Expr[]) ?? []).map((v) => pinsOf(v, text, content, ours, site))
    return parts.length ? parts.reduce(n.op === "and" ? both : either) : NOTHING
  }
  if (n.type === "Compare") {
    const ops = n.ops as string[], right = (n.comparators as Expr[])?.[0], left = n.left as Expr
    if (ops.length !== 1) return NOTHING
    if (ops[0] === "==" || ops[0] === "!=") {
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
    const pattern = own ? constPattern(m[1] ?? "", content) ?? "" : strip(args[0])?.type === "Str" ? String(strip(args[0])!.value) : ""
    if (isNarrow(whole(m[2], pattern))) return { yes: subject(args[own ? 0 : 1]), no: [] }
    if (m[2] !== "search" && fixesSite(whole(m[2]!, pattern).replace(/^\^\(\?:\^/, "^"))) return { yes: subject(args[own ? 0 : 1]).filter((k) => !k.startsWith("host:")).map((k) => `host:${k}`), no: [] }
  }
  return NOTHING
}

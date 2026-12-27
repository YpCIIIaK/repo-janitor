/**
 * What a condition proves about the values it tests, shared by the JS and
 * Python taint engines.
 *
 * `if (!["a", "b"].includes(x)) return` leaves x one of two known words below
 * it, whatever it is called and however far down it is used; `if (BAD.test(x))
 * return` proves nothing. Each engine reads its own syntax and answers with
 * the expressions that are pinned when the condition holds (`yes`) and when it
 * does not (`no`). `host:u` means that only the site of the URL `u` is known,
 * `path:p` that no `..` is in it, `dir:p` that the resolved path `p` lies in a
 * folder of ours, `keys:o` that the names of the fields of `o` are known ones,
 * `root:u` that it starts with a slash and `single:u` that no second one follows.
 */
import type { Env } from "./php-taint/env"

export interface Pins { yes: string[]; no: string[] }

export const NOTHING: Pins = { yes: [], no: [] }
export const not = (p: Pins): Pins => ({ yes: p.no, no: p.yes })
/**
 * What is known whichever of two things holds. `if (next && !isOurs(next)) return`: below it `next` is empty (`next`)
 * or its site is ours (`host:next`), so the weaker of the two is known either way.
 */
export function meet(a: readonly string[], b: readonly string[]): string[] {
  const bare = (k: string) => k.replace(/^(?:host|site|path|vet|lead|array|dir|keys|root|single):/, "")
  const weaker = (from: readonly string[], than: readonly string[]) => from.filter((k) => bare(k) !== k && than.includes(bare(k)))
  return [...new Set([...a.filter((k) => b.includes(k)), ...weaker(a, b), ...weaker(b, a)])]
}
export const both = (a: Pins, b: Pins): Pins => ({ yes: [...a.yes, ...b.yes], no: meet(a.no, b.no) })
export const either = (a: Pins, b: Pins): Pins => not(both(not(a), not(b)))

/** An anchored pattern with no catch-all: what matches it is digits, names, one of a few words. */
export const NARROW_RE = /^\^(?!.*(?:\.[*+{]|\[\^|\\[SDW]|\(\?s\))).*(?:\$|\\[Zz])$/
/** `^a$|^b$` is anchored in every branch, `^a|b$` is not. */
export function isNarrow(pattern: string): boolean {
  if (!NARROW_RE.test(pattern)) return false
  let depth = 0, set = false
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]
    if (c === "\\") i++
    else if (set) set = c !== "]"
    else if (c === "[") set = true
    else if (c === "(") depth++
    else if (c === ")") depth--
    else if (c === "|" && !depth && !(pattern[i - 1] === "$" && pattern[i + 1] === "^")) return false
  }
  return true
}

/** `/[^\w]/`: a value it finds nothing in is made of the listed characters. */
export const isNegated = (pattern: string) => /^\[\^[^\]]+\][+*]?$/.test(pattern)

/**
 * Can a check with this pattern be the protection for this kind of use? A
 * partial match (`/[a-z]+/`), a catch-all or a one-sided anchor lets anything
 * through; a list of shell characters or `..` is weak but meant as one.
 */
export function mayGuard(pattern: string, kind: string): boolean {
  // `/[^a-z'.\/]/` lets the listed characters through: a quote, `<` or `../` among them is no protection where it does harm.
  if (isNegated(pattern)) {
    const lets = pattern.slice(2, pattern.lastIndexOf("]")), climbs = lets.includes(".") && lets.includes("/")
    return !(/^sql/.test(kind) ? lets.includes("'") : kind === "xss" ? lets.includes("<") : kind === "file" ? climbs : false)
  }
  if (isNarrow(pattern) || /^\(?\[\^/.test(pattern)) return true
  if (kind === "file") return /\\\.\\\.|\\\.\{2|\[\.\]\{?|\\\/|\[\\*\//.test(pattern)
  // `^https?://` fixes the scheme, not the site.
  if (kind === "ssrf" || kind === "redirect") return /[a-z0-9-]\\?\.[a-z]{2,}|localhost|127|\^\(?\\?\/|\(\?!/i.test(pattern.replace(/^\^?\(?(?:\?:)?(?:ftp\|)?https?\??\)?:(?:\\?\/){0,2}/, ""))
  if (kind === "xss") return /[<>]/.test(pattern)
  return new Set(pattern.match(/[;|&`<>'"]|\\\$|\\n/g) ?? []).size >= 3
}
/** `^https?://([a-z-]+)\.ours\.com/`: whatever follows, the address is on that site. */
export function fixesSite(pattern: string): boolean {
  const m = /^\^(?:https\?|https?|\(\?:https\?\)|\(https\?\)):(?:\\?\/){2}((?:\[[^\]^][^\]]*\]|\\[^/]|[^\\/[\].])*)\\?\//.exec(pattern)
  return !!m && /(?:^|[^\w-])[a-z0-9-]+\\\.[a-z]{2,}\)?$/i.test(m[1]!) && !/\\[SDW]|\|/.test(m[1]!) && !/\][+*]?[^)]*[/@]/.test(m[1]!)
}
/** A pattern kept elsewhere is judged by its name: BAD_CHARS.test(x) guards when it leaves, URL_RE says little about a shell. */
export const patternName = (name: string) => !/^(?:url|link|http|email|mail)/i.test(name.split(".").pop() ?? "")

/** A list the project wrote down: a constant, or one named as such. */
/** A function of the project that answers for a site: `isAllowedTarget(url)`, whose body looks at the host. */
export const SITE_CHECK = /(?:allow|safe|valid|trust|permit|public)/i
/**
 * It holds the host against something. "There is no host" (`https:///evil`, `/\\evil`) and Python's `urljoin` with our own
 * address are answers a browser reads differently: those checks are tried (see probe.ts), not trusted.
 */
export const readsHost = (body: string): boolean => {
  if (!/\.(?:hostname|host|netloc|origin)\b/.test(body) || /\burljoin\(/.test(body)) return false
  if (/\breturn\b[^\n]*(?:\bnot\s+|!)[\w.()]*\.(?:hostname|host|netloc)\b(?!\s*[.=(])/.test(body)) return false
  const rest = body.replace(/\b(?:scheme|protocol)\b\s*(?:not\s+)?(?:in\s*[([{][^)\]}]*[)\]}]|[!=]==?\s*['"][^'"]*['"])/g, "").replace(/\[[^\]]*\]\.includes\([^)]*(?:protocol|scheme)\)/g, "")
  return /\bin\b|[!=]=|\.(?:includes|has|some|every|find|endsWith|endswith|startsWith|startswith|test|match|indexOf)\(|\bany\(|\bre\.\w+\(/.test(rest)
}

export const KNOWN_LIST = /(?:^|\.)\w*(?:redirect|callback|logout)_?ur[il]s$|(?:^|\.)_?[A-Z][A-Z0-9_]+$|(?:^|[._a-z])(?:[aA]llow|[wW]hite_?[lL]ist|[pP]ermitted|[sS]upported|[vV]alid[A-Z_])/
const HOST_NAME = /^(?:host(?:_?name)?|origin|domain|netloc)$/i
const HOST_PART = /^(.+)\.(?:hostname|host|origin|netloc)$/

/** `u.hostname` pins the site of `u`. */
export const pin = (name: string): string[] => {
  if (!name || !/^[\w$.[\]"]+$/.test(name) || name.includes("[]")) return []
  const host = HOST_PART.exec(name)
  return host ? [name, `host:${host[1]}`] : HOST_NAME.test(name) ? [name, `host:${name}`] : [name]
}

interface Fact { src: string }
/**
 * Apply pins to a branch's variables. Member expressions that are not
 * variables (`req.query.name`) go into `members`.
 */
export function narrow<F extends Fact>(env: Env<F[]>, names: string[], members: Set<string>, siteKnown: (v: F[]) => F[]) {
  // Sites first: the names themselves are emptied below.
  for (const n of names) {
    if (!n.startsWith("host:")) continue
    const of = n.slice(5)
    const srcs = new Set((env.get(of) ?? []).map((f) => f.src))
    if (!srcs.size) { members.add(n); continue }
    for (const [k, v] of env) if (v.some((f) => srcs.has(f.src))) env.set(k, v.flatMap((f) => (srcs.has(f.src) ? siteKnown([f]) : [f])))
  }
  for (const n of names) {
    if (/^(?:host|dir|keys|root|single):/.test(n)) continue
    if (env.has(n)) env.set(n, [])
    else if (/[.[]/.test(n)) members.add(n)
  }
}

/** Pins that hold whichever branch was taken. */
export function common(sets: Set<string>[]): Set<string> {
  return new Set([...(sets[0] ?? [])].filter((k) => sets.every((s) => s.has(k))))
}

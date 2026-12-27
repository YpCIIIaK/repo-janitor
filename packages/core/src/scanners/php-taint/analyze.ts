/**
 * Taint analysis for PHP over a real AST (php-parser).
 *
 * A value is a list of facts. A fact is either request data (`src`) or, while a
 * function body is summarised, "whatever the caller passed as parameter i"
 * (`param`). Facts collect the sink kinds they were made safe for and a short
 * trace. Control flow: statements in order; both arms of if/switch/try are
 * analysed and merged; an arm that always exits does not reach the code after
 * it, so `if (!ctype_digit($id)) die();` validates `$id` afterwards. Loops run
 * twice. Functions and methods of the whole project get summaries: what their
 * parameters reach (sinks, return value) and which request data they return,
 * so wrappers like `function param($k) { return $_GET[$k]; }` are sources and
 * `function run($sql) { mysqli_query($c, $sql); }` is a sink.
 *
 * Calls to unknown functions and methods return clean values: precision first.
 */
import { forbidden } from "../upload-check"
import { knownText } from "../known-text"
import { Views } from "../views"
import { siteFixed } from "../redirect-check"
import { controllerArgs, frameworkCall, livewireProperty, MOODLE_TEXT, REQUEST_OWN, requestProperty, ruleFixesSite, ruleHolds, TYPED_RULE } from "./sources"
import { isNarrow, meet } from "../narrow"
import { Env as EnvMap } from "./env"
import { Engine } from "php-parser"
/** Forward-slash path helpers (the core also runs in the browser: no node:path). */
const posix = {
  basename(p: string): string {
    return p.slice(p.lastIndexOf("/") + 1)
  },
  dirname(p: string): string {
    const i = p.lastIndexOf("/")
    return i < 0 ? "." : i === 0 ? "/" : p.slice(0, i)
  },
  normalize(p: string): string {
    const out: string[] = []
    for (const part of p.split("/")) {
      if (!part || part === ".") continue
      if (part === "..") {
        if (out.length && out[out.length - 1] !== "..") out.pop()
        else out.push("..")
      } else out.push(part)
    }
    return out.join("/") || "."
  },
  join(...parts: string[]): string {
    return posix.normalize(parts.filter(Boolean).join("/"))
  },
}
import {
  ALL_SAFE, CLEAN_FUNCTIONS, CLEAN_REQUEST_METHODS, DB_RECEIVER, ESCAPES, FUNCTION_SINKS, PASSTHROUGH, REQUEST_RECEIVER, SANITIZERS, SOURCE_FUNCTIONS,
  SOURCE_METHODS, SQL_METHOD_NEEDS_DB, SQL_METHOD_NEEDS_TEXT, SQL_METHODS, SQL_TEXT, SUPERGLOBALS, TAINTED_SERVER, VALIDATORS,
  type SafeKind, type SinkKind,
} from "./model"
import { escapeHolds, htmlPlace, PLACE_TEXT } from "./place"
import { annotatedParams, laravelParams, laravelRoutes, type RouteParam } from "./routes"

// php-parser has no bundled types worth using; the AST is walked structurally.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Node = any

export interface Step {
  line: number
  text: string
  file?: string
}

interface Fact {
  /** The class of the exception it travels in. */
  exc?: string
  /** No `..` in it: behind a directory of ours it stays there. */
  noClimb?: boolean
  /** Its leading slashes were cut off: after a `/` of ours it stays on the site. */
  noSlash?: boolean
  src?: string
  param?: number
  safe: Set<SafeKind>
  steps: Step[]
  /** Evidence is weaker than a direct request→sink flow (escaping used outside quotes, heuristics). */
  weak: boolean
  /** The array element it sits in (`['a' => ['b' => x]]` keeps x under a, b): reading another element does not get it. */
  at?: string
  /** Fields of a checked request that a rule leaves no free text in, when not every rule could be read. */
  held?: ReadonlySet<string>
  /** For a parameter: which element of it was read (`$opts['title']`). */
  sel?: string
  /** For a parameter: some element, not known which. */
  loose?: boolean
  /** For a parameter: the names of its elements, not what they hold. */
  /** The names in the list, not its values; `deep`: of a list inside it. */
  keys?: true | "deep"
}

type Value = Fact[]
type Env = EnvMap<Value>

export interface Finding {
  kind: SinkKind
  file: string
  line: number
  sink: string
  source: string
  /** A check of the project's own said yes to the value on the way. */
  vetted?: boolean
  steps: Step[]
  weak: boolean
  /** Other paths into the same sink, each from a different origin (at most MAX_ALT). */
  alt?: Finding[]
}

const MAX_ALT = 5
/**
 * A path's identity: its source and every located step. Long paths keep only their
 * last steps, which several origins share (DVWA's low/medium/high.php all end in
 * index.php → dvwaHtmlEcho), so the first located step alone cannot tell them apart.
 */
const origins = new WeakMap<Finding, string>()
function originOf(f: Finding): string {
  let o = origins.get(f)
  if (o === undefined) origins.set(f, (o = originText(f)))
  return o
}
const originText = (f: Finding) => `${f.source}|${f.steps.filter((x) => x.line).map((x) => `${x.file ?? f.file}:${x.line}`).join(">")}`

interface SinkUse {
  param: number
  kind: SinkKind
  line: number
  file: string
  sink: string
  steps: Step[]
  safe: Set<SafeKind>
  weak: boolean
  sel?: string
  /** The names in the list, not its values; `deep`: of a list inside it. */
  keys?: true | "deep"
}

interface Summary {
  /** The text of exceptions that leave it. */
  throws?: Value
  /** What parameters taken by reference hold when the function ends. */
  refs?: Map<number, Value>
  /** What the method stored in its object (`$this->title = $title`), by property. */
  sets?: Map<string, Value>
  /** It returns `$this`. */
  fluent?: boolean
  /** Every path ends the script or throws. */
  never?: boolean
  /** Facts the function returns: request data, or `param` facts for pass-through. */
  returns: Value
  /** Parameters that reach a sink inside the function. */
  sinks: SinkUse[]
}

interface FnDef {
  node: Node
  cls: string
  /** Shortcode callback: its $atts / $content come from post authors (contributor and up). */
  shortcode?: boolean
  /** REST route callback: its first parameter is the request. */
  rest?: boolean
  /** Controller action: the parameters the router fills from the URL, by position. */
  route?: Map<number, RouteParam>
  file: string
  content: string
  params: string[]
  summary?: Summary
  busy?: boolean
}

/** Which arguments of a printf format only ever land in a number: %d, %u, %f, %x…; the first one after the format is 1. */
function numbersOf(shape: string): Set<number> {
  const numeric = new Set<number>(), text = new Set<number>()
  let next = 1
  for (const m of shape.matchAll(/%(?:(\d+)\$)?[-+ 0]*(?:'.)?\d*(?:\.\d+)?([bcdeEfFgGosuxX%])/g)) {
    if (m[2] === "%") continue
    const i = m[1] ? Number(m[1]) : next++
    ;(/[bcdeEfFgGouxX]/.test(m[2]) ? numeric : text).add(i)
  }
  for (const i of text) numeric.delete(i)
  return numeric
}

/** `strpos($url, 'http') === 0`: a start that every address or absolute path has proves nothing about where it leads. */
const OPEN_START = /^(?:https?(?::\/{0,2})?|\/{1,2}|\.\/)$/i
/** Functions that open a file or, given an address, make a request. */
const URL_READERS = new Set(["file_get_contents", "fopen", "readfile", "file", "copy", "simplexml_load_file", "getimagesize"])
/** A name that says the value is an address: $imageUrl, image_url, $remoteUri, webhook. */
/** Array functions whose result has the elements where they were. */
const KEEPS_KEYS = new Set(["array_filter", "array_replace", "array_intersect_key", "array_diff_key", "array_unique", "wp_unslash", "stripslashes_deep", "urlencode_deep", "unserialize", "json_decode", "array_reverse"])
const URL_WORD = /(?:^|[^a-z])(?:url|uri|href|webhook|endpoint)s?(?:$|[^a-z])|[a-z](?:Url|URL|Uri|URI|Href|Webhook|Endpoint)s?(?![a-z])/

const MAX_FACTS = 6
const MAX_STEPS = 8

const parser = new Engine({
  parser: { php8: true, suppressErrors: true, extractDoc: false },
  ast: { withPositions: true, withSource: false },
  lexer: { short_tags: true, asp_tags: false },
})

/**
 * On some broken files (`namespace {{ namespace }};` of a code generator) the parser's error recovery never moves on:
 * it reports the same place forever and eats all memory. Many errors at one place end the file.
 */
const MAX_ERRORS_HERE = 200
{
  const inner = (parser as unknown as { parser: { raiseError(...a: unknown[]): unknown; lexer: { offset: number } } }).parser
  const raise = inner.raiseError
  let at = -1, count = 0
  inner.raiseError = function (this: typeof inner, ...args: unknown[]) {
    if (this.lexer.offset !== at) { at = this.lexer.offset; count = 0 }
    if (++count > MAX_ERRORS_HERE) { count = 0; throw new SyntaxError("the parser does not move on") }
    return raise.apply(this, args)
  }
}

/** FILTER_SANITIZE_SPECIAL_CHARS and its fuller sister turn both quotes into entities; _ENCODED is urlencode(). */
const QUOTES_OUT: readonly SafeKind[] = ["xss", "sqlq"]
const ENCODED: readonly SafeKind[] = ["xss", "sqlq", "cmd", "ldap", "ssrf", "redirect", "file", "include"]

/** Variables an expression gives a value to: `!($file = fopen($path))`. */
function assignedIn(n: Node, out: string[] = [], depth = 0): string[] {
  if (!n || typeof n !== "object" || depth > 12) return out
  if (n.kind === "assign") { const k = keyOf(n.left); if (k) out.push(k) }
  if (n.kind === "closure") return out
  for (const k of Object.keys(n)) if (k !== "loc" && n[k] && typeof n[k] === "object") assignedIn(n[k], out, depth + 1)
  return out
}

/** What Joomla's input lets through: `$input->get('x')` is 'cmd' unless told otherwise, getCmd() and getWord() are always. */
function joomlaFilter(method: string, args: Node[], content: string): string {
  if (method === "getcmd" || method === "getword") return method.slice(3)
  if (method !== "get" || !/\bJFactory\b|\bJoomla\\|\b_JEXEC\b/.test(content)) return ""
  return args.length > 2 ? literalText(args[2]).toLowerCase() || "?" : "cmd"
}

/** Where a node stands, as four numbers. The parser keeps three objects per node for it: half the memory of a large app's trees. */
class Place {
  constructor(private line: number, private offset: number, private endLine: number, private endOffset: number) {}
  get start() { return { line: this.line, offset: this.offset } }
  get end() { return { line: this.endLine, offset: this.endOffset } }
}

function compact(root: Node): Node {
  const stack: Node[] = [root]
  while (stack.length) {
    const n = stack.pop()
    if (Array.isArray(n)) { for (const c of n) if (c && typeof c === "object") stack.push(c); continue }
    const at = n.loc
    // A comment hangs on two nodes: the second time its place is already short.
    if (at instanceof Place) continue
    if (at?.start && at.end) n.loc = new Place(at.start.line, at.start.offset, at.end.line, at.end.offset)
    for (const k in n) if (k !== "loc" && n[k] && typeof n[k] === "object") stack.push(n[k])
  }
  return root
}

/** The last few files cut into lines: the same file is asked about many times in a row. */
const cut = new Map<string, string[]>()
export function linesOf(content: string): string[] {
  let l = cut.get(content)
  if (!l) {
    if (cut.size >= 8) cut.delete(cut.keys().next().value!)
    cut.set(content, (l = content.split(/\r?\n/)))
  }
  return l
}

export function parsePhp(content: string, file: string): Node | null {
  try {
    return compact(parser.parseCode(content, file))
  } catch {
    return null
  }
}

const lineOf = (n: Node): number => n?.loc?.start?.line ?? 0
const lower = (s: Node) => (typeof s === "string" ? s : typeof s?.name === "string" ? s.name : "").toLowerCase().replace(/^\\/, "")

function nameOf(n: Node): string {
  if (!n) return ""
  if (typeof n === "string") return n
  if (n.kind === "name" || n.kind === "identifier") return String(n.name ?? "")
  return ""
}

/** A map that names what is allowed or where things go. */
const KNOWN_MAP = /allow|whitelist|valid|permitted|supported|routes|handlers|map$/i

/** A long path keeps where it began and how it ended. */
const keepSteps = (l: Step[]): Step[] => (l.length > MAX_STEPS ? [...l.slice(0, 2), ...l.slice(2 - MAX_STEPS)] : l)

const safeBit = new Map<string, number>()
/** A set of sink kinds as one number. */
function safeBits(safe: Set<SafeKind>): number {
  let bits = 0
  for (const k of safe) {
    let b = safeBit.get(k)
    if (b === undefined) safeBit.set(k, (b = 1 << safeBit.size))
    bits |= b
  }
  return bits
}
const sameStep = (a: Step | undefined, b: Step | undefined): boolean =>
  a === b || (!!a && !!b && a.line === b.line && a.text === b.text && (a.file ?? "") === (b.file ?? ""))

/**
 * One fact twice, given that both sit in the same element. The file a path starts in is part of its
 * identity: the same $_GET key read in low.php and in high.php are two places to fix, not one (bounded by
 * MAX_FACTS). Steps inside the current file carry no file name, so the first steps identify the start.
 */
function sameFact(a: Fact, b: Fact): boolean {
  if (a === b) return true
  return (a.src ?? "") === (b.src ?? "") && (a.param ?? "") === (b.param ?? "") && !a.loose === !b.loose && !a.weak === !b.weak && !a.noSlash === !b.noSlash
    && (a.keys || "") === (b.keys || "") && sameStep(a.steps[0], b.steps[0]) && sameStep(a.steps[1], b.steps[1])
    && (a.safe === b.safe || (a.safe.size === b.safe.size && safeBits(a.safe) === safeBits(b.safe)))
}

/** Safe for every sink. */
const harmless = (f: Fact): boolean => f.safe.size >= ALL_SAFE.length && ALL_SAFE.every((k) => f.safe.has(k))

function merge(...vals: Value[]): Value {
  // Most joins have one fact on one side and nothing on the other.
  let first: Value | null = null, count = 0
  for (const v of vals) if ((count += v.length) && v.length) first ??= v
  if (!first) return []
  if (count === 1) return harmless(first[0]) ? [] : first
  // At most MAX_FACTS * 4 facts come out, so looking through them is cheaper than a text key for each:
  // the keys and the maps that held them were half of the time on a big app.
  const out: Value = []
  outer: for (const v of vals) {
    for (const f of v) {
      // Carries nothing, and would only take a slot from a live fact
      // (DVWA's guestbook: the escaped branch's rows crowded out medium.php's stored name).
      if (harmless(f)) continue
      // The limit is per element: `['a' => …, 'b' => …]` keeps both.
      let n = 0, dup = false
      for (const g of out) {
        if (g !== f && ((g.at ?? "") !== (f.at ?? "") || (g.sel ?? "") !== (f.sel ?? ""))) continue
        if (sameFact(f, g)) { dup = true; break }
        n++
      }
      if (dup || n >= MAX_FACTS) continue
      out.push(f)
      if (out.length >= MAX_FACTS * 4) break outer
    }
  }
  // Nothing new: the same list again, so that whoever compares values sees at once that they are equal.
  return out.length === first.length && out.every((f, i) => f === first[i]) ? first : out
}

const SEP = "\t"
/** Put a value into element `key` of an array; three levels are remembered. */
const put = (given: Value, key: string | null): Value => { const v = boxed(given); return key === null ? flat(v) : v.map((f) => ({ ...f, at: [key.toLowerCase(), ...(f.at === undefined ? [] : f.at.split(SEP))].slice(0, 3).join(SEP) })) }
/** Text put into an array: what holds it is no text any more. */
const boxed = (v: Value): Value => v.some((f) => f.safe.has("scalar")) ? v.map((f) => (f.safe.has("scalar") ? { ...f, safe: new Set([...f.safe].filter((k) => k !== "scalar")) } : f)) : v
/** An element whose key is ours, but not known here: `$out[$column] = $x`. Nobody else chose its name. */
const OUR_KEY = "*"
/** An element whose key is the function's own parameter: `pick($name, $data)`. The call says which one. */
const KEY_PARAM = "$p:"
/** Read element `key` (null: one we cannot name). */
function take(v: Value, key: string | null): Value {
  const asked = key?.toLowerCase(), k = asked?.startsWith(KEY_PARAM) ? undefined : asked
  const out: Value = []
  for (const f of v) {
    if (k !== undefined && f.held?.has(k)) continue
    if (f.at !== undefined) {
      const [head, ...rest] = f.at.split(SEP)
      // Properties of an object of ours are kept as `->name`; nobody walks over them.
      if (k === undefined ? !head.startsWith("->") : head === k || head === OUR_KEY || head === `->${k}`) out.push({ ...f, at: rest.length ? rest.join(SEP) : undefined })
    } else if (f.param === undefined || f.loose) out.push(f)
    else if (asked === undefined || (f.sel?.split(SEP).length ?? 0) >= 3) out.push({ ...f, loose: true })
    else out.push({ ...f, sel: f.sel === undefined ? asked : f.sel + SEP + asked })
  }
  return out
}
/** The value as text or as a list whose elements moved: where it sat no longer matters. */
const flat = (v: Value): Value => v.some((f) => f.at !== undefined || f.param !== undefined && !f.loose) ? v.filter((f) => !f.at?.startsWith("->")).map((f) => ({ ...f, at: undefined, loose: f.param !== undefined ? true : undefined })) : v
/** The names of a list's elements: chosen by the client in a request array, by us where an element was put under a key of ours. */
const namesIn = (v: Value): Value => v.filter((f) => f.at === undefined).map((f) => (f.param === undefined || f.keys ? f : { ...f, loose: true, keys: f.loose ? "deep" : true }))
/** The part of an argument that a parameter fact of the callee stands for. */
function chosen(arg: Value, use: { sel?: string; loose?: boolean; keys?: true | "deep" }, word: (param: number) => string | null): Value {
  let v = arg
  for (const k of use.sel?.split(SEP) ?? []) v = take(v, k.startsWith(KEY_PARAM) ? word(Number(k.slice(KEY_PARAM.length))) : k)
  if (use.keys) return namesIn(use.keys === "deep" ? take(v, null) : v)
  return use.loose ? flat(v) : v
}
/** A literal array key, or null. */
const litKey = (n: Node): string | null => (n?.kind === "string" || n?.kind === "number" ? String(n.value) : null)

function withStep(v: Value, step: Step): Value {
  return v.map((f) => (f.steps.length >= MAX_STEPS || f.steps.at(-1)?.text === step.text && f.steps.at(-1)?.line === step.line ? f : { ...f, steps: [...f.steps, step] }))
}

function makeSafe(v: Value, kinds: readonly SafeKind[]): Value {
  if (!kinds.length) return v
  // Made safe for HTML by more than an escaper: how it was escaped before no longer matters.
  const drop = kinds.includes("xss")
  return v.map((f) => ({ ...f, safe: new Set([...f.safe].filter((k) => !drop || !k.startsWith("esc:")).concat(kinds)) }))
}

/** What one of the known escapers does, remembering which kind it was. */
function escaped(v: Value, fn: string, kinds: readonly SafeKind[]): Value {
  const how = ESCAPES[fn]
  if (!how) return makeSafe(v, kinds)
  return v.map((f) => {
    // Already safe by other means, or escaped by something at least as strong.
    if (f.safe.has("xss") && !f.safe.has("esc:tags")) return { ...f, safe: new Set([...f.safe, ...kinds]) }
    return { ...f, safe: new Set<SafeKind>([...[...f.safe].filter((k) => k !== "esc:tags"), ...kinds, how]) }
  })
}

/** Escaped values whose escaper does not hold at this place in the page are unsafe again. */
function placed(v: Value, before: string): Value {
  if (!before || !v.some((f) => f.safe.has("esc:html") || f.safe.has("esc:tags"))) return v
  const place = htmlPlace(before)
  if (!place) return v
  return v.map((f) => {
    const how = f.safe.has("esc:html") ? "esc:html" : f.safe.has("esc:tags") ? "esc:tags" : undefined
    if (!how || escapeHolds(place, how, f.safe.has("mid"))) return f
    const text = `into ${PLACE_TEXT[place]}: ${how === "esc:html" ? "HTML escaping does not protect there" : "the quotes are still in it"}`
    return { ...f, weak: true, safe: new Set([...f.safe].filter((k) => k !== "xss" && !k.startsWith("esc:"))), steps: [...f.steps.slice(0, MAX_STEPS), { ...f.steps[f.steps.length - 1], text }] }
  })
}

/** Env key for `$a`, `$a['k']`, `$a[0]`, `$this->p`; null when the key is not literal. */
function keyOf(n: Node): string | null {
  if (!n) return null
  if (n.kind === "variable" && typeof n.name === "string") return n.name.toLowerCase()
  if (n.kind === "offsetlookup" && (n.offset?.kind === "string" || n.offset?.kind === "number")) {
    const base = keyOf(n.what)
    return base ? `${base}[${String(n.offset.value).toLowerCase()}]` : null
  }
  if (n.kind === "propertylookup" && (n.offset?.kind === "identifier" || n.offset?.kind === "name")) {
    const base = keyOf(n.what)
    return base ? `${base}->${String(n.offset.name).toLowerCase()}` : null
  }
  return null
}

/** Parts of a `.` chain, left to right, iteratively. */
function flattenConcat(n: Node): Node[] {
  const out: Node[] = []
  const stack: Node[] = [n]
  while (stack.length) {
    const cur = stack.pop()
    if (cur?.kind === "bin" && cur.type === ".") {
      stack.push(cur.right)
      stack.push(cur.left)
    } else out.push(cur)
  }
  return out
}

/** The same data under the same escaping: another round over it finds nothing new. */
function sameFacts(a: Value, b: Value): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  return a.every((f, i) => {
    const g = b[i]
    return f === g || (f.src === g.src && f.param === g.param && f.at === g.at && f.sel === g.sel && f.loose === g.loose && f.keys === g.keys && f.weak === g.weak && f.safe.size === g.safe.size && [...f.safe].every((k) => g.safe.has(k)))
  })
}

/** `App\\Service\\Mailer` → mailer */
const shortName = (n: unknown): string => (typeof n === "string" ? n.split("\\").pop()!.toLowerCase() : "")
interface ClassInfo { name: string; parent: string; uses: string[]; implements: string[]; props: Map<string, string> }

/** The request data an env holds, as text: equal texts mean an included file sees the same input. */
/** `$a->b`, `a[b]` → `a`. */
const roots = new Map<string, string>()
function rootName(k: string): string {
  let r = roots.get(k)
  if (r === undefined) {
    if (roots.size > 50_000) roots.clear()
    roots.set(k, (r = /^\$?(\w*)/.exec(k)![1]))
  }
  return r
}

/** The variables (`$name`, lower case) that every fact of a value passed through. */
function onlyFrom(v: Value): string[] {
  if (!v.length) return []
  const out: string[] = []
  for (const st of v[0].steps) {
    if (st.text.charCodeAt(0) !== 36) continue
    const name = st.text.toLowerCase()
    if (out.includes(name)) continue
    let all = true
    for (let i = 1; all && i < v.length; i++) all = v[i].steps.some((x) => x.text.length === name.length && x.text.toLowerCase() === name)
    if (all) out.push(name)
  }
  return out
}

/** The variables a file's own code names, functions aside; null when it can name any (`$$x`, extract(), compact()). */
function namesRead(ast: Node): { names: Set<string>; targets: Node[] } | null {
  const names = new Set(["this"]), targets: Node[] = [], stack: Node[] = [ast]
  while (stack.length) {
    const n = stack.pop()
    if (Array.isArray(n)) { for (const c of n) if (c && typeof c === "object") stack.push(c); continue }
    if (n.kind === "function" || n.kind === "class" || n.kind === "trait" || n.kind === "interface") continue
    if (n.kind === "variable") {
      if (typeof n.name !== "string" || n.name === "GLOBALS") return null
      names.add(n.name.toLowerCase())
    }
    if (n.kind === "call" && /^(?:extract|compact|parse_str|get_defined_vars)$/.test(lower(nameOf(n.what)))) return null
    if (n.kind === "eval") return null
    if (n.kind === "include") targets.push(n.target)
    for (const k in n) if (k !== "loc" && n[k] && typeof n[k] === "object") stack.push(n[k])
  }
  return { names, targets }
}

/** A short number for each different fact, so that a scope can be named without spelling out every path in it. */
class FactIds {
  private known = new WeakMap<Fact, number>()
  private byText = new Map<string, number>()
  of(f: Fact): number {
    let id = this.known.get(f)
    if (id === undefined) {
      const text = `${f.src ?? f.param}/${f.at ?? ""}/${f.sel ?? ""}${f.keys ? `#${f.keys}` : ""}/${f.weak ? 1 : 0}/${safeBits(f.safe)}/${f.steps.map((x) => `${x.file}:${x.line}`).join(">")}`
      id = this.byText.get(text)
      if (id === undefined) this.byText.set(text, (id = this.byText.size))
      this.known.set(f, id)
    }
    return id
  }
}

/** 128 bits of a text and its length: enough to tell a few thousand scopes apart. */
function digest(t: string): string {
  let a = 0xdeadbeef, b = 0x41c6ce57, c = 0x9e3779b9, d = 0x7f4a7c15
  for (let i = 0; i < t.length; i++) {
    const x = t.charCodeAt(i)
    a = Math.imul(a ^ x, 2654435761); b = Math.imul(b ^ x, 1597334677)
    c = Math.imul(c ^ x, 3266489909) + b; d = Math.imul(d ^ x, 668265263) + a
  }
  return [t.length, a >>> 0, b >>> 0, c >>> 0, d >>> 0].map((x) => x.toString(36)).join(".")
}
function taintOf(env: Env, ids: FactIds, reads: Set<string> | null): string {
  const out: string[] = []
  // A check on `$x` also clears what was made from `$x`, so a value counts when a name on its way does.
  const seen = (k: string, v: Value) => !reads || k.startsWith("#") || reads.has(rootName(k)) || v.some((f) => f.steps.some((x) => x.text.startsWith("$") && reads.has(rootName(x.text.toLowerCase()))))
  for (const [k, v] of env) {
    if (!v.length || !seen(k, v)) continue
    let t = k + "="
    for (const f of v) t += ids.of(f) + ","
    out.push(t)
  }
  // The text of a big page's scope runs to a hundred kilobytes, and thousands of them are kept as keys.
  return digest(out.sort().join(";"))
}

/** The same parameter in the same sink, by at most a few different paths: callers multiply what is left. */
function distinctUses(uses: SinkUse[]): SinkUse[] {
  const seen = new Map<string, Set<string>>()
  return uses.filter((u) => {
    const key = `${u.param}|${u.sel ?? ""}${u.keys ? `#${u.keys}` : ""}|${u.kind}|${u.file}|${u.line}|${u.weak ? 1 : 0}|${[...u.safe].sort().join("+")}`
    const paths = seen.get(key) ?? new Set<string>()
    const path = u.steps.map((x) => `${x.file}:${x.line}`).join(">")
    if (paths.has(path) || paths.size > MAX_ALT) return false
    paths.add(path)
    seen.set(key, paths)
    return true
  })
}

function cloneEnv(env: Env): Env {
  return env.fork()
}

function mergeEnvs(envs: Env[]): Env {
  const live = envs.filter(Boolean)
  if (live.length === 1) return live[0].fork()
  return EnvMap.join(live, (a, b) => merge(a, b))
}

/** `$request->next` is no variable: what a check has shown of its site is noted under this name, which counts only where every branch has it. */
const siteMark = (key: string) => `_request[site:${key}]`

/** Stable text for a receiver such as `$this->db` or `DB` (for heuristics only). */
function exprText(n: Node): string {
  if (!n) return ""
  switch (n.kind) {
    case "variable":
      return typeof n.name === "string" ? `$${n.name}` : "$$"
    case "propertylookup":
    case "nullsafepropertylookup":
      return `${exprText(n.what)}->${nameOf(n.offset) || "?"}`
    case "staticlookup":
      return `${exprText(n.what)}::${nameOf(n.offset) || (n.offset?.kind === "variable" ? `$${n.offset.name}` : "?")}`
    case "name":
      return String(n.name)
    case "selfreference":
      return "self"
    case "staticreference":
      return "static"
    case "parentreference":
      return "parent"
    case "call":
      return `${exprText(n.what)}()`
    case "offsetlookup":
      return `${exprText(n.what)}[]`
    default:
      return n.kind
  }
}

/** Literal text of a string expression, with request parts left out. */
function literalText(n: Node): string {
  if (!n) return ""
  if (n.kind === "string") return String(n.value)
  if (n.kind === "encapsed") return (n.value ?? []).map((p: Node) => (p.expression?.kind === "string" ? p.expression.value : " ")).join("")
  if (n.kind === "bin" && n.type === ".") return literalText(n.left) + " " + literalText(n.right)
  return ""
}

/** Literal text a string expression starts with. */
/** A check of the project's own on one value, by its name. */
const VETS = /^is_?[Ss]ame_?(?:[Ss]ite|[Hh]ost|[Oo]rigin|[Dd]omain)$|^(?:is|has|looks)_?(?:[Aa]_?)?(?:[Vv]alid|[Aa]llowed|[Ss]afe|[Ss]upported|[Pp]ermitted|[Tt]rusted|[Kk]nown|[Ww]hitelisted|[Ss]ecure|[Ll]ocal|[Ii]nternal|[Pp]ublic)(?:[A-Z_]\w*)?$|^(?:is|has)_?\w+_?(?:Valid|Allowed|Safe|Trusted|valid|allowed|safe|trusted)$|^(?:is|has)_?(?:[Pp]ath|[Ff]ile|[Dd]ir|[Uu]rl|[Hh]ost|[Nn]ame)_?(?:[Ii]n|[Ww]ithin|[Ii]nside|[Uu]nder)(?:[A-Z_]\w*)?$|^(?:validate|verify|check)_?\w*(?:Path|Url|File|Name|Host|Dir|Ext|Redirect|path|url|file|name|host|dir|ext|redirect)\w*$/

/** `'pages/' . $x`, `LANG_DIR . '/lang_' . $x`: the name begins in a folder of ours. */
function startsInFolder(n: Node): boolean {
  if (leadingLiteral(n).includes("/")) return true
  let first = n
  while (first?.kind === "bin" && first.type === ".") first = first.left
  return first !== n && (first?.kind === "name" || first?.kind === "magic" || first?.kind === "staticlookup" && first.offset?.kind === "identifier")
}

function leadingLiteral(n: Node): string {
  if (!n) return ""
  if (n.kind === "string") return String(n.value)
  if (n.kind === "encapsed") {
    const first = n.value?.[0]
    return first?.expression?.kind === "string" ? String(first.expression.value) : ""
  }
  if (n.kind === "bin" && n.type === ".") return leadingLiteral(n.left)
  return ""
}

/** A model field's name as both sides spell it: setSiteName / getSiteName / site_name / siteName. */
const fieldName = (name: string) => name.replace(/_/g, "").toLowerCase()
/** Two or more words (siteName, pho_name, page-path): specific enough to link across the project. */
const compoundField = (name: string) => /[a-z0-9][A-Z]|[A-Za-z0-9][_-][A-Za-z]/.test(name)
/** The object a field belongs to, as its variable or class is named: `$photoAlbum` → photoalbum, `Post` → post. */
const ownerHint = (recv: string) => recv.replace(/^.*(?:->|::|\\)/, "").replace(/[^A-Za-z0-9]/g, "").toLowerCase().replace(/(?:model|entity|obj|object|record|row|item|instance)$/, "") || null
/** Never HTML: identifiers, flags, counters, timestamps. */
const NON_TEXT_FIELD = /(?:id|ids|count|total|num|number|size|(?:created|updated|deleted|published|modified|expires?)at|date|time|timestamp|order|weight|priority|level|flag)$|^(?:is|has|can|should|display|include|show|enable|enabled|use|allow|hide|visible)/
/** Field names too generic to link a write in one model to a read in another, or never HTML. */
const GENERIC_FIELD = /^(?:id|uid|pk|key|type|status|state|count|page|limit|offset|order|sort|lang|locale|token|action|mode|format|password|hash|salt|created|updated|createdat|updatedat|deletedat|date|time|version|position|enabled|active|visible|data|value|values|options|params|config|attributes|item|items|result|response|request)$/
const MODEL_ARRAY_WRITE = /^(?:fill|forcefill|update|create|insert|save|updateorcreate|firstorcreate|firstornew|make|setattributes|setdata|setvalues|assign)$/
const KEYED_SET = /^(?:set|setvalue|setattribute|setfield|setdata|setparam|setmeta|setoption|setsetting|put)$/
/** Objects that hold values for one request, not records: config, session, cache, views, responses. */
const RUNTIME_HOLDER = /(?:config|conf|cfg|settings?|options?|prefs|session|cache|registry|container|view|template|tpl|smarty|twig|response|request|helper|context|ctx|params?|args?|env)$/i
/** Sources a visitor sets for their own request only. */
const OWN_REQUEST = /REQUEST_URI|PHP_SELF|PATH_INFO|QUERY_STRING|HTTP_HOST|SERVER_NAME|getCurrentUrl/i
/** ORM calls that save the array they are given. */
const PERSIST_ARRAY = /^(?:update|create|insert|save|updateorcreate|firstorcreate)$/
const KEYED_GET = /^(?:get|getvalue|getattribute|getfield|getdata|getparam|getmeta|getoption|getsetting)$/

export class Project {
  views = new Views()
  /** A view that is a PHP file itself: `$this->render('index', […])` in Yii, `$this->load->view('a/b', $data)`. */
  phpView(name: string, from: string): { file: string; content: string; ast: Node } | undefined {
    const plain = name.replace(/^.*::/, "").replace(/^[/.]+/, "").replace(/\.(?:php|phtml|ctp)$/, "")
    if (!/^[\w./-]{2,}$/.test(plain)) return undefined
    const base = posix.basename(plain), dotted = plain.replace(/\./g, "/")
    const ends = [plain, dotted].map((p) => p.toLowerCase())
    const fits = ["php", "phtml", "ctp", "html.php", "tpl.php"].flatMap((e) => this.byBase(`${base}.${e}`).concat(dotted === plain ? [] : this.byBase(`${posix.basename(dotted)}.${e}`)))
      .filter((f) => /(?:^|\/)(?:views?|templates?|themes?|tpl)\//i.test(f.file) && f.file !== from && ends.some((p) => `/${f.file.toLowerCase()}`.replace(/(?:\.html|\.tpl)?\.\w+$/, "").endsWith(`/${p}`)))
    if (plain.includes("/") || dotted !== plain) return fits.length === 1 ? fits[0] : undefined
    // A bare name is a file in the folder of the controller that asks for it: PostController → views/post/index.php.
    const own = posix.basename(from).replace(/(?:Controller)?\.php$/i, "").replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase()
    const near = fits.filter((f) => posix.basename(posix.dirname(f.file)).toLowerCase().replace(/_/g, "-") === own || posix.basename(posix.dirname(f.file)).toLowerCase() === own.replace(/-/g, ""))
    return near.length === 1 ? near[0] : undefined
  }
  /** Request data written to a table: table → the facts that reached the INSERT/UPDATE (pass 1). */
  readonly storedWrites = new Map<string, Fact[]>()
  /** Seeded for pass 2: reading these tables yields what pass 1 saw written into them. */
  storedSources?: Map<string, Fact[]>
  /** `$this->name` inside a method stands for the property of whatever object the method is called on: a parameter numbered from 1000. */
  private fieldIds = new Map<string, number>()
  private fieldNames: string[] = []
  fieldParam(name: string): number {
    const k = name.toLowerCase()
    let id = this.fieldIds.get(k)
    if (id === undefined) { id = 1000 + this.fieldNames.length; this.fieldIds.set(k, id); this.fieldNames.push(k) }
    return id
  }
  fieldName(id: number): string { return this.fieldNames[id - 1000] ?? "" }
  /** Closures being analysed right now: one that calls itself is not entered twice. */
  readonly running = new Set<object>()
  private fns = new Map<string, FnDef[]>()
  private methods = new Map<string, FnDef[]>()
  readonly findings: Finding[] = []
  private reported = new Map<string, number>()
  private files: { file: string; content: string; ast: Node }[] = []
  private byPath = new Map<string, { file: string; content: string; ast: Node }>()
  private sessionKeys = new Map<string, { src: string; safe: Set<SafeKind>; weak: boolean; file: string; line: number }>()

  private constants = new Map<string, Fact>()
  private fields = new Map<string, Fact>()

  /** define('NAME', <request data>) anywhere in the project. */
  taintConstant(name: string, f: Fact) {
    if (this.constants.has(name)) return
    this.constants.set(name, f)
    this.learned(`c:${name}`)
  }

  private defineSites = new Map<string, number>()

  /** A constant is request data project-wide only when it is defined in exactly one place. */
  constant(name: string): Fact | undefined {
    const f = this.constants.get(name)
    if (!f) { this.missed.add(`c:${name}`); return undefined }
    let n = this.defineSites.get(name)
    if (n === undefined) {
      const re = new RegExp(`\\bdefine\\s*\\(\\s*['"]${name.replace(/[^\w]/g, "")}['"]`, "g")
      n = this.files.reduce((sum, f) => sum + (f.content.match(re)?.length ?? 0), 0)
      this.defineSites.set(name, n)
    }
    return n === 1 ? f : undefined
  }

  /** `$this->p = <request data>` / `self::$p = ...` in any method of the class. */
  taintField(cls: string, prop: string, f: Fact) {
    const key = `${cls}::${prop}`
    if (this.fields.has(key)) return
    this.fields.set(key, f)
    this.learned(`f:${key}`)
  }

  field(cls: string, prop: string): Fact | undefined {
    const key = `${cls}::${prop}`, f = this.fields.get(key)
    if (!f) this.missed.add(`f:${key}`)
    return f
  }

  /** Looked up while nothing was known about it. */
  private missed = new Set<string>()
  /** Something looked up earlier has since been learned: whoever asked has to ask again. */
  private stale = false
  private learned(key: string) { if (this.missed.has(key)) this.stale = true }

  /** Start from what another run over the same files put into the session, constants and fields. */
  startFrom(other: Project) {
    this.sessionKeys = new Map(other.sessionKeys)
    this.constants = new Map(other.constants)
    this.fields = new Map(other.fields)
  }

  taintSession(key: string, f: Fact, file: string, line: number) {
    if (this.sessionKeys.has(key)) return
    this.sessionKeys.set(key, { src: f.src!, safe: f.safe, weak: f.weak, file, line })
    this.learned(`s:${key}`)
  }

  session(key: string) {
    const s = this.sessionKeys.get(key)
    if (!s) this.missed.add(`s:${key}`)
    return s
  }

  /** Project files an include target can name (literal parts, wildcard elsewhere). */
  resolveInclude(from: string, target: Node): { file: string; content: string; ast: Node }[] {
    const dir = posix.dirname(from)
    const parts: (string | null)[] = []
    const walk = (n: Node) => {
      if (!n) return parts.push(null)
      if (n.kind === "string") parts.push(String(n.value))
      else if (n.kind === "bin" && n.type === ".") { walk(n.left); walk(n.right) }
      else if (n.kind === "encapsed") for (const p of n.value ?? []) walk(p.expression ?? p)
      else if (n.kind === "magic" && /__DIR__/i.test(String(n.value ?? n.raw))) parts.push(`${dir}/`)
      else if (n.kind === "call" && lower(nameOf(n.what)) === "dirname" && n.arguments?.[0]?.kind === "magic") parts.push(`${dir}/`)
      else if (n.kind === "parenthesis") walk(n.inner)
      else parts.push(null)
    }
    walk(target)
    const lits = parts.filter((p): p is string => p !== null).join("")
    if (lits.replace(/[./\\]/g, "").length < 3) return []
    // Fully literal: resolve against the including file's directory, then the root.
    if (parts.every((p) => p !== null)) {
      const raw = parts.join("").replace(/\\/g, "/")
      for (const c of [posix.normalize(raw.startsWith("/") ? raw.slice(1) : posix.join(dir, raw)), posix.normalize(raw.replace(/^\.?\//, ""))]) {
        const hit = this.byPath.get(c)
        if (hit) return [hit]
      }
      const tail = raw.replace(/^(?:\.\.?\/)+/, "")
      return this.cachedInclude(`tail:${tail}`, () => {
        const hits = this.byBase(tail).filter((f) => f.file === tail || f.file.endsWith(`/${tail}`))
        return hits.length === 1 ? hits : []
      })
    }
    const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const source = `(?:^|/)${parts.map((p) => (p === null ? "[^]*" : esc(p.replace(/\\/g, "/").replace(/^(?:\.\.?\/)+/, "")))).join("")}$`
    // Every page of a large app includes the same files (DOL_DOCUMENT_ROOT.'/core/…'): match each pattern once.
    return this.cachedInclude(`re:${source}`, () => {
      const re = new RegExp(source)
      const last = parts.at(-1)
      // A literal file name at the end narrows the files to try to those with that name.
      const name = last != null && /[^/]\.\w+$/.test(last) ? posix.basename(last.replace(/\\/g, "/")) : null
      const hits = (name ? this.byBase(name) : [...this.byPath.values()]).filter((f) => re.test(f.file))
      return hits.length >= 1 && hits.length <= 6 ? hits : []
    })
  }

  private includeCache = new Map<string, { file: string; content: string; ast: Node }[]>()
  /** Files that answer with JSON or another non-HTML type, tested once per file. */
  readonly jsonFiles = new Map<string, boolean>()
  private baseIndex: Map<string, { file: string; content: string; ast: Node }[]> | null = null

  private cachedInclude(key: string, run: () => { file: string; content: string; ast: Node }[]) {
    let hit = this.includeCache.get(key)
    if (!hit) this.includeCache.set(key, (hit = run()))
    return hit
  }

  /** Project files whose name is the last segment of `path`. */
  private byBase(path: string) {
    if (!this.baseIndex) {
      this.baseIndex = new Map()
      for (const f of this.byPath.values()) {
        const b = posix.basename(f.file)
        const list = this.baseIndex.get(b) ?? []
        list.push(f)
        this.baseIndex.set(b, list)
      }
    }
    return this.baseIndex.get(posix.basename(path)) ?? []
  }

  add(file: string, content: string, parsed?: Node): boolean {
    const ast = parsed ?? parsePhp(content, file)
    if (!ast) return false
    this.files.push({ file, content, ast })
    this.byPath.set(file, { file, content, ast })
    this.baseIndex = null
    this.defsByFile = null
    this.byClass = null
    this.includeCache.clear()
    this.index(ast, file, content, "")
    return true
  }

  private index(node: Node, file: string, content: string, cls: string) {
    if (!node || typeof node !== "object") return
    if (Array.isArray(node)) {
      for (const c of node) this.index(c, file, content, cls)
      return
    }
    if (node.kind === "class" || node.kind === "trait" || node.kind === "interface") this.addClass(node)
    if (node.kind === "function") {
      const def: FnDef = { node, cls: "", file, content, params: (node.arguments ?? []).map((p: Node) => lower(p.name)) }
      const key = lower(node.name)
      this.fns.set(key, [...(this.fns.get(key) ?? []), def])
    } else if (node.kind === "method") {
      const def: FnDef = { node, cls, file, content, params: (node.arguments ?? []).map((p: Node) => lower(p.name)) }
      const key = lower(node.name)
      this.methods.set(key, [...(this.methods.get(key) ?? []), def])
    }
    for (const k of ["children", "body"]) {
      const c = node[k]
      if (c && typeof c === "object") this.index(c, file, content, node.kind === "class" || node.kind === "trait" ? lower(node.name) : cls)
    }
  }

  private classes = new Map<string, ClassInfo[]>()

  private addClass(n: Node) {
    const name = lower(n.name)
    if (!name) return
    const info: ClassInfo = { name, parent: shortName(n.extends && !Array.isArray(n.extends) ? n.extends.name : ""), uses: [], implements: (n.implements ?? []).map((i: Node) => shortName(i?.name)), props: new Map() }
    const typeOf = (t: Node): string => (t?.kind === "name" || t?.kind === "typereference" ? shortName(t.name) : "")
    const made = new Map<string, string>()
    for (const m of n.body ?? []) {
      if (m?.kind === "traituse") for (const t of m.traits ?? []) info.uses.push(shortName(t?.name))
      if (m?.kind === "propertystatement") for (const p of m.properties ?? []) {
        const doc = /@var\s+\\?([\w\\]+)/.exec((m.leadingComments ?? p.leadingComments ?? []).map((c: Node) => c.value).join(" "))?.[1]
        const t = typeOf(p.type) || shortName(doc ?? "")
        if (t) info.props.set(lower(p.name?.name ?? p.name), t)
      }
      if (m?.kind !== "method") continue
      const params = new Map<string, string>()
      for (const a of m.arguments ?? []) {
        const t = typeOf(a.type), pn = lower(a.name?.name ?? a.name)
        if (!t) continue
        params.set(pn, t)
        // Constructor promotion: `__construct(private Mailer $mailer)`.
        if (a.flags) made.set(pn, t)
      }
      for (const st of m.body?.children ?? []) {
        const e = st?.kind === "expressionstatement" ? st.expression : null
        if (e?.kind !== "assign" || e.left?.kind !== "propertylookup" || e.left.what?.name !== "this") continue
        const t = e.right?.kind === "new" ? shortName(e.right.what?.name) : e.right?.kind === "variable" ? params.get(lower(e.right.name)) : ""
        if (t) made.set(lower(nameOf(e.left.offset)), t)
      }
    }
    for (const [k, t] of made) if (!info.props.has(k)) info.props.set(k, t)
    this.classes.set(name, [...(this.classes.get(name) ?? []), info])
  }

  /** One class of that name, or null: two classes sharing a short name are not told apart. */
  classInfo(name: string): ClassInfo | null {
    const l = this.classes.get(name)
    return l?.length === 1 ? l[0] : null
  }

  propType(cls: string, prop: string, hops = 0): string {
    const c = this.classInfo(cls)
    if (!c || hops > 6) return ""
    return c.props.get(prop) ?? [...c.uses, c.parent].filter(Boolean).map((p) => this.propType(p, prop, hops + 1)).find(Boolean) ?? ""
  }

  private implementors: Map<string, string[]> | null = null

  private byClass: Map<string, FnDef[]> | null = null
  private ownMethods(cls: string, method: string): FnDef[] {
    if (!this.byClass) {
      this.byClass = new Map()
      for (const [m, defs] of this.methods) for (const d of defs) {
        if (!d.node.body) continue
        const k = `${d.cls}::${m}`, l = this.byClass.get(k)
        if (l) l.push(d)
        else this.byClass.set(k, [d])
      }
    }
    return this.byClass.get(`${cls}::${method}`) ?? []
  }

  /** `method` of `cls`: its own, its traits', its parents'; for an interface, its only implementation. */
  methodOf(cls: string, method: string, hops = 0): FnDef | null {
    if (!cls || hops > 6) return null
    const own = this.ownMethods(cls, method)
    if (own.length === 1) return own[0].node.body ? own[0] : this.implementation(cls, method) ?? own[0]
    const c = this.classInfo(cls)
    if (!c || own.length) return null
    for (const p of [...c.uses, c.parent]) {
      const m = p ? this.methodOf(p, method, hops + 1) : null
      if (m) return m
    }
    if (!this.implementors) {
      this.implementors = new Map()
      for (const l of this.classes.values()) for (const i of l) for (const f of i.implements) this.implementors.set(f, [...(this.implementors.get(f) ?? []), i.name])
    }
    const impl = this.implementors.get(cls)
    return impl?.length === 1 ? this.methodOf(impl[0], method, hops + 1) : null
  }

  /** An abstract method's body, when only one class below has it. */
  private implementation(cls: string, method: string): FnDef | undefined {
    if (!this.below) {
      this.below = new Map()
      for (const l of this.classes.values()) for (const i of l) if (i.parent) this.below.set(lower(i.parent), [...(this.below.get(lower(i.parent)) ?? []), i.name])
    }
    const found = (this.below.get(lower(cls)) ?? []).flatMap((c) => this.ownMethods(c, method)).filter((d) => d.node.body)
    return found.length === 1 ? found[0] : undefined
  }
  private below?: Map<string, string[]>

  /** `$page = $_GET['p']` anywhere: the only names worth following through `global $page`. */
  private fed?: Set<string>
  fedGlobal(name: string): boolean {
    if (!this.fed) {
      this.fed = new Set()
      for (const { content } of this.files) if (/\$_(?:GET|POST|REQUEST|COOKIE)\b/.test(content) || content.includes("filter_input("))
        for (const m of content.matchAll(/^[ \t]*(?:\$GLOBALS\[['"](\w+)['"]\]|\$(\w+))\s*\.?=[^;\n=][^;\n]{0,200}(?:\$_(?:GET|POST|REQUEST|COOKIE)\b|filter_input\()/gm)) this.fed.add((m[1] ?? m[2]).toLowerCase())
    }
    return this.fed.has(name)
  }

  /** Closures given to a router, with what it passes to each parameter. */
  readonly routeClosures = new Map<Node, Value[]>()

  /** Route::get('/a/{x}', function ($x) …), $app->get('/a/{x}', function ($request, $response, $args) …), $worker->onMessage = function ($connection, $data) …. */
  private markClosures() {
    for (const { file, content, ast } of this.files) {
      if (!/Route::|\$(?:app|router|r|group|route|f3|fw)->|onMessage|Flight::route/.test(content)) continue
      const stack: Node[] = [ast]
      while (stack.length) {
        const n = stack.pop()
        if (!n || typeof n !== "object") continue
        if (Array.isArray(n)) { stack.push(...n); continue }
        const fact = (at: Node, src: string, segment = false): Value => [{ src, safe: new Set<SafeKind>(segment ? ["file", "include"] : []), steps: [{ line: Number(at.loc?.start?.line ?? 0), text: src, file }], weak: false }]
        const named = (p: Node) => lower(String(p?.name?.name ?? p?.name ?? ""))
        const isFn = (x: Node) => x?.kind === "closure" || x?.kind === "arrowfunc"
        if (n.kind === "call" && /^(?:staticlookup|propertylookup)$/.test(n.what?.kind) && /^(?:get|post|put|patch|delete|any|match|map)$/i.test(nameOf(n.what.offset)) && (/^(?:\\?Route|\$(?:app|router|r|group|route))$/.test(exprText(n.what.what)) || /^Route::/.test(exprText(n.what.what)))) {
          const args: Node[] = n.arguments ?? [], cb = args.find(isFn), uri = args.map((a) => literalText(a)).find((t) => t.includes("{") || t.startsWith("/")) ?? ""
          if (cb) {
            const holes = [...uri.matchAll(/\{(\w+)(\?)?(?::([^}]*))?\}/g)].filter((m) => !/^(?:\\d|\[0-9\])/.test(m[3] ?? "")).map((m) => m[1].toLowerCase())
            const slim = (cb.arguments ?? []).length >= 3 && /req/.test(named(cb.arguments[0]))
            this.routeClosures.set(cb, (cb.arguments ?? []).map((p: Node, i: number): Value => {
              const name = named(p), type = shortName(String(p?.type?.name ?? ""))
              if (/^(?:int|float|bool)$/i.test(String(p?.type?.name ?? p?.type?.raw ?? ""))) return []
              if (slim && i === 2) return holes.length ? fact(p, "route arguments", true) : []
              if (holes.includes(name)) return /(?:^|_)id$/.test(name) ? [] : fact(p, `route {${name}}`, true)
              return /^(?:request|serverrequestinterface)$/.test(type) && !/^(?:request|req)$/.test(name) ? fact(p, `request ($${name})`) : []
            }))
          }
        }
        // Fat-Free: $f3->route('GET /a/@s', function ($f3, $params) …). Flight::route('/a/@s', function ($s) …).
        if (n.kind === "call" && /^(?:staticlookup|propertylookup)$/.test(n.what?.kind) && lower(nameOf(n.what.offset)) === "route" && /^(?:\\?Flight|\$(?:f3|fw))$/.test(exprText(n.what.what))) {
          const cb = (n.arguments ?? []).find(isFn), uri = literalText(n.arguments?.[0])
          if (cb && uri.includes("@")) this.routeClosures.set(cb, (cb.arguments ?? []).map((p: Node, i: number): Value => (/Flight$/.test(exprText(n.what.what)) ? !new RegExp(`@${named(p)}:(?:\\\\d|\\[0-9)`, "i").test(uri) : i === 1) ? fact(p, "route arguments", true) : []))
        }
        if (n.kind === "assign" && /^onMessage$/.test(nameOf(n.left?.offset)) && isFn(n.right)) this.routeClosures.set(n.right, [[], fact(n.right, "message")])
        for (const k of Object.keys(n)) if (k !== "loc" && n[k] && typeof n[k] === "object") stack.push(n[k])
      }
    }
  }

  /** Marks add_shortcode callbacks so their attributes count as (author-level) input. */
  private markShortcodes() {
    for (const { file, content, ast } of this.files) {
      if (!content.includes("add_shortcode") && !content.includes("register_rest_route")) continue
      const stack: Node[] = [ast]
      while (stack.length) {
        const n = stack.pop()
        if (!n || typeof n !== "object") continue
        if (Array.isArray(n)) { stack.push(...n); continue }
        if (n.kind === "call" && n.what?.kind === "name" && lower(n.what.name) === "add_shortcode") {
          for (const h of this.resolveCallback(n.arguments?.[1], file)) {
            for (const defs of [...this.fns.values(), ...this.methods.values()]) for (const d of defs) if (d.node === h.node) d.shortcode = true
          }
        }
        if (n.kind === "call" && n.what?.kind === "name" && lower(n.what.name) === "register_rest_route") {
          const opts = n.arguments?.[2]
          const routes: Node[] = opts?.kind === "array" && opts.items?.[0]?.kind === "entry" && opts.items[0].key == null ? opts.items.map((i: Node) => i.value) : [opts]
          for (const r of routes) {
            const cb = r?.kind === "array" ? r.items?.find((i: Node) => i?.kind === "entry" && i.key?.kind === "string" && i.key.value === "callback")?.value : null
            for (const h of this.resolveCallback(cb, file)) {
              for (const defs of [...this.fns.values(), ...this.methods.values()]) for (const d of defs) if (d.node === h.node) d.rest = true
            }
          }
        }
        for (const k of Object.keys(n)) if (k !== "loc" && n[k] && typeof n[k] === "object") stack.push(n[k])
      }
    }
  }

  private markRoutes() {
    const withRoutes = new Map<string, boolean>()
    const action = (d: FnDef) => ({
      params: d.params, content: d.content, cls: d.cls, start: Number(d.node.loc?.start?.offset ?? 0),
      text: d.params.map((_, i) => i).filter((i) => { const t = d.node.arguments?.[i]?.type; return !t || /^string$/i.test(String(t.name ?? t.raw ?? "")) }),
    })
    for (const defs of this.methods.values()) for (const d of defs) {
      if (!d.params.length) continue
      let routed = withRoutes.get(d.file)
      if (routed === undefined) withRoutes.set(d.file, (routed = /Route\s*\(|MapQueryParameter/.test(d.content)))
      if (!routed) continue
      const found = annotatedParams(action(d))
      if (found.size) d.route = found
    }
    for (const defs of this.methods.values()) for (const d of defs) {
      const name = nameOf(d.node.name)
      // Yii: actionShow($id) reads its parameters from the query string.
      if (/^action[A-Z]/.test(name) && /\b(?:yii|craft)\\/.test(d.content) && !/\b(?:yii|craft)\\console\\Controller\b/.test(d.content) && /\bextends\s+\\?[\w\\]*Controller\b/.test(d.content))
        for (const i of action(d).text) (d.route ??= new Map()).set(i, { name: d.params[i], path: true })
      const whole = controllerArgs(name, String(d.node.visibility ?? ""), d.content)
      if (whole !== null && !d.route) for (const i of action(d).text) (d.route ??= new Map()).set(i, { name: d.params[i], path: whole })
      // Laravel's validation rule: the value under check is still raw input.
      if (/^(?:validate|passes)$/.test(name) && d.params.length >= 2 && /Contracts\\Validation\\(?:ValidationRule|InvokableRule|Rule)\b/.test(d.content) && /\bimplements\b[^{]*Rule\b/.test(d.content))
        (d.route ??= new Map()).set(1, { name: d.params[1], path: true })
    }
    for (const f of this.files) for (const route of laravelRoutes(f.content)) {
      for (const d of this.methods.get(route.method) ?? []) {
        if (d.cls !== route.cls) continue
        for (const [i, v] of laravelParams(action(d), route.uri, route.rules)) (d.route ??= new Map()).set(i, v)
      }
    }
  }

  run() {
    this.markShortcodes()
    this.markRoutes()
    this.markClosures()
    // Request data stored in the session, a constant or an object field is read back
    // elsewhere: run again when something was read before it was stored (at most three passes).
    for (let i = 0; i < 3 && (!i || this.stale); i++) {
      this.stale = false
      this.missed.clear()
      if (i) for (const defs of [...this.fns.values(), ...this.methods.values()]) for (const d of defs) d.summary = undefined
      this.pass()
    }
  }

  /** Files the analysis gave up on (too deep / malformed). */
  readonly failed = new Set<string>()

  /** Included files already run in this pass, by file and the data in scope: what they wrote, or null if they exit. */
  readonly factIds = new FactIds()
  private readsOf = new Map<string, ReturnType<typeof namesRead>>()
  private allReads = new Map<string, Set<string> | null>()
  /** The variables that running `file` can look at, in it or in what it includes. */
  reads(file: string): Set<string> | null {
    const known = this.allReads.get(file)
    if (known !== undefined) return known
    let out: Set<string> | null = new Set<string>()
    const seen = new Set([file]), todo = [file]
    while (todo.length && out) {
      const at = todo.pop()!
      let own = this.readsOf.get(at)
      if (own === undefined) this.readsOf.set(at, (own = namesRead(this.byPath.get(at)?.ast)))
      if (!own) { out = null; break }
      for (const x of own.names) out.add(x)
      for (const t of own.targets) for (const h of this.resolveInclude(at, t)) if (!seen.has(h.file)) { seen.add(h.file); todo.push(h.file) }
    }
    this.allReads.set(file, out)
    return out
  }
  readonly includeRuns = new Map<string, Map<string, Value | undefined> | null>()

  private pass() {
    this.includeRuns.clear()
    for (const { file, content, ast } of this.files) {
      try {
        const ctx = new Ctx(this, file, content, null)
        ctx.block(ast.children ?? [], new EnvMap())
      } catch {
        this.failed.add(file)
      }
    }
    // Function bodies run with request data in their parameters only via callers;
    // still analyse each body once for request data it reads itself.
    for (const defs of [...this.fns.values(), ...this.methods.values()]) {
      for (const d of defs) {
        try {
          this.summary(d)
        } catch {
          d.busy = false
          d.summary = { returns: [], sinks: [] }
          this.failed.add(d.file)
        }
      }
    }
  }

  report(f: Finding) {
    const key = `${f.kind}|${f.file}|${f.line}`
    const at = this.reported.get(key)
    if (at !== undefined) {
      const kept = this.findings[at]
      // Keep the strongest evidence for a place: a direct request flow beats a header/cookie one.
      if (kept.vetted && !f.vetted || kept.weak && !f.weak && !f.vetted) { this.findings[at] = { ...f, alt: kept.alt }; return }
      // Other origins into the same sink are separate places to fix (DVWA's low/medium/high.php).
      if ((kept.alt?.length ?? 0) >= MAX_ALT) return
      const seen = [kept, ...(kept.alt ?? [])].map(originOf)
      if (seen.includes(originOf(f))) return
      // A request that reaches the sink by itself is shown before one that has to pass through the session.
      const viaSession = (x: Finding) => x.steps.some((st) => /\$_SESSION\b/.test(st.text))
      if (viaSession(kept) && !viaSession(f) && !f.weak) this.findings[at] = { ...f, alt: [{ ...kept, alt: undefined }, ...(kept.alt ?? [])] }
      else kept.alt = [...(kept.alt ?? []), { ...f, alt: undefined }]
      return
    }
    this.reported.set(key, this.findings.length)
    this.findings.push(f)
  }

  /** Texts of constants found project-wide ("" when there is none, or more than one). */
  readonly patterns = new Map<string, string>()
  /** What a function's yes proves about its parameters, see `vouches`. */
  readonly vouched = new Map<Node, string[]>()

  allFiles() {
    return this.files
  }

  /** Every project function/method, for reachability. */
  allDefs(): FnDef[] {
    return [...this.fns.values(), ...this.methods.values()].flat()
  }

  private defsByFile: Map<string, FnDef[]> | null = null
  /** The innermost function or method containing file:line. */
  defAt(file: string, line: number): FnDef | null {
    let best: FnDef | null = null
    if (!this.defsByFile) {
      this.defsByFile = new Map()
      for (const d of this.allDefs()) {
        const l = this.defsByFile.get(d.file)
        if (l) l.push(d)
        else this.defsByFile.set(d.file, [d])
      }
    }
    for (const d of this.defsByFile.get(file) ?? []) {
      const a = d.node?.loc?.start?.line ?? 0, b = d.node?.loc?.end?.line ?? 0
      if (line >= a && line <= b && (!best || a >= (best.node.loc.start.line ?? 0))) best = d
    }
    return best
  }

  lookupDef(name: string, method: boolean): FnDef | null {
    return this.lookup(name, method)
  }

  /** Handlers named by a hook callback: 'fn', 'Cls::m', [$this, 'm'], [Cls::class, 'm'], closures. */
  resolveCallback(cb: Node, file: string): { node: Node; file: string; content: string; label: string }[] {
    if (!cb) return []
    const at = this.byPath.get(file)
    if (cb.kind === "closure" || cb.kind === "arrowfunc") return at ? [{ node: cb, file, content: at.content, label: "closure" }] : []
    const pick = (defs: FnDef[] | undefined, cls: string, label: string) => {
      if (!defs?.length) return []
      let chosen = defs.length === 1 ? defs : defs.filter((d) => cls && d.cls === cls)
      if (!chosen.length) chosen = defs.filter((d) => d.file === file)
      return chosen.map((d) => ({ node: d.node, file: d.file, content: d.content, label }))
    }
    if (cb.kind === "string") {
      const v = String(cb.value)
      if (v.includes("::")) {
        const [c, m] = v.split("::")
        return pick(this.methods.get(m.toLowerCase()), c.split("\\").pop()!.toLowerCase(), v)
      }
      return pick(this.fns.get(v.toLowerCase().replace(/^\\/, "")), "", v)
    }
    if (cb.kind === "array" && cb.items?.length === 2) {
      const [o, m] = cb.items.map((i: Node) => (i?.kind === "entry" ? i.value : i))
      if (m?.kind !== "string") return []
      const cls = o?.kind === "string" ? String(o.value) : o?.kind === "staticlookup" ? String(o.what?.name ?? "") : o?.kind === "new" ? String(o.what?.name ?? "") : ""
      return pick(this.methods.get(String(m.value).toLowerCase()), cls.split("\\").pop()!.toLowerCase(), `${cls || exprText(o)}::${m.value}`)
    }
    return []
  }

  /** Callee for a plain function call or a method call by name; null when unknown or ambiguous. */
  lookup(name: string, method: boolean): FnDef | null {
    const defs = (method ? this.methods : this.fns).get(name)
    if (!defs) return null
    // One body behind an interface or an abstract class.
    const real = defs.length > 1 ? defs.filter((d) => d.node.body) : defs
    return real.length === 1 ? real[0] : null
  }

  /** The array literal a method returns (`rules()` of a form request). */
  returnedArray(cls: string, method: string): Node | null {
    const d = cls ? this.methodOf(cls, method) : null
    const ret = (d?.node.body?.children ?? []).filter((c: Node) => c?.kind === "return")
    const of = (e: Node): Node | null => {
      if (e?.kind === "array") return e
      // `$rules = [ … ]; return $rules`
      if (e?.kind === "variable") {
        const set = (d!.node.body.children ?? []).map((c: Node) => c?.kind === "expressionstatement" ? c.expression : null).filter((x: Node) => x?.kind === "assign" && x.left?.kind === "variable" && x.left.name === e.name)
        return set.length === 1 && set[0].operator === "=" && set[0].right?.kind === "array" ? set[0].right : null
      }
      return null
    }
    // `array_merge([ … ], $this->commonRules())`: the ones written here; the rest are not known, so nothing is said of them.
    const e = ret?.length === 1 ? ret[0].expr : null
    const first = e?.kind === "call" && lower(nameOf(e.what)) === "array_merge" ? of(e.arguments?.[0]) : null
    return e ? first ? { ...first, partial: true } : of(e) : null
  }

  summary(def: FnDef): Summary | null {
    if (def.summary) return def.summary
    if (def.busy) return null
    def.busy = true
    const ctx = new Ctx(this, def.file, def.content, { returns: [], sinks: [] })
    ctx.cls = def.cls
    const env: Env = new EnvMap()
    def.params.forEach((p, i) => {
      const t = def.node.arguments?.[i]?.type
      if (t?.kind === "name") ctx.varTypes.set(p, shortName(t.name))
      // A scalar type declaration (int $id, ?float $x, bool $f) converts or rejects anything else.
      const typed = def.node.arguments?.[i]?.type
      const scalar = /^(?:int|float|bool|false|true)$/i.test(String(typed?.name ?? typed?.raw ?? ""))
      if (def.node.arguments?.[i]?.byref) ctx.refs.set(p, i)
      const param: Fact = { param: i, safe: new Set(scalar ? ALL_SAFE : []), steps: [{ line: lineOf(def.node), text: `$${p}`, file: def.file }], weak: false }
      const author: Fact[] = def.shortcode && i < 2 ? [{ src: `shortcode ${i ? "content" : "attributes"} ($${p})`, safe: new Set(), steps: [{ line: lineOf(def.node), text: `$${p}`, file: def.file }], weak: true }]
        : (def.rest && i === 0) || (t?.kind === "name" && (shortName(t.name) === "wp_rest_request" || (/^(?:request|serverrequestinterface)$/.test(shortName(t.name)) && !/^(?:request|req)$/.test(p) && /Illuminate\\Http|Symfony\\Component\\HttpFoundation|Psr\\Http/.test(def.content)))) ? [{ src: `REST request ($${p})`, safe: new Set(), steps: [{ line: lineOf(def.node), text: `$${p}`, file: def.file }], weak: false }] : []
      const url = scalar ? undefined : def.route?.get(i)
      // One URL segment holds no slash: a path built from it stays in its folder.
      const routed: Fact[] = url ? [{ src: `route {${url.name}}`, safe: new Set<SafeKind>(url.path ? [] : ["file", "include"]), steps: [{ line: lineOf(def.node), text: `$${p}`, file: def.file }], weak: false }] : []
      env.set(p, [param, ...author, ...routed])
      // __construct(private string $name)
      if (def.node.arguments?.[i]?.flags > 0) env.set(`$this->${p}`, [param])
    })
    const end = ctx.block(def.node.body?.children ?? (def.node.body ? [def.node.body] : []), env)
    ctx.saveEnd(end)
    // `function id(): int` converts what it returns, or fails.
    if (/^(?:int|float|bool|false|true|void)$/i.test(String(def.node.type?.name ?? def.node.type?.raw ?? ""))) ctx.summary!.returns = []
    def.summary = { returns: ctx.summary!.returns, sinks: distinctUses(ctx.summary!.sinks), refs: ctx.summary!.refs, sets: ctx.summary!.sets, fluent: ctx.summary!.fluent, throws: ctx.thrown, never: !end && !ctx.returned }
    def.busy = false
    return def.summary
  }
}

class Ctx {
  /** Set when the file declares a JSON/non-HTML response: echo is not an HTML sink there. */
  private jsonResponse: boolean
  /** A capability or reset-key check ran earlier in this flow. */
  private guarded = false
  /** Class whose method is being analysed ("" outside classes). */
  cls = ""
  /** `$real = realpath($path)`: validating $real validates $path (canonical form of the same value). */
  private aliases = new Map<string, string>()
  /** `$p = parse_url($url)`: whose parts `$p` holds. */
  private urlParts = new Map<string, string>()
  /** Local variables holding an object of a known class. */
  varTypes = new Map<string, string>()
  /** Variables last assigned a string with a literal prefix. */
  private prefixedVars = new Map<string, boolean>()

  constructor(
    private project: Project,
    private file: string,
    private content: string,
    public summary: Summary | null,
    private includeDepth = 0,
    private including: Set<string> = new Set(),
  ) {
    // Once per file: a context is built for every call and include, and the test reads the whole file.
    let json = this.project.jsonFiles.get(file)
    if (json === undefined) {
      json = /content-type\s*:\s*(?:application\/(?:json|xml|octet-stream)|text\/(?:plain|csv|xml))/i.test(content) ||
        /->json\s*\(|wp_send_json|JsonResponse/.test(content)
      this.project.jsonFiles.set(file, json)
    }
    this.jsonResponse = json
  }

  /** Runs statements; returns the env after them, or null when every path exits. */
  block(nodes: Node[], env: Env): Env | null {
    let cur: Env | null = env
    for (const n of nodes) {
      if (!cur) return null
      cur = this.stmt(n, cur)
    }
    return cur
  }

  /** `<input value="<?php echo $x ?>">`: the page text right before an echo that opens its own PHP tag. */
  private markupBefore(n: Node): string {
    const at = n.loc?.start?.offset
    if (typeof at !== "number") return ""
    // The node of `<?= x ?>` starts at the tag itself, that of `<?php echo x ?>` after it.
    const own = /^<\?=/.test(this.content.slice(at, at + 3)) ? at : -1
    const text = this.content.slice(Math.max(0, at - 1500), own < 0 ? at : own)
    const open = own < 0 ? /<\?(?:php\s+|=)\s*(?:echo\b|print\b)?\s*$/.exec(text) : { index: text.length }
    if (!open) return ""
    // Code between pieces of markup stands for some text: `<div class="<?= $c ?>" id="` is still one tag.
    const page = text.slice(0, open.index).replace(/<\?(?:php\b|=)(?:(?!\?>)[\s\S])*\?>/g, (m) => (/^<\?=|\b(?:echo|print)\b/.test(m) ? "0" : ""))
    const from = page.lastIndexOf("?>")
    // An open block (`<?php if (…) { … echo`) is code, not markup.
    return /<\?(?:php\b|=)/.test(page.slice(from < 0 ? 0 : from)) ? "" : page.slice(from < 0 ? 0 : from + 2)
  }

  private body(n: Node, env: Env): Env | null {
    if (!n) return env
    if (n.kind === "block") return this.block(n.children ?? [], env)
    return this.stmt(n, env)
  }

  private stmt(n: Node, env: Env): Env | null {
    if (!n) return env
    switch (n.kind) {
      case "expressionstatement":
        this.expr(n.expression, env)
        // $this->validateUrl($url); — it throws, or it is fine: a check of theirs, a doubt.
        if (n.expression?.kind === "call" && VETS.test(nameOf(n.expression.what?.offset ?? n.expression.what))) {
          const k = keyOf(this.unwrap(n.expression.arguments?.[0]))
          if (k) env = this.validate(cloneEnv(env), [`vet:${k}`])
        }
        return this.exits(n.expression) || this.neverReturns(n.expression) ? null : env
      case "echo":
      case "print":
        for (const e of n.expressions ?? (n.expression ? [n.expression] : [])) this.sink("xss", placed(this.expr(e, env), this.markupBefore(n)), e, n, "echo")
        return env
      case "inline":
        return env
      case "block":
        return this.block(n.children ?? [], env)
      case "if":
        return this.ifStmt(n, env)
      case "switch": {
        this.expr(n.test, env)
        const arms: (Env | null)[] = []
        let fall: Env | null = null
        const left: Env[] = []
        this.jumps.push(left)
        for (const c of n.body?.children ?? []) {
          let start: Env = fall ? mergeEnvs([fall, env]) : cloneEnv(env)
          // case 'a': the value is that one, unless `default:` falls into it.
          const on = c.test && ["string", "number"].includes(c.test.kind) ? keyOf(this.unwrap(n.test)) : null
          const cases: Node[] = n.body.children
          if (on && !(fall && cases.slice(0, cases.indexOf(c)).some((x) => x.test == null))) start = this.validate(start, [on])
          fall = this.body(c.body, start)
          arms.push(fall)
        }
        this.jumps.pop()
        arms.push(...left)
        const hasDefault = (n.body?.children ?? []).some((c: Node) => c.test == null)
        const out = arms.filter((e): e is Env => !!e)
        if (!hasDefault) out.push(env)
        return out.length ? mergeEnvs(out) : null
      }
      case "match":
        this.expr(n, env)
        return env
      case "for":
      case "while":
      case "do": {
        for (const e of [n.init, n.test, n.increment].flat().filter(Boolean)) this.expr(e, env)
        if (n.test && !Array.isArray(n.test)) this.expr(n.test, env)
        return this.loop(n.body, cloneEnv(env))
      }
      case "foreach": {
        const src = this.expr(n.source, env)
        const cur = cloneEnv(env)
        const line = lineOf(n)
        // The keys of an array written here are ours; of a request array they are the client's.
        if (n.key) this.assignTo(n.key, this.isNumbered(n.source, n) ? [] : withStep(namesIn(src), { line, text: `foreach key`, file: this.file }), cur)
        if (n.value) this.assignTo(n.value, withStep(take(src, null), { line, text: `foreach value`, file: this.file }), cur)
        return this.loop(n.body, cur)
      }
      case "try": {
        const outer = this.thrown
        this.thrown = []
        const after = this.body(n.body, cloneEnv(env))
        let inside = this.thrown
        this.thrown = outer
        const arms: Env[] = after ? [after] : []
        for (const c of n.catches ?? []) {
          const start = mergeEnvs([env, after ?? env])
          const types: string[] = (c.what ?? []).map((t: Node) => lower(shortName(nameOf(t)) ?? ""))
          const fits = (f: Fact) => !f.exc || types.some((t) => t === f.exc || /^(?:exception|throwable|error)$/.test(t))
          const got = inside.filter(fits)
          inside = inside.filter((f) => !fits(f))
          if (typeof c.variable?.name === "string") start.set(c.variable.name.toLowerCase(), got.map((f) => ({ ...f, exc: undefined })))
          const e = this.body(c.body, start)
          if (e) arms.push(e)
        }
        if (inside.length) this.thrown = merge(this.thrown, inside)
        let out: Env | null = arms.length ? mergeEnvs(arms) : null
        if (n.always) out = this.body(n.always, out ?? cloneEnv(env))
        return out
      }
      case "return": {
        const v = n.expr ? this.expr(n.expr, env) : []
        this.saveRefs(env)
        this.returned = true
        if (this.summary && n.expr?.kind === "variable" && n.expr.name === "this") this.summary.fluent = true
        if (this.summary && v.length) this.summary.returns = merge(this.summary.returns, withStep(v, { line: lineOf(n), text: "return", file: this.file }))
        return null
      }
      case "throw":
        {
          let v = this.expr(n.what, env).filter((f) => f.at?.startsWith("->message"))
          if (!v.length && n.what?.kind === "new" && n.what.arguments?.length) v = put(this.expr(n.what.arguments[0], env), "->message")
          const exc = n.what?.kind === "new" ? lower(shortName(nameOf(n.what.what)) ?? "") : undefined
          if (v.length) this.thrown = merge(this.thrown, withStep(v, { line: lineOf(n), text: "throw", file: this.file }).map((f) => ({ ...f, exc })))
        }
        return null
      case "global":
      case "static":
        // global $page: what the script around the call put there, a parameter like any other.
        if (n.kind === "global" && this.summary) for (const item of n.items ?? []) {
          const name = typeof item?.name === "string" ? item.name.toLowerCase() : ""
          if (name && this.project.fedGlobal(name)) env.set(name, [{ param: this.project.fieldParam(`global ${name}`), safe: new Set(), steps: [this.step(item, `global $${name}`)], weak: false }])
        }
        for (const item of n.items ?? n.variables ?? []) if (item?.kind === "staticvariable" && item.defaultValue) this.assignTo(item.variable, this.expr(item.defaultValue, env), env)
        return env
      case "unset":
        for (const v of n.variables ?? []) if (v.kind === "variable" && typeof v.name === "string") env.delete(v.name.toLowerCase())
        return env
      case "function":
      case "class":
      case "interface":
      case "trait":
      case "enum":
      case "namespace":
        if (n.kind === "namespace") return this.block(n.children ?? [], env)
        return env
      case "declare":
        return this.block(n.children ?? [], env)
      case "label":
      case "goto":
      case "break":
      case "continue": {
        const to = this.jumps[this.jumps.length - Number(n.level?.value ?? 1)]
        if (!to) return env
        to.push(env)
        return null
      }
      case "noop":
      case "usegroup":
      case "constantstatement":
      case "classconstant":
        return env
      default:
        if (n.kind === "exit") {
          this.expr(n, env)
          return null
        }
        if (n.expression) this.expr(n.expression, env)
        return env
    }
  }

  /** A loop body, and once more only if the first round put something new into a variable:
   * nested loops would otherwise double the work at every level. */
  private loop(body: Node, start: Env): Env {
    let cur = start
    for (let i = 0; i < 2; i++) {
      const left: Env[] = []
      this.jumps.push(left)
      const after = this.body(body, cloneEnv(cur))
      this.jumps.pop()
      if (after) left.push(after)
      if (!left.length) return cur
      const joined = mergeEnvs([cur, ...left])
      if (!joined.differs(cur, sameFacts)) return cur
      cur = joined
    }
    return cur
  }

  /** `apiFail('…');`: a project function in which every path ends the script or throws. */
  private neverReturns(e: Node): boolean {
    if (e?.kind !== "call") return false
    const w = e.what
    // CodeIgniter's own two, unless the project has a function of that name.
    if (w?.kind === "name" && /^show_(?:404|error)$/.test(lower(nameOf(w))) && !this.project.lookup(lower(nameOf(w)), false)) return true
    const def = w?.kind === "name" ? this.project.lookup(lower(nameOf(w)).split("\\").pop()!, false)
      : w?.kind === "staticlookup" || w?.kind === "propertylookup" && w.what?.kind === "variable" && w.what.name === "this" ? this.project.methodOf(this.classOf(w.what), lower(nameOf(w.offset))) : null
    return !!def && !!this.project.summary(def)?.never
  }

  /** What holds where `break` and `continue` leave each open loop or `switch`, innermost last. */
  private jumps: Env[][] = []
  returned = false

  private exits(e: Node): boolean {
    return e?.kind === "exit" || e?.kind === "throw" || (e?.kind === "call" && ["die", "exit", "wp_die", "abort", "trigger_error"].includes(lower(nameOf(e.what))) && lower(nameOf(e.what)) !== "trigger_error")
  }

  private ifStmt(n: Node, env: Env): Env | null {
    this.expr(n.test, env)
    const { whenTrue, whenFalse } = this.guards(n.test)
    const thenEnv = this.validate(cloneEnv(env), whenTrue)
    const elseEnv = this.validate(cloneEnv(env), whenFalse)
    const cli = this.cliTest(n.test), was = this.cli
    this.cli = was || cli === "yes"
    const a = this.body(n.body, thenEnv)
    this.cli = was || cli === "no"
    const b = n.alternate ? this.body(n.alternate, elseEnv) : elseEnv
    this.cli = was || cli === "no" && !a
    if (!a && !b) return null
    if (!a) return b
    if (!b) return a
    return mergeEnvs([a, b])
  }

  /** The last thing a variable was given before here, as written. */
  private lastGiven(name: string, at: Node): string {
    const end = at.loc?.start?.offset ?? 0
    return [...this.content.slice(Math.max(0, end - 3000), end).matchAll(new RegExp(`\\$${name}\\s*=(?!=)\\s*([^;]{1,80})`, "g"))].pop()?.[1] ?? ""
  }

  /** `$words = explode(' ', $q)`, `array_values(…)`: its keys are 0, 1, 2. */
  private isNumbered(list: Node, at: Node): boolean {
    const text = list?.kind === "call" ? `${nameOf(list.what)}(` : list?.kind === "variable" && typeof list.name === "string" ? this.lastGiven(list.name, at) : ""
    const m = /^\\?(?:(array_slice|array_unique|array_filter|array_map)\s*\(\s*(?:['"]\w+['"]\s*,\s*)?)?\\?(?:explode|preg_split|str_split|mb_str_split|array_values|range|(\$\w+))\s*[(,)]/.exec(text)
    return !!m && (!m[2] || !!m[1] && list?.kind === "variable" && m[2] === `$${list.name}` && /^\\?(?:explode|preg_split|str_split|array_values)\s*\(/.test(this.firstGiven(m[2].slice(1), at)))
  }

  private firstGiven(name: string, at: Node): string {
    const end = at.loc?.start?.offset ?? 0
    return [...this.content.slice(Math.max(0, end - 3000), end).matchAll(new RegExp(`\\$${name}\\s*=(?!=)\\s*([^;]{1,80})`, "g"))].at(-2)?.[1] ?? ""
  }

  /** proc_open(['tar', '-xf', $x]): no shell reads it. */
  private isList(arg: Node, at: Node): boolean {
    return arg?.kind === "array" || arg?.kind === "variable" && typeof arg.name === "string" && /^(?:\[|\\?array(?:_merge|_map|_values|_filter)?\s*\()/.test(this.lastGiven(arg.name, at))
  }

  /** `$request->only([…])`, `array_merge($request->validated(), […])`, or a variable that was given one: columns by name. */
  private isColumns(arg: Node, at: Node): boolean {
    if (arg?.kind === "call") {
      if (/^(?:validated|safe|only|except|all)$/i.test(nameOf(arg.what?.offset))) return true
      return /^array_(?:merge|filter|intersect_key|diff_key)$/.test(lower(nameOf(arg.what)))
    }
    if (arg?.kind !== "variable" || typeof arg.name !== "string") return false
    const given = this.lastGiven(arg.name, at)
    return /^(?:\[|array\s*\(|array_(?:merge|filter|intersect_key|diff_key)\s*\(|(?:\$\w+|\$this->request|request\(\))->(?:validated|validate|safe|only|except|all)\s*\()/.test(given)
  }

  /** Does this function call what its i-th parameter names, and hand every value to it? */
  private callsParam(def: FnDef, i: number): boolean {
    const p = def.params?.[i]
    if (!p) return false
    const body = JSON.stringify(def.node?.body ?? null, (k, v) => (k === "loc" ? undefined : v))
    const v = `"kind":"variable","name":"${String(p)}"`
    return body.length < 20_000 && (body.includes(`"kind":"call","what":{${v}`) || new RegExp(`"name":"(?:array_map|call_user_func)"[^\\]]{0,80}"arguments":\\[\\{${v}`).test(body))
  }

  /** The callback of array_filter() lets through only what a check of ours pins: numbers, members of a list. */
  private filtersAll(cb: Node): boolean {
    if (cb?.kind === "string") return VALIDATORS.has(String(cb.value).toLowerCase())
    if (cb?.kind !== "closure" && cb?.kind !== "arrowfunc") return false
    const p = cb.arguments?.[0]?.name, name = String(p?.name ?? p ?? "").toLowerCase()
    const only = cb.kind === "arrowfunc" ? cb.body : cb.body?.children?.length === 1 && cb.body.children[0].kind === "return" ? cb.body.children[0].expr : null
    // `check($e) ? true : false`
    const test = only?.kind === "retif" && only.trueExpr?.kind === "boolean" && only.trueExpr.value && only.falseExpr?.kind === "boolean" && !only.falseExpr.value ? only.test : only
    return !!name && !!test && this.guards(test).whenTrue.includes(name)
  }

  /** What `str_starts_with($x, 'start')` proves about $x. */
  private startPin(args: Node[], at: Node): string | null {
    const named = (k: string) => args.find((a) => a?.kind === "namedargument" && a.name === k)?.value
    const hay = named("haystack") ?? args[0], start = named("needle") ?? args[1], lead = literalText(start)
    const k = OPEN_START.test(lead) ? null : keyOf(this.unwrap(hay))
    if (!k) return null
    // `/srv/files/../../etc/passwd` starts with `/srv/files/`: only a resolved path stays there.
    const folder = /^\/[\w.-]+\//.test(lead) || /(?:^|\\)__DIR__$|(?:_DIR|_PATH|_ROOT)$/.test(exprText(start) || nameOf(start))
    if (!folder || this.aliases.has(k) || hay?.kind === "call" && /realpath/i.test(nameOf(hay.what)) || hay?.kind === "variable" && typeof hay.name === "string" && /real_?path|canonical|normali[sz]e|resolve/i.test(this.lastGiven(hay.name, at))) return k
    return `lead:${k}`
  }

  /** The program runs from a terminal where this holds (`yes`) or where it does not (`no`). */
  private cliTest(test: Node): "yes" | "no" | null {
    if (test?.kind !== "bin" || !/^[!=]==?$/.test(test.type)) return null
    const [a, b] = [test.left, test.right]
    const sapi = (n: Node) => /^\\?PHP_SAPI$/.test(nameOf(n)) || n?.kind === "call" && lower(nameOf(n.what)) === "php_sapi_name"
    const lit = sapi(a) ? b : sapi(b) ? a : null
    return lit?.kind === "string" && lit.value === "cli" ? (test.type.startsWith("!") ? "no" : "yes") : null
  }
  /** Below a check that this is the command line: no browser reads what is printed, no visitor sends it. */
  private cli = false

  /** What the variables of the loops around run over, in a function read for what it proves. */
  private listed = new Map<string, string>()

  /** `$pages[$x]` with `$pages = ['a' => …, 'b' => …]` just above: `x`. */
  private keyOfOurs(n: Node, at: Node): string | null {
    if (n?.kind !== "offsetlookup" || !n.offset || n.what?.kind !== "variable" || typeof n.what.name !== "string" || n.what.name.startsWith("_")) return null
    return /^(?:\[|array\s*\()\s*['"][^'"$]*['"]\s*=>/i.test(this.lastGiven(n.what.name, at)) ? keyOf(this.unwrap(n.offset)) : null
  }

  /**
   * What a function of the project proves about its parameters when it says yes: `foreach ($c->uris as $a) { if ($a === $u)
   * return true; } return false;`. Known on every way that leads to a yes; nothing, where the body is not understood.
   */
  private vouches(def: FnDef): string[] {
    const cached = this.project.vouched.get(def.node)
    if (cached) return cached
    this.project.vouched.set(def.node, [])
    const was = [this.content, this.aliases, this.urlParts, this.listed] as const
    this.content = def.content; this.aliases = new Map(); this.urlParts = new Map(); this.listed = new Map()
    const yes: string[][] = [], params = new Set(def.params)
    // null: every way leaves here; false: not understood.
    const read = (nodes: Node[], have: string[]): string[] | null | false => {
      for (const s of nodes) {
        if (s?.kind === "return") {
          const v = s.expr, no = v?.kind === "boolean" && !v.value || !v || v.kind === "nullkeyword" || v.kind === "number" && Number(v.value) === 0
          if (!no) yes.push(v.kind === "boolean" ? have : [...have, ...this.guards(v).whenTrue])
          return null
        }
        if (s?.kind === "throw" || s?.kind === "expressionstatement" && this.exits(s.expression)) return null
        if (s?.kind === "block") { const h = read(s.children ?? [], have); if (h === false || h === null) return h; have = h; continue }
        if (s?.kind === "if") {
          const g = this.guards(s.test), a = read([s.body], [...have, ...g.whenTrue]), b = s.alternate ? read([s.alternate], [...have, ...g.whenFalse]) : [...have, ...g.whenFalse]
          if (a === false || b === false) return false
          if (!a && !b) return null
          have = !a ? b! : !b ? a : meet(a, b)
          continue
        }
        if (s?.kind === "foreach") {
          const name = s.value?.kind === "variable" && typeof s.value.name === "string" ? s.value.name.toLowerCase() : ""
          if (!name || params.has(name)) return false
          this.listed.set(name, this.textOf(s.source))
          if (read([s.body], have) === false) return false
          this.listed.delete(name)
          continue
        }
        if (s?.kind === "expressionstatement") {
          const to = s.expression?.kind === "assign" ? s.expression.left : null
          if (to && (to.kind !== "variable" || params.has(lower(String(to.name))) || this.listed.has(lower(String(to.name))))) return false
          continue
        }
        if (s?.kind === "continue" || s?.kind === "break") return null
        if (/\breturn\b/.test(this.textOf(s))) return false
      }
      return have
    }
    const end = read(def.node.body?.children ?? [], [])
    ;[this.content, this.aliases, this.urlParts, this.listed] = was
    const out = end === false || !yes.length ? [] : yes.reduce((a, b) => meet(a, b)).filter((k) => params.has(k.replace(/^\w+:/, "")))
    this.project.vouched.set(def.node, out)
    return out
  }
  private textOf(n: Node): string { return this.content.slice(n?.loc?.start?.offset ?? 0, n?.loc?.end?.offset ?? 0) }

  /** The arguments a yes of the project's own function settles: `if ($this->uriAllowed($client, $uri))`. */
  private vouchedArgs(test: Node): string[] {
    const w = test.what, def = this.defOf(w)
    if (!def) return []
    return this.vouches(def).flatMap((k) => {
      const [, how, name] = /^(\w+:)?(.*)$/.exec(k)!, a = test.arguments?.[def.params.indexOf(name!)], key = a && a.kind !== "namedargument" && a.kind !== "variadic" ? keyOf(this.unwrap(a)) : null
      return key ? [(how ?? "") + key] : []
    })
  }
  private defOf(w: Node): FnDef | null {
    return w?.kind === "name" ? this.project.lookup(lower(nameOf(w)).split("\\").pop()!, false)
      : w?.kind === "staticlookup" || w?.kind === "propertylookup" ? this.project.methodOf(this.classOf(w.what), lower(nameOf(w.offset))) : null
  }

  /** Variables a condition proves safe when it holds (and when it fails). */
  private guards(test: Node): { whenTrue: string[]; whenFalse: string[] } {
    if (!test) return { whenTrue: [], whenFalse: [] }
    // `if ($x) … else …`: where it fails, $x is empty.
    if (test.kind === "variable") { const k = keyOf(test); return { whenTrue: [], whenFalse: k ? [k] : [] } }
    if (test.kind === "empty") {
      const k = keyOf(this.unwrap(test.expression)), known = this.keyOfOurs(test.expression, test)
      return { whenTrue: k ? [k] : [], whenFalse: known ? [known] : [] }
    }
    if (test.kind === "unary" && test.type === "!") {
      const g = this.guards(test.what)
      return { whenTrue: g.whenFalse, whenFalse: g.whenTrue }
    }
    if (test.kind === "bin" && (test.type === "&&" || test.type === "and")) {
      const l = this.guards(test.left), r = this.guards(test.right)
      // `$x !== 'a' && $x !== 'b'` is false only when $x is one of them.
      return { whenTrue: [...l.whenTrue, ...r.whenTrue], whenFalse: meet(l.whenFalse, r.whenFalse) }
    }
    if (test.kind === "bin" && (test.type === "||" || test.type === "or")) {
      const l = this.guards(test.left), r = this.guards(test.right)
      // `$ext == 'jpg' || $ext == 'png'`: pinned whichever side holds.
      return { whenTrue: meet(l.whenTrue, r.whenTrue), whenFalse: [...l.whenFalse, ...r.whenFalse] }
    }
    if (test.kind === "bin" && ["===", "==", "!==", "!=", "<>"].includes(test.type)) {
      const negated = test.type.startsWith("!") || test.type === "<>"
      const [call, other] = test.left?.kind === "call" ? [test.left, test.right] : [test.right, test.left]
      const isLit = (s: Node) => ["string", "number", "boolean", "nullkeyword"].includes(s?.kind)
      const pinned = isLit(test.left) ? keyOf(this.unwrap(test.right)) : isLit(test.right) ? keyOf(this.unwrap(test.left)) : null
      const pinnedLit = isLit(test.left) ? test.left : test.right
      if (pinned && !(pinnedLit?.kind === "boolean" || pinnedLit?.kind === "nullkeyword" || (pinnedLit?.kind === "string" && pinnedLit.value === ""))) {
        const known = [pinned, ...this.siteOf(pinned, test)]
        return negated ? { whenTrue: [], whenFalse: known } : { whenTrue: known, whenFalse: [] }
      }
      // `$x === null`, `$x !== ''`: nothing harmful in it.
      if (pinned && (pinnedLit?.kind === "nullkeyword" || pinnedLit?.kind === "string") && !/^_/.test(pinned)) return negated ? { whenTrue: [], whenFalse: [pinned] } : { whenTrue: [pinned], whenFalse: [] }
      // Path containment: strpos(realpath($p), $base) === 0 keeps $p inside $base.
      if (call?.kind === "call" && /^(?:strpos|stripos|mb_strpos)$/.test(lower(nameOf(call.what))) && other?.kind === "number" && Number(other.value) === 0) {
        const k = this.startPin(call.arguments ?? [], test)
        if (k) return negated ? { whenTrue: [], whenFalse: [k] } : { whenTrue: [k], whenFalse: [] }
      }
      // parse_url($x, PHP_URL_HOST) === 'example.com'
      if (call?.kind === "call" && lower(nameOf(call.what)) === "parse_url" && /HOST/.test(nameOf(call.arguments?.[1]) + exprText(call.arguments?.[1])) && other && !["boolean", "nullkeyword"].includes(other.kind) && (literalText(other) !== "" || /->gethost\(\)$|\$_SERVER\[/i.test(exprText(other)))) {
        // Laravel's url($x) leaves a whole address as it is.
        const asked = call.arguments?.[0], k = keyOf(this.unwrap(asked?.kind === "call" && nameOf(asked.what) === "url" ? asked.arguments?.[0] : asked))
        if (k) return negated ? { whenTrue: [], whenFalse: [`site:${k}`] } : { whenTrue: [`site:${k}`], whenFalse: [] }
      }
      // (string) (int) $x === (string) $x: a number.
      const bare = (s: Node): Node => (s?.kind === "cast" || s?.kind === "parenthesis" ? bare(s.expr ?? s.inner ?? s.expression ?? s.what) : s)
      const toInt = (s: Node): boolean => s?.kind === "cast" && (/^int(?:eger)?$/i.test(String(s.type)) || toInt(s.expr ?? s.what))
      if ((toInt(test.left) || toInt(test.right)) && bare(test.left)?.kind === "variable" && exprText(bare(test.left)) === exprText(bare(test.right))) {
        const k = keyOf(bare(test.left))
        if (k) return negated ? { whenTrue: [], whenFalse: [k] } : { whenTrue: [k], whenFalse: [] }
      }
      // `$d->format('Y-m-d') === $x`: a date, written back the way it came.
      if (call?.kind === "call" && lower(nameOf(call.what?.offset)) === "format" && /^[\w :\-/.,]+$/.test(literalText(call.arguments?.[0]))) {
        const k = keyOf(this.unwrap(other))
        if (k) return negated ? { whenTrue: [], whenFalse: [k] } : { whenTrue: [k], whenFalse: [] }
      }
      if (call?.kind === "call") {
        const g = this.guards(call)
        const falsy = other?.kind === "boolean" ? !other.value : other?.kind === "number" ? Number(other.value) === 0 : other?.kind === "nullkeyword"
        const positive = falsy ? negated : !negated
        return positive ? g : { whenTrue: g.whenFalse, whenFalse: g.whenTrue }
      }
      // `$x === 'literal'` pins the value.
      const v = [test.left, test.right].find((s: Node) => s?.kind === "variable")
      const lit = [test.left, test.right].find((s: Node) => ["string", "number", "boolean"].includes(s?.kind))
      if (v && lit && typeof v.name === "string") return negated ? { whenTrue: [], whenFalse: [v.name.toLowerCase()] } : { whenTrue: [v.name.toLowerCase()], whenFalse: [] }
      // foreach ($client->uris as $one) if ($one === $uri) return true: one of those we have.
      const [l, r] = [exprText(test.left), exprText(test.right)], from = (t: string) => this.listed.get(/^\$(\w+)/.exec(t)?.[1]?.toLowerCase() ?? "")
      const [of, asked] = from(l) !== undefined ? [from(l)!, test.right] : from(r) !== undefined ? [from(r)!, test.left] : ["", null]
      const one = asked && keyOf(this.unwrap(asked))
      if (one && !new RegExp(`\\$${one.replace(/\W/g, "\\$&")}\\b`, "i").test(of)) return negated ? { whenTrue: [], whenFalse: [one] } : { whenTrue: [one], whenFalse: [] }
      return { whenTrue: [], whenFalse: [] }
    }
    if (test.kind === "call" && /^(?:str_starts_with|wp_is_stream|validate_file)$/.test(lower(nameOf(test.what)))) {
      const fn = lower(nameOf(test.what))
      const k = fn === "str_starts_with" ? this.startPin(test.arguments ?? [], test) : keyOf(this.unwrap(test.arguments?.[0]))
      // validate_file() returns 0 when the path is fine: `if (validate_file($p) !== 0) die` / `if (0 === validate_file($p))`.
      if (!k) return { whenTrue: [], whenFalse: [] }
      return fn === "validate_file" ? { whenTrue: [], whenFalse: [k] } : { whenTrue: [k], whenFalse: [] }
    }
    // $client->redirectUris()->where('uri', $uri)->exists(): an address they have on record.
    if (test.kind === "call" && test.what?.kind === "propertylookup" && lower(nameOf(test.what.offset)) === "exists" && !test.arguments?.length) {
      const sites: string[] = []
      for (let c = test.what.what; c?.kind === "call"; c = c.what?.what) {
        const [col, x] = c.arguments ?? [], k = /^where$/i.test(nameOf(c.what?.offset)) && c.arguments.length === 2 && /(?:^|[._])(?:ur[il]|redirect(?:_ur[il])?|host|domain|origin)$/i.test(literalText(col)) ? keyOf(this.unwrap(x)) : null
        if (/^orWhere/i.test(nameOf(c.what?.offset))) return { whenTrue: [], whenFalse: [] }
        if (k) sites.push(`site:${k}`)
      }
      if (sites.length) return { whenTrue: sites, whenFalse: [] }
    }
    // is_a($class, Form::class, true), is_subclass_of($class, Form::class): one of our own classes.
    if (test.kind === "call" && /^(?:is_a|is_subclass_of)$/.test(lower(nameOf(test.what))) && test.arguments?.length >= 2) {
      const k = keyOf(this.unwrap(test.arguments[0]))
      if (k) return { whenTrue: [k], whenFalse: [] }
    }
    if (test.kind === "isset" && test.variables?.length === 1 && test.variables[0]?.kind === "variable") { const k = keyOf(test.variables[0]); return { whenTrue: [], whenFalse: k ? [k] : [] } }
    if (test.kind === "isset" && test.variables?.length > 1) return { whenTrue: test.variables.flatMap((v: Node) => this.guards({ ...test, variables: [v] }).whenTrue), whenFalse: [] }
    // isset($map[$x]): x is one of the keys written down (or loaded) there.
    if (test.kind === "isset" && test.variables?.length === 1 && test.variables[0]?.kind === "offsetlookup") {
      const at = test.variables[0]
      const ours = this.keyOfOurs(at, test)
      if (ours) return { whenTrue: [ours], whenFalse: [] }
      const k = /^(?:variable|offsetlookup|propertylookup)$/.test(at.offset?.kind) ? keyOf(this.unwrap(at.offset)) : null
      const base = exprText(at.what)
      return k && !/^\$_|\[/.test(base) && (at.what?.kind === "staticlookup" || at.what?.kind === "name" || at.what?.kind === "call" && at.what.what?.kind === "name" && !!this.project.lookup(lower(nameOf(at.what.what)), false) || at.what?.kind === "call" && at.what.what?.kind === "propertylookup" && at.what.what.what?.name === "this" && !at.what.arguments?.length && !/request|input|query|params|post|data/i.test(nameOf(at.what.what.offset)) || KNOWN_MAP.test(base) || new RegExp(`${base.replace(/\W/g, "\\$&")}\\s*=\\s*(?:\\[|array\\()\\s*['"]`).test(this.content)) ? { whenTrue: [k], whenFalse: [] }
        // $manifest = $this->getManifest(); isset($manifest[$tag]): a list of theirs or of ours, a doubt.
        : k && /^\$[\w>-]+(?:\[[^\]]*\])?$/.test(base) && !/^\$_|^\$(?:GLOBALS|request|req|input|post|get|params?|args|data)\b/i.test(base) ? { whenTrue: [`vet:${k}`], whenFalse: [] } : { whenTrue: [], whenFalse: [] }
    }
    // Language::isSupported($lang), $this->isAllowedModule($m): one of a known set; as a file name it stays put.
    if (test.kind === "call" && test.arguments?.length && /^(?:is|has)_?(?:a_?)?(?:supported|allowed|valid|known|whitelisted|permitted|available|existing)_?(?:\w*_?(?:lang\w*|locale|theme|template|module|page|action|type|format|extension|name|key|code))?$/i.test(nameOf(test.what?.offset ?? test.what))) {
      const k = keyOf(this.unwrap(test.arguments[0]))
      if (k) return { whenTrue: [`path:${k}`, `vet:${k}`], whenFalse: [] }
    }
    // PathUtil::isInside($real, $dir), string_starts_with($real, $dir): the same as str_starts_with() on a path.
    const says = test.kind === "call" && test.arguments?.length === 2 ? nameOf(test.what?.offset ?? test.what) : ""
    if (/^(?:(?:string|str)_?)?starts_?with$/i.test(says) && lower(says) !== "str_starts_with") {
      const k = this.startPin(test.arguments, test)
      if (k) return { whenTrue: [k], whenFalse: [] }
    }
    if (/^(?:is_?)?(?:path_?)?(?:inside|within|contained_?in)(?:_?(?:dir(?:ectory)?|folder|root|base|path))?$/i.test(says)) {
      const ks = test.arguments.map((a: Node) => keyOf(this.unwrap(a))).filter((x: string | null): x is string => !!x)
      if (ks.length) return { whenTrue: ks.flatMap((k: string) => [`path:${k}`, `vet:${k}`]), whenFalse: [] }
    }
    if (test.kind === "call" && !VALIDATORS.has(lower(nameOf(test.what)))) {
      const ks = this.vouchedArgs(test)
      if (ks.length) return { whenTrue: ks, whenFalse: [] }
    }
    // if (!$this->isValidFilename($name)) return: how good the check is, we do not know; that there is one, we do.
    if (test.kind === "call" && VETS.test(nameOf(test.what?.offset ?? test.what)) && !VALIDATORS.has(lower(nameOf(test.what)))) {
      // isSameSite($root, $url): which of them is asked about, the name does not say.
      const ks = (test.arguments ?? []).map((a: Node) => keyOf(this.unwrap(a))).filter((x: string | null): x is string => !!x)
      if (ks.length) return { whenTrue: ks.map((k: string) => `vet:${k}`), whenFalse: [] }
    }
    if (test.kind === "call") {
      const fn = lower(nameOf(test.what))
      // strpos($x, '..') === false: nothing climbs out of the directory in front of it.
      if (/^(?:strpos|str_contains|strstr)$/.test(fn) && literalText(test.arguments?.[1]) === "..") {
        const k = keyOf(this.unwrap(test.arguments?.[0]))
        return k ? { whenTrue: [], whenFalse: [`path:${k}`] } : { whenTrue: [], whenFalse: [] }
      }
      // in_array(parse_url($x, PHP_URL_HOST), $hosts)
      if (fn === "in_array" && test.arguments?.[0]?.kind === "call" && lower(nameOf(test.arguments[0].what)) === "parse_url" && /HOST/.test(nameOf(test.arguments[0].arguments?.[1]) + exprText(test.arguments[0].arguments?.[1]))) {
        const k = keyOf(this.unwrap(test.arguments[0].arguments?.[0]))
        return k ? { whenTrue: [`site:${k}`], whenFalse: [] } : { whenTrue: [], whenFalse: [] }
      }
      // is_numeric(array_search($x, ['a', 'b'], true))
      if (/^is_(?:numeric|int|string)$/.test(fn) && test.arguments?.[0]?.kind === "call" && lower(nameOf(test.arguments[0].what)) === "array_search") return this.guards(test.arguments[0])
      // is_array($x): what sanitize_text_field() returned is text.
      if (fn === "is_array") { const k = keyOf(this.unwrap(test.arguments?.[0])); return { whenTrue: k ? [`array:${k}`] : [], whenFalse: [] } }
      if (!VALIDATORS.has(fn)) return { whenTrue: [], whenFalse: [] }
      const arg = fn === "preg_match" ? test.arguments?.[1] : test.arguments?.[0]
      if (fn === "preg_match") {
        const pattern = literalText(test.arguments?.[0]) || this.constantText(test.arguments?.[0])
        // preg_match($config['check_module'], $x): a pattern of theirs we do not see.
        if (!pattern && /^\$(?!_)|::|->/.test(exprText(test.arguments?.[0]))) {
          const k = keyOf(this.unwrap(arg))
          return k ? { whenTrue: [`vet:${k}`], whenFalse: [] } : { whenTrue: [], whenFalse: [] }
        }
        // preg_match('/[^a-z0-9_]/', $x): a match means a character we do not want.
        if (/^(\W)\[\^(?:\\[wd-]|[\w ,-])+\]\+?\1[iDu]*$/.test(pattern)) {
          const k = keyOf(this.unwrap(arg))
          return k ? { whenTrue: [], whenFalse: [k] } : { whenTrue: [], whenFalse: [] }
        }
        // Only anchored patterns without a catch-all validate the whole value.
        const close = pattern.search(/[^\w\s][a-zA-Z]*$/)
        if (close < 1 || /m/.test(pattern.slice(close + 1)) || !isNarrow(pattern.slice(1, close))) return { whenTrue: [], whenFalse: [] }
      }
      if (fn === "filter_var" && !/FILTER_VALIDATE_(?:INT|FLOAT|BOOL|BOOLEAN|IP)/i.test(exprText(test.arguments?.[1]) + nameOf(test.arguments?.[1]))) return { whenTrue: [], whenFalse: [] }
      const name = keyOf(this.unwrap(arg))
      return name ? { whenTrue: [name, ...this.siteOf(name, test)], whenFalse: [] } : { whenTrue: [], whenFalse: [] }
    }
    return { whenTrue: [], whenFalse: [] }
  }

  /** `$p = parse_url($url)` and `$p['host']` is pinned: so is the site `$url` leads to. */
  private siteOf(key: string, test: Node): string[] {
    const whole = /^(.*)\[host\]$/.exec(key), url = whole && this.urlParts.get(whole[1])
    if (url || !/^\w+$/.test(key) || !/parse_url/i.test(this.content)) return url ? [`site:${url}`] : []
    // `$host = parse_url($url, PHP_URL_HOST)`
    const set = [...this.content.matchAll(new RegExp(`\\$${key}\\s*=(?!=)\\s*([^;]{1,120})`, "gi"))]
    const from = new Set(set.map((m) => /^(?:\(string\)\s*)?(?:strtolower\(\s*)?(?:\(string\)\s*)?\\?parse_url\(\s*\$(\w+)\s*,\s*\\?PHP_URL_HOST/i.exec(m[1])?.[1].toLowerCase() ?? ""))
    if (from.size !== 1 || from.has("")) return []
    // `$url` given another value since then is another address.
    const at = Number(test.loc?.start?.offset ?? 0), taken = set.filter((m) => m.index < at).at(-1)
    if (taken && new RegExp(`\\$${[...from][0]}\\s*\\.?=(?![=>])`, "i").test(this.content.slice(taken.index, at))) return []
    return [`site:${[...from][0]}`]
  }

  /** The text of a constant written in this file: `const NAME_RE = '/…/'`, `self::NAME_RE`, `define('NAME_RE', '/…/')`. */
  private constantText(n: Node): string {
    const name = nameOf(n?.kind === "staticlookup" ? n.offset : n).split("\\").pop()!.replace(/\W/g, "")
    if (!name) return ""
    const own = this.constantIn(name, this.content)
    if (own || !/[A-Z]/.test(name) || /[a-z]/.test(name)) return own
    let known = this.project.patterns.get(name)
    if (known === undefined) {
      const all = new Set(this.project.allFiles().filter((f) => f.content.includes(name)).map((f) => this.constantIn(name, f.content)).filter(Boolean))
      this.project.patterns.set(name, (known = all.size === 1 ? [...all][0]! : ""))
    }
    return known
  }

  private constantIn(name: string, content: string): string {
    return new RegExp(`(?:\\bconst\\s+(?:\\w+\\s+)?${name}\\s*=|\\bdefine\\s*\\(\\s*['"]${name}['"]\\s*,)\\s*(['"])(.*?)\\1\\s*[;)]`).exec(content)?.[2] ?? ""
  }

  /** Elements and properties followed on their own, by the variable they belong to: a new value of that one ends them. */
  private parts = new Map<string, Set<string>>()
  private partOf(key: string) {
    const root = /^\$?(\w+)/.exec(key)?.[1]
    if (!root || root === "this" || root.startsWith("_")) return
    const own = this.parts.get(root)
    if (own) own.add(key); else this.parts.set(root, new Set([key]))
  }

  private validate(env: Env, names: string[]): Env {
    // A check on the canonical form ($real = realpath($path)) covers the original too.
    const all = names.filter((n) => !/^(?:path|site|vet|lead|array):/.test(n))
    for (const n of names) {
      const part = /^(path|site|vet|lead|array):(.*)$/.exec(n)
      const v = part && env.get(part[2])
      if (part?.[1] === "site" && !v && /^request->\w+$/.test(part[2])) env.set(siteMark(`$${part[2]}`), [])
      // Without a directory in front, a name with no dots can still be an absolute path.
      if (v) env.set(part[2], part[1] === "array" ? makeSafe(v.filter((f) => f.at !== undefined || !f.safe.has("scalar")), ["array"]) : part[1] === "vet" ? makeSafe(v, ["vetted"]) : part[1] === "site" ? makeSafe(v, ["ssrf", "redirect", "file"]) : part[1] === "lead" ? makeSafe(v, ["ssrf", "redirect"]) : v.map((f) => ({ ...f, noClimb: true })))
    }
    for (const n of names) {
      let a = this.aliases.get(n)
      for (let i = 0; a && i < 3; i++, a = this.aliases.get(a)) all.push(a)
    }
    for (const n of all) {
      // An element is validated on its own; read it from its base when not yet tracked.
      const base = n.replace(/\[[^\]]*\]$|->[^>]*$/, "")
      // A property is kept under its written form: `$p->method`.
      const key = n.includes("->") && !n.endsWith("]") ? `$${n}` : n
      const v = env.get(key) ?? env.get(n) ?? (base !== n ? env.get(base) : undefined)
      if (v) { env.set(key, makeSafe(v, ALL_SAFE)); if (base !== n) this.partOf(key) }
      // `in_array($_GET['a'], ['x', 'y'])`: read again, it is one of those.
      else if (/^_(?:get|post|request|cookie)\[/.test(n)) env.set(n, [])
      // Values derived only from the validated variable are covered too ($name = $ext . '.jpg').
      for (const [k, val] of env.withMark(`$${n}`, onlyFrom)) if (k !== n) env.set(k, makeSafe(val, ALL_SAFE))
    }
    return env
  }

  /** `strtolower($x)`, `trim($x)`, `(string)$x` → `$x` for guard purposes. */
  private unwrap(n: Node): Node {
    while (n) {
      if (n.kind === "call" && PASSTHROUGH.has(lower(nameOf(n.what))) && n.arguments?.length === 1) n = n.arguments[0]
      else if (n.kind === "cast" || n.kind === "parenthesis") n = n.expr ?? n.what ?? n.inner
      // `$x ?? ''`: the value, or something of ours.
      else if (n.kind === "bin" && n.type === "??" && /^(?:string|number|boolean|nullkeyword)$/.test(n.right?.kind)) n = n.left
      else break
    }
    return n
  }

  /** SQL text of a query argument: the literal itself, or the last literal assigned to the variable. */
  private sqlText(argNode: Node, at: Node): string {
    const lit = literalText(argNode)
    if (lit.trim()) return lit
    if (argNode?.kind !== "variable" || typeof argNode.name !== "string") return ""
    const end = at?.loc?.start?.offset ?? 0
    const before = this.content.slice(Math.max(0, end - 4000), end)
    const name = argNode.name.replace(/[^\w]/g, "")
    const all = [...before.matchAll(new RegExp(`\\$${name}\\s*\\.?=\\s*(["'])([\\s\\S]*?)\\1\\s*;`, "g"))]
    return all.length ? all[all.length - 1][2] : ""
  }

  /** Stored XSS, write side: request data not escaped for HTML going into a table. */
  private recordStoredWrite(v: Value, argNode: Node, at: Node) {
    const table = this.sqlText(argNode, at).match(/^\s*(?:INSERT\s+(?:IGNORE\s+)?INTO|REPLACE\s+INTO|UPDATE)\s+[`"]?(\w+)/i)?.[1]?.toLowerCase()
    if (!table) return
    for (const f of v) {
      if (!f.src || f.safe.has("xss")) continue
      const list = this.project.storedWrites.get(table) ?? []
      const put = this.step(at, `INSERT INTO ${table}`)
      // The same write is seen once per analysed call context; keep one fact per source and write site.
      const key = (x: Fact) => `${x.src}|${x.steps[x.steps.length - 1]?.file}:${x.steps[x.steps.length - 1]?.line}`
      const fact = { ...f, steps: [...f.steps, put] }
      if (list.some((x) => key(x) === key(fact))) continue
      if (list.length >= 12) return
      list.push(fact)
      this.project.storedWrites.set(table, list)
    }
  }

  /**
   * Stored XSS through models, write side: request data set on a model field
   * ($site->setSiteName($_POST['n']), $m->title = $request->input('t'), Post::create(['title' => …])).
   * Keyed `field:<name>` next to the tables, so pass 2 links any read of that field back to the write.
   */
  private recordFieldWrite(name: string, v: Value, at: Node, recv: string, persists = false) {
    if (!v.length) return
    // Not a model: static calls (AmpConfig::set), and runtime holders — config, session, cache, views, responses.
    if (/::/.test(recv) && !persists) return
    if (RUNTIME_HOLDER.test(recv.replace(/[^A-Za-z0-9]/g, ""))) return
    // Stored means saved: a create/insert/update call, or the same object saved near the write.
    if (!persists && !this.savedNear(recv, lineOf(at))) return
    const key = this.fieldKey(name, recv)
    if (!key) return
    for (const f of v) {
      if (!f.src || f.safe.has("xss") || f.src.includes(" stored in ")) continue
      // The request's own URL or host: what a visitor sends affects only their own page.
      if (OWN_REQUEST.test(f.src)) continue
      const list = this.project.storedWrites.get(key) ?? []
      const fact = { ...f, steps: [...f.steps, this.step(at, `->${name} = …`)] }
      const id = (x: Fact) => `${x.src}|${x.steps[x.steps.length - 1]?.file}:${x.steps[x.steps.length - 1]?.line}`
      if (list.some((x) => id(x) === id(fact))) continue
      if (list.length >= 12) return
      list.push(fact)
      this.project.storedWrites.set(key, list)
    }
  }

  /** Stored XSS through models, read side (pass 2): a read of a field request data was set on. */
  /** `$obj->save()`, `$em->persist($obj)`, `$obj->store()`… within 40 lines of a write to `$obj`. */
  private savedNear(recv: string, line: number): boolean {
    const v = /^\$(\w+)$/.exec(recv)?.[1]
    if (!v) return false
    const near = linesOf(this.content).slice(Math.max(0, line - 5), line + 40).join("\n")
    const own = new RegExp(`\\$${v}\\s*->\\s*(?:save|store|persist|update|insert|commit|create|flush|saveOrFail|push)\\s*\\(`, "i")
    const handed = new RegExp(`->\\s*(?:persist|save|store|insert|update|add)\\s*\\(\\s*\\$${v}\\b`, "i")
    return own.test(near) || handed.test(near)
  }

  /**
   * `field:<name>` for compound names (siteName); `field:<name>@<owner>` for one-word names, which only
   * link the same kind of object ($post->title written, $post->title read — not $user->name to $tag->name).
   */
  private fieldKey(name: string, recv: string): string | null {
    const field = fieldName(name)
    if (field.length < 3 || GENERIC_FIELD.test(field) || NON_TEXT_FIELD.test(field)) return null
    if (compoundField(name)) return `field:${field}`
    const owner = ownerHint(recv)
    return owner && owner.length >= 3 ? `field:${field}@${owner}` : null
  }

  private fieldRead(name: string, at: Node, recv: string): Value {
    const key = this.fieldKey(name, recv)
    const writes = key ? this.project.storedSources?.get(key) : undefined
    if (!writes) return []
    const notXss = ALL_SAFE.filter((k) => k !== "xss")
    return writes.map((w) => {
      const put = w.steps[w.steps.length - 1]
      return { ...w, src: `${w.src} stored in field ${fieldName(name)} at ${put?.file ?? this.file}:${put?.line ?? 0}`, safe: new Set([...w.safe, ...notXss]), weak: true, steps: [...w.steps, this.step(at, `->${name}`)] }
    })
  }

  /** Stored XSS, read side (pass 2): a SELECT from a table request data was written into. */
  private storedRead(argNode: Node, at: Node): Value {
    const stored = this.project.storedSources
    if (!stored?.size) return []
    const table = this.sqlText(argNode, at).match(/\bSELECT\b[\s\S]*?\bFROM\s+[`"]?(\w+)/i)?.[1]?.toLowerCase()
    const writes = table ? stored.get(table) : undefined
    if (!writes) return []
    // Only HTML output can be hurt by what comes back: every other sink treats it as clean.
    const notXss = ALL_SAFE.filter((k) => k !== "xss")
    // The source names its write site: DVWA's low, medium and high.php all store $_POST['txtName'],
    // and facts with one src collapse into one, losing two places to fix.
    return writes.map((w) => {
      const put = w.steps[w.steps.length - 1]
      return { ...w, src: `${w.src} stored in ${table} at ${put?.file ?? this.file}:${put?.line ?? 0}`, safe: new Set([...w.safe, ...notXss]), steps: [...w.steps, this.step(at, `SELECT … FROM ${table}`)] }
    })
  }

  private step(n: Node, text: string): Step {
    return { line: lineOf(n), text, file: this.file }
  }

  /** `$f = function ($x) { … }` by variable: called later, it is analysed with the arguments of that call. */
  private closures = new Map<string, Node>()
  /** Parameters taken by reference: what they hold at the end goes back to the caller. */
  refs = new Map<string, number>()
  private saveRefs(env: Env | null) {
    if (!env || !this.summary) return
    if (this.cls) for (const k of env.keysUnder("$this")) {
      const prop = /^->(\w+)$/.exec(k.slice(5))?.[1], v = prop ? env.get(k) : undefined
      if (!prop || !v?.length) continue
      // Reading `$this->a` and leaving it alone is no write.
      const wrote = v.filter((f) => !(f.param === this.project.fieldParam(prop) && f.sel === undefined))
      if (!wrote.length) continue
      this.summary.sets ??= new Map()
      this.summary.sets.set(prop, merge(this.summary.sets.get(prop) ?? [], wrote))
    }
    if (!this.refs.size) return
    this.summary.refs ??= new Map()
    for (const [name, i] of this.refs) this.summary.refs.set(i, merge(this.summary.refs.get(i) ?? [], env.get(name) ?? []))
  }

  saveEnd(env: Env | null) { this.saveRefs(env) }

  private runClosure(fn: Node, args: Value[], env: Env, uses: Env = env): Value {
    if (this.project.running.has(fn) || this.project.running.size > 12) return []
    this.project.running.add(fn)
    const inner: Env = new EnvMap()
    if (fn.kind === "arrowfunc") for (const [k, v] of uses) inner.set(k, v)
    for (const u of fn.uses ?? []) if (typeof u.name === "string") inner.set(u.name.toLowerCase(), uses.get(u.name.toLowerCase()) ?? [])
    const params: Node[] = fn.arguments ?? []
    const given = args.length ? null : this.project.routeClosures.get(fn)
    if (given) args = given
    params.forEach((p, i) => {
      const name = lower(nameOf(p) || String(p?.name?.name ?? p?.name ?? ""))
      if (name) inner.set(name, args[i] ?? [])
    })
    const ctx = new Ctx(this.project, this.file, this.content, { returns: [], sinks: this.summary?.sinks ?? [] })
    ctx.cls = this.cls
    ctx.guarded = this.guarded
    ctx.checkedInput = this.checkedInput
    let out: Value
    if (fn.kind === "arrowfunc") out = ctx.expr(fn.body, inner)
    else { ctx.block(fn.body?.children ?? [], inner); out = ctx.summary!.returns }
    this.project.running.delete(fn)
    return out
  }

  /** Call `cb` (a closure, a variable holding one, or a function by name) with these values. */
  private callBack(cb: Node, args: Value[], env: Env, at: Node): Value | null {
    if (cb?.kind === "closure" || cb?.kind === "arrowfunc") return this.runClosure(cb, args, env)
    const key = cb ? keyOf(cb) : null
    const held = key ? this.closures.get(key) : undefined
    if (held) return this.runClosure(held, args, env)
    if (cb?.kind === "string" && /^\w+$/.test(String(cb.value))) {
      const def = this.project.lookup(lower(String(cb.value)), false)
      if (def) return this.applyCallee(def, args, at, `${cb.value}()`)
    }
    return null
  }

  private assignTo(target: Node, v: Value, env: Env, append = false) {
    if (!target) return
    // foreach ($_POST as $k => $v) $$k = $v: whatever the client names becomes a variable, as with extract().
    if (target.kind === "variable" && target.name?.kind === "variable" && v.length && this.expr(target.name, env).some((f) => f.src)) {
      env.set("#=extract", withStep(v, this.step(target, `$$${String(target.name.name)}`)))
      return
    }
    if (target.kind === "variable" && typeof target.name === "string") {
      const key = target.name.toLowerCase()
      this.prefixedVars.set(key, false)
      const val = withStep(v, this.step(target, `$${target.name}`))
      if (!append) for (const k of this.parts.get(key) ?? []) env.delete(k)
      env.set(key, append ? merge(env.get(key) ?? [], val) : val)
    } else if (target.kind === "offsetlookup" && target.what?.kind === "variable" && String(target.what.name).toLowerCase() === "_session" && target.offset?.kind === "string") {
      const src = v.find((f) => f.src)
      if (src) this.project.taintSession(String(target.offset.value), src, this.file, lineOf(target))
    } else if (target.kind === "offsetlookup") {
      // `$a['k'] = x` keeps what $a had and adds x; `$a['k']` itself is exactly x.
      const elem = keyOf(target)
      if (elem) env.set(elem, withStep(v, this.step(target, exprText(target))))
      let base = target.what
      while (base?.kind === "offsetlookup") base = base.what
      if (base?.kind === "variable" && typeof base.name === "string") {
        const key = base.name.toLowerCase()
        let kept = v
        for (let t = target; t?.kind === "offsetlookup"; t = t.what) kept = this.under(kept, t.offset, env)
        env.set(key, merge(env.get(key) ?? [], withStep(kept, this.step(target, `$${base.name}[]`))))
      } else if (base) {
        let kept = v
        for (let t = target; t?.kind === "offsetlookup"; t = t.what) kept = this.under(kept, t.offset, env)
        this.assignTo(base, kept, env, true)
      }
    } else if (target.kind === "propertylookup" || target.kind === "nullsafepropertylookup" || target.kind === "staticlookup") {
      const owner = this.fieldOwner(target)
      const src = v.find((f) => f.src)
      if (owner && src) this.project.taintField(owner.cls, owner.prop, { ...src, at: undefined, steps: keepSteps([...src.steps, this.step(target, exprText(target))]) })
      // Another object's property: a model field ($post->title = $_POST['t']; $user->name = …).
      if (!owner && target.kind !== "staticlookup" && !(target.what?.kind === "variable" && target.what.name === "this") && typeof target.offset?.name === "string")
        this.recordFieldWrite(target.offset.name, v, target, exprText(target.what))
      const key = exprText(target).toLowerCase()
      const val = withStep(v, this.step(target, exprText(target)))
      env.set(key, append ? merge(env.get(key) ?? [], val) : val)
    } else if (target.kind === "list" || target.kind === "array") {
      let i = 0
      for (const item of target.items ?? []) {
        const key = item?.kind === "entry" && item.key ? litKey(item.key) : String(i++)
        if (item) this.assignTo(item.kind === "entry" ? item.value : item, take(v, key), env)
      }
    }
  }

  /** `$list[key] = v`: the value sits under its key; what the key itself is made of is a name in the list, not a value's. */
  private under(v: Value, offset: Node, env: Env): Value {
    const k = litKey(offset), names = k === null && offset ? this.expr(offset, env) : []
    return names.length ? merge(put(v, OUR_KEY), v.length ? flat(names) : []) : put(v, k ?? OUR_KEY)
  }

  /** Request data in `n`, after evaluating any sinks inside it. */
  expr(n: Node, env: Env): Value {
    if (!n || typeof n !== "object") return []
    switch (n.kind) {
      case "variable": {
        if (typeof n.name !== "string") return this.expr(n.name, env)
        const name = n.name.toLowerCase()
        // Variable names are case-sensitive: `$_files` is somebody's local list.
        if (SUPERGLOBALS.has(name) && n.name === n.name.toUpperCase()) return [{ src: `$${n.name}`, safe: new Set(), steps: [this.step(n, `$${n.name}`)], weak: false }]
        if (n.name === "_SERVER") return [{ src: "$_SERVER", safe: new Set(), steps: [this.step(n, "$_SERVER")], weak: true }]
        return env.get(name) ?? (env.has("#=extract") ? take(env.get("#=extract")!, name) : [])
      }
      case "offsetlookup": {
        const base = n.what
        // $_SERVER: only the keys a client controls.
        if (base?.kind === "variable" && typeof base.name === "string" && base.name === "_SERVER") {
          const key = n.offset?.kind === "string" ? String(n.offset.value) : ""
          return TAINTED_SERVER.test(key) ? [{ src: `$_SERVER['${key}']`, safe: new Set(), steps: [this.step(n, `$_SERVER['${key}']`)], weak: key === "HTTP_HOST" }] : []
        }
        // $_SESSION values a request stored elsewhere (second-order).
        if (base?.kind === "variable" && String(base.name).toLowerCase() === "_session" && n.offset?.kind === "string") {
          const stored = this.project.session(String(n.offset.value))
          if (stored) return [{ src: `$_SESSION['${n.offset.value}'] ← ${stored.src}`, safe: new Set(stored.safe), steps: [{ line: stored.line, text: `${stored.src} → $_SESSION['${n.offset.value}']`, file: stored.file }, this.step(n, `$_SESSION['${n.offset.value}']`)], weak: stored.weak }]
          return []
        }
        // $_FILES[...]['tmp_name'] is a server path, ['size'] / ['error'] are numbers.
        if (n.offset?.kind === "string" && /^(?:tmp_name|size|error)$/.test(String(n.offset.value)) && (exprText(base).startsWith("$_FILES") || String(n.offset.value) === "tmp_name")) return []
        if (base?.kind === "variable" && /^(?:request|req|wp_rest_request)$/i.test(String(base.name)) && !env.has(String(base.name).toLowerCase())) {
          const label = `$${base.name}[${n.offset?.kind === "string" ? `'${n.offset.value}'` : "…"}]`
          return [{ src: label, safe: new Set(), steps: [this.step(n, label)], weak: false }]
        }
        this.expr(n.offset, env)
        const elem = keyOf(n)
        if (elem && env.has(elem)) return env.get(elem)!
        const v = this.expr(base, env)
        if (base?.kind === "variable" && SUPERGLOBALS.has(String(base.name).toLowerCase()) && base.name === String(base.name).toUpperCase() && n.offset?.kind === "string") {
          const label = `$${base.name}['${n.offset.value}']`
          return v.map((f) => ({ ...f, src: label, steps: [this.step(n, label)] }))
        }
        // Of an uploaded file, only these two are as the client sent them.
        const part = this.keyIn(n.offset, env)
        if (part === "full_path" || part === "type") return withStep(take(v, part), this.step(n, `['${part}']`))
        return take(v, part)
      }
      case "propertylookup":
      case "nullsafepropertylookup":
      case "staticlookup": {
        const key = exprText(n).toLowerCase()
        if (env.has(key)) return env.get(key)!
        const own = (weak = false): Value => [{ src: exprText(n), safe: new Set<SafeKind>(env.has(siteMark(key)) ? ["ssrf", "redirect"] : []), steps: [this.step(n, exprText(n))], weak }]
        // Laravel's `$request->name`, CakePHP's `$this->request->data`, OpenCart's `$this->request->get`.
        if (n.kind === "propertylookup" && /^\$(?:request|req)$/i.test(exprText(n.what)) && /Illuminate\\Http\\Request|Http\\Requests\\/.test(this.content) && typeof n.offset?.name === "string") return REQUEST_OWN.test(n.offset.name) || exprText(n.what) === "$request" && this.checked(n.offset.name, n.what) ? [] : exprText(n.what) === "$request" && this.siteChecked(n.offset.name, n.what) ? makeSafe(own(), ["ssrf", "redirect"]) : own()
        if (n.kind === "propertylookup" && requestProperty(exprText(n.what), nameOf(n.offset))) return own()
        // Livewire: the browser can set any public property that is not locked.
        if (n.kind === "propertylookup" && n.what?.name === "this" && livewireProperty(nameOf(n.offset), this.content)) return own(true)
        const owner = this.fieldOwner(n)
        if (owner) {
          const stored = this.project.field(owner.cls, owner.prop)
          if (stored) return [{ ...stored, steps: keepSteps([...stored.steps, this.step(n, exprText(n))]) }]
          if (this.summary && this.cls && n.kind !== "staticlookup" && n.what?.kind === "variable" && n.what.name === "this")
            return [{ param: this.project.fieldParam(owner.prop), safe: new Set(), steps: [this.step(n, exprText(n))], weak: false }]
        }
        // Another object's property that request data was set on somewhere (pass 2).
        if (!owner && n.kind !== "staticlookup" && !(n.what?.kind === "variable" && n.what.name === "this") && typeof n.offset?.name === "string") {
          const read = this.fieldRead(n.offset.name, n, exprText(n.what))
          if (read.length) return read
        }
        // `$obj->a` of a tainted object (`$data = (object) $_POST; $data->name`).
        // $upload->tmp_name: where PHP put it.
        if (n.kind === "propertylookup" && n.offset?.name === "tmp_name") return []
        if (n.kind !== "staticlookup" && n.what?.kind !== "variable" || (n.what?.kind === "variable" && n.what.name !== "this")) {
          // $request->route('post')->url: a parameter with properties is a model the router has looked up.
          const inner = this.expr(n.what, env).filter((f) => !(n.kind !== "staticlookup" && /->route\('/.test(f.src ?? "")))
          const taken = take(inner, typeof n.offset?.name === "string" ? n.offset.name : null)
          if (taken.length) return withStep(taken, this.step(n, exprText(n)))
        }
        // `$request->name` on a Laravel/Symfony request is input too.
        if (n.kind === "propertylookup" && /^\$(?:request|req)$/i.test(exprText(n.what)) && !/^(?:query|request|attributes|cookies|headers|files|server)$/i.test(nameOf(n.offset)) &&
          // $request = wp_remote_get(…): the answer of another server, by an unlucky name.
          !/\$request\s*=\s*(?:wp_(?:safe_)?remote_\w+|json_decode|curl_\w+)\s*\(/.test(this.content)) {
          return [{ src: exprText(n), safe: new Set(), steps: [this.step(n, exprText(n))], weak: true }]
        }
        return []
      }
      case "name": {
        const cname = String(n.name).replace(/^\\/, "")
        if (env.has(`#${cname}`)) return env.get(`#${cname}`)!
        const c = this.project.constant(cname)
        return c ? [{ ...c, steps: keepSteps([...c.steps, this.step(n, String(n.name))]) }] : []
      }
      case "string":
      case "number":
      case "boolean":
      case "nullkeyword":
      case "magic":
      case "constref":
      case "inline":
        return []
      case "encapsed":
        // The parser gives `ls $x` as a string of type "shell".
        if (n.type === "shell") {
          const v = this.concat(n.value.map((p: Node) => p.expression ?? p), env, n)
          this.sink("cmd", v, n, n, "`backticks`")
          return []
        }
        return this.concat(n.value.map((p: Node) => p.expression ?? p), env, n)
      case "encapsedpart":
        return this.expr(n.expression, env)
      case "bin": {
        if (n.type === ".") return this.concat(flattenConcat(n), env, n)
        const l = this.expr(n.left, env)
        // `!preg_match(RE, $x) || !($f = fopen($x))`: the right side runs only where the left one let it.
        const logic = n.type === "&&" || n.type === "and" ? "whenTrue" : n.type === "||" || n.type === "or" ? "whenFalse" : null
        const settled = logic ? this.guards(n.left)[logic] : []
        if (settled.length) {
          const inner = this.validate(cloneEnv(env), settled)
          this.expr(n.right, inner)
          for (const k of assignedIn(n.right)) { const v = inner.get(k); if (v) env.set(k, v); else env.delete(k) }
          return []
        }
        const r = this.expr(n.right, env)
        // Arithmetic and comparisons produce numbers/booleans.
        if (["??", "?:"].includes(n.type)) return merge(l, r)
        // $_POST + ['page' => 1]: arrays put together.
        if (n.type === "+" && (n.left?.kind === "array" || n.right?.kind === "array")) return merge(l, r)
        return []
      }
      case "unary":
      case "pre":
      case "post":
        this.expr(n.what, env)
        return []
      case "cast":
        return n.type === "string" ? flat(this.expr(n.expr ?? n.what, env)) : ["array", "object"].includes(n.type) ? this.expr(n.expr ?? n.what, env) : (this.expr(n.expr ?? n.what, env), [])
      case "silent":
      case "parenthesis":
        return this.expr(n.expr ?? n.inner, env)
      case "clone":
        return this.expr(n.what, env)
      case "retif":
      case "ternary": {
        this.expr(n.test, env)
        const { whenTrue, whenFalse } = this.guards(n.test)
        // in_array($x, ['a', 'b']) ? $x : 'a'
        const where = (e: Node, names: string[]): Value => {
          if (!names.length) return this.expr(e, env)
          const arm = this.validate(cloneEnv(env), names)
          if (!assignedIn(e).length) return this.expr(e, arm)
          // `is_array($u) ? ($u['a'] = $x) : null`: what the arm writes is there afterwards.
          const start = cloneEnv(arm), v = this.expr(e, arm)
          for (const [k, x] of arm.delta(start) ?? []) if (x) env.set(k, merge(env.get(k) ?? [], x))
          return v
        }
        return merge(n.trueExpr ? where(n.trueExpr, whenTrue) : this.expr(n.test, env), where(n.falseExpr, whenFalse))
      }
      case "isset":
      case "empty":
        for (const v of n.variables ?? (n.expression ? [n.expression] : [])) this.expr(v, env)
        return []
      case "assign": {
        const v = this.expr(n.right, env)
        if (n.operator === "=" && n.left?.kind === "variable" && typeof n.left.name === "string") {
          const t = n.right?.kind === "variable" || n.right?.kind === "name" ? this.classOf(n.right.kind === "variable" ? n.right : null) : this.classOf(n.right)
          if (t) this.varTypes.set(n.left.name.toLowerCase(), t)
          else this.varTypes.delete(n.left.name.toLowerCase())
        }
        if (n.operator === "=" || n.operator === "??=") this.assignTo(n.left, v, env, n.operator === "??=")
        if (n.operator === "=" && n.left?.kind === "variable" && typeof n.left.name === "string" && leadingLiteral(n.right)) this.prefixedVars.set(n.left.name.toLowerCase(), true)
        if (n.operator === "=" && n.left?.kind === "variable" && typeof n.left.name === "string") {
          // `$name = $real ? str_replace('\\', '/', $real) : ''`
          const given = n.right?.kind === "retif" && n.right.trueExpr && n.right.falseExpr?.kind === "string" ? n.right.trueExpr : n.right
          const r = given?.kind === "call" && /^(?:realpath|wp_normalize_path|trim|rtrim|untrailingslashit|trailingslashit|str_replace|wp_unslash|stripslashes|urldecode|rawurldecode)$/.test(lower(nameOf(given.what))) ? given.arguments?.[given.what && lower(nameOf(given.what)) === "str_replace" ? 2 : 0] : null
          const src = r?.kind === "variable" && typeof r.name === "string" ? r.name.toLowerCase() : null
          const whole = n.right?.kind === "call" && lower(nameOf(n.right.what)) === "parse_url" && n.right.arguments?.length === 1 ? keyOf(this.unwrap(n.right.arguments[0])) : null
          if (whole) this.urlParts.set(n.left.name.toLowerCase(), whole)
          else this.urlParts.delete(n.left.name.toLowerCase())
          if (src) this.aliases.set(n.left.name.toLowerCase(), src)
          else this.aliases.delete(n.left.name.toLowerCase())
        }
        // `$x = ['type' => 'a', 'text' => $input]`: remember each literal key.
        const target = keyOf(n.left)
        if (n.operator === "=" && target && n.right?.kind === "array") {
          for (const k of env.keysUnder(target)) if (k.startsWith(`${target}[`) || k.startsWith(`${target}->`)) env.delete(k)
          for (const item of n.right.items ?? []) {
            if (item?.kind === "entry" && (item.key?.kind === "string" || item.key?.kind === "number")) {
              env.set(`${target}[${String(item.key.value).toLowerCase()}]`, this.expr(item.value, env))
            }
          }
        } else if (n.operator === "=" && target) {
          for (const k of env.keysUnder(target)) if (k.startsWith(`${target}[`)) env.delete(k)
        }
        else if (n.operator === ".=") {
          this.assignTo(n.left, this.concat([n.left, n.right], env, n), env)
        } else if (n.operator !== "=" && n.operator !== "??=") this.assignTo(n.left, [], env)
        if (n.operator === "=" && target) {
          const fn = n.right?.kind === "closure" || n.right?.kind === "arrowfunc" ? n.right : null
          if (fn) this.closures.set(target, fn)
          else if (this.closures.size) this.closures.delete(target)
        }
        return v
      }
      case "assignref":
        return this.expr({ kind: "assign", left: n.left, right: n.right, operator: "=" }, env)
      case "array": {
        const out: Value[] = []
        let i = 0, sure = true
        for (const item of n.items ?? []) {
          if (!item) continue
          if (item.kind === "variadic" || item.unpack) {
            // [...$this->head(), 'k' => 1]: words stay the keys they were, numbers are given out anew.
            out.push(this.expr(item.kind === "variadic" ? item.what : item.value ?? item, env).map((f) => (/^\d/.test(f.at ?? "") ? { ...f, at: undefined } : f)))
            sure = false
          }
          else if (item.kind === "entry" && item.key) {
            this.expr(item.key, env)
            out.push(put(this.expr(item.value, env), litKey(item.key)))
          } else out.push(put(this.expr(item.kind === "entry" ? item.value : item, env), sure ? String(i++) : null))
        }
        return merge(...out)
      }
      case "include": {
        const v = this.expr(n.target, env)
        this.sink("include", v, n.target, n, n.require ? "require" : "include")
        // Run the included code here, in this scope: legacy apps pass request data
        // between files through plain variables ($html set in one file, echoed in another).
        if (this.includeDepth < 3) {
          const hits = this.project.resolveInclude(this.file, n.target).filter((h) => !this.including.has(h.file))
          if (hits.length) {
            const outs: Env[] = []
            // Every page of an app starts by including the same files. With the same data in scope they do
            // the same thing: run them once per pass and repeat only what they wrote.
            const known = this.summary ? null : this.project.includeRuns
            for (const h of hits) {
              const key = known ? `${h.file}|${this.includeDepth}|${this.cls}|${taintOf(env, this.project.factIds, this.project.reads(h.file))}` : ""
              const ran = known?.get(key)
              if (ran !== undefined) {
                if (ran) {
                  const e = cloneEnv(env)
                  for (const [k, v] of ran) if (v === undefined) e.delete(k); else e.set(k, v)
                  outs.push(e)
                }
                continue
              }
              const start = cloneEnv(env)
              const ctx = new Ctx(this.project, h.file, h.content, this.summary, this.includeDepth + 1, new Set([...this.including, this.file, h.file]))
              ctx.cls = this.cls
              const out = ctx.block(h.ast.children ?? [], start)
              if (out) outs.push(out)
              const wrote = out?.delta(env)
              if (known && (!out || wrote)) known.set(key, wrote ?? null)
            }
            if (outs.length) {
              env.adopt(mergeEnvs(outs))
            }
          }
        }
        return []
      }
      case "eval": {
        const v = this.expr(n.source, env)
        this.sink("code", v, n.source, n, "eval")
        return []
      }
      case "shell": {
        const v = this.concat((n.value?.value ?? []).map((p: Node) => p.expression ?? p), env, n)
        this.sink("cmd", v, n, n, "`backticks`")
        return v
      }
      case "print": {
        const v = this.expr(n.expression, env)
        this.sink("xss", v, n.expression, n, "print")
        return []
      }
      case "exit": {
        const v = this.expr(n.expression ?? n.status, env)
        if (n.expression && n.expression.kind !== "number") this.sink("xss", v, n.expression, n, n.useDie ? "die" : "exit")
        return []
      }
      case "closure":
      case "arrowfunc": {
        // Captured variables carry their data into the closure body.
        const inner: Env = new EnvMap()
        for (const u of n.uses ?? []) if (typeof u.name === "string") inner.set(u.name.toLowerCase(), env.get(u.name.toLowerCase()) ?? [])
        if (n.kind === "arrowfunc") for (const [k, v] of env) inner.set(k, v)
        for (const [i, v] of (this.project.routeClosures.get(n) ?? []).entries()) if (v.length) inner.set(lower(String(n.arguments?.[i]?.name?.name ?? n.arguments?.[i]?.name ?? "")), v)
        const ctx = new Ctx(this.project, this.file, this.content, null)
        ctx.checkedInput = this.checkedInput
        if (n.kind === "arrowfunc") ctx.expr(n.body, inner)
        else ctx.block(n.body?.children ?? [], inner)
        return []
      }
      case "match": {
        this.expr(n.cond, env)
        let out: Value = []
        // `match ($sort) { 'name', 'date' => … }`: in that arm the value is one of those.
        const on = keyOf(this.unwrap(n.cond))
        for (const arm of n.arms ?? []) {
          const listed = on && arm.conds?.length && arm.conds.every((c: Node) => c.kind === "string" || c.kind === "number")
          out = merge(out, this.expr(arm.body, listed ? this.validate(cloneEnv(env), [on]) : env))
        }
        return out
      }
      case "new":
        return this.newExpr(n, env)
      case "call":
        return this.call(n, env)
      case "yield":
      case "yieldfrom": {
        // A generator hands out what it yields.
        const v = this.expr(n.value ?? n.expression, env)
        if (this.summary && v.length) this.summary.returns = merge(this.summary.returns, withStep(v, { line: lineOf(n), text: "yield", file: this.file }))
        return []
      }
      case "namedargument":
        return this.expr(n.value, env)
      default:
        return []
    }
  }

  /** String building. Escaping for a quoted SQL literal only counts when the part sits between quotes. */
  private concat(parts: Node[], env: Env, at: Node): Value {
    let out: Value = []
    // All literal SQL text so far; a value sits inside an SQL string literal when an odd
    // number of unescaped quotes precede it ('…%{$x}%…' included).
    let sqlSoFar = ""
    // The same text with the quotes of the markup, to see where in the page a value lands.
    let markup = ""
    let ownBase = false
    // The text so far with unknown pieces as \0: does it already name the site?
    let before = ""
    const open = (text: string, q: string) => (text.replace(/\\./g, "").split(q).length - 1) % 2 === 1
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i]
      if (p?.kind === "string") {
        sqlSoFar += String(p.value)
        markup += String(p.value)
        before += String(p.value)
        continue
      }
      let v = this.expr(p, env)
      if (i === 0) ownBase = !v.length && p?.kind !== "number" && !(parts[1]?.kind === "string" && /^:?\/\//.test(String(parts[1].value)))
      if (v.length) {
        // $adminBase . $back: our own address comes first, so the value no longer chooses the site.
        if (ownBase) v = v.map((f) => ({ ...f, safe: new Set<SafeKind>([...f.safe, "redirect", "ssrf"]) }))
        if (before) v = v.map((f) => (f.safe.has("nodots") ? { ...f, safe: new Set<SafeKind>([...f.safe, "file", "include"]) } : f))
        if (/^\s*location\s*:\s*(?:mailto|tel|sms):/i.test(before)) v = makeSafe(v, ["redirect"])
        // $config->item('api_url') . $x is an address, whatever opens it.
        if (i === 1 && /url|uri|endpoint/i.test(exprText(parts[0]) + literalText(parts[0]?.arguments?.[0]))) v = makeSafe(v, ["file"])
        if (siteFixed(before)) v = makeSafe(v, /^(?:https?:)?\/\//i.test(before) ? ["redirect", "ssrf"] : ["redirect"])
        // $endpoint = '/restore?id=' . $id, 'lists/' . $id: whatever comes before it names the host.
        if (/^(?!\/\/)[^:\0]*\/(?!\/)/.test(before)) v = makeSafe(v, ["ssrf"])
        if (/^(?:\s*location\s*:\s*)?\/$/i.test(before)) v = v.map((f) => (f.noSlash ? { ...f, safe: new Set<SafeKind>([...f.safe, "redirect"]) } : f))
        const quoted = open(sqlSoFar, "'") || open(sqlSoFar, '"')
        // Escaped and between quotes: done, however the piece is glued into the query later.
        if (quoted) v = v.map((f) => (f.safe.has("sqlq") && !f.safe.has("sql") ? { ...f, safe: new Set<SafeKind>([...f.safe, "sql"]) } : f.param !== undefined && !f.safe.has("sql") ? { ...f, safe: new Set<SafeKind>([...f.safe, "inq"]) } : f))
        else v = v.map((f) => (f.safe.has("sqlq") && !f.safe.has("sql") ? { ...f, safe: new Set([...f.safe].filter((k) => k !== "sqlq")), weak: true } : f))
        if (markup) v = placed(v, markup).map((f) => (f.safe.has("mid") ? f : { ...f, safe: new Set<SafeKind>([...f.safe, "mid"]) }))
        out = merge(out, v)
      }
      markup += literalText(p) || "0"
      before += "\0"
      sqlSoFar += literalText(p) || "0"
    }
    return withStep(flat(out), this.step(at, "string"))
  }

  /** `$this->p` → (current class, p); `self::$p` / `Cls::$p` → (class, p). */
  /** The key an expression names: written here, or a parameter of this function as it was given. */
  private keyIn(n: Node, env?: Env): string | null {
    const lit = litKey(n)
    if (lit !== null || n?.kind !== "variable" || typeof n.name !== "string") return lit
    const [f, more] = env?.get(n.name.toLowerCase()) ?? []
    return f && !more && f.param !== undefined && f.param < 1000 && f.at === undefined && f.sel === undefined && !f.loose && !f.keys && f.steps.every((x) => x.text === `$${n.name}`) ? KEY_PARAM + f.param : null
  }

  private fieldOwner(n: Node): { cls: string; prop: string } | null {
    if ((n.kind === "propertylookup" || n.kind === "nullsafepropertylookup") && n.what?.kind === "variable" && n.what.name === "this") {
      const prop = nameOf(n.offset)
      return prop && this.cls ? { cls: this.cls, prop: prop.toLowerCase() } : null
    }
    if (n.kind === "staticlookup" && n.offset?.kind === "variable" && typeof n.offset.name === "string") {
      const w = n.what
      const cls = w?.kind === "selfreference" || w?.kind === "staticreference" ? this.cls : w?.kind === "name" ? String(w.name).split("\\").pop()!.toLowerCase() : ""
      return cls ? { cls, prop: n.offset.name.toLowerCase() } : null
    }
    return null
  }

  /** Name built with a literal prefix (`'block' . $type`): only a fixed family of callables is reachable. */
  private prefixed(n: Node, _env: Env): boolean {
    if (leadingLiteral(n)) return true
    // [$this, "display_view_{$mode}"] / [$obj, 'prefix_' . $x]
    if (n?.kind === "array" && n.items?.length === 2) {
      const m = n.items[1]?.kind === "entry" ? n.items[1].value : n.items[1]
      if (m && (m.kind === "string" || leadingLiteral(m))) return true
    }
    const k = n?.kind === "variable" && typeof n.name === "string" ? n.name.toLowerCase() : null
    return !!k && (this.prefixedVars.get(k) ?? false)
  }

  /** Env of the expression being evaluated (for sink-side checks). */
  private currentEnv: Env | null = null

  /** file_get_contents($x): a whole address from the request is a request made by the server, anything else a file. */
  private readSink(v: Value, arg: Node, at: Node, label: string) {
    const own = exprText(arg)
    if (literalText(arg) === "php://input") return
    // 'https://api.example.com/' . $x: the site is ours.
    if (/^(?:https?|ftp):\/\/[^/$]+\//i.test(leadingLiteral(arg))) return
    // $baseUrl . '/x?q=' . $q: an address of ours; the rest of it is not a file name.
    let first = arg
    while (first?.kind === "bin" && first.type === ".") first = first.left
    if (first?.kind === "encapsed") first = first.value?.[0]?.expression
    if (first !== arg && /url|uri|endpoint|host/i.test(exprText(first))) return this.sink("ssrf", v, arg, at, label)
    const checked = arg?.kind === "variable" && typeof arg.name === "string" &&
      new RegExp(`\\$${arg.name}\\s*=\\s*filter_var\\([^;]*FILTER_VALIDATE_URL|filter_var\\(\\s*\\$${arg.name}\\s*,\\s*FILTER_VALIDATE_URL`).test(this.content)
    // $u['scheme'] . '://' . $u['host']
    const rebuilt = /:\/\//.test(literalText(arg))
    const isUrl = (f: Fact) => !f.safe.has("mid") && !f.safe.has("ssrf") && (checked || rebuilt || URL_WORD.test(own) || URL_WORD.test(f.src ?? "") || f.steps.some((x) => URL_WORD.test(x.text)))
    this.sink("ssrf", v.filter(isUrl), arg, at, label)
    // $verifyUrl = $base . '?key=' . $_GET['key']: part of an address, not of a file name.
    if (label !== "getimagesize()") this.sink("file", v.filter((f) => !isUrl(f) && !(arg?.kind === "variable" && f.safe.has("mid") && URL_WORD.test(own))), arg, at, label)
  }

  /** Fields `$request->validate()` has held to a kind or a narrow pattern earlier in this function. */
  private checkedInput = new Set<string>()

  /** The literal rules of a Laravel rules array, by field. */
  private rulesOf(n: Node): [string, string][] {
    return (n?.items ?? []).flatMap((it: Node): [string, string][] => {
      const key = it?.key?.kind === "string" ? String(it.key.value) : ""
      return key ? [[key, it?.value?.kind === "array" ? (it.value.items ?? []).map((x: Node) => literalText(x?.value ?? x)).join("|") : literalText(it?.value)]] : []
    })
  }

  /** `$request->input('version')` after its rule, in this function or in the form request's rules(). */
  private checked(field: string, request: Node): boolean {
    if (this.checkedInput.has(field)) return true
    const rules = this.project.returnedArray(this.classOf(request), "rules")
    return rules?.kind === "array" && this.rulesOf(rules).some(([k, r]) => k === field && ruleHolds(r))
  }
  /** The same of a rule that leaves only the path of an address open. */
  private siteChecked(field: string, request: Node): boolean {
    if (this.checkedInput.has(`site:${field}`)) return true
    const rules = this.project.returnedArray(this.classOf(request), "rules")
    return rules?.kind === "array" && this.rulesOf(rules).some(([k, r]) => k === field && ruleFixesSite(r))
  }

  /** An HTTP client by its class or by how the chain starts: `new Client` (Guzzle), Laravel's `Http::…->`, `createGuzzleClient()`. */
  private isHttpClient(n: Node): boolean {
    if (/GuzzleHttp|HttpClient/.test(this.content) && /^(?:guzzle)?(?:http)?client(?:interface)?$/i.test(this.classOf(n) ?? "")) return true
    for (let c = n; c; c = c.kind === "call" || c.kind === "propertylookup" || c.kind === "nullsafepropertylookup" ? c.what : null) {
      if (c.kind === "call" && /^create(?:guzzle|http)\w*client$|^httpclient$/i.test(nameOf(c.what?.offset ?? c.what))) return true
      if (c.kind === "staticlookup") return /^Http$/i.test(shortName(nameOf(c.what))) && /Facades\\Http\b/.test(this.content)
    }
    return false
  }

  /** Symfony: `->add('name', TextType::class, ['constraints' => [new Assert\\Regex(…)]])` in the function that reads the form. */
  private constrained(field: string, at: number): boolean {
    if (!field) return false
    const own = this.content.slice(Math.max(0, this.content.lastIndexOf("function ", at)), at), add = own.search(new RegExp(`->add\\(\\s*['"]${field.replace(/\W/g, "\\$&")}['"]`))
    return add >= 0 && /\bnew\s+(?:\w+\\)*(?:Regex|Choice|Uuid|Ulid|Ip|Type|Date|Range|Positive|Digits)\s*\(/.test(own.slice(add + 5).split(/->(?:add|getForm)\(/)[0]!)
  }

  /** Whether this function checks the type of an uploaded file (Laravel rules here or in its form request, or by hand). */
  private checksUpload(at: Node): boolean {
    const end = at?.loc?.start?.offset ?? 0
    const start = Math.max(this.content.lastIndexOf("function", end), 0)
    const rules = /mimes:|mimetypes:|extensions:|['"|]image['"|]|File::(?:types|image)|Rule::(?:file|imageFile)|(?:allowed|valid|white|permitted|accepted|supported)\w*(?:ext|type|mime)|(?:ext|type|mime)\w*(?:allowed|valid)|in_array\s*\([^;]*ext/i
    if (rules.test(this.content.slice(start, end))) return true
    // public function store(StorePhotoRequest $request): its rules() live in that class.
    const form = /function\s+\w+\s*\([^)]*?\b(\w+Request)\s+\$/.exec(this.content.slice(start, start + 600))?.[1]
    const held = (name: string) => { const info = this.project.methodOf(shortName(name), "rules"); return !info || rules.test(info.content) }
    if (form) return !/^(?:Http|Server|Symfony)?Request$/.test(form) && held(form)
    // A class that is handed the file: everyone who uses it holds the request to a type first.
    const cls = /\bRequest\b/.test(this.content) ? undefined : /\bclass\s+(\w+)/.exec(this.content)?.[1]
    if (!cls) return false
    const users = this.project.allFiles().filter((f) => f.content !== this.content && new RegExp(`\\b${cls}(?:\\s+\\$|::)|new\\s+${cls}\\b`).test(f.content))
    const forms = (c: string) => [...c.matchAll(new RegExp(`function\\s+\\w+\\s*\\(([^)]*\\b${cls}\\s+\\$[^)]*)\\)`, "g"))].map((m) => /\b(\w+Request)\s+\$/.exec(m[1]!)?.[1])
    return users.length > 0 && users.every((u) => { const fs = forms(u.content); return fs.length > 0 && fs.every((f) => !!f && held(f)) })
  }

  private args(n: Node, env: Env): Value[] {
    this.currentEnv = env
    return (n.arguments ?? []).map((a: Node) => this.expr(a?.kind === "variadic" ? a.what : a, env))
  }

  /** The text of exceptions that leave the code being read. */
  thrown: Value = []

  private newExpr(n: Node, env: Env): Value {
    const cls = lower(nameOf(n.what))
    const args = this.args(n, env)
    // $class = 'photosImport' . $id . 'Transport': one of the family, as with $this->{'show' . $x}().
    if (n.what?.kind === "variable" && !this.prefixed(n.what, env)) this.sink("code", this.expr(n.what, env), n.what, n, "new $class")
    if (/(?:^|\\)(?:redirectresponse|redirect)$/.test(cls)) this.sink("redirect", args[0] ?? [], n.arguments?.[0], n, `new ${nameOf(n.what)}`)
    if (/(?:^|\\)response$/.test(cls) && args[0]?.length && /<[a-z][^>]*>/i.test(literalText(n.arguments?.[0])) && !/json|text\/plain/i.test(this.content.slice(n.loc?.start?.offset ?? 0, n.loc?.end?.offset ?? 0))) this.sink("xss", args[0], n.arguments[0], n, `new ${nameOf(n.what)}`)
    if (/(?:^|\\)(?:splfileobject|splfileinfo|directoryiterator|ziparchive|binaryfileresponse)$/.test(cls)) this.sink("file", args[0] ?? [], n.arguments?.[0], n, `new ${nameOf(n.what)}`)
    if (/^(?:guzzle)?(?:http)?client$/.test(lower(shortName(cls) ?? "")) && /GuzzleHttp/.test(this.content))
      for (const item of n.arguments?.[0]?.items ?? []) if (/^base_ur[il]$/.test(literalText(item?.key))) this.sink("ssrf", this.expr(item.value, env), item.value, n, "new Client(base_uri)")
    if (/(?:^|\\)(?:soapclient)$/.test(cls)) this.sink("ssrf", args[0] ?? [], n.arguments?.[0], n, `new ${nameOf(n.what)}`)
    if (/(?:^|\\)imagick$/.test(cls)) this.readSink(args[0] ?? [], n.arguments?.[0], n, "new Imagick()")
    if (/(?:^|\\)pdo$/.test(cls)) return []
    const ctor = args.some((a) => a.length) ? this.project.methodOf(shortName(cls), "__construct") : null
    const made = ctor ? this.applyCallee(ctor, args, n, `new ${nameOf(n.what)}()`) : []
    // new Exception("no such page: $page"): getMessage() gives the text back.
    return /(?:exception|error)$/.test(cls) && !made.some((f) => f.at?.startsWith("->message")) ? merge(made, put(args[0] ?? [], "->message")) : made
  }

  /**
   * A filter constant handed to any call decides what comes back, whoever implements it:
   * phpMyFAQ's Filter::filterInput(INPUT_GET, 'id', FILTER_VALIDATE_INT) wraps filter_input with the
   * filter in a parameter, so the wrapper's own body cannot tell an integer from raw text.
   */
  private call(n: Node, env: Env): Value {
    let v = this.callInner(n, env)
    if (!v.length) return v
    if (n.what?.kind === "propertylookup" && exprText(n.what.what) === "$request" && n.arguments?.[0]?.kind === "string" && this.siteChecked(String(n.arguments[0].value), n.what.what)) v = makeSafe(v, ["ssrf", "redirect"])
    // self::sanitize_identifier($column), quoteTableName($t): a name made fit for SQL text.
    if (/^(?:sanitize|quote|escape|validate|check)_?\w*(?:identifier|column|table|field)(?:_?name)?s?$/i.test(nameOf(n.what?.offset ?? n.what))) v = makeSafe(v, ["sql", "sqlq"])
    const filters = (n.arguments ?? []).map((a: Node) => exprText(a) + nameOf(a)).join(" ")
    if (/FILTER_VALIDATE_(?:INT|FLOAT|BOOL|BOOLEAN|IP|EMAIL|MAC)\b|FILTER_SANITIZE_NUMBER_(?:INT|FLOAT)\b/.test(filters)) return []
    if (/FILTER_SANITIZE_(?:SPECIAL_CHARS|FULL_SPECIAL_CHARS|ENCODED)\b/.test(filters)) return makeSafe(v, /ENCODED/.test(filters) ? ENCODED : QUOTES_OUT)
    return v
  }

  private callInner(n: Node, env: Env): Value {
    const what = n.what
    const args = this.args(n, env)
    const line = lineOf(n)
    const argNodes: Node[] = n.arguments ?? []

    // Method calls: $obj->m(), Cls::m()
    if (what?.kind === "propertylookup" || what?.kind === "nullsafepropertylookup" || what?.kind === "staticlookup") {
      const method = lower(nameOf(what.offset))
      const recv = exprText(what.what)
      const recvAll = this.expr(what.what, env)
      if (!method) {
        // if (method_exists($this, $mode)) $this->$mode(): one of the controller's own actions.
        const own = recv === "$this" && /method_exists\s*\(\s*\$this\b/.test(this.content.slice(Math.max(0, (n.loc?.start?.offset ?? 0) - 400), n.loc?.start?.offset ?? 0))
        if (!own && !this.prefixed(what.offset, env)) this.sink("code", this.expr(what.offset, env), what.offset, n, "$obj->$method()")
        return []
      }
      if (method === "getmessage" && recvAll.length) return withStep(take(recvAll, "message"), { line, text: `${recv}->getMessage()`, file: this.file })
      if (CLEAN_REQUEST_METHODS.has(method) && REQUEST_RECEIVER.test(recv)) return []
      // Laravel: $request->validate(['a' => 'required|string']) and validated() of a form request give the checked fields.
      if (/^(?:validate|validated|safe)$/.test(method) && (REQUEST_RECEIVER.test(recv) || recv === "$this" && method === "validate" && /^\$request$/.test(exprText(argNodes[0])))) {
        const own = method === "validate" ? argNodes[recv === "$this" ? 1 : 0] : this.project.returnedArray(this.classOf(what.what), "rules")
        const label = `${recv}->${nameOf(what.offset)}()`
        if (own?.kind === "array" && recv === "$request") for (const [k, rules] of this.rulesOf(own)) if (ruleHolds(rules)) this.checkedInput.add(k); else if (ruleFixesSite(rules)) this.checkedInput.add(`site:${k}`)
        const fact = (at?: string): Fact => ({ src: label, safe: new Set(), steps: [{ line, text: label, file: this.file }], weak: false, ...(at === undefined ? {} : { at }) })
        if (own?.kind !== "array") return /validate/.test(method) || method === "safe" ? [fact()] : []
        if (own.partial) {
          const held = this.rulesOf(own).filter(([, r]) => ruleHolds(r)).map(([k]) => k)
          return held.length ? [{ ...fact(), held: new Set(held.map((k) => k.toLowerCase())) }] : [fact()]
        }
        return this.rulesOf(own).flatMap(([key, rules]) => (/[.*]/.test(key) || TYPED_RULE.test(rules) || ruleHolds(rules) ? [] : [fact(key)]))
      }
      if (recv === "$request" && argNodes[0]?.kind === "string" && this.checked(String(argNodes[0].value), what.what)) return []
      const fw = frameworkCall(recv, method, argNodes[0]?.kind === "string" ? String(argNodes[0].value) : "", this.content)
      if (fw) {
        const label = `${recv}->${nameOf(what.offset)}(${argNodes[0]?.kind === "string" ? `'${argNodes[0].value}'` : ""})`
        // phpBB: a number by default gives a number back.
        if (method === "variable" && argNodes[1]?.kind === "number") return []
        // NukeViet: get_string('x', 'session') reads what the site itself has stored.
        if (method.startsWith("get_") && argNodes[1]?.kind === "string" && argNodes[1].value === "session") return []
        const vetted = method === "getdata" && this.constrained(literalText(what.what?.arguments?.[0]), Number(n.loc?.start?.offset ?? 0))
        return [{ src: label, safe: new Set<SafeKind>(vetted ? ["vetted"] : /^(?:variable|untrimmed_variable|get_title|get_editor|get_textarea)$/.test(method) ? ["xss"] : []), steps: [{ line, text: label, file: this.file }], weak: fw.weak }]
      }
      // Request input
      // `$this->files->get($path)` is Laravel's filesystem, not the request's uploads.
      // Laravel fills `attributes` from its own middleware (Symfony puts the route's parameters there).
      if (/request(?:\(\))?->attributes$/i.test(recv) && /\bIlluminate\\/.test(this.content)) return []
      if (SOURCE_METHODS.has(method) && REQUEST_RECEIVER.test(recv) && !(recv === "$request" && /\$request\s*=\s*\\?(?:Illuminate\\Support\\Facades\\)?Http::/.test(this.content)) && !(/->files$/i.test(recv) && !/req/i.test(recv))) {
        const label = `${recv}->${nameOf(what.offset)}(${argNodes[0]?.kind === "string" ? `'${argNodes[0].value}'` : ""})`
        // phpBB: a number by default gives a number back.
        if (method === "variable" && argNodes[1]?.kind === "number") return []
        // NukeViet: get_string('x', 'session') reads what the site itself has stored.
        if (method.startsWith("get_") && argNodes[1]?.kind === "string" && argNodes[1].value === "session") return []
        if (method === "get_typed_array" && /^(?:int|float|bool)$/i.test(literalText(argNodes[2]))) return []
        const fact: Fact = { src: label, safe: new Set<SafeKind>(/^(?:variable|untrimmed_variable|get_title|get_editor|get_textarea)$/.test(method) ? ["xss"] : []), steps: [{ line, text: label, file: this.file }], weak: false }
        const filter = joomlaFilter(method, argNodes, this.content)
        if (/^u?int(?:eger)?$|^(?:float|double|bool(?:ean)?)$/.test(filter)) return []
        // Letters, digits, dots, dashes, underscores; no dot in front. It can still name a class or a function.
        return /^(?:cmd|word|alnum)$/.test(filter) ? makeSafe([fact], [...ALL_SAFE].filter((k) => k !== "code")) : [fact]
      }
      if (SOURCE_METHODS.has(method) && /->(?:query|request|attributes|cookies|headers)$/i.test(recv) && /request/i.test(recv)) {
        const label = `${recv}->${nameOf(what.offset)}()`
        return [{ src: label, safe: new Set(), steps: [{ line, text: label, file: this.file }], weak: false }]
      }
      // Model fields: setters write, getters read (stored XSS across the project, see recordFieldWrite).
      if (recv !== "$this" && !REQUEST_RECEIVER.test(recv)) {
        const raw = String(nameOf(what.offset))
        const keyArg = argNodes[0]?.kind === "string" ? String(argNodes[0].value) : null
        if (KEYED_SET.test(method) && keyArg && args[1]?.length) this.recordFieldWrite(keyArg, args[1], n, recv)
        else if (/^set[A-Z_]/.test(raw) && args[0]?.length) this.recordFieldWrite(raw.slice(3), args[0], n, recv)
        if (MODEL_ARRAY_WRITE.test(method) && argNodes[0]?.kind === "array")
          for (const item of argNodes[0].items ?? []) if (item?.kind === "entry" && item.key?.kind === "string") this.recordFieldWrite(String(item.key.value), this.expr(item.value, env), n, recv, PERSIST_ARRAY.test(method))
        const read = KEYED_GET.test(method) && keyArg ? this.fieldRead(keyArg, n, recv) : /^get[A-Z_]/.test(raw) && !argNodes.length ? this.fieldRead(raw.slice(3), n, recv) : []
        if (read.length) return read
      }
      // Sanitizers as methods: $pdo->quote(), $db->escape(), $wpdb->prepare(), $mysqli->real_escape_string()
      // esc_like() only escapes % _ and \: the result still needs prepare() / esc_sql().
      if (method === "esc_like" || method === "escape_like_str") return withStep(merge(...args), { line, text: `${recv}->${method}()`, file: this.file })
      if (["quote", "escape", "escape_string", "real_escape_string", "escape_str", "prepare"].includes(method) && DB_RECEIVER.test(recv)) {
        // The project's own `prepare($text)` that hands back PDO's quote() of it.
        const own = this.project.methodOf(this.classOf(what.what), method), body = own?.content.slice(own.node.loc?.start?.offset ?? 0, own.node.loc?.end?.offset ?? 0) ?? ""
        if (own && /\breturn\s+[$\w>()-]+->quote\(\s*(?:\(string\)\s*)?\$\w+\s*\)\s*;/.test(body) && !/->(?:prepare|query|exec)\(/.test(body)) return makeSafe(merge(...args), ["sql"])
        if (method === "prepare" && /wpdb/i.test(recv)) {
          const first = argNodes[0]
          if (args[0]?.length) this.sink("sql", args[0], first, n, "$wpdb->prepare")
          return makeSafe(merge(...args.slice(1)), ["sql"])
        }
        if (method === "prepare") {
          this.sink("sql", args[0] ?? [], argNodes[0], n, `${recv}->prepare`)
          return []
        }
        return escaped(merge(...args), method, SANITIZERS[method] ?? ["sqlq"])
      }
      // Query builders given one raw SQL fragment: $query->where("id = " . $x) (Joomla, Doctrine DBAL, CI).
      const built = (v: Value) => v.some((f) => f.steps.some((x) => /^string$|^(?:sprintf|vsprintf|implode|join|str_replace|strtr)\(\)$/.test(x.text)))
      if (/^(?:where|orwhere|andwhere|having|orhaving|order|orderby|addorderby|group|groupby|set|join|innerjoin|leftjoin|rightjoin|outerjoin|select|from)$/.test(method) &&
        (argNodes.length === 1 || /orderby$/.test(method) && argNodes.length === 2) && (argNodes[0]?.kind === "bin" || argNodes[0]?.kind === "encapsed") &&
        (/query|qb|builder|db|::find\(\)/i.test(recv) || /^\$q\d?(?:->|$)/.test(recv) && /getQuery\(|createQueryBuilder\(/.test(this.content))) {
        this.sink("sql", args[0] ?? [], argNodes[0], n, `${recv}->${nameOf(what.offset)}()`)
        return []
      }
      // Pimcore listings: a condition is SQL, its values come after it.
      if (/^(?:setcondition|addconditionparam)$/.test(method) && built(args[0] ?? [])) {
        this.sink("sql", args[0], argNodes[0], n, `${recv}->${nameOf(what.offset)}()`)
        return []
      }
      // TYPO3: every part of the query is SQL.
      if (/^exec_(?:select|update|delete)\w*query\w*$/.test(method)) {
        for (const [i, a] of argNodes.entries()) if (args[i]?.length && a?.kind !== "array") this.sink("sql", args[i], a, n, `${recv}->${nameOf(what.offset)}()`)
        return []
      }
      // $conn->Execute($sql) of ADOdb, not $statement->execute($values).
      if (method === "execute" && args[0]?.length && argNodes[0]?.kind !== "array" && DB_RECEIVER.test(recv) && !/st(?:mt|h|atement)?\b|prepare/i.test(recv) && (SQL_TEXT.test(literalText(argNodes[0])) || built(args[0]))) {
        this.sink("sql", args[0], argNodes[0], n, `${recv}->${nameOf(what.offset)}()`)
        return []
      }
      // SQL
      // An ORM call handed an array ($repo->update(['units' => $units], $id)): values are bound, not SQL text.
      if (SQL_METHODS.has(method) && argNodes[0]?.kind === "array") return []
      if (SQL_METHODS.has(method)) {
        const sqlLike = SQL_TEXT.test(literalText(argNodes[0]))
        // $socialLink->update($request->validated()): columns of a model, not a query.
        if (method === "update" && this.isColumns(argNodes[0], n)) return []
        const dbLike = DB_RECEIVER.test(recv) || what.what?.kind === "offsetlookup" && DB_RECEIVER.test(literalText(what.what.offset)) || /^(?:DB|\\?Illuminate\\Support\\Facades\\DB)$/i.test(recv)
        // whereRaw(), orderByRaw()…: the name says that what follows is SQL.
        if ((sqlLike || dbLike || method.endsWith("raw") && method !== "raw") && (!SQL_METHOD_NEEDS_DB.has(method) || dbLike || sqlLike) && (!SQL_METHOD_NEEDS_TEXT.has(method) || sqlLike || built(args[0] ?? []))) {
          // whereRaw(...like('name', $x)): of the two it gives back, the second is bound.
          this.sink("sql", argNodes[0]?.kind === "variadic" ? take(args[0] ?? [], "0") : args[0] ?? [], argNodes[0], n, `${recv}->${nameOf(what.offset)}()`)
          return this.storedRead(argNodes[0], n)
        }
      }
      // PrestaShop's Db::getInstance()->executeS($sql), Moodle's $DB->get_records_sql($sql), Yii's createCommand($sql).
      if ((/^\\?Db::getInstance\(\)$/.test(recv) && /^(?:executes|execute|getrow|getvalue|query)$/.test(method)) || (/^\$DB$/.test(recv) && /^(?:get|count|record|delete)_?\w*_sql$|^execute$/.test(method)) || (method === "createcommand" && /db$|connection(?:\(\))?$/i.test(recv))) {
        this.sink("sql", args[0] ?? [], argNodes[0], n, `${recv}->${nameOf(what.offset)}()`)
        return []
      }
      // Laravel's File facade is the bare filesystem (Storage keeps paths inside its disk).
      if (/^\\?(?:Illuminate\\Support\\Facades\\)?File$/.test(recv) && /^(?:get|put|delete|append|prepend|move|copy|deletedirectory|makedirectory|files|allfiles|directories|lines|sharedget|cleandirectory)$/.test(method)) {
        this.sink("file", merge(args[0] ?? [], /^(?:move|copy)$/.test(method) ? args[1] ?? [] : []), argNodes[0], n, `${recv}::${nameOf(what.offset)}()`)
        return []
      }
      if (/^(?:download|file|streamdownload)$/.test(method) && /^response\(\)$|^\\?Response$/.test(recv) && method !== "streamdownload") {
        this.sink("file", args[0] ?? [], argNodes[0], n, `${recv}->${nameOf(what.offset)}()`)
        return []
      }
      if (/^(?:open|extractto)$/.test(method) && args[0]?.length && (/^ziparchive$/i.test(shortName(this.classOf(what.what) ?? "")) || /zip/i.test(recv) && /\bZipArchive\b/.test(this.content))) {
        this.sink("file", args[0], argNodes[0], n, `${recv}->${nameOf(what.offset)}()`)
        return []
      }
      // View::make('post', ['body' => $x]), $twig->render('post.twig', […]), $this->load->view('post', $data)
      if (/^(?:render|renderpartial|renderajax|renderview|renderform|make|view|display|fetch|first)$/.test(method) && argNodes[0]?.kind === "string" && args[1]?.length && (method !== "make" && method !== "first" || /view/i.test(recv)))
        this.view(String(argNodes[0].value), args[1], argNodes[1], n, `${recv}->${nameOf(what.offset)}('${argNodes[0].value}')`)
      // view('post')->with('body', $x)
      if (method === "with" && args.some((a) => a.length)) {
        let on = what.what
        while (on?.kind === "call" && on.what?.kind === "propertylookup") on = on.what.what
        const key = argNodes[0]?.kind === "string" ? String(argNodes[0].value) : null
        if (on?.kind === "call" && lower(nameOf(on.what)) === "view" && on.arguments?.[0]?.kind === "string") this.view(String(on.arguments[0].value), key ? put(args[1] ?? [], key) : args[0]!, argNodes[1] ?? argNodes[0], n, `view('${on.arguments[0].value}')`)
      }
      // A template made of what the visitor sent runs it.
      if ((method === "createtemplate" && /twig|environment|\$this$/i.test(recv)) || (method === "render" && /^\\?(?:Illuminate\\Support\\Facades\\)?Blade$/.test(recv)) || (/^(?:fetch|display)$/.test(method) && /^(?:string|eval):/.test(leadingLiteral(argNodes[0])))) {
        this.sink("code", args[0] ?? [], argNodes[0], n, `${recv}->${nameOf(what.offset)}()`)
        return []
      }
      // WP_Filesystem: the WordPress way to read and write files.
      if (/filesystem|wp_fs|\$fs$/i.test(recv)) {
        const fsArg: Record<string, number[]> = { get_contents: [0], get_contents_array: [0], put_contents: [0], delete: [0], move: [0, 1], copy: [0, 1], mkdir: [0], rmdir: [0], chmod: [0], touch: [0] }
        for (const i of fsArg[method] ?? []) this.sink("file", args[i] ?? [], argNodes[i], n, `${recv}->${method}()`)
        if (method === "get_contents" || method === "get_contents_array") return []
      }
      // A result set hands out the rows it was read with ($result->fetch_assoc()).
      if (/^fetch(?:_?(?:assoc|array|row|object|all|column|one))?$|^fetchall(?:associative)?$|^row_array$|^result_array$/i.test(method)) {
        const recvVal = flat(recvAll.filter((f) => f.src))
        if (recvVal.length) return withStep(recvVal, { line, text: `${recv}->${method}()`, file: this.file })
      }
      // Any object that carries request data hands it out through its getters ($data->get_param('x')).
      if (SOURCE_METHODS.has(method)) {
        const recvVal = flat(recvAll.filter((f) => f.src))
        if (recvVal.length) return withStep(recvVal, { line, text: `${recv}->${nameOf(what.offset)}()`, file: this.file })
      }
      if (method === "set_role" || method === "add_role" || method === "add_cap") {
        this.sink("privesc", args[0] ?? [], argNodes[0], n, `${recv}->${method}()`)
        return []
      }
      // setUrl() is a fetch only on an HTTP client; on a bookmark or an entry it stores a link (wallabag, shaarli).
      if (method === "setopt" || (method === "seturl" && /curl|http|client|request|fetch|guzzle/i.test(recv))) this.sink("ssrf", args[method === "setopt" ? 1 : 0] ?? [], argNodes[method === "setopt" ? 1 : 0], n, `${recv}->${method}()`)
      if (/^getclient(?:originalname|originalextension|filename)$/.test(method) && !args.length) {
        // The name the client gave the file. Symfony drops its folders; PSR-7 does not.
        const safe = ALL_SAFE.filter((k) => k !== "upload" && !(method === "getclientfilename" && k === "file"))
        const label = `${recv}->${nameOf(what.offset)}()`
        return [{ src: label, safe: new Set<SafeKind>(safe), steps: [{ line, text: label, file: this.file }], weak: false }]
      }
      if (/^(?:storeas|storepubliclyas|putfileas|move|moveto)$/.test(method)) {
        const named = merge(...args).filter((f) => /->getClient/.test(f.src ?? ""))
        if (named.length) {
          const shape = argNodes.map((a) => `${exprText(a)} ${literalText(a)}`).join(" ")
          const web = method === "move" || method === "moveto" ? !/storage_path|sys_get_temp_dir|tmp|cache/i.test(shape) : method === "storepubliclyas" || /public/i.test(shape)
          if (web && !this.checksUpload(n)) this.sink("upload", named, argNodes[argNodes.length - 1], n, `${recv}->${nameOf(what.offset)}()`)
          return []
        }
      }
      if (/^(?:request|get|post|put|delete|head|patch|getasync|postasync)$/.test(method) && (/(?:client|guzzle|http)$/i.test(recv) || /^\\?(?:Illuminate\\Support\\Facades\\)?Http::/.test(recv) || this.isHttpClient(what.what))) {
        const urlArg = method === "request" && !/url|uri|endpoint/i.test(exprText(argNodes[0]) || nameOf(argNodes[0])) && !/^https?:/i.test(leadingLiteral(argNodes[0])) ? 1 : 0
        this.sink("ssrf", args[urlArg] ?? [], argNodes[urlArg], n, `${recv}->${method}()`)
        return []
      }
      // Joomla: ArrayHelper::toInteger($ids) changes the list itself.
      if (method === "tointeger" && /ArrayHelper$/.test(recv)) { const k = keyOf(argNodes[0]); if (k) this.validate(env, [k]); return [] }
      if (method === "fromshellcommandline") this.sink("cmd", args[0] ?? [], argNodes[0], n, "Process::fromShellCommandline()")
      if (method === "load" && args[0]?.length && (/^domdocument$/i.test(shortName(this.classOf(what.what) ?? "")) || new RegExp(`${recv.replace(/\W/g, "\\$&")}\\s*=\\s*new\\s+\\\\?DOMDocument\\b`, "i").test(this.content))) this.readSink(args[0], argNodes[0], n, `${recv}->load()`)
      // Yii: redirect(['update', 'id' => $id]) names a route of the application.
      if (/^(?:redirect|redirectto|to|away)$/.test(method) && argNodes[0]?.kind !== "array" && !(argNodes[0]?.kind === "bin" && argNodes[0].type === "+") && /redirect|response|\$this$/i.test(recv)) this.sink("redirect", args[0] ?? [], argNodes[0], n, `${recv}->${method}()`)
      if (method === "loadxml" || method === "load") return []
      // Platform::importGPC($_POST['id'], 'integer', 0): made a number, by the type it was given.
      if (/^(?:import|get|param|request|input|post|query|cast|filter|clean|fetch|read|to)/.test(method) && argNodes.length > 1 && argNodes.slice(1).some((a: Node) => a?.kind === "string" && /^(?:int|integer|float|double|bool|boolean|bit)$/i.test(String(a.value)))) return []
      // Project method with a unique name
      // The project's own checked versions of a value: Kernel::safeReturn($url), $this->validateRedirectUrl($url).
      if (/^(?:safe|sanitize|clean|validate[d]?|normali[sz]e|whitelist|allowlist|allowed|ensure)[A-Z_]/.test(nameOf(what.offset)) && args.some((a) => a.length))
        return withStep(makeSafe(merge(...args), ["file", "include", "redirect", ...(/^(?:sanit|clean|escape)/.test(nameOf(what.offset)) ? ["xss" as const] : [])]), { line, text: `${recv}->${nameOf(what.offset)}()`, file: this.file })
      // PathGuard::resolveDir($root, $dir): a class whose only job this is.
      if (/(?:Path|File|Dir\w*|Fs)(?:Guard|Validator|Sanitizer|Jail|Sandbox)$|^(?:Safe|Secure)(?:Path|File)\w*$/.test(shortName(this.classOf(what.what) ?? "") ?? recv.replace(/^.*\\/, "")) || /(?:Path|File|Dir\w*)(?:Guard|Validator|Sanitizer|Jail|Sandbox)$/.test(recv.replace(/^.*\\/, "")))
        if (args.some((a) => a.length)) return withStep(makeSafe(merge(...args), ["file", "include"]), { line, text: `${recv}->${nameOf(what.offset)}()`, file: this.file })
      const cls = this.classOf(what.what)
      // CakePHP's $this->Number->format($x), a NumberFormatter: digits.
      if (method === "format" && /number(?:formatter)?$/i.test(recv)) return []
      const only = this.project.lookup(method, true)
      // `Yii::log()` is not the one `log()` this project wrote in some other class; `Cart::add()` may stand for CartService.
      const named = what.kind === "staticlookup" && what.what?.kind === "name" ? shortName(what.what.name) : ""
      // `Rel::insert()` of a model whose parent is the framework's is not the insert() of an installer either.
      const foreign = named && only?.cls && !only.cls.includes(named) && !named.includes(only.cls)
      const def = (cls && this.project.methodOf(cls, method)) || (foreign ? null : only)
      if (def) return this.applyCallee(def, args, n, `${recv}->${nameOf(what.offset)}()`, recvAll)
      return []
    }

    // Variable function: $f(...)
    if (what?.kind === "variable" || what?.kind === "offsetlookup" || what?.kind === "encapsed" || what?.kind === "bin") {
      const own = this.callBack(what.kind === "variable" || what.kind === "offsetlookup" ? what : null, args, env, n)
      if (own) return own
      if (!this.prefixed(what, env)) this.sink("code", this.expr(what, env), what, n, "$function()")
      return []
    }

    const fn = lower(nameOf(what))
    const label = `${nameOf(what)}()`
    if (["current_user_can", "user_can", "is_super_admin", "check_password_reset_key", "wp_check_password", "current_user_can_for_blog"].includes(fn)) this.guarded = true

    // Sources
    // Moodle's readers: the PARAM_ type decides what comes through. ThinkPHP's I('get.a').
    if (fn === "required_param" || fn === "optional_param") return MOODLE_TEXT.test(argNodes.map(exprText).join(" ")) ? [{ src: `${fn}('${literalText(argNodes[0])}')`, safe: new Set(), steps: [{ line, text: `${fn}()`, file: this.file }], weak: false }] : []
    if (fn === "i" && argNodes[0]?.kind === "string" && /^\w+$/.test(String(argNodes[0].value)) && /\bThink\\|\bextends\s+\w*(?:Controller|Action)\b/.test(this.content)) return [{ src: `I('${literalText(argNodes[0])}')`, safe: new Set<SafeKind>(["xss"]), steps: [{ line, text: "I()", file: this.file }], weak: false }]
    if (fn === "i" && /^(?:get|post|param|request|cookie|put)\./.test(literalText(argNodes[0]))) return [{ src: `I('${literalText(argNodes[0])}')`, safe: new Set(), steps: [{ line, text: "I()", file: this.file }], weak: false }]
    if ((fn === "file_get_contents" || fn === "fopen") && literalText(argNodes[0]) === "php://input") return [{ src: "php://input", safe: new Set(), steps: [{ line, text: "php://input", file: this.file }], weak: false }]
    if (fn === "filter_input") {
      const filter = exprText(argNodes[2]) + nameOf(argNodes[2])
      if (/FILTER_VALIDATE_(?:INT|FLOAT|BOOL|BOOLEAN|IP|EMAIL)|FILTER_SANITIZE_NUMBER/i.test(filter)) return []
      const safe = /FILTER_SANITIZE_(?:SPECIAL_CHARS|FULL_SPECIAL_CHARS|ENCODED)/i.test(filter) ? /ENCODED/i.test(filter) ? ENCODED : QUOTES_OUT : []
      return [{ src: `filter_input(${nameOf(argNodes[0])}, ${argNodes[1]?.kind === "string" ? `'${argNodes[1].value}'` : "…"})`, safe: new Set(safe), steps: [{ line, text: label, file: this.file }], weak: false }]
    }
    if (SOURCE_FUNCTIONS.has(fn) && (!this.project.lookup(fn, false) || ["getallheaders", "apache_request_headers"].includes(fn))) {
      if ((fn === "request" || fn === "input") && !argNodes.length) return []
      return [{ src: label, safe: new Set(), steps: [{ line, text: label, file: this.file }], weak: fn === "get_query_var" }]
    }
    if ((fn === "wp_insert_user" || fn === "wp_update_user" || fn === "wp_insert_post" || fn === "wp_update_post") && argNodes[0]) {
      // The whole request array as the object's fields: the client picks role / post_author / ID.
      const entries: Node[] | null = argNodes[0].kind === "array" && argNodes[0].items?.length && argNodes[0].items.every((i: Node) => i?.kind === "entry" && i.key?.kind === "string") ? argNodes[0].items : null
      const whole = (entries ? [] : args[0] ?? []).filter((f) => f.src && (f.at === undefined || f.at === "role") && /^\$_(?:POST|GET|REQUEST)$|->(?:get_params|get_json_params|get_body_params|all|input)\(\)$/i.test(f.src))
      if (whole.length) this.sink("privesc", whole, argNodes[0], n, `${label} with the whole request`)
      // A role entry chosen by the request.
      const target = keyOf(argNodes[0])
      const roleNode = argNodes[0].kind === "array" ? argNodes[0].items?.find((i: Node) => i?.kind === "entry" && i.key?.kind === "string" && /^(?:role|user_level|wp_capabilities)$/.test(i.key.value))?.value : null
      const role = roleNode ? this.expr(roleNode, env) : target ? env.get(`${target}[role]`) ?? [] : []
      // ['ID' => $own, 'display_name' => $name]: a name changes, not who gets into the account.
      if (fn === "wp_update_user" && entries) args[0] = merge(...entries.filter((i) => /^(?:ID|user_login|user_pass|user_email|role|user_activation_key)$/.test(i.key.value)).map((i) => this.expr(i.value, env)))
      if (role.length && fn.includes("user")) this.sink("privesc", role, roleNode ?? argNodes[0], n, `${label} role`)
    }
    if (fn === "define" && argNodes[0]?.kind === "string") {
      // Visible to the rest of this flow exactly as defined here.
      env.set(`#${String(argNodes[0].value)}`, args[1] ?? [])
      const src = args[1]?.find((f) => f.src)
      if (src) this.project.taintConstant(String(argNodes[0].value), { ...src, steps: keepSteps([...src.steps, { line, text: `define('${argNodes[0].value}')`, file: this.file }]) })
      return []
    }
    const here: Step = { line, text: label, file: this.file }
    // Functions that write into an argument.
    if (/^preg_match(?:_all)?$/.test(fn) && argNodes[2]) {
      const groups = literalText(argNodes[0]).match(/\((?!\?[:=!>])(?:\?P?<\w+>)?(?:[^()\\]|\\.)*\)/g) ?? []
      const text = flat(args[1] ?? [])
      const narrow = (g: string) => /^\((?:\?P?<\w+>)?(?:\\[dw]|\[(?:[\w-]|\\[wd-])+\]|[\w|-])(?:[+*?]|\{[\d,]+\})*(?:[\w|-]|\\[dw](?:[+*?]|\{[\d,]+\})*)*\)$/.test(g)
      // Each group by its number and name; one that takes only digits or word characters carries nothing.
      const all = fn === "preg_match_all" || !groups.length || /\([^()]*\((?!\?:)/.test(literalText(argNodes[0]))
      const got = all ? (groups.length && groups.every(narrow) ? [] : text) : merge(put(text, "0"), ...groups.flatMap((g, x) => {
        if (narrow(g)) return []
        const name = /^\(\?P?<(\w+)>/.exec(g)?.[1]
        return [put(text, String(x + 1)), ...(name ? [put(text, name)] : [])]
      }))
      this.assignTo(argNodes[2], withStep(got, here), env)
      return []
    }
    if (fn === "parse_str" && argNodes[1]) { this.assignTo(argNodes[1], withStep(args[0] ?? [], here), env); return [] }
    if (/^array_(?:push|unshift)$/.test(fn) && argNodes[0]) { this.assignTo(argNodes[0], withStep(merge(...args.slice(1)), here), env, true); return [] }
    if (/^(?:view|render_template|render)$/.test(fn) && argNodes[0]?.kind === "string" && args[1]?.length) this.view(String(argNodes[0].value), args[1], argNodes[1], n, `${fn}('${argNodes[0].value}')`)
    if (fn === "compact") {
      const names = argNodes.map((a) => (a?.kind === "string" ? String(a.value).toLowerCase() : "")).filter(Boolean)
      return withStep(merge(...names.map((x) => put(env.get(x) ?? [], x))), here)
    }
    if (fn === "extract" && args[0]?.length) {
      // Known keys become variables; those of a parameter are looked up when read (`render($file, $vars)`).
      const known = args[0].filter((f) => f.at !== undefined)
      for (const k of new Set(known.map((f) => f.at!.split(SEP)[0]))) env.set(k, withStep(take(known, k), here))
      const later = args[0].filter((f) => f.at === undefined && f.param !== undefined)
      if (later.length) env.set("#=extract", withStep(later, here))
    }
    if (fn === "curl_setopt_array") {
      for (const it of argNodes[1]?.kind === "array" ? argNodes[1].items ?? [] : []) if (it?.kind === "entry" && /CURLOPT_URL$/i.test(nameOf(it.key) || exprText(it.key))) this.sink("ssrf", this.expr(it.value, env), it.value, n, "curl_setopt_array(CURLOPT_URL)")
      return []
    }
    // settype($x, 'int') changes the variable itself.
    if (fn === "settype" && /^(?:int(?:eger)?|float|double|bool(?:ean)?|null)$/i.test(literalText(argNodes[1]))) {
      const k = keyOf(argNodes[0])
      if (k) this.validate(env, [k])
      return []
    }
    if (fn === "vsprintf" && argNodes[0]?.kind === "string") {
      const shape = String(argNodes[0].value), numeric = numbersOf(shape)
      if (argNodes[1]?.kind === "array") args[1] = merge(...(argNodes[1].items ?? []).map((it: Node, i: number) => (numeric.has(i + 1) ? [] : flat(this.expr(it?.kind === "entry" ? it.value : it, env)))))
      else if (!/%(?:\d+\$)?[-+ 0]*(?:'.)?\d*(?:\.\d+)?s/.test(shape)) args[1] = []
    }
    // array_map(escapeshellarg(...), $list) is array_map('escapeshellarg', $list).
    if (fn === "array_map" && argNodes[0]?.kind === "call" && argNodes[0].arguments?.length === 1 && argNodes[0].arguments[0]?.kind === "variadicplaceholder" && nameOf(argNodes[0].what)) argNodes[0] = { ...argNodes[0], kind: "string", value: nameOf(argNodes[0].what) }
    // Callbacks: what they do with the values, and what they return.
    if (/^(?:call_user_func|call_user_func_array|array_map|array_filter|array_walk|array_reduce|usort|uasort|iterator_apply|preg_replace_callback)$/.test(fn)) {
      const at = /^(?:array_filter|array_walk|array_reduce|usort|uasort|preg_replace_callback)$/.test(fn) ? 1 : 0
      const cb = argNodes[at]
      if (cb && !(cb.kind === "string" && (CLEAN_FUNCTIONS.has(lower(String(cb.value))) || lower(String(cb.value)) in SANITIZERS))) {
        const list = argNodes[1]?.kind === "array" ? (argNodes[1].items ?? []).map((it: Node) => this.expr(it?.kind === "entry" ? it.value : it, env)) : Array.from({ length: 6 }, (_, i) => take(args[1] ?? [], String(i)))
        const given = fn === "call_user_func" ? args.slice(1) : fn === "call_user_func_array" ? list : fn === "array_map" ? args.slice(1).map((a) => take(a, null)) : fn === "array_reduce" ? [args[2] ?? [], take(args[0] ?? [], null)] : fn === "preg_replace_callback" ? [args[2] ?? []] : [take(args[0] ?? [], null), fn === "array_filter" || fn === "array_walk" ? [] : take(args[0] ?? [], null)]
        const ret = given.some((v: Value) => v.length) ? this.callBack(cb, given, env, n) : null
        if (ret && /^(?:call_user_func|call_user_func_array|array_map|array_reduce)$/.test(fn)) return withStep(fn === "array_map" || fn === "array_reduce" ? flat(ret) : ret, here)
        if (fn === "preg_replace_callback") return withStep(args[2] ?? [], here)
      }
    }
    // extract($_GET) / parse_str($x) overwrite arbitrary variables.
    if (fn === "extract" || (fn === "parse_str" && argNodes.length === 1)) {
      // extract($_POST) lets the client set any local variable ($is_admin, $user_id...). extract() of
      // shortcode_atts() or of a template's own args only sets known keys.
      const direct = argNodes[0]?.kind === "variable" && /^_(?:GET|POST|REQUEST|COOKIE|SERVER)$/i.test(String(argNodes[0].name)) ||
        (fn === "parse_str" && args[0]?.some((f) => f.src))
      if (direct && args[0]?.length) this.sink("code", args[0], argNodes[0], n, label)
      return []
    }

    // Sinks
    const sinks = FUNCTION_SINKS[fn]
    if (sinks && !this.project.lookup(fn, false)) {
      for (const s of sinks) {
        const i = s.arg === "last" ? args.length - 1 : s.arg
        if (i < 0 || i >= args.length) continue
        let kind = s.kind
        if (/^v?printf$/.test(fn) && i > 0 && argNodes[0]?.kind === "string") {
          const shape = String(argNodes[0].value), numeric = numbersOf(shape)
          if (fn === "printf" ? numeric.has(i) : !/%(?:\d+\$)?[-+ 0]*(?:'.)?\d*(?:\.\d+)?s/.test(shape)) continue
        }
        // pg_query_params($sql, $values): no connection in front, so the second one is the bound values.
        if (fn === "pg_query_params" && i === 1 && args.length < 3) continue
        if (kind === "code" && fn.startsWith("call_user_func") && this.prefixed(argNodes[i], env)) continue
        if (kind === "code" && fn.startsWith("call_user_func") && /^\[\s*\$this\s*,|^array\s*\(\s*\$this\s*,/.test(this.content.slice(argNodes[i]?.loc?.start?.offset ?? 0, (argNodes[i]?.loc?.start?.offset ?? 0) + 40)) &&
          /method_exists\s*\(\s*\$this\b/.test(this.content.slice(Math.max(0, (n.loc?.start?.offset ?? 0) - 400), n.loc?.start?.offset ?? 0))) continue
        // A tainted callback in array_map/usort only matters as the callable.
        if ((fn === "array_map" || fn === "usort") && argNodes[i]?.kind !== "variable") continue
        if (fn === "unserialize" && argNodes[1] && /allowed_classes/.test(literalText(argNodes[1]) + JSON.stringify(argNodes[1]).slice(0, 4000))) continue
        if (fn === "mail" && i === 4) kind = "cmd"
        if (fn === "proc_open" && this.isList(argNodes[0], n)) continue
        // The whole filter from a settings form is what the form is for; a name pasted into ours is not.
        if (kind === "ldap" && !args[i].some((f) => f.safe.has("mid") || f.steps.some((s) => /^(?:string|(?:\w*sprintf|implode|join|str_replace)\(\))$/.test(s.text)))) continue
        // Opening a URL chosen by the request is SSRF rather than path traversal.
        if (kind === "file" && /^(?:https?|ftp):\/\/[^/]+\//i.test(leadingLiteral(argNodes[i]))) continue
        if (kind === "file" && /^(?:https?|ftp):\/\//i.test(leadingLiteral(argNodes[i]))) kind = "ssrf"
        if (kind === "file" && URL_READERS.has(fn) && i === 0) {
          this.readSink(args[i], argNodes[i], n, label)
          continue
        }
        if (fn === "redirect" && i === 0 && !argNodes.length) continue
        if (kind === "privesc" && (leadingLiteral(argNodes[i]) || argNodes[i]?.kind === "bin" || argNodes[i]?.kind === "encapsed")) continue
        // Names of files are less than their contents.
        const v = /^(?:scandir|opendir|glob)$/.test(fn) ? args[i].map((f) => ({ ...f, weak: true })) : args[i]
        this.sink(kind, v, argNodes[i], n, label)
      }
      if (fn === "file_get_contents" || fn === "fread" || fn === "file") return []
      if (fn === "shell_exec" || fn === "exec" || fn === "system" || fn === "passthru") return []
      const sqlArg = sinks.find((s) => s.kind === "sql")
      if (sqlArg) {
        const i = sqlArg.arg === "last" ? args.length - 1 : sqlArg.arg
        const st = this.storedRead(argNodes[i], n)
        if (st.length) return st
      }
    }
    if (fn === "header") {
      const lead = leadingLiteral(argNodes[0])
      if (/^\s*location\s*:/i.test(lead) || (argNodes[0]?.kind !== "string" && !lead && args[0]?.length)) {
        if (!siteFixed(lead)) this.sink("redirect", args[0] ?? [], argNodes[0], n, "header('Location: …')")
      } else if (/^\s*refresh\s*:.*url\s*=\s*['"]?$/i.test(lead)) this.sink("redirect", args[0] ?? [], argNodes[0], n, "header('Refresh: …')")
      return []
    }
    // pcntl_exec('/bin/sh', ['-c', $x])
    if (fn === "pcntl_exec" && /(?:^|\/)(?:ba|z|da)?sh$/.test(literalText(argNodes[0])) && args[1]?.length) this.sink("cmd", flat(args[1]), argNodes[1], n, label)
    // Dumped into the page as it is; the second argument asks for the text instead.
    if ((fn === "print_r" && argNodes.length === 1) || fn === "var_dump") this.sink("xss", flat(args[0] ?? []), argNodes[0], n, label)
    // Laravel: response('<p>' . $x), an HTML page unless told otherwise.
    if (fn === "response" && args[0]?.length && /<[a-z][^>]*>/i.test(literalText(argNodes[0])) && !/json|text\/plain/i.test(argNodes.slice(1).map(literalText).join(" "))) this.sink("xss", args[0], argNodes[0], n, label)
    if (fn === "curl_setopt") {
      if (/CURLOPT_URL/i.test(nameOf(argNodes[1]) || exprText(argNodes[1]))) this.sink("ssrf", args[2] ?? [], argNodes[2], n, "curl_setopt(CURLOPT_URL)")
      return []
    }
    // A hand-made HTML encoder: `<` becomes `&lt;` here, written inline or in the table just above.
    if (/^(?:str_i?replace|preg_replace|strtr)$/.test(fn)) {
      const table = argNodes[fn === "strtr" ? 1 : 0], inline = table?.kind !== "variable" && argNodes[1]?.kind !== "variable"
      const text = inline ? this.content.slice(n.loc?.start?.offset ?? 0, n.loc?.end?.offset ?? 0) : linesOf(this.content).slice(Math.max(0, line - 7), line).join("\n")
      if (/["']&lt;["']/.test(text)) return withStep(makeSafe(flat(args[fn === "strtr" ? 0 : 2] ?? []), ["xss"]), here)
    }
    // Taking every `<` out leaves no way to open a tag; quotes are still there.
    if (/^(?:str_replace|preg_replace)$/.test(fn) && /^(?:<|\W\\?<\W|\W\[(?:\\?[<>"'&])*<(?:\\?[<>"'&])*\]\+?\W)$/.test(literalText(argNodes[0])) && argNodes[1]?.kind === "string") return withStep(escaped(flat(args[2] ?? []), "strip_tags", ["xss"]), here)
    if (fn === "preg_replace" && /\/[a-z]*e[a-z]*$/i.test(literalText(argNodes[0]))) this.sink("code", args[1] ?? [], argNodes[1], n, "preg_replace /e")
    // preg_replace('/[^a-zA-Z0-9]/', '', $x): a character allowlist leaves nothing dangerous (raspap, freescout).
    if (fn === "preg_replace" && /^([#~/])\[\^[\w\\.\- ]+\]\+?\1[a-z]*$/i.test(literalText(argNodes[0])) && (literalText(argNodes[1]) === "" || argNodes[1]?.kind === "string" && /^[\w.-]*$/.test(String(argNodes[1].value))))
      // With spaces left, words can still follow a number in SQL that has no quotes around it.
      return / |\\s/.test(literalText(argNodes[0])) ? withStep(makeSafe(flat(args[2] ?? []), [...ALL_SAFE.filter((k) => k !== "sql"), "sqlq"]), here) : []
    // With slashes left in it still climbs nowhere once it stands behind a folder of ours.
    if (fn === "preg_replace" && /^([#~/])\[\^(?!.*(?:\.|\\[DWS]))[\w\\/\- ]+\]\+?\1[a-z]*$/i.test(literalText(argNodes[0])) && argNodes[1]?.kind === "string" && !argNodes[1].value)
      return withStep(makeSafe(flat(args[2] ?? []), [...ALL_SAFE.filter((k) => k !== "file" && k !== "include" && k !== "redirect"), "nodots"]), { line, text: label, file: this.file })
    // array_slice($files, 0, $limit): how many, not which.
    if (fn === "array_slice") return withStep(args[0] ?? [], { line, text: label, file: this.file })

    // array_map('intval', $ids), array_map(fn($x) => (int) $x, $ids): what the callback returns.
    if (fn === "array_map" && argNodes[1]) {
      const cb = argNodes[0]
      const named = cb?.kind === "string" ? lower(String(cb.value)) : cb?.kind === "call" && cb.arguments?.[0]?.kind === "variadicplaceholder" ? lower(nameOf(cb.what)) : ""
      if (named && CLEAN_FUNCTIONS.has(named)) return []
      if (named && named in SANITIZERS) return withStep(escaped(merge(...args.slice(1)), named, SANITIZERS[named]), { line, text: label, file: this.file })
      if (cb?.kind === "arrowfunc" && cb.body?.kind === "cast" && /^(?:int|integer|float|double|bool|boolean)$/.test(cb.body.type)) return []
    }
    // A query string: its values cannot choose the host or climb a path, and every value is URL-encoded.
    if (fn === "http_build_query") return withStep(makeSafe(merge(...args), ["ssrf", "redirect", "file", "include", "xss", "cmd"]), { line, text: label, file: this.file })

    // The project's own cleaners: sanitize_resolved_theme(), resolve_language(), clean_path().
    // nv_redirect_decrypt($x) opens only what was sealed here. openssl_decrypt() itself takes any key.
    if (/(?:^|_)decrypt/.test(fn) && !/^(?:openssl|mcrypt|sodium)_/.test(fn)) return withStep(makeSafe(merge(...args), ["vetted"]), { line, text: label, file: this.file })
    if (/^safe(?:_\w*(?:url|redirect|path|file)|[A-Z]\w*(?:Url|Redirect|Path|File))/.test(nameOf(what))) return withStep(makeSafe(merge(...args), ["file", "include", "redirect"]), { line, text: label, file: this.file })
    if (!(fn in SANITIZERS) && (/^(?:sanitize|resolve|clean|validate|normali[sz]e|whitelist|allowlist)_/i.test(fn) || /^(?:sanitize|validate|normali[sz]e)[A-Z]/.test(nameOf(what)))) return withStep(makeSafe(merge(...args), ["xss", "file", "include", "redirect"]), { line, text: label, file: this.file })
    // Project function
    const def = this.project.lookup(fn, false)
    if (def) {
      const out = this.applyCallee(def, args, n, label)
      // doArray($in, 'safe_escape', true): the value comes back from the function named there.
      const cb = out.length ? argNodes.findIndex((a, i) => i > 0 && a?.kind === "string" && /^\w{3,}$/.test(String(a.value)) && !args[i]?.length) : -1
      const named = cb > 0 ? lower(String(argNodes[cb].value)) : ""
      if (named && args[0]?.length && this.callsParam(def, cb)) {
        if (CLEAN_FUNCTIONS.has(named)) return []
        if (named in SANITIZERS) return escaped(out, named, SANITIZERS[named])
        const back = this.callBack(argNodes[cb], [args[0]], env, n)
        if (back && !back.length) return []
        const kept = back ? [...back[0].safe].filter((k) => back.every((f) => f.safe.has(k))) : []
        if (kept.length) return makeSafe(out, kept)
      }
      return out
    }

    if (fn === "filter_var") {
      const filter = exprText(argNodes[1]) + nameOf(argNodes[1])
      if (/FILTER_VALIDATE_(?:INT|FLOAT|BOOL|BOOLEAN|IP)|FILTER_SANITIZE_NUMBER/i.test(filter)) return []
      if (/FILTER_SANITIZE_(?:SPECIAL_CHARS|FULL_SPECIAL_CHARS|ENCODED)/i.test(filter)) return makeSafe(args[0] ?? [], /ENCODED/i.test(filter) ? ENCODED : QUOTES_OUT)
      return withStep(args[0] ?? [], { line, text: label, file: this.file })
    }
    if (fn === "pathinfo" && /PATHINFO_(?:FILENAME|EXTENSION)/.test(nameOf(argNodes[1]))) return makeSafe(args[0] ?? [], ["file", "include"])
    // Filters return the (possibly changed) value they were given: arg 1. Same for parse-args style helpers: arg 0.
    if (/^(?:apply_filters|apply_filters_ref_array|apply_filters_deprecated)$/.test(fn)) return withStep(args[1] ?? [], { line, text: label, file: this.file })
    if (/^(?:wp_parse_args|shortcode_atts|map_deep|wc_clean|wc_sanitize_textarea|stripslashes_deep|wp_slash|wp_unslash|maybe_serialize|wp_json_encode|array_merge_recursive|wp_list_pluck)$/.test(fn)) {
      const v = fn === "shortcode_atts" ? args[1] ?? [] : fn === "wp_list_pluck" ? args[0] ?? [] : merge(...args)
      return withStep(fn === "wc_clean" ? makeSafe(v, ["xss"]) : fn === "wp_json_encode" ? makeSafe(v, ["xss"]) : v, { line, text: label, file: this.file })
    }
    if (CLEAN_FUNCTIONS.has(fn)) return []
    // ENT_NOQUOTES leaves both quotes in; decoding undoes the escaping.
    if (/^html(?:specialchars|entities)$/.test(fn) && argNodes.slice(1).some((a: Node) => /ENT_NOQUOTES/.test(exprText(a) + nameOf(a)))) return withStep(escaped(merge(...args), "strip_tags", ["xss"]), { line, text: label, file: this.file })
    if (/^html(?:_entity|specialchars)_decode$/.test(fn)) return withStep(flat(args[0] ?? []).map((x) => ([...x.safe].some((k) => k.startsWith("esc:")) ? { ...x, safe: new Set([...x.safe].filter((k) => k !== "xss" && !k.startsWith("esc:"))) } : x)), { line, text: label, file: this.file })
    if (fn in SANITIZERS) return withStep(escaped(merge(...args), fn, SANITIZERS[fn]), { line, text: label, file: this.file })
    // sprintf: only arguments that land in a text conversion (%s) carry text; %d, %u, %f, %x… print a number.
    const shape = fn !== "sprintf" ? undefined : argNodes[0]?.kind === "string" ? String(argNodes[0].value)
      : argNodes[0]?.kind === "variable" && typeof argNodes[0].name === "string" ? knownText(this.content, `$${argNodes[0].name}`, lineOf(n)) : undefined
    if (shape !== undefined) {
      const numeric = numbersOf(shape)
      // sprintf('%s/page/%s', $baseUrl, $x), sprintf('https://ours/%s', $x): the site is chosen before $x comes.
      const lead = shape.slice(0, (/%[^%]/.exec(shape) ?? { index: shape.length }).index)
      const ours = siteFixed(lead) || /^(?:\s*location\s*:\s*)?%s[\w/]/i.test(shape) && !!argNodes[1] && argNodes[1].kind !== "string" && !args[1]?.length
      return withStep(merge(...args.map((a, i) => (i > 0 && numeric.has(i) ? [] : ours && i > 0 ? makeSafe(a, ["redirect", "ssrf"]) : a))), { line, text: label, file: this.file })
    }
    // Lists numbered by PHP: nobody else named their elements.
    if (/^(?:explode|preg_split|str_split|mb_str_split|array_values)$/.test(fn)) return withStep(put(fn === "array_values" ? take(args[0] ?? [], null) : flat(args[1] && fn !== "str_split" && fn !== "mb_str_split" ? args[1] : args[0] ?? []), OUR_KEY), { line, text: label, file: this.file })
    if (fn === "array_keys") return withStep(namesIn(args[0] ?? []), { line, text: label, file: this.file })
    // ltrim($x, '/'): no leading slash is left.
    if (/^l?trim$/.test(fn) && literalText(argNodes[1]).includes("/")) return withStep(flat(args[0] ?? []), { line: lineOf(n), text: `${fn}()` }).map((f) => ({ ...f, noSlash: true }))
    // array_intersect_key($input, FIELDS): only the names written down are left.
    if (fn === "array_intersect_key" && args[0]?.length && argNodes[1] && !args[1]?.some((f) => f.src)) return withStep(args[0].map((f) => (f.at === undefined ? { ...f, at: OUR_KEY } : f)), { line, text: label, file: this.file })
    // array_filter($ids, fn ($e) => is_numeric($e)): what is left passed the check.
    if (fn === "array_filter" && args[0]?.length && this.filtersAll(argNodes[1])) return []
    if (PASSTHROUGH.has(fn)) return withStep(KEEPS_KEYS.has(fn) ? merge(...args) : fn === "array_merge" ? merge(...args.map((a) => a.map((f) => (/^\d/.test(f.at ?? "") ? { ...f, at: undefined } : f)))) : flat(merge(...args)), { line, text: label, file: this.file })
    return []
  }

  /** The project class an expression is an object of (or names), when the text says so. */
  /** `function database() { return new Db(); }`, `function database(): Db`. */
  private madeBy(def: FnDef | null): string {
    if (!def) return ""
    const type = shortName(String(def.node.type?.name ?? "")), body = def.node.body?.children ?? []
    if (type && this.project.classInfo(type)) return type
    const made = body.length === 1 && body[0]?.kind === "return" ? body[0].expr : null
    // return Database::getConnection(): the project's own class, that keeps one of itself.
    if (made?.kind === "call" && made.what?.kind === "staticlookup" && /^get(?:connection|db|database)$/i.test(nameOf(made.what.offset))) return this.project.classInfo(shortName(nameOf(made.what.what))) ? shortName(nameOf(made.what.what)) : ""
    return made?.kind === "new" ? shortName(made.what?.name) : ""
  }
  private classOf(n: Node): string {
    switch (n?.kind) {
      case "variable": return n.name === "this" ? this.cls : typeof n.name === "string" ? this.varTypes.get(n.name.toLowerCase()) ?? "" : ""
      case "selfreference": case "staticreference": return this.cls
      case "parentreference": return this.project.classInfo(this.cls)?.parent ?? ""
      case "name": return shortName(n.name)
      case "new": return shortName(n.what?.name)
      case "parenthesis": return this.classOf(n.inner ?? n.expr)
      case "propertylookup": case "nullsafepropertylookup": {
        const c = this.classOf(n.what)
        return c ? this.project.propType(c, lower(nameOf(n.offset))) : ""
      }
      // Mailer::getInstance()->send(): the usual singleton.
      case "call": return n.what?.kind === "staticlookup" && /^(?:get)?(?:instance|singleton|self)$|^make$|^create$/i.test(nameOf(n.what.offset)) ? this.classOf(n.what.what)
        : n.what?.kind === "name" ? this.madeBy(this.project.lookup(lower(nameOf(n.what)).split("\\").pop()!, false)) : ""
      default: return ""
    }
  }

  /** Apply a project function's summary at a call site. */
  private applyCallee(def: FnDef, args: Value[], call: Node, label: string, recvAll: Value = []): Value {
    const s = this.project.summary(def)
    if (!s) return []
    const callStep: Step = { line: lineOf(call), text: label, file: this.file }
    const env = this.currentEnv
    // The object the method runs on, and what its properties hold here.
    const on: Node = /lookup$/.test(call.what?.kind ?? "") && call.what.kind !== "staticlookup" ? call.what.what : null
    const self = call.kind === "call" && (on?.kind === "variable" && on.name === "this" || call.what?.kind === "staticlookup" && /^(?:parent|self|static)/.test(call.what.what?.kind ?? ""))
    const seen = new Map<number, Value>()
    // f(name: $x) goes by name; f(...$list) hands out the elements.
    const given: Node[] = call.arguments ?? []
    const named = given.some((a) => a?.kind === "namedargument"), spread = given.findIndex((a) => a?.kind === "variadic")
    const argOf = (i: number): Value => {
      if (i < 1000 && named) {
        const at = given.findIndex((a) => a?.kind === "namedargument" && lower(String(a.name)) === def.params[i])
        return at >= 0 ? args[at] ?? [] : given[i]?.kind === "namedargument" ? [] : args[i] ?? []
      }
      if (i < 1000 && spread >= 0 && i >= spread) return take(args[spread] ?? [], String(i - spread))
      if (i < 1000) return args[i] ?? []
      let v = seen.get(i)
      if (!v) {
        v = []
        const name = this.project.fieldName(i)
        if (name.startsWith("global ")) v = this.summary ? env?.get(name.slice(7))?.filter((f) => f.param === i) ?? [{ param: i, safe: new Set(), steps: [], weak: false }] : env?.get(name.slice(7)) ?? []
        else if (self) v = env?.get(`$this->${name}`) ?? (this.summary && this.cls ? [{ param: i, safe: new Set(), steps: [], weak: false }] : [])
        else if (on && env) v = env.get(`${exprText(on).toLowerCase()}->${name}`) ?? take(recvAll.filter((f) => f.at?.startsWith("->") || f.param !== undefined && !f.loose && on.kind === "variable"), name)
        seen.set(i, v)
      }
      return v
    }
    // The key a parameter of the callee stands for in this call.
    const word = (i: number): string | null => named || spread >= 0 || !given[i] ? null : this.keyIn(given[i], env ?? undefined)
    // Parameters that reach sinks inside the callee.
    for (const use of s.sinks) {
      if ((use.kind === "account" || use.kind === "privesc") && this.guarded) continue
      const arg = chosen(argOf(use.param), use, word)
      if (!arg.length) continue
      for (const f of arg) {
        if (f.safe.has(use.kind) || use.safe.has(use.kind)) continue
        if (use.kind === "sql" && use.safe.has("sqlq") && !use.weak) continue
        if (use.kind === "sql" && use.safe.has("inq") && f.safe.has("sqlq")) continue
        // Behind is_array(), and what is given here is text.
        if (use.safe.has("array") && f.safe.has("scalar") && f.at === undefined) continue
        const fact: Fact = { ...f, safe: new Set([...f.safe, ...use.safe]), steps: keepSteps([...f.steps, callStep, ...use.steps]), weak: f.weak || use.weak }
        if (f.param !== undefined) {
          this.summary?.sinks.push({ param: f.param, kind: use.kind, line: use.line, file: use.file, sink: use.sink, steps: fact.steps, safe: fact.safe, weak: fact.weak, sel: f.sel, keys: f.keys })
        } else if (f.src) {
          // Report where request data enters the project function; the sink inside it is in the trace.
          const inner: Step = { line: use.line, text: use.sink, file: use.file }
          this.emit(use.kind, { ...fact, steps: keepSteps([...fact.steps, inner]) }, this.file, lineOf(call), label)
        }
      }
    }
    // Return value: request data the callee reads itself, plus parameters it passes through.
    const resolve = (v: Value): Value => {
      let out: Value = []
      for (const r of v) {
        if (r.src) out = merge(out, [{ ...r, steps: keepSteps([...r.steps, callStep]) }])
        else if (r.param !== undefined && argOf(r.param).length) {
          const part = chosen(argOf(r.param), r, word)
          out = merge(out, (r.at === undefined ? part : r.at.split(SEP).reduceRight((v, k) => put(v, k), part)).map((f) => ({ ...f, safe: new Set<SafeKind>([...f.safe, ...r.safe, ...(f.safe.has("sqlq") && r.safe.has("inq") ? ["sql" as const] : [])]), steps: keepSteps([...f.steps, callStep]), weak: f.weak || r.weak })))
        }
      }
      return out
    }
    if (s.throws?.length) this.thrown = merge(this.thrown, resolve(s.throws).map((f) => ({ ...f, exc: s.throws!.find((x) => x.exc)?.exc })))
    const made: Value[] = []
    for (const [prop, v] of s.sets ?? []) {
      const got = resolve(v)
      if (!got.length) continue
      if (call.kind === "new") made.push(put(got, `->${prop}`))
      else if (on && !self && on.kind !== "variable") made.push(put(got, `->${prop}`))
      else if (self && env) env.set(`$this->${prop}`, merge(env.get(`$this->${prop}`) ?? [], got))
      else if (on?.kind === "variable" && typeof on.name === "string" && env) {
        const k = on.name.toLowerCase()
        env.set(k, merge(env.get(k) ?? [], put(got, `->${prop}`)))
      }
    }
    if (call.kind === "new") return merge(...made)
    // `return $this`: the same object, for the next call of the chain.
    if (s.fluent && on && !self) return merge(on.kind === "variable" && typeof on.name === "string" ? (env?.get(on.name.toLowerCase()) ?? []).filter((f) => f.at?.startsWith("->")) : recvAll.filter((f) => f.at?.startsWith("->")), ...made, resolve(s.returns))
    if (env) for (const [i, v] of s.refs ?? []) {
      const target = call.arguments?.[i]
      if (target && v.length && /^(?:variable|offsetlookup|propertylookup)$/.test(target.kind)) this.assignTo(target, resolve(v), env)
    }
    const back = resolve(s.returns)
    // Their own escape() hands arrays back too, element by element; the string branch is the one that counts.
    if (/^(?:p|bq)SQL$/.test(nameOf(def.node.name))) return makeSafe(back, ["sqlq"])
    return /^(?:db_?|sql_?)?escape(?:_?(?:string|value|sql))?$/i.test(nameOf(def.node.name)) && s.returns.some((r) => r.param !== undefined && r.safe.has("sqlq")) ? makeSafe(back, ["sqlq"]) : back
  }

  /** Reach a sink: report request data, or record a parameter use for the summary. */
  /** What a template prints without escaping, of the values it is given. */
  private view(name: string, given: Value, argNode: Node, at: Node, label: string) {
    if (!given.length) return
    const holes = this.project.views.raw(name, this.file)
    for (const h of holes) {
      const v = h.path.reduce<Value>((cur, k) => take(cur, k), given)
        .filter((f) => h.where !== "link" || !f.safe.has("redirect"))
        // `var id = {{ $postId }}`, an id from the address: the record it names has been found by now.
        .filter((f) => !(h.where && /^route \{|route\(/.test(f.src ?? "") && /(?:id|slug)$/i.test(h.path[0] ?? "")))
      if (v.length) this.sink("xss", withStep(v, { line: h.line, text: h.text, file: h.file }), argNode, at, label)
    }
    if (holes.length || this.includeDepth >= 3 || this.project.views.find(name, this.file)) return
    // The view is PHP: run it with the values as its variables.
    const h = this.project.phpView(name, this.file)
    if (!h || this.including.has(h.file)) return
    const env: Env = new EnvMap(), step = { line: lineOf(at), text: label, file: this.file }
    for (const k of new Set(given.filter((f) => f.at !== undefined).map((f) => f.at!.split(SEP)[0]!))) if (/^\w+$/.test(k)) env.set(k, withStep(take(given, k), step))
    const later = given.filter((f) => f.at === undefined && f.param !== undefined)
    if (later.length) env.set("#=extract", withStep(later, step))
    new Ctx(this.project, h.file, h.content, this.summary, this.includeDepth + 1, new Set([...this.including, this.file, h.file])).block(h.ast.children ?? [], env)
  }

  private sink(kind: SinkKind, v: Value, argNode: Node, at: Node, sink: string) {
    if (this.cli) return
    v = v.filter((f) => !f.at?.startsWith("->"))
    if (kind === "file" || kind === "include") v = v.filter((f) => !(f.noClimb && startsInFolder(argNode)))
    // file_get_contents($request->file('logo')): the object reads as where PHP put the upload.
    if (kind === "file") v = v.filter((f) => !(/->file\(/.test(f.src ?? "") && !f.steps.some((s) => /getClient|\['?name'?\]|->name\b/.test(s.text))))
    // redirect(['action' => 'view', '?' => $query]): an array is a route of the framework.
    if (kind === "redirect") v = v.filter((f) => f.at === undefined)
    // 'myplugin_' . $screen: a name of theirs behind ours is no role or capability.
    if (kind === "privesc") v = v.filter((f) => !f.safe.has("mid"))
    if (!v.length) return
    // redirect('invoices/view/' . $id): a path of our own comes first.
    if (kind === "redirect" && /^(?!https?$|\/|\\)[\w-]+\/|^\/[\w-]+/i.test(leadingLiteral(argNode))) return
    if (kind === "sql") this.recordStoredWrite(v, argNode, at)
    if (kind === "upload") {
      // An extension / type check shortly before the move (WordPress or by hand) is the fix for this rule.
      // From the start of the enclosing function to the move itself.
      const end = at?.loc?.start?.offset ?? 0
      const start = Math.max(this.content.lastIndexOf("function", end), end - 12000, 0)
      const window = this.content.slice(start, end)
      // Only a check of the stored name's EXTENSION protects: content checks (getimagesize, finfo,
      // mime_content_type) pass an image/PHP polyglot named x.php, and $_FILES[...]['type'] is sent by the client.
      const extVars = new Set([...window.matchAll(/\$(\w+)\s*=\s*[^;]*(?:PATHINFO_EXTENSION|explode\s*\(\s*['"]\.['"]|strrchr\s*\([^)]*['"]\.['"]|strrpos\s*\([^)]*['"]\.['"])/g)].map((m) => m[1]))
      const inArrayExt = [...window.matchAll(/in_array\s*\(\s*([^,]+),/g)].some((m) => (/ext/i.test(m[1]) || [...extVars].some((v) => m[1].includes(`$${v}`))) && !this.refusesOnly(window.slice(m.index + m[0].length)))
      const nameRegex = /preg_match\s*\(\s*['"][^'"]*\\\.\s*\(?[^'"]*(?:jpe?g|png|gif|pdf|docx?)[^'"]*\$/i.test(window)
      if (inArrayExt || nameRegex || /wp_check_filetype(?:_and_ext)?\s*\(|PATHINFO_EXTENSION[^;]*\)\s*[;,)]?[^;]*(?:===|!==|==|!=)\s*['"]|wp_handle_upload\s*\(|wp_handle_sideload\s*\(|media_handle_upload\s*\(/i.test(window)) return
    }
    const dynamicCall = kind === "code" && /^(?:\$obj->\$method\(\)|\$function\(\)|new \$class|call_user_func(?:_array)?\(\)|forward_static_call\(\)|usort\(\)|array_map\(\)|register_shutdown_function\(\))$/.test(sink)
    if (dynamicCall) {
      // $args['fname']() where only $args as a whole is known to hold request data: not a chosen name.
      if (argNode?.kind === "offsetlookup" && !/^\$_(?:GET|POST|REQUEST|COOKIE)\b/.test(exprText(argNode))) {
        const k = keyOf(argNode)
        if (!k || !this.currentEnv?.has(k)) return
      }
      v = v.filter((f) => f.src)
    }
    if ((kind === "account" || kind === "privesc") && this.guarded) return
    if (kind === "xss" && this.jsonResponse) return
    for (const f of v) {
      if (f.safe.has(kind)) continue
      // Escaped for a quoted literal and used between quotes: fine.
      if (kind === "sql" && f.safe.has("sqlq")) continue
      if (f.param !== undefined) {
        this.summary?.sinks.push({ param: f.param, kind, line: lineOf(at), file: this.file, sink, steps: f.steps, safe: f.safe, weak: f.weak, sel: f.sel, keys: f.keys })
        continue
      }
      this.emit(kind, f, this.file, lineOf(at), sink)
    }
    void argNode
  }

  /** in_array($ext, ['php', 'exe']): a list of the forbidden, and .phtml is not on it. */
  private refusesOnly(rest: string): boolean {
    const LIST = /^\s*(?:\[([^\]]*)\]|array\s*\(([^)]*)\))/
    const name = /^\s*(\$(?:this->)?\w+)/.exec(rest)?.[1]?.replace(/^\$(?:this->)?/, "")
    const at = name ? this.content.search(new RegExp(`\\$${name}\\s*=\\s*(?:\\[|array\\s*\\()`)) : -1
    const m = LIST.exec(name ? (at < 0 ? "" : this.content.slice(this.content.indexOf("=", at) + 1)) : rest)
    const list = m && forbidden(m[1] ?? m[2] ?? "")
    return !!list && !(list.includes("phtml") && list.includes("phar"))
  }

  private emit(kind: SinkKind, f: Fact, file: string, line: number, sink: string) {
    // $zip->open($request->file('archive')): the uploaded file itself, not a name of theirs.
    if (kind === "file" && (/->open\(\)$/.test(sink) || /->open\(\)$/.test(f.steps.at(-1)?.text ?? "")) && /->file(?:\(|$)/.test(f.src ?? "") && !f.steps.some((x) => /^string$|getclientoriginal|sprintf/i.test(x.text))) return
    // PHP itself cuts the folders off an uploaded file's name; only full_path and type are taken as sent.
    if (kind === "file" && /^\$_FILES/.test(f.src ?? "") && !f.steps.some((x) => /'(?:full_path|type)'/.test(x.text))) return
    // Headers and cookies are set by the attacker in their own request: reflected
    // XSS or a redirect from them needs another bug (cache, header injection) to hit a victim.
    const selfOnly = (kind === "xss" || kind === "redirect") && /^\$_COOKIE|^\$_SERVER\['HTTP_|->(?:cookie|header)\(/i.test(f.src ?? "")
    this.project.report({ kind, file, line, sink, source: f.src ?? "request", steps: f.steps, weak: f.weak || selfOnly, ...(f.safe.has("vetted") ? { vetted: true } : {}) })
  }
}

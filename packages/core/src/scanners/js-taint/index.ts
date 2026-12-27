import { linesOf, mentions } from "../memo"
import { accessIssues } from "../access-outlier"
import { uploadIssues } from "../upload-check"
import { roles } from "../roles"
import { knownText } from "../known-text"
import { MAX_BYTES, worthReading } from "../big-files"
import { above } from "../failed-check"
import { readViews, Views } from "../views"
import { pathHelpers } from "../path-helpers"
import { builtAt, mergeSamePath } from "../merge-paths"
import type { Scanner, ScanContext } from "../../scanner"
import { weakPrefixCheck } from "../path-prefix"
import { redirectRule, redirectsFollowed } from "../ssrf-redirect"
import { holeIn, jsRoot, jsWorld, type Hole, holeText, rawBackslash } from "../probe"
import { handlerParams, type Given } from "./sources"
import { pinnedSite, siteFixed, weakRedirectCheck } from "../redirect-check"
import type { FlowStep, Issue, Severity } from "../../schema"
import { parse } from "@babel/parser"
import { looksGenerated, type Node } from "../../ast"
import { Env as EnvMap } from "../php-taint/env"
import { common, mayGuard, narrow, NOTHING, patternName, type Pins, readsHost, SITE_CHECK } from "../narrow"
import { assertedParams, constPattern, dtoFields, getterKey, groupsOf, isMap, pinsOf, schemaFields, type FnOf } from "./narrow"
import { patternNames, Modules, typeName, type ClassDef, type Entity, type FnDef as ModuleFn, type Scope } from "./modules"

/**
 * Deep JavaScript / TypeScript analysis (js-taint, beta, opt-in like php-taint).
 *
 * Follows request data — Express/Koa/Fastify/Next request objects, URL search
 * params, browser location and postMessage data — through variables, string
 * building, destructuring and calls into the project's own functions (analysed
 * at the call site with the caller's arguments, across files, classes and
 * packages of the repository: see modules.ts), to the call that
 * makes it dangerous: SQL text, a shell, eval and template compilers, file paths,
 * outgoing URLs, redirects and HTML.
 *
 * Deliberately not a sound analysis: unknown library calls return clean values,
 * so a value only stays tainted along operations we know carry it. Each finding
 * carries its path (Issue.flow) so it can be checked by reading.
 */

type Kind = "sql" | "nosql" | "cmd" | "arg" | "code" | "file" | "ssrf" | "redirect" | "xss"

interface Step { line: number; text: string; file: string }
interface Fact {
  /** Fields of this object a schema has checked to be numbers, enums or ids. */
  typed?: Set<string>

  src: string
  safe: Set<Kind>
  steps: Step[]
  client: boolean
  /** Set while the value sits in a field of an object literal: reading another field does not get it. */
  field?: string
  /** It went through a check or a cleaner of the project's own. Reported only when that is shown to let something through. */
  doubt?: boolean
  /** Text pasted into HTML markup on the way: sending it as a response makes it a page. */
  html?: boolean
  /** Pasted into the text of a query. */
  sql?: boolean
  /** Built by pasting: certainly a string, no longer an object the client shaped. */
  str?: boolean
  /** The value no longer leads the string: a fixed prefix comes first. */
  mid?: boolean
  /** No `..` in it leads out of a folder it is put under. Decoding it can bring one back. */
  flat?: boolean
  /** `path.normalize()` has been over it: a `..` can only stand at its start. */
  norm?: boolean
  /** Pasted behind a folder of ours, and not resolved since. */
  under?: boolean
  /** Its leading slashes were cut off: after a `/` of ours it stays on the site. */
  noSlash?: boolean
  /** A check has shown that it starts with a slash (`root`), that no second one follows (`single`). */
  lead?: "root" | "single"
  /** A check has shown that the names of its fields are known ones. */
  knownKeys?: boolean
  /** Every one of these quotes in it is doubled: between two of them it is one name. */
  doubled?: string
  /** Not an HTTP request: a parameter of an exported function (library use), or an argument of an AI tool. */
  origin?: "lib" | "tool"
}
type Value = Fact[]
type Env = EnvMap<Value>

interface Finding { kind: Kind; file: string; line: number; sink: string; fact: Fact; guarded: boolean; prefix?: boolean }

/**
 * How much speaks against a trace. Several traces can end in one place and only one gives the finding its
 * confidence: a request that gets there must not hide behind "some caller might pass anything".
 */
function doubts(f: Finding): number {
  const { origin, doubt, src, steps } = f.fact
  return (origin === "lib" ? 100 : origin === "tool" ? 6 : 0) + (doubt ? 50 : 0) + (f.guarded ? (f.prefix ? 10 : 20) : 0) +
    ((f.kind === "xss" || f.kind === "redirect") && /\.(?:headers|cookies|signedCookies)\b|\.(?:get|header)\(/.test(src) ? 12 : 0) + (steps.some((s) => s.file !== f.file) ? 1 : 0)
}

const RULES: Record<Kind, { id: string; title: string; detail: string; severity: Severity }> = {
  sql: {
    id: "js-taint-sqli",
    title: "SQL injection: request input is built into SQL text",
    detail: "Request data is pasted into the text of a SQL query. Pass it as a bound parameter (`query('… WHERE id = ?', [id])`, a tagged `sql` template, or the ORM's where object).",
    severity: "critical",
  },
  nosql: {
    id: "js-taint-nosqli",
    title: "NoSQL injection: a request object is used as a query",
    detail: "A request value reaches a MongoDB query as an object or a `$where` script, so a client can send operators like `{ \"$ne\": null }`. Cast fields to strings or validate the shape first.",
    severity: "critical",
  },
  arg: {
    id: "js-taint-arg-injection",
    title: "Argument injection: request input can pass as an option of a program",
    detail: "A request value is an argument of its own, so one that starts with a dash is read as an option (`git clone --upload-pack=…`, `git diff --output=…`, `ssh -oProxyCommand=…`), which can run a command or write a file. Put `'--'` before it, or refuse values that start with `-`.",
    severity: "warning",
  },
  cmd: {
    id: "js-taint-cmdi",
    title: "Command injection: request input reaches a shell",
    detail: "Request data reaches `exec`/`execSync` (a shell) or chooses the program that runs. Use `execFile`/`spawn` with a fixed program and an argument array.",
    severity: "critical",
  },
  code: {
    id: "js-taint-code-injection",
    title: "Code injection: request input is evaluated",
    detail: "Request data reaches eval, `new Function`, the vm module, `require()` or a template compiler, which runs it as code. Never evaluate input; map it to a fixed set of operations.",
    severity: "critical",
  },
  file: {
    id: "js-taint-path-traversal",
    title: "Path traversal: request input chooses a file path",
    detail: "Request data becomes a file path, so `../` can reach files outside the intended directory. Resolve the path and check it still starts with the base directory, or use `path.basename`.",
    severity: "critical",
  },
  ssrf: {
    id: "js-taint-ssrf",
    title: "SSRF: request input chooses where the server connects",
    detail: "Request data decides the host the server fetches, so a client can reach internal services or cloud metadata. Allow only known hosts.",
    severity: "warning",
  },
  redirect: {
    id: "js-taint-open-redirect",
    title: "Open redirect: request input chooses the redirect target",
    detail: "Request data is used as a redirect URL, so a link on your domain can send users anywhere. Redirect to relative paths only, or check the host against an allowlist.",
    severity: "warning",
  },
  xss: {
    id: "js-taint-xss",
    title: "Cross-site scripting: request input is written as HTML",
    detail: "Request data is written into HTML (`innerHTML`, `dangerouslySetInnerHTML`, `document.write`, an HTML response) without escaping. Use `textContent`, let the framework escape it, or sanitise with DOMPurify.",
    severity: "critical",
  },
}

const WHOLE_URL = /(?:^|\.)(?:req|request|ctx|context|c|r|event)\.(?:url|originalUrl|path|nextUrl(?:\.searchParams)?|search|searchParams)$|location\.(?:href|search|hash|pathname)$|^searchParams$/

/** The path of the request as the client wrote it, leading slashes included. */
const RAW_PATH = /\.(?:url|originalUrl|path)$/

const JS_FILE = /\.(?:[cm]?[jt]sx?)$/i
const SKIP_PATH = /(?:^|\/)(?:node_modules|dist|build|out|coverage|\.next|\.nuxt|vendor|third[-_]?party|tests?|__tests__|specs?|e2e|cypress|fixtures?|__mocks__|mocks?|examples?|demos?|docs?|stories|storybook|benchmarks?|scripts|evals)\/|\.(?:test|spec|stories|d|config)\.[cm]?[jt]sx?$|\.min\.js$/i
const WEAK_REDIRECT_RULE = {
  id: "js-taint-open-redirect-weak-check",
  title: "Redirect check lets another site through",
  detail: "The target is only checked for a leading `/` or a missing netloc, but browsers open another site for `//evil.com` and `/\\evil.com` (and `https:///evil.com`). Also reject a second `/` or `\\`, or compare the parsed host with your own.",
}

/** A captured group that can hold only word characters, dashes and single dots between them: `(journal-\d{4}\.json)`. No slash, no `..`. */
const NARROW_GROUP = /^\((?:\?<\w+>)?(?:(?:\\[dw]|\[[\w\\-]+\]|[\w-]|\\\.(?!\\\.|[+*{?]))(?:[+*?]|\{[\d,]+\})*|\|)+\)$/
const PREFIX_RULE = {
  id: "js-taint-path-prefix",
  title: "Folder check also accepts neighbour folders with the same name prefix",
  detail: "The path is compared with its base folder as plain text, without a separator at the end: with the base `/srv/files`, the path `/srv/files-private/x` passes too. Compare with the base plus a separator, or use `path.relative`.",
  severity: "warning" as const,
}
const MAX_FILES = 4000
/** Calls into project functions, one inside another. */
const MAX_DEPTH = 6
/** Functions nested in the source, one inside another (module → handler → callback → …). */
const MAX_NEST = 24
const MAX_FACTS = 6
/** A safety net, not a sample: an application is reported in full (AVideo has ~500 findings). */
const MAX_FINDINGS = 20_000
/** AST nodes evaluated: per file analysed as a root, and for the whole project. */
const ROOT_WORK = 1_500_000
const MAX_WORK = 60_000_000

/** Request objects by name, and the members that carry client data. */
const REQ_NAME = /^(?:_?req|_?request|ctx|context|c|event|evt|r)$/
const REQ_TYPE = /^(?:\w*Request|Context|\w*Context|H3Event|APIGatewayProxy\w*Event\w*|LoaderFunctionArgs|ActionFunctionArgs|LoaderArgs|ActionArgs)$/
const RES_NAME = /^(?:_?res|reply|response|resp|_?rep)$/
/** NestJS / tsoa / type-graphql parameters filled from the request. */
const PARAM_DECORATOR = /^(?:Query|Body|Param|Params|Headers|Header|Cookies|Cookie|UploadedFile|UploadedFiles|Args|MessageBody|Payload|QueryParam|QueryParams|PathParam|BodyParam|HeaderParam|Arg|FormField)$/
/** What a middleware leaves on the request for the handlers after it: `req.target = …`, `res.locals.x = …`, `ctx.state.x = …`. */
const LEFT_ON = /^(?:(?:_?req|request)\.|(?:res|response)\.locals\.|(?:ctx|context)\.state\.)([\w$]+)/
/** Who is asking, and tools of the app: looked up or checked, not what the visitor typed. */
const NOT_INPUT = /^(?:\w*user\w*|\w*session\w*|\w*auth\w*|\w*token\w*|\w*account\w*|locals|state|app|res|next|log\w*|db|id|\w*Id|start\w*|method|t|i18n|csrf\w*|nonce)$/i
const REQ_MEMBER = /^(?:query|body|params|headers|cookies|signedCookies|url|originalUrl|path|files|file|rawBody|search|searchParams|hash|pathParameters|queryStringParameters|multiValueQueryStringParameters|payload)$/
/** Browser-side sources: whatever the URL or another window says. */
const CLIENT_SOURCE = /^(?:window\.|document\.)?location\.(?:search|hash|href)$|^document\.(?:URL|documentURI|referrer|baseURI)$|^window\.name$/
const STRING_METHODS = new Set([
  "trim", "trimStart", "trimEnd", "toLowerCase", "toUpperCase", "toLocaleLowerCase", "toLocaleUpperCase", "split", "join",
  "slice", "substring", "substr", "replace", "replaceAll", "concat", "toString", "padStart", "padEnd", "at", "normalize",
  "repeat", "valueOf", "flat", "map", "filter", "reduce", "find", "findLast", "sort", "toSorted", "reverse", "toReversed", "splice", "pop", "shift", "get", "getAll", "values", "entries", "keys",
])
const PASS_FUNCS = new Set([
  "String", "decodeURIComponent", "decodeURI", "unescape", "JSON.parse", "JSON.stringify", "Buffer.from", "path.join",
  "path.resolve", "path.normalize", "util.format", "Object.values", "Object.keys", "Object.entries", "Array.from", "Object.assign",
  "atob", "Buffer.concat", "querystring.parse", "qs.parse",
  "Promise.resolve", "Promise.all", "Promise.race", "Promise.any", "Promise.allSettled", "structuredClone", "Object.fromEntries", "Object.freeze", "Array.of",
  "path.posix.join", "path.posix.resolve", "path.posix.normalize", "path.win32.join", "path.dirname", "path.relative", "path.format", "path.parse", "url.resolve", "fileURLToPath", "url.fileURLToPath", "URLSearchParams", "URL", "url.parse", "format",
])
/** Libraries that hand on (part of) what they are given, by package and member. */
const PASS_LIBS = /^(?:lodash|lodash-es|underscore|radash|remeda|es-toolkit|ramda)(?:\/|\.)?(?!template)[\w./]*$|^(?:js-yaml|yaml|yamljs)\.(?:load|safeLoad|loadAll|parse|parseDocument)$|^(?:json5|jsonc-parser|toml|smol-toml|@iarna\/toml|ini|papaparse|csv-parse(?:\/sync)?|destr|secure-json-parse|fast-xml-parser|query-string|querystringify|deepmerge|clone-deep|flat|object-path|dot-prop)(?:\.\w+)?$/
const CLEAN_FUNCS = /^(?:parseInt|parseFloat|Number|Boolean|isNaN|Math\.\w+|Date\.\w+|crypto\.\w+|bcrypt\.\w+|uuid\w*|validator\.is\w+|Number\.\w+|\w+\.length)$/
const SANITIZE: [RegExp, Kind[]][] = [
  [/^(?:encodeURIComponent|encodeURI|escape|querystring\.escape)$/, ["xss", "redirect", "cmd", "sql", "file", "ssrf"]],
  [/(?:^|\.)(?:escapeHtml|escapeHTML|htmlEscape|encodeHTML|sanitizeHtml|sanitize|purify|xss|filterXSS|he\.encode|he\.escape|_\.escape|validator\.escape|DOMPurify\.sanitize|escape_html)$/, ["xss"]],
  [/^path\.basename$/, ["file"]],
  [/(?:^|\.)(?:escape|escapeId|escapeLiteral|escapeIdentifier|format)$/, ["sql"]],
  [/^(?:shellEscape|shellescape|shellQuote\.quote|quote)$|(?:^|\.)(?:sh(?:ell)?_?(?:[qQ]uote|[eE]sc(?:ape)?)(?:Arg)?|(?:quote|escape)(?:Sh(?:ell)?|Posix)(?:Arg)?)$/, ["cmd"]],
]

const DB_WORDS = /(?:^|\.)(?:db|database|conn|connection|pool|client|knex|sequelize|prisma|sql|sqlite|mysql|pg|tx|trx|query|models\.sequelize|this\.db|dataSource|manager|repository|em)$/i
// Cypher too: MATCH (u:User {name: '…'})
const SQL_TEXT = /\b(?:select\s[\s\S]*\bfrom|insert\s+into|update\s+\S+\s+set|delete\s+from|where\s|order\s+by|union\s+select|(?:match|merge)\s*\(\s*\w*\s*:\s*\w+)\b/i

/**
 * The shared parseFile() has no decorator support, and Angular / NestJS sources
 * (`@Component`, `@Controller`) are exactly the framework code this engine reads.
 */
function parseSource(content: string, file: string): Node | null {
  if (looksGenerated(content, file)) return null
  const ts = /\.[cm]?tsx?$/i.test(file)
  const plugins = [...(ts ? ["typescript"] : []), ...(/x$/i.test(file) || !ts ? ["jsx"] : []), "decorators-legacy"] as ("typescript" | "jsx" | "decorators-legacy")[]
  try {
    return parse(content, { sourceType: "unambiguous", plugins, errorRecovery: true, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true, allowUndeclaredExports: true }) as unknown as Node
  } catch {
    return null
  }
}

function text(n: Node | undefined, depth = 0): string {
  if (!n || depth > 8) return ""
  switch (n.type) {
    case "Identifier": return String(n.name)
    case "ThisExpression": return "this"
    case "Super": return "super"
    case "MemberExpression":
    case "OptionalMemberExpression": {
      const obj = text(n.object as Node, depth + 1)
      const prop = n.computed ? (((n.property as Node)?.type === "StringLiteral") ? String((n.property as Node).value) : "[]") : text(n.property as Node, depth + 1)
      return `${obj}.${prop}`
    }
    case "CallExpression":
    case "OptionalCallExpression": return `${text(n.callee as Node, depth + 1)}()`
    case "AwaitExpression": return text(n.argument as Node, depth + 1)
    case "TSNonNullExpression":
    case "TSAsExpression":
    case "ParenthesizedExpression": return text(n.expression as Node, depth + 1)
    case "StringLiteral": return JSON.stringify(n.value)
    default: return n.type ?? ""
  }
}

const lineOf = (n: Node | undefined) => ((n?.loc as { start?: { line?: number } } | undefined)?.start?.line ?? 0)

/** import(`./locales/${lang}.json`): data, whichever file it is. */
function isData(n: Node | undefined): boolean {
  const last = n?.type === "TemplateLiteral" ? (n.quasis as Node[]).at(-1) : n?.type === "BinaryExpression" ? (n.right as Node) : undefined
  const end = last?.type === "TemplateElement" ? (last.value as { cooked?: string })?.cooked : last?.type === "StringLiteral" ? String(last.value) : ""
  return /\.json$/.test(end ?? "")
}

function literalLead(n: Node | undefined): string {
  if (!n) return ""
  if (n.type === "StringLiteral") return String(n.value)
  if (n.type === "TemplateLiteral") return String(((n.quasis as Node[])[0]?.value as { cooked?: string })?.cooked ?? "")
  if (n.type === "BinaryExpression" && n.operator === "+") return literalLead(n.left as Node)
  return ""
}

/** The text of a string expression with every unknown piece as \0. */
function shape(n: Node | undefined): string {
  if (n?.type === "StringLiteral") return String(n.value)
  if (n?.type === "TemplateLiteral") return (n.quasis as Node[]).map((q) => (q.value as { cooked?: string })?.cooked ?? "").join("\0")
  if (n?.type === "BinaryExpression" && n.operator === "+") return shape(n.left as Node) + shape(n.right as Node)
  return "\0"
}

/** A value after `before`: once our own text names the site, it no longer chooses where a redirect goes. */
const after = (v: Value, before: string): Value =>
  siteFixed(before) ? makeSafe(v, ["redirect"]) : before === "/" ? v.map((f) => (f.noSlash || /\bparams\b/.test(f.src) ? makeSafe([f], ["redirect"])[0]! : f)) : v

/** A name whose quotes are doubled, put behind such a quote: it cannot leave it. */
const quoted = (v: Value, before: string): Value => v.map((f) => (f.doubled ? { ...f, doubled: undefined, ...(before.endsWith(f.doubled) ? { safe: new Set<Kind>([...f.safe, "sql"]) } : {}) } : f))

const bodyText = (content: string, n: Node) => content.slice(Number(n.start), Number(n.end))

function literalAll(n: Node | undefined): string {
  if (!n) return ""
  if (n.type === "StringLiteral") return String(n.value)
  if (n.type === "TemplateLiteral") return (n.quasis as Node[]).map((q) => (q.value as { cooked?: string })?.cooked ?? "").join(" ")
  if (n.type === "BinaryExpression" && n.operator === "+") return `${literalAll(n.left as Node)} ${literalAll(n.right as Node)}`
  return ""
}

function merge(...vals: Value[]): Value {
  const out: Value = []
  const seen = new Set<string>()
  for (const v of vals) for (const f of v) {
    const key = `${f.src}|${[...f.safe].sort().join(",")}|${f.steps[0]?.file}:${f.steps[0]?.line}|${f.field ?? ""}${f.noSlash ? "|/" : ""}${f.flat ? "|." : ""}${f.under ? "|_" : ""}${f.lead ?? ""}${f.knownKeys ? "|k" : ""}${f.doubled ?? ""}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(f)
    if (out.length >= MAX_FACTS) return out
  }
  return out
}

/** `client.delete(key)` may be any client: of a store, a cache, an API. */
/** Programs an option can turn into a way to run a command or write a file. */
const OPTION_PROGRAM = /^(?:git|hg|ssh|scp|rsync|tar|curl|wget)$/
/** The next argument is this option's value, whatever it starts with. */
const OPTION_VALUE = /^-(?:[mbCcunoFfHXdeip]|-(?:message|branch|author|format|output|file|header|data|request|user|depth|origin|config|directory))$/

/**
 * `location.hash.substring(1)`, `/next=([^&]*)/.exec(location.href)[1]`: a piece the link's author wrote.
 * Of the whole address only a pattern takes one out: `location.href.split('?')[0]` is still our own page.
 */
function taken(f: Fact): boolean {
  const steps = f.steps.map((s) => s.text).join("\n")
  if (/(?:^|\.)(?:search|hash)$/.test(f.src)) return /\.(?:match|matchAll|exec|substring|substr|slice|split|parse|extract)\(\)$/m.test(steps)
  return /\.(?:match|matchAll|exec)\(\)$/m.test(steps)
}

const HTTP_LIB = /\b(?:axios|got|undici|fetch|superagent|needle|ky|https?)\b['"(.]|https?:\/\/|HttpClient/
/** An uploaded file, and what of it the server decides. */
const UPLOADED = /\.files?(?:\.[\w$[\]]+){0,2}$|^@Uploaded\w+\(/
const TEMP_FILE = /^(?:filepath|tempFilePath|buffer|mimetype|destination|path)$/
/** Marks on a value from `Object.entries` / `Object.fromEntries`: a field's name, or what a field of a name we chose holds. */
const NAME = "#k", HELD = "#v"
/** The names of an object's fields: the client's in a request object, ours in an object literal. */
const names = (v: Value): Value => v.filter((f) => f.field === undefined || f.field === NAME)
/** One level into the fact's place: what sits there, whatever its name was. */
const inside = (f: Fact): Fact => ({ ...f, field: f.field?.includes(".") ? f.field.slice(f.field.indexOf(".") + 1) : undefined })
/** Reading `.prop` of a value: facts held in other fields of an object literal stay behind. A record stored under a name
 * nobody knows (`*`) is read either by that name or, handed out by a loop, by its own field. */
const pick = (v: Value, prop: string | undefined): Value =>
  v.filter((f) => !(prop !== undefined && f.typed?.has(prop.split(".")[0])) && (f.field === undefined || prop === undefined || f.field === prop || /^[#*]/.test(f.field) || f.field.startsWith(`${prop}.`)))
    .map((f) => {
      if (f.field === undefined) return f.typed && prop !== undefined ? { ...f, typed: undefined } : f
      const at = inside(f)
      return f.field.startsWith("*.") && prop !== undefined && at.field!.split(".")[0] === prop ? inside(at) : at
    })
/** `list[0]`: a record of a list keeps its fields apart. */
const element = (v: Value): Value => v.map((f) => (f.field?.startsWith("#") ? inside(f) : f))
/** The value put under `.key` of an object: `{ data: { path: x } }` keeps x under `data.path`, three levels deep. */
const under = (v: Value, key: string): Value => v.map((f) => ({ ...f, field: f.field === undefined ? key : [key, ...f.field.split(".")].slice(0, 3).join(".") }))

const withStep = (v: Value, s: Step): Value => v.map((f) => ({ ...f, steps: f.steps.length > 12 ? [...f.steps.slice(0, 4), ...f.steps.slice(-7), s] : [...f.steps, s] }))
const flat = (v: Value): Value => v.map((f) => (f.flat ? f : { ...f, flat: true }))
/** What a check has shown of a value that is not known as a whole. */
function proved(f: Fact, how: string): Fact {
  const safe = (kind: Kind): Fact => ({ ...f, safe: new Set<Kind>([...f.safe, kind]) })
  if (how === "keys") return f.field === undefined ? { ...f, knownKeys: true } : f
  // `/srv/files/../../etc/passwd` starts with `/srv/files/`: only a resolved path stays there.
  if (how === "dir") return !f.under && f.steps.some((s) => /(?:^|\.)path\.(?:posix\.|win32\.)?(?:join|resolve|normalize)\(\)$|(?:^|\.)realpath(?:Sync)?\(\)$|^(?:join|resolve|normalize)\(\)$/.test(s.text)) ? safe("file") : f
  return f.lead && f.lead !== how ? safe("redirect") : { ...f, lead: how as Fact["lead"] }
}
/** Behind a folder of ours: what cannot climb stays in it. */
const underOurs = (v: Value): Value => v.map((f) => ({ ...f, under: true, ...(f.flat ? { safe: new Set<Kind>([...f.safe, "file"]) } : {}) }))
const makeSafe = (v: Value, kinds: Kind[]): Value => v.map((f) => ({ ...f, safe: new Set([...f.safe, ...kinds]) }))

interface FnDef { name: string; node: Node; file: string; content: string; cls?: ClassDef }

/** `if (x) … else …`: the branch where x holds nothing. */
function emptyWhere(test: Node | undefined): { name: string; at: number } | undefined {
  const not = test?.type === "UnaryExpression" && test.operator === "!"
  const id = not ? (test!.argument as Node) : test
  return id?.type === "Identifier" ? { name: String(id.name), at: not ? 0 : 1 } : undefined
}

/** The statement never falls through: it ends in return, throw, continue or break. */
function leaves(n: Node | undefined): boolean {
  if (!n) return false
  if (/^(?:Return|Throw|Continue|Break)Statement$/.test(String(n.type))) return true
  if (n.type === "BlockStatement") return leaves(((n.body as Node[]) ?? []).at(-1))
  if (n.type === "IfStatement") return !!n.alternate && leaves(n.consequent as Node) && leaves(n.alternate as Node)
  return false
}

/** Names too common to tie a call to one definition. */
const GENERIC = new Set(["get", "set", "run", "main", "init", "handler", "handle", "render", "load", "save", "find", "create", "update", "delete", "remove", "add", "call", "apply", "bind", "exec", "query", "send", "fetch", "request", "start", "stop", "next", "then", "catch", "default", "index", "constructor", "toString", "map", "filter", "use", "listen", "close", "open", "write", "read", "parse"])

class Project {
  private validates: boolean | undefined
  private dtos = new Map<string, Set<string> | undefined>()
  /** Fields of a body class that Nest's ValidationPipe lets through only as numbers, enums or ids. */
  dto(type: string | undefined): Set<string> | undefined {
    if (!type || !/^\w+$/.test(type)) return undefined
    this.validates ??= [...this.contents.values()].some((c) => c.includes("ValidationPipe"))
    if (!this.dtos.has(type)) this.dtos.set(type, this.validates ? dtoFields(type, this.contents.values()) ?? undefined : undefined)
    return this.dtos.get(type)
  }
  private ownMethods = new Map<string, boolean>()
  /** `Name.method = function …` stands somewhere in the project. */
  assigned(name: string): boolean {
    let is = this.ownMethods.get(name)
    if (is === undefined) {
      const at = new RegExp(`\\b${name.replace(".", "\\.")}\\s*=\\s*(?:async\\b|function\\b|\\()`)
      this.ownMethods.set(name, (is = [...this.contents.values()].some((c) => c.includes(name) && at.test(c))))
    }
    return is
  }
  private plain = new Map<string, boolean>()
  /** `request: CopyRequest`, a type of the project's own without a body or headers: no HTTP request. */
  ownShape(type: string): boolean {
    let is = this.plain.get(type)
    if (is === undefined) {
      const at = new RegExp(`\\b(?:interface\\s+${type}\\s*|type\\s+${type}\\s*=\\s*)\\{((?:[^{}]|\\{[^{}]*\\})*)\\}\\s*(&)?`)
      const own = [...this.contents.values()].filter((c) => c.includes(type)), found = own.map((c) => at.exec(c)).filter((x) => !!x)
      // `declare global { namespace Express { interface Request { user } } }` adds to the framework's own.
      const added = own.some((c) => /\bdeclare\s+(?:global|module)\b/.test(c) && at.test(c))
      this.plain.set(type, (is = !added && type !== "Request" && found.length > 0 && found.every((m) => !m![2] && !/\b(?:body|headers|cookies|query)\b/.test(m![1]!))))
    }
    return is
  }
  /** Which parameters a function throws for unless they are well-formed. */
  asserts = new Map<Node, number[]>()
  views = new Views()
  private schemas: Map<string, string[]> | null = null
  private made: boolean | undefined
  /** MongoDB is in use and nothing strips operators from every request. */
  get mongo(): boolean {
    if (this.usesMongo === undefined) {
      const all = [...this.contents.values()]
      this.usesMongo = all.some((c) => /['"](?:mongoose|mongodb|mongojs|monk|mongoist)['"]/.test(c)) && !all.some((c) => /['"](?:express-mongo-sanitize|mongo-sanitize|@exortek\/express-mongo-sanitize)['"]|\bsanitizeFilter['"]?\s*[:,]\s*true/.test(c))
    }
    return this.usesMongo
  }
  private usesMongo?: boolean

  /** Uploads go through multer, and no file of the project looks at the name the client gave. */
  get ownUploadNames(): boolean {
    return (this.made ??= [...this.contents.values()].some((c) => /['"]multer['"]/.test(c)) && ![...this.contents.values()].some((c) => /\boriginalname\b/i.test(c)))
  }
  /** The fields of a zod schema that hold no free text; null when it is not one we can read. */
  schema(on: Node | undefined, content: string, _safe: boolean): Set<string> | null {
    let source = ""
    if (on?.type === "Identifier") {
      if (!this.schemas) {
        this.schemas = new Map()
        for (const c of this.contents.values()) for (const m of c.matchAll(/\bconst\s+(\w+)\s*(?::[^=\n]+)?=\s*(?=(?:z|zod|yup)\s*\.\s*object\s*\()/g))
          this.schemas.set(m[1], [...(this.schemas.get(m[1]) ?? []), c.slice(m.index, m.index + 8200)])
      }
      const own = new RegExp(`\\b${String(on.name).replace(/\$/g, "\\$")}\\s*(?::[^=\\n]+)?=\\s*(?=(?:z|zod|yup)\\s*\\.\\s*object\\s*\\()`).exec(content)
      const all = this.schemas.get(String(on.name)) ?? []
      source = own ? content.slice(own.index, own.index + 8200) : all.length === 1 ? all[0] : ""
    } else if (on?.type === "CallExpression" && typeof on.start === "number" && typeof on.end === "number") source = content.slice(on.start, on.end)
    const fields = source ? schemaFields(source) : null
    return fields?.size ? fields : null
  }

  readonly fns = new Map<string, FnDef[]>()
  readonly findings: Finding[] = []
  /** Request data a middleware put on the request, by property. */
  readonly left = new Map<string, Value>()
  /** What left a request handler as an error: `throw new Error("bad " + req.query.x)`, for the app's error handler. */
  thrown: Value = []
  readonly memoThrown = new Map<Node, Map<string, Value>>()
  readonly modules = new Modules()
  /** Functions a framework calls, with what it puts in each parameter. */
  readonly given = new Map<object, Map<number, Given>>()
  readonly contents = new Map<string, string>()
  private reported = new Map<string, number>()
  /** Work left for the file being analysed as a root, and spent in all. */
  budget = ROOT_WORK
  work = 0
  /** (function, arguments) already analysed → what it returned: a helper called from fifty places is read once per distinct input. */
  readonly memo = new Map<Node, Map<string, Value>>()
  /** A function called by name from another file than the one being read. */
  fnIn(file: string): FnOf {
    return Object.assign((callee: Node) => {
      const ent = this.modules.entity(callee, file), content = ent?.t === "fn" ? this.contents.get(ent.def.file) : undefined
      return ent?.t === "fn" && content !== undefined ? { node: ent.def.node, content, fnOf: this.fnIn(ent.def.file) } : undefined
    }, { pattern: (name: string) => this.patternOf(name) })
  }
  private patterns = new Map<string, string | undefined>()
  /** `NAME_RE` imported from a file of constants: its pattern, when every file that has one by this name agrees. */
  patternOf(name: string): string | undefined {
    if (!/^(?:[A-Z][A-Z0-9_]+|\w*(?:[rR]e|[rR]egexp?|[pP]attern))$/.test(name)) return undefined
    if (!this.patterns.has(name)) {
      const all = new Set([...this.contents.values()].filter((c) => c.includes(name)).map((c) => constPattern(name, c)).filter((x) => x !== undefined))
      this.patterns.set(name, all.size === 1 ? [...all][0] : undefined)
    }
    return this.patterns.get(name)
  }
  /**
   * `router.post('/reset', validate(schemas.reset), users.reset)` with `token: Joi.string()` in `reset`: where the
   * handler reads the field, it is text. The place is the first step of the value.
   */
  textByRoute(f: Fact): boolean {
    const at = f.steps[0], field = /\.(?:body|query|params)\.(\w+)$/.exec(f.src)?.[1] ?? (/\.(?:body|query|params)$/.test(f.src) ? /^\w+$/.exec(f.steps[1]?.text ?? "")?.[0] : undefined)
    const own = at && this.contents.get(at.file)
    if (!field || !own || ![...this.contents.values()].some((c) => /['"](?:joi|@hapi\/joi|celebrate|yup|zod)['"]/.test(c))) return false
    const name = [...own.split("\n").slice(0, at.line).join("\n").matchAll(/\b(?:exports\.|function\s+|const\s+|static\s+)?(\w+)\s*(?:[:=]\s*(?:\w+\()?\s*(?:async\s*)?(?:function\b|\([^()]*\)\s*=>)|\(\s*_?req\w*\s*,\s*_?res\w*[^)]*\)\s*\{)/g)].map((m) => m[1]!).filter((x) => !/^(?:function|async)$/.test(x)).at(-1)
    if (!name) return false
    const route = new RegExp(`\\.(?:get|post|put|patch|delete|all)\\([^;]{0,300}?\\b(?:validate\\w*|celebrate|validator|joi\\w*)\\(\\s*([\\w.]+)[^;]{0,200}?\\b${name}\\b`)
    for (const c of this.contents.values()) {
      const schema = c.includes(name) ? route.exec(c)?.[1]?.split(".").pop() : undefined
      if (schema && [...this.contents.values()].some((s) => {
        const from = new RegExp(`\\b${schema}\\s*[:=]`).exec(s)
        return !!from && new RegExp(`\\b${field}\\s*:\\s*(?:Joi|yup|z)\\s*\\.\\s*(?:string|number|boolean|date)\\(`).test(s.slice(from.index, from.index + 1500).split(/\n\}|\n\s{0,2}\w+\s*[:=]\s*(?:\{|Joi)/).slice(0, 2).join("\n"))
      })) return true
    }
    return false
  }
  private helpers: RegExp | null | undefined
  /** One of the project's own containment checks is called just before the sink, or anywhere on the way with this value. */
  confines(content: string, file: string, line: number, steps: Step[]): boolean {
    if (this.helpers === undefined) this.helpers = pathHelpers(this.contents.values(), "js")
    if (!this.helpers) return false
    const lines = content.split("\n"), own = steps.filter((x) => x.file === file && x.line > 0)
    const first = Math.min(line, ...own.map((x) => x.line)), last = Math.max(line, ...own.map((x) => x.line))
    if (own.length && this.helpers.test(lines.slice(Math.max(0, Math.max(line - 60, Math.min(first, line)) - 1), line).join("\n"))) return true
    const names = own.map((x) => /^[\w$]+$/.exec(x.text)?.[0]).filter((x): x is string => !!x && x.length > 1)
    if (!names.length) return false
    const passed = new RegExp(`${this.helpers.source}[^\\n]*\\b(?:${[...new Set(names)].join("|").replace(/\$/g, "\\$")})\\b`)
    return lines.slice(Math.max(0, first - 1), last).some((l) => passed.test(l))
  }
  /** The same, for what the call left in the object it was made on (`this.x = …`). */
  readonly memoSelf = new Map<Node, Map<string, Value>>()
  /** `new Promise((resolve) => …)`: what was handed to each `resolve` in scope. */
  readonly resolvers = new Map<string, Value>()
  /** Function nodes analysed at least once (in context or as a root). */
  readonly analysed = new WeakSet<object>()

  define(name: string, node: Node, file: string, content: string) {
    if (!name || GENERIC.has(name) || name.length < 3) return
    const list = this.fns.get(name) ?? []
    if (list.length < 4) list.push({ name, node, file, content })
    this.fns.set(name, list)
  }

  lookup(name: string): FnDef | undefined {
    const list = this.fns.get(name)
    return list && list.length <= 2 ? list[0] : undefined
  }

  report(f: Finding) {
    const key = `${f.kind}|${f.file}|${f.line}|${f.fact.src}|${f.fact.steps[0]?.file}:${f.fact.steps[0]?.line}`
    const at = this.reported.get(key)
    if (at !== undefined) {
      // The same value by another way, past the check: that way is the hole.
      if (doubts(f) < doubts(this.findings[at])) this.findings[at] = f
      return
    }
    if (this.findings.length >= MAX_FINDINGS * 4) return
    this.reported.set(key, this.findings.length)
    this.findings.push(f)
  }
}

/** Collect named functions (declarations, `const f = () =>`, methods, exports) for call resolution. */
function index(project: Project, ast: Node, file: string, content: string) {
  const visit = (n: Node | undefined, depth: number) => {
    if (!n || typeof n !== "object" || depth > 60) return
    if (n.type === "FunctionDeclaration" && (n.id as Node)?.name) project.define(String((n.id as Node).name), n, file, content)
    if (n.type === "VariableDeclarator" && (n.id as Node)?.type === "Identifier" && /Function|Arrow/.test(String((n.init as Node)?.type ?? "")))
      project.define(String((n.id as Node).name), n.init as Node, file, content)
    if ((n.type === "ClassMethod" || n.type === "ObjectMethod") && (n.key as Node)?.type === "Identifier") project.define(String((n.key as Node).name), n, file, content)
    if (n.type === "ObjectProperty" && (n.key as Node)?.type === "Identifier" && /Function|Arrow/.test(String((n.value as Node)?.type ?? "")))
      project.define(String((n.key as Node).name), n.value as Node, file, content)
    if (n.type === "AssignmentExpression" && /Function|Arrow/.test(String((n.right as Node)?.type ?? ""))) {
      const t = text(n.left as Node)
      const name = t.split(".").pop() ?? ""
      if (name !== "exports") project.define(name, n.right as Node, file, content)
    }
    for (const [k, v] of Object.entries(n)) {
      if (k === "loc" || k === "start" || k === "end" || k === "leadingComments" || k === "trailingComments" || k === "extra") continue
      if (Array.isArray(v)) for (const c of v) visit(c as Node, depth + 1)
      else if (v && typeof v === "object" && (v as Node).type) visit(v as Node, depth + 1)
    }
  }
  visit(ast, 0)
}

const HTML_TEXT = /<\/?[a-zA-Z][^<>]*>|<[a-zA-Z][\w-]*\s[^<>]*=\s*["']?\s*$|<!DOCTYPE/i
/** Values that can put `{ $ne: null }` in place of a filter's field: a string cannot, nor can what already sits under an operator. */
const TEXT_STEP = /^`|(?:^|\.)(?:String|toString|trim|toLowerCase|toUpperCase|slice|substring|replace|replaceAll|split|padStart|normalize|searchParams\.get|URLSearchParams)\(\)$/
const isText = (f: Fact): boolean => {
  // JSON.parse(String(x)) is an object again.
  const from = f.steps.map((s) => /\bparse\(\)$/.test(s.text)).lastIndexOf(true)
  return from < 0 && /\.(?:params|headers|cookies)\b|searchParams/.test(f.src) || f.steps.slice(from + 1).some((s) => TEXT_STEP.test(s.text))
}
const operators = (v: Value, optional: Set<string>): Value => v.filter((f) => !isText(f) &&
  !/(?:^|\.)\$(?:gte?|lte?|in|nin|eq|ne|regex|exists|size)\b/.test(f.field ?? "") && !(f.field && optional.has(f.field.split(".")[0])))

const PASTED = /^(?:TemplateLiteral|BinaryExpression)$/

class Ctx {
  private returns: Value = []
  /** What `this` holds after the body ran, by field. */
  self: Value = []
  /** The class the method being read is written in; `cls` is the object's, which may be below it. */
  own?: ClassDef
  /** Names this function declares itself: assignments to the others reach the enclosing function. */
  private locals = new Set<string>()
  /** What local names stand for (functions, instances, package members); null hides an outer name. */
  private scope: Map<string, Entity | null>
  /** The names around a function that was made inside another one, in a file read on its own. */
  private outer?: Scope
  private reqNames: Set<string>
  constructor(
    private project: Project, private file: string, private content: string,
    private calls: number, private nest: number, private callStack: Set<object>,
    private cls?: ClassDef, scope?: Map<string, Entity | null>, reqNames?: Set<string>,
  ) {
    this.scope = new Map(scope ?? [])
    this.reqNames = new Set(reqNames ?? [])
  }

  private step(n: Node | undefined, t: string): Step {
    return { line: lineOf(n), text: t.length > 80 ? `${t.slice(0, 77)}…` : t, file: this.file }
  }

  private spend(): boolean {
    this.project.work++
    return --this.project.budget > 0 && this.project.work <= MAX_WORK
  }

  private fact(src: string, at: Node | undefined, extra: Partial<Fact> = {}): Value {
    return [{ src, safe: new Set(), steps: [this.step(at, src)], client: false, ...extra }]
  }

  /** Analyse a function body with `args` bound to its parameters; returns what it returns. */
  /** The text of errors that leave the code being read. */
  thrown: Value = []

  /** `new Error(text)`, `createError(400, text)`: an object with the text as its message. */
  private errorOf(n: Node | undefined, env: Env): Value {
    const v = this.expr(n, env)
    if (v.length || !n || !/^(?:New|Call)Expression$/.test(String(n.type)) || !/Error|Exception|Boom/.test(text(n.callee as Node))) return v
    return under(merge(...((n.arguments as Node[]) ?? []).filter((a) => !/Object|Function|Arrow/.test(String(a.type))).map((a) => this.expr(a, env))), "message")
  }

  fn(node: Node, args: Value[], closure: Env, ents: (Entity | undefined)[] = [], reqs: number[] = []): Value {
    this.project.analysed.add(node)
    const env: Env = closure.fork()
    const params = (node.params as Node[] | undefined) ?? []
    const resNext = (i: number) => RES_NAME.test(String((params[i + 1] as Node)?.name ?? ""))
    params.forEach((p, i) => {
      const inner = (p.type === "TSParameterProperty" ? p.parameter : p) as Node
      const id = (inner?.type === "AssignmentPattern" ? inner.left : inner) as Node
      const name = id?.type === "Identifier" ? String(id.name) : ""
      if (name) {
        const type = typeName(id)
        this.scope.set(name, ents[i] ?? this.project.modules.paramOf(node, name, this.file, this.cls) ?? null)
        if ((type && REQ_TYPE.test(type)) || (resNext(i) && !args[i]?.length && !/^(?:err|error|e)$/.test(name))) this.reqNames.add(name)
        else if (!REQ_NAME.test(name)) this.reqNames.delete(name)
        // `!request`: called that, and ours.
        if (type && REQ_NAME.test(name) && this.project.ownShape(type)) { this.reqNames.add(`!${name}`); this.reqNames.delete(name) }
        else this.reqNames.delete(`!${name}`)
      }
      // ({ repo }) => …
      else if (id?.type === "ObjectPattern") for (const k of patternNames(id)) {
        const from = ents[i], ent = from ? this.project.modules.member(from, k) : this.project.modules.paramOf(node, k, this.file, this.cls)
        this.scope.set(k, ent ?? null)
      }
      let v = args[i] ?? []
      const given = v.length ? undefined : this.project.given.get(node)?.get(i)
      // (err, req, res, next) => … and app.on("error", (err, ctx) => …) get what the handlers threw.
      if (!v.length && i === 0 && this.project.thrown.length && /^(?:e|ex|err|error|exception)$/.test(name) && (params.length === 4 && resNext(1) || params.length === 2 && /^(?:ctx|context)$/.test(String((params[1] as Node)?.name ?? "")))) v = this.project.thrown
      if (given?.as === "request" || (!v.length && reqs.includes(i))) {
        if (id?.type === "ObjectPattern") { this.bindRequest(id, env); return }
        if (name) this.reqNames.add(name)
      } else if (given && !/^TS(?:Number|Boolean)Keyword$/.test(String(((id?.typeAnnotation as Node)?.typeAnnotation as Node)?.type ?? "")))
        v = this.fact(`${given.src}${name ? ` ${name}` : ""}`, p, given.field ? { field: given.field } : {})
      const deco = ((p.decorators ?? id?.decorators) as Node[] | undefined)?.map((d) => text(d.expression as Node).replace(/\(\)$/, "")).find((d) => PARAM_DECORATOR.test(d))
      const scalar = /^TS(?:Number|Boolean)Keyword$/.test(String(((id?.typeAnnotation as Node)?.typeAnnotation as Node)?.type ?? ""))
      if (deco && !scalar && !/Parse(?:Int|Float|Bool|UUID|Enum)Pipe/.test(this.lineText(p))) v = merge(v, this.fact(`@${deco}() ${name || "params"}`, p, /^(?:Body|Query|Param|Payload|MessageBody|Args)$/.test(deco) ? { typed: this.project.dto(typeName(id)) } : {}))
      // ({ query, params, body }, res) and Next/Remix/SvelteKit handlers' ({ request, params }).
      if (id?.type === "ObjectPattern" && !v.length && (resNext(i) || (i === 0 && this.isHandlerPattern(id, node)))) { this.bindRequest(id, env); return }
      this.bind(p, v, env, node)
      // constructor(private cmd: string)
      if (p.type === "TSParameterProperty" && name && v.length) env.set(`this.${name}`, withStep(v, this.step(p, `this.${name}`)))
    })
    const body = node.body as Node
    if (!body) return []
    if (body.type === "BlockStatement") this.block(body.body as Node[], env)
    else this.returns = merge(this.returns, this.expr(body, env))
    // `let data = ""; req.on("data", (c) => { data += c })`: a callback writes to the function around it.
    if (this.nest > 1) for (const [k, v] of env.delta(closure) ?? []) {
      if (v?.length && !this.locals.has(k) && closure.has(k)) closure.set(k, merge(closure.get(k) ?? [], v))
    }
    if (this.nest === 1) this.self = this.fields(env)
    return this.returns
  }

  /** What `this` holds, by field; `*` stands for fields whose names the client chose. */
  private fields(env: Env): Value {
    let out: Value = []
    if (this.cls) for (const [k, v] of env) if (v.length && /^this\.(?:#?\w+|\*)$/.test(k)) out = merge(out, under(v, k.slice(5)))
    return out
  }

  /** A method of this object ran: what it stored is here now. */
  private store(env: Env, before: Value, after: Value, line: Step) {
    const had = new Set(before.map((f) => `${f.src}|${f.field}`))
    for (const f of after) if (f.field && !had.has(`${f.src}|${f.field}`)) {
      const k = f.field.split(".")[0]!
      env.set(`this.${k}`, merge(env.get(`this.${k}`) ?? [], withStep(pick([f], k), line)))
    }
  }

  private lineText(n: Node | undefined): string {
    return this.content.split("\n", lineOf(n) + 1)[lineOf(n) - 1] ?? ""
  }

  /** `{ params, searchParams, request, query }` of a route handler or a server page, by the function's name. */
  private isHandlerPattern(p: Node, fn: Node): boolean {
    const keys = ((p.properties as Node[]) ?? []).map((x) => String((x.key as Node)?.name ?? ""))
    if (!keys.some((k) => /^(?:params|searchParams|query|request|req)$/.test(k))) return false
    const name = String((fn.id as Node)?.name ?? "")
    return /^(?:loader|action|getServerSideProps|GET|POST|PUT|PATCH|DELETE)$/.test(name) || /(?:^|\/)(?:page|route|layout|\+server|\+page\.server)\.[jt]sx?$/.test(this.file)
  }

  /** Destructured request: each client-controlled member is its own source. */
  private bindRequest(p: Node, env: Env) {
    for (const x of (p.properties as Node[]) ?? []) {
      const key = String((x.key as Node)?.name ?? "")
      const target = (x.value ?? x.argument) as Node
      const name = target?.type === "Identifier" ? String(target.name) : ""
      if (/^(?:request|req)$/.test(key) && name) { this.reqNames.add(name); this.scope.set(name, null) }
      this.bind(target, REQ_MEMBER.test(key) ? this.fact(`request.${key}`, x) : [], env, p)
    }
  }

  private isReq(n: Node | undefined): boolean {
    const t = text(n)
    const last = t.split(".").pop() ?? ""
    return /^(?:req|request)$/.test(last) || (n?.type === "Identifier" && this.reqNames.has(t)) || /^(?:ctx|context)$/.test(t)
  }

  /** Inside `Object.fromEntries(…)`: a two-element array is a name and what it holds. */
  private pairs = false
  /** Every text a variable was given, our unknown pieces as `\0`. */
  private begun = new Map<string, string[]>()

  private bind(pattern: Node | undefined, v: Value, env: Env, at: Node) {
    if (!pattern) return
    switch (pattern.type) {
      case "Identifier": this.locals.add(String(pattern.name)); this.begun.set(String(pattern.name), at.type === "VariableDeclarator" && at.init ? [shape(at.init as Node)] : []); env.set(String(pattern.name), v.length ? withStep(v, this.step(pattern, String(pattern.name))) : []); return
      case "AssignmentPattern": this.bind(pattern.left as Node, merge(v, this.expr(pattern.right as Node, env)), env, at); return
      case "ObjectPattern":
        for (const p of (pattern.properties as Node[]) ?? []) {
          if (p.type === "RestElement") this.bind(p.argument as Node, v, env, at)
          else {
            const key = (p.key as Node)?.type === "Identifier" && !p.computed ? String((p.key as Node).name) : undefined
            // `const { filepath } = file`: where the server put the upload, see the member of the same name.
            const own = key !== undefined && TEMP_FILE.test(key) ? v.filter((f) => !UPLOADED.test(f.src)) : v
            this.bind((p.value as Node) ?? (p.key as Node), pick(own, key), env, at)
          }
        }
        return
      case "ArrayPattern":
        // `[k, v]` of Object.entries().
        // `const [, name, value] = m`: groups of a pattern.
        for (const [i, e] of ((pattern.elements as Node[]) ?? []).entries()) if (v.some((f) => /^\d+$/.test(f.field ?? ""))) this.bind(e, pick(v, String(i)), env, at)
        else this.bind(e, v.some((f) => f.field === NAME || f.field === HELD) ? pick(v.filter((f) => f.field === undefined || f.field === (i ? HELD : NAME)), undefined) : v, env, at)
        return
      case "RestElement": this.bind(pattern.argument as Node, v, env, at); return
      case "TSParameterProperty": this.bind(pattern.parameter as Node, v, env, at); return
    }
  }

  private block(stmts: Node[], env: Env) {
    // Functions are hoisted: a call above the declaration means this one.
    for (const s of stmts ?? []) if (s?.type === "FunctionDeclaration" && s.id && this.nest) this.scope.set(String((s.id as Node).name), { t: "fn", def: { node: s, file: this.file, cls: this.cls } })
    for (const s of stmts ?? []) this.stmt(s, env)
  }

  /** Members of a request (`req.query.kind`) a condition around or above has pinned. */
  private pinned = new Set<string>()
  private narrow(env: Env, names: string[]) {
    if (!names.length) return
    for (const k of names) if (k.startsWith("path:") && env.has(k.slice(5))) env.set(k.slice(5), flat(env.get(k.slice(5))!))
    for (const k of names) {
      const [, how, name] = /^(dir|keys|root|single):(.*)$/.exec(k) ?? [], v = name && env.get(name)
      if (v) env.set(name, v.map((f) => proved(f, how!)))
    }
    narrow(env, names, this.pinned, (v) => makeSafe(v, ["ssrf", "redirect"]))
  }

  /** A function of the project by its name where we are. */
  private readonly fnOf: FnOf = Object.assign((callee: Node) => {
    const ent = this.entity(callee)
    const content = ent?.t === "fn" ? this.project.contents.get(ent.def.file) : undefined
    return ent?.t === "fn" && content !== undefined ? { node: ent.def.node, content, fnOf: this.project.fnIn(ent.def.file) } : undefined
  }, {
    pattern: (name: string) => this.project.patternOf(name),
    cond: (n: Node) => {
      const c = this.conds.get(String(n.name))
      return c && typeof c.end === "number" && typeof n.start === "number" && c.end < n.start && n.start - c.end < 4000 ? c : undefined
    },
  })
  /** `const ok = NAME.test(x)`: conditions that were given a name. */
  private readonly conds = new Map<string, Node>()
  private pins(test: Node | undefined): Pins { return pinsOf(test, text, this.content, this.fnOf) }

  /** After `checkName(name)` that throws for anything else, `name` is what it wants. */
  private asserted(def: ModuleFn, argNodes: Node[], env: Env, hosts = true) {
    const at = this.project.asserts.get(def.node) ?? assertedParams(def.node, text, this.project.contents.get(def.file) ?? "", this.fnOf)
    this.project.asserts.set(def.node, at)
    for (const i of at) if (argNodes[i]?.type === "Identifier" && env.has(String(argNodes[i].name))) env.set(String(argNodes[i].name), [])
    // assertAllowedRemoteUrl(url): throws after a look at the host.
    const name = String((def.node.id as Node | undefined)?.name ?? (def.node.key as Node | undefined)?.name ?? "")
    // assertSafeAppId(id) { if (!isValidAppId(id)) throw … }: a check on a name that we cannot follow to its end.
    if (/^(?:assert|ensure|require|validate|check|verify)_?(?:Is)?(?:Safe|Valid|Allowed|Known)\w*(?:Id|Name|Path|Slug|Key|File|Filename|Segment|Component)s?$/.test(name) && argNodes[0]?.type === "Identifier" && env.get(String(argNodes[0].name))?.length &&
      /\bif\s*\(\s*!?[^;]{0,200}\bthrow\b/.test((this.project.contents.get(def.file) ?? "").slice(Number(def.node.start ?? 0), Number(def.node.end ?? 0))))
      env.set(String(argNodes[0].name), makeSafe(env.get(String(argNodes[0].name))!, ["file"]).map((f) => ({ ...f, doubt: true })))
    if (hosts && /^(?:assert|ensure|validate|check|verify|require)/i.test(name) && (SITE_CHECK.test(name) || /url|host|origin/i.test(name)) && argNodes[0]?.type === "Identifier" && env.get(String(argNodes[0].name))?.length) {
      const body = (this.project.contents.get(def.file) ?? "").slice(Number(def.node.start ?? 0), Number(def.node.end ?? 0))
      if (readsHost(body) && /\bthrow\b/.test(body)) { const k = String(argNodes[0].name); env.set(k, makeSafe(env.get(k)!, ["ssrf", "redirect"])) }
    }
  }

  /** An expression evaluated where a condition holds. */
  private where(n: Node, env: Env, names: string[]): Value {
    if (!names.length) return this.expr(n, env)
    const before = this.pinned, e = env.fork()
    this.pinned = new Set(before)
    this.narrow(e, names)
    const v = this.expr(n, e)
    this.pinned = before
    env.adopt(EnvMap.join([env.fork(), e], merge))
    return v
  }

  private branch(nodes: (Node | undefined)[], env: Env, pins: Pins = NOTHING, empty?: { name: string; at: number }) {
    const outs: Env[] = []
    const before = this.pinned, kept: Set<string>[] = []
    for (const [i, n] of nodes.entries()) {
      const e = env.fork()
      this.pinned = new Set(before)
      this.narrow(e, i ? pins.no : pins.yes)
      if (empty?.at === i) e.set(empty.name, [])
      if (n) this.stmt(n, e)
      // `if (!KNOWN.has(x)) continue`: the rest of the loop body sees only known ones.
      const last = n?.type === "BlockStatement" ? (n.body as Node[]).at(-1) : n
      if ((pins.yes.length || pins.no.length) && last?.type === "ContinueStatement") continue
      if (!n || !leaves(n)) kept.push(this.pinned)
      // `if (!ok) return`: what happened inside never reaches the code below.
      if (!n || !leaves(n)) outs.push(e)
    }
    this.pinned = kept.length ? common(kept) : before
    if (outs.length) env.adopt(EnvMap.join(outs, merge))
  }

  private stmt(s: Node | undefined, env: Env) {
    if (!s || !this.spend()) return
    switch (s.type) {
      case "BlockStatement": this.block(s.body as Node[], env); return
      case "ExpressionStatement": this.expr(s.expression as Node, env); return
      case "VariableDeclaration":
        for (const d of (s.declarations as Node[]) ?? []) {
          const init = d.init as Node | undefined, id = d.id as Node
          if (id?.type === "Identifier") {
            if (init && s.kind === "const" && (/^(?:Logical|Binary|Unary)Expression$/.test(String(init.type)) && init.operator !== "??" && !/^[-+~*/%]$|typeof|void/.test(String(init.operator)) || init.type === "CallExpression" && /^(?:is|has|valid|ok|safe|allowed|known|matches)/i.test(String(id.name)))) this.conds.set(String(id.name), init)
            else this.conds.delete(String(id.name))
            const ent = init && this.nest ? this.entity(init) : undefined
            if (this.nest) this.scope.set(String(id.name), ent ?? null)
            // `const request = parseOpen(message)`, `const req = { url, method }`: ours, whatever it is called.
            const made = init?.type === "AwaitExpression" ? (init.argument as Node) : init
            if (/^_?req(?:uest)?$/.test(String(id.name))) {
              if (made?.type === "ObjectExpression" || made?.type === "CallExpression" && !/\b(?:_?req|ctx|context|c|event|args|arguments|http)\b|[rR]equest/.test(text(made.callee as Node) + " " + ((made.arguments as Node[]) ?? []).map((a) => text(a)).join(" "))) this.reqNames.add(`!${id.name}`)
              else this.reqNames.delete(`!${id.name}`)
            }
          } else if (id?.type === "ObjectPattern" && init && this.nest) {
            const from = this.entity(init)
            for (const p of (id.properties as Node[]) ?? []) {
              const key = String((p.key as Node)?.name ?? ""), local = (p.value as Node)?.type === "Identifier" ? String((p.value as Node).name) : ""
              if (local) this.scope.set(local, (from && this.project.modules.member(from, key)) ?? null)
            }
          }
          // const { body, query } = req
          if (id?.type === "ObjectPattern" && init && this.isReq(init) && !this.expr(init, env).length) { this.bindRequest(id, env); continue }
          this.bind(id, init ? this.expr(init, env) : [], env, d)
        }
        return
      case "ReturnStatement": {
        if (!s.argument) return
        this.returns = merge(this.returns, this.expr(s.argument as Node, env))
        return
      }
      case "IfStatement": this.expr(s.test as Node, env); this.branch([s.consequent as Node, s.alternate as Node], env, this.pins(s.test as Node), emptyWhere(s.test as Node)); return
      case "ForStatement":
        if (s.init && (s.init as Node).type === "VariableDeclaration") this.stmt(s.init as Node, env)
        else if (s.init) this.expr(s.init as Node, env)
        this.stmt(s.body as Node, env)
        return
      case "ForInStatement":
      case "ForOfStatement": {
        // for await (const chunk of req)
        // for (const [column, value] of [["name", body.name], …]): each place of the pairs on its own.
        let over = s.right as Node
        while (/^(?:TSAsExpression|TSSatisfiesExpression|ParenthesizedExpression)$/.test(String(over?.type))) over = over.expression as Node
        const pairs = over?.type === "ArrayExpression" ? ((over.elements as Node[]) ?? []) : [], decl = s.left as Node
        const names = decl.type === "VariableDeclaration" ? (decl.declarations as Node[])[0]?.id as Node | undefined : undefined
        if (names?.type === "ArrayPattern" && pairs.length && pairs.every((p) => p?.type === "ArrayExpression" && ((p.elements as Node[]) ?? []).every((e) => e && e.type !== "SpreadElement"))) {
          for (const [i, e] of ((names.elements as (Node | null)[]) ?? []).entries()) if (e) this.bind(e, merge(...pairs.map((p) => this.expr((p.elements as Node[])[i], env))), env, (decl.declarations as Node[])[0]!)
          this.stmt(s.body as Node, env)
          return
        }
        const rt = s.await ? text(s.right as Node) : ""
        const right = rt && (/^(?:req|request)$/.test(rt) || this.reqNames.has(rt)) ? this.fact(`${rt} body`, s) : this.expr(s.right as Node, env)
        const left = s.left as Node
        const word = left.type === "VariableDeclaration" ? (left.declarations as Node[])[0]?.id as Node | undefined : undefined
        if (word?.type === "Identifier") {
          if (pairs.length && pairs.length <= 12 && pairs.every((p) => p?.type === "StringLiteral" && !String(p.value).includes("."))) this.said.set(String(word.name), pairs.map((p) => String(p.value)))
          else this.said.delete(String(word.name))
        }
        if (left.type === "VariableDeclaration") for (const d of (left.declarations as Node[]) ?? []) this.bind(d.id as Node, right, env, d)
        else this.assign(left, right, env)
        this.stmt(s.body as Node, env)
        return
      }
      case "WhileStatement":
      case "DoWhileStatement": this.expr(s.test as Node, env); this.stmt(s.body as Node, env); return
      case "TryStatement": {
        // The handler starts from anywhere in the block, and its own assignments do not undo those of the block that went through.
        const before = env.fork(), through = env.fork()
        const outer = this.thrown
        this.thrown = []
        this.stmt(s.block as Node, through)
        const inside = merge(this.thrown, /\bawait\s+next\(\s*\)/.test(this.content.slice(Number(s.start), Number(s.end))) ? this.project.thrown : [])
        this.thrown = s.handler ? outer : merge(outer, inside)
        const handler = (s.handler as Node | undefined)?.body as Node | undefined
        if (!handler) env.adopt(through)
        else {
          const caught = EnvMap.join([before, through], merge).fork()
          const param = (s.handler as Node).param as Node | undefined
          if (param && inside.length) this.bind(param, inside, caught, param)
          this.stmt(handler, caught)
          const outs = [...(leaves(s.block as Node) ? [] : [through]), ...(leaves(handler) ? [] : [caught])]
          if (outs.length) env.adopt(EnvMap.join(outs, merge))
        }
        if (s.finalizer) this.stmt(s.finalizer as Node, env)
        return
      }
      case "SwitchStatement": {
        this.expr(s.discriminant as Node, env)
        const outs: Env[] = []
        let through: Env | undefined
        for (const c of (s.cases as Node[]) ?? []) {
          const e: Env = through ? EnvMap.join([env.fork(), through], merge).fork() : env.fork()
          const body = (c.consequent as Node[]) ?? []
          // case 'a': the value is that one, unless `default:` falls into it.
          const on = s.discriminant as Node, before = this.pinned
          if (c.test && /Literal$/.test(String((c.test as Node).type)) && !(through && ((s.cases as Node[]) ?? []).slice(0, ((s.cases as Node[]) ?? []).indexOf(c)).some((x) => !x.test))) {
            if (on.type === "Identifier") e.set(String(on.name), [])
            else if (on.type === "MemberExpression") this.pinned = new Set([...before, text(on)])
          }
          this.block(body, e)
          this.pinned = before
          let last = body.at(-1)
          if (last?.type === "BlockStatement") last = (last.body as Node[]).at(-1)
          through = undefined
          if (last?.type === "BreakStatement") outs.push(e)
          else if (!leaves(last)) through = e
        }
        if (through) outs.push(through)
        if (!((s.cases as Node[]) ?? []).some((c) => !c.test)) outs.push(env.fork())
        if (outs.length) env.adopt(EnvMap.join(outs, merge))
        return
      }
      case "LabeledStatement": this.stmt(s.body as Node, env); return
      case "ThrowStatement": {
        const v = this.errorOf(s.argument as Node, env)
        if (v.length) this.thrown = merge(this.thrown, withStep(v, this.step(s, "throw")))
        return
      }
      case "FunctionDeclaration": this.closure(s, env); return
      case "ExportNamedDeclaration":
      case "ExportDefaultDeclaration": {
        const d = s.declaration as Node | undefined
        if (d && /Statement|Declaration/.test(String(d.type)) && d.type !== "ClassDeclaration") this.stmt(d, env)
        else if (d) this.expr(d, env)
        return
      }
      case "TSExportAssignment": this.expr(s.expression as Node, env); return
      case "ClassDeclaration": {
        const cls = this.nest && s.id ? this.project.modules.entity({ ...s, type: "ClassExpression" } as Node, this.file) : undefined
        if (cls) this.scope.set(String((s.id as Node).name), cls)
        this.expr(s, env)
        return
      }
    }
  }

  private entity(n: Node | undefined): Entity | undefined {
    const { scope, outer } = this
    return this.project.modules.entity(n, this.file, outer ? { has: (k) => scope.has(k) || outer.has(k), get: (k) => (scope.has(k) ? scope.get(k) : outer.get(k)) } : scope, this.cls)
  }

  /** A nested function seen during analysis: analysed now, with the enclosing variables in scope. */
  private closure(fn: Node, env: Env, args: Value[] = [], cls = this.cls): Value {
    if (this.nest >= MAX_NEST || this.callStack.has(fn)) return []
    const stack = new Set(this.callStack).add(fn)
    const inner = new Ctx(this.project, this.file, this.content, this.calls, this.nest + 1, stack, cls, this.scope, this.reqNames)
    const own = new Set(((fn.params as Node[]) ?? []).map((q) => String(q?.name ?? "")))
    for (const [k, words] of this.said) if (!own.has(k)) inner.said.set(k, words)
    inner.outer = this.outer
    inner.pairs = this.pairs
    inner.begun = new Map(this.begun)
    const out = inner.fn(fn, args, env)
    if (inner.thrown.length) this.thrown = merge(this.thrown, inner.thrown)
    return out
  }

  /** One of the project's functions, with these arguments. The same input is analysed once. */
  private invoke(def: ModuleFn, args: Value[], ents: (Entity | undefined)[], line: Step, on?: { value: Value }, reqs: number[] = [], said: [string, string][] = []): Value {
    const node = def.node
    if (this.calls >= MAX_DEPTH || this.callStack.has(node)) return []
    const content = this.project.contents.get(def.file)
    if (content === undefined) return []
    const key = [...args, on?.value ?? []].map((a) => a.map((f) => `${f.src}@${f.steps[0]?.file}:${f.steps[0]?.line}/${f.field ?? ""}/${[...f.safe].sort().join("+")}/${f.html ? "h" : ""}${f.sql ? "q" : ""}${f.str ? "s" : ""}${f.doubt ? "?" : ""}`).join(",")).join("|") +
      // The same helper with another callback is another analysis.
      ents.map((e) => (e?.t === "fn" ? `#${e.def.file}:${String(e.def.node.start)}` : e?.t === "inst" ? `@${e.cls.file}:${e.cls.name}` : "")).join("") + (reqs.length ? `|req ${reqs.join(",")}` : "") + (def.own && def.own !== def.cls ? `|on ${def.cls?.file}:${def.cls?.name}` : "") + said.map((x) => `|${x.join("=")}`).join("")
    const known = this.project.memo.get(node) ?? new Map<string, Value>()
    this.project.memo.set(node, known)
    const hit = known.get(key)
    const selves = this.project.memoSelf.get(node) ?? new Map<string, Value>()
    this.project.memoSelf.set(node, selves)
    const threw = this.project.memoThrown.get(node) ?? new Map<string, Value>()
    this.project.memoThrown.set(node, threw)
    if (hit) {
      if (on) on.value = selves.get(key) ?? []
      if (threw.get(key)?.length) this.thrown = merge(this.thrown, withStep(threw.get(key)!, line))
      return withStep(hit, line)
    }
    known.set(key, [])
    const stack = new Set(this.callStack).add(node)
    const c = new Ctx(this.project, def.file, content, this.calls + 1, 1, stack, def.cls)
    c.own = def.own ?? def.cls
    c.outer = def.scope
    for (const [k, word] of said) c.said.set(k, [word])
    const fields: Env = new EnvMap()
    for (const f of on?.value ?? []) if (f.field) {
      const k = f.field.split(".")[0]
      fields.set(`this.${k}`, merge(fields.get(`this.${k}`) ?? [], pick([f], k)))
    }
    let ret = c.fn(node, args.map((a) => withStep(a, line)), fields, ents, reqs)
    // `unseal(state)`: what comes back carries our own signature.
    if (ret.length && /\btimingSafeEqual\s*\(/.test(bodyText(content, node)) && /[hH]mac/.test(content)) ret = []
    known.set(key, ret)
    selves.set(key, c.self)
    if (c.thrown.length) { threw.set(key, c.thrown); this.thrown = merge(this.thrown, withStep(c.thrown, line)) }
    if (on) on.value = c.self
    return withStep(ret, line)
  }

  /** The arguments that are the request itself, for a helper that looks into it: `const body = readBody(req)`. */
  private requestArgs(def: ModuleFn, argNodes: (Node | undefined)[]): number[] {
    const out: number[] = []
    argNodes.forEach((a, i) => {
      if (a?.type !== "Identifier" || !/^(?:req|request)$/.test(String(a.name)) && !this.reqNames.has(String(a.name))) return
      const p = ((def.node.params as Node[]) ?? [])[i], id = p?.type === "AssignmentPattern" ? (p.left as Node) : p
      if (id?.type === "ObjectPattern") { out.push(i); return }
      if (id?.type !== "Identifier") return
      const name = String(id.name).replace(/\$/g, "\\$"), src = this.project.contents.get(def.file)?.slice(Number(def.node.start), Number(def.node.end)) ?? ""
      if (new RegExp(`\\b${name}\\s*\\??\\.\\s*(?:body|query|params|cookies|headers|url|originalUrl|nextUrl|json|text|formData|param|get|header)\\b|[(,]\\s*${name}\\s*[,)]|=\\s*${name}\\b`).test(src.slice(Number(id.end) - Number(def.node.start)))) out.push(i)
    })
    return out
  }

  /** Library mode: the parameters of exported functions and public methods, as callers may fill them. */
  library(program: Node) {
    const seen = new Set<Node>()
    const enter = (fn: Node | undefined, name: string, cls?: ClassDef) => {
      if (!fn || seen.has(fn)) return
      seen.add(fn)
      const args = ((fn.params as Node[]) ?? []).map((p) => {
        const id = ((p.type === "AssignmentPattern" ? p.left : p) as Node)
        const label = id?.type === "Identifier" ? String(id.name) : "options"
        const kind = String(((id?.typeAnnotation as Node)?.typeAnnotation as Node)?.type ?? "")
        if (/^TS(?:Number|Boolean)Keyword$/.test(kind)) return []
        return this.fact(`${name}(${label})`, p, { origin: "lib" })
      })
      const stack = new Set<object>([fn])
      new Ctx(this.project, this.file, this.content, 2, 1, stack, cls).fn(fn, args, new EnvMap())
    }
    const isFn = (n: Node | undefined) => /Function/.test(String(n?.type ?? "")) || n?.type === "ObjectMethod"
    const value = (n: Node | undefined, name: string) => {
      if (!n) return
      if (isFn(n)) enter(n, name)
      else if (/^Class/.test(String(n.type))) for (const m of (((n.body as Node)?.body as Node[]) ?? [])) {
        const key = String((m.key as Node)?.name ?? "")
        if (m.type !== "ClassMethod" || m.accessibility === "private" || m.accessibility === "protected" || key.startsWith("_")) continue
        const ent = n.id ? this.entity(n.id as Node) : undefined
        enter(m, key, ent?.t === "class" ? ent.cls : undefined)
      }
      else if (n.type === "ObjectExpression") for (const p of (n.properties as Node[]) ?? []) value(p.type === "ObjectMethod" ? p : (p.value as Node), String((p.key as Node)?.name ?? name))
      else if (n.type === "Identifier") {
        const ent = this.entity(n)
        if (ent?.t === "fn" && ent.def.file === this.file) enter(ent.def.node, name || String(n.name))
        else if (ent?.t === "class" && ent.cls.file === this.file) value(ent.cls.node, ent.cls.name)
      }
    }
    for (const s of (program.body as Node[]) ?? []) {
      if (s.type === "ExportNamedDeclaration") {
        const d = s.declaration as Node | undefined
        if (d?.type === "VariableDeclaration") for (const v of d.declarations as Node[]) value(v.init as Node, String((v.id as Node)?.name ?? ""))
        else if (d) value(d, String((d.id as Node)?.name ?? ""))
        else if (!s.source) for (const p of (s.specifiers as Node[]) ?? []) value(p.local as Node, String((p.local as Node)?.name ?? ""))
      } else if (s.type === "ExportDefaultDeclaration") value(s.declaration as Node, "default")
      else if (s.type === "ExpressionStatement" && (s.expression as Node)?.type === "AssignmentExpression") {
        const l = text((s.expression as Node).left as Node)
        if (/^(?:module\.)?exports(?:\.|$)/.test(l)) value((s.expression as Node).right as Node, l.split(".").pop() ?? "")
      }
    }
  }

  /** Names that stand for keys written in the code: `for (const k of ["a", "b"])`, a parameter called with "a". */
  private readonly said = new Map<string, string[]>()
  private wordsOf(n: Node | undefined): string[] | undefined {
    if (n?.type === "StringLiteral") return String(n.value).includes(".") ? undefined : [String(n.value)]
    return n?.type === "Identifier" ? this.said.get(String(n.name)) : undefined
  }
  /** Parameters a function reads a key by, with the word this call gives them: `pick(data, "name")`. */
  private wordsFor(def: ModuleFn, args: (Node | undefined)[]): [string, string][] {
    const content = this.project.contents.get(def.file) ?? ""
    return ((def.node.params as Node[]) ?? []).flatMap((q, i): [string, string][] => {
      const a = args[i]
      return q?.type === "Identifier" && a?.type === "StringLiteral" && /^[^.]{1,60}$/.test(String(a.value)) && mentions(content, `\\[\\s*${String(q.name).replace(/\$/g, "\\$")}\\s*\\]`) ? [[String(q.name), String(a.value)]] : []
    })
  }

  private assign(left: Node, v: Value, env: Env) {
    if (left.type === "Identifier") { this.said.delete(String(left.name)); env.set(String(left.name), v.length ? withStep(v, this.step(left, String(left.name))) : []); return }
    if (left.type === "ObjectPattern" || left.type === "ArrayPattern") { this.bind(left, v, env, left); return }
    if (left.type === "MemberExpression") {
      const prop = (left.property as Node)
      const name = !left.computed && prop?.type === "Identifier" ? String(prop.name) : ""
      const lt = text(left)
      if (/^(?:innerHTML|outerHTML|srcdoc)$/.test(name)) this.sink("xss", v, left, `.${name} =`)
      if (/^(?:href)$/.test(name) && /location$/.test(text(left.object as Node))) this.sink("redirect", v, left, "location.href =")
      if (lt === "window.location" || lt === "document.location" || lt === "location") this.sink("redirect", v, left, `${lt} =`)
      // Koa: the body of the response.
      if (/^(?:ctx|context|this)\.body$/.test(lt)) this.html(v, left, `${lt} =`)
      const kept = v.length ? LEFT_ON.exec(lt) : null
      if (kept && !REQ_MEMBER.test(kept[1]) && !NOT_INPUT.test(kept[1]) && lt === kept[0]) this.project.left.set(lt, merge(this.project.left.get(lt) ?? [], withStep(v, this.step(left, lt))))
      let root: Node = left
      while (root.type === "MemberExpression") root = root.object as Node
      if (root.type === "ThisExpression") { env.set(lt, v); return }
      // url.search = …, url.pathname = …: parts of a URL behind the host.
      if (/^(?:search|hash|pathname|username|password|port)$/.test(name)) v = makeSafe(v, ["ssrf", "redirect"])
      // obj.field = tainted: the object (by its root name) now carries it.
      if (root.type === "Identifier" && v.length) {
        const k = String(root.name)
        let kept = v
        for (let m: Node = left; m.type === "MemberExpression"; m = m.object as Node) {
          const key = !m.computed && (m.property as Node)?.type === "Identifier" ? String((m.property as Node).name) : (m.property as Node)?.type === "StringLiteral" ? String((m.property as Node).value) : ""
          const words = key ? [key] : m.computed ? this.wordsOf(m.property as Node) : undefined
          // rows[id] = { name: v }: a record under a name of ours; under one the client chose it is anywhere.
          const record = m.computed && (m.property as Node)?.type !== "NumericLiteral" && kept.some((f) => f.field && !f.field.startsWith("#")) && !this.expr(m.property as Node, env).length
          kept = words?.length && !words.some((w) => w.includes(".")) ? merge(...words.map((w) => under(kept, w))) : record ? under(kept, "*") : pick(kept, undefined)
        }
        env.set(k, merge(env.get(k) ?? [], withStep(kept, this.step(left, lt))))
      }
    }
  }

  private source(n: Node): Value {
    const t = text(n)
    const parts = t.split(".")
    // req.query, req.body.x, ctx.request.body, request.nextUrl.searchParams, event.queryStringParameters
    const reqIdx = parts.findIndex((p, i) => (REQ_NAME.test(p) && i <= 1) || (i === 0 && this.reqNames.has(p)) || (i === 1 && parts[0] === "this" && /^(?:ctx|request|req)$/.test(p)))
    // `const context = {}`: ours, whatever it is called.
    if (reqIdx === 0 && /^(?:ctx|context)$/.test(parts[0]!) && mentions(this.content, `\\b(?:const|let|var)\\s+${parts[0]}\\s*=\\s*\\{`)) return []
    if (reqIdx >= 0 && !(reqIdx === 0 && this.reqNames.has(`!${parts[0]}`))) {
      const rest = parts.slice(reqIdx + 1).filter((p) => p !== "request" && p !== "nextUrl" && p !== "req")
      // h3: event.context.params.
      if (rest[0] === "context" && rest[1] === "params") return this.fact(t, n)
      // MCP: request.params.arguments of a tool call.
      if (rest[0] === "params" && rest[1] === "arguments") return this.fact(t, n, { origin: "tool" })
      // multer makes the stored name up itself, unless the project builds it from the client's.
      if (rest[0] === "file" && rest[1] === "filename" && rest.length === 2 && this.project.ownUploadNames) return []
      if (/^files?$/.test(rest[0] ?? "") && /^(?:path|filepath|tempFilePath|buffer|mimetype|destination|size)$/.test(rest.at(-1) ?? "")) return []
      // A bare `c.` or `r.` is too short a name to trust without a request-shaped member after it.
      if (rest.length && REQ_MEMBER.test(rest[0]) && !(/^(?:c|r|e)$/.test(parts[reqIdx]) && !/^(?:req|request)$/.test(parts[reqIdx + 1] ?? "") && !this.reqNames.has(parts[reqIdx]) && !/^(?:query|body|headers|cookies|searchParams)$/.test(rest[0]))) return this.fact(t, n)
    }
    const left = this.project.left.size ? LEFT_ON.exec(t) : null
    if (left && this.project.left.has(left[0])) return withStep(this.project.left.get(left[0])!, this.step(n, t))
    // Meteor / Rocket.Chat endpoints: this.bodyParams, this.queryParams, this.urlParams.
    if (/^this\.(?:bodyParams|queryParams|urlParams)(?:\.|$)/.test(t)) return this.fact(t, n)
    if (CLIENT_SOURCE.test(t)) return this.fact(t, n, { client: true })
    // Angular's router: this.route.snapshot.queryParams.q, activatedRoute.snapshot.params.id.
    if (/(?:^|\.)(?:route|activatedRoute|router\.routerState)\.snapshot\.(?:queryParams|params|fragment|queryParamMap|paramMap)(?:\.|$)/.test(t)) return this.fact(t, n, { client: true })
    // Next's pages router: `const { id } = router.query`.
    if (/^(?:router|props\.router|this\.props\.router|useRouter\(\))\.query(?:\.|$)/.test(t) && /['"]next\/router['"]/.test(this.content)) return this.fact(t, n, { client: true })
    // Vue router: this.$route.query.q, route.query.q after useRoute().
    if (/(?:^|\.)\$route\.(?:query|params|hash)(?:\.|$)/.test(t) || (/^route\.(?:query|params|hash)(?:\.|$)/.test(t) && /\buseRoute\s*\(/.test(this.content))) return this.fact(t, n, { client: true })
    if (/^(?:event|e|evt|msg|message)\.data$/.test(t) && /addEventListener\s*\(\s*['"]message['"]|onmessage/.test(this.content) &&
      // Messages of our own server, worker or extension, not of whatever page frames us.
      !/new\s+(?:EventSource|WebSocket|ReconnectingWebSocket|SharedWorker|Worker|BroadcastChannel)\b|\bfigma\b|pluginMessage|\bvscode\b|acquireVsCodeApi|DedicatedWorker|importScripts/.test(this.content)) return this.fact(t, n, { client: true })
    return []
  }

  expr(n: Node | undefined, env: Env): Value {
    const v = this.value(n, env)
    if (!v.length || n!.type !== "MemberExpression") return v
    // `new URL(x).pathname` has its dots resolved.
    return this.pinned.has(`path:${text(n)}`) || /\.pathname$/.test(text(n)) && v.every((f) => f.steps.some((s) => /(?:^|[ .])URL\(\)$/.test(s.text))) ? flat(v) : v
  }

  private value(n: Node | undefined, env: Env): Value {
    if (!n || !this.spend()) return []
    switch (n.type) {
      case "Identifier": return env.get(String(n.name)) ?? []
      case "ThisExpression": return this.fields(env)
      case "MemberExpression":
      case "OptionalMemberExpression": {
        if (this.pinned.size && this.pinned.has(text(n))) return []
        const src = this.source(n)
        // The query string begins with its own "?": it cannot name a host.
        if (src.length) return this.pinned.has(`host:${text(n)}`) || /[uU]rl\.search$/.test(text(n)) ? makeSafe(src, ["ssrf", "redirect"]) : src
        if (n.computed) this.expr(n.property as Node, env)
        if ((n.object as Node)?.type === "ThisExpression") {
          const known = env.get(text(n)) ?? env.get("this.*")
          if (known) return known
          const on = this.fields(env), got = on.length ? this.entity(n) : undefined
          return got?.t === "fn" && got.def.cls && got.def.node.kind === "get" ? this.invoke(got.def, [], [], this.step(n, text(n)), { value: on }) : []
        }
        const obj = this.expr(n.object as Node, env)
        // get target() { return this.host + this.path }
        const got = obj.length && obj.some((f) => f.field) && !n.computed ? this.entity(n) : undefined
        if (got?.t === "fn" && got.def.cls && got.def.node.kind === "get") return this.invoke(got.def, [], [], this.step(n, text(n)), { value: obj.filter((f) => f.field) })
        // `.length` and friends carry no text.
        const at = n.property as Node
        const prop = !n.computed ? String(at?.name ?? "") : at?.type === "NumericLiteral" && obj.some((f) => /^\d+$/.test(f.field ?? "")) ? String(at.value) : ""
        if (/^(?:length|size|byteLength)$/.test(prop)) return []
        // An uploaded file's temporary path, bytes and size are the server's; its name is the client's.
        if (TEMP_FILE.test(prop) && obj.some((f) => UPLOADED.test(f.src))) return obj.filter((f) => !UPLOADED.test(f.src))
        // new URL(document.referrer).origin: a host holds no tag.
        if (/^(?:origin|host|hostname|protocol|port)$/.test(prop) && (n.object as Node)?.type === "NewExpression" && text((n.object as Node).callee as Node) === "URL") return makeSafe(pick(obj, prop), ["xss"])
        if (prop) return pick(obj, prop)
        const words = this.wordsOf(at)
        if (words) return merge(...words.map((w) => pick(obj, w)))
        return at?.type === "NumericLiteral" ? element(obj) : pick(obj, undefined)
      }
      case "TemplateLiteral": {
        // `${API}/users/${id}`: our own base comes first, so later holes no longer choose the site
        // (`${proto}://${host}` leaves it open).
        let fixed = false
        const quasis = (n.quasis as Node[]) ?? []
        const lit = (i: number) => (quasis[i]?.value as { cooked?: string })?.cooked ?? ""
        const v = merge(...((n.expressions as Node[]) ?? []).map((e, i) => {
          let x = quoted(this.expr(e, env), lit(i))
          if (x.length && (i ? !this.expr(((n.expressions as Node[]) ?? [])[0], env).length || !!lit(0).trim() : !/^[\s/\\]*$/.test(lit(0)))) x = underOurs(x)
          const out = fixed ? makeSafe(x, ["ssrf", "redirect"]) : after(x, quasis.slice(0, i + 1).map((_q, k) => lit(k)).join("\0"))
          if (i === 0 && !lit(0).trim() && !x.length && !/^:?\/\//.test(lit(1)) && !/^['"]?$/.test(text(e))) fixed = true
          return out
        }))
        return this.pasted(withStep(pick(v, undefined), this.step(n, "`…${}`")), n)
      }
      case "TaggedTemplateExpression": {
        // sql`…${x}` and Prisma.sql bind their values: safe for SQL.
        const tag = text(n.tag as Node)
        const v = this.expr(n.quasi as Node, env)
        if (/(?:^|\.)(?:html|htm|svg)$/.test(tag)) return makeSafe(v, ["xss"])
        // $`sh -c ${x}`: quoting ends where another shell reads the text again.
        if (/^(?:execa|\$)$|^zx\.|^bun\./.test(this.lib(n.tag as Node) || tag) && /^\s*(?:(?:ba|z|da)?sh\s+-l?c|eval)\s*$/.test(String(((((n.quasi as Node)?.quasis as Node[]) ?? [])[0]?.value as { cooked?: string })?.cooked ?? ""))) this.sink("cmd", v, n, `${tag}\`sh -c …\``)
        if (/^(?:execa|\$)$/.test(tag) || /^(?:execa|zx)\./.test(this.lib(n.tag as Node))) return makeSafe(v, ["cmd"])
        return /(?:^|\.)(?:sql|SQL|Prisma\.sql|raw|\$queryRaw|\$executeRaw|gql|graphql|css|styled)$/.test(tag) && tag !== "raw" ? makeSafe(v, ["sql"]) : v
      }
      case "BinaryExpression": {
        const l = this.expr(n.left as Node, env)
        let r = quoted(this.expr(n.right as Node, env), literalAll(n.left as Node))
        if (n.operator !== "+") return []
        const left = n.left as Node
        if (!l.length && r.length && !(left.type === "StringLiteral" && /^[\s/\\]*$/.test(String(left.value)))) r = underOurs(r)
        const ownBase = !l.length && r.length && !/^:?\/\/$/.test(literalAll(left).trim().slice(-3)) && left.type !== "StringLiteral" && !(literalLead(left) && !/^https?:\/\/[^/]+\//.test(literalLead(left)))
        return this.pasted(merge(l, ownBase ? makeSafe(r, ["ssrf", "redirect"]) : after(r, shape(left))), n)
      }
      case "LogicalExpression": {
        const l = this.expr(n.left as Node, env)
        const p = n.operator === "??" ? NOTHING : this.pins(n.left as Node)
        const r = this.where(n.right as Node, env, n.operator === "&&" ? p.yes : p.no)
        // `path && docs.get(path)`: the left side is handed on only when it is empty.
        return n.operator === "&&" ? r : merge(l, r)
      }
      case "ConditionalExpression": {
        this.expr(n.test as Node, env)
        const p = this.pins(n.test as Node)
        return merge(this.where(n.consequent as Node, env, p.yes), this.where(n.alternate as Node, env, p.no))
      }
      case "YieldExpression": { const v = this.expr(n.argument as Node, env); this.returns = merge(this.returns, v); return v }
      case "AwaitExpression":
      case "TSAsExpression":
      case "TSNonNullExpression":
      case "TSSatisfiesExpression":
      case "TSTypeAssertion":
      case "ParenthesizedExpression":
      case "TypeCastExpression":
      case "SpreadElement":
      case "UnaryExpression": {
        const inner = this.expr((n.argument ?? n.expression) as Node, env)
        return n.type === "UnaryExpression" && n.operator !== "void" ? [] : inner
      }
      case "SequenceExpression": { let last: Value = []; for (const e of (n.expressions as Node[]) ?? []) last = this.expr(e, env); return last }
      case "AssignmentExpression": {
        const left = n.left as Node
        // `url += '&page=' + x`: what the text started with has decided the site.
        const begun = left.type === "Identifier" ? this.begun.get(String(left.name)) : undefined
        const tail = this.expr(n.right as Node, env)
        const v = n.operator === "+=" ? this.pasted(merge(this.expr(left, env), begun?.length && begun.every(siteFixed) ? makeSafe(tail, ["redirect", "ssrf"]) : tail), n.right as Node) : tail
        if (left.type === "Identifier" && n.operator === "=") this.begun.set(String(left.name), [...(begun ?? []), shape(n.right as Node)])
        if (left.type === "Identifier" && this.nest && n.operator === "=") { const ent = this.entity(n.right as Node); if (ent) this.scope.set(String(left.name), ent) }
        this.assign(left, v, env)
        return v
      }
      case "ObjectExpression": {
        const vals: Value[] = []
        for (const p of (n.properties as Node[]) ?? []) {
          if (p.type === "ObjectProperty") {
            const v = this.expr(p.value as Node, env)
            const key = (p.key as Node)?.type === "Identifier" ? String((p.key as Node).name) : (p.key as Node)?.type === "StringLiteral" ? String((p.key as Node).value) : undefined
            vals.push(key && !p.computed && !key.includes(".") ? under(v, key) : v)
            if ((p.key as Node)?.type === "Identifier" && (p.key as Node).name === "__html") this.sink("xss", v, p, "dangerouslySetInnerHTML")
            if (((p.key as Node)?.name === "$where" || (p.key as Node)?.value === "$where") && !((n.properties as Node[]) ?? []).some((q) => /^\$(?:order|limit|select|offset|group)$/.test(String((q.key as Node)?.name ?? (q.key as Node)?.value)))) this.sink("nosql", v, p, "$where")
          } else if (p.type === "SpreadElement") vals.push(this.expr(p.argument as Node, env))
          else if (p.type === "ObjectMethod") this.closure(p, env)
        }
        return merge(...vals)
      }
      case "ArrayExpression":
        if (this.pairs && (n.elements as Node[])?.length === 2) {
          this.pairs = false
          const [k, v] = (n.elements as Node[]).map((e) => pick(this.expr(e, env), undefined))
          this.pairs = true
          return merge(k!.map((f) => ({ ...f, field: NAME })), v!.map((f) => ({ ...f, field: HELD })))
        }
        return merge(...((n.elements as Node[]) ?? []).map((e) => this.expr(e, env)))
      case "ArrowFunctionExpression":
      case "FunctionExpression": this.closure(n, env); return []
      case "ClassDeclaration":
      case "ClassExpression": {
        const ent = this.project.modules.entity(n.id ? (n.id as Node) : n, this.file, this.scope)
        const cls = ent?.t === "class" ? ent.cls : this.cls
        for (const m of (((n.body as Node)?.body as Node[]) ?? [])) {
          if (m.type === "ClassMethod" || m.type === "ClassPrivateMethod") this.closure(m, env, [], cls)
          else if (m.type === "ClassProperty" && /Function|Arrow/.test(String((m.value as Node)?.type))) this.closure(m.value as Node, env, [], cls)
        }
        return []
      }
      case "NewExpression": return this.call(n, env, true)
      case "CallExpression":
      case "OptionalCallExpression": {
        const key = this.pinned.size ? getterKey(n, text) : undefined
        return key && this.pinned.has(key) ? [] : this.call(n, env, false)
      }
      case "ImportExpression": { const v = this.expr(n.source as Node, env); if (!isData(n.source as Node)) this.sink("code", v, n, "import()"); return [] }
      case "JSXElement":
      case "JSXFragment": this.jsx(n, env); return []
      default: return []
    }
  }

  /** The value of a string built by pasting: a string for certain, and HTML when the literal text around it is markup. */
  /** The text itself in place of the variable it was put in. */
  private known(of: Node, at: Node): Node {
    const value = of.type === "Identifier" ? knownText(this.content, String(of.name), lineOf(at)) : of.type === "StringLiteral" ? String(of.value) : undefined
    return value === undefined ? of : { ...of, type: "TemplateLiteral", quasis: [{ type: "TemplateElement", value: { cooked: value } }], expressions: [] } as unknown as Node
  }

  private pasted(v: Value, n: Node): Value {
    if (!v.length || !PASTED.test(String(n.type))) return v
    const html = HTML_TEXT.test(literalAll(n))
    const lead = literalLead(n).trim()
    // '/profile/' + id, `https://api.example.com/${id}`: the prefix has decided the site.
    const fixedSite = /^(?:https?:)?\/\/[^/$]+\//i.test(lead) || (/^\/(?!\/|\\|$)|^[?#]/.test(lead))
    const sql = SQL_TEXT.test(literalAll(n))
    return v.map((f) => (f.str && (f.html || !html) && (f.sql || !sql) && !lead ? f : { ...f, str: true, html: f.html || html, sql: f.sql || sql, mid: f.mid || !!lead, ...(fixedSite ? { safe: new Set<Kind>([...f.safe, "redirect", "ssrf"]) } : {}) }))
  }

  private jsx(n: Node, env: Env) {
    const open = n.openingElement as Node | undefined
    for (const a of ((open?.attributes as Node[]) ?? [])) {
      if (a.type === "JSXAttribute") {
        const v = a.value as Node | undefined
        if (v?.type === "JSXExpressionContainer") {
          const val = this.expr(v.expression as Node, env)
          // <iframe srcDoc={x}>: a page built from the value.
          if ((a.name as Node)?.name === "srcDoc") this.sink("xss", val, a, "srcDoc=")
        } else if (v?.type === "JSXElement") this.jsx(v, env)
      } else if (a.type === "JSXSpreadAttribute") this.expr(a.argument as Node, env)
    }
    for (const c of ((n.children as Node[]) ?? [])) {
      if (c.type === "JSXExpressionContainer") this.expr(c.expression as Node, env)
      else if (c.type === "JSXElement" || c.type === "JSXFragment") this.jsx(c, env)
    }
  }

  /** Canonical package name of a callee (`child_process.exec`), or "". */
  private lib(n: Node | undefined): string {
    const e = this.entity(n)
    return e?.t === "lib" ? e.path : ""
  }

  private call(n: Node, env: Env, isNew: boolean): Value {
    const callee = n.callee as Node
    const argNodes = (n.arguments as Node[]) ?? []
    // f.call(self, x), f.apply(self, [x]): the same call without the detour.
    if (callee?.type === "MemberExpression" && !callee.computed && argNodes.length > 1 && /^(?:call|apply)$/.test(String((callee.property as Node)?.name))) {
      const f = callee.object as Node
      if (/^(?:Array\.prototype|\[\])\./.test(text(f)) || (f.type === "MemberExpression" && (f.object as Node)?.type === "ArrayExpression")) return this.expr(argNodes[0], env)
      if (!/\.prototype\./.test(text(f)) && /^(?:Identifier|MemberExpression)$/.test(String(f.type))) {
        const rest = (callee.property as Node).name === "call" ? argNodes.slice(1)
          : argNodes[1].type === "ArrayExpression" ? ((argNodes[1].elements as Node[]) ?? []).filter(Boolean) : [{ ...argNodes[1], type: "SpreadElement", argument: argNodes[1] } as Node]
        return this.call({ ...n, callee: f, arguments: rest } as Node, env, false)
      }
    }
    // next(new Error(x)) goes to the error handler, like a throw.
    if (callee?.type === "Identifier" && callee.name === "next" && argNodes.length === 1) {
      const v = this.errorOf(argNodes[0], env)
      if (v.length) this.thrown = merge(this.thrown, withStep(v, this.step(n, "next(error)")))
      return []
    }
    // resolve(x) inside `new Promise((resolve) => …)`.
    if (callee?.type === "Identifier" && this.project.resolvers.has(String(callee.name))) {
      const k = String(callee.name)
      this.project.resolvers.set(k, merge(this.project.resolvers.get(k) ?? [], argNodes[0] ? this.expr(argNodes[0], env) : []))
      return []
    }
    if (isNew && text(callee) === "Promise" && /Function|Arrow/.test(String(argNodes[0]?.type))) {
      const name = String(((argNodes[0].params as Node[]) ?? [])[0]?.name ?? "")
      if (!name) return []
      const outer = this.project.resolvers.get(name)
      this.project.resolvers.set(name, [])
      this.closure(argNodes[0], env)
      const got = this.project.resolvers.get(name) ?? []
      if (outer) this.project.resolvers.set(name, outer); else this.project.resolvers.delete(name)
      return withStep(got, this.step(n, "new Promise()"))
    }
    const fnArgs = argNodes.map((a) => (/Function|Arrow/.test(String(a.type)) ? null : a))
    const outer = this.pairs
    this.pairs = /^Object\.fromEntries$/.test(text(callee)) || outer && /\.(?:map|flatMap|filter|sort|concat)$/.test(text(callee))
    const args = fnArgs.map((a) => (a ? this.expr(a, env) : []))
    this.pairs = outer
    const written = text(callee)
    const ent = this.entity(callee)
    // A package member goes by its package's name, whatever the file calls it.
    const ct = ent?.t === "lib" ? ent.path : written
    const method = ct.split(".").pop() ?? ""
    const recvNode = callee?.type === "MemberExpression" || callee?.type === "OptionalMemberExpression" ? (callee.object as Node) : undefined
    const recv = ent?.t === "lib" ? ct.split(".").slice(0, -1).join(".") : recvNode ? text(recvNode) : ""
    let recvVal = recvNode ? this.expr(recvNode, env) : []
    // `new Function(x)()`, `_.template(x)(data)`: what is called is made by another call.
    if (/^(?:New|Call|OptionalCall|Await)Expression$/.test(String(callee?.type))) this.expr(callee, env)
    if (callee?.type === "Import") { if (!isData(argNodes[0])) this.sink("code", args[0] ?? [], n, "import()"); return [] }
    // An immediately invoked function runs here.
    if (/Function|Arrow/.test(String(callee?.type))) return this.closure(callee, env, args)
    const shown = written.length > 50 ? method : written
    const label = `${shown}()`
    const line = this.step(n, label)
    // Object.assign(this, options)
    if (ct === "Object.assign" && argNodes[0]?.type === "ThisExpression" && args.slice(1).some((a) => a.length)) {
      for (const f of merge(...args.slice(1))) { const k = f.field?.split(".")[0] ?? "*"; env.set(`this.${k}`, merge(env.get(`this.${k}`) ?? [], withStep(f.field ? pick([f], k) : [f], line))) }
      return []
    }
    // Object.assign(target, patch): the target holds it from here on.
    if (ct === "Object.assign" && argNodes[0]?.type === "Identifier" && args.slice(1).some((a) => a.length)) {
      const k = String(argNodes[0].name)
      env.set(k, merge(env.get(k) ?? [], withStep(merge(...args.slice(1)), line)))
    }
    if (args[0]?.length) {
      if (ct === "Object.keys") return withStep(pick(names(args[0]).filter((f) => !f.knownKeys), undefined), line)
      if (ct === "Object.values") return withStep(pick(args[0], undefined), line)
      if (ct === "Object.entries") return withStep(merge(pick(names(args[0]).filter((f) => !f.knownKeys), undefined).map((f) => ({ ...f, field: NAME })), pick(args[0], undefined).map((f) => ({ ...f, field: HELD }))), line)
      if (ct === "Object.fromEntries") return withStep(args[0].map((f) => (f.field === NAME ? { ...f, field: undefined } : f)), line)
    }

    this.sinks(n, ct, method, recv, args, argNodes, isNew, ent, env)
    if (/^(?:node:)?util\.format$/.test(ct) && argNodes[0]) return this.pasted(withStep(merge(...args), line), this.known(argNodes[0], n))

    // Meteor.methods({ rename(id, name) { … } }): the arguments come from the client.
    if (/(?:^|\.)Meteor\.(?:methods|publish)$|^meteor\/meteor\.(?:methods|publish)$/.test(ct) || /^Meteor\.(?:methods|publish)$/.test(written)) for (const a of argNodes) for (const p of (a.properties as Node[]) ?? []) {
      const m = p.type === "ObjectMethod" ? p : (p.value as Node)
      if (/Function|Arrow|ObjectMethod/.test(String(m?.type))) this.closure(m, env, ((m.params as Node[]) ?? []).map((x) => this.fact(`Meteor method argument ${String(x.name ?? "")}`, x)))
    }
    // Callbacks: route handlers, promise chains, array callbacks. Element callbacks get the receiver's facts.
    for (const [i, a] of argNodes.entries()) {
      if (fnArgs[i]) continue
      const elementCb = /^(?:map|forEach|filter|find|findLast|some|every|flatMap|then|replace|replaceAll|each)$/.test(method)
      const cb = this.callbackArgs(method, recv, argNodes, a)
      const ret = this.closure(a, env, cb ?? (method === "reduce" ? [recvVal, recvVal] : elementCb ? [recvVal, []] : []))
      if (/^(?:map|flatMap|then|reduce)$/.test(method) && ret.length) return withStep(ret, line)
      // ids.map(() => '?'): the new list holds what the callback returned, nothing of the old one.
      if (/^(?:map|flatMap)$/.test(method)) return []
    }

    // Request sources that are calls: req.get('x'), req.header('x'), req.param('x'), await req.json(), searchParams.get().
    const last = recv.split(".").pop() ?? ""
    // `ctx.get('store')` of a container or a framework's own variables; a header is written `Host`, `X-Forwarded-For`.
    const variable = method === "get" && /^(?:ctx|context|c)$/.test(last) && argNodes[0]?.type === "StringLiteral" && !/-|^(?:host|origin|referr?er|cookie|authorization|accept|range|from|via|forwarded)$/i.test(String(argNodes[0].value))
    if (recvNode && !variable && (/^(?:req|request|ctx)$/.test(last) || this.reqNames.has(recv)) && /^(?:get|header|param|json|formData|text|cookies|query|queries|valid|parseBody|input|getQuery|getParam)$/.test(method))
      return this.fact(`${recv}.${method}(${argNodes[0]?.type === "StringLiteral" ? `'${argNodes[0].value}'` : ""})`, n)
    // h3 / Nitro: getQuery(event), readBody(event), getRouterParam(event, 'id').
    if (/^(?:getQuery|readBody|readRawBody|getRouterParams?|getCookie|getHeader|getRequestHeader|readFormData|readMultipartFormData|getValidatedQuery|readValidatedBody)$/.test(method) && /^(?:event|e|evt)$/.test(text(argNodes[0]))) return this.fact(`${method}(event)`, n)
    // express-validator: matchedData(req).
    if (method === "matchedData" && this.isReq(argNodes[0])) return this.fact(`${method}(${text(argNodes[0])})`, n)
    // Oak: `await ctx.request.body.json()`, `ctx.request.body({ type: "json" }).value`.
    if (/^(?:json|text|form|formData|value)$/.test(method) && /^(?:ctx|context)\.request\.body$/.test(recv)) return this.fact(`${recv}.${method}()`, n)
    // Next hands out the segments of the address still encoded: `/${orgId}/tasks` stays on the site.
    if (/(?:^|\.)useParams$/.test(ct) && /['"]next\/navigation['"]/.test(this.content)) return makeSafe(this.fact(`${method}()`, n, { client: true }), ["redirect"])
    if (/(?:^|\.)useSearchParams$/.test(ct) || /(?:^|\.)useParams$/.test(ct)) return this.fact(`${method}()`, n, { client: true })

    if (CLEAN_FUNCS.test(ct)) return []
    // z.object({ page: z.number(), name: z.string() }).parse(req.query): only name is text.
    if (/^(?:parse|parseAsync|safeParse|safeParseAsync)$/.test(method) && !recvVal.length && args[0]?.length) {
      const typed = this.project.schema(recvNode, this.content, /^safe/.test(method))
      if (typed) return withStep(makeSafe(args[0].map((f) => (f.field === undefined ? { ...f, typed } : f)).filter((f) => f.field === undefined || !typed.has(f.field.split(".")[0])), ["nosql"]), line)
    }
    // The project's own confining helpers: slugify(), safeJoin(), resolveWithin(), sanitizeFilename().
    if (/(?:^|\.)(?:slugify|slug|\w*[sS]afe\w*|\w*Within\w*|\w*[sS]anitiz\w*|normali[sz]e\w*Name|clean\w*|\w*[vV]alidat\w*|escape\w*|\w*[eE]scaped?|encode\w*)$/.test(ct) && !SANITIZE.some(([re]) => re.test(ct))) {
      // `validate(schema)(x)`, zod's safeParse and form libraries check the shape; the text goes through.
      const shape = /^(?:safeParse|safeParseAsync|validateSync|validateAsync|validate)$/.test(method)
      const own = shape || !args.some((a) => a.length) ? undefined : this.entity(n.callee as Node)
      // Ours to read: where an address may go is tried out at the end, the rest is taken on trust.
      if (own?.t === "fn") {
        const asked = (v: Value): Value => makeSafe(v, ["file", "cmd", "xss", "code", "sql", "nosql"]).map((f) => ({ ...f, doubt: true }))
        const ret = asked(this.invoke(own.def, args.map(asked), [], line))
        this.asserted(own.def, argNodes, env, false)
        return ret
      }
      if (!shape) return withStep(makeSafe(merge(...args, recvVal), ["file", "cmd", "xss", "redirect", ...(/[eE]scape/.test(method) ? ["sql" as Kind] : [])]), line)
      return withStep(merge(...args), line)
    }
    for (const [re, kinds] of SANITIZE) {
      if (re.test(ct)) {
        // `.format()` is only a SQL escaper on a SQL helper; `escape()` only when it is a global or a DB/SqlString.
        if (kinds[0] === "sql" && !/(?:SqlString|mysql|connection|conn|pool|db|pg|sqlstring|format)\b/i.test(ct)) continue
        return withStep(makeSafe(merge(...args, recvVal), kinds), line)
      }
    }
    // schema.parse(req.query): zod, yup, valibot. The shape is checked, the text goes through.
    if (/^(?:parse|parseAsync|cast)$/.test(method) && !recvVal.length && args[0]?.length && /[sS]chema|^z\b|Dto|validator/.test(recv)) return withStep(makeSafe(args[0], ["nosql"]), line)
    // new URL('/login', request.url): the base only supplies our own origin.
    if (isNew && ct === "URL") return withStep(argNodes[0]?.type === "StringLiteral" || argNodes[0]?.type === "TemplateLiteral" && literalLead(argNodes[0]).startsWith("/") ? [] : args[0] ?? [], line)
      .concat(withStep((args[1] ?? []).filter((f) => !WHOLE_URL.test(f.src) && !/headers|\.host$|origin|baseURI$/i.test(f.src)), line))
    if (isNew && /^(?:URLSearchParams|String|Buffer|Set|Map|Array|Object|Request|NextRequest)$/.test(ct)) return withStep(merge(...args), line)
    if (args.some((a) => a.length) && PASS_LIBS.test(ct) && !/(?:^|[./])(?:is[A-Z]\w*|size|keys|escape|kebabCase|snakeCase|camelCase|words|toNumber|toInteger|parseInt|random|range|uniqueId|debounce|throttle)$/.test(ct)) {
      const whole = merge(...args)
      // get(body, 'a.b'): that field.
      const at = /(?:^|[./])get$/.test(ct) && argNodes[1]?.type === "StringLiteral" ? String(argNodes[1].value).split(".") : undefined
      return withStep(at ? at.reduce((v, k) => pick(v, k), args[0] ?? []) : whole, line)
    }
    if (/^(?:decodeURIComponent|decodeURI|unescape|querystring\.unescape)$/.test(ct) && args[0]?.some((f) => f.flat || f.norm)) args[0] = args[0].map((f) => ({ ...f, flat: undefined, norm: undefined }))
    const pathFn = /^path\.(?:posix\.|win32\.)?(join|resolve|normalize)$/.exec(ct)?.[1]
    if (pathFn && args.some((a) => a.length)) {
      const first = argNodes[0], rooted = literalLead(first).startsWith("/") && !(first?.type === "StringLiteral" && args.length < 2)
      for (const [i, a] of args.entries()) {
        if (!a?.length) continue
        // join("/", x), normalize("/" + x): above the root there is nothing to climb to.
        const settled = rooted && (first?.type === "StringLiteral" ? String(first.value) === "/" : /^\/$/.test(literalLead(first))) || a.every((f) => f.flat)
        const ours = i > 0 && !args[0]?.length && !(first?.type === "StringLiteral" && /^[/\\]*$/.test(String(first.value)))
        args[i] = a.map((f) => ({ ...f, under: undefined, norm: pathFn === "normalize" || undefined, flat: settled || undefined, ...(pathFn === "join" && ours && f.flat ? { safe: new Set<Kind>([...f.safe, "file"]) } : {}) }))
      }
    }
    // path.posix.join(basePath, req.path): ours comes first, and `//` is folded.
    if (/^path\.(?:posix\.)?join$/.test(ct) && argNodes.length > 1 && !args[0]?.length && !(argNodes[0]?.type === "StringLiteral" && argNodes[0].value === "")) return withStep(makeSafe(merge(...args), ["redirect"]), line)
    // const [html, setHtml] = useState(initial); setHtml(value)
    if (/^(?:React\.)?useState$/.test(ct)) return withStep(args[0] ?? [], line)
    if (!recv && /^set[A-Z]\w*$/.test(ct) && args[0]?.length) {
      const state = new RegExp(`\\[\\s*(\\w+)\\s*,\\s*${ct}\\s*\\]\\s*=\\s*(?:React\\.)?useState\\b`).exec(this.content)?.[1]
      if (state) env.set(state, merge(env.get(state) ?? [], withStep(args[0], line)))
    }
    if (PASS_FUNCS.has(ct) || PASS_FUNCS.has(method) && /^(?:path|util|JSON|Buffer|Object|Array|querystring|qs|url)$/.test(recv)) return withStep(merge(...args), line)

    // An argument checked against an allowlist just before the call (`if (CLIENT_FILES.has(f)) serve(f)`).
    if (args.some((a) => a.length)) {
      const lines = this.content.split(/\r?\n/).slice(Math.max(0, lineOf(n) - 9), lineOf(n)).join("\n")
      for (const [i, a] of argNodes.entries()) {
        if (a?.type !== "Identifier" || !args[i]?.length) continue
        const id = String(a.name).replace(/[^\w$]/g, "")
        if (new RegExp(`\\.(?:has|includes)\\(\\s*${id}\\s*\\)|\\b${id}\\s*===?\\s*['"\`]`).test(lines)) args[i] = makeSafe(args[i], ["file", "redirect", "ssrf", "cmd", "code", "sql", "xss", "nosql"])
      }
    }
    // The project's own functions: analysed with these arguments.
    const isFn = (a: Node | undefined) => a?.type === "FunctionExpression" || a?.type === "ArrowFunctionExpression"
    // doProxy(req, res, function (url) { … }): the helper reads the request and hands the value to our callback.
    if (ent?.t === "fn" && !args.some((a) => a.length) && argNodes.some(isFn) && argNodes.some((a) => a?.type === "Identifier" && (REQ_NAME.test(String(a.name)) || this.reqNames.has(String(a.name)))))
      return this.invoke(ent.def, args, argNodes.map((a) => (a ? this.entity(a) : undefined)), line, undefined, [], this.wordsFor(ent.def, argNodes))
    // super(x), super.run(x), this.run(): the same object.
    const up = (callee?.type === "Super" || recvNode?.type === "Super") && this.own ? this.project.modules.above(this.own) : undefined
    const upper = up && (callee?.type === "Super" ? this.project.modules.ctorOf(up, this.cls) : ((e) => (e?.t === "fn" ? { ...e.def, own: e.def.own ?? e.def.cls, cls: this.cls } : undefined))(this.project.modules.member({ t: "inst", cls: up }, method)))
    const mine = upper ?? (recvNode?.type === "ThisExpression" && ent?.t === "fn" && ent.def.cls ? ent.def : undefined)
    if (mine) {
      const on = { value: this.fields(env) }, before = on.value
      if (args.some((a) => a.length) || before.length) {
        const ret = this.invoke(mine, args, argNodes.map((a) => (a ? this.entity(a) : undefined)), line, on, this.requestArgs(mine, argNodes), this.wordsFor(mine, argNodes))
        this.store(env, before, on.value, line)
        this.asserted(mine, argNodes, env)
        return ret
      }
    }
    if (isNew && ent?.t === "class") {
      // An object of ours holds what its constructor stored.
      const ctor = this.project.modules.ctorOf(ent.cls)
      if (!ctor || !args.some((a) => a.length)) return []
      const on = { value: [] as Value }
      this.invoke(ctor, args, argNodes.map((a) => (a ? this.entity(a) : undefined)), line, on)
      return withStep(on.value, line)
    }
    const held = ent?.t === "fn" && ent.def.cls && recvNode && recvNode.type !== "ThisExpression" ? recvVal.filter((f) => f.field) : []
    if (args.some((a) => a.length) || held.length) {
      if (ent?.t === "fn") {
        const on = ent.def.cls && recvNode?.type === "Identifier" ? { value: held } : undefined
        const ret = this.invoke(ent.def, args, argNodes.map((a) => (a ? this.entity(a) : undefined)), line, on ?? (held.length ? { value: held } : undefined), this.requestArgs(ent.def, argNodes), this.wordsFor(ent.def, argNodes))
        this.asserted(ent.def, argNodes, env)
        // `job.setName(x); job.run()`: the object keeps it.
        if (on?.value.length && env.has(String(recvNode!.name))) env.set(String(recvNode!.name), merge(env.get(String(recvNode!.name)) ?? [], withStep(on.value, line)))
        return ret
      }
      const def = !ent && !isNew && !recvVal.length ? this.project.lookup(method) : undefined
      if (def) return this.invoke({ node: def.node, file: def.file, cls: def.cls }, args, [], line)
    } else if (ent?.t === "fn" && argNodes.length) {
      const reqs = this.requestArgs(ent.def, argNodes)
      if (reqs.length) return this.invoke(ent.def, args, argNodes.map((a) => (a ? this.entity(a) : undefined)), line, undefined, reqs)
    } else if (ent?.t === "fn") {
      // A helper with no arguments can still read the address of the page itself.
      const src = this.project.contents.get(ent.def.file)?.slice(Number(ent.def.node.start), Number(ent.def.node.end)) ?? ""
      return /\blocation\.(?:search|hash|href)\b|\bdocument\.(?:URL|referrer)\b/.test(src) ? this.invoke(ent.def, [], [], line) : []
    }

    // ids.split(',').map(Number)
    if (method === "map" && /^(?:Number|parseInt|parseFloat|Boolean|BigInt|encodeURIComponent)$/.test(text(argNodes[0] ?? n))) return []
    if (/^replace(?:All)?$/.test(method) && recvVal.length && argNodes.length === 2) {
      const re = argNodes[0].type === "RegExpLiteral" ? String(argNodes[0].pattern) : undefined, every = method === "replaceAll" || /g/.test(String(argNodes[0].flags ?? ""))
      const what = argNodes[0].type === "StringLiteral" ? String(argNodes[0].value) : undefined, by = argNodes[1].type === "StringLiteral" ? String(argNodes[1].value) : "/"
      // Without a slash it names something in the folder it is put in.
      if (every && !/[/\\]/.test(by) && (what === "/" || re !== undefined && /^\[(?!\^)[^\]]*\/[^\]]*\]\+?$|^\\?\/\+?$/.test(re))) return withStep(makeSafe(recvVal, ["file"]), line)
      // No two dots are left. Of `../` something is: `....//`.
      if (every && !/[./\\]/.test(by) && (what === ".." || /^\(?(?:\\\.\\\.|\\\.\{2,\}|\\\.\\\.\+)\)?$/.test(re ?? ""))) return withStep(flat(recvVal), line)
      // path.normalize(x).replace(/^(\.\.[\/\\])+/, ''): the dots stood at the start.
      if (by === "" && re !== undefined && /^\^?\((?:\?:)?\\\.\\\.[^a-zA-Z0-9]*\)[+*]$/.test(re.replaceAll("[.]", "\\.")) && recvVal.every((f) => f.norm)) return withStep(flat(recvVal), line)
      // Taking something else out can bring two dots together: `.x.`.
      if (by === "" && !/^\^|\$$/.test(re ?? "^") && recvVal.some((f) => f.flat)) recvVal = recvVal.map((f) => ({ ...f, flat: undefined }))
    }
    // name.replace(/"/g, '""'): a name for a query, once it stands between two of them. MySQL reads `\'` as a quote inside a text.
    if (/^replace(?:All)?$/.test(method) && recvVal.length && argNodes.length === 2 && argNodes[1].type === "StringLiteral" && /^(["'`])\1$/.test(String(argNodes[1].value))) {
      const q = String(argNodes[1].value)[0]!, re = argNodes[0]
      const whole = re.type === "RegExpLiteral" ? /g/.test(String(re.flags ?? "")) && [q, `\\${q}`].includes(String(re.pattern)) : re.type === "StringLiteral" && method === "replaceAll" && re.value === q
      if (whole && (q !== "'" || !/mysql|mariadb/i.test(this.content))) return withStep(recvVal, line).map((f) => ({ ...f, str: true, doubled: q }))
    }
    // name.replace(/[^\w.-]/g, '_'): a character allowlist leaves nothing to inject.
    if (/^replace(?:All)?$/.test(method) && recvVal.length && argNodes[0]?.type === "RegExpLiteral") {
      const pat = String(argNodes[0].pattern), all = /g/.test(String(argNodes[0].flags ?? "")) || /\]\+$/.test(pat)
      if (all && /^\[\^[^\]]*\]\+?$/.test(pat) && literalAll(argNodes[1]).length <= 1) {
        const cls = pat.replace(/^\[\^|\]\+?$/g, "").replace(/\\[wds.-]/g, "")
        if (!/[/\\<>'"`$;|&()]/.test(cls)) return []
      }
      // JSON.stringify(x).replace(/</g, '\\u003c') inside a script tag; replace(/[&<>"']/g, (c) => ENTITIES[c]).
      if (/^(?:<|\[(?!\^)[^\]]*<[^\]]*\])$/.test(pat) && /g/.test(String(argNodes[0].flags ?? ""))) return withStep(makeSafe(recvVal, ["xss"]), line)
    }
    // file.split('.').pop(): an extension has no dots left to climb with.
    if (method === "split" && recvVal.length && argNodes[0]?.type === "StringLiteral" && argNodes[0].value === ".") return withStep(makeSafe(pick(recvVal, undefined), ["file"]), line)
    // url.match(/proxy\/(.+)$/), /url=(.+?)$/.exec(req.url): the captured text is the client's, unless every group is a narrow one.
    const reNode = method === "match" || method === "matchAll" ? argNodes[0] : method === "exec" && recvNode && argNodes.length === 1 ? recvNode : undefined
    if (reNode) {
      const from = method === "exec" ? args[0] ?? [] : recvVal
      const regex = reNode.type === "RegExpLiteral" || reNode.type === "NewExpression" && text(reNode.callee as Node) === "RegExp" || /(?:^|[._])(?:re|rx|regexp?|pattern)$|(?:Re|Regexp?|RegExp|Pattern|RE)$|^[A-Z][A-Z0-9_]+$/.test(text(reNode))
      if (from.length && (regex || method !== "exec")) {
        const pat = reNode.type === "RegExpLiteral" ? String(reNode.pattern) : reNode.type === "Identifier" ? constPattern(String(reNode.name), this.content) ?? "" : ""
        const groups = groupsOf(pat), open = groups.map((g, i) => (NARROW_GROUP.test(g) ? -1 : i)).filter((i) => i >= 0)
        if (groups.length && !open.length) return []
        // `([^/]+)` of the raw URL holds no slash: it names a file in its folder, unless it is decoded afterwards.
        if (groups.length && !/decodeURI/.test(this.content) && groups.every((g) => NARROW_GROUP.test(g) || /^\((?:\?<\w+>)?\[\^[^\]]*\/[^\]]*\][+*]\??\)$/.test(g))) return withStep(makeSafe(from, ["file"]), line)
        // Each group by its number: `m[1]` of `(\w+):(.*)` carries nothing.
        const all = method === "match" && reNode.type === "RegExpLiteral" && String(reNode.flags ?? "").includes("g")
        if (open.length && open.length < groups.length && !all) return merge(...[0, ...open.map((i) => i + 1)].map((i) => under(withStep(pick(from, undefined), line), String(i))),
          ...open.map((i) => /^\(\?<(\w+)>/.exec(groups[i]!)?.[1]).filter((x) => !!x).map((x) => under(withStep(pick(from, undefined), line), `groups.${x}`)))
        return withStep(from, line)
      }
    }
    if (!recvVal.length && method === "concat" && recvNode) return this.pasted(withStep(merge(...args), line), this.known(recvNode, n))
    // page.replace('{{name}}', x): x is pasted into a text of ours.
    if (!recvVal.length && /^replace(?:All)?$/.test(method) && args[1]?.length && recvNode) {
      const v = this.pasted(withStep(makeSafe(pick(args[1], undefined), ["ssrf", "redirect"]), line), this.known(recvNode, n))
      return /html|page|markup/i.test(recv) ? v.map((f) => ({ ...f, html: true })) : v
    }
    // Methods on a tainted value that hand its text on.
    // x.replace(/^\/+/, ''): no leading slash is left.
    if (recvVal.length && /^replace(?:All)?$/.test(method) && argNodes[0]?.type === "RegExpLiteral" && /^\^[^a-z]*\/[^a-z]*[+*]\)?$|^\(?\[?\\\/\]?\)?\+?$/.test(String(argNodes[0].pattern)) && (String(argNodes[0].pattern).startsWith("^") || String(argNodes[0].flags ?? "").includes("g")) && literalAll(argNodes[1]) === "")
      return withStep(recvVal, line).map((f) => ({ ...f, noSlash: true }))
    if (recvVal.length && (STRING_METHODS.has(method) || /^(?:then)$/.test(method))) return withStep(merge(recvVal.map((f) => (f.doubled && !/^(?:trim|toString|toLowerCase|toUpperCase)$/.test(method) ? { ...f, doubled: undefined } : f)), method === "concat" || method === "replace" || method === "join" ? merge(...args) : []), line)
    // `['ping', host].join(' ')`, parts.push(x)
    if (recvNode?.type === "Identifier" && /^(?:push|unshift|append|set|add)$/.test(method) && args.some((a) => a.length)) {
      const k = String(recvNode.name)
      const added = /^(?:append|set)$/.test(method) && argNodes.length >= 2 ? makeSafe(args[1] ?? [], ["ssrf", "redirect"]) : merge(...args)
      if (env.has(k)) env.set(k, merge(env.get(k) ?? [], withStep(added, line)))
    }
    return []
  }

  /** Request data handed to a callback by its framework: socket messages, tRPC inputs, AI tool arguments. */
  private callbackArgs(method: string, recv: string, argNodes: Node[], cb: Node): Value[] | undefined {
    const params = (cb.params as Node[]) ?? []
    if (!params.length) return undefined
    const event = argNodes[0]?.type === "StringLiteral" ? String(argNodes[0].value) : ""
    if (method === "on" && event && /^(?:socket|ws|client|conn|connection|sock|webSocket|websocket)$/i.test(recv.split(".").pop() ?? "") && !/^(?:close|error|open|connect|disconnect|connection|end|timeout|drain|finish|ping|pong)$/.test(event) &&
      // net.createServer(…).listen(socketPath): programs of the same machine, by file permissions.
      !(event === "data" && /\bnet\.createServer\(/.test(this.content) && /\.listen\(\s*\w*(?:[sS]ock\w*|[pP]ipe\w*|[pP]ath)\b/.test(this.content)))
      return [this.fact(`${recv}.on('${event}') message`, cb)]
    // Bare Node: req.on("data", (chunk) => …) is the body.
    if (method === "on" && event === "data" && (/^(?:req|request)$/.test(recv) || this.reqNames.has(recv))) return [this.fact(`${recv}.on('data') body`, cb)]
    // Form parsers: bb.on("field", (name, value) => …), bb.on("file", (field, stream, info) => …).
    if (method === "on" && /^(?:field|file)$/.test(event) && /busboy|formidable|multiparty/i.test(this.content))
      return event === "field" ? [this.fact("form field name", cb), this.fact("form field", cb)] : [[], [], this.fact("uploaded file name", cb)]
    // form.parse(req, (err, fields, files) => …)
    if (method === "parse" && argNodes.length === 2 && /['"](?:formidable|multiparty|connect-multiparty)['"/]/.test(this.content)) return [[], this.fact("form fields", cb), this.fact("uploaded files", cb).map((f) => ({ ...f, safe: new Set<Kind>(["file"]) }))]
    if (/^(?:query|mutation|subscription)$/.test(method) && /[pP]rocedure|\.input\(\)/.test(recv) && argNodes.length === 1)
      return [this.fact("procedure input", cb).map((f) => ({ ...f, field: "input" }))]
    if (/^(?:tool|registerTool)$/.test(method) && /server|mcp/i.test(recv) && argNodes.length >= 2) return [this.fact("tool arguments", cb, { origin: "tool" })]
    return undefined
  }

  /** A response body: HTML when markup was pasted around the value, or when a pasted string is sent with the framework's default type. */
  /** What a template prints without escaping, of the values it is given. */
  private view(name: string, given: Value, n: Node, label: string) {
    if (!given.length) return
    for (const h of this.project.views.raw(name, this.file)) {
      const v = h.path.reduce<Value>((cur, k) => pick(cur, k), given)
        .filter((f) => h.where !== "link" || !f.safe.has("redirect") && !f.mid && !guardedNear(this.content, lineOf(n), f.src, "redirect", f.steps.find((x) => x.file === this.file && x.line > 0)?.line, f.steps.map((x) => x.text)))
      if (v.length) this.sink("xss", withStep(v, { line: h.line, text: h.text, file: h.file }), n, label)
    }
  }

  private html(v: Value, n: Node, label: string, defaultsToHtml = false) {
    const near = this.content.split(/\r?\n/).slice(Math.max(0, lineOf(n) - 12), lineOf(n) + 2).join("\n")
    if (/text\/(?:plain|css|csv|javascript|event-stream)|application\/(?:json|xml|javascript|octet-stream|rss|x-ndjson)|image\/|\.type\(\s*['"](?:txt|text|json|js|css|xml)/.test(near)) return
    if (/\.(?:type|contentType)\(\s*['"](?:text|txt|json|text\/plain|application\/json)['"]\s*\)/.test(this.content.slice(Number(n.start ?? 0), Number(n.end ?? 0)).slice(0, 200))) return
    this.sink("xss", v.filter((f) => f.html || (defaultsToHtml && f.str)), n, label)
  }

  private sinks(n: Node, ct: string, method: string, recv: string, args: Value[], argNodes: Node[], isNew: boolean, ent: Entity | undefined, env: Env) {
    let a0 = args[0] ?? []
    const any = args.some((a) => a.length)
    if (!any) return
    const node0 = argNodes[0]
    // One of our own functions called exec() or query() is read as code, not taken for the library's.
    const ours = ent?.t === "fn"

    // SQL text
    // rule.match.exec(w), DATE_RE.exec(s): a regular expression, whatever the text it reads looks like.
    const regExec = method === "exec" && /(?:^|[._$]|[a-z0-9])(?:[mM]atch(?:er)?|[rR]eg[eE]xp?|[pP]attern)$|(?:^|[._$])(?:re|rx|RE|RX)$|[a-z0-9]R[ex]$/.test(recv)
    // `apps.get(slug)` of a `new Map()` in this file.
    const ofMap = method === "get" && isMap(recv, this.content)
    // db.prepare("… ?").run(x): what comes after prepare() is bound.
    const bound = /^(?:run|all|get|each|iterate|execute)$/.test(method) && /\.prepare\b[^.]*$/.test(recv)
    const shell = ent?.t === "lib" && /^child_process\./.test(ct)
    if (!ours && !regExec && !ofMap && !bound && !shell && /^(?:query|execute|raw|exec|run|all|get|prepare|each|unsafe|executeQuery|runAndRead|runAndReadAll|runAndReadUntil|streamAndReadAll|\$queryRawUnsafe|\$executeRawUnsafe|whereRaw|orWhereRaw|havingRaw|orderByRaw|joinRaw|fromRaw|selectRaw|literal|any|one|oneOrNone|none|many|manyOrNone|multi|multiResult|result|map|createProcStatement)$/.test(method) && a0.length) {
      const generic = /^(?:any|one|oneOrNone|none|many|manyOrNone|multi|multiResult|result|map|createProcStatement|exec|run|all|get|prepare|each|execute|query|raw|executeQuery|runAnd\w+|streamAnd\w+)$/.test(method)
      const sqlLike = SQL_TEXT.test(literalAll(node0))
      // A generic name (execute, query, run) on a DB-looking receiver still needs SQL in sight: a worker
      // pool's execute(key) is not a query. The text is the literal, or the literal the variable was built from.
      const builtSql = sqlLike || (node0?.type === "Identifier" && new RegExp(`\\b${String(node0.name).replace(/[^\w$]/g, "")}\\s*\\+?=\\s*[\`'"][^\\n]*\\b(?:SELECT|INSERT|UPDATE|DELETE|WHERE)\\b`, "i").test(this.content)) || a0.some((f) => f.sql)
      if ((!generic || builtSql) && node0 && node0.type !== "ObjectExpression" && node0.type !== "ArrayExpression") {
        // A plain variable is SQL text only if it was built by pasting: the facts saw a template or a +.
        this.sink("sql", a0, n, `${recv ? `${recv}.` : ""}${method}()`)
      }
    }
    // Prisma.raw(x), sql.raw(x) inside a tagged query: the one part of it that is not bound.
    if (method === "raw" && a0.length && !a0.some((f) => f.sql) && /^(?:Prisma|sql)$/.test(text(((n.callee as Node)?.object ?? n) as Node)) && /['"](?:@prisma\/client|drizzle-orm|kysely)['"/]/.test(this.content)) this.sink("sql", a0, n, `${recv}.raw()`)
    // AWS: the text of an Athena, RDS Data, Redshift or DynamoDB (PartiQL) statement.
    if (isNew && /^(?:[\w$]+\.)?(?:StartQueryExecution|ExecuteStatement|BatchExecuteStatement|ExecuteSql|SelectObjectContent)Command$/.test(ct)) {
      const own = a0.filter((f) => /^(?:sql|Sql|sqlStatements|QueryString|Statement|Expression)$/.test(f.field ?? "") && f.str)
      if (own.length) this.sink("sql", own, n, `new ${ct}()`)
    }
    // Supabase: .or('a.eq.' + x) is a filter language of its own.
    if (method === "or" && /\.from\(|supabase/.test(recv) && /supabase|postgrest/i.test(this.content) && a0.some((f) => f.str)) this.sink("nosql", a0.filter((f) => f.str), n, ".or(filter)")
    // pool.query({ text: "… " + x }), query builders given a pasted condition.
    if (!ours && method === "query" && node0?.type === "ObjectExpression") {
      const t = ((node0.properties as Node[]) ?? []).find((p) => /^(?:text|sql|query)$/.test(String((p.key as Node)?.name ?? "")))
      if (t && SQL_TEXT.test(literalAll(t.value as Node))) this.sink("sql", a0.filter((f) => f.field === undefined || /^(?:text|sql|query)$/.test(f.field)), n, `${recv}.query({ ${String((t.key as Node)?.name)} })`)
    }
    if (!ours && /^(?:where|andWhere|orWhere|having|orderBy|addOrderBy|select|addSelect|leftJoin|innerJoin)$/.test(method) && /createQueryBuilder|(?:^|\.)(?:qb|queryBuilder|query)$/.test(recv) && /^(?:TemplateLiteral|BinaryExpression)$/.test(String(node0?.type))) this.sink("sql", a0, n, `${method}()`)
    // Next.js and Fastify read `?id[$ne]=` as a key called "id[$ne]": a query value there is text, never an operator.
    const flat = /(?:^|\/)pages\/api\//.test(this.file) || /['"](?:fastify|@fastify\/[\w-]+)['"]/.test(this.content) && !/querystringParser/.test(this.content)
    const filter = operators(a0, this.listing(n, method, node0)).filter((f) => !flat || !/\.query(?:\.|$)/.test(f.src))
    // `Audit.find = async (filter) => …`: a method of the project's own, not the driver's.
    const ownFind = /^[A-Z]\w*$/.test(recv) && this.project.assigned(`${recv}.${method}`)
    // NoSQL: the whole request object as the filter
    if (!ownFind && /^(?:find|findOne|findOneAndUpdate|findOneAndDelete|updateOne|updateMany|deleteOne|deleteMany|countDocuments|exists|where)$/.test(method) &&
      node0 && (node0.type === "MemberExpression" || node0.type === "Identifier") && filter.some((f) => /\.(?:body|query)$/.test(f.src)) &&
      /(?:collection|Collection|model|Model|db\.|^[A-Z]\w*$)/.test(recv))
      this.sink("nosql", filter, n, `${method}()`)
    // A filter object whose field is a raw request value: the client can send { "$ne": null } in its place.
    if (!ownFind && /^(?:find|findOne|findOneAndUpdate|findOneAndDelete|update|updateOne|updateMany|deleteOne|deleteMany|remove|countDocuments|exists)$/.test(method) &&
      node0?.type === "ObjectExpression" && /(?:collection|Collection|model|Model|db\.|\bUser|\bProduct|\bReview)/.test(recv) &&
      ((node0.properties as Node[]) ?? []).some((p) => /^(?:MemberExpression|Identifier)$/.test(String((p.value as Node)?.type)) && /\.(?:body|query)\./.test(text(p.value as Node))))
      this.sink("nosql", filter.filter((f) => /\.(?:body|query)\./.test(f.src) && !this.project.textByRoute(f)), n, `${recv}.${method}({ field: request value })`)

    // The same through a variable: `const { token } = req.body; User.findOne({ token })`. Shown where the operator
    // decides something: a secret that has to match, or everything that gets changed or removed at once.
    else if (!ownFind && /^(?:find|findOne|findOneAndUpdate|findOneAndDelete|findOneAndRemove|updateMany|deleteMany)$/.test(method) && /^(?:ObjectExpression|Identifier)$/.test(node0?.type ?? "") &&
      /(?:collection|Collection|model|Model|\bdb\.|^[A-Z]\w*$)/.test(recv) && this.project.mongo)
      this.sink("nosql", filter.filter((f) => !f.client && !f.origin && f.field && !this.project.textByRoute(f) && !/^(?:where|include|attributes)\b/.test(f.field) && /\.(?:body|query)(?:\.\w|$)/.test(f.src) &&
        (/Many$/.test(method) || /(?:token|passw(?:or)?d|pass|otp|secret|pin|api_?key|(?:reset|verif\w*|invite|activation|confirm\w*)_?(?:code|key|hash))$/i.test(f.field))), n, `${recv.length > 30 ? "" : recv}.${method}({ field: request value })`)

    // Shell
    const cp = ent?.t === "lib" ? /^child_process\./.test(ct) : !ours && (/child_process|\bcp\b|childProcess/.test(recv) || (!recv && /child_process/.test(this.content)))
    if (/^(?:exec|execSync)$/.test(method) && cp && a0.length) this.sink("cmd", a0, n, `${method}()`)
    if (/^(?:execAsync|execPromise|execP)$/.test(ct) && !ours && a0.length) this.sink("cmd", a0, n, `${ct}()`)
    if (/^(?:spawn|spawnSync|execFile|execFileSync|fork)$/.test(method) && cp) {
      if (a0.length) this.sink("cmd", a0, n, `${method}() program`)
      const opts = argNodes.find((a, i) => i > 0 && a.type === "ObjectExpression")
      const shell = !!opts && ((opts.properties as Node[]) ?? []).some((p) => (p.key as Node)?.name === "shell" && !((p.value as Node)?.type === "BooleanLiteral" && !(p.value as Node).value))
      if (shell && args[1]?.length) this.sink("cmd", args[1], n, `${method}({ shell })`)
      // spawn('sh', ['-c', text]), spawn('cmd', ['/c', text])
      if (/^(?:(?:\/usr)?(?:\/bin\/)?(?:sh|bash|zsh|dash)|cmd(?:\.exe)?|powershell(?:\.exe)?|pwsh)$/i.test(literalAll(node0)) && args[1]?.length)
        this.sink("cmd", argNodes[1]?.type === "ArrayExpression" ? ((argNodes[1].elements as Node[]) ?? []).some((e) => /^(?:-c|-lc|-ic|-Command|\/c)$/i.test(literalAll(e))) ? args[1] : args[1].filter((f) => f.str) : args[1], n, `${method}('${literalAll(node0)}', …)`)
    }
    if ((/^(?:spawn|spawnSync|execFile|execFileSync)$/.test(method) && cp || /^(?:execa|execa\.execa|execaSync|execa\.(?:sync|execaSync))$/.test(ct) || /^cross-spawn(?:\.sync)?$/.test(ct)) && OPTION_PROGRAM.test(literalAll(node0!)) && argNodes[1]?.type === "ArrayExpression" && args[1]?.length) {
      const els = (argNodes[1].elements as Node[]) ?? [], end = els.findIndex((e) => literalAll(e) === "--" && e?.type === "StringLiteral")
      els.slice(0, end < 0 ? undefined : end).forEach((e, i) => {
        if (!e || !/^(?:Identifier|MemberExpression|OptionalMemberExpression)$/.test(String(e.type)) || i > 0 && OPTION_VALUE.test(literalAll(els[i - 1]!))) return
        this.sink("arg", this.expr(e, env).filter((f) => !f.mid && f.origin !== "lib"), n, `${method}('${literalAll(node0)}', [… ${text(e)} …])`)
      })
    }
    if (/^(?:shell\.exec|shelljs\.exec|execa|execaCommand|execaCommandSync|execa\.(?:command|commandSync|execaCommand|execaCommandSync|execaSync|sync))$/.test(ct) && a0.length) this.sink("cmd", a0, n, ct)

    if (/^(?:pty|nodePty|node-pty)(?:\.default)?$/.test(recv) && method === "spawn") {
      if (a0.length) this.sink("cmd", a0, n, "pty.spawn()")
      else if (args[1]?.length && /(?:^|\/)(?:ba|z|da)?sh$|^cmd(?:\.exe)?$|^p(?:ower)?w?sh(?:ell)?(?:\.exe)?$/i.test(literalAll(node0)) && argNodes[1]?.type === "ArrayExpression" && ((argNodes[1].elements as Node[]) ?? []).some((e) => /^(?:-c|-lc|-Command|\/c)$/i.test(literalAll(e)))) this.sink("cmd", args[1], n, `pty.spawn('${literalAll(node0)}', …)`)
    }
    if (/^(?:exec|execCommand)$/.test(method) && !ours && /(?:ssh|conn|client)$/i.test(recv) && /['"](?:ssh2|node-ssh|ssh2-promise|simple-ssh)['"]/.test(this.content) && a0.length) this.sink("cmd", a0, n, `${recv}.${method}()`)

    // Code
    if (/^(?:globalThis|global|window|self)\.eval$/.test(ct) || isNew && /^(?:Async|Generator|AsyncGenerator)Function$/.test(ct)) this.sink("code", merge(...args), n, `${ct}()`)
    if ((ct === "eval" || ((ct === "Function" || ct === "window.Function") && !isNew) || (isNew && ct === "Function")) && any) this.sink("code", merge(...args), n, `${ct}()`)
    if (/^(?:setTimeout|setInterval|setImmediate)$/.test(ct) && a0.length && node0 && !/Function|Arrow/.test(String(node0.type)) && a0.some((f) => f.str)) this.sink("code", a0, n, `${ct}(string)`)
    if (/^vm\.(?:runInNewContext|runInThisContext|runInContext|compileFunction)$|^vm\.Script$/.test(ct) && a0.length) this.sink("code", a0, n, ct)
    if (ct === "require" && a0.length) this.sink("code", a0, n, `${ct}()`)
    // vm2 gave up on being a sandbox; node-serialize runs functions it finds in the text.
    if (method === "run" && a0.length && /['"]vm2['"]/.test(this.content) && /VM/i.test(recv)) this.sink("code", a0, n, `${recv}.run()`)
    if (method === "unserialize" && a0.length && /['"](?:node-serialize|serialize-to-js|funcster)['"]/.test(this.content)) this.sink("code", a0, n, "unserialize()")
    if (/^(?:ejs\.render|ejs\.compile|pug\.render|pug\.compile|jade\.render|jade\.compile|[Hh]andlebars\.compile|_\.template|lodash\.template|nunjucks\.renderString|doT\.template|Mustache\.render|mustache\.render|vm2\.run|safeEval|staticEval)$/.test(ct) && a0.length)
      this.sink("code", a0, n, ct)

    // res.render('post', { body }), reply.view('post', { body })
    if (/^(?:render|view|renderFile)$/.test(method) && node0?.type === "StringLiteral" && !ours) this.view(String(node0.value), args[1] ?? [], n, `${ct}('${String(node0.value)}')`)

    // Files
    // `const fs = teamSpace(actor)`: a store of the project's own under a familiar name.
    const ownStore = /^\w+$/.test(recv) && new RegExp(`\\b(?:const|let)\\s+${recv}\\s*=\\s*(?![^\\n]*(?:require|import|promises|\\bfs\\b[^\\n]*=\\s*(?:fs|gracefulFs)\\b))`).test(this.content)
    if (!ownStore && /^(?:fs|fsp|fse|fs\.promises|promises|fsExtra|fs-extra|fsPromises)$/.test(recv) && /^(?:readFile|readFileSync|createReadStream|createWriteStream|writeFile|writeFileSync|appendFile|appendFileSync|unlink|unlinkSync|rm|rmSync|rmdir|rmdirSync|readdir|readdirSync|open|openSync|copyFile|copyFileSync|rename|renameSync|readJson|readJSON|readJsonSync|outputFile|outputFileSync|remove|removeSync|move|copy|mkdir|mkdirSync|cp|cpSync|emptyDir)$/.test(method)) {
      const target = /^(?:copyFile|copyFileSync|rename|renameSync|move|copy|cp|cpSync)$/.test(method) ? merge(a0, args[1] ?? []) : a0
      if (target.length) this.sink("file", target, n, `${recv}.${method}()`)
    }
    if (/^(?:sendFile|download|sendfile)$/.test(method) && /^(?:res|response|reply|ctx|this\.res)(?:$|\.)/.test(recv) && a0.length && !this.confined(argNodes))
      // Express refuses a path with `..` in it: only one that was joined or resolved before gets out of the folder.
      this.sink("file", method !== "download" && /^(?:res|response|this\.res)$/.test(recv) ? a0.filter((f) => !f.under) : a0, n, `${recv}.${method}()`)
    if (!ent && /^(?:readFile|readFileSync|createReadStream|writeFile|writeFileSync|unlink|unlinkSync)$/.test(ct) && /from\s+['"](?:node:)?fs(?:\/promises)?['"]|require\(\s*['"](?:node:)?fs/.test(this.content) && a0.length)
      this.sink("file", a0, n, `${ct}()`)
    if (/^Bun\.(?:file|write)$|^Deno\.(?:readFile|readTextFile|writeFile|writeTextFile|remove|open)$/.test(ct) && a0.length) this.sink("file", a0, n, `${ct}()`)

    if (/^(?:rimraf|rimraf\.sync|del|del\.sync|(?:fs-)?jetpack\.\w+|fs-jetpack\.\w+)$/.test(ct) && !ours) this.sink("file", a0, n, `${ct}()`)
    if (isNew && /^(?:AdmZip|adm-zip)$/.test(ct)) this.sink("file", a0.filter((f) => !/files?/.test(f.src) && !f.steps.some((s) => /Buffer\.from\(|[bB]uffer\(\)$/.test(s.text))), n, `new ${ct}()`)
    // A driven browser writes and reads files of the machine it runs on: a saved download, a screenshot, a file put into a form.
    if (method === "saveAs" && /download/i.test(recv) && a0.length) this.sink("file", a0, n, `${recv}.saveAs()`)
    if ((method === "setInputFiles" || (method === "setFiles" && /chooser/i.test(recv))) && args.slice(0, 2).some((a) => a.length)) this.sink("file", merge(...args.slice(0, 2)), n, `${recv.length > 30 ? "locator" : recv}.${method}()`)
    if (/^(?:screenshot|pdf|stop)$/.test(method) && a0.length && /playwright|puppeteer/i.test(this.content)) {
      const target = pick(a0, "path")
      if (target.length) this.sink("file", target, n, `${recv.length > 30 ? "page" : recv}.${method}({ path })`)
    }
    // express-fileupload: the name chosen for an uploaded file.
    if (method === "mv" && /express-fileupload|\.files\b/.test(this.content) && a0.length) this.sink("file", a0, n, `${recv}.mv()`)

    // Outgoing requests
    const made = (names: string) => !!recv && /^[\w$.]+$/.test(recv) && new RegExp(`(?<![\\w$.])${recv.replace(/[$.]/g, "\\$&")}\\s*(?::[^=\\n]+)?=\\s*(?:await\\s+)?(?:${names})\\(`).test(this.content)
    const viaClient = !ours && /^(?:get|post|put|patch|delete|head|request)$/.test(method) && !/^(?:axios|got|ky)$/.test(recv) && made("axios\\.create|got\\.extend|ky\\.(?:create|extend)|request\\.defaults|wretch|setupCache")
    if (viaClient && a0.length && node0?.type !== "ObjectExpression" && this.hostFromInput(node0)) this.sink("ssrf", a0, n, `${ct}()`)
    const optOf = (names: RegExp): Node | undefined => argNodes.flatMap((a) => (a?.type === "ObjectExpression" ? (a.properties as Node[]) ?? [] : [])).find((p) => names.test(String((p.key as Node)?.name ?? "")))
    const place = (label: string, names: RegExp) => {
      const o = optOf(names), i = o ? argNodes.findIndex((a) => ((a?.properties as Node[]) ?? []).includes(o)) : -1
      if (o && this.hostFromInput(o.value as Node)) this.sink("ssrf", (args[i] ?? []).filter((f) => names.test(f.field ?? "")), n, `${label}({ ${String((o.key as Node).name)} })`)
    }
    if (/^(?:axios\.create|got\.extend|ky\.(?:create|extend))$/.test(ct)) place(ct, /^(?:baseURL|prefixUrl)$/)
    if (/^(?:web|ws)$/.test(method) && /proxy/i.test(recv) || /(?:^|\.)(?:createProxyServer|createProxyMiddleware|proxyRequest)$/.test(ct)) place(ct, /^target$/)
    if (/^(?:net|tls)\.(?:connect|createConnection)$/.test(ct)) { place(ct, /^(?:host|hostname)$/); if (args[1]?.length && argNodes[1]?.type !== "ObjectExpression") this.sink("ssrf", args[1], n, `${ct}()`) }
    if (isNew && /^(?:WebSocket|ws(?:\.WebSocket)?)$/.test(ct) && /['"]ws['"]/.test(this.content) && a0.length && this.hostFromInput(node0)) this.sink("ssrf", a0, n, "new WebSocket()")
    if (method === "parseURL" && /rss-parser/.test(this.content) && a0.length) this.sink("ssrf", a0, n, `${recv}.parseURL()`)
    if (ct === "needle" && argNodes[0]?.type === "StringLiteral" && args[1]?.length && this.hostFromInput(argNodes[1])) this.sink("ssrf", args[1], n, "needle()")
    const urlCall = /^(?:fetch|axios|got|request|needle|superagent|ky|undici\.(?:request|fetch|stream)|nodeFetch|request-promise(?:-native)?|\$fetch|ofetch|phin|centra|cross-fetch|isomorphic-fetch|isomorphic-unfetch|make-fetch-happen|minipass-fetch|node-fetch(?:\.default)?|wretch)$/.test(ct) ||
      (/^(?:axios|got|http|https|request|request-promise(?:-native)?|superagent|needle|ky|undici|client|httpClient|this\.http|this\.httpService|this\.axios|axiosInstance)$/.test(recv) && /^(?:get|post|put|patch|delete|head|request|options|stream)$/.test(method))
    // https.get(url, { lookup }): the address is looked up, and can be refused, by a function of ours.
    const looked = argNodes.slice(1).some((a) => a.type === "ObjectExpression" && ((a.properties as Node[]) ?? []).some((p) => String((p.key as Node)?.name ?? "") === "lookup"))
    if (urlCall && looked) a0 = a0.map((f) => ({ ...f, doubt: true }))
    if (urlCall && !ours) {
      if (a0.length && node0?.type !== "ObjectExpression" && this.hostFromInput(node0) && !(recv === "client" && !HTTP_LIB.test(this.content))) this.sink("ssrf", a0.filter((f) => f.field === undefined || /^#|^(?:url|uri|href|origin|host|hostname|baseURL|path)\b/.test(f.field)), n, `${ct}()`)
      // axios({ url }), request({ uri })
      const opt = node0?.type === "ObjectExpression" ? ((node0.properties as Node[]) ?? []).find((p) => /^(?:url|uri|host|hostname|baseURL)$/.test(String((p.key as Node)?.name ?? ""))) : undefined
      if (opt && this.hostFromInput(opt.value as Node)) this.sink("ssrf", a0.filter((f) => /^(?:url|uri|host|hostname|baseURL)$/.test(f.field ?? "")), n, `${ct}({ ${String((opt.key as Node).name)} })`)
    }
    // A headless browser opens the page from inside our network.
    if (method === "goto" && /page|tab|browser/i.test(recv) && a0.length && this.hostFromInput(node0)) this.sink("ssrf", a0, n, `${recv}.goto()`)

    // Redirects
    if (/^(?:redirect|permanentRedirect|sendRedirect)$/.test(method) && /^(?:c|res|response|reply|ctx|this\.res|this\.ctx|NextResponse|Response|h)(?:$|\.)|^$|^next\/navigation$|^next\/server\.NextResponse$/.test(recv) || (method === "redirect" && recv === "this" && /\bkoa\b|function\s*\*/i.test(this.content))) {
      const i = argNodes.length > 1 && (/^(?:NumericLiteral|Identifier)$/.test(String(argNodes[0]?.type)) && !args[0]?.length || method === "sendRedirect") ? 1 : 0
      // redirect({ href: '/sign-up', locale }): only the address decides where it goes.
      const to = (args[i] ?? []).filter((f) => argNodes[i]?.type !== "ObjectExpression" || !f.field || /^(?:href|url|pathname|destination|to)\b/.test(f.field))
      if (to.length && this.leavesSite(argNodes[i])) this.sink("redirect", to, n, `${recv ? `${recv}.` : ""}${method}()`)
    }
    if (method === "location" && /^(?:res|response|this\.res)(?:\.status\(\))?$/.test(recv) && !/\b20\d\b|CREATED|ACCEPTED/i.test(this.around(n).slice(0, 400)) && a0.length && this.leavesSite(node0)) this.sink("redirect", a0, n, `${recv}.location()`)
    if (/^(?:setHeader|writeHead|header|set)$/.test(method) && /^(?:res|response|reply|ctx)(?:$|\.)/.test(recv) && /^location$/i.test(literalAll(node0)) && args[1]?.length && this.leavesSite(argNodes[1])) this.sink("redirect", args[1], n, `${recv}.${method}('Location')`)
    // res.writeHead(302, { Location: next }), new Response(null, { status: 302, headers: { Location: next } })
    // 201 Created names the new resource in Location; the browser stays where it is.
    if ((method === "writeHead" || (isNew && ct === "Response")) && !/\b20\d\b|CREATED|ACCEPTED/i.test(this.around(n).slice(0, 400))) {
      const opts = argNodes.find((a) => a?.type === "ObjectExpression")
      const prop = (o: Node | undefined, k: RegExp) => ((o?.properties as Node[]) ?? []).find((q) => k.test(String((q.key as Node)?.name ?? (q.key as Node)?.value ?? "")))?.value as Node | undefined
      const headers = method === "writeHead" ? opts : prop(opts, /^headers$/)
      const target = headers?.type === "ObjectExpression" ? prop(headers, /^location$/i) : undefined
      const v = target ? args[argNodes.indexOf(opts!)]?.filter((f) => f.field === undefined || /^(?:headers\.)?location$|^headers$/i.test(f.field)) ?? [] : []
      if (v.length && this.leavesSite(target)) this.sink("redirect", v, n, `${method === "writeHead" ? `${recv}.writeHead` : "new Response"}({ Location })`)
    }
    if (/^(?:location\.assign|location\.replace|window\.location\.assign|window\.location\.replace|window\.open)$/.test(ct) && a0.length && this.leavesSite(node0))
      this.sink("redirect", a0, n, `${ct}()`)

    // Next's router leaves the site for an absolute URL.
    if (/^(?:push|replace)$/.test(method) && /^(?:router|Router|this\.\$router)$/.test(recv) && a0.some((f) => f.client) && /next\/(?:navigation|router)/.test(this.content) && this.leavesSite(node0))
      // push({ pathname: "/done", query: { next } }): only the pathname leads anywhere. `/${id}/edit` is a page of ours.
      this.sink("redirect", a0.filter((f) => (node0?.type !== "ObjectExpression" || /^(?:pathname|href|url)$/.test(f.field ?? "")) && !(/router(?:\(\))?\.query/i.test(f.src) && literalLead(node0!))), n, `${recv}.${method}()`)

    // HTML
    // Angular: marking a value as trusted HTML/script/URL turns off its sanitiser.
    if (/^bypassSecurityTrust(?:Html|Script|Url|ResourceUrl|Style)$/.test(method) && a0.length) this.sink("xss", a0, n, `${method}()`)
    if (/^(?:document\.write|document\.writeln)$/.test(ct) && any) this.sink("xss", merge(...args), n, ct)
    if (/^(?:insertAdjacentHTML|setHTMLUnsafe|createContextualFragment)$/.test(method)) { const v = method === "insertAdjacentHTML" ? args[1] ?? [] : a0; if (v.length) this.sink("xss", v, n, `${method}()`) }
    if (method === "html" && /^\$|jQuery/.test(recv) && a0.length) this.sink("xss", a0, n, "$().html()")
    // $(location.hash.substring(1)): with the `#` gone the whole text is theirs, and `<img …>` is markup.
    if (/^(?:\$|jQuery)$/.test(ct) && argNodes.length === 1 && !literalLead(node0!)) this.sink("xss", a0.filter((f) => f.client && !f.mid && !f.str && /(?:^|\.)(?:hash|search)$|^window\.name$/.test(f.src) && (f.src === "window.name" || /\.(?:substring|substr|slice)\(\)$/m.test(f.steps.map((s) => s.text).join("\n")))), n, "$(html)")
    // $("<div>" + x): text that starts with a tag is markup, not a selector.
    if (/^(?:\$|jQuery|window\.\$|window\.jQuery)$/.test(ct) && a0.length && /^\s*<\w/.test(literalLead(node0!))) this.sink("xss", a0, n, "$(html)")
    if (/^(?:append|prepend|after|before|replaceWith)$/.test(method) && /^\$|jQuery/.test(recv) && a0.some((f) => f.html)) this.sink("xss", a0.filter((f) => f.html), n, `$().${method}()`)
    if (/^(?:send|write|end)$/.test(method) && /^(?:res|response|reply|rep|ctx\.res|this\.res)(?:$|\.)/.test(recv) && a0.length) {
      // `res.type('text').send(…)`: the type is set in the same chain, and no browser makes a page of it.
      const typed = /\.(?:type|contentType|set|header|setHeader)\(\s*(?:['"]content-type['"]\s*,\s*)?['"](?:text|txt|json|csv|text\/(?:plain|csv)|application\/json)\b[^)]*\)/i.test(this.content.slice(Number(n.start ?? 0), Number(node0?.start ?? 0)))
      if (typed) return []
      // An object goes out as JSON.
      if (/^(?:ObjectExpression|ArrayExpression)$/.test(node0?.type ?? "")) return
      if (/<[a-zA-Z!/]/.test(literalAll(node0))) this.sink("xss", a0, n, `${recv}.${method}(html)`)
      // Express serves a string as text/html unless told otherwise; Fastify and bare Node do not.
      // res.send(req.query.name): sent back as it came. (A webhook's challenge has to be; its caller is no browser.)
      else if (method === "send" && /['"]express['"]/.test(this.content) && a0.some((f) => !f.str && !f.html && /\.(?:query|params)\.\w+$/.test(f.src) && !/challenge|echostr|nonce/i.test(f.src) && !f.field)) this.html(a0.map((f) => (/\.(?:query|params)\.\w+$/.test(f.src) && !f.field ? { ...f, str: true } : f)), n, `${recv}.send(input)`, true)
      else this.html(a0, n, `${recv}.${method}(text)`, method === "send" && /\bexpress\b|\bres\b/.test(this.content) && !/fastify/i.test(this.content))
    }
    if (method === "html" && /^(?:c|ctx|context)$/.test(recv) && a0.length) this.sink("xss", a0.filter((f) => f.html || f.str), n, `${recv}.html()`)
    if (isNew && /^(?:Response|NextResponse)$/.test(ct) && a0.length && /text\/html/.test(this.around(n))) this.sink("xss", a0, n, `new ${ct}(html)`)
  }

  private around(n: Node): string {
    return this.content.slice(Number(n.start ?? 0), Number(n.end ?? 0)).slice(0, 4000)
  }

  /** res.sendFile(name, { root }): Express refuses paths that leave the root. */
  private confined(argNodes: Node[]): boolean {
    return argNodes[1]?.type === "ObjectExpression" && ((argNodes[1].properties as Node[]) ?? []).some((p) => (p.key as Node)?.name === "root")
  }

  /** The only check on the redirect target is one that `//evil.com` passes. */
  private weakRedirect(line: number, f: Fact): boolean {
    const first = f.steps.find((x) => x.file === this.file && x.line > 0)?.line ?? line
    return weakRedirectCheck(this.content.split(/\r?\n/).slice(first <= line && line - first <= 200 ? first - 1 : Math.max(0, line - 41), line).join("\n"))
  }

  /** The only thing between the input and the file is a prefix comparison that a sibling directory passes. */
  private weakPrefix(line: number, f: Fact): boolean {
    const first = f.steps.find((s) => s.file === this.file && s.line > 0)?.line ?? line
    const from = first <= line && line - first <= 200 ? first - 1 : Math.max(0, line - 41)
    return weakPrefixCheck(this.content.split(/\r?\n/).slice(from, line).join("\n"), this.content)
  }

  /**
   * `if (status) filter.status = status` of a paged list: leaving the parameter out already lists everything,
   * so an operator in its place adds nothing. Which fields of the filter are of that kind.
   */
  private listing(n: Node, method: string, filter: Node | undefined): Set<string> {
    const out = new Set<string>()
    if (!/^(?:find|countDocuments)$/.test(method) || filter?.type !== "Identifier") return out
    const text = this.content.slice(0, Number(n.start)), name = String(filter.name).replace(/\$/g, "\\$")
    const paged = /^\s*(?:\.\w+\((?:[^()]|\([^()]*\))*\)\s*)*?\.(?:limit|skip)\(/.test(this.content.slice(Number(n.end), Number(n.end) + 600))
    if (!paged && !(method === "countDocuments" && new RegExp(`\\.find\\(\\s*${name}\\s*\\)[\\s\\S]{0,600}\\.(?:limit|skip)\\(`).test(text.slice(-1200)))) return out
    for (const m of text.slice(-6000).matchAll(new RegExp(`\\bif\\s*\\(\\s*([\\w$.]+)\\s*\\)\\s*\\{?\\s*${name}\\.(\\w+)\\s*=\\s*([\\w$.]+)\\s*[;\\n}]`, "g"))) if (m[1] === m[3]) out.add(m[2]!)
    return out
  }

  /** The URL's host is chosen by the input: it starts with the value, or with only a scheme. */
  private hostFromInput(n: Node | undefined): boolean {
    if (!n) return false
    const lead = literalLead(n)
    if (n.type === "StringLiteral") return false
    if (!lead) return true
    return /^(?:https?:)?\/\/$|^https?:\/\/$/i.test(lead.trim())
  }

  /** A redirect target that can leave the site: not a path on our own origin. */
  private leavesSite(n: Node | undefined): boolean {
    if (!n) return false
    const lead = literalLead(n)
    // '/' + x: pieces that cannot bring a second slash were marked when the text was put together.
    if (!lead || lead === "/" && n.type !== "StringLiteral") return true
    return !siteFixed(lead) && !(lead.startsWith("/") && !lead.startsWith("//") && !lead.startsWith("/\\")) && !/^\?|^#/.test(lead) && !/^https?:\/\/[^/$]/.test(lead)
  }

  /** `url.parse(req.url, true).query.next`: one parameter of the address, not the address. */
  private fromQuery(f: Fact): boolean {
    if (!f.steps.some((s) => /\bparse\(\)$/.test(s.text))) return false
    const lines = linesOf(this.content), said = f.steps.filter((s) => (s.file ?? this.file) === this.file).map((s) => lines[s.line - 1] ?? "").join("\n")
    return /\bparse\([^\n]*,\s*true\s*\)/.test(said) && /\.query\b|\{[^}\n]*\bquery\b[^}\n]*\}\s*=/.test(said) && !/\.(?:pathname|path|href)\b/.test(said)
  }

  sink(kind: Kind, v: Value, at: Node, label: string) {
    const line = lineOf(at)
    for (const f of v) {
      if (f.safe.has(kind)) continue
      // A library parameter matters only where no caller can pass a safe value by accident: text built for a shell, eval or SQL.
      if (f.origin === "lib" && (!(kind === "cmd" || kind === "code" || kind === "sql") || !f.str)) continue
      // A browser source only matters for browser sinks; the server never sees location.hash.
      if (f.client && !(kind === "xss" || kind === "redirect" || kind === "code")) continue
      // NextResponse.redirect(request.url): once more to the same address.
      if (kind === "redirect" && /^(?:req|request)\.url$/.test(f.src) && f.steps.length < 2) continue
      // The page's own URL, whole (request.url, location.href, req.path): forwarding or rebuilding it
      // stays on our site / our upstream. Only a parameter taken out of it chooses a target.
      // Except a redirect that starts with the raw path: `//evil.com/` is a path here and another site to the browser.
      if ((kind === "redirect" || kind === "ssrf") && WHOLE_URL.test(f.src) && !f.steps.some((s) => /\.get\(\)$|\.getAll\(\)$|\[\]$/.test(s.text) || (kind === "ssrf" && /\.(?:match|matchAll|exec|substring|substr|slice|split)\(\)$/.test(s.text))) && !this.fromQuery(f) && !(kind === "redirect" && f.client && !f.mid && taken(f)) &&
        !(kind === "redirect" && !f.client && !f.mid && RAW_PATH.test(f.src) && !f.steps.some((s) => /\bURL\(\)$|location/i.test(s.text) && s.text !== label))) continue
      this.project.report({ kind, file: this.file, line, sink: label, fact: { ...f, steps: [...f.steps, { line, text: label, file: this.file }] }, guarded: !!f.doubt || (kind === "file" && this.project.confines(this.content, this.file, line, f.steps)) || guardedNear(this.content, line, f.src, kind, f.steps[0]?.file === this.file ? f.steps[0].line : undefined, f.steps.filter((x) => x.file === this.file).map((x) => x.text)), ...((kind === "file" && this.weakPrefix(line, f)) || (kind === "redirect" && !/^(?:.*\.)?(?:push|replace)\(\)$/.test(label) && this.weakRedirect(line, f)) ? { prefix: true } : {}) })
    }
  }
}

const CHECKED_WHOLE = /\.validate(?:Async)?\(\s*req\.(?:body|query)\b[^]*?\bif\s*\(\s*!?\w*\.?(?:error|err|success|valid)\w*|\breq\.(?:body|query)\s*=\s*matchedData\(/

/** A check just above the sink on the same value: allowlist, prefix check, path containment, host check. */
export function guardedNear(content: string, line: number, src: string, kind: Kind, from?: number, names: string[] = []): boolean {
  // Up to 40 lines: handlers validate first and use the value further down (thelounge's name regex).
  // From where the value was read (same file, up to 200 lines), else the 40 lines above.
  const start = from && from <= line && line - from <= 200 ? from - 1 : Math.max(0, line - 41)
  const window = above(content, start, line)
  // Joi, express-validator: `schema.validate(req.body); if (error) return`, `req.body = matchedData(req)` — the request as a whole, before its fields are read.
  if (kind === "nosql") {
    const lines = linesOf(content)
    let from = line - 1
    while (from > 0 && line - from < 41 && !/\b(?:req|request)\b[^)]*\)\s*(?::[^=]*)?(?:=>)?\s*\{/.test(lines[from] ?? "")) from--
    const own = lines.slice(from, line).join("\n")
    if (CHECKED_WHOLE.test(own)) return true
  }
  const srcKey = src.split(".").pop()?.replace(/\(.*$/, "") ?? ""
  // The value's names along the way in this file (remixId, name), not only the request key.
  const keys = [...new Set([srcKey, ...names.filter((n) => /^[A-Za-z_$][\w$]{2,}$/.test(n))])]
  return keys.some((key) => guardedBy(window, key, kind, content))
}

function guardedBy(window: string, key: string, kind: Kind, content = window): boolean {
  // isAllowedRedirect(next), assertSafeUrl(url), validatePath(name): the project's own check on this value.
  const k = key.replace(/[^\w]/g, "")
  if (k.length > 1 && kind !== "xss" && new RegExp(`\\b(?:is|has|assert|ensure|check|validate|verify|guard|require|reject|block|match)\\w*(?:Safe|Allow|Valid|Trust|Local|Private|Internal|Public|Within|Inside|Relative|Same|Origin|Host|Domain|Url|URL|Path|Redirect|Ssrf|SSRF|Permitted|Name|Id)\\w*\\s*\\([^;{}]{0,120}\\b${k}\\b`).test(window)) return true
  // `if (typeof req.body.id !== 'string')`: an operator object cannot get past a type check.
  if (kind === "nosql" && key && new RegExp(`typeof\\s+[\\w.]*\\b${key.replace(/[^\w]/g, "")}\\b\\s*!==?\\s*['"]string`).test(window)) return true
  // Checked first and decoded afterwards: `..%2f` passes.
  if (kind === "file" && /includes\s*\(\s*['"]\.\.['"][^]*\bdecodeURI/.test(window) && !/\.startsWith\s*\(|path\.relative\s*\(|isPathInside|isSubPath|realpath/.test(window)) return false
  if ((kind === "file") && /\.startsWith\s*\(|path\.relative\s*\(|includes\s*\(\s*['"]\.\.['"]|\.indexOf\s*\([^\n]*\)\s*===?\s*0\b|\.indexOf\s*\([^\n]*\)\s*!==?\s*0\b[^}]*?\b(?:return|throw|exit|next|continue|break)\b|\bdirname\s*\([^\n]*\)\s*[!=]==?|isPathInside|isSubPath|realpath/.test(window)) return true
  // The connection goes to an address that was looked up and checked first: `connect: { lookup: pinnedLookup(host, addresses) }`.
  if (kind === "ssrf" && /\blookup\s*:|\b(?:pinned|guarded|safe)\w*Lookup\b|\bvet\w*\s*\(/.test(window)) return true
  if (kind === "redirect" && pinnedSite(window)) return true
  if (kind === "redirect" && /\.startsWith\s*\(\s*['"]\/|allowed\w*\.(?:includes|has)\s*\(|new URL\([^)]*\)\.(?:host|origin)\s*[!=]==/.test(window)) return true
  // A lookup in a known list: games.find((g) => g.filename === remixId).
  if (key && key.length > 2 && new RegExp(`\\.(?:find|some|findIndex|filter)\\([^)]*===\\s*${key.replace(/[^\w]/g, "")}\\b`).test(window)) return true
  if (key && key.length > 2 && new RegExp(`(?:includes|has|indexOf)\\s*\\(\\s*[\\w.]*\\b${key.replace(/[^\w]/g, "")}\\b`).test(window)) return true
  // /^\w+$/.test(name), SAFE.test(name): only a pattern that can hold this kind of value back.
  if (k.length > 2) for (const m of window.matchAll(new RegExp(`(?:/((?:[^/\\\\\\n[]|\\\\.|\\[(?:[^\\]\\\\\\n]|\\\\.)*\\])+)/([a-z]*)|([\\w$.]+))\\.test\\([^)\\n]*\\b${k}\\b`, "g"))) {
    const pattern = m[1] !== undefined ? m[1] + (m[2].includes("m") ? "m" : "") : /^[\w$]+$/.test(m[3]) ? constPattern(m[3], content) : undefined
    if (pattern === undefined ? patternName(m[3]) || kind === "ssrf" || kind === "redirect" : mayGuard(pattern, kind)) return true
  }
  return false
}

/** The comment right above a route says that it is open on purpose: `// Public: job details`, `@access Public`, `no requireAuth`. */
export function saidOpen(content: string, line: number): boolean {
  const lines = content.split(/\r?\n/), said: string[] = []
  for (let i = line - 2; i >= 0 && said.length < 12 && /^\s*(?:\/\/|\/?\*)/.test(lines[i]!); i--) said.unshift(lines[i]!.replace(/^\s*(?:\/\/+|\/?\*+)\/?/, "").trim())
  return said.some((t) => /^public\b(?!\s+(?:key|id|url)\b)|\(public\)|@access\s+public\b|\bpublic (?:route|endpoint)\b|\bno (?:require_?auth|auth(?:entication)?|login)\b(?!\s+(?:yet|check))|\bunauthenticated\b/i.test(t) && !/\b(?:todo|fixme|should|must|bug)\b/i.test(t))
}

function flowOf(f: Finding): FlowStep[] {
  const steps = f.fact.steps
  return steps.map((s, i) => ({
    role: i === 0 ? "source" : i === steps.length - 1 ? "sink" : "step",
    text: s.text,
    ...(s.file ? { file: s.file } : {}),
    ...(s.line ? { line: s.line } : {}),
  }))
}

/** Files worth reading in library mode. */
const LIB_SINK = /child_process|\beval\s*\(|new Function\b|\bvm\b|\bexec(?:Sync)?\s*\(|\.(?:query|raw|unsafe|execute)\s*\(/

export const jsTaintScanner: Scanner = {
  id: "js-taint",
  category: "security",
  async run(ctx: ScanContext): Promise<Issue[]> {
    const handled = new Set<string>()
    const project = new Project()
    const files: { file: string; content: string; ast: Node }[] = []
    for (const file of ctx.files) {
      const norm = file.replace(/\\/g, "/")
      if (/(?:^|\/)package\.json$/.test(norm) && !/(?:^|\/)node_modules\//.test(norm) && norm !== "package.json") {
        const name = /"name"\s*:\s*"([^"]+)"/.exec((await ctx.readFile(file)) ?? "")?.[1]
        if (name) project.modules.addPackage(name, norm.replace(/\/?package\.json$/, ""))
      }
      if (!JS_FILE.test(norm) || SKIP_PATH.test(norm)) continue
      if (files.length >= MAX_FILES) break
      const size = await ctx.fileSize?.(file)
      if (size != null && size > MAX_BYTES) continue
      const content = await ctx.readFile(file)
      if (!content || !worthReading(norm, content)) continue
      // Only files that can see a request, a URL or a message are roots; the rest are indexed for calls.
      const ast = parseSource(content, norm)
      if (!ast) continue
      try {
        index(project, ast, norm, content)
        project.modules.add(norm, ast.program as Node)
        const given = handlerParams(ast.program as Node, norm, content)
        for (const [fn, m] of given) project.given.set(fn, m)
        if (given.size) handled.add(norm)
      } catch (e) {
        ctx.log(`[js-taint] ${norm}: ${e instanceof Error ? e.message : String(e)}`)
        continue
      }
      project.contents.set(norm, content)
      files.push({ file: norm, content, ast })
    }
    project.views = await readViews(ctx, project.contents.values(), /\.(?:render|view|renderFile)\(\s*['"`]/)
    const ROOT = /\b(?:_?req|request|ctx|event|c)\b|@(?:Query|Body|Param|Headers|Args)\b|\b(?:registerTool|addTool|bodyParams|urlParams|Meteor\.methods|searchParams|publicProcedure|protectedProcedure)\b|\.input\(|\.tool\s*\(|\b(?:socket|ws|client|conn|connection)\.on\s*\(|\}\s*(?::\s*\w+)?\s*,\s*(?:res|reply|response)\b|\.on\s*\(\s*['"](?:message|data)|location\.|document\.(?:URL|referrer|write)|searchParams|useSearchParams|\brouter\.query\b|addEventListener\s*\(\s*['"]message|innerHTML|dangerouslySetInnerHTML|\.snapshot\.|bypassSecurityTrust/
    // Middleware that leaves something on the request runs before the handlers that read it.
    const LEAVES = /\b(?:(?:_?req|request)|(?:res|response)\.locals|(?:ctx|context)\.state)\.[\w$]+\s*=[^=]/
    const first = files.filter((f) => LEAVES.test(f.content))
    for (const f of first.length ? [...first, ...files.filter((x) => !first.includes(x))] : files) {
      if (project.work > MAX_WORK) break
      try {
      const serves = handled.has(f.file) || ROOT.test(f.content)
      const risky = LIB_SINK.test(f.content)
      if (!serves && !risky) continue
      const program = f.ast.program as Node
      project.budget = ROOT_WORK
      const root = () => new Ctx(project, f.file, f.content, 0, 0, new Set())
      if (serves) {
        const c = root()
        c.fn({ type: "Program", params: [], body: { type: "BlockStatement", body: program?.body ?? [] } } as Node, [], new EnvMap())
        if (c.thrown.length && project.thrown.length < 40) project.thrown = merge(project.thrown, c.thrown)
      }
      // Library use: what an exported function pastes into a shell, eval or SQL text.
      if (risky) root().library(program)
      } catch (e) {
        // One file with a shape we did not expect must not take the other files' findings with it.
        ctx.log(`[js-taint] ${f.file}: ${e instanceof Error ? e.message : String(e)}`)
      }
    }

    // Error handlers once more, now that it is known what the app throws.
    if (project.thrown.length) for (const f of files) {
      if (project.work > MAX_WORK) break
      if (!/\(\s*(?:e|ex|err|error)\b[^()]*,[^()]*\b_?(?:res|response|reply)\b[^()]*,|\bawait\s+next\(\s*\)|\.on\(\s*['"]error['"]\s*,\s*(?:async\s*)?\(\s*\w+\s*,\s*(?:ctx|context)\b/.test(f.content)) continue
      project.budget = ROOT_WORK
      try { new Ctx(project, f.file, f.content, 0, 0, new Set()).fn({ type: "Program", params: [], body: { type: "BlockStatement", body: (f.ast.program as Node)?.body ?? [] } } as Node, [], new EnvMap()) }
      catch (e) { ctx.log(`[js-taint] ${f.file}: ${e instanceof Error ? e.message : String(e)}`) }
    }

    const world = jsWorld(project.modules, new Map(files.map((x) => [x.file, x.ast.program as Node])))
    /** The check that made a finding doubtful, tried with values that weak checks let through. */
    const tried = (f: Finding): Hole | undefined => {
      const from = f.fact.steps[0], file = from?.file ?? f.file
      const own = files.find((x) => x.file === file)
      if (!own || !from?.line) return undefined
      const text = [...new Set(f.fact.steps.map((x) => x.file ?? f.file))].map((x) => project.contents.get(x) ?? "").join("\n").slice(0, 400_000)
      const call = /([\w$]+)\((?:\)|\{)/.exec(f.sink)?.[1]
      const held = f.fact.steps.find((x) => x.line > 0 && /^[A-Za-z_$][\w$]*$/.test(x.text))
      try {
        const sink = files.find((x) => x.file === f.file)
        const roots = [...new Set([...jsRoot(own.ast, file, from.line), ...(sink ? jsRoot(sink.ast, f.file, f.line) : [])])]
        return holeIn(world, roots, { file: f.file, line: f.line, src: f.fact.src, params: new Set([f.fact.src, f.fact.src.split(/[ (]/).at(-1) ?? "", ...(held?.line === from.line ? [held.text] : [])]), call, born: held && { name: held.text, line: held.line, file: held.file ?? f.file } }, f.kind as "redirect" | "ssrf", text, rawBackslash(f.sink, sink?.content ?? ""))
      } catch (e) {
        ctx.log(`[js-taint] ${f.file}:${f.line}: check not tried: ${e instanceof Error ? e.message : String(e)}`)
        return undefined
      }
    }

    const judge = roles("js", project.contents)
    const byPlace = new Map<string, Finding[]>()
    for (const f of project.findings) if (!f.fact.doubt && !(f.fact.origin === "lib")) { const k = `${f.kind}:${f.file}:${f.line}`; byPlace.set(k, [...(byPlace.get(k) ?? []), f]) }
    const issues: Issue[] = []
    const byId = new Map<string, Issue>(), shared = new Map<Issue, string>()
    for (const f of project.findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || doubts(a) - doubts(b))) {
      const hole = f.guarded && (f.kind === "redirect" && !/[rR]outer\.(?:push|replace)/.test(f.sink) || f.kind === "ssrf") ? tried(f) : undefined
      if (f.fact.doubt && !hole) continue
      const hops = !hole && f.kind === "ssrf" && f.guarded && redirectsFollowed("js-taint", project.contents, f.fact.steps, f)
      const rule = hops ? redirectRule("js-taint") : f.kind === "redirect" && hole?.blocked ? { ...RULES[f.kind], ...WEAK_REDIRECT_RULE } : f.prefix && f.guarded && !hole ? { ...RULES[f.kind], ...(f.kind === "redirect" ? WEAK_REDIRECT_RULE : PREFIX_RULE) } : RULES[f.kind]
      const id = `${rule.id}-${f.file}:${f.line}`
      const flow = flowOf(f)
      const existing = byId.get(id)
      if (existing) {
        const key = (fl: FlowStep[]) => fl.map((x) => `${x.file}:${x.line}`).join(">")
        if (key(flow) !== key(existing.flow ?? []) && (existing.altFlows?.length ?? 0) < 5 && !(existing.altFlows ?? []).some((a) => key(a) === key(flow)))
          existing.altFlows = [...(existing.altFlows ?? []), flow]
        continue
      }
      if (issues.length >= MAX_FINDINGS) break
      const crossFile = f.fact.steps.some((s) => s.file !== f.file)
      let confidence: Issue["confidence"] = f.guarded || f.fact.origin === "lib" ? "low" : crossFile || f.fact.origin === "tool" ? "medium" : "high"
      // File and network tools of an AI agent read what they are asked to: only a missing boundary makes it a bug.
      if (f.fact.origin === "tool" && (f.kind === "file" || f.kind === "ssrf" || f.kind === "code")) confidence = "low"
      // Plain text sent with the default type: HTML to the browser, but only a link or a form can carry it there.
      if (f.kind === "xss" && /\(text\)$/.test(f.fact.steps.at(-1)?.text ?? "") && confidence !== "low") confidence = /\.body\b|json\(/.test(f.fact.src) ? "low" : "medium"
      // Electron's main process: "requests" come from the app's own window, not from the network.
      const srcFile = files.find((x) => x.file === (f.fact.steps[0]?.file ?? f.file))?.content ?? ""
      if (/from\s+['"]electron['"]|require\(\s*['"]electron['"]\s*\)/.test(srcFile) || /(?:^|\/)(?:electron|main)\/[^/]*$/.test(f.fact.steps[0]?.file ?? "") && /electron/.test(srcFile)) confidence = "low"
      // The address of the user's own model provider or server, given together with their own key.
      if (f.kind === "ssrf" && /\bapi_?key\b|\bprovider\b/i.test(srcFile) && f.fact.steps.some((s) => /\b(?:(?:api|ollama)_?)?base(?:_?url)?$/i.test(s.text))) confidence = "low"
      if (f.kind === "redirect" && f.prefix && f.guarded && !f.fact.origin) confidence = "medium"
      // Headers and cookies are set by the attacker in their own request: reflected XSS or a redirect from them needs another bug.
      if ((f.kind === "xss" || f.kind === "redirect") && /\.(?:headers|cookies|signedCookies)\b|\.(?:get|header)\(/.test(f.fact.src) && confidence !== "low") confidence = "low"
      if (f.kind === "file" && f.prefix && f.guarded && f.fact.origin !== "lib") confidence = "medium"
      if ((hops || hole) && f.fact.origin !== "lib") confidence = "medium"
      const who = confidence === "low" ? undefined : judge((byPlace.get(`${f.kind}:${f.file}:${f.line}`) ?? []).map((x) => ({ kind: x.kind, steps: x.fact.steps })))
      if (who) confidence = who.most
      let ageDays = 0
      try { ageDays = await ctx.git.blameAgeDays(f.file, f.line) } catch { /* blame unavailable */ }
      const line = files.find((x) => x.file === f.file)?.content.split(/\r?\n/)[f.line - 1]?.trim().slice(0, 200)
      const trace = f.fact.steps.map((s) => `${s.text} (${s.file === f.file ? `line ${s.line}` : `${s.file}:${s.line}`})`).join(" → ")
      const issue: Issue = {
        id, category: "security", severity: rule.severity, title: rule.title, location: `${f.file}:${f.line}`, ageDays,
        detail: `${rule.detail}${hole ? holeText(hole) : ""} Data flow: ${trace}.${who?.says ?? ""}`, ...(line ? { evidence: line } : {}), rule: rule.id, confidence, flow,
      }
      byId.set(id, issue)
      issues.push(issue)
      const built = confidence === "low" ? undefined : builtAt(f.kind, f, f.fact.steps)
      if (built) shared.set(issue, built)
    }
    if (issues.length >= MAX_FINDINGS) ctx.log(`[js-taint] stopped at ${MAX_FINDINGS} findings: the report is incomplete`)
    mergeSamePath(issues, shared)
    issues.push(...(await uploadIssues("js-taint", project.contents, (f, l) => ctx.git.blameAgeDays(f, l), issues)))
    issues.push(...(await accessIssues("js-taint", project.contents, (f, l) => ctx.git.blameAgeDays(f, l))).filter((i) => {
      const at = /^(.*):(\d+)$/.exec(i.location ?? "")
      return !at || !saidOpen(project.contents.get(at[1]!) ?? "", Number(at[2]))
    }))
    return issues
  },
}

import { accessIssues } from "../access-outlier"
import { uploadIssues } from "../upload-check"
import { roles } from "../roles"
import { MAX_BYTES, worthReading } from "../big-files"
import { above } from "../failed-check"
import { linesOf, mentions } from "../memo"
import { readViews, Views } from "../views"
import { pathHelpers } from "../path-helpers"
import { builtAt, mergeSamePath } from "../merge-paths"
import { weakPrefixCheck } from "../path-prefix"
import { redirectRule, redirectsFollowed } from "../ssrf-redirect"
import { holeIn, pyRoot, pyWorld, type Hole, holeText, OLD_FLASK, rawBackslash } from "../probe"
import { callSource, frameworkParam, isFramed, memberSource, typedFields, UrlTable, type FrameworkSource } from "./sources"
import { siteFixed, weakRedirectCheck } from "../redirect-check"
import type { Scanner, ScanContext } from "../../scanner"
import type { FlowStep, Issue, Severity } from "../../schema"
import { Env as EnvMap } from "../php-taint/env"
import { common, isNarrow, mayGuard, narrow, NOTHING, patternName, type Pins, readsHost, SITE_CHECK } from "../narrow"
import { constPattern, handBack, type Known, pinsOf, provedAround, provedBy, whole } from "./narrow"
import { parsePython, type PyNode, type Expr, type Stmt } from "./parse"
import { Modules, type FnDef } from "./modules"

/**
 * Deep Python analysis (py-taint, beta, opt-in like php-taint and js-taint).
 *
 * Follows request data — Flask/Werkzeug, Django and DRF, FastAPI/Starlette,
 * Tornado, aiohttp, Bottle request objects, and route parameters — through
 * variables, string building (f-strings, %, .format, +), containers and calls
 * into the project's own functions (analysed at the call site with the caller's
 * arguments, across files), to the call that makes it dangerous: SQL text, a
 * shell, eval and template compilers, unpicklers, file paths, outgoing URLs,
 * redirects and HTML.
 *
 * Deliberately not a sound analysis: unknown library calls return clean values,
 * so a value only stays tainted along operations we know carry it. Each finding
 * carries its path (Issue.flow) so it can be checked by reading.
 */

type Kind = "sql" | "cmd" | "arg" | "code" | "deser" | "file" | "ssrf" | "redirect" | "xss" | "ldap" | "xpath" | "nosql"
const ALL_KINDS: Kind[] = ["sql", "cmd", "arg", "code", "deser", "file", "ssrf", "redirect", "xss", "ldap", "xpath", "nosql"]
/** What an uploaded file object (not its name) can hurt: only loaders of its bytes. */
const UPLOAD_SAFE: Kind[] = ["sql", "cmd", "code", "file", "ssrf", "redirect", "xss"]
/** Parts of a path that cannot hold a separator. */
const NAME_PART = /^(?:suffix|suffixes|stem|name|ext|extension)$/
const SCHEME_ONLY = /^(?:[a-z][\w+.-]*:)?\/\/$|^:\/\/$|^[a-z][\w+.-]*:\/\/$/i

interface Step { line: number; text: string; file: string }
interface Fact {
  /** The class of the exception it travels in. */
  exc?: string
  src: string
  safe: Set<Kind>
  steps: Step[]
  /** Set while the value sits under a key of a dict literal: reading another key does not get it. */
  /** `*`: under some key of a dict whose keys are all known ones. */
  field?: string
  /** Where in that field's value: `{"meta": {"media": x}}` is `media` in `meta`. */
  deep?: string
  /** One URL path segment (`<name>`, `{name}`): it cannot hold a `/`, so it climbs one level at most. */
  segment?: boolean
  /** Its leading slashes were cut off: after a `/` of ours it stays on the site. */
  noSlash?: boolean
  /** Every one of these quotes in it is doubled: between two of them it is one name. */
  doubled?: string
  /** Fields of this object that a check has shown to hold one of our own words. */
  known?: string[]
  /** The path of the request itself: redirecting to it is only a hole with a second leading slash. */
  ownPath?: boolean
  /** The Pydantic model this is an object of: its fields have declared types. */
  model?: string
  /** A chat message, a field of a UI app or a raw socket: outside data, but not a public web request. */
  weak?: boolean
  /** An uploaded file object: only its `.filename` is a name the client chose. */
  upload?: boolean
  /** Pasted into a string; `html` when the text around it is markup. */
  str?: boolean
  html?: boolean
  /** It went through a check or a cleaner of the project's own. Reported only when that is shown to let something through. */
  doubt?: boolean
  /** An argument of an AI agent's tool: chosen by the model, and by whoever writes what it reads. */
  tool?: boolean
  /** A parameter of a library's public function (library mode): whoever calls it chooses the value. */
  lib?: boolean
}
type Value = Fact[]
type Env = EnvMap<Value>

/** The value was pasted into this literal text. */
/** A name whose quotes are doubled, put behind such a quote: it cannot leave it. */
const quoted = (v: Value, before: string): Value => v.map((f) => (f.doubled ? { ...f, doubled: undefined, ...(before.endsWith(f.doubled) ? { safe: new Set<Kind>([...f.safe, "sql"]) } : {}) } : f))
const pasted = (v: Value, lit: string): Value => (v.length ? v.map((f) => ({ ...f, str: true, html: f.html || HTML_TEXT.test(lit) })) : v)

interface Finding { kind: Kind; file: string; line: number; sink: string; fact: Fact; guarded: boolean; prefix?: boolean }

/**
 * How much speaks against a trace. Several traces can end in one place and only one gives the finding its
 * confidence: a request that gets there must not hide behind "some caller might pass anything".
 */
function doubts(f: Finding): number {
  const { lib, doubt, tool, segment, weak, src, steps } = f.fact
  return (lib ? 100 : 0) + (doubt ? 50 : 0) + (f.guarded ? (f.prefix ? 10 : 20) : 0) + (f.kind === "file" && segment ? 15 : 0) + (tool ? 6 : 0) +
    ((f.kind === "xss" || f.kind === "redirect") && /\.(?:headers|cookies|COOKIES|META)\b|get_cookie/.test(src) ? 12 : 0) + (weak ? 3 : 0) + (steps.some((s) => s.file !== f.file) ? 1 : 0)
}

const RULES: Record<Kind, { id: string; title: string; detail: string; severity: Severity }> = {
  sql: {
    id: "py-taint-sqli",
    title: "SQL injection: request input is built into SQL text",
    detail: "Request data is pasted into the text of a SQL query (f-string, %, .format or +). Pass it as a bound parameter (`cursor.execute('… WHERE id = %s', (id,))`, `text('… = :id')` with params, or the ORM's filter).",
    severity: "critical",
  },
  cmd: {
    id: "py-taint-cmdi",
    title: "Command injection: request input reaches a shell",
    detail: "Request data reaches `os.system`/`os.popen`, a `subprocess` call with `shell=True`, or chooses the program that runs. Use `subprocess.run([...])` with a fixed program and an argument list; quote with `shlex.quote` only as a last resort.",
    severity: "critical",
  },
  code: {
    id: "py-taint-code-injection",
    title: "Code injection: request input is evaluated",
    detail: "Request data reaches `eval`/`exec`/`compile`, an import, or a template compiled from a string (`render_template_string`, `jinja2.Template`), which runs it as code. Never evaluate input; render fixed templates and pass the input as a variable.",
    severity: "critical",
  },
  deser: {
    id: "py-taint-deserialization",
    title: "Unsafe deserialization of request data",
    detail: "Request data is unpickled or loaded with a loader that builds arbitrary objects (`pickle`, `yaml.load` without SafeLoader, `marshal`, `dill`, `jsonpickle`), which runs code chosen by the sender. Use JSON or `yaml.safe_load`.",
    severity: "critical",
  },
  file: {
    id: "py-taint-path-traversal",
    title: "Path traversal: request input chooses a file path",
    detail: "Request data becomes a file path, so `../` can reach files outside the intended directory. Use `werkzeug.utils.secure_filename`/`os.path.basename`, or resolve the path and check it stays under the base directory.",
    severity: "critical",
  },
  ssrf: {
    id: "py-taint-ssrf",
    title: "SSRF: request input chooses where the server connects",
    detail: "Request data decides the host the server fetches (`requests`, `httpx`, `urllib`), so a client can reach internal services or cloud metadata. Allow only known hosts.",
    severity: "warning",
  },
  redirect: {
    id: "py-taint-open-redirect",
    title: "Open redirect: request input chooses the redirect target",
    detail: "Request data is used as a redirect URL, so a link on your domain can send users anywhere. Check it with `url_has_allowed_host_and_scheme` (Django) or allow only relative paths.",
    severity: "warning",
  },
  xss: {
    id: "py-taint-xss",
    title: "Cross-site scripting: request input is written as HTML",
    detail: "Request data is written into an HTML response, or marked safe (`Markup`, `mark_safe`), without escaping. Render it through a template with autoescaping, or escape it with `html.escape`/`markupsafe.escape`.",
    severity: "critical",
  },
  arg: {
    id: "py-taint-arg-injection",
    title: "Argument injection: request input can pass as an option of a program",
    detail: "A request value is an argument of its own, so one that starts with a dash is read as an option (`git clone --upload-pack=…`, `git diff --output=…`, `ssh -oProxyCommand=…`), which can run a command or write a file. Put `'--'` before it, or refuse values that start with `-`.",
    severity: "warning",
  },
  ldap: {
    id: "py-taint-ldapi",
    title: "LDAP injection: request input is built into a search filter",
    detail: "Request data is pasted into an LDAP search filter, so `*` or `)(` changes which entries match. Escape it with `ldap.filter.escape_filter_chars` or `ldap3.utils.conv.escape_filter_chars`.",
    severity: "critical",
  },
  xpath: {
    id: "py-taint-xpathi",
    title: "XPath injection: request input is built into an XPath expression",
    detail: "Request data is pasted into the text of an XPath expression, so a quote changes which nodes match. Pass it as a variable: `tree.xpath('//user[@id=$id]', id=value)`.",
    severity: "warning",
  },
  nosql: {
    id: "py-taint-nosqli",
    title: "NoSQL injection: a JSON value from the request is used as a query field",
    detail: "A value taken from a JSON body goes into a MongoDB filter as it is, so a client can send an operator like `{\"$ne\": null}` in its place. Convert it with `str()` or check its type first.",
    severity: "critical",
  },
}

const PY_FILE = /\.py$/i
const SKIP_PATH = /(?:^|\/)(?:contract[-_]?tests?|site-packages|dist-packages|\.?venv\d*|env|\.tox|\.eggs|build|dist|node_modules|vendor|third[-_]?party|tests?|testing|__tests__|fixtures?|examples?|demos?|docs?|benchmarks?|migrations)\/|(?:^|\/)(?:test_[^/]*|[^/]*_tests?|conftest|noxfile|fabfile)\.py$/i
/** Development scripts at the top of a repo, but an app's own modules inside a package (`pgadmin/tools/backup`, an agent's `tools/`). */
const SCRIPT_DIR = /(?:^|\/)(?:scripts|tools)(?=\/)|(?:^|\/)setup\.py$/gi
function devScript(file: string, all: ReadonlySet<string>): boolean {
  for (const m of file.matchAll(SCRIPT_DIR)) {
    const end = m.index + m[0].length, up = file.slice(0, m.index)
    const inPackage = !!up && all.has(`${up}/__init__.py`) && (/\.py$/i.test(m[0]) || all.has(`${file.slice(0, end)}/__init__.py`))
    if (!inPackage) return true
  }
  return false
}
const WEAK_REDIRECT_RULE = {
  id: "py-taint-open-redirect-weak-check",
  title: "Redirect check lets another site through",
  detail: "The target is only checked for a leading `/` or a missing netloc, but browsers open another site for `//evil.com` and `/\\evil.com` (and `https:///evil.com`). Also reject a second `/` or `\\`, or compare the parsed host with your own.",
}

const PREFIX_RULE = {
  id: "py-taint-path-prefix",
  title: "Folder check also accepts neighbour folders with the same name prefix",
  detail: "The path is compared with its base folder as plain text, without a separator at the end: with the base `/srv/files`, the path `/srv/files-private/x` passes too. Compare with the base plus a separator, or use `Path.is_relative_to` / `os.path.commonpath`.",
  severity: "warning" as const,
}
const MAX_FILES = 4000
const MAX_DEPTH = 6
const MAX_FACTS = 6
/** A safety net, not a sample: an application is reported in full (AVideo has ~500 findings). */
const MAX_FINDINGS = 20_000
/** Steps for the whole project, and for one entry point: a heavy file must not starve the ones after it. */
const MAX_WORK = 60_000_000
const ROOT_WORK = 1_500_000
const HTML_TEXT = /<\/?[a-zA-Z][^<>]*>|<[a-zA-Z][\w-]*\s[^<>]*=\s*["']?\s*(?:\{\}|%s)|<!DOCTYPE/i

/** request.<member> that carries client data (Flask, Django, DRF, Starlette, aiohttp, Bottle, Tornado). */
const REQ_MEMBER = /^(?:args|form|values|vars|get_vars|post_vars|json|data|files|cookies|headers|view_args|stream|GET|POST|FILES|COOKIES|META|body|query_params|path_params|query|match_info|forms|params|query_string|url|uri|full_path|path|raw_post_data|content|text|POST_data|media|matchdict|stream|bounded_stream)$/
/** What one part of an app leaves for the rest of the request: Flask's `g`, Starlette's `request.state`. */
const LEFT_ON = /^(?:(?:flask\.)?g|request\.state)$/
const NOT_INPUT = /^(?:\w*user\w*|\w*session\w*|\w*auth\w*|\w*token\w*|\w*account\w*|db|conn\w*|cursor|id|\w*_id|start\w*|log\w*|lang\w*|locale)$/i
const REQ_NAME = /^(?:request|req|self\.request|flask\.request|bottle\.request|r)$/
const REQ_CALL = /^(?:get_json|get_data|json|form|body|text|post|read|content|getlist)$/
/** Tornado handler methods that read the request. */
const TORNADO_GET = /^(?:get_argument|get_arguments|get_query_argument|get_query_arguments|get_body_argument|get_body_arguments|get_cookie|get_secure_cookie)$/

const STRING_METHODS = new Set(["geturl", "_replace", "to_text", "normalize", "human_repr", 
  "strip", "lstrip", "rstrip", "lower", "upper", "title", "capitalize", "casefold", "swapcase", "split", "rsplit", "splitlines",
  "partition", "rpartition", "join", "replace", "encode", "decode", "removeprefix", "removesuffix", "ljust", "rjust", "center",
  "zfill", "expandtabs", "translate", "format", "format_map", "get", "getlist", "getall", "getone", "to_dict", "dict", "items",
  "values", "keys", "copy", "pop", "popitem", "setdefault", "read", "readline", "readlines", "decode", "get_json", "json",
  "lists", "urlencode", "getvalue", "getfirst", "get_all", "group", "groups", "groupdict", "__getitem__", "model_dump", "dict", "data", "cleaned_data",
])
const PASS_FUNCS = new Set(["URL", "yarl.URL", "httpx.URL", "furl", "furl.furl", "URL.from_text", "hyperlink.URL.from_text", "hyperlink.parse", 
  "str", "repr", "bytes", "bytearray", "list", "tuple", "dict", "set", "frozenset", "sorted", "reversed", "next", "iter", "enumerate", "zip",
  "os.path.join", "os.path.normpath", "os.path.expanduser", "os.path.expandvars", "os.path.dirname", "os.path.splitext", "os.path.abspath",
  "os.path.realpath", "os.path.normcase", "os.path.relpath", "os.path.split", "os.fspath", "os.fsdecode", "os.fsencode", "posixpath.normpath",
  "asyncio.run", "asyncio.wait_for", "asyncio.shield", "asyncio.gather", "anyio.run", "shlex.split", "typing.cast", "t.cast", "cast", "force_str", "smart_str", "force_text", "smart_text", "to_unicode", "to_native", "to_text", "urlunsplit", "urllib.parse.urlunsplit",
  "parse_qsl", "urllib.parse.parse_qsl", "AnyioPath", "anyio.Path", "UPath",
  "posixpath.join", "ntpath.join", "Path", "PurePath", "pathlib.Path", "PurePosixPath", "unquote", "unquote_plus", "urllib.parse.unquote",
  "urllib.parse.unquote_plus", "parse.unquote", "base64.b64decode", "base64.urlsafe_b64decode", "b64decode", "binascii.unhexlify",
  "bytes.fromhex", "json.loads", "json.load", "loads", "ujson.loads", "orjson.loads", "simplejson.loads", "urljoin", "urllib.parse.urljoin",
  "parse.urljoin", "str.format", "textwrap.dedent", "codecs.decode", "unicodedata.normalize", "html.unescape", "urlparse", "urlsplit",
  "urllib.parse.urlparse", "urllib.parse.urlsplit", "urlunparse", "urllib.parse.urlunparse", "parse_qs", "urllib.parse.parse_qs",
  "map", "filter", "getattr", "unquote_to_bytes", "urllib.parse.unquote_to_bytes", "parse.unquote_to_bytes",  "dict.get", "copy.copy", "copy.deepcopy", "MultiDict", "ImmutableMultiDict", "QueryDict",
])
/** Calls whose result carries no text a client chose. */
const CLEAN_FUNCS = /^(?:int|float|bool|len|abs|round|min|max|sum|hash|id|ord|isinstance|issubclass|callable|hasattr|type|range|uuid\.UUID|UUID|Decimal|datetime\.\w+|date\.\w+|time\.\w+|math\.\w+|hashlib\.\w+|hmac\.\w+|secrets\.\w+|random\.\w+|re\.(?:escape|compile)|url_for|reverse|reverse_lazy|get_object_or_404|get_list_or_404|os\.path\.(?:exists|isfile|isdir|getsize|islink)|uuid\.uuid\d|ObjectId|bson\.ObjectId|ipaddress\.\w+)$/
const SANITIZE: [RegExp, Kind[]][] = [
  [/(?:^|\.)(?:escape|html\.escape|cgi\.escape|markupsafe\.escape|conditional_escape|escape_html|bleach\.clean|clean_html|sanitize_html|strip_tags|nh3\.clean|format_html|escapejs|xhtml_escape|html_escape|quoteattr)$/, ["xss"]],
  [/(?:^|\.)(?:quote|quote_plus|urlencode|urllib\.parse\.quote|parse\.quote|urllib\.quote|url_escape)$/, ["xss", "redirect", "cmd", "sql", "file", "code", "ssrf"]],
  [/(?:^|\.)(?:secure_filename|basename|os\.path\.basename|get_valid_filename|safe_join|werkzeug\.utils\.safe_join|werkzeug\.security\.safe_join|sanitize_filename|slugify)$/, ["file", "cmd", "xss", "redirect", "code"]],
  [/(?:^|\.)(?:escape_filter_chars|escape_rdn|escape_dn_chars|filter_format)$/, ["ldap"]],
  [/(?:^|\.)(?:shlex\.quote|pipes\.quote|quote_cmd|shellquote)$/, ["cmd"]],
  [/(?:^|\.)(?:escape_string|escape_like|literal|mogrify|sql\.Identifier|sql\.Literal|Identifier|quote_ident|quote_identifier)$/, ["sql"]],
]

const DB_RECV = /(?:^|\.|_)(?:cursor|cur|curs|c|conn|connection|con|db|database|session|engine|sess|tx|txn|transaction|client|pool|sqlite|sqlite3|mysql|pg|psycopg2?|duckdb|dbapi|connection\.cursor\(\)|cursor\(\)|db\.session|self\.db|self\.conn|self\.cursor|self\.cur|self\.session|db_session)$/i
// Cypher too: MATCH (u:User {name: '…'})
const SQL_TEXT = /\b(?:select\s[\s\S]*\bfrom|insert\s+into|update\s+\S+\s+set|delete\s+from|where\s|order\s+by|union\s+select|create\s+table|drop\s+table|alter\s+table|pragma\s|describe\s+\S|truncate\s+(?:table\s+)?\S|(?:match|merge)\s*\(\s*\w*\s*:\s*\w+)\b/i

// ---- helpers

function text(n: Expr | undefined, depth = 0): string {
  if (!n || depth > 8) return ""
  switch (n.type) {
    case "Name": return String(n.id)
    case "Attribute": return `${text(n.value as Expr, depth + 1)}.${n.attr}`
    case "Call": return `${text(n.func as Expr, depth + 1)}()`
    case "Subscript": {
      const idx = n.index as Expr
      return `${text(n.value as Expr, depth + 1)}[${idx?.type === "Str" ? JSON.stringify(idx.value) : ""}]`
    }
    case "Await": case "Paren": return text(n.value as Expr, depth + 1)
    case "Str": return JSON.stringify(String(n.value).slice(0, 40))
    default: return n.type
  }
}

/** The literal text of a string expression (f-string holes as {}), with + and % pieces. */
function literalAll(n: Expr | undefined): string {
  if (!n) return ""
  if (n.type === "Str") return String(n.value)
  if (n.type === "Paren") return literalAll(n.value as Expr)
  if (n.type === "BinOp" && (n.op === "+" || n.op === "%")) return `${literalAll(n.left as Expr)} ${literalAll(n.right as Expr)}`
  if (n.type === "Call" && (n.func as Expr)?.type === "Attribute" && (n.func as Expr).attr === "format") return literalAll((n.func as Expr).value as Expr)
  if (n.type === "Call" && (n.func as Expr)?.type === "Attribute" && (n.func as Expr).attr === "join") return literalAll((n.func as Expr).value as Expr)
  return ""
}

/** The text of a string expression with every unknown piece as \0. */
function shape(n: Expr | undefined): string {
  if (n?.type === "Str") return String(n.value).replaceAll("{}", "\0")
  if (n?.type === "Paren") return shape(n.value as Expr)
  if (n?.type === "BinOp" && n.op === "+") return shape(n.left as Expr) + shape(n.right as Expr)
  return "\0"
}

/** The text before the first hole: f"https://{host}/x" → "https://". */
function literalLead(n: Expr | undefined): string {
  if (!n) return ""
  if (n.type === "Str") return String(n.value).split("{}")[0]
  if (n.type === "Paren") return literalLead(n.value as Expr)
  if (n.type === "BinOp" && n.op === "+") return literalLead(n.left as Expr)
  if (n.type === "BinOp" && n.op === "%") return literalLead(n.left as Expr).split("%")[0]
  if (n.type === "Call" && (n.func as Expr)?.type === "Attribute" && (n.func as Expr).attr === "format") return literalLead((n.func as Expr).value as Expr).split("{")[0]
  return ""
}

/** A value after `before`: once our own text names the site, it no longer chooses where a redirect goes. */
const after = (v: Value, before: string, fixed = false): Value =>
  before === "/" ? v.map((f) => (f.noSlash || f.segment ? makeSafe([f], ["redirect"])[0]! : f)) : fixed || siteFixed(before) ? makeSafe(v, ["redirect"]) : v

function merge(...vals: Value[]): Value {
  const out: Value = []
  const seen = new Set<string>()
  for (const v of vals) for (const f of v) {
    // A fact safe for every sink can never be reported: do not let it crowd out the others.
    if (f.safe.size >= ALL_KINDS.length) continue
    const key = `${f.src}|${[...f.safe].sort().join(",")}|${f.steps[0]?.file}:${f.steps[0]?.line}|${f.field ?? ""}${f.deep ? `.${f.deep}` : ""}${f.noSlash ? "|/" : ""}${f.doubled ?? ""}${f.known ? `|${f.known}` : ""}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(f)
    if (out.length >= MAX_FACTS) return out
  }
  return out
}

/** One level into the fact's place: what sits there, whatever its key was. */
const inside = (f: Fact): Fact => {
  if (f.field === undefined) return f
  const [next, ...rest] = f.deep?.split("\0") ?? []
  return { ...f, field: next, deep: rest.length ? rest.join("\0") : undefined }
}
/** Read `key` of a value: facts under other dict keys stay behind; no key: the whole of it, as one text. `*` is a key
 * nobody knows, `[]` any place of a list. Tuple positions (`#0`) only count for a positional read; a key or attribute
 * read of a tuple-built container sees all of it. */
const pick = (v: Value, key: string | undefined): Value =>
  v.flatMap((f) => {
    if (f.field === undefined) return !f.known ? [f] : key !== undefined && f.known.includes(key) ? [] : [{ ...f, known: undefined }]
    if (key === undefined) return [{ ...f, field: undefined, deep: undefined }]
    if (f.field === "[]") return key.startsWith("#") ? [inside(f)] : pick([inside(f)], key)
    return f.field === key || (f.field === "*" && !key.startsWith("#")) || (f.field.startsWith("#") && !key.startsWith("#")) ? [inside(f)] : []
  })
/** Read under a key only the running program knows: what sits at any of them. */
const some = (v: Value): Value => v.map(inside)
/** The same value, kept under a name of something larger. */
const under = (f: Fact, key: string): Fact =>
  ({ ...f, field: key, deep: f.field === undefined || (f.deep?.split("\0").length ?? 0) > 4 ? undefined : [f.field, ...(f.deep === undefined ? [] : [f.deep])].join("\0") })
/** The same value as an element of a list: a record keeps its fields apart. */
const inList = (v: Value): Value => v.map((f) => (f.field === undefined ? f : under(f, "[]")))
/** What a loop hands out one by one. Going over a dict gives its keys: what sits under the ones written in the code
 * stays behind. `whole`: anything else than a record of a list is one value. */
const elements = (v: Value, iter: Expr | undefined, whole = false): Value => {
  const keys = iter?.type === "Name" || iter?.type === "Call" && /\.keys$/.test(text(iter.func as Expr))
  return v.flatMap((f) => (f.field === "[]" ? [inside(f)] : keys && f.field !== undefined && !f.field.startsWith("#") ? [] : whole ? pick([f], undefined) : [f]))
}
const withStep = (v: Value, s: Step): Value => v.map((f) => ({ ...f, steps: f.steps.length > 24 ? [...f.steps.slice(0, 6), ...f.steps.slice(-15), s] : [...f.steps, s] }))
const makeSafe = (v: Value, kinds: Kind[]): Value => v.map((f) => ({ ...f, safe: new Set([...f.safe, ...kinds]) }))

const GENERIC = new Set(["get", "set", "run", "main", "init", "handler", "handle", "render", "load", "save", "find", "create", "update", "delete", "remove", "add", "call", "apply", "exec", "execute", "query", "send", "fetch", "request", "start", "stop", "close", "open", "write", "read", "parse", "post", "put", "patch", "dispatch", "process", "validate", "clean", "__init__", "__call__", "setup", "list", "retrieve", "destroy", "perform_create", "get_queryset", "get_object", "form_valid", "get_context_data", "to_representation", "to_internal_value", "items", "keys", "values", "format", "join", "split", "strip", "replace", "lower", "upper", "encode", "decode", "copy", "pop", "append", "extend"])

class Project {
  views = new Views()
  private bare: boolean | undefined
  /** The project makes its own Jinja environment and leaves escaping off, as Jinja does by default. */
  get bareJinja(): boolean {
    return (this.bare ??= [...this.contents.values()].some((c) => /\bjinja2\b/.test(c) && /\bEnvironment\(/.test(c)) && ![...this.contents.values()].some((c) => /\bautoescape\b(?!\s*(?::\s*\w+\s*)?=\s*(?:False|autoescape)\b)/.test(c.replace(/["#].*autoescape.*/g, ""))))
  }
  readonly fns = new Map<string, FnDef[]>()
  readonly findings: Finding[] = []
  /** Request data kept on `g` or `request.state`, by attribute. */
  readonly left = new Map<string, Value>()
  readonly contents = new Map<string, string>()
  readonly modules = new Modules()
  readonly memo = new Map<Stmt, Map<string, { ret: Value; self: Value; thrown?: Value }>>()
  /** What left a view as an exception, for the app's `@app.errorhandler`. */
  thrown: Value = []
  private readonly methods = new Map<string, FnDef[]>()
  private reported = new Map<string, number>()
  work = 0
  budget = ROOT_WORK
  spend(): boolean {
    this.work++
    return --this.budget > 0 && this.work <= MAX_WORK
  }

  readonly passes = new Map<Stmt, string[]>()
  /** What the project's functions and constants mean to a condition written in this file. */
  knownIn(file: string, find = (e: Expr): FnDef | undefined => this.modules.resolve(e, file, undefined, new Map())?.fn): Known {
    return {
      fn: (e) => { const d = find(e); return d ? { node: d.node, content: d.content, known: this.knownIn(d.file) } : undefined },
      pattern: (name) => this.patternOf(name),
    }
  }
  private known = new Map<string, string | undefined>()
  /** `NAME_RE` imported from a module of constants, when every file that has one by this name agrees. */
  private patternOf(name: string): string | undefined {
    if (!/^_?[A-Z][A-Z0-9_]+$|(?:_re|_regex|_pattern)$/.test(name)) return undefined
    if (!this.known.has(name)) {
      const all = new Set([...this.contents.values()].filter((c) => c.includes(name)).map((c) => constPattern(name, c)).filter((x) => x !== undefined))
      this.known.set(name, all.size === 1 ? [...all][0] : undefined)
    }
    return this.known.get(name)
  }
  private helpers: RegExp | null | undefined
  /** One of the project's own containment checks is called just before the sink, or anywhere on the way with this value. */
  confines(content: string, file: string, line: number, steps: Step[]): boolean {
    if (this.helpers === undefined) this.helpers = pathHelpers(this.contents.values(), "py")
    if (!this.helpers) return false
    const lines = content.split("\n"), own = steps.filter((x) => x.file === file && x.line > 0)
    const first = Math.min(line, ...own.map((x) => x.line)), last = Math.max(line, ...own.map((x) => x.line))
    if (own.length && this.helpers.test(lines.slice(Math.max(0, Math.max(line - 60, Math.min(first, line)) - 1), line).join("\n"))) return true
    const names = own.map((x) => /^[\w$]+$/.exec(x.text)?.[0]).filter((x): x is string => !!x && x.length > 1)
    if (!names.length) return false
    const passed = new RegExp(`${this.helpers.source}[^\\n]*\\b(?:${[...new Set(names)].join("|").replace(/\$/g, "\\$")})\\b`)
    return lines.slice(Math.max(0, first - 1), last).some((l) => passed.test(l))
  }
  private patterns = new Map<string, string | undefined>()
  /** The URL pattern a Tornado handler class is mounted on: the string with a group just before `, FileHandler`. */
  readonly urls = new UrlTable(() => this.contents.values())
  private typed: Set<string> | undefined
  /** A form field declared as a number, a date or a choice. */
  private siteChecks = new Map<string, boolean>()
  /** `def _allowed_base(url)`, whose body looks at the host of what it is given. */
  checksSite(name: string): boolean {
    if (!SITE_CHECK.test(name)) return false
    let known = this.siteChecks.get(name)
    if (known === undefined) {
      const def = new RegExp(`^([ \\t]*)(?:async\\s+)?def\\s+${name}\\b[^\\n]*\\n((?:\\1[ \\t]+[^\\n]*\\n|[ \\t]*\\n)*)`, "m")
      const bodies = [...this.contents.values()].filter((c) => c.includes(`def ${name}`)).map((c) => def.exec(`${c}\n`)?.[2] ?? "")
      this.siteChecks.set(name, (known = bodies.length > 0 && bodies.every((b) => readsHost(b) && /\breturn\b/.test(b))))
    }
    return known
  }
  isTyped(field: string): boolean { return (this.typed ??= typedFields(this.contents.values())).has(field) }

  tornadoPattern(cls: string): string | undefined {
    if (!this.patterns.has(cls)) {
      const at = new RegExp(`,\\s*(?:\\w+\\.)*${cls}\\s*[,)]`)
      let found: string | undefined
      for (const text of this.contents.values()) {
        const m = text.includes(cls) ? at.exec(text) : null
        if (!m) continue
        found = [...text.slice(Math.max(0, m.index - 200), m.index).matchAll(/r?(["'])((?:(?!\1)[^\\\n]|\\.)*)\1/g)].map((x) => x[2]!).filter((x) => x.includes("(")).pop()
        if (found) break
      }
      this.patterns.set(cls, found)
    }
    return this.patterns.get(cls)
  }

  define(def: FnDef) {
    // Class.method is specific enough even for generic names (Student.create, self.get).
    if (def.cls && def.name) {
      const k = `${def.cls}.${def.name}`
      const l = this.fns.get(k) ?? []
      if (l.length < 2) l.push(def)
      this.fns.set(k, l)
      const m = this.methods.get(def.name) ?? []
      if (m.length < 50) m.push(def)
      this.methods.set(def.name, m)
    }
    if (!def.name || GENERIC.has(def.name) || def.name.length < 3) return
    const list = this.fns.get(def.name) ?? []
    if (list.length < 4) list.push(def)
    this.fns.set(def.name, list)
  }

  lookup(name: string): FnDef | undefined {
    const list = this.fns.get(name)
    return list && list.length <= 2 ? list[0] : undefined
  }

  /** `g.user_request.send(base_url=x)`: many methods are called send(), but one takes a `base_url`. */
  lookupByKeywords(name: string, keys: string[]): FnDef | undefined {
    const telling = keys.filter((k) => !/^(?:name|id|key|value|data|url|path|type|params|headers|timeout|user|text|args|kwargs|default|request)$/.test(k))
    if (!telling.length) return undefined
    const fit = (this.methods.get(name) ?? []).filter((d) => { const own = ((d.node.params as PyNode[]) ?? []).map((q) => String(q.name)); return keys.every((k) => own.includes(k)) })
    return fit.length === 1 ? fit[0] : undefined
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

function index(project: Project, body: Stmt[], file: string, content: string, cls?: string) {
  for (const s of body) {
    if (s.type === "FunctionDef") {
      project.define({ name: String(s.name), node: s, file, content, cls })
      index(project, (s.body as Stmt[]) ?? [], file, content)
    } else if (s.type === "ClassDef") index(project, (s.body as Stmt[]) ?? [], file, content, String(s.name))
    else if (s.type === "If" || s.type === "Try" || s.type === "With") {
      for (const k of ["body", "orelse", "final"]) if (Array.isArray(s[k])) index(project, s[k] as Stmt[], file, content, cls)
    }
  }
}

/**
 * The decorators of a route handler (Flask, FastAPI, Starlette, Sanic, Bottle, aiohttp), with the text of
 * every path: one handler often answers both `/browse` and `/browse/<path:path>`.
 */
function routeOf(fn: Stmt): { path: string } | undefined {
  const paths: string[] = []
  for (const d of (fn.decorators as Expr[]) ?? []) {
    const call = d.type === "Call" ? d : undefined
    const t = text(call ? (call.func as Expr) : d)
    if (/(?:^|\.)(?:route|get|post|put|patch|delete|api_route|websocket|api_view|action|view_config|expose)$/.test(t) && !/^(?:property|cached_property|functools|pytest|mock|patch)\b/.test(t)) {
      const a0 = ((call?.args as PyNode[]) ?? [])[0]?.value as Expr | undefined
      paths.push(a0?.type === "Str" ? String(a0.value) : "")
    }
  }
  return paths.length ? { path: paths.join(" ") } : undefined
}

/** FastAPI / Pydantic-style annotations that cannot carry text. */
const NON_TEXT_TYPE = /^(?:int|float|bool|UUID|uuid\.UUID|datetime|date|time|Decimal|conint|confloat|PositiveInt|NonNegativeInt|Literal|Enum|IntEnum|Optional\[(?:int|float|bool|UUID)\]|(?:int|float|bool|UUID)\s*\|\s*None)$/
const HTTP_LIBRARY = /\b(?:requests|httpx|aiohttp|urllib3|niquests|curl_cffi|requests_html|cloudscraper|treq|authlib)\b/
const FIRST_ARG = ["path", "path_or_file", "filename_or_fp", "file", "filepath", "statement", "sql", "query", "args", "cmd", "command", "source", "template_string"]
const INJECTED = /^(?:Depends|Security|BackgroundTasks|Request|Response|WebSocket|Session|AsyncSession|HTTPConnection|SecurityScopes|OAuth2PasswordRequestForm)\b/

function annText(n: Expr | undefined): string {
  if (!n) return ""
  if (n.type === "Name") return String(n.id)
  if (n.type === "Attribute") return text(n)
  if (n.type === "Subscript") return `${annText(n.value as Expr)}[${annText(n.index as Expr)}]`
  if (n.type === "BinOp" && n.op === "|") return `${annText(n.left as Expr)} | ${annText(n.right as Expr)}`
  if (n.type === "Const") return String(n.value)
  if (n.type === "Tuple") return ((n.elts as Expr[]) ?? []).map(annText).join(", ")
  if (n.type === "Str") return String(n.value)
  return ""
}

/** Methods of Django's class views and of its auth adapters whose result is where the browser is sent. */
const DJANGO_TARGET = /^(?:get_redirect_url|get_success_url|get_login_redirect_url|get_logout_redirect_url|get_next_page|get_default_redirect_url)$/

/** `if x: … else: …`: the branch where x holds nothing. */
function emptyWhere(test: Expr | undefined): { name: string; at: number } | undefined {
  const not = test?.type === "UnaryOp" && test.op === "not"
  const id = not ? (test!.operand as Expr) : test
  return id?.type === "Name" ? { name: String(id.id), at: not ? 0 : 1 } : undefined
}

class Ctx {
  private returns: Value = []
  /** The class whose method is being analysed: `self.helper()` resolves inside it first. */
  cls?: string
  /** Base classes of that class, as written (`BaseHTTPRequestHandler`). */
  clsBases = ""
  /** Library mode: the file serves no requests, so public functions' parameters are the inputs. */
  lib = false
  libParams = false
  /** Local names holding an object of one of the project's classes. */
  types = new Map<string, string>()
  /** `f = lambda a: …`: local functions without a name of their own. */
  private lambdas = new Map<string, Expr>()
  /** The class the method being read is written in; `cls` is the class of the object, which may be below it. */
  own?: string
  /** What `self` holds after the body ran. */
  self: Value = []
  constructor(private project: Project, private file: string, private content: string, private depth: number, private callStack: Set<object>, private route = false) {}

  private framed(n: PyNode, f: FrameworkSource): Value {
    return [{ ...this.fact(n, f.src), ...(f.segment ? { segment: true } : {}), ...(f.weak ? { weak: true } : {}), ...(f.path ? { safe: new Set<Kind>(["file"]) } : {}) }]
  }

  /** Tornado: `(r"/files/(.*)", FileHandler)` hands each group of the URL pattern to `get(self, path)`. */
  private tornadoParam(node: Stmt, p: PyNode, at: number): Value {
    if (!this.cls || at < 0 || !/^(?:get|post|put|patch|delete|head)$/.test(String(node.name)) || !/Handler\b/.test(this.clsBases) || !/\btornado\b/.test(this.content)) return []
    const name = String(p.name)
    const pattern = this.project.tornadoPattern(this.cls)
    if (pattern === undefined) return []
    const groups = pattern.match(/\((?!\?[:=!])(?:[^()\\]|\\.|\((?:[^()\\]|\\.)*\))*\)/g) ?? []
    const g = groups.find((x) => x.startsWith(`(?P<${name}>`)) ?? groups[at]
    if (!g || /^\((?:\?P<\w+>)?(?:\\[dw]|\[[\w\\-]+\])(?:[+*?]|\{[\d,]+\})*\)$/.test(g)) return []
    return [{ ...this.fact(p, `url parameter ${name}`), segment: !/\.[*+]/.test(g) }]
  }

  private step(n: PyNode | undefined, t: string): Step {
    return { line: n?.line ?? 0, text: t.length > 80 ? `${t.slice(0, 77)}…` : t, file: this.file }
  }

  private fact(n: PyNode, src: string): Fact {
    return { src, safe: new Set(), steps: [this.step(n, src)] }
  }

  /** The function being analysed, and the expression whose value is being assigned. */
  private name = ""
  private value: Expr | undefined

  /** Analyse a function body with `args` bound to its parameters; returns what it returns. */
  fn(node: Stmt, args: Value[], closure: Env, kwargs: Map<string, Value> = new Map()): Value {
    this.name = String(node.name ?? "")
    const env: Env = closure.fork()
    const params = (node.params as PyNode[]) ?? []
    const route = routeOf(node)
    // GraphQL resolvers (Graphene, Strawberry, Ariadne): arguments after `info` come from the query.
    const names = params.map((p) => String(p.name))
    const decos = ((node.decorators as Expr[]) ?? []).map((d) => text(d.type === "Call" ? (d.func as Expr) : d))
    const gql = this.depth === 0 && names.includes("info") && /^(?:resolve_\w+|mutate)$|^\w+$/.test(String(node.name)) && /\b(?:graphene|strawberry|ariadne)\b/.test(this.content) ? names.indexOf("info") : -1
    let pos = 0
    for (const p of params) {
      const name = String(p.name)
      let v: Value = []
      const own = annText(p.annotation as Expr).replace(/^Optional\[(.*)\]$/, "$1")
      this.types.set(name, own && this.project.modules.isClass(own) ? own : this.project.modules.classOfParam(node, name, this.file, this.cls) ?? "")
      // f(**body.model_dump()): only the fields the model declares, as what they are.
      const loose = () => NON_TEXT_TYPE.test(own) ? [] : (kwargs.get("**") ?? []).filter((f) => !f.model || !this.project.modules.lacks(f.model, name) && !NON_TEXT_TYPE.test(this.project.modules.fieldType(f.model, name)))
      if (p.kind === "pos") v = args[pos++] ?? kwargs.get(name) ?? loose()
      else if (p.kind === "kwonly") v = kwargs.get(name) ?? loose()
      else if (p.kind === "varargs") v = merge(...args.slice(pos))
      else if (p.kind === "kwargs") v = merge(...[...kwargs].map(([k, x]) => (k === "**" || names.includes(k) ? x : x.map((f) => under(f, k)))))
      if (!v.length && route && this.depth === 0) v = this.routeParam(node, p, route.path)
      if (!v.length && this.depth === 0) {
        const f = frameworkParam(this.name, { name, kind: String(p.kind), index: names.indexOf(name), names }, decos, this.content, this.cls, this.clsBases, this.project.urls)
        if (f && !NON_TEXT_TYPE.test(annText(p.annotation as Expr))) v = this.framed(p, f)
        else if (name === "event" && names.length === 2 && /handler$/i.test(this.name) && /queryStringParameters|pathParameters|\bevent(?:\.get\(|\[)\s*["']body["']/.test(this.content))
          v = ["queryStringParameters", "multiValueQueryStringParameters", "pathParameters", "body", "headers", "rawPath", "rawQueryString"].map((k) => ({ ...this.fact(p, `event.${k}`), field: k }))
      }
      if (!v.length && this.depth === 0 && p.kind === "pos") v = this.tornadoParam(node, p, names.indexOf(name) - 1)
      if (!v.length && this.depth === 0 && this.cls !== undefined && p.kind === "pos" && this.viewParam(node, name, p)) v = [{ ...this.fact(p, `url parameter ${name}`), segment: true }]
      if (!v.length && this.depth === 0 && !this.cls && names[0] === "request" && name !== "request" && p.kind === "pos" && !p.default && /(?:^|\/)views?(?:\/|[^/]*\.py$)/.test(this.file) && /\bdjango\b/.test(this.content) && !NON_TEXT_TYPE.test(annText(p.annotation as Expr)) && !/(?:^|_)(?:id|pk)$/.test(name))
        v = [{ ...this.fact(p, `url parameter ${name}`), segment: true }]
      if (!v.length && this.depth === 0 && isTool(node) && !/^(?:self|cls|ctx|context)$/.test(name) && !NON_TEXT_TYPE.test(annText(p.annotation as Expr))) v = [{ ...this.fact(p, `tool argument ${name}`), tool: true }]
      if (!v.length && this.libParams && libParam(p)) v = [{ ...this.fact(p, `parameter ${name}`), lib: true }]
      if (!v.length && gql >= 0 && names.indexOf(name) > gql && !NON_TEXT_TYPE.test(annText(p.annotation as Expr))) v = [this.fact(p, `graphql arg ${name}`)]
      if (p.default) v = merge(v, this.expr(p.default as Expr, env).filter(() => false))
      env.set(name, v.length ? withStep(v, this.step(p, name)) : [])
    }
    if (this.depth === 0) for (const d of (node.decorators as Expr[]) ?? []) {
      const by = d.type === "Call" ? d.func as Expr : d, def = /^(?:Name|Attribute)$/.test(by?.type) ? this.world.fn!(by) : undefined
      if (def) this.narrow(env, provedAround(def.node, node, text, def.content, def.known, d.type === "Call"))
    }
    const prev = this.route
    this.route = !!route || this.route
    if (node.type === "Lambda") this.returns = merge(this.returns, this.expr(node.body as Expr, env))
    else this.block((node.body as Stmt[]) ?? [], env)
    this.route = prev
    this.self = env.get("self") ?? []
    return this.returns
  }

  /** URL parameters of class-based views: Django/DRF `get(self, request, slug)`, Tornado and Flask `get(self, path)`. */
  private viewParam(node: Stmt, name: string, p: PyNode): boolean {
    if (!/^(?:get|post|put|patch|delete|head|options)$/.test(String(node.name)) || /^(?:self|cls|request|req|_)$/.test(name) || /(?:^|_)(?:id|pk)$/.test(name)) return false
    if (NON_TEXT_TYPE.test(annText(p.annotation as Expr))) return false
    return (/Handler\b/.test(this.clsBases) && /tornado/.test(this.content)) || (/\b(?:Resource|MethodView)\b/.test(this.clsBases) && /flask/i.test(this.content)) ||
      (/View\b|ViewSet\b/.test(this.clsBases) && String((node.params as PyNode[])[1]?.name) === "request")
  }

  /** A route handler's own parameter, filled from the URL or the body by the framework. */
  private routeParam(fn: Stmt, p: PyNode, path: string, fast = false): Value {
    const name = String(p.name)
    if (name === "self" || name === "cls" || name === "request" || name === "req") return []
    const ann = annText(p.annotation as Expr)
    const dflt = p.default as Expr | undefined
    const dfltCall = dflt?.type === "Call" ? text(dflt.func as Expr) : ""
    // FastAPI: `x = Depends(get_x)` calls get_x with its own parameters filled from the same request.
    const dep = /^(?:fastapi\.)?Depends$/.test(dfltCall) ? ((dflt!.args as PyNode[]) ?? [])[0]?.value as Expr | undefined : undefined
    if (dep?.type === "Name" && this.callStack.size < 4) {
      const known = this.project.modules.resolve(dep, this.file, undefined, this.types)
      const def = known && "fn" in known ? known.fn : undefined
      if (!def || this.callStack.has(def.node)) return []
      const c = new Ctx(this.project, def.file, def.content, this.depth + 1, new Set(this.callStack).add(def.node))
      return c.fn(def.node, ((def.node.params as PyNode[]) ?? []).map((q) => c.routeParam(def.node, q, path, true)), new EnvMap())
    }
    if (INJECTED.test(ann) || INJECTED.test(dfltCall.replace(/^\w+\./, ""))) return []
    if (NON_TEXT_TYPE.test(ann.replace(/^Annotated\[([^,\]]+).*$/, "$1").trim())) return []
    // Flask: `def view(**kwargs)` gets every part of the URL.
    if (p.kind === "kwargs" && /<(?:(?:string|path|any):)?\w+>/.test(path)) return [{ ...this.fact(p, `route **${name}`), segment: !/<path:/.test(path) }]
    // Flask: <name>, <path:name>, <string:name> are text; <int:name>, <uuid:name> are not.
    const flask = new RegExp(`<(?:(\\w+):)?${name}>`).exec(path)
    if (flask) return /^(?:int|float|uuid)$/.test(flask[1] ?? "") ? [] : [{ ...this.fact(p, `route <${name}>`), segment: flask[1] !== "path" }]
    // FastAPI: {name} path params and every other plain parameter (query, body model).
    const fa = new RegExp(`\\{${name}(:[^}]*)?\\}`).exec(path)
    if (fa) return /^:(?:int|float|uuid)$/.test(fa[1] ?? "") ? [] : [{ ...this.fact(p, `route {${name}}`), segment: fa[1] !== ":path" }]
    const isFastApi = fast || ((fn.decorators as Expr[]) ?? []).some((d) => /(?:^|\.)(?:get|post|put|patch|delete|api_route)$/.test(text(d.type === "Call" ? (d.func as Expr) : d)) && /\b(?:fastapi|APIRouter|FastAPI|ninja|litestar)\b/.test(this.content))
    if (!isFastApi) return []
    if (!ann && !dflt) return [this.fact(p, `query ${name}`)]
    if (/UploadFile/.test(ann) || /^(?:File)$/.test(dfltCall.replace(/^\w+\./, "")) && !/str/.test(ann)) return [{ ...this.fact(p, `upload ${name}`), upload: true, safe: new Set<Kind>(UPLOAD_SAFE) }]
    if (/^(?:str|Optional\[(?:str|dict|Dict|Any).*\]|(?:str|dict) \| None|Any|bytes|List\[str\]|list\[str\]|dict|Dict|Dict\[.*\]|dict\[.*\]|Annotated\[(?:str|Optional\[str\]).*)$/.test(ann) || /^(?:Query|Form|Body|Path|Header|Cookie)$/.test(dfltCall.replace(/^\w+\./, ""))) return [this.fact(p, `param ${name}`)]
    // A Pydantic body model: its str fields are client text.
    const model = ann.replace(/^(?:Optional|List|list|Annotated)\[([\w.]+).*$/, "$1").replace(/\s*\|\s*None$/, "").split(".").pop() ?? ""
    if (this.project.modules.isModel(model)) return [{ ...this.fact(p, `body ${name}`), model, safe: new Set<Kind>(this.project.modules.pinsHost(model) ? ["ssrf"] : []) }]
    if (/^[A-Z]\w*$/.test(ann) && new RegExp(`class\\s+${ann}\\s*\\(\\s*(?:BaseModel|Schema|\\w*Model|\\w*Schema)`).test(this.content)) return [this.fact(p, `body ${name}`)]
    return []
  }

  /** `for col, v in (("a", x), ("b", y))` and `for i, v in enumerate(xs)`: what each name of the target gets. False when the loop is not one of these. */
  private walkPairs(target: Expr | undefined, over: Expr | undefined, env: Env): boolean {
    while (over?.type === "Paren") over = over.value as Expr
    const names = /^(?:Tuple|List)$/.test(target?.type ?? "") ? (target!.elts as Expr[]) ?? [] : []
    if (!over || names.length < 2 || names.some((e) => e.type === "Starred")) return false
    if (over.type === "Call" && text(over.func as Expr) === "enumerate" && names.length === 2) {
      const list = ((over.args as PyNode[]) ?? [])[0]
      if (!list || list.name || list.star) return false
      this.bind(names[0], [], env)
      if (!this.walkPairs(names[1], list.value as Expr, env)) {
        this.bind(names[1], elements(this.expr(list.value as Expr, env), list.value as Expr, !/^(?:Tuple|List)$/.test(names[1]!.type)), env)
      }
      return true
    }
    if (!/^(?:Tuple|List)$/.test(over.type)) return false
    const rows = ((over.elts as Expr[]) ?? []).map((r) => { while (r.type === "Paren") r = r.value as Expr; return r })
    if (!rows.length || rows.some((r) => !/^(?:Tuple|List)$/.test(r.type) || (r.elts as Expr[]).length !== names.length || (r.elts as Expr[]).some((e) => e.type === "Starred"))) return false
    names.forEach((e, i) => this.bind(e, merge(...rows.map((r) => this.expr((r.elts as Expr[])[i]!, env))), env))
    return true
  }

  /** Names that stand for keys written in the code: `for k in ("a", "b")`, a parameter called with "a". */
  readonly said = new Map<string, string[]>()
  private keysOf(n: Expr | undefined): string[] | undefined {
    if (n?.type === "Str" && !(n.parts as Expr[])?.length) return [String(n.value)]
    return n?.type === "Name" ? this.said.get(String(n.id)) : undefined
  }
  private bind(t: Expr | undefined, v: Value, env: Env) {
    if (!t) return
    switch (t.type) {
      case "Name":
        this.said.delete(String(t.id))
        // What was known of the old one's fields says nothing about this one.
        if (this.pinned.size) this.pinned = new Set([...this.pinned].filter((k) => !k.startsWith(`${t.id}[`) && !k.startsWith(`${t.id}.`)))
        env.set(String(t.id), v.length ? withStep(v, this.step(t, String(t.id))) : []); return
      case "Tuple": case "List": {
        const elts = (t.elts as Expr[]) ?? []
        const positional = v.some((f) => f.field?.startsWith("#")) && !elts.some((e) => e.type === "Starred")
        elts.forEach((e, i) => this.bind(e, positional ? pick(v, `#${i}`) : pick(v, undefined), env))
        return
      }
      case "Starred": case "Paren": this.bind(t.value as Expr, v, env); return
      case "Attribute": case "Subscript": {
        // response.headers["Location"] = x
        if (t.type === "Subscript" && v.length && (t.index as Expr)?.type === "Str" && /^location$/i.test(String((t.index as Expr).value)) && /(?:^|\.)headers$|^(?:response|resp|res|r)$/.test(text(t.value as Expr)))
          this.sink("redirect", v, t, `headers["Location"]`)
        // Another header of the answer is not its body.
        if (t.type === "Subscript" && /(?:^|\.)(?:response|resp|res|r)\.headers$/.test(text(t.value as Expr))) return
        // Django's RedirectView goes to self.url.
        if (t.type === "Attribute" && t.attr === "url" && v.length && text(t.value as Expr) === "self" && /RedirectView/.test(this.clsBases ?? "") && this.leavesSite(this.value)) this.sink("redirect", v, t, "self.url")
        if (t.type === "Attribute" && v.length && LEFT_ON.test(text(t.value as Expr)) && !NOT_INPUT.test(String(t.attr))) this.project.left.set(text(t), merge(this.project.left.get(text(t)) ?? [], withStep(v, this.step(t, text(t)))))
        // obj.field = x / d['k'] = x: the root object now carries it (under that key for a dict).
        let root: Expr = t
        while (root.type === "Attribute" || root.type === "Subscript") root = root.value as Expr
        if (t.type === "Subscript") this.expr(t.index as Expr, env)
        if (root.type === "Name" && v.length) {
          const k = String(root.id)
          // cfg.rules['x'][k] = v: the way from the root, up to a key the client chose.
          const chain: Expr[] = []
          for (let at: Expr = t; at !== root; at = at.value as Expr) chain.unshift(at)
          let ways: string[][] = [[]]
          for (const at of chain) {
            const idx = at.index as Expr, keys = at.type === "Attribute" ? [String(at.attr)] : this.keysOf(idx)
            if (!keys && idx?.type !== "Num" && this.expr(idx, env).length) break
            // d[name] = x with a name of ours: x is a value, the names stay ours. A list has none.
            const next = keys ?? [idx?.type !== "Num" && at === chain[0] && this.isDict(k) ? "*" : "[]"]
            ways = ways.flatMap((w) => next.map((q) => [...w, q]))
          }
          const tagged = ways.flatMap((w) => v.map((f) => w.reduceRight((x, q) => (q === "[]" ? inList([x])[0]! : under(x, q)), f)))
          env.set(k, merge(env.get(k) ?? [], withStep(tagged, this.step(t, text(t)))))
        }
        return
      }
    }
  }

  private block(stmts: Stmt[], env: Env) {
    for (const s of stmts ?? []) this.stmt(s, env)
  }

  /** Members of a request (`body.kind`) a condition around or above has pinned. */
  private pinned = new Set<string>()
  /** `m = SITE.match(url)`, by the name it was given: `if not m` asks what the match asked. */
  private readonly matches = new Map<string, Expr>()
  private matched(test: Expr): Expr {
    if (test?.type === "Name") return this.matches.get(String(test.id)) ?? test
    if (test?.type === "UnaryOp" || test?.type === "Paren") { const k = test.type === "Paren" ? "value" : "operand"; return { ...test, [k]: this.matched(test[k] as Expr) } }
    if (test?.type === "BoolOp") return { ...test, values: ((test.values as Expr[]) ?? []).map((v) => this.matched(v)) }
    if (test?.type === "Compare" && /^is(?: not)?$/.test((test.ops as string[])[0] ?? "") && (test.left as Expr)?.type === "Name" && (test.comparators as Expr[])[0]?.value === "None" && this.matches.has(String((test.left as Expr).id))) {
      const m = this.matches.get(String((test.left as Expr).id))!
      return (test.ops as string[])[0] === "is not" ? m : { type: "UnaryOp", line: test.line, op: "not", operand: m }
    }
    return test
  }
  private pins(test: Expr, env: Env): Pins {
    return pinsOf(this.matched(test), text, this.content, (e) => env.has(String(e.id)) && !env.get(String(e.id))?.length, (name) => this.project.checksSite(name), this.world)
  }
  private readonly world: Known = this.project.knownIn("", (e) => this.project.modules.resolve(e, this.file, this.cls, this.types)?.fn)
  /** After `check_name(name)` that raises for anything else, `name` is what it wants. */
  private asserted(call: Expr, env: Env) {
    const func = call.func as Expr
    if (!/^(?:Name|Attribute)$/.test(func?.type) || !((call.args as PyNode[]) ?? []).some((a) => env.get(text((a.value ?? a) as Expr))?.length)) return
    const def = this.world.fn!(func)
    if (!def || !/\braise\b/.test(def.content)) return
    let passes = this.project.passes.get(def.node)
    if (!passes) this.project.passes.set(def.node, (passes = provedBy(def.node, text, def.content, def.known).passes))
    if (passes.length) this.narrow(env, handBack(def.node, call, passes, (e) => (e?.type === "Name" ? [text(e)] : [])))
  }
  private narrow(env: Env, names: string[]) {
    for (const n of names) if (n.startsWith("path:")) { const v = env.get(n.slice(5)); if (v?.length) env.set(n.slice(5), makeSafe(v, ["file"])) }
    names = names.filter((n) => !n.startsWith("path:"))
    // data["kind"] is one of ours, the rest of `data` is not.
    for (const n of names) {
      const [, of, key] = /^(\w+)\["(\w+)"\]$/.exec(n) ?? [], v = of && env.get(of)
      if (v) env.set(of, v.filter((f) => f.field !== key).map((f) => (f.field === undefined && !f.known?.includes(key!) ? { ...f, known: [...f.known ?? [], key!] } : f)))
    }
    if (names.length) narrow(env, names, this.pinned, (v) => makeSafe(v, ["ssrf", "redirect"]))
  }

  /** An expression evaluated where a condition holds. */
  private where(n: Expr, env: Env, names: string[]): Value {
    if (!names.length) return this.expr(n, env)
    const before = this.pinned, e = env.fork()
    this.pinned = new Set(before)
    this.narrow(e, names)
    const v = this.expr(n, e)
    this.pinned = before
    return v
  }

  private branch(blocks: Stmt[][], env: Env, pins: Pins = NOTHING, empty?: { name: string; at: number }) {
    const outs: Env[] = []
    const before = this.pinned, kept: Set<string>[] = []
    for (const [i, b] of blocks.entries()) {
      // `if x not in KNOWN: continue`: the rest of the loop body sees only known ones.
      const skips = (pins.yes.length || pins.no.length) && /^(?:Continue|Break)$/.test(b?.at(-1)?.type ?? "")
      const e = env.fork()
      this.pinned = new Set(before)
      this.narrow(e, i ? pins.no : pins.yes)
      if (empty?.at === i) e.set(empty.name, [])
      this.block(b, e)
      if (skips) continue
      if (!leaves(b)) kept.push(this.pinned)
      // `if bad: return`: what happened inside never reaches the code below.
      if (!leaves(b)) outs.push(e)
    }
    this.pinned = kept.length ? common(kept) : before
    if (outs.length) env.adopt(EnvMap.join(outs, merge))
  }

  private stmt(s: Stmt | undefined, env: Env) {
    if (!s || !this.project.spend()) return
    switch (s.type) {
      case "ExprStmt": this.expr(s.value as Expr, env); if ((s.value as Expr)?.type === "Call") this.asserted(s.value as Expr, env); return
      case "Assign": {
        const v = this.expr(s.value as Expr, env)
        const made = this.project.modules.classOf(s.value as Expr, this.file, this.cls, this.types)
        this.value = s.value as Expr
        for (const t of (s.targets as Expr[]) ?? []) {
          this.bind(t, v, env)
          if (t.type === "Name") { if ((s.value as Expr)?.type === "Lambda") this.lambdas.set(String(t.id), s.value as Expr); else this.lambdas.delete(String(t.id)) }
          if (t.type === "Name") { if ((s.value as Expr)?.type === "Call" && /(?:^|\.)(?:match|fullmatch|search)$/.test(text((s.value as Expr).func as Expr))) this.matches.set(String(t.id), s.value as Expr); else this.matches.delete(String(t.id)) }
          if (t.type === "Name") { this.types.set(String(t.id), made ?? "") }
        }
        return
      }
      case "AugAssign": {
        const v = this.expr(s.value as Expr, env)
        const cur = this.expr(s.target as Expr, env)
        this.bind(s.target as Expr, s.op === "+" || s.op === "%" || s.op === "|" ? merge(cur, v) : cur, env)
        return
      }
      case "Return": if (s.value) this.returns = merge(this.returns, this.ret(s.value as Expr, env)); return
      case "If": this.expr(s.test as Expr, env); this.branch([(s.body as Stmt[]) ?? [], (s.orelse as Stmt[]) ?? []], env, this.pins(s.test as Expr, env), emptyWhere(s.test as Expr)); return
      case "While": this.expr(s.test as Expr, env); this.block((s.body as Stmt[]) ?? [], env); this.block((s.orelse as Stmt[]) ?? [], env); return
      case "For": {
        // `async for message in websocket:`
        const it = s.iter && (s.iter as Expr).type === "Name" && /^(?:ws|websocket|conn|connection|client|socket|sock)$/.test(String((s.iter as Expr).id)) && /^(?:from|import)\s+websockets\b/m.test(this.content) && /\bserve\(/.test(this.content)
          ? [this.fact(s, `message from ${String((s.iter as Expr).id)}`)] : elements(this.expr(s.iter as Expr, env), s.iter as Expr)
        // `for name, val in zip(NAMES, values)`: each variable walks its own list.
        const over = s.iter as Expr | undefined, target = s.target as Expr | undefined
        const lists = over?.type === "Call" && /^(?:itertools\.)?zip(?:_longest)?$/.test(text(over.func as Expr)) ? ((over.args as PyNode[]) ?? []).filter((a) => !a.name) : []
        const names = /^(?:Tuple|List)$/.test(target?.type ?? "") ? (target!.elts as Expr[]) ?? [] : []
        if (this.walkPairs(target, over, env)) { /* each name has its own column */ }
        else if (lists.length > 1 && lists.length === names.length && !lists.some((a) => a.star) && !names.some((e) => e.type === "Starred"))
          names.forEach((e, i) => this.bind(e, elements(this.expr(lists[i]!.value as Expr, env), lists[i]!.value as Expr), env))
        else this.bind(target, it, env)
        const words = /^(?:Tuple|List|Set)$/.test(over?.type ?? "") ? (over!.elts as Expr[]) : []
        if (target?.type === "Name" && words.length && words.length <= 12 && words.every((w) => w.type === "Str" && !(w.parts as Expr[])?.length)) this.said.set(String(target.id), words.map((w) => String(w.value)))
        this.block((s.body as Stmt[]) ?? [], env)
        this.block((s.orelse as Stmt[]) ?? [], env)
        return
      }
      case "Try": {
        // A handler starts from anywhere in the body, and its own assignments do not undo those of the body that went through.
        const before = env.fork()
        const body = [...((s.body as Stmt[]) ?? []), ...((s.orelse as Stmt[]) ?? [])]
        const through = env.fork()
        const outer = this.thrown
        this.thrown = []
        this.block(body, through)
        let inside = this.thrown
        this.thrown = outer
        const outs: Env[] = leaves(body) ? [] : [through]
        const at = EnvMap.join([before, through], merge)
        for (const h of (s.handlers as PyNode[]) ?? []) {
          const e = at.fork()
          const types = h.etype ? text(h.etype as Expr).replace(/[()\s]/g, "").split(",").map((t) => t.split(".").pop()!) : []
          const fits = (f: Fact) => !types.length || !f.exc || types.some((t) => t === f.exc || /^(?:Base)?Exception$/.test(t))
          const got = inside.filter(fits)
          inside = inside.filter((f) => !fits(f))
          if (h.name) e.set(String(h.name), got.map((f) => ({ ...f, exc: undefined })))
          this.block((h.body as Stmt[]) ?? [], e)
          if (!leaves((h.body as Stmt[]) ?? [])) outs.push(e)
        }
        if (inside.length) this.thrown = merge(this.thrown, inside)
        env.adopt(outs.length ? EnvMap.join(outs, merge) : at)
        this.block((s.final as Stmt[]) ?? [], env)
        return
      }
      case "With":
        for (const it of (s.items as PyNode[]) ?? []) {
          const v = this.expr(it.expr as Expr, env)
          if (it.as) this.bind(it.as as Expr, v, env)
          if ((it.as as Expr)?.type === "Name") this.types.set(String((it.as as Expr).id), this.typeOf(it.expr as Expr) ?? "")
        }
        this.block((s.body as Stmt[]) ?? [], env)
        return
      case "Match": {
        this.expr(s.subject as Expr, env)
        this.branch((s.cases as Stmt[][]) ?? [], env)
        return
      }
      case "FunctionDef": this.closure(s, env, [], undefined, undefined, true); return
      case "ClassDef":
        for (const m of (s.body as Stmt[]) ?? []) {
          if (m.type === "FunctionDef") this.closure(m, env, [], String(s.name), ((s.bases as PyNode[]) ?? []).map((b) => text(b.value as Expr)).join(","), true)
          else if (m.type !== "ClassDef") this.stmt(m, env)
        }
        return
      case "Raise": {
        const e = s.exc as Expr | undefined
        if (!e) { return }
        let v = this.expr(e, env)
        if (e.type === "Call") {
          const type = text(e.func as Expr).split(".").pop()!
          // HTTP errors of the frameworks answer in JSON or escape their text.
          if (/^(?:HTTPException|APIException|Http404|HTTPError|ValidationError|abort)$/.test(type)) return
          if (!v.length) v = merge(...((e.args as PyNode[]) ?? []).map((a) => this.expr((a.value ?? a) as Expr, env)))
          v = v.map((f) => ({ ...f, exc: type }))
        }
        if (v.length) this.thrown = merge(this.thrown, withStep(v.map((f) => ({ ...f, field: undefined })), this.step(s, "raise")))
        return
      }
      case "Assert": this.expr(s.test as Expr, env); this.narrow(env, this.pins(s.test as Expr, env).yes); return
    }
  }

  /** What a route returns is the response body: an HTML string built from input is reflected XSS. */
  private ret(e: Expr, env: Env): Value {
    const v = this.expr(e, env)
    // Django's class views redirect to what these methods return.
    if (v.length && this.cls && DJANGO_TARGET.test(this.name) && /\bdjango\b|View\b/.test(this.content) && this.leavesSite(e)) this.sink("redirect", v, e, `return from ${this.name}()`)
    if (this.route && this.depth === 0 && v.length) {
      if (/<[a-zA-Z!/][^>]*>/.test(literalAll(e))) this.sink("xss", v, e, "return html")
      // Flask and Bottle send a returned string as text/html.
      else if (/\b(?:flask|bottle)\b/i.test(this.content) && !/mimetype|content[_-]type|jsonify\(/i.test(linesOf(this.content).slice(Math.max(0, e.line - 6), e.line + 2).join("\n")))
        this.sink("xss", v.filter((f) => (f.html || f.str) && (f.field === undefined || f.field === "#0")), e, "return text")
    }
    return v
  }

  private closure(fn: Stmt, env: Env, args: Value[] = [], cls?: string, bases?: string, defined = false): Value {
    if (this.depth >= MAX_DEPTH || this.callStack.has(fn)) return []
    const stack = new Set(this.callStack).add(fn)
    // Nested defs and methods keep the depth of a root when they are handlers (`def create_app(): @app.route …`, class views).
    const root = (routeOf(fn) || cls || isTool(fn) || isFramed(((fn.decorators as Expr[]) ?? []).map((d) => text(d.type === "Call" ? (d.func as Expr) : d)), this.content) || this.callStack.size === 0) && !args.length
    const c = new Ctx(this.project, this.file, this.content, root ? 0 : this.depth + 1, stack, root ? false : this.route)
    c.types = new Map(this.types)
    c.lambdas = new Map(this.lambdas)
    c.cls = cls ?? this.cls
    c.clsBases = bases ?? this.clsBases
    c.lib = this.lib
    c.libParams = this.lib && defined && !args.length && isPublic(String(fn.name)) && (!cls || isPublic(cls))
    // @app.errorhandler(…) def broken(e): what the views raised.
    const handles = !args.length && this.project.thrown.length > 0 && ((fn.decorators as Expr[]) ?? []).some((d) => /\b(?:app_)?errorhandler\(|\bexception_handler\(/.test(text(d)))
    if (handles) c.route = true
    const out = c.fn(fn, handles ? (((fn.params as unknown[]) ?? []).length > 1 ? [[], this.project.thrown] : [this.project.thrown]) : args, env)
    if (c.thrown.length && this.project.thrown.length < 40) this.project.thrown = merge(this.project.thrown, c.thrown)
    return out
  }

  /** The text of exceptions that leave the code being read. */
  thrown: Value = []

  private source(n: Expr): Value {
    const t = text(n)
    // request.args, request.form['x'] (via Subscript), self.request.GET, request.META
    if (n.type === "Attribute") {
      const recv = text(n.value as Expr)
      const attr = String(n.attr)
      if (REQ_NAME.test(recv) && REQ_MEMBER.test(attr) && (this.looksLikeRequest(recv) || recv === "request" && REQ_ONLY.test(attr) && /\bdef\s+\w+\s*\([^)]*\brequest\b/.test(this.content))) {
        // `r.` and `req.` are short names: need the attribute to be a request-only one.
        if (/^(?:r)$/.test(recv) && !/^(?:args|form|GET|POST|FILES|COOKIES|META|query_params|match_info)$/.test(attr)) return []
        // The request's own URL: sending the user back to it, or fetching it, stays on our site.
        // Except Tornado, which keeps `//evil.com/` as the path: redirecting to `path + "/"` opens that site.
        if (/^(?:path|uri)$/.test(attr) && recv === "self.request" && /\btornado\b/.test(this.content)) return [{ ...this.fact(n, t), ownPath: true, safe: new Set<Kind>(["sql", "cmd", "deser", "file", "ssrf", "xss"]) }]
        if (/^(?:path|url|full_path|path_info|get_full_path)$/.test(attr)) return [{ ...this.fact(n, t), safe: new Set<Kind>(["sql", "cmd", "deser", "file", "redirect", "ssrf"]) }]
        if (attr === "files" || attr === "FILES") return [{ ...this.fact(n, t), upload: true, safe: new Set<Kind>(UPLOAD_SAFE) }]
        return [this.fact(n, t)]
      }
      if (this.project.left.size && LEFT_ON.test(recv) && this.project.left.has(t)) return withStep(this.project.left.get(t)!, this.step(n, t))
      const m = memberSource(recv, attr, this.content, this.clsBases)
      if (m) return this.framed(n, m)
      // http.server handlers: the request line, headers and body.
      if (recv === "self" && /^(?:path|headers|rfile|requestline)$/.test(attr) && /HTTPRequestHandler|RequestHandler\b|Handler$/.test(this.clsBases) &&
        // class FileSessionHandler(SessionHandler): self.path = conf['path'] — its own field.
        (/RequestHandler\b/.test(this.clsBases) || !new RegExp(`\\bself\\.${attr}\\s*=(?!=)`).test(this.content))) return [this.fact(n, t)]
    }
    return []
  }

  /** `form.cleaned_data["count"]` of an IntegerField is a number; `self.kwargs["pk"]` a key, or what the URL table says. */
  private keyed(v: Value, key: Expr | undefined): Value {
    if (key?.type !== "Str") return v
    const k = String(key.value)
    return v.filter((f) => !(/\.(?:cleaned|validated)_data$/.test(f.src) && f.steps.length <= 2 && this.project.isTyped(k)) &&
      !(f.src === "self.kwargs" && f.steps.length <= 2 && (/(?:^|_)(?:id|pk|slug)$/.test(k) || /^(?:int|float|uuid|slug)$/.test(this.project.urls.converter(this.cls ?? "", k) ?? ""))))
      .map((f) => (f.src === "self.kwargs" && this.project.urls.converter(this.cls ?? "", k) === "path" ? { ...f, segment: false } : f))
  }

  /** web2py runs `applications/<app>/controllers/*.py` with `request`, `redirect` and `db` already in scope: no import names the framework. */
  private isWeb2py(): boolean {
    return /(?:^|\/)(?:controllers|models)\/[^/]+\.py$/.test(this.file) && /\brequest\.(?:vars|get_vars|post_vars|args|folder)\b/.test(this.content) && !/^\s*(?:from|import)\s[^\n]*\brequest\b/m.test(this.content)
  }

  /** A Tornado handler: the framework is named here, or the base class lives in another file of the project. */
  private isTornado(): boolean {
    return /\btornado\b/i.test(this.content) || /(?:^|[,.\w])\w*Handler\b/.test(this.clsBases) && !/HTTPRequestHandler|StreamRequestHandler|BaseRequestHandler/.test(this.clsBases)
  }

  /** `request` is the web request: imported from a framework, or a view's first parameter. */
  private looksLikeRequest(recv: string): boolean {
    if (recv === "self.request") return /\b(?:tornado|django|rest_framework|View|Handler)\b/.test(this.content)
    if (recv === "request" && this.isWeb2py()) return true
    return /\b(?:flask|werkzeug|django|rest_framework|fastapi|starlette|bottle|aiohttp|sanic|tornado|falcon|quart|pyramid|litestar|gluon|robyn|blacksheep|cherrypy|ninja|frappe|odoo|functions_framework|web\.Request|HttpRequest)\b/.test(this.content)
  }

  expr(n: Expr | undefined, env: Env): Value {
    if (!n || !this.project.spend()) return []
    switch (n.type) {
      case "Name": return env.get(String(n.id)) ?? []
      case "Attribute": {
        if (this.pinned.size && this.pinned.has(text(n))) return []
        const src = this.source(n)
        if (src.length) return src
        const attr = String(n.attr)
        const held = this.expr(n.value as Expr, env)
        const made = this.property(n, held)
        if (made) return made
        const obj = held.flatMap((f) => {
          if (!f.model || f.field !== undefined) return [f]
          const type = this.project.modules.fieldType(f.model, attr)
          return NON_TEXT_TYPE.test(type) || /^(?:Optional\[)?Literal\[/.test(type) ? [] : [{ ...f, model: this.project.modules.isModel(type) ? type : undefined }]
        })
        if (!obj.length) return []
        if (/^(?:validated_data|cleaned_data|initial_data)$/.test(attr)) return withStep(pick(obj, undefined), this.step(n, `.${attr}`))
        if (/^(?:__len__|__class__|__name__|size|status_code|ok|id|pk|is_authenticated|is_staff|is_superuser|count|length|content_type|headers|mimetype)$/.test(attr)) return []
        // request.files['f'].filename / UploadFile.filename: the client's chosen name, now a full source.
        if (attr === "filename" && obj.some((f) => f.upload)) return withStep(obj.map((f) => (f.upload ? { ...f, upload: false, safe: new Set<Kind>() } : f)), this.step(n, text(n)))
        // Path(x).suffix / .name / .stem: one path component, no separator in it.
        if (NAME_PART.test(attr) && !obj.some((f) => f.field === attr)) return withStep(makeSafe(pick(obj, attr), ["file"]), this.step(n, `.${attr}`))
        return pick(obj, attr)
      }
      case "Subscript": {
        const idx = n.index as Expr
        this.expr(idx, env)
        if (this.pinned.size && idx?.type === "Str" && this.pinned.has(text(n))) return []
        const obj = this.keyed(this.expr(n.value as Expr, env), idx)
        if (idx?.type === "Slice") return obj
        if (idx?.type === "Num" && /^\d+$/.test(String(idx.value)) && obj.some((f) => f.field?.startsWith("#"))) return pick(obj, `#${idx.value}`)
        const keys = this.keysOf(idx)
        return keys ? merge(...keys.map((k) => pick(obj, k))) : some(obj)
      }
      case "Str": {
        const parts = (n.parts as Expr[]) ?? []
        if (!parts.length) return []
        // A hole glued after other text in the same path component (f"{uid}_{name}") cannot start a `..`:
        // the joined component does not exist as a directory.
        const lits = String(n.value).split("{}")
        let hostOpen = true
        const vals = parts.map((p, i) => {
          const before = lits[i] ?? ""
          let v = quoted(this.expr(p, env), before)
          if (before && !/[/\\]$/.test(before)) v = makeSafe(v, ["file"])
          // Only a hole with nothing but a scheme before it picks the host (f"{base}/{id}", f"https://x/{q}" do not).
          const lead = lits.slice(0, i + 1).join("")
          if (!hostOpen || !(lead === "" || SCHEME_ONLY.test(lead))) v = after(makeSafe(v, ["ssrf"]), lits.slice(0, i + 1).join("\0"), true)
          else if (v.length) hostOpen = false
          // f"{base}{path}": our own base comes first; f"{scheme}://{host}" leaves the host open.
          else if (i === 0 && !lead) hostOpen = /^:?\/\//.test(lits[1] ?? "")
          else if (i > 0 || lead) hostOpen = SCHEME_ONLY.test(lead) || lead === ""
          return v
        })
        return pasted(withStep(pick(merge(...vals), undefined), this.step(n, 'f"…{}"')), String(n.value))
      }
      case "BinOp": {
        const l = this.expr(n.left as Expr, env)
        const r = n.op === "+" ? quoted(this.expr(n.right as Expr, env), shape(n.left as Expr)) : this.expr(n.right as Expr, env)
        if (n.op === "+") {
          // "https://api.x.com/" + q, base_url + "/" + q: the right side comes after the host.
          const leftLead = literalAll(n.left as Expr)
          const leftFixed = (n.left as Expr).type === "Str" ? !SCHEME_ONLY.test(leftLead) && leftLead !== "" : !l.length || l.every((f) => f.safe.has("ssrf"))
          return pasted(merge(l, after(leftFixed ? makeSafe(r, ["ssrf"]) : r, shape(n.left as Expr), leftFixed)), `${leftLead} ${literalAll(n.right as Expr)}`)
        }
        if (n.op === "%") {
          const known = l.length ? n.left as Expr : this.known(n.left as Expr, n.line)
          if (known !== n.left) n = { ...n, left: known }
          // Markup('<b>%s</b>') % x escapes x.
          if (/(?:^|\.)Markup\(\)$/.test(text(n.left as Expr))) return merge(l, makeSafe(pick(r, undefined), ["xss"]))
          // "… %s …" % x pastes x; a number format (%d) does not carry text.
          const lit = literalAll(n.left as Expr)
          if (lit && !/%(?:\([^)]*\))?[-#0 +]*\d*(?:\.\d+)?[sr]/.test(lit)) return []
          const rt = n.right as Expr
          const whole = (n.left as Expr).type === "Str" && !((n.left as Expr).parts as Expr[])?.length && (!/^(?:Name|Attribute|Call|Starred)$/.test(String(rt.type)) || /^(?:locals|vars)\(\)$/.test(text(rt))) || !r.some((f) => f.field?.startsWith("#")) && rt.type === "Name" && (lit.match(/%[^%]/g) ?? []).length === 1
          if (whole && !l.length) return pasted(withStep(this.fill(lit, /%%|%(?:\((\w+)\))?[-#0 +]*[\d.*]*[a-zA-Z]/g, (name, i) => pick(rt.type === "Tuple" || rt.type === "Dict" || rt.type === "Call" ? r.filter((f) => f.field === undefined || f.field === (name || `#${i}`)) : r, undefined)), this.step(n, "% format")), lit)
          return pasted(withStep(pick(merge(l, r), undefined), this.step(n, "% format")), lit)
        }
        if (n.op === "/" && l.length) return l // Path(a) / b
        if (n.op === "/" && r.length && /Path|path|DIR|dir|root|ROOT|base|BASE/.test(text(n.left as Expr))) return withStep(r, this.step(n, "Path /"))
        if (n.op === "|") return merge(l, r)
        return []
      }
      case "BoolOp": return merge(...((n.values as Expr[]) ?? []).map((v) => this.expr(v, env)))
      case "IfExp": {
        this.expr(n.test as Expr, env)
        const p = this.pins(n.test as Expr, env)
        return merge(this.where(n.body as Expr, env, p.yes), this.where(n.orelse as Expr, env, p.no))
      }
      case "Compare": this.expr(n.left as Expr, env); for (const c of (n.comparators as Expr[]) ?? []) this.expr(c, env); return []
      case "UnaryOp": this.expr(n.operand as Expr, env); return []
      case "Paren": case "Await": case "Starred": return this.expr(n.value as Expr, env)
      case "NamedExpr": {
        const v = this.expr(n.value as Expr, env)
        this.bind(n.target as Expr, v, env)
        return v
      }
      // A tuple keeps its positions (`return where, params` → `where, params = f()`); lists and sets mix.
      case "Tuple": return merge(...((n.elts as Expr[]) ?? []).map((e, i) => this.expr(e, env).map((f) => under(f, `#${i}`))))
      case "List": case "Set": return merge(...((n.elts as Expr[]) ?? []).map((e) => (e.type === "Starred" ? this.expr(e, env) : inList(this.expr(e, env)))))
      case "Dict": {
        const out: Value[] = []
        const keys = (n.keys as (Expr | undefined)[]) ?? []
        for (const [i, v] of ((n.values as Expr[]) ?? []).entries()) {
          const val = this.expr(v, env)
          const k = keys[i]
          if (k) this.expr(k, env)
          out.push(k?.type === "Str" && !(k.parts as Expr[])?.length ? val.map((f) => under(f, String(k.value))) : val)
        }
        return merge(...out)
      }
      case "ListComp": case "SetComp": case "GeneratorExp": case "DictComp": {
        const inner: Env = env.fork(), before = this.pinned
        this.pinned = new Set(before)
        for (const g of (n.gens as PyNode[]) ?? []) {
          const from = this.expr(g.iter as Expr, inner)
          if (!this.walkPairs(g.target as Expr, g.iter as Expr, inner)) this.bind(g.target as Expr, elements(from, g.iter as Expr, !/^(?:Tuple|List)$/.test((g.target as Expr).type) && !from.some((f) => f.field?.startsWith("#"))), inner)
          // {k: v for k, v in body.items() if k in ALLOWED}: what is kept passed the condition.
          for (const c of (g.ifs as Expr[]) ?? []) { this.expr(c, inner); this.narrow(inner, this.pins(c, env).yes) }
        }
        const elt = this.expr(n.elt as Expr, inner), val = n.value ? this.expr(n.value as Expr, inner) : []
        this.pinned = before
        // Keys that carry nothing: the values sit under keys of ours.
        return n.type === "DictComp" ? merge(elt, elt.length ? val : val.map((f) => under(f, "*"))) : inList(elt)
      }
      case "Lambda": return []
      case "Call": return this.call(n, env)
      // A generator hands out what it yields; `x = yield` gets what the caller sends, which nobody does.
      case "Yield": {
        const v = n.value ? this.expr(n.value as Expr, env) : []
        this.returns = merge(this.returns, v)
        return v
      }
      default: return []
    }
  }

  /** One of the project's functions with these arguments; the same input is analysed once.
   * `obj` is told what the object holds afterwards. */
  private invoke(def: FnDef, args: Value[], kwVals: Map<string, Value>, line: Step, on?: string, obj?: { self: Value }, said: [string, string][] = []): Value {
    if (this.depth >= MAX_DEPTH || this.callStack.has(def.node)) return []
    const sig = (a: Value) => a.map((f) => `${f.src}@${f.steps[0]?.file}:${f.steps[0]?.line}/${f.field ?? ""}.${f.deep ?? ""}/${[...f.safe].sort().join("+")}/${f.str ? 1 : 0}${f.html ? 1 : 0}${f.upload ? 1 : 0}${f.doubt ? "?" : ""}`).join(",")
    const key = `${args.map(sig).join("|")}#${[...kwVals].map(([k, v]) => `${k}=${sig(v)}`).join("|")}~${on ?? ""}${said.map((x) => `~${x.join("=")}`).join("")}`
    const seen = this.project.memo.get(def.node) ?? new Map<string, { ret: Value; self: Value; thrown?: Value }>()
    this.project.memo.set(def.node, seen)
    const hit = seen.get(key)
    if (hit) {
      if (obj) obj.self = hit.self
      if (hit.thrown?.length) this.thrown = merge(this.thrown, withStep(hit.thrown, line))
      return hit.ret
    }
    seen.set(key, { ret: [], self: [] })
    const c = new Ctx(this.project, def.file, def.content, this.depth + 1, new Set(this.callStack).add(def.node))
    // A method inherited by the object's class: `self.other()` starts from that class.
    c.cls = on ?? def.cls
    c.own = def.cls
    for (const [k, word] of said) c.said.set(k, [word])
    const ret = c.fn(def.node, args.map((a) => withStep(a, line)), new EnvMap(), new Map([...kwVals].map(([k, v]) => [k, withStep(v, line)])))
    seen.set(key, { ret, self: c.self, thrown: c.thrown })
    if (c.thrown.length) this.thrown = merge(this.thrown, withStep(c.thrown, line))
    if (obj) obj.self = c.self
    return ret
  }

  /** Parameters a function reads a key by, with the word this call gives them: `pick("name", data)`. */
  private wordsFor(def: FnDef, skip: number, args: PyNode[]): [string, string][] {
    if (args.some((a) => a.star)) return []
    const names = ((def.node.params as PyNode[]) ?? []).map((q) => String(q.name)), pos = args.filter((a) => !a.name)
    return names.flatMap((name, i): [string, string][] => {
      const a = (args.find((x) => x.name === name) ?? pos[i - skip])?.value as Expr | undefined
      return i >= skip && a?.type === "Str" && !(a.parts as Expr[])?.length && String(a.value).length < 60 && mentions(def.content, `(?:\\[\\s*|\\.get\\(\\s*)${name}\\s*[\\],)]`) ? [[name, String(a.value)]] : []
    })
  }

  /** The object a method ran on now also holds what the method stored in it. */
  private keep(name: string, held: Value, after: Value, line: Step, env: Env) {
    const had = new Set(held.map((f) => `${f.src}|${f.field ?? ""}|${f.deep ?? ""}`))
    const added = after.filter((f) => f.field !== undefined && !had.has(`${f.src}|${f.field}|${f.deep ?? ""}`))
    if (added.length) env.set(name, merge(env.get(name) ?? [], withStep(added, line)))
  }

  /** The project class of the object an expression stands for. */
  private typeOf(n: Expr | undefined): string | undefined {
    return n ? this.project.modules.classOf(n, this.file, this.cls, this.types) : undefined
  }

  /** `obj.name` where the class computes `name` in a @property. */
  private property(n: Expr, held: Value): Value | undefined {
    const of = n.value as Expr
    const self = of.type === "Name" && of.id === "self"
    if (!self && !this.typeOf(of)) return undefined
    const m = this.project.modules.resolve(n, this.file, this.cls, this.types)
    if (!m?.fn?.cls || !((m.fn.node.decorators as Expr[]) ?? []).some((d) => /(?:^|[._])(?:cached_)?property$/.test(text(d)))) return undefined
    if (!held.length && !this.project.modules.readsRequest(m.fn)) return undefined
    const line = this.step(n, text(n))
    return withStep(this.invoke(m.fn, [held], new Map(), line, m.on), line)
  }

  /** `parts = []`, `opts = {}`, `q = dict(…)` in this file: a plain container, not an object with a method of that name. */
  private isDict(name: string): boolean {
    return mentions(this.content, `\\b${name}\\s*(?::[^=\\n]+)?=\\s*(?:\\{\\s*\\}|(?:dict|defaultdict|OrderedDict)\\()`)
  }

  /** `for sql, params in parts:` and never `parts[0]`: a list of tuples, each place with its own kind of thing. */
  private ofTuples(name: string): boolean {
    // filters: list[tuple[str, object]] = []
    if (mentions(this.content, `\\b${name}\\s*:\\s*[Ll]ist\\[\\s*[Tt]uple\\[`)) return true
    return mentions(this.content, `\\bfor\\s+\\(?\\w+\\s*,[^:\\n\\[\\]]*\\bin\\s+${name}\\b(?!\\s*[.\\[(])`) && !mentions(this.content, `\\b${name}\\s*\\[`)
  }

  private isContainer(name: string): boolean {
    return new RegExp(`\\b${name}\\s*(?::[^=\\n]+)?=\\s*(?:\\[|\\{|(?:dict|list|set|deque|defaultdict|OrderedDict|Queue)\\()`).test(this.content)
  }

  /** The call a wrapper makes for us: `asyncio.to_thread(f, x)`, `pool.submit(f, x)`, `partial(f, x)`, `Thread(target=f, args=(x,))`, `task.delay(x)`. */
  private wrapped(n: Expr): Expr | undefined {
    const func = n.func as Expr
    const nodes = (n.args as PyNode[]) ?? []
    const name = func?.type === "Attribute" ? String(func.attr) : text(func)
    const at = /^(?:to_thread|run_in_threadpool|run_sync|partial|submit|add_task|sync_to_async|call_soon|call_soon_threadsafe)$/.test(name) ? 0 : name === "run_in_executor" ? 1 : -1
    const isFn = (e: Expr | undefined) => e?.type === "Name" || e?.type === "Attribute"
    if (at >= 0) {
      const f = nodes[at]
      if (!f || f.name || f.star || nodes.length < at + 2 || !isFn(f.value as Expr)) return undefined
      return { type: "Call", line: n.line, func: f.value as Expr, args: nodes.slice(at + 1) }
    }
    if (/^(?:Thread|Process|Timer)$/.test(name)) {
      const f = nodes.find((a) => a.name === "target")?.value as Expr | undefined
      const list = nodes.find((a) => a.name === "args")?.value as Expr | undefined
      if (!isFn(f) || !list || !/^(?:Tuple|List)$/.test(list.type)) return undefined
      return { type: "Call", line: n.line, func: f, args: ((list.elts as Expr[]) ?? []).map((value) => ({ type: "Arg", line: n.line, value })) }
    }
    if (name === "delay" && nodes.length && isFn(func.value as Expr)) return { type: "Call", line: n.line, func: func.value as Expr, args: nodes }
    return undefined
  }

  /** `@app.task(bind=True) def job(self, url)`: Celery passes `self`, the caller starts at `url`. */
  private taskBound(def: { node: Stmt }): boolean {
    return ((def.node.decorators as Expr[]) ?? []).some((d) => d.type === "Call" && ((d.args as PyNode[]) ?? []).some((a) => a.name === "bind" && annText(a.value as Expr) === "True"))
  }

  private call(n: Expr, env: Env): Value {
    const inner = this.wrapped(n)
    if (inner) return this.call(inner, env)
    const func = n.func as Expr
    const argNodes = ((n.args as PyNode[]) ?? [])
    const pos = argNodes.filter((a) => !a.name && !a.star).map((a) => a.value as Expr)
    const kw = new Map<string, Expr>()
    for (const a of argNodes) if (a.name) kw.set(String(a.name), a.value as Expr)
    const args = pos.map((a) => (a.type === "Lambda" ? [] : this.expr(a, env)))
    // locals(): every variable of the function, by name.
    if (func.type === "Name" && /^(?:locals|vars)$/.test(String(func.id)) && !argNodes.length)
      return [...env].filter(([k]) => /^\w+$/.test(k)).flatMap(([k, v]) => v.filter((f) => f.field === undefined).map((f) => ({ ...f, field: k })))
    const kwVals = new Map<string, Value>()
    for (const [k, v] of kw) kwVals.set(k, this.expr(v, env))
    const starVals = argNodes.filter((a) => a.star).map((a) => this.expr(a.value as Expr, env))
    // `f(**{"name": x})`: the keys are the argument names.
    for (const a of argNodes) if (a.star === 2) for (const f of this.expr(a.value as Expr, env)) if (f.field && f.field !== "*" && !kw.has(f.field)) kwVals.set(f.field, merge(kwVals.get(f.field) ?? [], [inside(f)]))
    const written = text(func)
    // A library member goes by its library's name, whatever the file imported it as.
    const ct = this.project.modules.canonical(written, this.file)
    const method = ct !== written ? ct.split(".").pop() ?? ct : func?.type === "Attribute" ? String(func.attr) : ct
    const recvNode = func?.type === "Attribute" ? (/^(?:format|format_map|join|replace)$/.test(String(func.attr)) ? this.known(func.value as Expr, n.line) : (func.value as Expr)) : undefined
    const recv = ct !== written ? ct.split(".").slice(0, -1).join(".") : recvNode ? text(recvNode) : ""
    const recvVal = recvNode ? this.expr(recvNode, env) : []
    const line = this.step(n, `${ct.length > 50 ? method : ct}()`)
    const allArgs = merge(...args, ...kwVals.values(), ...starVals)

    this.sinks(n, ct, method, recv, args, pos, kw, kwVals, env)

    // The container now carries what was put into it.
    if (recvNode && allArgs.length && /^(?:append|appendleft|extend|insert|add|update|setdefault|put|put_nowait)$/.test(method)) {
      const root = recvNode.type === "Name" ? String(recvNode.id) : ""
      if (root && /^[a-z_]\w*$/.test(root) && !env.get(root)?.some((f) => f.upload) && (this.isContainer(root) || /^(?:update|setdefault)$/.test(method) && !args[0]?.some((f) => f.field === undefined) && (method === "update" || pos[0]?.type === "Str"))) {
        const put = method === "update" ? merge(...args, ...starVals, ...[...kwVals].map(([k, v]) => v.map((f) => under(f, k))))
          : method === "append" && pos[0]?.type === "Tuple" && this.ofTuples(root) ? allArgs
          : method === "setdefault" ? (pos[0]?.type === "Str" ? (args[1] ?? []).map((f) => under(f, String(pos[0]!.value))) : pick(allArgs, undefined))
          : method === "extend" ? allArgs : inList(allArgs)
        env.set(root, merge(env.get(root) ?? [], withStep(put, this.step(n, `${root}.${method}()`))))
        if (method === "setdefault") return withStep(allArgs, line)
      }
    }
    const lam = func?.type === "Name" ? this.lambdas.get(String(func.id)) : undefined
    if (lam && allArgs.length) return withStep(this.closure(lam as Stmt, env, args), line)

    // Lambdas passed as callbacks: analysed with the receiver's elements.
    for (const a of pos) if (a.type === "Lambda") this.closure(a as Stmt, env, [recvVal])

    // Request sources that are calls.
    const fw = callSource(recv, method, this.content)
    if (fw) return this.framed(n, fw)
    if (recvNode && /^(?:request|req|self\.request)$/.test(recv) && REQ_CALL.test(method) && this.looksLikeRequest(recv))
      return [this.fact(n, `${recv}.${method}()`)]
    if (recv === "request" && method === "args" && this.isWeb2py()) return [{ ...this.fact(n, `request.args(${pos[0]?.type === "Num" ? pos[0].value : ""})`), segment: true }]
    if (recv === "self" && TORNADO_GET.test(method) && this.isTornado()) return [this.fact(n, `self.${method}(${pos[0]?.type === "Str" ? `'${pos[0].value}'` : ""})`)]
    // Django forms read straight from the request: form.cleaned_data comes back with whatever it was given.

    if (method === "parse_args" && /reqparse|webargs/.test(this.content)) return [this.fact(n, `${recv}.parse_args()`)]
    if (CLEAN_FUNCS.test(ct)) return []
    // In-memory file objects: the bytes inside, never a path.
    if (/^(?:io\.)?(?:BytesIO|StringIO)$/.test(ct)) return withStep(makeSafe(merge(...args), ["file", "cmd", "sql", "ssrf", "redirect"]), line)
    // re.sub(r"[^\w]", "", x): a character allowlist leaves nothing to inject.
    if (/^(?:re\.sub|re\.subn)$/.test(ct)) {
      const pat = pos[0]?.type === "Str" ? String(pos[0].value) : ""
      if (/^\[\^[^\]]*\]\+?$/.test(pat) && pos[1]?.type === "Str" && !String(pos[1].value)) return []
      return withStep(merge(args[1] ?? [], args[2] ?? []), line)
    }
    if (/^re\.(?:search|match|fullmatch)$/.test(ct) && pos[0]?.type === "Str" && isNarrow(ct === "re.fullmatch" ? `^${String(pos[0].value)}$` : String(pos[0].value))) return []
    if (/^re\.(?:findall|search|match|fullmatch|split|finditer)$/.test(ct)) return withStep(args[1] ?? [], line)
    for (const [re, kinds] of SANITIZE) if (re.test(ct)) return withStep(makeSafe(merge(...args, recvVal), kinds), line)
    // The project's own confining or validating helpers.
    if (/(?:^|\.)_*(?:\w*safe_\w*|\w*_safe|sanitize\w*|clean_\w+|validate_\w+|\w*_within|is_safe_\w*|escape_\w+|check_\w*(?:path|name|id)\w*|ensure_\w*(?:within|inside|under|safe)\w*|\w*_checked\w*|get_checked\w*)$/i.test(ct) && !/^(?:safe_load|safe_dump)$/.test(method)) {
      const own = allArgs.length ? this.project.modules.resolve(func, this.file, this.cls, this.types)?.fn : undefined
      if (!own) return withStep(makeSafe(merge(...args, recvVal), ALL_KINDS), line)
      // Ours to read: where an address may go is tried out at the end, the rest is taken on trust.
      // get_safe_url(x) looks at where a link goes, not at what it does to a page.
      const forSite = /url|redirect|next|target/i.test(method || ct) && !/escape|html|quote/i.test(ct)
      const asked = (v: Value): Value => makeSafe(v, ALL_KINDS.filter((k) => k !== "redirect" && k !== "ssrf" && !(k === "xss" && forSite))).map((f) => ({ ...f, doubt: true }))
      const first = String((own.node.params as PyNode[])?.[0]?.name ?? "")
      return withStep(asked(this.invoke(own, own.cls && (first === "self" || first === "cls") ? [[], ...args.map(asked)] : args.map(asked), new Map([...kwVals].map(([k, v]) => [k, asked(v)])), line)), line)
    }
    if (/^(?:jsonify|JsonResponse|Response\.json)$/.test(ct)) return []
    // Parsed text is still the client's; text written as JSON keeps shell and SQL characters.
    if (/^(?:yaml\.(?:safe_load|load)|toml\.loads|tomllib\.loads|xmltodict\.parse)$/.test(ct)) return withStep(args[0] ?? [], line)
    if (ct === "json.dumps") return withStep(makeSafe(pick(args[0] ?? [], undefined), ["xss", "redirect", "ssrf", "file", "code", "deser"]), line)
    if (PASS_FUNCS.has(ct) || PASS_FUNCS.has(method) && /^(?:os\.path|posixpath|json|base64|urllib\.parse|parse|copy|codecs)$/.test(recv)) return withStep(merge(...args, ...starVals), line)

    // Methods on a tainted value that hand its text on.
    if (recvVal.length && STRING_METHODS.has(method)) {
      // "…{}…".format(x) / ",".join(xs): the arguments are pasted in.
      const pasted = method === "format" || method === "format_map" || method === "join" || method === "replace" ? allArgs : []
      if (method === "get" || method === "getlist" || method === "pop" || method === "setdefault") {
        const key = pos[0]?.type === "Str" ? String(pos[0].value) : undefined, keys = this.keysOf(pos[0])
        if (this.pinned.size && key !== undefined && this.pinned.has(`${recv}[${JSON.stringify(key)}]`)) return args[1] ?? []
        // Werkzeug: request.args.get("page", 1, type=int)
        const type = kw.get("type") ?? (/^get(?:list)?$/.test(method) ? pos[method === "get" ? 2 : 1] : undefined)
        if (type?.type === "Name" && /^(?:int|float|bool|UUID)$/.test(String(type.id))) return []
        return withStep(merge(...(keys ? keys.map((k) => pick(recvVal, k)) : [some(recvVal)]), args[1] ?? []), this.step(n, `${recv.length > 30 ? "" : recv}.${method}(${key ? `'${key}'` : ""})`))
      }
      if (method === "items") return withStep(merge(recvVal.filter((f) => f.field === undefined).map((f) => ({ ...f, field: "#0" })), some(recvVal).map((f) => under(f, "#1"))), line)
      if (method === "values") return withStep(inList(some(recvVal)), line)
      // body.model_dump(): the keys are the fields the model declares.
      if ((method === "model_dump" || method === "dict") && recvVal.some((f) => f.model && f.field === undefined)) return withStep(recvVal.map((f) => (f.model && f.field === undefined ? { ...f, field: "*" } : f)), line)
      if (method === "keys") return withStep(recvVal.filter((f) => f.field === undefined), line)
      const bare = /^l?strip$/.test(method) && pos[0]?.type === "Str" && String(pos[0].value).includes("/")
      // name.replace("/", "_"): one name without folders, like a segment of the address.
      const flat = method === "replace" && pos[0]?.type === "Str" && pos[0].value === "/" && pos[1]?.type === "Str" && !String(pos[1].value).includes("/")
      // name.replace('"', '""'): a name for a query, once it stands between two of them. MySQL reads `\'` as a quote inside a text.
      const q = method === "replace" && pos.length === 2 && pos.every((a) => a.type === "Str" && !(a.parts as Expr[])?.length) ? String(pos[0]!.value) : ""
      if (/^["'`]$/.test(q) && pos[1]!.value === q + q && (q !== "'" || !/mysql|mariadb/i.test(this.content))) return withStep(pick(recvVal, undefined), line).map((f) => ({ ...f, str: true, doubled: q }))
      return withStep(merge(pick(recvVal, undefined).map((f) => (f.doubled ? { ...f, doubled: undefined } : f)), pasted), line).map((f) => (bare ? { ...f, noSlash: true } : flat ? { ...f, segment: true } : f))
    }
    if (!recvVal.length && (method === "format" || method === "format_map") && recvNode?.type === "Str") {
      const filled = !(recvNode.parts as Expr[])?.length && !argNodes.some((a) => a.star && !(a.star === 2 && /^(?:locals|vars)\(\)$/.test(text(a.value as Expr)))) ? this.fill(String(recvNode.value), /\{\{|\}\}|\{(\w*)[^{}]*\}/g, (name, i) => (method === "format_map" ? pick(args[0] ?? [], name) : name && !/^\d/.test(name) ? kwVals.get(name) ?? [] : args[name ? Number(name) : i] ?? [])) : undefined
      if (filled) return pasted(withStep(filled, line), String(recvNode.value))
      const lead = String(recvNode.value).split("{")[0]
      return pasted(withStep(pick(lead && !SCHEME_ONLY.test(lead) ? after(makeSafe(allArgs, ["ssrf"]), lead, true) : allArgs, undefined), line), String(recvNode.value))
    }
    // html.replace("{{name}}", x), Template("… $x").substitute(x=x): x is pasted into a text of ours.
    if (!recvVal.length && method === "replace" && args[1]?.length) {
      const v = withStep(makeSafe(pick(args[1], undefined), ["ssrf", "redirect"]), line)
      return recvNode?.type === "Str" ? pasted(v, String(recvNode.value)) : /html|page|markup/i.test(recv) ? pasted(v, "<p></p>") : v
    }
    if (!recvVal.length && /^(?:safe_)?substitute$/.test(method) && allArgs.length) {
      const made = recvNode?.type === "Call" ? recvNode : undefined
      const lit = made ? literalAll(((made.args as PyNode[]) ?? [])[0]?.value as Expr | undefined) : recvNode?.type === "Name" ? new RegExp(`\\b${text(recvNode)}\\s*=\\s*(?:string\\.)?Template\\(([\\s\\S]{0,4000}?)\\)\\s*\\n`).exec(this.content)?.[1] ?? "" : ""
      return pasted(withStep(makeSafe(pick(allArgs, undefined), ["ssrf", "redirect"]), line), lit)
    }
    // SQL_BY_NAME.format(name): a template from another file. What comes before the value is not seen.
    if (!recvVal.length && (method === "format" || method === "format_map") && allArgs.length && /(?:^|\.)[A-Z][A-Z0-9_]{2,}(?:\[[^\]]*\])?$|(?:sql|query|stmt|tpl|templ(?:ate)?|fmt|html|cmd|command|pattern)(?:\[\])?$/i.test(recv)) return withStep(makeSafe(pick(allArgs, undefined), ["ssrf", "redirect"]), line)
    if (!recvVal.length && method === "join" && recv === "os.sep") return withStep(pick(allArgs, undefined), line)
    if (!recvVal.length && method === "join" && recvNode?.type === "Str") {
      const list = pos[0]?.type === "List" || pos[0]?.type === "Tuple" ? (pos[0].elts as Expr[]) : undefined
      let before = ""
      const v = list ? merge(...list.map((e, i) => {
        const x = after(this.expr(e, env), before)
        // A name built by us earlier (`path = "/" + …`) is unknown here, but it is not empty.
        before += (i || shape(e) !== "\0" || x.some((f) => !f.safe.has("redirect")) ? shape(e) : "\0/") + String(recvNode.value)
        return x
      })) : allArgs
      return pasted(withStep(pick(v, undefined), line), String(recvNode.value))
    }
    // Flask/Werkzeug FileStorage.save(dst): the destination path.
    if (method === "save" && recvVal.some((f) => f.upload) && args[0]?.length) this.sink("file", args[0], n, `${recv.length > 20 ? "file" : recv}.save()`)
    // pathlib: Path(x).read_text(), (base / name).unlink()
    if (recvVal.length && /^(?:read_text|read_bytes|write_text|write_bytes|unlink|rmdir|iterdir|open|rename|replace|touch|mkdir|glob|rglob)$/.test(method) &&
      recvNode && (/(?:^|\.)(?:Path|PurePath|pathlib\.Path)\(\)$/.test(recv) || recvNode.type === "BinOp" || recvVal.some((f) => f.steps.some((s) => /^(?:Path|pathlib\.Path|PurePath|Path \/|\w*\.joinpath)\(?\)?$/.test(s.text)))))
      this.sink("file", recvVal, n, `Path.${method}()`)
    if (recvVal.length && /^(?:open|read_text|read_bytes|resolve|absolute|joinpath|with_name|with_suffix|as_posix|expanduser)$/.test(method) && recvNode) {
      if (method === "joinpath") return withStep(merge(recvVal, allArgs), line)
      return withStep(recvVal, line)
    }
    if (!recvVal.length && method === "joinpath" && allArgs.length) return withStep(allArgs, line)

    // An argument checked against an allowlist just before the call.
    const lines = linesOf(this.content).slice(Math.max(0, n.line - 9), n.line).join("\n")
    for (const [i, a] of pos.entries()) {
      if (a?.type !== "Name" || !args[i]?.length) continue
      const id = String(a.id)
      if (new RegExp(`\\bif\\s+(?:not\\s+)?${id}\\s+(?:not\\s+)?in\\s+[\\w.]*[A-Z_]{3,}|\\bif\\s+${id}\\s+in\\s*[\\[({]`).test(lines)) args[i] = makeSafe(args[i], ALL_KINDS)
    }

    // The project's own functions: analysed with these arguments.
    const mods = this.project.modules
    const above = recvNode?.type === "Call" && text(recvNode.func as Expr) === "super"
    const ofOurs = recv !== "self" && !above && recvNode ? this.typeOf(recvNode) : undefined
    let known = recvVal.length && recv !== "self" && !ofOurs ? undefined : mods.resolve(func, this.file, above ? this.own ?? this.cls : this.cls, this.types)
    // An object called like a function.
    if (!known && !recvNode && allArgs.length && func?.type === "Name" && this.types.has(String(func.id)))
      known = mods.resolve({ type: "Attribute", line: n.line, value: func, attr: "__call__" }, this.file, this.cls, this.types)
    // f(*parts), f(**request.json)
    const spread = argNodes.filter((a) => a.star)
    const loose = merge(...spread.map((a, i) => (a.star === 2 ? (starVals[i] ?? []).filter((f) => f.field === undefined || f.field === "*").map((f) => (f.field === undefined ? f : { ...f, field: undefined })) : [])))
    const given = loose.length ? new Map([...kwVals, ["**", loose]]) : kwVals
    const listed = merge(...spread.map((a, i) => (a.star === 2 ? [] : starVals[i] ?? [])))
    const filled = (params: number): Value[] => (listed.length ? [...args, ...Array.from({ length: Math.max(0, params - args.length) }, (_, i) => pick(listed, `#${i}`))] : args)
    if (known && "ctor" in known) {
      if (!allArgs.length) return []
      // An object of ours: what its constructor stored, by attribute; a data class stores its arguments.
      const init = known.ctor
      if (init) {
        const obj = { self: [] as Value }
        this.invoke(init, [[], ...filled(((init.node.params as PyNode[]) ?? []).length - 1)], given, line, known.on, obj)
        return withStep(obj.self, line)
      }
      const model = mods.isModel(known.on) ? known.on : undefined
      return withStep(merge(...args, ...[...kwVals].filter(([k]) => !model || !NON_TEXT_TYPE.test(mods.fieldType(model, k))).map(([k, v]) => v.map((f) => under(f, k))), loose.map((f) => ({ ...f, model }))), line)
    }
    const qualified = recv === "self" || recv === "cls" ? (this.cls ? `${this.cls}.${method}` : "") : /^[A-Z]\w*$/.test(recv) ? `${recv}.${method}` : ""
    const def = known?.fn ?? (recvVal.length ? undefined : (qualified ? this.project.lookup(qualified) : undefined) ??
      (!recvNode && !this.isParam(method) || recv === "self" || recv === "cls" || /^[a-z_][\w.]*$/.test(recv) ? this.project.lookup(method) : undefined) ??
      (recvNode && kwVals.size && [...kwVals.values()].some((v) => v.length) ? this.project.lookupByKeywords(method, [...kwVals.keys()]) : undefined))
    // Flask's request is global: a helper without tainted arguments may read it itself.
    const held = recv === "self" || above ? env.get("self") ?? [] : ofOurs ? recvVal : []
    if (def && (allArgs.length || def === known?.fn && (held.length || mods.readsRequest(def)))) {
      const first = String((def.node.params as PyNode[])?.[0]?.name ?? "")
      const bound = (!!def.cls || first === "self" && this.taskBound(def)) && (first === "self" || first === "cls") && !((def.node.decorators as Expr[]) ?? []).some((d) => text(d) === "staticmethod")
      const obj = { self: [] as Value }
      const room = ((def.node.params as PyNode[]) ?? []).length - (bound ? 1 : 0)
      const ret = withStep(this.invoke(def, bound ? [held, ...filled(room)] : filled(room), given, line, known?.fn ? known.on : undefined, obj, this.wordsFor(def, bound ? 1 : 0, argNodes)), line)
      if (bound) {
        const name = recv === "self" || above ? "self" : recvNode?.type === "Name" && ofOurs ? String(recvNode.id) : ""
        if (name) this.keep(name, held, obj.self, line, env)
      }
      return ret
    }
    // Model.model_validate(data), Model.parse_raw(body)
    if (/^(?:model_validate|model_validate_json|parse_obj|parse_raw)$/.test(method) && args[0]?.length && mods.isModel(recv.split(".").pop() ?? "")) return withStep(args[0].map((f) => ({ ...f, model: recv.split(".").pop() })), line)
    if (/^(?:SimpleNamespace|types\.SimpleNamespace|dict|OrderedDict|collections\.OrderedDict)$/.test(ct) && allArgs.length) return withStep(merge(...args, loose, ...[...kwVals].map(([k, v]) => v.map((f) => under(f, k)))), line)
    if (method === "partial" && args.length > 1) return withStep(merge(...args.slice(1)), line)
    // Value wrappers whose instance is still the text it was built from.
    if (/^(?:PurePosixPath|PureWindowsPath|SafeText|Template|Popen|Request)$/.test(method) && allArgs.length) {
      // urllib.request.Request(url, data=…, headers=…): fetched is the address.
      if (/^urllib\.request\.Request$/.test(ct)) return withStep(args[0]?.length ? args[0] : kwVals.get("url") ?? [], line)
      return withStep(allArgs, line)
    }
    return []
  }

  /** Values put into the holes of a text: only one with nothing but a scheme before it picks the host. */
  private fill(template: string, hole: RegExp, value: (name: string, i: number) => Value): Value {
    const out: Value[] = []
    let before = "", at = 0, i = 0
    for (const m of template.matchAll(hole)) {
      before += template.slice(at, m.index)
      at = m.index + m[0].length
      if (/^(?:\{\{|\}\}|%%)$/.test(m[0])) { before += m[0][0]; continue }
      const v = /^%.*[dfiegxc]$/.test(m[0]) ? [] : pick(value(m[1] ?? "", i), undefined)
      i++
      // Glued to a name ("%s.%s"), as in an f-string: no folder of its own.
      const glued = /[^/\\\0]$/.test(before) && !SCHEME_ONLY.test(before) ? makeSafe(v, ["file"]) : v
      out.push(before === "" || SCHEME_ONLY.test(before) ? v : after(makeSafe(glued, ["ssrf"]), before, siteFixed(before)))
      before += "\0"
    }
    return merge(...out)
  }

  /** A function handed in as a parameter: another file's function of the same name is not it. */
  private isParam(name: string): boolean {
    return mentions(this.content, `\\bdef\\s+\\w+\\s*\\([^)]*\\b${name.replace(/\W/g, "")}\\b\\s*[,:=)]`)
  }

  /** The object a method is called on was made by one of these: `c = httpx.Client()`, `with Session() as s`, `client: httpx.AsyncClient`. */
  private madeBy(recv: string, makers: string): boolean {
    if (!/^[\w.]+$/.test(recv)) return new RegExp(`(?:^|\\.)(?:${makers})\\(\\)$`).test(recv)
    const name = recv.replace(/\./g, "\\.")
    return mentions(this.content, `(?<![\\w.])${name}\\s*(?::[^=\\n]+)?=\\s*(?:await\\s+)?(?:[\\w.]+\\.)?(?:${makers})\\(|(?:[\\w.]+\\.)?\\b(?:${makers})\\([^\\n]*\\)\\s+as\\s+${name}\\b|(?<![\\w.])${name}\\s*:\\s*(?:Optional\\[)?(?:httpx|requests|aiohttp)\\.(?:${makers})\\b`)
  }

  private sinks(n: Expr, ct: string, method: string, recv: string, args: Value[], pos: Expr[], kw: Map<string, Expr>, kwVals: Map<string, Value>, env: Env) {
    // FileResponse(path=p), execute(statement=q), run(args=cmd): the same first argument, by name.
    const byName = pos.length ? undefined : FIRST_ARG.find((k) => kwVals.get(k)?.length)
    const a0 = (byName ? kwVals.get(byName) : args[0]) ?? []
    const node0 = byName ? kw.get(byName) : pos[0]
    const any = args.some((a) => a.length) || [...kwVals.values()].some((v) => v.length)
    if (!any) return

    // SQL text
    // http = AsyncHTTPClient(); http.fetch(url)
    const web = method === "fetch" && !!recv && this.madeBy(recv, "(?:Async)?HTTPClient")
    if (!web && /^(?:execute|executemany|executescript|exec_driver_sql|query_raw|execute_raw|query_first|query_raw_unsafe|execute_raw_unsafe|mogrify|raw|read_sql|read_sql_query|fetch|fetchrow|fetchval|fetchone|fetchall|query|scalar|scalars|sql|run|command|execute_query|execute_query_dict|fetch_all|fetch_one|fetch_val|iterate)$/.test(method) && a0.length && (method !== "sql" || /^(?:duckdb|spark|con|conn|self\.(?:spark|con|conn))$/.test(recv))) {
      const generic = /^(?:execute|query|fetch|fetchrow|fetchval|fetchone|fetchall|scalar|scalars|raw|run|command|execute_query|execute_query_dict|fetch_all|fetch_one|fetch_val|iterate)$/.test(method)
      const lit = literalAll(node0)
      const sqlLike = SQL_TEXT.test(lit)
      // LlamaIndex: query_engine.query(prompt) asks a language model.
      if (/(?:query|chat)_?engine$|(?:^|\.|_)(?:index|retriever|llm|rag)$/i.test(recv) && !sqlLike) return
      const dbLike = DB_RECV.test(recv) || /^(?:pd|pandas)$/.test(recv) || /\.objects$/.test(recv)
      const builtSql = sqlLike || (node0?.type === "Name" && new RegExp(`\\b${String(node0.id)}\\s*\\+?=\\s*[fFrRbBuU]{0,2}(?:'''\\s*|"""\\s*|'|")[^\\n]*\\b(?:SELECT|INSERT|UPDATE|DELETE|WHERE|FROM)\\b`, "i").test(this.content))
      // A query string passed whole (cursor.execute(q)) is SQL only if it was built by pasting: its facts saw an f-string, % or +.
      const pasted = a0.some((f) => f.steps.some((s) => /f"…\{\}"|% format|\.format\(\)|\.(?:join|replace|substitute|safe_substitute)\(\)|\+/.test(s.text))) || sqlLike || node0?.type === "BinOp" || node0?.type === "Str" && Array.isArray(node0.parts)
      if ((dbLike && !/^(?:run|command|iterate)$/.test(method) || builtSql) && (!generic || builtSql || dbLike && pasted) && node0 && !/^(?:Dict|List|Tuple)$/.test(node0.type))
        this.sink("sql", a0, n, `${recv ? `${recv.length > 30 ? "…" : recv}.` : ""}${method}()`)
    }
    if (/^(?:text|sqlalchemy\.text|sa\.text|sqlalchemy\.sql\.text|sqlalchemy\.sql\.expression\.text|RawSQL|literal_column|sql\.SQL|SQL|peewee\.SQL)$/.test(ct) && a0.length && /sqlalchemy|RawSQL|psycopg|peewee/.test(this.content)) this.sink("sql", a0, n, `${ct}()`)
    // df.query(x), df.eval(x): an expression that reaches into Python (`@pd.…`).
    if (/^(?:query|eval)$/.test(method) && /(?:^|[._])(?:df|dataframe|frame)\d?$|DataFrame\(\)$/i.test(recv) && /\bpandas\b/.test(this.content) && a0.length) this.sink("code", a0, n, `${recv}.${method}()`)
    // MongoDB runs the text of $where as JavaScript.
    if (/^(?:find|find_one|count_documents|delete_many|delete_one|update_one|update_many)$/.test(method) && node0?.type === "Dict") {
      const at = ((node0.keys as (Expr | undefined)[]) ?? []).findIndex((k) => k?.type === "Str" && k.value === "$where")
      if (at >= 0 && a0.some((f) => f.field === "$where" || f.field === undefined)) this.sink("code", a0.filter((f) => f.field === "$where" || f.field === undefined), n, `${method}({ $where })`)
    }
    // Only JSON can hold an operator; shown where the match decides something, as in the JS engine.
    if (/^(?:find|find_one|find_one_and_update|find_one_and_delete|update_many|delete_many)$/.test(method) && a0.length && mentions(this.content, "\\b(?:pymongo|flask_pymongo|motor|mongoengine|MongoClient|mongo)\\b"))
      this.sink("nosql", a0.filter((f) => !f.model && !f.str && (/\.(?:json|get_json)\b/.test(f.src) || f.steps.some((s) => /json\.loads\(\)$|\.json\(\)$|get_json\(\)$/.test(s.text))) &&
        !f.steps.some((s) => /^(?:str|ObjectId)\(\)$/.test(s.text)) && (!f.field ? node0?.type === "Name" : /_many$/.test(method) || /(?:token|passw(?:or)?d|otp|secret|pin|api_?key|(?:reset|verif\w*|invite|activation|confirm\w*)_?(?:code|key|hash))$/i.test(f.field))), n, `${method}({ field: JSON value })`)
    if (/^(?:search|search_s|search_st|search_ext|search_ext_s|paged_search)$/.test(method) && /^\s*(?:import|from)\s+(?:ldap3?|bonsai)\b/m.test(this.content))
      this.sink("ldap", merge(...args, ...["search_filter", "filterstr", "filter_exp"].map((k) => kwVals.get(k) ?? [])).filter((f) => f.str), n, `${method}(filter)`)
    if ((method === "xpath" || /^(?:\w+\.)*(?:XPath|ETXPath)$/.test(ct)) && a0.length && mentions(this.content, "\\b(?:lxml|parsel|etree)\\b")) this.sink("xpath", a0, n, `${ct.length > 40 ? method : ct}()`)
    if (method === "extra" && /objects|queryset|qs/i.test(recv)) for (const k of ["where", "select", "tables"]) if (kwVals.get(k)?.length) this.sink("sql", kwVals.get(k)!, n, `.extra(${k}=)`)

    // Shell
    if (/^(?:os\.system|os\.popen|os\.popen2|os\.popen3|commands\.getoutput|commands\.getstatusoutput|subprocess\.getoutput|subprocess\.getstatusoutput|popen2\.[pP]open\d|platform\.popen|asyncio\.create_subprocess_shell|create_subprocess_shell)$/.test(ct) && a0.length)
      this.sink("cmd", a0, n, `${ct}()`)
    if (/^(?:subprocess\.)?(?:run|call|check_call|check_output|Popen)$/.test(ct) && (ct.startsWith("subprocess.") || /from\s+subprocess\s+import/.test(this.content))) {
      const shell = kw.get("shell")
      const isShell = shell && !(shell.type === "Const" && shell.value === "False")
      if (isShell && a0.length) this.sink("cmd", a0, n, `${ct}(shell=True)`)
      else if (node0?.type === "List" || node0?.type === "Tuple") {
        // The program itself chosen by the input.
        const first = (node0.elts as Expr[])?.[0]
        const fv = first && first.type !== "Starred" ? this.expr(first, env) : []
        if (fv.length) this.sink("cmd", fv, n, `${ct}([program, …])`)
        const all = (node0.elts as Expr[]) ?? [], word = (x?: Expr) => (x?.type === "Str" ? String(x.value) : ""), end = all.findIndex((x) => word(x) === "--")
        if (/^(?:git|hg|ssh|scp|rsync|tar|curl|wget)$/.test(word(all[0]))) all.slice(0, end < 0 ? undefined : end).forEach((x, i) => {
          if (/^(?:Name|Attribute|Subscript)$/.test(x.type) && !/^-(?:[mbCcunoFfHXdeip]|-(?:message|branch|author|format|output|file|header|data|request|user|depth|origin|config|directory))$/.test(word(all[i - 1])))
            this.sink("arg", this.expr(x, env).filter((f) => !f.str && !f.lib), n, `${ct}(["${word(all[0])}", … ${text(x)} …])`)
        })
        // `["sh", "-c", x]` / `["bash", "-c", x]`: a shell after all.
        const els = (node0.elts as Expr[]) ?? []
        if (els[0]?.type === "Str" && /^(?:\/bin\/)?(?:ba|z|da)?sh$|^cmd(?:\.exe)?$|^powershell/.test(String(els[0].value)) && els[1]?.type === "Str" && /^(?:-c|\/c)$/i.test(String(els[1].value)) && a0.length)
          this.sink("cmd", a0, n, `${ct}([shell, -c, …])`)
      }
      // A string without shell=True names one program; an f-string there fails rather than injects.
    }
    // The whole command line is the input, split into words: it names the program too.
    if (/^(?:subprocess\.)(?:run|call|check_call|check_output|Popen)$/.test(ct) && node0?.type === "Call" && /(?:^|\.)split$/.test(text(node0.func as Expr))) this.sink("cmd", a0.filter((f) => !f.str), n, `${ct}(split())`)
    if (/^(?:pexpect\.(?:spawn|run|spawnu)|ptyprocess\.PtyProcess\.spawn|plumbum\.local)$/.test(ct)) this.sink("cmd", a0, n, `${ct}()`)
    if (/^send_(?:command|command_expect|command_timing|config_set|multiline|config|configs|commands)$/.test(method) && mentions(this.content, "\\b(?:netmiko|scrapli)\\b")) this.sink("cmd", merge(a0, kwVals.get("command_string") ?? []), n, `${method}()`)
    if (method === "run" && /\basyncssh\b/.test(this.content) && /conn/i.test(recv) && a0.length) this.sink("cmd", a0, n, `${recv}.run()`)
    if (method === "exec_command" && /\bparamiko\b|asyncssh/.test(this.content) || method === "exec_run" && /\bdocker\b/.test(this.content) && a0.some((f) => f.str) || /^(?:run|sudo|local)$/.test(method) && !!recv && /^(?:from|import)\s+(?:fabric|invoke)\b/m.test(this.content) && /^(?:c|ctx|conn|connection)$/.test(recv)) this.sink("cmd", a0, n, `${recv}.${method}()`)
    // os.execl("/bin/sh", "sh", "-c", x), os.execv("/bin/sh", ["sh", "-c", x])
    if (/^os\.exec[lv]p?e?$/.test(ct) && !a0.length && node0?.type === "Str" && /(?:^|\/)(?:ba|z|da)?sh$/.test(String(node0.value)) && any) this.sink("cmd", merge(...args.slice(1)), n, `${ct}(shell, -c, …)`)
    if (/^os\.(?:exec[lv]p?e?|spawn[lv]p?e?)$/.test(ct) && any) this.sink("cmd", ct.startsWith("os.spawn") ? args[1] ?? [] : a0, n, `${ct}()`)

    // Code
    if (/^(?:eval|exec|compile|builtins\.eval|builtins\.exec|__import__|importlib\.import_module|import_module)$/.test(ct) && a0.length &&
      // compile(source, path, "exec") on a line of its own: a syntax check, nothing runs.
      !(/^(?:builtins\.)?compile$/.test(ct) && /^\s*compile\(/.test(linesOf(this.content)[n.line - 1] ?? ""))) this.sink("code", a0, n, `${ct}()`)
    if (/^(?:render_template_string|flask\.render_template_string|Template|jinja2\.Template|Environment\(\)\.from_string|from_string|mako\.template\.Template|Engine\(\)\.from_string)$/.test(ct) && a0.length) {
      if (ct === "Template" && !/\bjinja2\b|\bmako\b|from\s+django\.template\s+import|from\s+string\s+import\s+Template/.test(this.content)) { /* unknown Template class */ }
      else if (ct === "Template" && /from\s+string\s+import\s+Template/.test(this.content) && !/\bjinja2\b|\bmako\b/.test(this.content)) { /* string.Template does not run code */ }
      else this.sink("code", a0, n, `${ct}()`)
    }
    if (method === "from_string" && !new RegExp(`\\b${recv.replace(/\W/g, "\\$&")}\\s*=\\s*(?:\\w+\\.)*(?:Immutable)?SandboxedEnvironment\\(`).test(this.content) && !/Sandboxed/.test(recv) && /env|jinja|Environment|templates?/i.test(recv) && a0.length) this.sink("code", a0, n, `${recv}.from_string()`)

    if (/^(?:numexpr\.evaluate|ne\.evaluate|sympify|sympy\.sympify|parse_expr|sympy\.parsing\.sympy_parser\.parse_expr|runpy\.run_path|runpy\.run_module|pandas\.eval|pd\.eval)$/.test(ct) || method === "eval" && !!recv && /\bpandas\b/.test(this.content) && /(?:^|_|\.)(?:df|data|frame)$|df$/.test(recv)) this.sink("code", a0, n, `${ct}()`)

    // Deserialization
    if (/^(?:pickle|cPickle|_pickle|dill|cloudpickle|joblib|marshal|shelve|jsonpickle)\.(?:loads?|decode|Unpickler|open)$/.test(ct) && a0.length) this.sink("deser", a0, n, `${ct}()`)
    if (/^(?:yaml\.load|yaml\.load_all|yaml\.unsafe_load|yaml\.full_load)$/.test(ct) && a0.length) {
      const loader = text(kw.get("Loader") ?? pos[1])
      if (ct === "yaml.unsafe_load" || ct === "yaml.full_load" || !/Safe|CSafe|BaseLoader/.test(loader)) this.sink("deser", a0, n, `${ct}()`)
    }
    if (/^(?:torch\.load|numpy\.load|np\.load|pandas\.read_pickle|pd\.read_pickle)$/.test(ct) && a0.length && !/weights_only\s*=\s*True|allow_pickle\s*=\s*False/.test(linesOf(this.content)[n.line - 1] ?? "")) this.sink("deser", a0, n, `${ct}()`)

    // Files
    if (/^(?:open|io\.open|codecs\.open|os\.open|builtins\.open|aiofiles\.open|send_file|flask\.send_file|FileResponse|(?:web|responses|fastapi\.responses|starlette\.responses)\.FileResponse|static_file|os\.remove|os\.unlink|os\.rmdir|os\.removedirs|os\.listdir|os\.scandir|os\.makedirs|os\.mkdir|os\.rename|os\.replace|os\.chmod|os\.stat|shutil\.rmtree|shutil\.copy|shutil\.copyfile|shutil\.copy2|shutil\.move|shutil\.copytree|tarfile\.open|zipfile\.ZipFile|np\.load|numpy\.load|pd\.read_csv|pandas\.read_csv|Image\.open|PIL\.Image\.open)$/.test(ct) && a0.length) {
      // form.cleaned_data["image"] handed over as it is: the uploaded file itself, not a name.
      const opened = /^(?:tarfile\.open|zipfile\.ZipFile|(?:pd|pandas)\.read_csv|(?:PIL\.)?Image\.open)$/.test(ct) ? a0.filter((f) => f.str || f.steps.some((x) => /join|Path/.test(x.text)) || !/\bcleaned_data\b/.test(f.src)) : a0
      if (!(ct === "static_file" && kw.has("root"))) this.sink("file", opened, n, `${ct}()`)
    }
    // A driven browser writes and reads files of the machine it runs on: a saved download, a screenshot, a file put into a form.
    if (method === "save_as" && /download/i.test(recv) && a0.length) this.sink("file", a0, n, `${recv}.save_as()`)
    if (/^(?:set_input_files|set_files)$/.test(method) && /playwright/i.test(this.content) && args.slice(0, 2).some((a) => a.length)) this.sink("file", merge(...args.slice(0, 2)), n, `${method}()`)
    if (/^(?:screenshot|pdf|stop)$/.test(method) && kwVals.get("path")?.length && /playwright|pyppeteer/i.test(this.content)) this.sink("file", kwVals.get("path")!, n, `${recv.length > 30 ? "page" : recv}.${method}(path=…)`)
    if (/^(?:shutil\.(?:move|copy|copy2|copyfile|copytree)|os\.rename|os\.replace)$/.test(ct) && !a0.length && args[1]?.length) this.sink("file", args[1], n, `${ct}(…, target)`)
    if (/^(?:cv2\.imread|h5py\.File|linecache\.getlines?|sqlite3\.connect|(?:pandas|pd)\.read_(?:csv|json|excel|table|parquet|html|xml|fwf|feather|hdf)|fileinput\.input|glob\.i?glob|(?:np|numpy)\.(?:save|savez|savetxt|loadtxt|genfromtxt|fromfile)|configparser\.read|soundfile\.read|librosa\.load)$/.test(ct)) this.sink("file", a0.filter((f) => !f.upload), n, `${ct}()`)
    if (/^(?:send_from_directory|flask\.send_from_directory)$/.test(ct) && a0.length) this.sink("file", a0, n, `${ct}(directory)`)

    // Outgoing requests
    // `s.get(session)` is a request only where an HTTP library is in use.
    const http = /^(?:requests|httpx|urllib3|aiohttp)\b/.test(recv) || mentions(this.content, HTTP_LIBRARY) && !(/^(?:s|sess|session)$/.test(recv) && !this.madeBy(recv, "[sS]ession|(?:Async)?Client|ClientSession|create_scraper|\\w*[sS]ession\\w*") && mentions(this.content, `(?<![\\w.])${recv}\\s*=(?!=)`))
    const urlCall = http && /^(?:requests|httpx|urllib3|aiohttp|session|client|http|self\.session|self\.client|s|sess|http_client|async_client|self\.http|self\._(?:session|client|http)|_?(?:session|client)|requests\.[sS]ession\(\)|httpx\.(?:Async)?Client\(\))$/.test(recv) && /^(?:get|post|put|patch|delete|head|options|request|stream|urlopen)$/.test(method) ||
      (/^(?:get|post|put|patch|delete|head|options|request|stream|ws_connect)$/.test(method) && !!recv && this.madeBy(recv, "[sS]ession|(?:Async)?Client|ClientSession|PoolManager|create_scraper")) ||
      (method === "fetch" && !!recv && this.madeBy(recv, "(?:Async)?HTTPClient")) || /^(?:wget\.download|(?:git\.)?Repo\.clone_from|cloudscraper\.get)$/.test(ct) ||
      /^(?:urlopen|urllib\.request\.urlopen|urllib2\.urlopen|request\.urlopen|urlretrieve|urllib\.request\.urlretrieve|requests\.request|httpx\.request|pycurl|urllib\.request\.Request|Request)$/.test(ct)
    if (/^(?:http\.client\.|httplib\.|http_client\.)?HTTPS?Connection$/.test(ct) && a0.length) this.sink("ssrf", a0, n, `${ct}()`)
    if (/^(?:httpx\.)?(?:Async)?Client$/.test(ct) && kwVals.get("base_url")?.length && this.hostFromInput(kw.get("base_url"), env, n.line)) this.sink("ssrf", kwVals.get("base_url")!, n, `${ct}(base_url)`)
    if (ct === "socket.create_connection" && a0.some((f) => f.field === undefined || f.field === "#0")) this.sink("ssrf", a0, n, `${ct}()`)
    if (method === "setopt" && /URL$/.test(text(pos[0])) && args[1]?.length && /\bpycurl\b/.test(this.content) && this.hostFromInput(pos[1], env, n.line)) this.sink("ssrf", args[1], n, "setopt(URL)")
    // A headless browser or a feed reader fetches the address just the same.
    if (((method === "goto" && /(?:^|\.|_)page$|^tab$/i.test(recv)) || (method === "get" && /(?:^|\.|_)(?:driver|browser)$/i.test(recv)) || ct === "feedparser.parse") && a0.length && this.hostFromInput(node0, env, n.line)) this.sink("ssrf", a0, n, `${ct}()`)
    if (urlCall) {
      const i = (method === "request" || method === "stream" && node0?.type === "Str") && pos.length > 1 ? 1 : 0
      const v = args[i]?.length ? args[i] : kwVals.get("url") ?? []
      const node = args[i]?.length ? pos[i] : kw.get("url")
      if (v.length && (ct !== "Request" || /from\s+(?:urllib[\w.]*|six\.moves[\w.]*)\s+import[^\n]*\bRequest\b/.test(this.content)) && this.hostFromInput(node, env, n.line)) this.sink("ssrf", v, n, `${ct}()`)
    }

    // Redirects
    if (/^(?:redirect|flask\.redirect|HttpResponseRedirect|HttpResponsePermanentRedirect|RedirectResponse|web\.HTTPFound|HTTPFound|bottle\.redirect|shortcuts\.redirect|cherrypy\.HTTPRedirect)$/.test(ct) || (method === "redirect" && (recv === "self" && this.isTornado() || recv === "response" && /\bsanic\b/i.test(this.content)))) {
      const by = ["url", "location", "redirect_to"].find((k) => kwVals.get(k)?.length)
      const v = args[0]?.length ? args[0] : by ? kwVals.get(by)! : []
      if (v.length && this.leavesSite(args[0]?.length ? pos[0] : kw.get(by ?? "url"))) this.sink("redirect", v, n, `${ct}()`)
    }
    // Response("", 302, {"Location": x}), Response(status=302, headers={"Location": x})
    if (/^(?:\w+\.)?(?:\w*Response|make_response|HTTPException|HTTPFound)$/.test(ct)) {
      const h = kw.get("headers") ?? pos.find((p, i) => i > 0 && p?.type === "Dict")
      const at = h?.type === "Dict" ? ((h.keys as (Expr | undefined)[]) ?? []).findIndex((k) => k?.type === "Str" && /^location$/i.test(String(k.value))) : -1
      // 201 Created names the new resource in Location; the browser stays where it is.
      const created = /\b20\d\b|CREATED|ACCEPTED/i.test([...pos, kw.get("status"), kw.get("status_code")].map((x) => (x?.type === "Num" ? String(x.value) : x?.type === "Attribute" ? text(x) : "")).join(" "))
      if (at >= 0 && !created) { const e = (h!.values as Expr[])[at], v = this.expr(e, env); if (v.length && this.leavesSite(e)) this.sink("redirect", v, n, `${ct}({"Location": …})`) }
    }

    // HTML
    // render_template("post.html", body=x), render(request, "post.html", {"body": x}), TemplateResponse(...)
    if (/^(?:render_template|render|render_to_string|render_to_response|TemplateResponse|render_async|template)$/.test(method || ct)) {
      const name = pos.slice(0, 2).find((p) => p?.type === "Str") ?? kw.get("name") ?? kw.get("template_name")
      const loaded = !name && /^render(?:_async)?$/.test(method) ? this.loadedTemplate((n.func as Expr).value as Expr | undefined, n.line) : undefined
      const file = name?.type === "Str" ? String(name.value) : loaded
      if (file) {
        const at = name ? pos.indexOf(name) : -1
        const named = [...kwVals].filter(([k]) => !/^(?:context|request|name|template_name|status|status_code|content_type|\*\*)$/.test(k)).flatMap(([k, v]) => v.map((f) => under(f, k)))
        this.view(file, merge(...args.slice(at + 1), kwVals.get("context") ?? [], kwVals.get("**") ?? [], named), n, `${ct}("${file}")`, !!loaded && this.project.bareJinja)
      }
    }
    // format_html() escapes what it fills in, not the template it is given.
    if (/(?:^|\.)format_html$/.test(ct) && a0.length && node0?.type !== "Name") this.sink("xss", a0, n, `${ct}(template)`)
    if (/^(?:Markup|markupsafe\.Markup|mark_safe|SafeString|django\.utils\.safestring\.mark_safe)$/.test(ct) && a0.length) this.sink("xss", a0, n, `${ct}()`)
    if (/^(?:HTMLResponse|responses\.HTMLResponse)$/.test(ct) && (a0.length || kwVals.get("content")?.length)) this.sink("xss", a0.length ? a0 : kwVals.get("content")!, n, `${ct}()`)
    if (/^(?:HttpResponse(?:BadRequest|NotFound|Forbidden|ServerError|Gone|NotAllowed)?|make_response|Response|web\.Response|flask\.Response)$/.test(ct) && !/NotAllowed$/.test(ct) && a0.length) {
      const ctype = literalAll(kw.get("content_type") ?? kw.get("mimetype") ?? kw.get("media_type"))
      const html = /<[a-zA-Z!/][^>]*>/.test(literalAll(node0)) || a0.some((f) => f.html && !f.safe.has("xss"))
      if (html && (!ctype || /html/.test(ctype))) this.sink("xss", a0, n, `${ct}(html)`)
      // Flask's too, pasted or not; an object built with a type or a list of headers is not asked.
      else if (/^(?:flask\.)?(?:make_response|Response)$/.test(ct) && !ctype && pos.length < 3 && !kw.get("headers") && /\bflask\b/i.test(this.content) && a0.some((f) => f.str) && !/mimetype|content[_-]type|jsonify\(/i.test(linesOf(this.content).slice(Math.max(0, n.line - 4), n.line + 6).join("\n"))) this.sink("xss", a0.filter((f) => f.str), n, `${ct}(text)`)
      // Django's HttpResponse(user text) is text/html by default.
      else if (ct.startsWith("HttpResponse") && !ctype && a0.some((f) => f.str || f.steps.length <= 3)) this.sink("xss", a0, n, `${ct}(input)`)
    }
    // request.write(html), self.response.out.write(html), self.wfile.write(html): the response itself.
    if (method === "write" && /^(?:self\.)?(?:request|req|response|resp|res|response\.out|wfile)$/.test(recv) && a0.length && (/<[a-zA-Z!/]/.test(literalAll(node0)) || a0.some((f) => f.html))) this.sink("xss", a0, n, `${recv}.write(html)`)
    if (method === "write" && recv === "self" && /tornado/.test(this.content) && a0.length && (/<[a-zA-Z!/]/.test(literalAll(node0)) || a0.some((f) => f.html))) this.sink("xss", a0, n, "self.write(html)")
  }

  /** The URL's host is chosen by the input: the value starts it, or it follows only a scheme. */
  private hostFromInput(node: Expr | undefined, env: Env, line: number, depth = 0): boolean {
    if (!node || depth > 3) return false
    if (node.type === "Paren") return this.hostFromInput(node.value as Expr, env, line, depth + 1)
    if (node.type === "Str") {
      const parts = (node.parts as Expr[]) ?? []
      if (!parts.length) return false
      const lead = String(node.value).split("{}")[0]
      // f"{base}/x/{id}" or f"https://{host}/…": the first hole picks the host; ours unless it is tainted.
      if (!lead || /^(?:https?:)?\/\/$/i.test(lead.trim())) return this.expr(parts[0], env).length > 0
      return false
    }
    if (node.type === "BinOp" && node.op === "+") {
      const left = node.left as Expr
      if (left.type === "Str" || left.type === "BinOp") return this.hostFromInput(left, env, line, depth + 1) || (literalLead(left) !== "" && /^(?:https?:)?\/\/$/i.test(literalLead(left).trim()) && this.expr(node.right as Expr, env).length > 0)
      return this.expr(left, env).length > 0
    }
    if (node.type === "BinOp" && node.op === "%" || node.type === "Call" && (node.func as Expr)?.type === "Attribute" && (node.func as Expr).attr === "format") {
      const lead = literalLead(node)
      if (lead && !/^(?:https?:)?\/\/$/i.test(lead.trim())) return false
      return true
    }
    // A variable: what it was last assigned above (url = f"https://api.example.com/{q}").
    if (node.type === "Name") {
      const lines = linesOf(this.content)
      const re = new RegExp(`^\\s*${String(node.id)}\\s*(?::[^=]+)?=\\s*(.+)$`)
      for (let i = line - 2; i >= Math.max(0, line - 80); i--) {
        const m = re.exec(lines[i] ?? "")
        if (!m) continue
        const body = parsePython(m[1])
        const e = body?.[0]?.type === "ExprStmt" ? (body[0].value as Expr) : undefined
        if (!e) break
        shift(e, i)
        return this.hostFromInput(e, env, i + 1, depth + 1)
      }
      return true
    }
    return !literalLead(node)
  }

  /** A redirect target that can leave the site: not a path on our own origin. */
  private leavesSite(node: Expr | undefined): boolean {
    if (!node) return false
    const lead = literalLead(node)
    // "/" + x: pieces that cannot bring a second slash were marked when the text was put together.
    if (!lead || lead === "/" && node.type !== "Str" || lead === "/" && node.type === "Str" && ((node.parts as Expr[]) ?? []).length > 0) return true
    return !siteFixed(lead) && !(lead.startsWith("/") && !lead.startsWith("//") && !lead.startsWith("/\\")) && !/^\?|^#/.test(lead) && !/^https?:\/\/[^/{%]/.test(lead)
  }

  /** The only check on the redirect target is one that `//evil.com` passes. */
  private weakRedirect(line: number, f: Fact): boolean {
    const first = f.steps.find((x) => x.file === this.file && x.line > 0)?.line ?? line
    return weakRedirectCheck(linesOf(this.content).slice(first <= line && line - first <= 200 ? first - 1 : Math.max(0, line - 41), line).join("\n"))
  }

  /** The only thing between the input and the file is a prefix comparison that a sibling directory passes. */
  private weakPrefix(line: number, f: Fact): boolean {
    const first = f.steps.find((x) => x.file === this.file && x.line > 0)?.line ?? line
    return weakPrefixCheck(linesOf(this.content).slice(first <= line && line - first <= 200 ? first - 1 : Math.max(0, line - 41), line).join("\n"), this.content)
  }

  private texts = new Map<string, { line: number; value: string }[]>()
  /** The text a name was given last above this line: `sql = "… {id}"`, then `sql.format(id=x)`. */
  private known(of: Expr, line: number): Expr {
    if (of?.type !== "Name" && !(of?.type === "Attribute" && /^(?:self|cls)$/.test(text(of.value as Expr)))) return of
    const name = text(of)
    let all = this.texts.get(name)
    if (!all) {
      all = []
      const at = new RegExp(`^[ \\t]*${name.replace(/\W/g, "\\$&")}[ \\t]*(?::[^=\\n]+)?=(?!=)[ \\t]*`, "gm")
      const start = of.type === "Attribute" ? new RegExp(`^[ \\t]*(?:self\\.|cls\\.)?${name.replace(/^\w+\./, "")}[ \\t]*(?::[^=\\n]+)?=(?!=)[ \\t]*`, "gm") : at
      for (const m of this.content.matchAll(start)) {
        const rest = this.content.slice(m.index + m[0].length, m.index + m[0].length + 20_000)
        // One string, or several in brackets written one after another. f"…" is pasted where it stands.
        const piece = /^(?:\s|\\\n|\()*[rRbBuU]{0,2}(?:"""([\s\S]*?)"""|'''([\s\S]*?)'''|"((?:[^"\\\n]|\\[\s\S])*)"|'((?:[^'\\\n]|\\[\s\S])*)')/
        let value = "", left = rest, found = false
        for (let p = piece.exec(left); p; p = /^\s*\(/.test(rest) ? piece.exec(left) : null) { found = true; value += p[1] ?? p[2] ?? p[3] ?? p[4] ?? ""; left = left.slice(p[0].length) }
        // Anything else given to the name hides the text above it.
        all.push({ line: this.content.slice(0, m.index).split("\n").length, value: found && /^\s*(?:\)|#|$)/m.test(left.slice(0, 200).split("\n").slice(0, 2).join("\n")) ? value : "\0" })
      }
      this.texts.set(name, all)
    }
    const last = all.filter((x) => x.line < line).pop() ?? (of.type === "Attribute" ? all[all.length - 1] : undefined)
    return last && last.value !== "\0" ? { type: "Str", value: last.value, line: of.line } as unknown as Expr : of
  }

  /** `env.get_template("a.html").render(…)`, or the variable it was put in. */
  private loadedTemplate(of: Expr | undefined, line: number): string | undefined {
    if (of?.type === "Call" && /get_template$/.test(text(of.func as Expr))) {
      const a = ((of.args as PyNode[]) ?? [])[0], v = (a?.value ?? a) as Expr | undefined
      return v?.type === "Str" ? String(v.value) : undefined
    }
    if (of?.type !== "Name" && of?.type !== "Attribute") return undefined
    const made = new RegExp(`(?<![\\w.])${text(of).replace(/\W/g, "\\$&")}\\s*=\\s*[\\w.]*get_template\\(\\s*['"]([^'"]+)['"]`)
    const lines = linesOf(this.content)
    for (let i = Math.min(line, lines.length) - 1; i >= 0; i--) { const m = made.exec(lines[i]!); if (m) return m[1] }
    return undefined
  }

  /** What a template prints without escaping, of the values it is given. */
  private view(name: string, given: Value, at: PyNode, label: string, unescaped = false) {
    if (!given.length) return
    for (const h of this.project.views.raw(name, this.file, unescaped)) {
      // A Django form in a template prints its labels and widgets, which it escapes itself.
      const v = h.path.reduce<Value>((cur, k) => pick(cur, k), given).filter((f) => !f.steps.some((x) => /Form(?:Set)?\(\)$/.test(x.text)))
        // A link of ours, or to a site that was checked.
        .filter((f) => h.where !== "link" || !f.safe.has("redirect") && !guardedNear(this.content, at.line, f.src, "redirect", f.steps.find((x) => x.file === this.file && x.line > 0)?.line, f.steps.filter((x) => x.file === this.file).map((x) => x.text)))
      if (v.length) this.sink("xss", withStep(v, { line: h.line, text: h.text, file: h.file }), at, label)
    }
  }

  sink(kind: Kind, v: Value, at: PyNode, label: string) {
    const line = at.line
    for (const f of v) {
      if (f.safe.has(kind)) continue
      // Library mode: only text that is pasted into SQL, a shell line or code; a path or URL from the caller is the API.
      if (f.lib && (!LIB_KINDS.has(kind) || /\[program/.test(label))) continue
      this.project.report({
        kind, file: this.file, line, sink: label,
        fact: { ...f, steps: [...f.steps, { line, text: label, file: this.file }] },
        guarded: !!f.doubt || (kind === "file" && this.project.confines(this.content, this.file, line, f.steps)) ||
          guardedNear(this.content, line, f.src, kind, f.steps.find((x) => x.file === this.file && x.line > 0)?.line, f.steps.filter((x) => x.file === this.file).map((x) => x.text)) ||
          // A check inside a helper on the way (another file): the 30 lines above each step there.
          // A check inside a helper on the way (another file): around each step there, the early-return
          // guard often sits just below the parameter (`if not SAFE.match(x): return None`).
          f.steps.some((st) => st.line > 0 && guardedNear(this.project.contents.get(st.file) ?? "", st.file === this.file ? Math.min(st.line + 12, Math.max(line, st.line)) : st.line + 12, f.src, kind, Math.max(1, st.line - 30), f.steps.filter((x) => x.file === st.file).map((x) => x.text))),
        ...((kind === "file" && this.weakPrefix(line, f)) || (kind === "redirect" && this.weakRedirect(line, f)) ? { prefix: true } : {}),
      })
    }
  }
}

/** A check above the sink on the same value: allowlist, regex, path containment, host check. */
export function guardedNear(content: string, line: number, src: string, kind: Kind, from?: number, names: string[] = []): boolean {
  const start = from && from <= line && line - from <= 600 ? from - 1 : Math.max(0, line - 41)
  const window = above(content, start, line)
  const srcKey = /\['([^']+)'\]|\("([^"]+)"\)|\('([^']+)'\)|\["([^"]+)"\]/.exec(src)?.slice(1).find(Boolean) ?? src.split(".").pop()?.replace(/\(.*$/, "") ?? ""
  const keys = [...new Set([srcKey, ...names.filter((n) => /^[A-Za-z_]\w{2,}$/.test(n))])]
  return keys.some((key) => guardedBy(window, key, kind, content))
}

function guardedBy(window: string, key: string, kind: Kind, content = window): boolean {
  const k = key.replace(/[^\w]/g, "")
  // Containment: a resolved path compared with its base (a bare `.startswith('/features/')` routes, it does not confine).
  if (kind === "file" && /os\.path\.commonpath|os\.path\.commonprefix|is_relative_to|relative_to\s*\(|\bin\s+[^\n:]*\.parents\b|(?:realpath|abspath|normpath|resolve)\([^\n]*\)[\s\S]{0,400}?\.startswith\s*\(|\.\.['"]\s+(?:not\s+)?in\b|safe_join/.test(window)) return true
  if (kind === "redirect" && /url_has_allowed_host_and_scheme|\bis_(?:safe|allowed|trusted|local|internal|same)_\w*(?:url|domain|host|site|origin|redirect)\w*\s*\(|\.netloc\b|\.startswith\s*\(\s*['"]\/|urlparse\(/.test(window)) return true
  if (kind === "ssrf" && /\.netloc\b|\.hostname\b|ALLOWED_\w*HOSTS|allowed_\w*hosts|ipaddress\.|is_private/.test(window)) return true
  if (!k || k.length < 3) return false
  // A validating call on the value (`_validate_filename(filename, …)`, `check_name(name)`).
  // _validate_redirect_uri(session, client_id, redirect_uri): the name says which argument it is about.
  if (kind === "redirect" && new RegExp(`\\b\\w*(?:validate|check|verify|is_(?:safe|allowed|valid|registered))\\w*(?:redirect|return|next|ur[il])\\w*\\([^()\\n]*\\b${k}\\b`).test(window)) return true
  if (new RegExp(`\\b_*(?:validate|check|verify|ensure|assert|sanitize|is_(?:safe|allowed|valid|local|relative|internal|same))\\w*\\(\\s*${k}\\b`).test(window)) return true
  // `if x not in ALLOWED:` / `if x in (…)` / `assert x in …`
  if (new RegExp(`(?:\\b(?:if|elif|assert|and|or|not|while)\\s+|\\(\\s*)[\\w.]*\\b${k}\\b\\s+(?:not\\s+)?in\\s+[\\w.\\[({]`).test(window)) return true
  // `re.match(r'^\\w+$', x)` / `x.isalnum()` / `x.isdigit()`
  // Only as a condition: `if not re.fullmatch(r'\\w+', x):` — a search that extracts from the value is not a check.
  if (new RegExp(`\\b(?:if|elif|assert|and|or)\\s+(?:not\\s+)?${k}\\.(?:isalnum|isdigit|isidentifier|isnumeric|isdecimal|isalpha)\\(\\)`).test(window)) return true
  for (const m of window.matchAll(new RegExp(`\\b(?:if|elif|assert|and|or)\\s+(?:not\\s+)?(?:re\\.(match|fullmatch)\\(\\s*(?:r?(["'])((?:(?!\\2)[^\\\\\\n]|\\\\.)+)\\2|([\\w.]+))\\s*,[^\\n]*\\b${k}\\b|([\\w.]+)\\.(match|fullmatch)\\(\\s*${k}\\b)`, "g"))) {
    const name = m[4] ?? m[5]
    const pattern = m[3] ?? (/^\w+$/.test(name ?? "") ? constPattern(name!, content) : undefined)
    if (pattern === undefined ? patternName(name ?? "") || kind === "ssrf" || kind === "redirect" : mayGuard(whole(m[1] ?? m[6], pattern), kind)) return true
  }
  return false
}

/** The block never falls through: it ends in return or raise. */
function leaves(b: Stmt[]): boolean {
  const s = b?.at(-1)
  if (!s) return false
  if (s.type === "Return" || s.type === "Raise") return true
  if (s.type === "ExprStmt" && (s.value as Expr)?.type === "Call" && /^(?:(?:flask\.)?abort|(?:sys\.)?exit|quit|os\._exit|self\.send_error_and_exit|pytest\.fail)$/.test(text((s.value as Expr).func as Expr))) return true
  return s.type === "If" && leaves((s.body as Stmt[]) ?? []) && leaves((s.orelse as Stmt[]) ?? [])
}

/** Re-number a node parsed out of one line so its lines match the file (line index i → line i+1). */
function shift(n: unknown, i: number) {
  if (!n || typeof n !== "object") return
  if (Array.isArray(n)) { for (const c of n) shift(c, i); return }
  const node = n as PyNode
  if (typeof node.line === "number") node.line += i
  for (const [k, v] of Object.entries(node)) if (k !== "line" && v && typeof v === "object") shift(v, i)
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

const LIB_KINDS = new Set<Kind>(["sql", "cmd", "code"])
const isPublic = (name: string) => name === "__init__" || name === "__call__" || !name.startsWith("_")
/** A text-like parameter: not self, not typed as a number or an object, not defaulting to a number or flag. */
function libParam(p: PyNode): boolean {
  const name = String(p.name)
  if (p.kind !== "pos" && p.kind !== "kwonly") return false
  if (/^(?:self|cls|mcs|request|req|ctx|context|config|cfg|settings|options|opts|logger|log|session|conn|connection|cursor|engine|db|client|model|callback|cb|fn|func)$/.test(name)) return false
  const ann = annText(p.annotation as Expr)
  if (ann && !/^(?:str|Optional\[str\]|str \| None|Any|Text|AnyStr|Union\[str[^\]]*\])$/.test(ann)) return false
  const d = p.default as Expr | undefined
  if (d && (d.type === "Num" || d.type === "Const" && d.value !== "None" || d.type === "Dict" || d.type === "List" || d.type === "Tuple")) return false
  return true
}

/** `@mcp.tool()`, `@server.tool`, `@tool`: a function an AI agent calls. */
const isTool = (fn: Stmt): boolean => ((fn.decorators as Expr[]) ?? []).some((d) => /^(?:\w*(?:mcp|server|agent|app)\w*\.(?:tool|call_tool)|tool|function_tool)$/i.test(text(d.type === "Call" ? (d.func as Expr) : d)))

const ROOT = /@(?:\w+\.)?(?:function_)?tool\b|parse_args|\b(?:request|req)\b|RequestHandler|\binfo\b|@\w+\.(?:route|get|post|put|patch|delete)\b|get_argument|get_query_argument|self\.request|\b(?:streamlit|gradio|whitelist|FieldStorage|websockets|falcon|cherrypy|socketio|telebot|telegram|aiogram|discord|strawberry|dash)\b|def \w*handler\(event|\.accept\(\)|\.receive_(?:text|json|bytes)\(|cleaned_data/

/** Members only an HTTP request has, whatever framework the function handed `request` belongs to. */
const REQ_ONLY = /^(?:GET|POST|FILES|COOKIES|META|values|form)$/

export const pyTaintScanner: Scanner = {
  id: "py-taint",
  category: "security",
  async run(ctx: ScanContext): Promise<Issue[]> {
    const project = new Project()
    const names = new Set(ctx.files.map((f) => f.replace(/\\/g, "/")))
    const files: { file: string; content: string; body: Stmt[] }[] = []
    for (const file of ctx.files) {
      const norm = file.replace(/\\/g, "/")
      if (!PY_FILE.test(norm) || SKIP_PATH.test(norm) || devScript(norm, names)) continue
      if (files.length >= MAX_FILES) break
      const size = await ctx.fileSize?.(file)
      if (size != null && size > MAX_BYTES) continue
      const content = await ctx.readFile(file)
      if (!content || !worthReading(norm, content)) continue
      const body = parsePython(content)
      if (!body) continue
      index(project, body, norm, content)
      project.modules.add(norm, content, body)
      project.contents.set(norm, content)
      files.push({ file: norm, content, body })
    }
    project.views = await readViews(ctx, project.contents.values(), /\b(?:render\w*|TemplateResponse|template)\(/)
    // What is left on `g` before the request is read by the views after it.
    const first = files.filter((f) => /\b(?:g|request\.state)\.\w+\s*=[^=]/.test(f.content))
    for (const f of first.length ? [...first, ...files.filter((x) => !first.includes(x))] : files) {
      if (project.work > MAX_WORK) break
      project.budget = ROOT_WORK
      const c = new Ctx(project, f.file, f.content, 0, new Set())
      c.lib = !ROOT.test(f.content)
      c.fn({ type: "FunctionDef", line: 0, name: "<module>", params: [], body: f.body, decorators: [] }, [], new EnvMap())
    }

    let oldFlask = false
    for (const file of ctx.files) if (/^(?:[^/]+\/)?(?:requirements[\w.-]*\.(?:txt|in)|pyproject\.toml|setup\.(?:py|cfg)|Pipfile)$/.test(file.replace(/\\/g, "/")) && !oldFlask) oldFlask = OLD_FLASK.test((await ctx.readFile(file)) ?? "")
    // Error handlers once more, now that it is known what the views raise.
    if (project.thrown.length) for (const f of files) {
      if (project.work > MAX_WORK) break
      if (!/errorhandler\(|exception_handler\(/.test(f.content)) continue
      project.budget = ROOT_WORK
      new Ctx(project, f.file, f.content, 0, new Set()).fn({ type: "FunctionDef", line: 0, name: "<module>", params: [], body: f.body, decorators: [] }, [], new EnvMap())
    }
    const world = pyWorld(project.modules, new Map(files.map((x) => [x.file, x.body])))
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
        const roots = [...new Set([...pyRoot(own.body, file, from.line), ...(sink ? pyRoot(sink.body, f.file, f.line) : [])])]
        return holeIn(world, roots, { file: f.file, line: f.line, src: f.fact.src, params: new Set([f.fact.src, f.fact.src.split(/[ (]/).at(-1) ?? "", ...(held?.line === from.line ? [held.text] : [])]), call, born: held && { name: held.text, line: held.line, file: held.file ?? f.file } }, f.kind as "redirect" | "ssrf", text, rawBackslash(f.sink, sink?.content ?? "", oldFlask))
      } catch (e) {
        ctx.log(`[py-taint] ${f.file}:${f.line}: check not tried: ${e instanceof Error ? e.message : String(e)}`)
        return undefined
      }
    }

    const judge = roles("py", project.contents)
    const byPlace = new Map<string, Finding[]>()
    for (const f of project.findings) if (!f.fact.doubt && !(f.fact.lib)) { const k = `${f.kind}:${f.file}:${f.line}`; byPlace.set(k, [...(byPlace.get(k) ?? []), f]) }
    const issues: Issue[] = []
    const byId = new Map<string, Issue>(), shared = new Map<Issue, string>()
    for (const f of project.findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || doubts(a) - doubts(b))) {
      const hole = f.guarded && (f.kind === "redirect" || f.kind === "ssrf") ? tried(f) : undefined
      if (f.fact.doubt && !hole && f.kind !== "xss") continue
      const hops = !hole && f.kind === "ssrf" && f.guarded && redirectsFollowed("py-taint", project.contents, f.fact.steps, f)
      const rule = hops ? redirectRule("py-taint") : f.kind === "redirect" && hole?.blocked ? { ...RULES[f.kind], ...WEAK_REDIRECT_RULE } : f.prefix && f.guarded && !hole ? { ...RULES[f.kind], ...(f.kind === "redirect" ? WEAK_REDIRECT_RULE : PREFIX_RULE) } : RULES[f.kind]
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
      let confidence: Issue["confidence"] = f.guarded ? "low" : crossFile ? "medium" : "high"
      // One URL segment can only be `..`: one level up, with the rest of the path still ours.
      if (f.kind === "file" && f.fact.segment) confidence = "low"
      // Library mode: whether a caller passes untrusted text is not known here.
      if (f.fact.lib) confidence = "low"
      // File and network tools of an AI agent do what they are asked: only a missing boundary makes it a bug.
      if (f.fact.tool) confidence = f.guarded || f.kind === "file" || f.kind === "ssrf" || f.kind === "code" ? "low" : "medium"
      // A visitor of a UI app, a chat member or a socket peer: who may write there is not in the code.
      if (f.fact.weak && confidence === "high") confidence = "medium"
      // The address of the user's own model provider, given together with their own key; or typed into a Streamlit page.
      if (f.kind === "ssrf" && (/^app input st\b/.test(f.fact.src) || f.fact.steps.some((s) => /\b(?:api_)?base(?:_url)?$/.test(s.text)) && /\bapi_?key\b|\bprovider\b/i.test(project.contents.get(f.fact.steps[0]?.file ?? f.file) ?? ""))) confidence = "low"
      if (f.kind === "redirect" && f.prefix && f.guarded && !f.fact.lib && !f.fact.tool) confidence = "medium"
      if (f.kind === "redirect" && f.fact.ownPath && confidence === "high") confidence = "medium"
      // Headers, cookies and the request's own URL are set by the attacker in their own request:
      // reflecting them back needs another bug first.
      if ((f.kind === "xss" || f.kind === "redirect") && /\.(?:headers|cookies|COOKIES|META)\b|get_cookie|\.(?:path|url|full_path)$/.test(f.fact.src) && !f.fact.ownPath && confidence !== "low") confidence = "low"
      if (f.kind === "file" && f.prefix && f.guarded && !f.fact.segment && !f.fact.lib) confidence = "medium"
      if ((hops || hole) && !f.fact.lib) confidence = "medium"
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
    if (issues.length >= MAX_FINDINGS) ctx.log(`[py-taint] stopped at ${MAX_FINDINGS} findings: the report is incomplete`)
    mergeSamePath(issues, shared)
    issues.push(...(await uploadIssues("py-taint", project.contents, (f, l) => ctx.git.blameAgeDays(f, l), issues)))
    issues.push(...(await accessIssues("py-taint", project.contents, (f, l) => ctx.git.blameAgeDays(f, l))))
    return issues
  },
}

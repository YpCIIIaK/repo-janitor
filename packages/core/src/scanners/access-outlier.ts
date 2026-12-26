/**
 * The forgotten access check, seen without knowing the framework: most entry points of a controller ask who is
 * calling, and one that changes data does not.
 *
 * What a project's checks look like is taken from the project itself: the neighbours of the handler (methods of the
 * same class, routes of the same router, scripts of the same folder) name the check, and a handler is reported only
 * when they agree and nothing in it, or in the helpers it calls, looks like a decision about the caller.
 */
import type { Issue } from "../schema"

export interface Handler {
  file: string
  line: number
  name: string
  /** Decorators, attributes, middleware, signature. */
  head: string
  body: string
  /** The verb it answers to, when the code says so. */
  verb?: string
}
export interface Outlier { file: string; line: number; name: string; check: string; peers: number; guarded: number; writes: boolean; example: string; scope: "handlers" | "files"; /** Worth showing by default: its neighbours all but agree, and it changes data or gives out what the request names. On advisories and ordinary apps about half of these were real; the rest is for --all. */ shown: boolean }

/** The request names the thing that is handed back: by id, by file name, as a bound model. */
const PICKS = /<(?:\w+:)?\w*(?:id|uuid|name|slug|key|path)\w*>|\{\w*(?:id|uuid|name|slug|key|path)\w*(?::\w+)?\}|:\w*(?:id|uuid|name|slug|key|path)\w*|(?:input|get|query|post|integer|param)\(\s*['"]\w*(?:_?ids?|uuid)['"]|\$_(?:GET|POST|REQUEST)\[\s*['"]\w*(?:_?ids?|uuid)['"]/i
const MODEL = /[(,]\s*(?!Request\b|\w*Request\b|\w*Service\b|\w*Repository\b|\w*Manager\b|\w*Interface\b|\w*Generat\w*|int\b|string\b|bool\b|array\b|Response\b)[A-Z]\w+\s+\$\w+/

const TESTS = /(?:^|\/)(?:tests?|__tests__|spec|testing|fixtures?|examples?|docs?|demos?|samples?|migrations?|stubs?)\/|[._-](?:test|spec)\.\w+$|(?:^|\/)test_/i
/** A call, decorator or middleware whose name is a question about the caller. */
const NAMES = [
  /authori[sz]|permission|privilege|(?:^|_)acl(?:_|$)|Acl\b|(?:^|_)perms?(?:_|$)|isGranted|denyAccess|accessDenied|accessforbidden|restrictedArea|policy_?scope|(?:^|_)rbac|Rbac\b/i,
  /^(?:require|check|ensure|verify|assert|enforce|validate|needs?|must|deny|restrict|protect|only|allow|guard)\w*(?:admin|log_?in|logged|auth|access|roles?|owner|scopes?|rights?|capab|session|member|staff|current_?user|user_?can|api_?key|jwt|elevated)/i,
  /^(?:is|has|user_?(?:is|has|can)|_?can|cannot|may)_?(?:\w*(?:admin|logged|auth|role|access|owner|right|scope|moderator|staff|member|allowed|superuser|manager|editor))/i,
  /^(?:can|cannot|allows|denies|canAny|assertCan|canView|canEdit|canDelete|canCreate|canManage|can[A-Z]\w*|user_can\w*)$/,
  /(?:login|auth|jwt|token|admin|role|staff|superuser|owner|session|scope|user|member|key|viewer|editor|reviewer|manager|moderator|permission|access)s?_required|^(?:requires_?\w*|roles?|usesGuards?|UseGuards|authenticated?|authenticateToken|auth(?:Middleware|Guard|Required)?|protect(?:ed)?|jwtAuth|isAuth\w*|adminOnly|admin|loggedIn)$/i,
  /^get_(?:current|verified|admin|authenticated|active|auth)\w*user\w*$|^(?:current_active_user|current_user|current_user_can\w*|getAuthenticatedUser|getServerSession|getSession|getCurrentUser|validateRequest|access_ensure\w*|access_has\w*|has_capability|require_capability|require_sesskey)$/i,
]
const NOT_CHECKS = /cleanup|_db_|dbSession|(?:allowed|valid|safe)\w*(?:file|ext|type|path|mime|image|url|origin|host)|Exception$|Error$|_error$|^test|^(?:validateEmail|checkbox\w*|authorName|authors?|is_?author_?name|getPermissions?|set\w*|add\w*|sync\w*|create\w*|update\w*|delete\w*|remove\w*|list\w*|load\w*|store\w*|save\w*|grant\w*|revoke\w*|assign\w*|give\w*|edit\w*|log(?:in|out)|authenticate_?user|permissions|new\w*|find\w*|fetch\w*|make\w*|oauth\w*|author\w*Url|get(?!_?(?:current|verified|admin|auth|session|server|active))\w*)$/i
/** The answer to a caller who may not. */
const REFUSES = /\b(?:401|403)\b|unauthori[sz]ed|forbidden|access[ _]denied|not[ _]allowed to|permission|PermissionDenied/i
/** The caller is looked at: their own rows, their own id. */
const CALLER = /\bauth\(\)|\b(?:user|account|actor|caller)_?[iI]d\s*=\s*(?:c|ctx|context|req|request)\.(?:req\.)?(?:header|get)\(|\bAuth::|\bcurrent_?[uU]ser\b|\breq(?:uest)?\.(?:user|auth|session|account|admin|jwt)\b|\bg\.user\b|\bctx\.(?:state\.)?(?:user|session|auth)\b|->user\(\)|->getUser\(\)|->getIdentity\(\)|\bUser::(?:getId|isLogged|isAdmin)|\$_SESSION\b|\bsession\s*\[|\bself\.(?:current_user|user|get_current_user)\b|\bget_current_user\b|\bgetSession\b|\buser_?id\s*[!=]==?|\$(?:this->)?(?:current)?[uU]ser->(?:id|rights|has|can|admin)|res\.locals\.(?:user|session)|->isAdmin|webhook|signature|hash_equals|compare_digest|timingSafeEqual|\bsecret\b|\bapi_?key\b|\b(?:api|cms|current|this|logged|auth|request)_?user\b|\b(?:user|principal|identity|actor|caller|subject|account|viewer|tenant|session)\s*[:=]|\b(?:subject|user|identity|principal|actor|caller)_(?:of|id|from)\b|request\.state|\w*(?:owned|ownable|_guard|guard_|may_|can_)\w*\s*\(|isUserConnected|abort_unless|->own\w*\(|\w*allowed\w*\s*\(|(?:by|where)\w*\(\s*['"]?token|Depends\(\s*\w*(?:admin|scope|user|auth|tenant|perm|verify|require|guard)|\bsigned|isInternal|\w*(?:Is|is)Admin|\bvisible\(|_token\b(?=\s*\()|@\w*(?:token|auth|key|sign|perm|role|scope)\w*/i
/** Entry points a stranger is meant to call. */
const OPEN = /log_?(?:in|out)|sign_?(?:in|up|out)|register|registration|forgot|reset|recover|activat|confirm|verif|callback|webhook|hook|health|ping|heartbeat|captcha|csrf|oauth|sso|saml|oidc|public|guest|anonym|unsubscribe|subscribe|contact|feedback|error|not_?found|index_?page|home|landing|token|refresh|install|setup|welcome|locale|language|lang|theme|ipn|payment|checkout|cart|track|metric|robots|sitemap|feed|rss|cron|password|invit|session|share|^(?:options|head|__)/i
const WRITES = /(?:->|::|\.)(?:save|saveOrFail|delete|destroy|forceDelete|update\w*|insert\w*|create\w*|store\w*|remove\w*|persist|attach|detach|sync|truncate|upsert|findOneAndUpdate|findByIdAnd\w+|deleteOne|deleteMany|bulk_create|commit|add|write\w*|set\w*|put|publish|enable|disable|restore|move|rename|import\w*|execute)\s*\(|\b(?:unlink|file_put_contents|move_uploaded_file|delete_\w+|update_\w+|save_\w+|remove_\w+|create_\w+)\s*\(|\b(?:DELETE\s+FROM|INSERT\s+INTO|UPDATE\s+\S+\s+SET)\b/
const WRITE_NAME = /(?:^|_|action)(?:save|delete|destroy|update|create|store|remove|edit|add|set|move|reorder|import|upload|enable|disable|restore|duplicate|copy|clone|approve|reject|assign|bulk|publish|toggle|clear|purge|run|execute|send|change|modify|insert|put|patch|post)/i

/** Text with strings and comments blanked, same length: brackets in it are brackets. */
export function blank(src: string, lang: "php" | "js" | "py"): string {
  const out = src.split("")
  const wipe = (a: number, b: number) => { for (let i = a; i < b && i < out.length; i++) if (out[i] !== "\n") out[i] = " " }
  let i = 0
  while (i < src.length) {
    const c = src[i]!, two = src.slice(i, i + 2)
    if (lang === "py" ? c === "#" : two === "//" || (lang === "php" && c === "#" && src[i + 1] !== "[")) {
      let e = src.indexOf("\n", i); if (e < 0) e = src.length
      wipe(i, e); i = e
    } else if (lang !== "py" && two === "/*") {
      let e = src.indexOf("*/", i + 2); e = e < 0 ? src.length : e + 2
      wipe(i, e); i = e
    } else if (lang === "py" && (src.startsWith('"""', i) || src.startsWith("'''", i))) {
      let e = src.indexOf(src.slice(i, i + 3), i + 3); e = e < 0 ? src.length : e + 3
      wipe(i, e); i = e
    } else if (c === '"' || c === "'" || (c === "`" && lang === "js")) {
      let e = i + 1
      while (e < src.length && src[e] !== c && !(src[e] === "\n" && lang !== "php" && c !== "`")) e += src[e] === "\\" ? 2 : 1
      wipe(i + 1, e); i = e + 1
    } else if (lang === "js" && c === "/" && /[(,=:[!&|?{};\n]\s*$/.test(src.slice(Math.max(0, i - 12), i))) {
      const m = /^\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[a-z]*/.exec(src.slice(i, i + 400))
      if (m) { wipe(i + 1, i + m[0].length - 1); i += m[0].length } else i++
    } else i++
  }
  return out.join("")
}

/** The code without its comments; annotations that carry the check stay. */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\/|(?<![:'"\\\w])\/\/[^\n]*|(?<=^|\s)#(?!\[)[^\n]*|"{3}[\s\S]*?"{3}/g, (c) => c.split("\n").filter((l) => /@(?:Is_?Granted|Security|RequiresPermission|PreAuthorize|Secure)\b/i.test(l)).join("\n"))
}

/** The index after the bracket that closes the one at `open`. */
function closing(masked: string, open: number): number {
  let depth = 0
  for (let i = open; i < masked.length; i++) {
    const c = masked[i]
    if (c === "{" || c === "(" || c === "[") depth++
    else if (c === "}" || c === ")" || c === "]") { if (--depth === 0) return i + 1 }
  }
  return masked.length
}

const lineAt = (s: string, at: number) => { let n = 1; for (let i = s.indexOf("\n"); i >= 0 && i < at; i = s.indexOf("\n", i + 1)) n++; return n }

/** Names called, used as decorators or passed as middleware that ask about the caller. */
export function checksIn(text: string): string[] {
  const out = new Set<string>()
  for (const m of text.replace(/\b(?:Depends|Security|partial|as_view)\(\s*([\w.]+)/g, (a, n) => `${a} ${n.split(".").at(-1)}() `).matchAll(/(?<![\w$])([A-Za-z_]\w*)(?=\s*\()|@([\w.]+)|#\[\\?([\w\\]+)/g)) {
    const name = (m[1] ?? m[2]?.split(".").at(-1) ?? m[3]?.split("\\").at(-1) ?? "")
    if (name && !NOT_CHECKS.test(name) && NAMES.some((r) => r.test(name))) out.add(name)
    // `@admin_permission.require(...)`
    else if (m[2] && m[2].split(".").some((p) => NAMES[0]!.test(p) || NAMES[4]!.test(p))) out.add(m[2])
  }
  return [...out]
}

export interface Group { key: string; /** The class it extends. */ parent?: string; handlers: Handler[]; /** checks that run before every handler of the group */ shared: string; helpers: Map<string, string> }

function phpGroups(file: string, src: string): Group[] {
  const masked = blank(src, "php"), out: Group[] = []
  for (const c of masked.matchAll(/\bclass\s+(\w+)([^{;]*)\{/g)) {
    const open = c.index + c[0].length - 1, end = closing(masked, open)
    if (!/Controller|Handler$|Resource$|Api$|Endpoint|Action$|^action[A-Z]/.test(c[1]!) && !/Controller/.test(c[2]!) && !/#\[\\?(?:\w+\\)*Route/.test(masked.slice(open, end))) continue
    const helpers = new Map<string, string>(), handlers: Handler[] = []
    let shared = src.slice(Math.max(0, masked.lastIndexOf("}", c.index)), c.index), last = open + 1
    for (const f of masked.slice(open, end).matchAll(/((?:\b(?:public|protected|private|static|final|abstract)\s+)*)function\s+&?(\w+)\s*\(/g)) {
      const at = open + f.index
      if (at < last) continue
      const sig = closing(masked, at + f[0].length - 1), brace = /^[^{;]*\{/.exec(masked.slice(sig, sig + 300))
      if (!brace) continue
      const from = sig + brace[0].length - 1, to = closing(masked, from), body = src.slice(from, to), name = f[2]!
      helpers.set(name.toLowerCase(), body)
      const head = src.slice(last, sig)
      last = to
      if (/^(?:__construct|init|initialize|beforeAction|beforeFilter|behaviors|preDispatch|onKernelController\w*|boot|middleware|access|accessRules|setup|before|_remap)$/i.test(name)) { shared += body; continue }
      if (/private|protected|abstract|static/.test(f[1]!) || name.startsWith("_") && name !== "__invoke" || /^(?:get|set|is|has)[A-Z]\w*$/.test(name) && !/Route|Action$/.test(head + name)) continue
      handlers.push({ file, line: lineAt(src, at), name, head, body, verb: /methods\s*[:=]\s*[[{]?\s*['"](\w+)/i.exec(head)?.[1] })
    }
    const routed = handlers.filter((h) => /#\[\\?(?:\w+\\)*(?:Route|Get|Post|Put|Patch|Delete)\b|@(?:\w+\\)*Route\b/.test(h.head))
    if (routed.length) handlers.splice(0, handlers.length, ...routed)
    out.push({ key: `${file}#${c[1]}`, handlers, shared, helpers, parent: /\bextends\s+\\?(?:\w+\\)*(\w+)/.exec(c[2]!)?.[1] })
  }
  return out
}

function pyGroups(file: string, src: string): Group[] {
  const masked = blank(src, "py"), lines = src.split("\n"), mask = masked.split("\n")
  const helpers = new Map<string, string>(), routes: Handler[] = [], classes = new Map<string, Group>()
  let cls: { name: string; indent: number; web: boolean } | undefined
  for (let i = 0; i < mask.length; i++) {
    const l = mask[i]!
    const c = /^(\s*)class\s+(\w+)\s*(\([^)]*\))?/.exec(l)
    if (c) {
      cls = { name: c[2]!, indent: c[1]!.length, web: /View|Resource|Handler|ViewSet|Controller|Endpoint|MethodView/.test(c[3] ?? "") }
      let j = i + 1; while (j < mask.length && (!mask[j]!.trim() || /^\s*(\w+\s*=|['"\])}])/.test(mask[j]!)) && j < i + 40) j++
      let k = i; while (k > 0 && /^\s*@/.test(mask[k - 1]!)) k--
      if (cls.web) classes.set(cls.name, { key: `${file}#${cls.name}`, handlers: [], shared: lines.slice(k, j).join("\n") + (c[3] && /Permission|LoginRequired|Protected|Admin|Auth/.test(c[3]) ? " authorize()" : ""), helpers })
      continue
    }
    const d = /^(\s*)(?:async\s+)?def\s+(\w+)\s*\(/.exec(l)
    if (!d) { if (cls && l.trim() && /^\s*/.exec(l)![0].length <= cls.indent && !/^\s*[)\]}@]/.test(l)) cls = undefined; continue }
    const indent = d[1]!.length
    if (cls && indent <= cls.indent) cls = undefined
    let top = i
    while (top > 0 && (/^\s*@/.test(mask[top - 1]!) || (/^\s*[)\]}'"\w]/.test(mask[top - 1]!) && multi(mask, top - 1, indent)))) top--
    let j = i + 1
    while (j < mask.length && (!mask[j]!.trim() || /^\s*/.exec(mask[j]!)![0].length > indent || /^\s*\)/.test(mask[j]!))) j++
    const text = lines.slice(i, j).join("\n"), colon = text.search(/\)\s*(?:->[^:\n]+)?:\s*(?:\n|$|#)/)
    const deco = lines.slice(top, i).join("\n"), head = `${deco}\n${text.slice(0, colon + 1)}`, body = text.slice(colon + 1)
    helpers.set(d[2]!.toLowerCase(), body)
    const verb = /\.(post|put|patch|delete|get)\s*\(/i.exec(deco)?.[1] ?? /methods\s*=\s*[[({]\s*['"](\w+)/i.exec(deco)?.[1]
    const h: Handler = { file, line: i + 1, name: d[2]!, head, body, verb }
    const web = cls && classes.get(cls.name)
    if (web && /^(?:get|post|put|patch|delete|list|create|update|destroy|partial_update|retrieve)$/.test(d[2]!)) web.handlers.push({ ...h, name: `${cls!.name}.${d[2]}`, verb: d[2] })
    else if (web && /^(?:prepare|dispatch|initial|check_permissions|before_request)$/.test(d[2]!)) web.shared += body
    else if (/@\w[\w.]*\.(?:route|get|post|put|patch|delete|api_route|expose)\s*\(|@(?:expose|route|api_view|action)\b/.test(deco)) routes.push(h)
  }
  const before = /@\w+\.before_request[\s\S]{0,600}/.exec(src)?.[0] ?? "", router = /\b(?:APIRouter|Blueprint)\s*\([^)]*(?:\([^)]*\)[^)]*)*\)/.exec(src)?.[0] ?? ""
  const single: Group = { key: `${file}#views`, handlers: [], shared: before + router, helpers }
  // One class per endpoint: the classes of a file are the neighbours.
  const web = [...classes.values()]
  for (const g of web) single.handlers.push(...g.handlers.map((h) => ({ ...h, head: `${g.shared}\n${h.head}` })))
  return [{ key: `${file}#routes`, handlers: routes, shared: before + router, helpers }, single]
}
/** Inside the brackets of a decorator that began above. */
function multi(mask: string[], at: number, indent: number): boolean {
  for (let k = at; k > Math.max(0, at - 15); k--) {
    if (/^\s*@/.test(mask[k]!)) { const t = mask.slice(k, at + 1).join("\n"); return (t.match(/[([{]/g)?.length ?? 0) <= (t.match(/[)\]}]/g)?.length ?? 0) && /^\s*/.exec(mask[k]!)![0].length === indent && !/\n\s*(?:def|class|return)\b/.test(t) }
    if (!mask[k]!.trim()) return false
  }
  return false
}

/** Arguments of a call, split at the top level. */
function args(src: string, masked: string, open: number, end: number): string[] {
  const out: string[] = []; let depth = 0, from = open + 1
  for (let i = open; i < end; i++) {
    const c = masked[i]
    if (c === "(" || c === "[" || c === "{") depth++
    else if (c === ")" || c === "]" || c === "}") depth--
    else if (c === "," && depth === 1) { out.push(src.slice(from, i)); from = i + 1 }
  }
  out.push(src.slice(from, end - 1))
  return out.map((a) => a.trim()).filter(Boolean)
}

/** `auth`, `requireRole('x')`, `[auth, admin]`, `passport.authenticate('jwt')` as calls, so that one reader serves all. */
const asCalls = (mw: string) => mw.replace(/(?<![\w$.'"])((?:\w+\.)*)(\w+)(?![\w$('"])/g, (m, _p, n) => `${n}()`)

function jsGroups(file: string, src: string, bodies: Map<string, string | null>): Group[] {
  const masked = blank(src, "js"), out: Group[] = [], routers = new Map<string, Group>()
  const helpers = new Map<string, string>()
  for (const f of masked.matchAll(/(?:function\s+(\w+)\s*\(|\b(?:const|let|var)\s+(\w+)\s*(?::[^=\n]+)?=\s*(?:async\s*)?(?:function\s*)?\()/g)) {
    const sig = closing(masked, f.index + f[0].length - 1), b = /^[^{;]{0,200}?\{/.exec(masked.slice(sig, sig + 200))
    if (b) helpers.set((f[1] ?? f[2])!.toLowerCase(), src.slice(sig, closing(masked, sig + b[0].length - 1)))
  }
  for (const m of masked.matchAll(/(?<![\w$.])((?:this\.)?\w+)\s*\.\s*(get|post|put|patch|delete|del|all|use)\s*(?:<[^()\n]*>)?\(/g)) {
    const [, recv, verb] = m
    if (!/app|router?s?$|server|api|fastify|express|routes/i.test(recv!)) continue
    const open = m.index + m[0].length - 1, a = args(src, masked, open, closing(masked, open))
    const g = routers.get(recv!) ?? { key: `${file}#${recv}`, handlers: [], shared: "", helpers }
    routers.set(recv!, g)
    if (verb === "use") { if (!/^['"`]/.test(a[0] ?? "")) g.shared += ` ${a.map((x) => (x.length < 200 ? asCalls(x) : x)).join("; ")}`; continue }
    const path = /^\[?\s*(['"`])([^'"`]*)\1/.exec(a[0] ?? "")
    if (!path || a.length < 2 || !path[2]!.startsWith("/")) continue
    const last = a.at(-1)!, inline = /=>|function/.test(last.slice(0, 300))
    // A handler named elsewhere: its text, when the project has one function of that name.
    const ref = /(?:^|[.(])(\w+)\)*(?:\.bind\([^)]*\))?$/.exec(last)?.[1]
    const body = inline ? last : ref ? helpers.get(ref.toLowerCase()) ?? bodies.get(ref) : undefined
    if (!body) continue
    g.handlers.push({ file, line: lineAt(src, m.index), name: `${verb!.toUpperCase()} ${path[2]}`, head: `${g.shared};${a.slice(1, -1).map((x) => (x.length < 300 ? asCalls(x) : x)).join(";")}`, body, verb })
  }
  out.push(...[...routers.values()].map((g) => ({ ...g, shared: "" })))
  // NestJS, routing-controllers: decorated methods.
  if (/@(?:Get|Post|Put|Patch|Delete)\(/.test(masked)) for (const c of masked.matchAll(/((?:@\w+(?:\((?:[^()]|\([^()]*\))*\))?\s*)*)(?:export\s+)?(?:default\s+)?class\s+(\w+)[^{]*\{/g)) {
    const open = c.index + c[0].length - 1, end = closing(masked, open)
    const g: Group = { key: `${file}#${c[2]}`, handlers: [], shared: src.slice(c.index, open), helpers }
    let last = open + 1
    for (const f of masked.slice(open, end).matchAll(/(?:^|\n)\s*(?:public\s+|private\s+|protected\s+)?(?:async\s+)?(\w+)\s*\(/g)) {
      const at = open + f.index
      if (at < last - 1 || /^(?:if|for|while|switch|catch|return|constructor)$/.test(f[1]!)) continue
      const sig = closing(masked, at + f[0].length - 1), b = /^[^{;]{0,300}?\{/.exec(masked.slice(sig, sig + 300))
      if (!b) continue
      const from = sig + b[0].length - 1, to = closing(masked, from), head = src.slice(last, sig), body = src.slice(from, to)
      last = to
      const verb = /@(Get|Post|Put|Patch|Delete)\(/.exec(head)?.[1]
      if (verb) g.handlers.push({ file, line: lineAt(src, open + f.index + f[0].search(/\S/)), name: f[1]!, head, body, verb })
      else helpers.set(f[1]!.toLowerCase(), body)
    }
    out.push(g)
  }
  return out
}

/** Scripts that are pages themselves: the neighbours are the files of the folder. */
function scriptOf(file: string, src: string): Handler | undefined {
  if (!/\$_(?:POST|GET|REQUEST|FILES)\b|\bGETPOST(?:INT)?\s*\(/.test(src) || src.length > 200_000) return undefined
  const masked = blank(src, "php")
  if (/^\s*(?:abstract\s+|final\s+)?class\s+\w+/m.test(masked) || !/^\s*<\?php/.test(src)) return undefined
  return { file, line: 1, name: file.split("/").at(-1)!, head: "", body: src }
}

/** The checks a handler makes, itself or in a helper of its own file. */
export function checksOf(g: Group, h: Handler): string[] {
  const helper = (text: string, depth = 0): string[] => {
    const own = checksIn(text)
    if (own.length || depth > 2) return own
    for (const m of text.matchAll(/(?<![\w$])(\w+)\s*\(/g)) {
      const b = g.helpers.get(m[1]!.toLowerCase())
      if (b && b !== text) { const c = helper(code(b), depth + 1); if (c.length) return c }
    }
    return []
  }
  return [...checksIn(code(h.head)), ...helper(code(h.body))]
}

/** Every set of neighbours the project has. */
export function neighbours(contents: Map<string, string>): { groups: Group[]; forms: Map<string, boolean> } {
  const groups: Group[] = [], folders = new Map<string, Handler[]>()
  // Handlers named in the router and written elsewhere; a name two files use is nobody's.
  const bodies = new Map<string, string | null>()
  for (const [file, src] of contents) {
    if (!/\.[cm]?[jt]sx?$/.test(file) || TESTS.test(file) || src.length > 300_000 || !/\breq\b|\bctx\b|\brequest\b/.test(src)) continue
    const masked = blank(src, "js")
    for (const m of masked.matchAll(/(?:\bfunction\s+(\w+)|\b(?:const|let|exports\.|static(?:\s+async)?)\s*(\w+)\s*=\s*(?:async\s*)?(?:\w+\s*\(\s*(?:async\s*)?)?(?:function\s*\w*\s*)?|(?:^|\n)\s+(?:static\s+)?(?:async\s+)?(\w+)\s*(?::\s*(?:async\s*)?(?:function\s*)?)?)\s*\(\s*(?:req|ctx|_req|request|_)\b/g)) {
      const name = (m[1] ?? m[2] ?? m[3])!, open = masked.indexOf("{", masked.indexOf(")", m.index + m[0].length))
      if (open < 0) continue
      bodies.set(name, bodies.has(name) ? null : src.slice(m.index, closing(masked, open)))
    }
  }
  const forms = new Map<string, boolean>()
  for (const [file, src] of contents) {
    if (TESTS.test(file) || src.length > 600_000) continue
    if (/\.(?:php\d?|inc)$/i.test(file)) {
      const form = /class\s+(\w+)\s+extends\s+\w*Request\b/.exec(src)
      if (form) forms.set(form[1]!, !/function\s+authorize\s*\([^)]*\)[^{]*\{\s*return\s+true\s*;/.test(src) && /function\s+authorize\b/.test(src))
      if (/\bclass\s/.test(src) && /function\s/.test(src)) groups.push(...phpGroups(file, src))
      else { const s = scriptOf(file, src); if (s) { const d = file.slice(0, file.lastIndexOf("/") + 1); folders.set(d, [...(folders.get(d) ?? []), s]) } }
    } else if (/\.py$/i.test(file)) { if (/^\s*(?:async\s+)?def\s/m.test(src) && /@|class\s/.test(src)) groups.push(...pyGroups(file, src)) }
    else if (/\.[cm]?[jt]sx?$/i.test(file) && /\.\s*(?:post|put|patch|delete)\s*\(|@(?:Post|Put|Patch|Delete)\(/.test(src)) groups.push(...jsGroups(file, src, bodies))
  }
  for (const [d, handlers] of folders) groups.push({ key: d, handlers, shared: "", helpers: new Map() })

  return { groups, forms }
}

const LOGIN = /^(?:auth|authenticated?|authenticate\w*|login\w*|isAuth\w*|isLogged\w*|get\w*[sS]ession|get_?current\w*|getSessionUser|require_?(?:login|auth|session)|current_\w+|protect(?:ed)?|jwt\w*|loggedIn|token_required|validateRequest)$/i

const RIGHTS = /\bEnsure\w*(?:Can|Role|Permission|Admin|Owner|Member)|['"\s](?:can|role|permission|admin|is_?admin|authorize|superuser|ability|abilities)\b/i
/** Rights given by address, away from the handlers: Symfony's access_control. */
const byAddress = (file: string, src: string) => /security\.ya?ml$/.test(file) && /access_control:[\s\S]*ROLE_/.test(src)
/** Laravel: the routes that a middleware about rights covers, as written. */
function routesCovered(contents: Map<string, string>): string {
  let out = ""
  for (const [file, src] of contents) {
    if (!/(?:^|\/)routes\/.*\.php$/.test(file)) continue
    const masked = blank(src, "php")
    for (const m of masked.matchAll(/middleware\w*['"]?\s*(?:=>|\()/g)) {
      const stop = masked.indexOf(";", m.index), brace = masked.indexOf("{", m.index), group = brace >= 0 && (stop < 0 || brace < stop)
      if (!RIGHTS.test(src.slice(m.index, Math.min(group ? brace : stop < 0 ? src.length : stop, m.index + 300)))) continue
      out += group ? src.slice(brace, closing(masked, brace)) : src.slice(masked.lastIndexOf(";", m.index) + 1, stop < 0 ? src.length : stop)
    }
  }
  return out
}
/** Written down as meant for everyone. */
const MEANT = /\b(?:public(?:ly)?(?! licen[sc]e| domain)|unauthenticated|anonymous|anyone|no (?:auth|login|permission)|without (?:auth|login)|open to)\b/i

export function accessOutliers(contents: Map<string, string>, config: Iterable<[string, string]> = []): Outlier[] {
  const central = [...contents, ...config].some(([f, t]) => byAddress(f, t)), covered = routesCovered(contents)
  const routed = (cls: string, h: Handler) => new RegExp(`\\b${cls}\\b(?:::class\\s*,\\s*|@|['"]\\s*,\\s*)['"]?${h.name}\\b|(?:resource|apiResource|resources)\\([^;]*\\b${cls}\\b`).test(covered)
  const { groups, forms } = neighbours(contents), out: Outlier[] = []
  /** Nothing in the handler looks at the caller, and it is not one a stranger is meant to call. */
  const careless = (h: Handler, g: Group) => {
    let all = code(`${h.head}\n${h.body}`)
    // What it hands the work to, in the same file.
    for (const m of [...all.matchAll(/(?<![\w$])(\w+)\s*\(/g)].slice(0, 60)) { const b = g.helpers.get(m[1]!.toLowerCase()); if (b && all.length < 60_000) all += code(b) }
    const said = `${h.head}\n${h.body.slice(0, 1500)}`, notes = said.match(/\/\*[\s\S]*?\*\/|(?<![:'"\w])\/\/[^\n]*|(?<=^|\s)#(?!\[)[^\n]*|"{3}[\s\S]*?"{3}/g)?.join("\n") ?? ""
    if (MEANT.test(notes) || h.file.endsWith(".php") && covered && routed(g.key.split("#")[1] ?? "", h)) return false
    // Said to callers, in the route's own description or its address.
    if (/(?:not|n't) require (?:any )?(?:auth|login)|\bpublic endpoint\b|['"`]\/?(?:[\w-]+\/)*public\//i.test(h.head)) return false
    // #[Route('/%app_admin_route%/order/…')]: under an address that a firewall guards as a whole.
    if (/['"]\/?%\w*admin\w*%\//i.test(h.head)) return false
    if (OPEN.test(h.name) || REFUSES.test(all) || CALLER.test(all)) return false
    const form = [...h.head.matchAll(/\b(\w+Request)\s+\$/g)].map((m) => m[1]!).filter((n) => !/^(?:Request|ServerRequest|HttpRequest|WebRequest)$/.test(n))
    // A page is shown, a constant is returned: nothing happens here.
    return !form.some((n) => forms.get(n) ?? true) && h.body.replace(/\s+/g, " ").length >= 60
  }
  const writesOf = (h: Handler) => /^(?:post|put|patch|delete|del|update|destroy|create|partial_update)$/i.test(h.verb ?? "") && !/search|query|preview|find|list|filter|export|validate|check|test|calc|get/i.test(h.name) || (WRITE_NAME.test(h.name) && h.verb?.toLowerCase() !== "get" && WRITES.test(h.body))
  const picks = (h: Handler) => PICKS.test(`${h.name}\n${h.head}\n${code(h.body)}`) || /\.php$/.test(h.file) && MODEL.test(code(h.head).slice(code(h.head).lastIndexOf("function")))
  const view = groups.map((g) => ({ g, shared: checksIn(code(g.shared)), seen: g.handlers.map((h) => ({ h, checks: checksOf(g, h) })) }))

  const shares = new Map(view.map((v) => [v.g.key.split("#")[1]!, v]))
  /** Checks a class inherits: what its parents run before every handler. */
  for (const v of view) for (let up = v.g.parent, n = 0; up && n < 5; up = shares.get(up)?.g.parent, n++) { const x = shares.get(up); if (x && x !== v) v.shared.push(...checksIn(code(x.g.shared))) }

  // A handler among the handlers of its own class, router or folder.
  for (const { g, shared, seen } of view) {
    if (seen.length < 4) continue
    // A check about rights that runs for all of them settles it; a login alone does not say who may do what.
    if (shared.some((c) => !LOGIN.test(c)) || /['"](?:can|role|permission|admin|is_?admin)\b/i.test(g.shared)) continue
    const by = new Map<string, number>()
    for (const s of seen) for (const c of new Set(s.checks)) by.set(c, (by.get(c) ?? 0) + 1)
    const [check, most] = [...by].sort((a, b) => b[1] - a[1])[0] ?? ["", 0], guarded = seen.filter((s) => s.checks.length).length
    if (most < 3 || guarded / seen.length < 0.6) continue
    for (const { h, checks } of seen) if (!checks.length && careless(h, g))
      out.push({ file: h.file, line: h.line, name: h.name, check, peers: seen.length, guarded, writes: writesOf(h), example: seen.find((s) => s.checks.includes(check))!.h.name, scope: "handlers", shown: !(central && h.file.endsWith(".php")) && guarded / seen.length >= 0.8 && (writesOf(h) || picks(h)) })
  }

  // A whole class or router among the others of its folder.
  const folders = new Map<string, typeof view>()
  for (const v of view) {
    if (!v.seen.length || !v.g.key.includes("#")) continue
    const parts = v.g.key.slice(0, v.g.key.indexOf("#")).split("/")
    for (const up of [1, 2]) { const d = `${up}:${parts.slice(0, -up).join("/")}`; if (parts.length > up) folders.set(d, [...(folders.get(d) ?? []), v]) }
  }
  const done = new Set<string>()
  const guards = (v: (typeof view)[number]) => new Set([...v.shared, ...v.seen.flatMap((s) => s.checks)].filter((c) => !LOGIN.test(c)))
  for (const [, all] of [...folders].sort()) {
    if (all.length < 5) continue
    const by = new Map<string, number>()
    for (const v of all) for (const c of guards(v)) by.set(c, (by.get(c) ?? 0) + 1)
    const [check, most] = [...by].sort((a, b) => b[1] - a[1])[0] ?? ["", 0], guarded = all.filter((v) => v.shared.length || v.seen.some((s) => s.checks.length)).length
    if (most < 4 || guarded / all.length < 0.7) continue
    for (const v of all) {
      if (central && /\.php$/.test(v.g.key.split("#")[0]!) || done.has(v.g.key) || v.shared.length || v.seen.some((s) => s.checks.length) || CALLER.test(code(v.g.shared)) || OPEN.test(v.g.key.split("#")[1]!) || OPEN.test(v.g.key.split("#")[0]!.split("/").at(-1)!)) continue
      const bad = v.seen.filter((s) => careless(s.h, v.g)), h = (bad.find((s) => writesOf(s.h)) ?? bad[0])?.h
      if (!h || bad.length < v.seen.length / 2) continue
      done.add(v.g.key)
      const like = all.find((x) => guards(x).has(check))!.g.key
      out.push({ file: h.file, line: h.line, name: h.name, check, peers: all.length, guarded, writes: writesOf(h), example: like.split("#")[0]!, scope: "files", shown: false })
    }
  }
  return out
}

export async function accessIssues(engine: string, contents: Map<string, string>, age: (file: string, line: number) => Promise<number>, config: Iterable<[string, string]> = []): Promise<Issue[]> {
  const out: Issue[] = []
  for (const o of accessOutliers(contents, config)) {
    let ageDays = 0
    try { ageDays = await age(o.file, o.line) } catch { /* blame unavailable */ }
    const line = contents.get(o.file)?.split(/\r?\n/)[o.line - 1]?.trim().slice(0, 200), rule = `${engine}-missing-access-check`
    out.push({
      id: `${rule}-${o.file}:${o.line}`, category: "security", severity: "warning", title: "Handler without the access check its neighbours make", location: `${o.file}:${o.line}`, ageDays,
      detail: `${o.guarded} of the ${o.peers} ${o.scope} here check the caller (${o.check}, for example in ${o.example}); nothing in ${o.name} does, and ${o.writes ? "it changes data" : "it returns data"}. If it is meant to be open, say so in a comment; otherwise add the check.`,
      ...(line ? { evidence: line } : {}), rule, confidence: o.shown ? "medium" : "low",
    } as Issue)
  }
  return out
}

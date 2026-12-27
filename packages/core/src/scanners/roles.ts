/**
 * Who is at the start of a path: anyone, a user who logged in, an administrator, or the owner of the machine.
 *
 * An administrator who types a folder, an address or a query into a form that asks for exactly that uses a
 * feature. The same administrator's `id` pasted behind a base folder is still a bug: projects do publish and fix
 * those. So two questions are asked: who can send the value (`whoStarts`), and whether the value is the whole path,
 * address or query (`isWhole`).
 *
 * Read from the text around each step of the path: the route and what stands in front of its handler, the
 * decorators and attributes of the function, a check above the line that ends the request. Not finding a role
 * means "unknown" and changes nothing.
 */
import { jsAcross, phpPage, phpParents, pyIncluded, pyParents, type Contents } from "./roles-across"

export type Lang = "js" | "py" | "php"
export type Role = "admin" | "user"
export interface Who { role: Role; why: string }
export interface At { file: string; line: number; text?: string }

/** Permissions that only those who run the installation hold. */
const MANAGES = String.raw`['"\x60][\w.:\s-]*(?:admin|root|superuser|manage|settings|system|server|install|backup|config|diagnos)[\w.:\s-]*['"\x60]`
const ADMIN: Record<Lang, RegExp> = {
  js: new RegExp([
    String.raw`\b(?:require|is|ensure|check|verify|assert|only|must\w*|validate|authenticate|authorize)_?\w{0,14}(?:Admin|Super[uU]ser)\w*`,
    String.raw`\badmin(?:Only|Auth\w*|Required|Guard|Middleware|Procedure|Check|Protect\w*)\b`,
    String.raw`\b\w*Admin(?:Auth)?Guard\b`,
    String.raw`\b(?:(?:require|check|has|allow|verify|restrict|authorize)\w*|Roles|roles?)\(\s*\[?\s*(?:\w*[rR]oles?\w*\.(?:SUPER_?)?ADMIN\b|['"\x60](?:super[_-]?)?admin(?:istrator)?['"\x60])`,
    String.raw`\b(?:require|check|has)Permissions?\(\s*\[?\s*${MANAGES}`,
  ].join("|"), "i"),
  py: new RegExp([
    String.raw`\b(?:\w+_)?admin_(?:required|only|user|access|login_required|permission_required)\b`,
    String.raw`\b(?:require|ensure|check|verify|assert)_\w*(?:admin|superuser)\w*`,
    String.raw`\b(?:superuser|staff_member|staff)_required\b|\bget_(?:current_)?\w*(?:admin|superuser)\w*`,
    String.raw`\bIs(?:Admin(?:User)?|SuperUser|Superuser|StaffUser)\b|\b(?:Superuser|Staff|Admin)Required\w*Mixin\b|\bModelAdmin\b`,
    String.raw`\broles?_(?:required|accepted)\(\s*\[?\s*['"](?:super_?)?admin`,
    String.raw`\buser_passes_test\([^\n]*(?:is_superuser|is_staff|is_admin)`,
    String.raw`@(?:commands\.|\w+\.)?is_owner\(`,
    String.raw`\b(?:require|check|has|auth)\w*\([^\n)]*\b(?:roles?|perms?|permissions?|scopes?)\s*=\s*\[?\s*(?:\w*ROLE_(?:SUPER_?)?ADMIN\b|['"](?:super_?)?admin(?:istrator)?['"])`,
  ].join("|")),
  php: new RegExp([
    String.raw`\b(?:IsGranted|is_granted|denyAccessUnlessGranted|Security)\([^\n]{0,30}ROLE_(?:SUPER_?)?ADMIN`,
    String.raw`(?:middleware|->can|authorize)\([^\n]{0,60}['"](?:(?:role|can|permission|auth|ability)\s*:\s*)?(?:is_?)?(?:super[_-]?)?admin(?:istrator)?s?\b`,
    // Laravel's array form of a group, a middleware class, a route registered for administrators.
    String.raw`['"]middleware['"]\s*=>\s*\[?[^\n\]]{0,60}['"](?:(?:role|can|permission|auth|ability)\s*:\s*)?(?:is_?)?(?:super[_-]?)?admin(?:istrator)?s?['"]`,
    String.raw`\b(?:\w*(?:Is|Require|Ensure|Check|Verify|Only)\w{0,14}Admin\w*|(?:Super)?Admin(?:Auth\w*|Only|Middleware))::class`,
    String.raw`->register(?:Super)?AdminRoute\w*\(`,
  ].join("|"), "i"),
}
const USER: Record<Lang, RegExp> = {
  js: /\b(?:require|ensure|is|check|verify)_?(?:Auth\w*|Login|LoggedIn|User|Session)\b|\b(?:auth|authenticate|authenticated|protect|protectedProcedure|privateProcedure|authMiddleware|verifyToken|requireAuthed|localOrAuthed)\b|\b(?:JwtAuth|Auth)Guard\b/,
  py: /\blogin_required\b|\bget_current_(?:active_)?user\b|\bLoginRequiredMixin\b|\bIsAuthenticated\b|\bjwt_required\b/,
  php: /denyAccessUnlessGranted\(|middleware\([^\n]{0,40}['"]auth\b|ROLE_USER|IS_AUTHENTICATED/,
}
/** A condition about being an administrator; what follows has to end the request. */
const TEST = /\bis_?(?:super_?)?admin\b|\bis_?super_?user\b|\bis_staff\b|\brole\b[^\n]{0,20}[!=]==?\s*\[?\s*(?:\w*[rR]ole\w*\.)?['"]?(?:super_?)?admin|['"](?:super_?)?admin(?:istrator)?['"][^\n]{0,30}\.includes\(|is_login\(\s*['"]admin/i
const NEGATED = /!\s*[\w$>([.:\\-]|!==?|\bnot\b|\bunless\b|=\s*=\s*false/
const ENDS = /\b(?:return|throw|raise|abort|exit|die|redirect|show_404|show_error)\b|\b40[13]\b/

const indentOf = (l: string) => /^\s*/.exec(l)![0].replace(/\t/g, "    ").length
const blank = (l: string) => !l.trim()

/** `requireAdmin()`: what it is called says that it lets nobody else through. */
const INSISTS = /(?<![\w$])(?:require|ensure|assert|enforce|deny_?(?:unless|if_?not))_?\w{0,12}(?:[aA]dmin|[sS]uper_?[uU]ser)\w*\(/
/**
 * `await requireAdmin(req)` as a statement, or an answer that is looked at: `if (denied = requireAdmin()) return
 * denied`, `const gate = await requireAdmin(); if (!gate.ok) return`. An answer nobody reads proves nothing.
 */
function insists(lines: string[], from: number, to: number): string | undefined {
  for (let i = Math.max(0, from); i < to; i++) {
    const l = lines[i]!, m = INSISTS.exec(l)
    if (!m || /^\s*(?:\/\/|#|\*)/.test(l) || /\b(?:function|def)\s*&?\s*$/.test(l.slice(0, m.index)) || /&&|\band\b|\|\||\bor\b/.test(l)) continue
    // Only what every request passes: not a line inside another condition.
    if (lines.slice(i + 1, to + 1).some((x) => x.trim() && indentOf(x) < indentOf(l))) continue
    const before = l.slice(0, m.index), end = lines.slice(i, Math.min(to, i + 5)).join("\n")
    if (/^\s*(?:await\s+|yield\s+)?(?:(?:\$|this|self|\w)+(?:->|\.|::))*$/.test(before)) return l.trim().slice(0, 80)
    if (/^\s*if\b/.test(before) ? ENDS.test(end.slice(m.index + m[0].length)) : false) return l.trim().slice(0, 80)
    const name = /(?:const|let|var|^)\s*(\$?\w+|\{[^}]*\})\s*(?::[^=]+)?=\s*(?:await\s+)?(?:(?:\$|this|self|\w)+(?:->|\.|::))*$/.exec(before)?.[1]
    const read = name && (name.startsWith("{") ? name.match(/\w+/g) ?? [] : [name])
    if (read && read.some((n) => new RegExp(`\\bif\\s*\\(?[^\\n]*(?<!\\w)${n.replace("$", "\\$")}\\b[^\\n]*(?:\\n[^\\n]*){0,2}`).test(end) && ENDS.test(end.slice(l.length)))) return l.trim().slice(0, 80)
  }
  return undefined
}

/** `if (!user.isAdmin) return …` between two lines. */
function turnsAway(lines: string[], from: number, to: number): string | undefined {
  for (let i = Math.max(0, from); i < to; i++) {
    const l = lines[i]!
    if (/^\s*(?:\/\/|#(?!\[)|\*)/.test(l) || !/\b(?:if|elif|unless|elseif)\b/.test(l) || !TEST.test(l) || !NEGATED.test(l)) continue
    // `if (!isAdmin && id !== me)`: others get through under another condition.
    if (/&&|\band\b/.test(l)) continue
    if (ENDS.test(lines.slice(i, Math.min(to + 1, i + 5)).join("\n").replace(TEST, ""))) return l.trim().slice(0, 80)
  }
  return undefined
}

const ROUTE = /\.\s*(?:get|post|put|patch|delete|all|route)\s*\(|\b\w*[pP]rocedure\b|^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function|const)\b|@(?:Get|Post|Put|Patch|Delete|All)\(/
const JS_FN = /\bfunction\b|=>\s*\{?\s*$|^\s*(?:(?:public|private|protected|static|async)\s+)*[\w$]+\s*\([^;]*\)\s*(?::[^{;]+)?\{\s*$/

function jsWho(lines: string[], at: number, contents: Contents, file: string): Who | undefined {
  const own = jsHere(lines, at)
  if (own?.role === "admin") return own
  const why = jsAcross(contents, file, lines, at, (text) => ADMIN.js.exec(text.replace(/\/\/[^\n]*/g, ""))?.[0])
  return why ? { role: "admin", why } : own
}
function jsHere(lines: string[], at: number): Who | undefined {
  const own = indentOf(lines[at] ?? "")
  let from = at
  for (let i = at, seen = own; i >= 0 && at - i < 500; i--) {
    const l = lines[i]!
    if (blank(l) || i !== at && indentOf(l) >= seen) continue
    if (i !== at) seen = indentOf(l)
    if (JS_FN.test(l)) from = i
    if (!ROUTE.test(l)) { if (!seen) break; continue }
    // The route down to its handler: `router.post("/x", auth, requireAdmin, async (req, res) => {`; decorators stand above and below.
    const head: string[] = []
    if (/^\s*@/.test(l)) for (let k = i - 1; k >= 0 && /^\s*[@})]/.test(lines[k]!); k--) head.unshift(lines[k]!)
    for (let k = i; k < Math.min(lines.length, i + 14); k++) { head.push(lines[k]!); if (/=>|\bfunction\b|\{\s*$/.test(lines[k]!)) break }
    const text = head.join("\n").replace(/(?:=>|\bfunction\b)[^]*$/, "").replace(/\/\/[^\n]*/g, "")
    const m = ADMIN.js.exec(text)
    if (m) return { role: "admin", why: m[0] }
    const check = turnsAway(lines, i, at) ?? insists(lines, i + 1, at)
    if (check) return { role: "admin", why: check }
    if (USER.js.test(text)) return { role: "user", why: USER.js.exec(text)![0] }
    if (!seen) break
  }
  const check = turnsAway(lines, from, at) ?? insists(lines, from + 1, at)
  if (check) return { role: "admin", why: check }
  // `router.use(auth, requireAdmin)` above; with a path it covers only that path.
  for (let i = 0; i < at; i++) {
    const m = /\b\w*(?:[rR]outer|app)\.use\(\s*(?!['"`/])([^\n]*)/.exec(lines[i]!)
    const hit = m && ADMIN.js.exec(m[1]!)
    if (hit) return { role: "admin", why: hit[0] }
  }
  // Class: `@UseGuards(AdminGuard)` above it.
  for (let i = at; i >= 0; i--) if (/^\s*(?:export\s+)?(?:default\s+)?class\b/.test(lines[i]!)) {
    const deco: string[] = []
    for (let k = i - 1; k >= 0 && /^\s*[@})]/.test(lines[k]!); k--) deco.push(lines[k]!)
    const hit = ADMIN.js.exec(deco.join("\n"))
    return hit ? { role: "admin", why: hit[0] } : undefined
  }
  return undefined
}

function pyWho(lines: string[], at: number, contents: Contents, file: string): Who | undefined {
  let seen = indentOf(lines[at] ?? "") + (/^\s*(?:async\s+)?def\b/.test(lines[at] ?? "") ? 1 : 0), user: Who | undefined
  // The value may be a parameter: its line stands inside the signature.
  for (let i = at; i >= 0 && at - i < 500; i--) {
    const l = lines[i]!
    if (blank(l) || indentOf(l) >= seen) continue
    seen = indentOf(l)
    const def = /^\s*(?:async\s+)?def\b/.test(l), cls = /^\s*class\b/.test(l)
    if (!def && !cls) { if (!seen) break; continue }
    const head: string[] = []
    // Decorators can span lines: up to the blank line, or the end of the statement before.
    for (let k = i - 1; k >= 0 && i - k < 40 && !blank(lines[k]!) && indentOf(lines[k]!) >= seen; k--) if (!/^\s*#/.test(lines[k]!)) head.unshift(lines[k]!)
    const start = head.findIndex((x) => /^\s*@/.test(x))
    const deco = start < 0 ? [] : head.slice(start)
    let body = i
    for (; body < Math.min(lines.length, i + 40); body++) { deco.push(lines[body]!); if (/:\s*(?:#.*)?$/.test(lines[body]!)) break }
    if (cls) for (let k = body + 1; k < at && k < body + 40; k++) if (/^\s*(?:permission_classes|permission_required|dispatch|decorators)\b/.test(lines[k]!)) deco.push(lines[k]!)
    const text = deco.join("\n"), hit = ADMIN.py.exec(text)
    if (hit) return { role: "admin", why: hit[0] }
    if (def) {
      const check = turnsAway(lines, body, at) ?? insists(lines, body + 1, at)
      if (check) return { role: "admin", why: check }
      const call = lines.slice(body, at).find((x) => /^\s*(?:await\s+)?[\w.]*(?:require|ensure|assert|verify|check)_\w*admin\w*\(/.test(x))
      if (call) return { role: "admin", why: call.trim().slice(0, 80) }
    }
    const parent = cls ? pyParents(contents, file, l, (t) => ADMIN.py.exec(t)?.[0]) : undefined
    if (parent) return { role: "admin", why: parent }
    if (USER.py.test(text)) user ??= { role: "user", why: USER.py.exec(text)![0] }
    if (!seen) break
  }
  // `router = APIRouter(dependencies=[Depends(require_admin)])`
  const router = /\bAPIRouter\((?:[^()]|\([^()]*\))*\)/.exec(lines.slice(0, at).join("\n"))
  const why = (router && ADMIN.py.exec(router[0]))?.[0] ?? pyIncluded(contents, file, (t) => ADMIN.py.exec(t)?.[0])
  return why ? { role: "admin", why } : user
}

/** Routes files: is every mention of the controller inside a group for administrators? */
function behindAdminRoutes(contents: Contents, controller: string, method: string | undefined): string | undefined {
  let found: string | undefined
  for (const [file, content] of contents) {
    if (!/(?:^|\/)routes?(?:\/.*)?\.php$/i.test(file) || !content.includes(controller)) continue
    const groups: (string | undefined)[] = []
    let stmt = ""
    for (const l of content.split("\n")) {
      stmt += `${l}\n`
      const own = ADMIN.php.exec(stmt)?.[0]
      const other = method && new RegExp(`\\b${controller}(?:::class\\s*,\\s*['"]|@|\\(\\)\\)?->)(\\w+)`).exec(l)?.[1]
      if (new RegExp(`\\b${controller}(?:::class|@|\\(\\))`).test(l) && (!other || other === method) && !/^\s*(?:use|\/\/|\*)/.test(l)) {
        const by = groups.find(Boolean) ?? own
        if (!by) return undefined
        found = by
      }
      const code = l.replace(/\/\/.*$/, "").replace(/'[^']*'|"[^"]*"/g, "")
      for (const c of code) if (c === "{") groups.push(own); else if (c === "}") groups.pop()
      if (/[;{}]\s*$/.test(code)) stmt = ""
    }
  }
  return found
}

function phpWho(lines: string[], at: number, contents: Contents, file: string): Who | undefined {
  const above = (i: number) => {
    const out: string[] = []
    for (let k = i - 1; k >= 0 && i - k < 40 && /^\s*(?:#\[|\/?\*|@|\)|\]|['"\w]+\s*[:=(]|'|")/.test(lines[k]!); k--) out.unshift(lines[k]!)
    return out.join("\n")
  }
  const FN = /\bfunction\b\s*&?\s*\w+\s*\(/
  let seen = indentOf(lines[at] ?? "") + 1, inFn = false, method: string | undefined, user: Who | undefined
  for (let i = at; i >= 0; i--) {
    const l = lines[i]!
    if (blank(l) || indentOf(l) >= seen) continue
    const fn = FN.test(l), cls = /^\s*(?:(?:abstract|final|readonly)\s+)*class\s+(\w+)/.exec(l)
    if (!fn && !cls) continue
    seen = indentOf(l)
    const hit = ADMIN.php.exec(above(i))
    if (hit) return { role: "admin", why: hit[0] }
    if (USER.php.test(above(i))) user ??= { role: "user", why: USER.php.exec(above(i))![0] }
    if (fn) {
      inFn = true
      method = /\bfunction\b\s*&?\s*(\w+)/.exec(l)![1]
      const check = turnsAway(lines, i, at) ?? insists(lines, i + 1, at) ?? ADMIN.php.exec(lines.slice(i, at).join("\n"))?.[0]
      if (check) return { role: "admin", why: check }
      const some = USER.php.exec(lines.slice(i, at).join("\n"))
      if (some) user ??= { role: "user", why: some[0].replace(/\($/, "") }
      continue
    }
    inFn = true
    const ctor = lines.findIndex((x, k) => k > i && /\bfunction\s+__construct\s*\(/.test(x))
    if (ctor > 0) {
      const end = lines.findIndex((x, k) => k > ctor && FN.test(x))
      const stop = end < 0 ? lines.length : end
      // `middleware('admin')->only('index')` covers some of the methods.
      const line = lines.slice(ctor, stop).find((x) => ADMIN.php.test(x) && !/->(?:only|except)\(/.test(x))
      const check = turnsAway(lines, ctor, stop) ?? (line && ADMIN.php.exec(line)![0])
      if (check) return { role: "admin", why: check }
    }
    const routed = (/Controller$/.test(cls![1]!) ? behindAdminRoutes(contents, cls![1]!, method) : undefined)
      ?? phpParents(contents, lines, i, turnsAway, (t) => ADMIN.php.exec(t)?.[0])
    return routed ? { role: "admin", why: routed } : user
  }
  // A page of its own: the check stands at the top of the file.
  if (!inFn) { const check = turnsAway(lines, 0, at) ?? phpPage(contents, file, at, turnsAway); if (check) return { role: "admin", why: check } }
  return user
}

type Lines = (file: string) => string[]

/** The strongest role any step of the path stands behind. */
function whoStarts(lang: Lang, contents: ReadonlyMap<string, string>, linesOf: Lines, steps: readonly At[]): Who | undefined {
  let user: Who | undefined
  const seen = new Set<string>()
  for (const s of steps) {
    const key = `${s.file}:${s.line}`
    if (seen.has(key) || seen.size > 24 || !s.line) continue
    seen.add(key)
    const lines = linesOf(s.file)
    if (s.line > lines.length) continue
    const who = lang === "js" ? jsWho(lines, s.line - 1, contents, s.file) : lang === "py" ? pyWho(lines, s.line - 1, contents, s.file) : phpWho(lines, s.line - 1, contents, s.file)
    if (who?.role === "admin") return who
    user ??= who
  }
  return user
}

const HERE = /['"](?:127\.0\.0\.1|localhost|::1)['"]/
/**
 * The places that start a server, and whether each answers only on this machine unless its owner says
 * otherwise: it names the address, or a variable or function whose default is that address.
 */
function servers(contents: ReadonlyMap<string, string>): { file: string; local: boolean }[] {
  const out: { file: string; local: boolean }[] = []
  for (const [file, c] of contents) {
    if (/(?:^|\/)(?:tests?|__tests__|examples?|docs?|benchmarks?|scripts?)\/|\.(?:test|spec)\./.test(file)) continue
    for (const m of c.matchAll(/\.listen\(([^\n]{0,120})|\b(?:uvicorn\.run|\w*\.?serve)\(([^)]{0,300}\bhost\s*=[^)]{0,80})|\bapp\.run\(([^)]{0,200})/g)) {
      const args = m[1] ?? m[2] ?? m[3] ?? ""
      // `.listen(0)`, `.listen()`: a test or a helper.
      if (/^\s*(?:0\s*[,)]|\)|$)/.test(args)) continue
      const name = /\bhost\s*=\s*(\w+)/.exec(args)?.[1] ?? /^[^,]*,\s*(?:\w+\.)*(\w*(?:[hH]ost|HOST|[bB]ind|BIND|[aA]ddr|ADDR)\w*)/.exec(args)?.[1]
      out.push({ file, local: HERE.test(args) || !!name && startsHere(contents, c, name, 0) })
    }
  }
  return out
}
/** The servers that stand closest to a file in the tree are the ones that serve it. */
function onlyLocal(all: readonly { file: string; local: boolean }[], file: string): boolean {
  const dirs = file.split("/").slice(0, -1)
  const shared = (f: string) => { const d = f.split("/").slice(0, -1); let i = 0; while (i < d.length && d[i] === dirs[i]) i++; return i }
  const most = Math.max(0, ...all.map((s) => shared(s.file)))
  const near = all.filter((s) => shared(s.file) === most)
  return near.length > 0 && near.every((s) => s.local)
}
/** `host = env.HOST || "127.0.0.1"`, `{ bind = "127.0.0.1" }`, `const host = resolveHost()`. */
function startsHere(contents: ReadonlyMap<string, string>, content: string, name: string, depth: number): boolean {
  const set = new RegExp(`(?<![.\\w])${name}\\s*(?::\\s*\\w+\\s*)?=(?![=>])([^\\n]*)`).exec(content)?.[1]
  if (!set || /0\.0\.0\.0/.test(set)) return false
  if (HERE.test(set)) return true
  const fn = /^\s*(?:\w+\.)*(\w+)\(/.exec(set)?.[1]
  if (!fn || depth) return false
  for (const c of contents.values()) {
    const at = new RegExp(`\\bfunction\\s+${fn}\\s*\\(|\\bdef\\s+${fn}\\s*\\(`).exec(c)?.index
    if (at === undefined) continue
    const body = c.slice(at, at + 600).split(/\n(?:\}|(?=\S))/)[0]!
    if (HERE.test(body) && !/0\.0\.0\.0/.test(body.replace(/\/\/[^\n]*|#[^\n]*/g, ""))) return true
    const named = /(?:\|\||\?\?|\bor|return)\s+([A-Z][A-Z_]{3,})\b/.exec(body)?.[1]
    return !!named && startsHere(contents, c, named, 1)
  }
  return false
}

const esc = (s: string) => s.replace(/[$]/g, "\\$&")
/**
 * Is the value the whole path, address or query, or is it pasted behind something of ours?
 * Follows the value's name down the steps and looks for the line that puts text in front of it.
 */
function isWhole(kind: string, linesOf: Lines, steps: readonly At[]): boolean {
  // A piece of the address (`/files/:id`) names something inside a folder of ours.
  if (/\bparams\b|\broute\b|\burl parameter\b|\bpath parameter\b/.test(steps[0]?.text ?? "")) return false
  let name = ""
  for (const s of steps) {
    // The statement may go on for a few lines.
    const line = linesOf(s.file).slice(s.line - 1, s.line + 2).join(" ")
    if (kind === "sql" && /\b(?:select\b[^]*\bfrom|insert\s+into|update\b[^]*\bset|delete\s+from|where|order\s+by|values\s*\(|table)\b/i.test(linesOf(s.file).slice(Math.max(0, s.line - 3), s.line + 6).join(" "))) return false
    const id = /^(?:.*[.\s>])?\$?([A-Za-z_]\w*)\W*$/.exec(s.text ?? "")?.[1]
    for (const n of new Set([name, id ?? ""])) {
      if (!n || n.length < 2) continue
      const v = `(?:[\\w$.]+\\(\\s*|[\\w$]+(?:\\.|->))*\\$?${esc(n)}\\b`
      if (new RegExp(`\\b(?:join|resolve|joinpath|safe_join)\\((?!\\s*${v})[^;]*,[^;]*\\b${esc(n)}\\b`).test(line)) return false
      if (new RegExp(`[\`"'][^\`"'\\s][^\`"']*(?:\\$\\{|\\{\\$?|%s|\\$)\\s*${v}`).test(line)) return false
      if (new RegExp(`(?:\\.format\\(|\\bsprintf\\(|['"]\\s*%\\s*\\(?)[^;]*\\b${esc(n)}\\b`).test(line)) return false
      if (new RegExp(`(?:\\}|\\$\\w+|\\{\\w+\\})[^\`"'\\s{$]*[/\\\\][^\`"'{$]*(?:\\$\\{|\\{\\$?|\\$)\\s*${v}`).test(line)) return false
      if (new RegExp(`(?:['"\`)\\]\\w])\\s*(?:\\+|\\.(?=\\s*[$'"])|(?<![/<])/(?=\\s))\\s*${v}`).test(line)) return false
    }
    if (id) name = id
  }
  return true
}

/** Kinds where the attacker needs someone to act for them: the role of the victim is no comfort. */
const OWN_ACT = /^(?:file|path|include|ssrf|sql|nosql|cmd|arg|code|eval|deser\w*)$/

/** A value that asks for a folder of the machine by name: `cwd`, `dataDir`, `workspace_path`. */
const FOLDER = /(?:^|[.\s'"[{_])(?:cwd|workspace\w*|(?:data|logs?|install|project|root|home|base|work\w*)_?-?(?:dir\w*|path|folder|root))['"\]}]*$/i

/** Came in through the server the project starts, not from a socket or a message of its own. */
const ASKED = /\breq(?:uest)?\b|\bctx\b|\bc\.|\bprocedure\b|\bbody\b|\broute\b|\bparam\b|\bquery\b/

export interface Trace { kind: string; steps: readonly At[] }
export interface Verdict {
  /** At most this sure. */
  most: "low" | "medium"
  /** A sentence for the report. */
  says: string
}

/**
 * Judges the traces that end in one place. All of them have to start with someone trusted: one open way in is
 * enough for an attacker.
 */
export function roles(lang: Lang, contents: ReadonlyMap<string, string>): (traces: readonly Trace[]) => Verdict | undefined {
  const split = new Map<string, string[]>()
  const linesOf: Lines = (file) => {
    let l = split.get(file)
    if (!l) split.set(file, l = (contents.get(file) ?? "").split(/\r?\n/))
    return l
  }
  let started: ReturnType<typeof servers> | undefined
  const one = ({ kind, steps }: Trace): Verdict | undefined => {
    if (!OWN_ACT.test(kind)) return undefined
    const who = whoStarts(lang, contents, linesOf, steps)
    const whole = isWhole(kind, linesOf, steps)
    if (who?.role === "admin") return { most: whole || kind === "nosql" ? "low" : "medium", says: ` Only an administrator can send this (${who.why}).` }
    // Someone with an account types the whole query: a console, not a hole.
    if (whole && kind === "sql" && who) return { most: "low", says: ` A user who logged in (${who.why}) writes the whole query.` }
    if (!whole || !/^(?:file|path|ssrf|cmd|code)$/.test(kind)) return undefined
    if (ASKED.test(steps[0]?.text ?? "") && onlyLocal(started ??= servers(contents), steps[0]!.file)) return { most: "low", says: " The server listens on this machine only: its owner is the one who sends this." }
    if (who?.role === "user" && steps.some((s) => FOLDER.test(s.text ?? ""))) return { most: "low", says: ` A user who logged in (${who.why}) names a folder of the machine: a tool for its owner works like this.` }
    return undefined
  }
  return (traces) => {
    const all = traces.map(one)
    if (!all.length || all.some((v) => !v)) return undefined
    return all.find((v) => v!.most === "medium") ?? all[0]
  }
}

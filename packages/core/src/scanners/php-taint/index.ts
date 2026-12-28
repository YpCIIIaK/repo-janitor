import { accessIssues } from "../access-outlier"
import { uploadIssues } from "../upload-check"
import { roles } from "../roles"
import { readViews } from "../views"
import { redirectRule, redirectsFollowed } from "../ssrf-redirect"
import { mayGuard } from "../narrow"
import { mergeSamePath } from "../merge-paths"
import { wordpressCore } from "../not-own-code"
import { pinnedSite } from "../redirect-check"
import type { FlowStep, Issue } from "../../schema"
import type { Scanner, ScanContext } from "../../scanner"
import { Project, type Finding } from "./analyze"
import { auditAccessControl, reachability } from "./authz"
import { auditLogic, LOGIC_RULES } from "./logic"
import { RULES, SKIP_PATH } from "./model"

const PHP_FILE = /\.(?:php|phtml|php[3-8]|inc)$/i
/** Anything beyond assignments of literals: request data, functions, objects, includes, output. */
const RUNS_CODE = /\$_[A-Z]|\bfunction\b\s*&?\s*\w*\s*\(|->\s*\w|\w\s*::\s*[\w$]|\b(?:include|require)(?:_once)?\b\s*[('"$_A-Z]|\b(?:echo|print)\b\s*[$('"]|\beval\s*\(|<\?=|\bdefine\s*\(|`/
const MAX_BYTES = 1_000_000
const MAX_FILES = 8000
/** A safety net, not a sample: an application is reported in full (AVideo has ~500 findings). */
const MAX_FINDINGS = 20_000

/**
 * php-taint — an optional, deeper PHP vulnerability scanner (off by default).
 *
 * Parses PHP into an AST and follows request data (superglobals, php://input,
 * framework request objects) through assignments, string building, branches
 * and the project's own functions to SQL, shell, eval/include, file, URL,
 * HTML output, redirect, unserialize and LDAP sinks, honouring escaping per
 * sink kind and validation guards. Enable with `--with php-taint` or
 * `"addons": ["php-taint"]` in .repo-anti-rot.json.
 */
export const phpTaintScanner: Scanner = {
  id: "php-taint",
  category: "security",
  async run(ctx: ScanContext): Promise<Issue[]> {
    let project = new Project()
    const contents = new Map<string, string>()
    let files = 0
    // A framework copied into the app next to its own code: CodeIgniter's system/, ThinkPHP/. Not theirs to fix.
    const copied = ctx.files.flatMap((f) => /^(.*(?:^|\/)(?:system|ThinkPHP)\/)(?:core\/CodeIgniter|ThinkPHP)\.php$/.exec(f.replace(/\\/g, "/"))?.[1] ?? [])
      .filter((dir) => !ctx.files.some((f) => f.startsWith("user_guide_src/")) && ctx.files.some((f) => !f.startsWith(dir) && PHP_FILE.test(f)))
    // PHPMailer copied by hand: its debug output is the library's business.
    const mailer = ctx.files.map((f) => /^(.*(?:^|\/)PHPMailer[^/]*\/(?:src\/)?)(?:class\.)?(?:phpmailer|smtp)\.php$/i.exec(f.replace(/\\/g, "/"))?.[1]).filter((d): d is string => !!d)
    for (const d of new Set(mailer)) if (ctx.files.some((f) => !f.startsWith(d) && PHP_FILE.test(f) && !/(?:^|\/)(?:tests?|examples?|language|get_oauth_token)/i.test(f))) copied.push(d)
    const wordpress = wordpressCore(ctx.files)
    for (const file of ctx.files) {
      const norm = file.replace(/\\/g, "/")
      if (!PHP_FILE.test(norm) || SKIP_PATH.test(norm) || wordpress(norm) || copied.some((d) => norm.startsWith(d))) continue
      if (files >= MAX_FILES) break
      const size = await ctx.fileSize?.(file)
      if (size != null && size > MAX_BYTES) continue
      const content = await ctx.readFile(file)
      if (!content || content.length > MAX_BYTES) continue
      // Translation and data tables: megabytes of literals with nothing to run, half the parse time of some apps.
      if (content.length > 15_000 && !RUNS_CODE.test(content)) continue
      if (project.add(norm, content)) {
        contents.set(norm, content)
        files++
      }
    }
    if (!files) return []
    project.views = await readViews(ctx, contents.values(), /\bview\s*\(|View::make|(?:->|::)render\w*\s*\(/i)
    project.run()
    // Stored XSS: pass 1 saw request data written into tables; pass 2 reads them back as sources.
    if (project.storedWrites.size) {
      const tables = [...project.storedWrites.keys()]
      const readsBack = tables.some((t) => t.startsWith("field:")) || tables.map((t) => new RegExp(`\\bFROM\\s+[\`"]?${t}\\b`, "i")).some((re) => [...contents.values()].some((c) => re.test(c)))
      if (readsBack) {
        const second = new Project()
        second.storedSources = project.storedWrites
        second.views = project.views
        for (const f of project.allFiles()) second.add(f.file, f.content, f.ast)
        second.startFrom(project)
        // The first run's summaries are no longer needed: on a large app they are half the memory.
        project = second
        second.run()
      }
    }

    const issues: Issue[] = []
    const seen = new Set<string>()
    // One finding per sink, but every distinct path into it is kept: DVWA's
    // xss_r/index.php echoes $html from low.php, medium.php and high.php, and
    // each source file is a separate place to fix.
    const byId = new Map<string, Issue>()
    const inside = new Map<Issue, string>()
    const reach = reachability(project)
    const judge = roles("php", contents)
    const places = new Map<string, { kind: string; steps: { file: string; line: number; text: string }[] }[]>()
    for (const f of project.findings) for (const steps of [f.steps, ...(f.alt ?? [])].map((x) => Array.isArray(x) ? x : x.steps)) {
      const k = `${f.kind}:${f.file}:${f.line}`
      places.set(k, [...(places.get(k) ?? []), { kind: f.kind, steps: steps.map((s) => ({ ...s, file: s.file ?? f.file })) }])
    }
    const CAP = /\b(?:current_user_can|is_super_admin|user_can|check_admin_referer)\s*\(/
    for (const f of project.findings.sort(byPlace)) {
      if (issues.length >= MAX_FINDINGS) break
      const checked = f.kind === "ssrf" && addressChecked(contents, f)
      const hops = checked && redirectsFollowed("php-taint", contents, f.steps, f)
      const rule = hops ? redirectRule("php-taint") : RULES[f.kind]
      const id = `${rule.id}-${f.file}:${f.line}`
      if (seen.has(id)) {
        const first = byId.get(id)
        const flow = flowOf(f)
        const key = (fl: FlowStep[]) => fl.map((x) => `${x.text}@${x.file ?? ""}:${x.line ?? ""}`).join(">")
        if (first?.flow && key(flow) !== key(first.flow) && !(first.altFlows ?? []).some((a) => key(a) === key(flow)) && (first.altFlows?.length ?? 0) < MAX_ALT_FLOWS)
          first.altFlows = [...(first.altFlows ?? []), flow]
        continue
      }
      seen.add(id)
      let ageDays = 0
      try { ageDays = await ctx.git.blameAgeDays(f.file, f.line) } catch { /* blame unavailable */ }
      const line = contents.get(f.file)?.split(/\r?\n/)[f.line - 1]?.trim().slice(0, 200)
      // Who can get here: a public entry point names itself; admin-only code is one step less certain.
      const def = project.defAt(f.file, f.line)
      const entry = def ? reach.open.get(def.node) : undefined
      const body = def ? (contents.get(def.file) ?? "").split(/\r?\n/).slice((def.node.loc?.start?.line ?? 1) - 1, f.line - 1).join("\n") : ""
      const adminOnly = !!def && !entry && (reach.admin.has(def.node) || CAP.test(body))
      let confidence: Issue["confidence"] = f.weak ? "medium" : "high"
      if (adminOnly) confidence = confidence === "high" ? "medium" : "low"
      // The Host header / the whole $_SERVER array: web servers usually accept only configured hosts.
      // Still worth a look for SQL and shell; for paths, includes, redirects and output, listed with --all.
      if (/HTTP_HOST|^\$_SERVER$/.test(f.source) && f.kind !== "sql" && f.kind !== "cmd") confidence = confidence === "high" ? "medium" : "low"
      // http or https, as a proxy says: it picks no host.
      if (f.kind === "ssrf" && /HTTP_X_FORWARDED_(?:PROTO|SSL|PORT)/.test(f.source)) confidence = "low"
      // Sending the browser back where it came from: an attacker's page would only get its own visitor back.
      if (f.kind === "redirect" && /HTTP_REFERER|\('referer'\)/i.test(f.source)) confidence = "low"
      // The request path ($_SERVER['REQUEST_URI'], PHP_SELF, PATH_INFO) arrives URL-encoded and
      // mostly flows into the app's own links and same-page redirects: 7 of 7 reviewed were noise.
      if (/REQUEST_URI|getRequestUri\(|getPathInfo\(|PHP_SELF|PATH_INFO|QUERY_STRING|DOCUMENT_ROOT|SCRIPT_NAME/.test(f.source) && f.kind !== "sql" && f.kind !== "cmd") confidence = "low"
      // A guard on the same value just above the sink: an allowlist, a pattern check, a same-host check.
      if (guardedNearby(contents.get(f.file) ?? "", f.line, f.source, f.kind)) confidence = "low"
      if (f.vetted && !hops) confidence = "low"
      if (checked) confidence = hops && confidence !== "low" ? "medium" : "low"
      // Stored data an administrator wrote (settings screens): they would be attacking themselves.
      if (/ stored in \w+ at (?:[^ ]*\/)?(?:admin|administrator|backend|dashboard)\//i.test(f.source)) confidence = "low"
      // A model field linked by name only: the read may be another model's field of the same name.
      if (/ stored in field \w+ at (?:[^ ]*\/)?(?:admin|administrator|backend|dashboard)\//i.test(f.source)) confidence = "low"
      // A tool of a developer's AI agent: it reads the files it is asked to.
      if ((f.kind === "file" || f.kind === "ssrf") && /\bLaravel\\Mcp\\/.test(contents.get(f.steps[0]?.file ?? f.file) ?? "")) confidence = "low"
      // Commands typed by whoever runs the server.
      if (/(?:^|\/)cli\/|\.cli\.php$/i.test(f.steps[0]?.file ?? f.file)) confidence = "low"
      // The installer runs once, before the application exists, and asks its operator for these very values.
      if (/(?:^|\/)(?:(?:\w+[_-])?install|installer|installation|setup)\//i.test(f.file) || /(?:^|\/)Install(?:er|ation)?Controller\.php$/.test(f.file) || f.kind === "xss" && /(?:^|\/)(?:install|installer|setup)\.php$/i.test(f.file)) confidence = "low"
      // Request values packed into a query string behind a fixed URL (http_build_query) choose
      // parameters, not where the browser goes: 2 of 2 reviewed "open redirects".
      if (f.kind === "redirect" && f.steps.some((s) => /http_build_query/.test(s.text))) confidence = "low"
      const who = confidence === "low" || entry || adminOnly ? undefined : judge(places.get(`${f.kind}:${f.file}:${f.line}`) ?? [])
      if (who) confidence = who.most
      const where = who ? who.says : entry ? ` Reachable from ${entry}.` : adminOnly ? " Reachable from admin screens only (or after a capability check): an administrator would have to be the attacker or be tricked into it." : ""
      issues.push({
        id,
        category: "security",
        severity: rule.severity,
        title: rule.title,
        location: `${f.file}:${f.line}`,
        ageDays,
        detail: `${rule.detail} Data flow: ${trace(f)}.${where}`,
        ...(line ? { evidence: line } : {}),
        rule: rule.id,
        confidence,
        flow: flowOf(f),
        ...(f.alt?.length ? { altFlows: distinctFlows(flowOf(f), f.alt.map(flowOf)) } : {}),
      })
      byId.set(id, issues[issues.length - 1])
      // Reported at the call that hands the value in: the source and the dangerous call may both be further inside.
      const from = f.steps[0], to = f.steps[f.steps.length - 1]
      if (from?.file && to?.file && from.line && to.line && !(from.file === f.file && from.line === f.line) && `${to.file}:${to.line}` !== `${f.file}:${f.line}`)
        {
        // The place to fix is where the text was put together: a page that builds its own SQL for a shared query() keeps its finding.
        const built = f.steps.findLast((s) => s.file && s.line && /^string$|^(?:sprintf|implode|join|vsprintf)\(\)$/.test(s.text)) ?? to
        inside.set(issues[issues.length - 1], `${f.kind}|${built.file}:${built.line}`)
      }
    }
    mergeSamePath(issues, inside)

    // Broken access control: public / any-user entry points reaching privileged actions.
    for (const a of auditAccessControl(project)) {
      if (issues.length >= MAX_FINDINGS) break
      const rule = `php-taint-${a.kind}`
      const id = `${rule}-${a.file}:${a.line}`
      if (seen.has(id)) continue
      seen.add(id)
      let ageDays = 0
      try { ageDays = await ctx.git.blameAgeDays(a.file, a.line) } catch { /* blame unavailable */ }
      const who = a.exposure === "public" ? "any visitor (no login)" : "any logged-in user, including subscribers"
      const line = contents.get(a.file)?.split(/\r?\n/)[a.line - 1]?.trim().slice(0, 200)
      const path = `${a.hook} → ${a.chain.join(" → ")} → ${a.action}`
      const text = a.kind === "csrf"
        ? { severity: "warning" as const, title: `CSRF: ${a.action} changes data without a nonce check`, detail: `${path} checks the user's capability but not a nonce, so another site can make a logged-in administrator's browser send this request. Verify a nonce (check_admin_referer / check_ajax_referer) before acting.`, confidence: "medium" as const }
        : a.kind === "data-exposure"
          ? { severity: "critical" as const, title: `Sensitive data sent to unauthenticated requests by ${a.action}`, detail: `${who} can call ${path}, which returns user records or secret options with no capability check. Return only public fields, or require the right capability.`, confidence: "medium" as const }
          : a.settings
            ? { severity: "critical" as const, title: `Missing authorization: ${a.exposure === "public" ? "unauthenticated" : "any logged-in user's"} request changes settings via ${a.action}`, detail: `${who} can call ${path} and store a value from the request, with no capability check (current_user_can) on the way. Plugin settings changed by visitors are a common takeover path (redirect URLs, script snippets, role defaults). Check the capability before saving.`,
                // Anonymous AJAX / REST: shown. Subscriber-level handlers and every-request hooks: listed with --all.
                confidence: (a.exposure === "public" && !/^(?:init|admin_init|wp_loaded|plugins_loaded|wp|template_redirect)$/.test(a.hook) ? "medium" : "low") as "medium" | "low" }
            : { severity: "critical" as const, title: `Missing authorization: ${a.action} is reachable by ${a.exposure === "public" ? "unauthenticated" : "any logged-in"} requests`, detail: `${who} can call ${path} with no capability check (current_user_can) on the way${a.nonce ? "; a nonce is checked, but a nonce is a CSRF token, not a permission" : ""}. Check the capability the action needs before doing it.`, confidence: (a.nonce || a.exposure === "user" ? "medium" : "high") as "medium" | "high" }
      issues.push({
        id,
        category: "security",
        severity: text.severity,
        title: text.title,
        location: `${a.file}:${a.line}`,
        ageDays,
        detail: text.detail,
        ...(line ? { evidence: line } : {}),
        rule,
        confidence: text.confidence,
      })
    }

    // Logic flaws: ignored checks, guards that do not stop, loose secret compares, weak tokens, magic switches.
    for (const l of auditLogic(project)) {
      if (issues.length >= MAX_FINDINGS) break
      if (SKIP_PATH.test(l.file)) continue
      const rule = LOGIC_RULES[l.kind]
      const id = `${rule.id}-${l.file}:${l.line}`
      if (seen.has(id)) continue
      seen.add(id)
      let ageDays = 0
      try { ageDays = await ctx.git.blameAgeDays(l.file, l.line) } catch { /* blame unavailable */ }
      const line = contents.get(l.file)?.split(/\r?\n/)[l.line - 1]?.trim().slice(0, 200)
      issues.push({
        id, category: "security", severity: rule.severity, title: rule.title, location: `${l.file}:${l.line}`, ageDays,
        detail: `${rule.detail} Here: ${l.what}.`, ...(line ? { evidence: line } : {}), rule: rule.id,
        // A file left in the web root is judged by its name alone; 3 of 3 reviewed were dump
        // scripts and helper CLIs never served. Listed with --all.
        confidence: l.kind === "public-sensitive-file" ? "low" : l.weak ? "medium" : "high",
      })
    }
    if (issues.length >= MAX_FINDINGS) ctx.log(`[php-taint] stopped at ${MAX_FINDINGS} findings: the report is incomplete`)
    issues.push(...(await uploadIssues("php-taint", contents, (f, l) => ctx.git.blameAgeDays(f, l), issues)))
    const security: [string, string][] = []
    for (const f of ctx.files) if (/(?:^|\/)security\.ya?ml$/.test(f)) { const t = await ctx.readFile(f); if (t) security.push([f, t]) }
    issues.push(...(await accessIssues("php-taint", contents, (f, l) => ctx.git.blameAgeDays(f, l), security)))
    return issues
  },
}

function byPlace(a: Finding, b: Finding) {
  return a.file.localeCompare(b.file) || a.line - b.line
}

/**
 * The same path as `trace`, as structured steps for the report's graph:
 * source → steps → sink. Placeholder steps ("string": the value was
 * concatenated into a string) are kept only when they are all there is.
 */
/** Paths shown as alternatives must start somewhere new: same files in the same order is the same fix. */
function distinctFlows(first: FlowStep[], alts: FlowStep[][]): FlowStep[][] {
  const sig = (fl: FlowStep[]) => [...new Set(fl.map((x) => x.file ?? ""))].join(">")
  const seen = new Set([sig(first)])
  return alts.filter((a) => !seen.has(sig(a)) && (seen.add(sig(a)), true))
}

/** Further paths kept per sink beyond the first: enough to name each place to fix. */
const MAX_ALT_FLOWS = 5

export function flowOf(f: Finding): FlowStep[] {
  const out: FlowStep[] = []
  const first = f.steps[0]
  const at = (s: { file?: string; line: number } | undefined) =>
    s ? { ...(s.file ?? f.file ? { file: s.file ?? f.file } : {}), ...(s.line ? { line: s.line } : {}) } : {}
  // Long paths keep only their last steps; the source still gets the earliest location known.
  if (!first || first.text !== f.source) out.push({ role: "source", text: f.source, ...at(first) })
  for (const [i, s] of f.steps.entries()) {
    if (s.text === "string" && f.steps.length > 1) continue
    out.push({ role: i === 0 && first?.text === f.source ? "source" : "step", text: s.text, ...at(s) })
  }
  // Interprocedural findings are reported at the call site (`find()`), which the
  // path already passed through; the dangerous call is then the path's last step.
  if (out.some((s) => s.text === f.sink && s.line === f.line) && out.length > 1) {
    out[out.length - 1] = { ...out[out.length - 1], role: "sink" }
    return out
  }
  out.push({ role: "sink", text: f.sink, file: f.file, line: f.line })
  return out
}

/** `$_GET['id'] (index.php:3) → $id → string → mysqli_query() (index.php:5)` */
export function trace(f: Finding): string {
  const parts: string[] = []
  let lastFile = ""
  // Long paths keep only their last steps; always name where the data came from.
  if (f.steps[0]?.text !== f.source) parts.push(`${f.source} … `)
  for (const s of f.steps) {
    const where = s.file && s.file !== lastFile ? ` (${s.file}:${s.line})` : s.line ? ` (line ${s.line})` : ""
    if (s.text === "string" && parts.at(-1) === "string") continue
    parts.push(`${s.text}${where}`)
    if (s.file) lastFile = s.file
  }
  parts.push(`${f.sink} (${f.file === lastFile ? `line ${f.line}` : `${f.file}:${f.line}`})`)
  return parts.filter((p) => !p.startsWith("string")).join(" → ")
}

/** Name of the request key behind a source label: `$_POST['format']` → format, `->get('referer')` → referer. */
function sourceKey(source: string): string | null {
  return source.match(/\[\s*['"]([\w-]+)['"]\s*\]|\(\s*['"]([\w-]+)['"]\s*\)/)?.slice(1).find(Boolean) ?? null
}

/**
 * Up to eight lines above the sink, a check that bounds the value: in_array / array_key_exists /
 * preg_match on the same request key, or a lookup in the project's own map (isset($formats[$v])).
 * For redirects, a comparison with the site's own host. isset() on the superglobal itself only
 * says the key is present. Deep-PHP review 2026-11-17: 3 allowlist and 3 same-host false positives.
 */
/**
 * The address is checked before it is fetched: private ranges refused, the host compared or looked up in a list,
 * a fixed start required, or a helper named for it. Looked for in the function of every step on the way.
 */
export function addressChecked(contents: Map<string, string>, f: { file: string; line: number; steps: { file?: string; line: number }[] }): boolean {
  const check = /CURLOPT_RESOLVE|NO_PRIV_RANGE|NO_RES_RANGE|wp_http_validate_url|wp_safe_remote_|\b(?:is|assert|check|validate|verify|ensure|guard|block|reject)_?\w*(?:ssrf|safe|public|private|internal|local|allowed|external|trusted)\w*\s*\(|SafeHttp|UrlSafety|UnsafeUrl|ssrf\w*(?:guard|protect|check|valid|safe)\w*|starts_with:https?:\/\/\w|(?:allow|white|trust|permit)\w*(?:hosts?|domains?|urls?|origins?)|in_array\s*\(\s*\$\w*(?:host|domain|url)|\$\w*host\w*\s*[!=]==?|(?:str_starts_with|strpos|strncmp)\s*\(\s*\$\w*(?:url|uri|link)\w*\s*,(?!\s*['"](?:https?|\/|:|ftp))/i
  const at = [...f.steps.filter((s) => s.line > 0), { file: f.file, line: f.line }]
  return at.some((s) => {
    const whole = contents.get(s.file ?? f.file) ?? ""
    // Symfony's guarded client is wrapped once, in the constructor, far from the request.
    if (/new\s+\\?(?:\w+\\)*NoPrivateNetworkHttpClient\s*\(/.test(whole)) return true
    const lines = whole.split(/\r?\n/)
    let from = Math.min(s.line, lines.length) - 1
    for (let n = 0; from > 0 && n < 80 && !/\bfunction\s+\w+\s*\(/.test(lines[from]); n++) from--
    // Comments are not checks: "TODO: validate that the URL is allowed".
    return check.test(lines.slice(Math.max(0, from), s.line).filter((l) => !/^\s*(?:\/\/|#|\*|\/\*)/.test(l)).join("\n"))
  })
}

export function guardedNearby(content: string, line: number, source: string, kind: string): boolean {
  if (!content) return false
  const window = content.split(/\r?\n/).slice(Math.max(0, line - 9), line).join("\n")
  if (kind === "redirect" && pinnedSite(window)) return true
  if (kind === "redirect" && /getHost\s*\(|getSchemeAndHttpHost\s*\(|PHP_URL_HOST|\$_SERVER\[\s*['"](?:HTTP_HOST|SERVER_NAME)['"]\s*\]\s*[!=]==?|redirect_allow|allowed_?hosts|isSameOrigin|is_safe_url|\b(?:allows|isAllowed|isTrusted|isRegistered)_?(?:Redirect|Host|Domain|Origin)|wp_validate_redirect/i.test(window)) return true
  const key = sourceKey(source)
  if (!key) return false
  return window.split("\n").some((l) => {
    if (!l.includes(key)) return false
    // Which characters or sites a pattern lets through decides whether it protects this use.
    const m = /\bpreg_match\s*\(\s*(['"])(.)((?:(?!\1)[^\\]|\\.)*)\2[a-zA-Z]*\1/.exec(l)
    if (m) return mayGuard(m[3], kind === "path-traversal" || kind === "include" ? "file" : kind)
    // A list of schemes says nothing about the site.
    if ((kind === "ssrf" || kind === "redirect" || kind === "file") && /scheme/i.test(l) && /['"]https?['"]/.test(l)) return false
    return /\b(?:in_array|array_key_exists|preg_match)\s*\(|\bisset\s*\(\s*\$(?!_(?:GET|POST|REQUEST|COOKIE|SERVER|FILES)\b)\w+\s*\[\s*\$/.test(l)
  })
}

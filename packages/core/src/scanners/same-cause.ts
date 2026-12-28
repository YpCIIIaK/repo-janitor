import type { FlowStep, Issue } from "../schema"

/**
 * One finding per cause. A task id that is never checked and then used by five file calls is one thing to fix:
 * it becomes one finding that lists the other places.
 *
 * Only the deep engines say where a value comes from, so only their findings are joined, and only when the
 * value that arrives is known by name. When in doubt the findings stay apart: a joined finding hides one that is not the same.
 */

/** Names of a whole bag of values. Two fields taken from one bag are two causes. */
const BAG = /^\$?_?(?:(?:req|request|raw|json|form|post|get|query|url|route|search|input|parsed|validated|cleaned)_?)?(?:req|request|ctx|context|event|data|body|payload|params?|parameters|query|query_?string|args|arguments|kwargs|opts|options|input|inputs|values?|form|form_?data|fields?|json|obj|object|dto|props|config|settings|search_?params|headers|cookies|files|items?|rows?|record|result|response|res|message|msg|content|contents|text|raw|attr|attrs|attributes|attribs|e|_get|_post|_request|_files|_cookie|_server)$|(?:params|data|body|payload|json|input|request|args)$/i
const NAME = /^\$?[A-Za-z_][\w$]*$/
/** A field asked for by a literal name: `$_POST['id']`, `.get("id")`. */
const FIELD = /[[(]\s*(['"])([\w.:-]+)\1\s*[\]),]/
/** A field written as a member of the request: `req.query.host`, `request.args.id`. */
const MEMBER = /\b(?:query|params|body|args|cookies|headers)\.([A-Za-z_]\w*)$/
/** Taken apart later: what is read out of it has names of its own. */
const OPENED = /JSON\.parse|json_decode|json\.loads?|yaml\.\w*load|unserialize|array_keys|array_values|Object\.(?:keys|values|entries)/
/** The engines' own words for one named input. */
const NAMED = /^(?:route|url parameter|request parameter|upload|app input|param|body)\s+[{<]?([A-Za-z_]\w*)[}>]?$/
/** A field whose name is itself a variable: a helper that reads any field for its callers. */
const ANY_FIELD = /\[\s*\$?[A-Za-z_]\w*\s*\]|(?:get|getlist|getall|input|query|param|post|header|cookie|request|has|only)\s*\(\s*\$?[A-Za-z_]\w*\s*[,)]/i

const at = (s: FlowStep) => `${s.file}:${s.line}`

/** The value leaves a function of the file it came in: a helper that reads for others, and its variable is everybody's. */
function handedBack(rest: FlowStep[], file: string, source: string): boolean {
  return rest.some((s) => {
    if (s.text === "return") return true
    const called = s.file !== file && /([A-Za-z_]\w*)\(\)$/.exec(s.text)?.[1]
    return !!called && new RegExp(`(?:function\\s*&?|def|const|let|var|async)\\s+${called}\\b|^\\s*(?:async\\s+|public\\s+|static\\s+|private\\s+)*${called}\\s*\\([^)]*\\)[^;]*\\{`, "m").test(source)
  })
}

/** The place where the value first gets its own name, or undefined when the path does not show it. */
export function originOf(flow: FlowStep[], linesOf: (file: string) => string[]): string | undefined {
  const first = flow[0]
  if (flow.length < 2 || !first?.file || !first.line) return undefined
  for (const [i, s] of flow.slice(0, -1).entries()) {
    // Out of the file the value came in: what is named there is named for every caller.
    if (!s.file || !s.line || s.file !== first.file) return undefined
    const code = linesOf(s.file)[s.line - 1] ?? ""
    const field = FIELD.exec(s.text)?.[2] ?? MEMBER.exec(s.text)?.[1]
    // A long path keeps only its end, and then the place next to the source is not where the source is.
    if (field) return code.includes(field) ? `${at(s)}|${field}` : undefined
    if (ANY_FIELD.test(code)) return undefined
    const name = i === 0 ? NAMED.exec(s.text)?.[1] : NAME.test(s.text) ? s.text : undefined
    if (!name || BAG.test(name)) continue
    // `const { a, b } = body`, or a list taken apart later: still a bag when something is read out of it.
    const rest = flow.slice(i + 1)
    if (rest.some((x) => OPENED.test(x.text) || x.text.startsWith(`${name}.get`) || x.text.startsWith(`${name}[`) || x.text.startsWith(`${name}->`))) continue
    if (handedBack(rest, first.file, linesOf(first.file).join("\n"))) return undefined
    return code.includes(name) ? `${at(first)}|${at(s)}|${name}` : undefined
  }
  return undefined
}

const MANY_CALLERS = 8
const BUILDS = /^string$|^f"|^`|\{\}|join\(\)|sprintf|implode|concat|format\(|^\+$/

/**
 * A shared helper that takes the request apart and hands one unchecked field to page after page, each giving it
 * to the same call: `parse_import_json()` in twenty pages. The helper is the place to fix.
 */
function helperOf(i: Issue): string | undefined {
  const flow = i.flow ?? [], sink = flow.at(-1)
  if (!sink?.file || flow.length < 4) return undefined
  const back = flow.findLastIndex((s, k) => k < flow.length - 1 && s.file !== sink.file)
  const inside = flow[back], call = flow[back + 1]
  if (!inside?.file || !call || !/\w\(\)$/.test(call.text) || call === sink) return undefined
  // A helper that reads the request itself, `input($key)`, serves a different field to every caller.
  if (flow[0]!.file === inside.file) return undefined
  // It left the helper as one value and goes on as it is.
  if (flow.slice(back + 2, -1).some((s) => !NAME.test(s.text) || BUILDS.test(s.text))) return undefined
  return `${at(inside)}|${inside.text}|${call.text}|${sink.text}`
}

const RANK: Record<string, number> = { high: 0, medium: 1, low: 2 }

/** Joins findings with one cause. The most certain one stays, with the others as its `places`. */
export async function mergeSameCause(issues: Issue[], readFile: (file: string) => Promise<string | null>): Promise<Issue[]> {
  const deep = issues.filter((i) => /^(?:js|py|php)-taint-/.test(i.rule ?? "") && (i.flow?.length ?? 0) > 1)
  if (deep.length < 2) return issues
  const text = new Map<string, string[]>()
  for (const f of new Set(deep.map((i) => i.flow![0]!.file))) if (f) text.set(f, ((await readFile(f)) ?? "").split(/\r?\n/))
  const linesOf = (file: string) => text.get(file) ?? []

  const out = new Map<Issue, Issue>(), gone = new Set<Issue>()
  const join = (keyOf: (i: Issue) => string | undefined, least: number, why: string) => {
    const groups = new Map<string, Issue[]>()
    for (const i of deep) {
      if (gone.has(i)) continue
      const key = keyOf(i)
      if (key) groups.set(`${i.rule}|${key}`, [...(groups.get(`${i.rule}|${key}`) ?? []), i])
    }
    for (const group of groups.values()) {
      if (group.length < least) continue
      const [best, ...rest] = group.map((i) => out.get(i) ?? i).sort((a, b) => (RANK[a.confidence ?? "high"] ?? 0) - (RANK[b.confidence ?? "high"] ?? 0))
      const kept = group.find((i) => (out.get(i) ?? i) === best)!
      for (const i of group) if (i !== kept) gone.add(i)
      const more = rest.flatMap((i) => [i.location, ...(i.places ?? [])])
      const named = more.slice(0, 10).join(", ")
      out.set(kept, {
        ...best!,
        places: [...(best!.places ?? []), ...more],
        detail: `${best!.detail} ${why} ${more.length} more ${more.length === 1 ? "place" : "places"}: ${named}${more.length > 10 ? ` and ${more.length - 10} more` : ""}.`,
      })
    }
  }
  join((i) => originOf(i.flow!, linesOf), 2, "The same value is used the same way in")
  join(helperOf, MANY_CALLERS, "The same helper hands it on in")
  return gone.size ? issues.filter((i) => !gone.has(i)).map((i) => out.get(i) ?? i) : issues
}

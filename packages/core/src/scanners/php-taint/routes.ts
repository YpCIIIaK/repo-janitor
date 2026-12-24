/**
 * Controller parameters the router fills from the URL: Symfony's `@Route("/x/{tag}")` and
 * `#[Route('/x/{tag}')]` above the action, Laravel's `Route::get('/x/{tag}', [Ctrl::class, 'show'])`.
 */
export interface RouteParam { name: string; path: boolean }

interface Action { params: string[]; content: string; cls: string; start: number; /** Positions that can hold text. */ text: number[] }

const SYMFONY = /(?:@|#\[\s*(?:\w+\\)*)Route\(\s*(?:(?:path|value)\s*[=:]\s*)?["']([^"']*\{[^"']*)["']([\s\S]*?)(?:\)\s*\]|\n\s*\*\/|\)\s*\n)/g
const LARAVEL = /Route::(?:get|post|put|patch|delete|any|match)\(\s*(?:\[[^\]]*\]\s*,\s*)?['"]([^'"]*\{[^'"]*)['"]\s*,\s*(?:\[\s*\\?([\w\\]+)::class\s*,\s*['"](\w+)['"]\s*\]|['"]([\w\\]+)@(\w+)['"])([^;]*);/g
/** Requirements that leave nothing to inject: digits, word characters, one of a few words. */
const NARROW = /^\^?\(?(?:\\[dw][+*]?|\[[\w\\-]+\](?:[+*]|\{[\d,]+\})?|\w+(?:\|\w+)+)\)?\$?$/

function fill(a: Action, uri: string, rules: string, out: Map<number, RouteParam>) {
  const vars = [...uri.matchAll(/\{(\w+)\??(?:<([^>]*)>)?[^}]*\}/g)]
  vars.forEach((m, k) => {
    const name = m[1]
    const own = m[2] ?? new RegExp(`['"]?\\b${name}\\b['"]?\\s*(?:=>|=|:|,)\\s*['"]([^'"]+)['"]`).exec(rules)?.[1] ?? ""
    if (NARROW.test(own) || new RegExp(`where(?:Number|Uuid|Ulid|Alpha\\w*|In)\\(\\s*['"]${name}`).test(rules)) return
    const named = a.params.indexOf(name.toLowerCase())
    const i = named >= 0 ? named : a.text[k] ?? -1
    if (i >= 0 && a.text.includes(i)) out.set(i, { name, path: /^\.[+*]|\[\^/.test(own) })
  })
}

/** The parameters of one action named by the annotations right above it. */
export function annotatedParams(a: Action): Map<number, RouteParam> {
  const out = new Map<number, RouteParam>()
  if (!a.text.length || !/Route\s*\(|MapQueryParameter/.test(a.content)) return out
  const above = a.content.slice(Math.max(0, a.start - 1500), a.start)
  // No further up than the end of the previous member.
  const near = above.slice(Math.max(above.lastIndexOf("}\n"), above.lastIndexOf(";\n"), 0)) + a.content.slice(a.start, a.start + 600).split("function")[0] + "\n"
  // #[MapQueryParameter] string $sort
  const list = a.content.slice(a.start, a.start + 1500).split(/\)\s*(?::|\{)/)[0] ?? ""
  for (const m of list.matchAll(/#\[(?:\w+\\)*MapQueryParameter[^\]]*\]\s*(?:\??string\s+)?\$(\w+)/g)) { const i = a.params.indexOf(m[1].toLowerCase()); if (a.text.includes(i)) out.set(i, { name: m[1], path: true }) }
  for (const m of near.matchAll(SYMFONY)) fill(a, m[1], m[2], out)
  return out
}

/** Laravel route files: `class.method` → its URI and constraints. */
export function laravelRoutes(content: string): { cls: string; method: string; uri: string; rules: string }[] {
  if (!/\bRoute::/.test(content)) return []
  return [...content.matchAll(LARAVEL)].map((m) => ({
    cls: ((m[2] ?? m[4]).split("\\").pop() ?? "").toLowerCase(), method: (m[3] ?? m[5]).toLowerCase(), uri: m[1], rules: m[6],
  }))
}

export function laravelParams(a: Action, uri: string, rules: string): Map<number, RouteParam> {
  const out = new Map<number, RouteParam>()
  fill(a, uri, rules, out)
  return out
}

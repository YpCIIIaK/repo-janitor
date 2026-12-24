import { Runner, SITE, type Fn, type Outcome, type Target, type World } from "./run"

export { jsRoot, jsWorld } from "./js"
export { pyRoot, pyWorld } from "./py"
export type { World } from "./run"

const EVIL = "evil.example"

const host = (v: string, base?: string): string => { try { return new URL(v, base).hostname } catch { return "" } }

/** Values that a browser takes to another site although a hasty check calls them our own page. */
const REDIRECTS = [`//${EVIL}`, `https:///${EVIL}`, `HTTPS://${EVIL}`, `/\\${EVIL}`, `\\\\${EVIL}`]

/**
 * Does the framework send a backslash in `Location` as it is? A browser reads `/\evil.com` as `//evil.com`, but
 * `/%5Cevil.com` is a page of ours. Measured on the libraries themselves: Express from 4.20, Fastify, Hono, Tornado
 * and Werkzeug before 3 send it raw; Django, Starlette, Koa and Werkzeug 3 encode it.
 */
export function rawBackslash(sink: string, content: string, oldFlask = false): boolean {
  if (/headers\[|Location/.test(sink)) return true
  if (/RedirectResponse|HttpResponse\w*Redirect|HTTPFound/.test(sink)) return false
  if (/\bimport\s+django\b|\bfrom\s+django\b/.test(content)) return false
  if (/\bimport\s+flask\b|\bfrom\s+(?:flask|werkzeug|quart)\b/.test(content)) return oldFlask
  return !(/\bctx\.|\bc\.redirect/.test(sink) && /['"](?:koa|@koa\/[\w-]+|koa-[\w-]+)['"]/.test(content))
}
/** `flask==2.3`, `werkzeug<3`, `Flask = "^2"` in a list of requirements. */
export const OLD_FLASK = /^[\s"']*(?:flask|werkzeug)\s*(?:\[[^\]]*\])?\s*(?:=\s*["'][\^~]?|==|~=|<=?|>=?[\d.]+\s*,\s*<=?)\s*(?:[012]\.|3(?:\.0)*\s*(?:["',;\s]|$)(?<=<\s*3(?:\.0)*.?))/im
/** Internal addresses beyond `127.0.0.1` and `localhost`. */
const INTERNAL = ["http://[::1]/", "http://169.254.169.254/latest/", "http://10.0.0.1/", "http://192.168.1.1/", "http://172.16.0.1/", "http://0.0.0.0/", "http://127.0.0.2/", "http://[::ffff:127.0.0.1]/", "http://LOCALHOST/"]

/** Names of sites written in the code of the check. */
function sites(text: string): string[] {
  const found = [...text.replace(/\\\./g, ".").matchAll(/['"`/^@.)(?]((?:[a-z0-9-]+\.)+(?:com|net|org|io|dev|app|it|de|fr|eu|uk|cn|ru|co|ai|me|cloud|gov|edu|info|tv|gg)(?:\.[a-z]{2})?)(?=['"`/\\$:)|?]|\b)/gi)].map((m) => m[1].toLowerCase())
  return [...new Set(found)].slice(0, 4)
}

/** `blocked` is the plain bad value the check does stop; without it nothing on the way looks at the value at all. */
export interface Hole { value: string; blocked?: string }

export const holeText = (h: Hole): string =>
  h.blocked ? ` The check on the way stops \`${h.blocked}\` but lets \`${h.value}\` through.` : ` No check on the way stops \`${h.value}\`.`

/**
 * A value that passes the check on the way to `target`, when an ordinary bad one does not.
 * `text` is the source around the check, for the names of allowed sites.
 */
export function holeIn(world: World, roots: Fn[], target: Target, kind: "redirect" | "ssrf", text: string, slashes = true): Hole | undefined {
  for (const root of roots) {
    const run = new Runner(world, target)
    const lands = (o: Outcome, off: (v: string) => boolean) => typeof o === "object" && off(o.reached instanceof URL ? o.reached.href : String(o.reached))
    /** The same answers to the same unknown conditions, as far as both went. */
    const alike = (a: boolean[], b: boolean[]) => { for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return false; return true }
    const tryAll = (bad: string, good: string[], attacks: string[], off: (v: string) => boolean): Hole | undefined => {
      // It must be a check that works on the plain case and lets an honest value through.
      const plain = run.ways(root, bad)
      if (plain.some((x) => lands(x.end, off))) return { value: bad }
      if (!plain.some((x) => x.end === "stopped")) return undefined
      if (!good.some((g) => run.ways(root, g).some((x) => typeof x.end === "object"))) return undefined
      const value = attacks.find((a) => run.ways(root, a).some((x) => lands(x.end, off) && plain.every((p) => !alike(p.choices, x.choices) || p.end === "stopped")))
      return value === undefined ? undefined : { value, blocked: bad }
    }
    const away = (base?: string) => (v: string) => { const h = host(v, base); return h === EVIL || h.endsWith(`.${EVIL}`) }
    const named = sites(text)
    if (kind === "redirect") {
      const hole = tryAll(`https://${EVIL}/`, ["/home", `${SITE}home`, ...named.map((s) => `https://${s}/`)], slashes ? REDIRECTS : REDIRECTS.filter((x) => !x.includes("\\")), away(SITE))
      if (hole) return hole
    } else {
      const inside = (v: string) => /^(?:127\.|10\.|192\.168\.|172\.16\.|169\.254\.|0\.0\.0\.0$|localhost$|\[::)/.test(host(v))
      const hole = tryAll("http://127.0.0.1/", ["https://example.com/"], INTERNAL, inside)
      if (hole) return hole
    }
    for (const s of named) {
      // Internal addresses are stopped; what about the list of sites?
      const hole = tryAll(`https://${EVIL}/`, [`https://${s}/`, `https://www.${s}/`], [`https://${s}.${EVIL}/`, `https://${s}@${EVIL}/`, `https://${EVIL}/?${s}`, `https://${EVIL}/${s}`, `https://not${s}/`], (v) => away(kind === "redirect" ? SITE : undefined)(v) || host(v) === `not${s}`)
      if (hole) return hole
    }
  }
  return undefined
}

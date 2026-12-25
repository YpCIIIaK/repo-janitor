/**
 * Templates, as the taint engines need them: which of the values handed to a view are printed as they are.
 *
 * Every engine escapes by default and has its own way to say "do not": Blade `{!! $x !!}`, Twig `{{ x|raw }}`,
 * Jinja, Django and Nunjucks `{{ x|safe }}` or an `autoescape off` block, EJS `<%- x %>`, Handlebars `{{{x}}}`,
 * Pug `!= x`. And escaping for HTML does not help in two places: a link that is the value (`href="{{ next }}"`
 * takes `javascript:…`) and script (`onclick="go('{{ x }}')"`: the browser undoes the escaping first). A controller passes the value, the template drops the escaping, and neither file is wrong alone.
 */
import type { ScanContext } from "../scanner"

export interface RawHole {
  file: string
  line: number
  /** The value printed, from the name the view was given: `post.body` → ["post", "body"]. */
  path: string[]
  /** As written in the template. */
  text: string
  /** Printed escaped, where that does not help: a whole link, or script. Absent when it is not escaped at all. */
  where?: "link" | "script"
}

interface Template {
  /** What is printed escaped: raw when the engine was set up without autoescape. */
  plain: RawHole[]
  holes: RawHole[]
  /** Loop variables: `for item in items` → item is an element of items. */
  loops: Map<string, string[]>
  /** Layouts and partials, which see the same values. */
  uses: string[]
}

const TEMPLATE = /\.(?:blade\.php|twig|jinja2?|j2|njk|html?|ejs|hbs|handlebars|mustache|pug|jade|latte|volt)$/i
const SKIP = /(?:^|\/)(?:node_modules|vendor|bower_components|dist|build|coverage|docs?|tests?|__tests__|spec|fixtures|examples?)\//i
const MAX_TEMPLATE = 400_000
const MAX_TEMPLATES = 4000

/** Filters that change the text but leave its markup in place. */
const ESCAPES = /^(?:e|escape|force_escape|escape_once)$/
const KEEPS = /^(?:raw|safe|trim|default|d|upper|lower|capitalize|title|join|first|last|replace|slice|reverse|noescape|string|format|truncate|truncatewords|linebreaksbr|markdown|markdown_to_html|md|nl2br)$/
/** Of those, the ones that escape first when the value is not marked safe yet. */
const ESCAPES_FIRST = /^(?:nl2br|linebreaksbr|markdown_to_html)$/

const NAME = String.raw`[A-Za-z_]\w*`
/** `post.body`, `post['body']`, `$post->body`, `post?.body`; undefined for anything that computes. */
function pathOf(expr: string): string[] | undefined {
  const e = expr.trim().replace(/^\$/, "").replace(/^\((.*)\)$/, "$1").replace(/\s*(?:\?\?|\|\|)\s*(?:''|""|null)$/, "").trim()
  const m = new RegExp(`^${NAME}(?:\\??(?:\\.|->)${NAME}|\\[\\s*(?:['"]\\w+['"]|\\d+)\\s*\\])*$`).exec(e)
  if (!m || /[.>](?:length|size|count|id)$/.test(e) || /^(?:loop|forloop|csrf_field|csrf_token|block|super|children|slot|this|errors|__env)$/.test(e)) return undefined
  return e.split(/\??\.|->|\[/).map((p) => p.replace(/['"\]\s]/g, "")).filter(Boolean)
}

/** `x|trim|raw`: the value, when no filter on the way escapes or rebuilds it. */
function filtered(expr: string, marks: RegExp | null): string[] | undefined {
  const parts = expr.split(/\|(?![^(]*\))/).map((p) => p.trim())
  const filters = parts.slice(1).map((p) => /^\w+/.exec(p)?.[0] ?? "")
  if (marks && !filters.some((f) => marks.test(f))) return undefined
  if (!filters.every((f) => KEEPS.test(f))) return undefined
  const at = marks ? filters.findIndex((f) => marks.test(f)) : -1
  if (filters.some((f, i) => ESCAPES_FIRST.test(f) && (at < 0 || i < at))) return undefined
  return pathOf(parts[0] ?? "")
}

/** The place in the page a value is printed at, when escaping for HTML does not protect it. */
function placeOf(content: string, at: number, after: string): "link" | "script" | undefined {
  const before = content.slice(Math.max(0, at - 600), at)
  const tag = /<([a-zA-Z][\w:-]*)\b([^<]*)$/.exec(before)
  // Still inside the tag: no `>` outside quotes since it opened.
  if (tag && !/^(?:[^"'>]|"[^"]*"|'[^']*')*>/.test(tag[2]!)) {
    if (/\s(?:href|formaction|action|xlink:href)\s*=\s*["']?\s*$/i.test(tag[2]!) && !/^(?:link|base|image|use)$/i.test(tag[1]!)) return "link"
    if (/^(?:iframe|embed|frame)$/i.test(tag[1]!) && /\ssrc\s*=\s*["']?\s*$/i.test(tag[2]!)) return "link"
    if (/\son[a-z]+\s*=\s*(?:"[^"]*|'[^']*)$/i.test(tag[2]!)) return "script"
    return undefined
  }
  const head = content.slice(0, at), open = head.lastIndexOf("<script")
  if (open < 0 || head.indexOf("</script", open) >= 0) return undefined
  const kind = content.slice(open, content.indexOf(">", open))
  if (/type\s*=\s*["']?(?:application\/(?:ld\+)?json|text\/(?:template|html|x-))/i.test(kind) || head.length - open < kind.length) return undefined
  const line = head.slice(Math.max(open + kind.length, head.lastIndexOf("\n") + 1))
  // location = "{{ next }}", var redirectUrl = "{{ next }}": the script will go there.
  if (/(?:\blocation(?:\.href)?|\b\w*(?:redirect|next|return)_?(?:url|to|uri)?)\s*[=:]\s*["']$/i.test(line)) return "link"
  // In quotes the escaped value cannot end the string. Bare (`var id = {{ id }};`) or in backticks it is code.
  return /[=(,:[+?]\s*$/.test(line) && !/^\s*["'`\w]/.test(after) || (line.match(/`/g) ?? []).length % 2 === 1 ? "script" : undefined
}

const RAW_FILTER = /^(?:raw|safe|noescape)$/

export function readTemplate(file: string, content: string): Template {
  const plain: RawHole[] = [], holes: RawHole[] = [], loops = new Map<string, string[]>(), uses: string[] = []
  const starts: number[] = [0]
  for (let i = content.indexOf("\n"); i >= 0; i = content.indexOf("\n", i + 1)) starts.push(i + 1)
  const lineAt = (at: number) => { let lo = 0, hi = starts.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (starts[m]! <= at) lo = m; else hi = m - 1 } return lo + 1 }
  const add = (path: string[] | undefined, at: number, text: string) => { if (path) holes.push({ file, line: lineAt(at), path, text: text.replace(/\s+/g, " ").slice(0, 80) }) }
  /** `{{ x }}`: escaped, which matters only where escaping does not help. */
  const shown = (expr: string, at: number, whole: string) => {
    const parts = expr.split(/\|(?![^(]*\))/), filters = parts.slice(1).map((p) => p.trim())
    // e('js'), e('url'): escaped for that place.
    if (filters.some((f) => /^e(?:scape)?\(\s*['"](?!html)/.test(f))) return
    const path = filtered([parts[0], ...filters.filter((f) => !ESCAPES.test(/^\w+/.exec(f)?.[0] ?? ""))].join("|"), null)
    if (!path || filters.some((f) => RAW_FILTER.test(f))) return
    const hole: RawHole = { file, line: lineAt(at), path, text: whole.replace(/\s+/g, " ").slice(0, 80) }
    if (!filters.length) plain.push(hole)
    // `user.url`: a property of a record, and the record is not the request's.
    if (path.length > 1) return
    const where = placeOf(content, at, content.slice(at + whole.length, at + whole.length + 4))
    if (where) holes.push({ ...hole, where, text: where === "link" ? `link to ${hole.text}` : `script with ${hole.text}` })
  }
  const loop = (name: string | undefined, of: string | undefined) => { const p = of ? pathOf(of.replace(/\|.*$/, "").replace(/\.(?:all|items|values)(?:\(\))?$/, "")) : undefined; if (name && p) loops.set(name.replace(/^\$/, ""), p) }
  const each = (re: RegExp, f: (m: RegExpExecArray) => void) => { for (const m of content.matchAll(re)) f(m as RegExpExecArray) }

  if (/\.blade\.php$/i.test(file)) {
    each(/\{!!([\s\S]{1,300}?)!!\}/g, (m) => add(pathOf(/^\s*nl2br\s*\(([^()]*)\)\s*$/.exec(m[1]!)?.[1] ?? m[1]!), m.index, m[0]))
    each(/(?<!@)\{\{(?!--|\{)([\s\S]{1,300}?)\}\}/g, (m) => shown(m[1]!, m.index, m[0]))
    each(/@foreach\s*\(\s*(\$[\w>-]+(?:\[[^\]]*\])?)\s+as\s+(?:\$\w+\s*=>\s*)?(\$\w+)\s*\)/g, (m) => loop(m[2], m[1]))
    each(/@(?:include(?:If)?|extends|component|each)\s*\(\s*['"]([^'"]+)['"]/g, (m) => uses.push(m[1]!))
  } else if (/\.ejs$/i.test(file)) {
    each(/<%-([\s\S]{1,300}?)-?%>/g, (m) => {
      const part = /^\s*include\s*\(?\s*['"`]([^'"`]+)['"`]/.exec(m[1]!)
      if (part) uses.push(part[1]!)
      else add(pathOf(m[1]!.replace(/;\s*$/, "").replace(/^\s*locals\./, "")), m.index, m[0])
    })
    each(/<%=([\s\S]{1,300}?)-?%>/g, (m) => shown(m[1]!.replace(/;\s*$/, "").replace(/^\s*locals\./, ""), m.index, m[0]))
    each(/([\w.]+)\.(?:forEach|map)\(\s*(?:function\s*)?\(?\s*(\w+)/g, (m) => loop(m[2], m[1]))
    each(/for\s*\(\s*(?:const|let|var)\s+(\w+)\s+of\s+([\w.]+)/g, (m) => loop(m[1], m[2]))
  } else if (/\.(?:hbs|handlebars|mustache)$/i.test(file)) {
    each(/\{\{\{~?\s*([^{}]{1,200}?)\s*~?\}\}\}|\{\{&\s*([^{}]{1,200}?)\s*\}\}/g, (m) => add(pathOf((m[1] ?? m[2])!.replace(/^this\.|^\.\.\/|^@root\./, "")), m.index, m[0]))
    each(/(?<!\{)\{\{~?\s*([\w.]+)\s*~?\}\}(?!\})/g, (m) => shown(m[1]!.replace(/^this\.|^@root\./, ""), m.index, m[0]))
    // {{#each posts}} {{{body}}} {{/each}}: a bare name may be a field of what is walked over.
    each(/\{\{#each\s+([\w.]+)(?:\s+as\s+\|(\w+)[^|]*\|)?/g, (m) => loop(m[2] ?? "*", m[1]))
    each(/\{\{>\s*([\w./-]+)/g, (m) => uses.push(m[1]!))
  } else if (/\.(?:pug|jade)$/i.test(file)) {
    each(/^[ \t]*[\w.#-]*(?:\([^)\n]*\))?!=[ \t]*([^\n]+)$/gm, (m) => add(pathOf(m[1]!), m.index, m[0].trim()))
    each(/^[ \t]*[\w.#-]*\((?:[^)\n]*[\s,])?(?:href|action|formaction)=([\w.]+)(?=[\s,)])/gm, (m) => { const p = pathOf(m[1]!); if (p && !/^[ \t]*(?:link|base)\b/.test(m[0])) holes.push({ file, line: lineAt(m.index), path: p, text: `link to ${m[1]}`, where: "link" }) })
    each(/!\{([^}\n]{1,200})\}/g, (m) => add(pathOf(m[1]!), m.index, m[0]))
    each(/^[ \t]*(?:each|for)\s+(\w+)(?:\s*,\s*\w+)?\s+in\s+([\w.]+)/gm, (m) => loop(m[1], m[2]))
    each(/^[ \t]*(?:include|extends)\s+(\S+)/gm, (m) => uses.push(m[1]!))
  } else if (/\.latte$/i.test(file)) {
    each(/\{(\$[^{}|]{1,120}(?:\|[^{}]*)?)\}/g, (m) => add(filtered(m[1]!, RAW_FILTER), m.index, m[0]))
    each(/\{foreach\s+(\$[\w>-]+)\s+as\s+(?:\$\w+\s*=>\s*)?(\$\w+)/g, (m) => loop(m[2], m[1]))
    each(/\{(?:include|extends|layout)\s+['"]?([\w./-]+)/g, (m) => uses.push(m[1]!))
  } else {
    // Twig, Jinja, Django, Nunjucks, Volt.
    const off: [number, number][] = []
    each(/\{%-?\s*autoescape\s+(?:off|false)\s*-?%\}/g, (m) => { const end = content.indexOf("endautoescape", m.index); off.push([m.index, end < 0 ? content.length : end]) })
    each(/\{\{-?([\s\S]{1,300}?)-?\}\}/g, (m) => {
      const bare = off.some(([a, b]) => m.index > a && m.index < b)
      add(filtered(m[1]!, bare ? null : RAW_FILTER), m.index, m[0])
      if (!bare) shown(m[1]!, m.index, m[0])
    })
    // Tornado: {% raw x %}
    each(/\{%\s*raw\s+([^%]{1,200}?)\s*%\}/g, (m) => add(pathOf(m[1]!), m.index, m[0]))
    each(/\{%-?\s*for\s+(\w+)(?:\s*,\s*(\w+))?\s+in\s+([^%]+?)\s*-?%\}/g, (m) => loop(m[2] ?? m[1], m[3]))
    each(/\{%-?\s*(?:include|extends|embed)\s+['"]([^'"]+)['"]/g, (m) => uses.push(m[1]!))
  }
  return { plain, holes, loops, uses }
}

export class Views {
  private readonly templates = new Map<string, Template>()
  /** By file name without folders or endings: `posts/show.blade.php` → `show`. */
  private readonly byName = new Map<string, string[]>()
  get size(): number { return this.templates.size }

  add(file: string, content: string) {
    this.templates.set(file, readTemplate(file, content))
    const key = file.replace(/^.*\//, "").replace(/\..*$/, "").toLowerCase()
    this.byName.set(key, [...(this.byName.get(key) ?? []), file])
  }

  /** The template a name stands for: `posts.show`, `posts/show.html.twig`, `@Blog/post.html`, `ns::a.b`. */
  find(view: string, from: string): string | undefined {
    const plain = view.replace(/^.*::/, "").replace(/^[@:](?:\w+[/:])?|^\.{0,2}\//, "").replace(/^(?:\.\.?\/)+/, "").replace(/:/g, "/")
    if (!plain || /[${}<>\s]/.test(plain)) return undefined
    const named = TEMPLATE.test(plain)
    const want = (named ? plain : plain.replace(/\./g, "/")).toLowerCase()
    const base = want.replace(/^.*\//, "").replace(/\..*$/, "")
    const fits = (this.byName.get(base) ?? []).filter((f) => {
      const low = f.toLowerCase(), bare = named ? low : low.replace(/^(.*\/)?([^/.]+)\.[^/]*$/, (_, d, n) => `${d ?? ""}${n}`)
      return bare === want || bare.endsWith(`/${want}`)
    })
    if (fits.length < 2) return fits[0]
    // Several themes or apps have one: the nearest to the code that asks.
    const near = (f: string) => { const a = f.split("/"), b = from.split("/"); let i = 0; while (a[i] === b[i] && i < a.length) i++; return i }
    return [...fits].sort((a, b) => near(b) - near(a) || a.length - b.length)[0]
  }

  /** The values a view prints as they are, named from what it was given. */
  raw(view: string, from: string, unescaped = false): RawHole[] {
    const first = this.find(view, from)
    if (!first) return []
    const out: RawHole[] = [], seen = new Set<string>()
    const walk = (file: string, loops: Map<string, string[]>, depth: number) => {
      const t = this.templates.get(file)
      if (!t || depth > 4 || seen.has(file)) return
      seen.add(file)
      const here = new Map([...loops, ...t.loops])
      for (const h of unescaped && /\.html?(?:\.\w+)?$/i.test(file) ? [...t.holes, ...t.plain] : t.holes) {
        let path = h.path
        for (let i = 0; i < 4 && here.has(path[0]!); i++) { const of = here.get(path[0]!)!; if (of[0] === path[0]) break; path = [...of, ...path.slice(1)] }
        out.push({ ...h, path })
        if (here.has("*") && path === h.path) out.push({ ...h, path: [...here.get("*")!, ...h.path] })
      }
      for (const u of t.uses) { const f = this.find(u, file); if (f) walk(f, here, depth + 1) }
    }
    walk(first, new Map(), 0)
    return out
  }
}

/** The project's templates, read only when some of its code renders one. */
export async function readViews(ctx: ScanContext, code: Iterable<string>, renders: RegExp): Promise<Views> {
  const views = new Views()
  let any = false
  for (const c of code) if (renders.test(c)) { any = true; break }
  if (!any) return views
  for (const file of ctx.files) {
    const norm = file.replace(/\\/g, "/")
    if (!TEMPLATE.test(norm) || SKIP.test(norm) || views.size >= MAX_TEMPLATES) continue
    const size = await ctx.fileSize?.(file)
    if (size != null && size > MAX_TEMPLATE) continue
    const content = await ctx.readFile(file)
    if (content && content.length <= MAX_TEMPLATE) views.add(norm, content)
  }
  return views
}

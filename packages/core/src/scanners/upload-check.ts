/**
 * Upload checks that are there and do not hold: a list of forbidden extensions
 * that forgets some, a file type the client itself sent, a stored name whose
 * extension nobody looked at. No data flow is needed to see them, and data flow
 * does not see them: the request was "checked".
 *
 * Forbidden lists are judged by what they do: a name the list was written to stop
 * is tried with the endings a stock Apache runs as PHP (`.+\.ph(ar|p|tml)$`).
 */
import type { Issue } from "../schema"
import { uncheckedUploads } from "./upload-unchecked"

export interface UploadHole { line: number; kind: "denylist" | "client-type" | "unchecked"; what: string; weak: boolean; hidden?: boolean }

const TEXT = { denylist: {
  title: "Upload check forbids some extensions and lets others through",
  detail: "Uploaded files are refused by a list of forbidden extensions. A list like this is never complete, and this one misses endings the server also runs or the browser also renders. Allow the few extensions the feature needs instead.",
}, "client-type": {
  title: "Uploaded file keeps the client's extension; only its claimed type is checked",
  detail: "The stored file's extension comes from the name the client sent, and nothing checks it: the MIME type compared here is a header of the same request, so an .html or .svg file can be sent as image/png. Served from the application's own address it runs as script there. Take the extension from an allowlist.",
}, unchecked: {
  title: "Uploaded file is stored under the client's name with no look at what it is",
  detail: "The name or the extension the client sent becomes the name of the stored file, and the code that stores it never looks at the extension or the content. Where the folder is served, an .html or .svg file runs as script in the visitor's browser and, on a PHP server, a .php file runs on the server. Accept only the extensions the feature needs.",
} }

/** Something in the text says files arrive here. */
const UPLOADS = /\$_FILES\b|move_uploaded_file|UploadedFile|getClient(?:Original|Filename|Extension|MimeType)|\boriginalname\b|\bmulter\b|formidable|busboy|express-fileupload|\breq(?:uest)?\.files?\b|request\.FILES|UploadFile\b|FileStorage|\bupload(?:ed)?_?file|\$upload/i
const RUNS = /^\.?(?:php\d?|phtml|phar|pht|phps|inc|asp|aspx|ashx|asa|jsp|jspx|cgi|pl|py|sh|bash|exe|bat|cmd|com|dll|msi|vbs|js|mjs|html?|xhtml|shtml|svgz?|xml|swf|htaccess|htpasswd|user\.ini|ini|cfm|rb|jar|war)$/i
const LISTS = /\[((?:[^[\]]|\[[^[\]]*\]){1,1500})\]|\barray\s*\(([^()]{1,1500})\)|\bnew\s+Set\s*\(\s*\[([^\]]{1,1500})\]|\{((?:\s*(['"])\.?\w[\w.]*\5\s*,?){2,80})\}/g
const WORDS = /(['"])([^'"\n]{1,40})\1/g
/** Names of lists that say what they are for. */
const FORBIDS = /block|den(?:y|ied)|danger|forbid|disallow|black|illegal|unsafe|not_?allow|prohibit|restrict|banned?|reject|exclu|execut|excut|harmful|malicious|bad_?/i
const ALLOWS = /(?<!dis|not|not_|un)allow|white|accept|permit|(?<!in)valid|support|(?<!un)safe_?ext/i

/** The files that are taken are named somewhere: by ending, by type, or by a setting that says so. */
const ALLOWLIST = /(?:allow|accept|permit|white|valid|support)\w*(?:ext|mime|type|file)|(?:ext|mime|type)\w*(?:allow|accept|white|list)|validate_extensions|['"|(,. ](?:jpe?g|png|gif|pdf)['"|), ][^;]{0,200}['"|(,. ](?:jpe?g|png|gif|pdf|docx?|zip)['"|), ]/i

/** The function around a place, or the text near it. */
function around(content: string, at: number): string {
  const from = Math.max(content.lastIndexOf("function", at), at - 4000, 0)
  const next = content.indexOf("function", at)
  return content.slice(from, Math.min(next < 0 ? content.length : next, at + 4000))
}

const lineAt = (s: string, at: number) => s.slice(0, at).split("\n").length
/** What `name` is stopped by, asked for the endings that matter. */
const missed = (stops: (name: string) => boolean): string[] => ["phtml", "phar"].filter((e) => !stops(e))

/** A list written to refuse files: everything on it is dangerous, and it knows about PHP. */
export function forbidden(text: string): string[] | undefined {
  const words = [...text.matchAll(WORDS)].map((m) => m[2]!.toLowerCase().trim())
  if (words.length < 2 || !words.some((w) => /^\.?php\d?$/.test(w)) || !words.every((w) => RUNS.test(w))) return undefined
  return words.map((w) => w.replace(/^\./, ""))
}

/** A regular expression literal that stops .php and not .jpg: which endings does it let through? */
function patternHoles(src: string, flags: string): string[] | undefined {
  let re: RegExp
  try { re = new RegExp(src, flags.replace(/[^i]/g, "")) } catch { return undefined }
  const stops = (e: string) => re.test(`photo.${e}`)
  if (!stops("php") || stops("jpg") || stops("txt") || stops("pdf") || stops("css") || stops("zip")) return undefined
  return missed(stops)
}

/** Forbidden-extension checks in upload code that let a PHP or script ending pass. */
function denylists(content: string, php: boolean): UploadHole[] {
  const out: UploadHole[] = []
  const near = (at: number) => content.slice(Math.max(0, at - 160), at)
  /** Files arrive in this very function, it refuses some of them, and no list of the good ones stands next to it. */
  const inUpload = (at: number, constant = false) => {
    const own = around(content, at)
    if (ALLOWLIST.test(own) || /pht(?:ml)?\b[^\n]*phar|phar[^\n]*pht/i.test(own)) return false
    if (constant && !own.includes("function")) return UPLOADS.test(content) && !ALLOWLIST.test(content)
    return UPLOADS.test(own) && /\b(?:return|throw|exit|die|abort|error|unlink|continue|cb|raise)\b|\$this->\w*[eE]rror/.test(content.slice(at, at + 700))
  }
  const add = (at: number, holes: string[], shown: string) => {
    if (!holes.length) return
    out.push({ line: lineAt(content, at), kind: "denylist", weak: !php, what: `${shown} lets ${holes.map((h) => `.${h}`).join(" and ")} through` })
  }
  for (const m of content.matchAll(LISTS)) {
    const list = forbidden(m[1] ?? m[2] ?? m[3] ?? m[4] ?? "")
    if (!list || !inUpload(m.index, true)) continue
    const before = near(m.index).split(/[;{}]\s*\n|\n\s*\n/).at(-1)!, after = content.slice(m.index + m[0].length, m.index + m[0].length + 60)
    // What the list is called, or `in_array($ext, [...])` on its own.
    const name = /([\w$'"-]+)\s*(?::[^=\n]{1,40})?(?:=>?|:|,)\s*(?:config\([^)]*)?(?:new\s+Set\(|array\s*)?$/.exec(before)?.[1] ?? ""
    const tested = /\bin_array\s*\([^;]*,\s*$/.test(before) || /^\s*\)?\.(?:includes|indexOf|some|has)\(/.test(after) || /^\s*,\s*true\s*\)/.test(after) || /\bin\s*$/.test(before)
    if (ALLOWS.test(name) && !FORBIDS.test(name) || !FORBIDS.test(name) && !tested) continue
    // `if (!in_array($ext, ['php', 'html']))`: these are the only ones taken (a template editor).
    if (tested && /!\s*in_array\s*\([^;]*$|\bnot\s+in\s*$|!\s*$/.test(before)) continue
    add(m.index, missed((e) => list.includes(e)), "The list")
  }
  for (const m of content.matchAll(/preg_match(?:_all)?\s*\(\s*(['"])([/#~@%])((?:\\.|(?!\1)[^\\\n]){3,300}?)\2([a-z]*)\1/g)) {
    if (/!\s*$/.test(near(m.index)) || !inUpload(m.index)) continue
    const holes = patternHoles(m[3]!, m[4]!)
    if (holes) add(m.index, holes, "The pattern")
  }
  for (const m of content.matchAll(/(?<![\w)\]/*])\/((?:\\.|\[[^\]\n]*\]|[^/\\\n[*]){3,300})\/([gimsuy]*)\.test\(/g)) {
    if (/!\s*$/.test(near(m.index)) || !inUpload(m.index)) continue
    const holes = patternHoles(m[1]!, m[2]!)
    if (holes) add(m.index, holes, "The pattern")
  }
  // strstr($name, '.php') || strstr($name, '.htm') …
  const LOOK = /\b(?:strstr|stristr|strpos|stripos|str_contains|str_ends_with)\s*\((?:[^;'"{}]|(['"])\w[\w-]*\1){1,120},\s*(['"])(\.\w{2,8})\2\s*\)/g
  const looks = [...content.matchAll(LOOK)]
  for (let i = 0; i < looks.length;) {
    let j = i + 1
    while (j < looks.length && looks[j]!.index - looks[j - 1]!.index < 260) j++
    const group = looks.slice(i, j), words = group.map((g) => g[3]!.slice(1).toLowerCase()), at = group[0]!.index
    if (words.includes("php") && words.length > 1 && words.every((w) => RUNS.test(w)) && inUpload(at) && !/!\s*$/.test(near(at)))
      add(at, missed((e) => words.some((w) => e.startsWith(w))), "The test")
    i = j
  }
  // A list of MIME types of scripts: what the file looks like, not what the server will do with its name.
  for (const m of content.matchAll(/\[([^[\]]{0,600}['"](?:text|application)\/x-(?:httpd-)?php['"][^[\]]{0,600})\]/g)) {
    const words = [...m[1]!.matchAll(WORDS)].map((w) => w[2]!)
    if (!inUpload(m.index) || /=>/.test(m[1]!) || words.some((w) => /^image\/(?!svg)|pdf|zip/.test(w)) || !FORBIDS.test(near(m.index))) continue
    out.push({ line: lineAt(content, m.index), kind: "denylist", weak: true, what: "the list names file types, and a .php file whose content looks like something else passes" })
  }
  return out
}

/** multer's `filename` callback, Flask's `f.save()`: the client's ending is kept and only the claimed type is looked at. */
function clientType(content: string, js: boolean, served: Set<string>): UploadHole[] {
  const out: UploadHole[] = []
  if (js) {
    const EXT_CHECK = /(?:extname\([^)]*\)|originalname|\bext\w*|fileExt\w*)(?:\.\w+\(\))*\s*(?:===?|!==?)|(?:includes|has|test|indexOf|exec)\(\s*(?:path\.)?(?:extname\(|ext\w*\b|fileExt|file\.originalname|String\(file\.originalname)|\.originalname(?:\.\w+\(\))*\.(?:match|endsWith)\(|(?:mime|mimeTypes?)\.(?:extension|getExtension)\(/i
    for (const m of content.matchAll(/\bdiskStorage\s*\(\s*\{/g)) {
      const body = content.slice(m.index, m.index + 1800)
      const name = /\bfilename\s*(?::|\()/.exec(body)
      if (!name) continue
      const made = body.slice(name.index, name.index + 700).replace(/\/\/[^\n]*/g, (c) => " ".repeat(c.length))
      // Only a folder the app hands out matters: most uploads wait in a temporary one.
      const to = /\bdestination\s*(?::|\()/.exec(body), dir = to ? body.slice(to.index, to.index < name.index ? name.index : to.index + 500) : ""
      const folders = [...dir.matchAll(/(['"`])([^'"`\n]*)\1/g)].flatMap((x) => x[2]!.split(/[/\\]/)).filter((x) => /^[\w-]{3,}$/.test(x)), root = folders.find((x) => served.has(x) || /^(?:public|static|www|htdocs|wwwroot)$/.test(x))
      if (!root || /tmp|temp/i.test(dir)) continue
      if (!/originalname/.test(made) || EXT_CHECK.test(content)) continue
      const at = m.index + name.index + made.indexOf("originalname")
      out.push({ line: lineAt(content, at), kind: "client-type", weak: true, what: `${/mimetype/.test(content) ? "the filter reads file.mimetype, which the client sends" : "there is no filter at all"}; the folder ${root} is served` })
    }
  }
  return out
}

/** Folders an Express app hands out as they are. */
export function servedFolders(contents: Iterable<string>): Set<string> {
  const out = new Set<string>()
  for (const c of contents) for (const m of c.matchAll(/\b(?:express\.static|serveStatic|serve|koaStatic|ServeStaticModule\.forRoot)\s*\(([^;\n]{1,200})|\bfastifyStatic\s*,\s*\{([^}]{1,300})/g))
    for (const x of (m[1] ?? m[2])!.matchAll(/(['"`])([^'"`]*)\1/g)) { const last = x[2]!.split(/[/\\]/).filter((y) => /^[\w-]{3,}$/.test(y)).at(-1); if (last) out.add(last) }
  return out
}

export function uploadHoles(file: string, content: string, served = new Set<string>()): UploadHole[] {
  if (content.length > 600_000 || !UPLOADS.test(content)) return []
  const php = /\.(?:php\d?|phtml|inc)$/i.test(file)
  const out = [...denylists(content, php), ...clientType(content, /\.[cm]?[jt]sx?$/i.test(file), served)]
  const lang = php ? "php" : /\.py$/i.test(file) ? "py" : /\.[cm]?[jt]sx?$/i.test(file) ? "js" : undefined
  if (lang) for (const u of uncheckedUploads(content, lang)) out.push({ line: lineAt(content, u.at), kind: u.claimed ? "client-type" : "unchecked", what: u.what, weak: true, hidden: u.hidden })
  const seen = new Set<number>()
  return out.sort((a, b) => a.line - b.line).filter((h) => !seen.has(h.line) && !!seen.add(h.line))
}

/** The findings of one engine's files; `told` is what the data flow said already, one place is reported once. */
export async function uploadIssues(engine: string, contents: Map<string, string>, age: (file: string, line: number) => Promise<number>, told: Issue[] = []): Promise<Issue[]> {
  const known = new Set(told.filter((i) => /upload/.test(i.rule ?? i.id)).map((i) => i.location))
  const out: Issue[] = [], served = servedFolders(contents.values())
  for (const [file, content] of contents) for (const h of uploadHoles(file, content, served)) {
    if (h.kind !== "denylist" && known.has(`${file}:${h.line}`)) continue
    const rule = `${engine}-upload-${h.kind}`
    let ageDays = 0
    try { ageDays = await age(file, h.line) } catch { /* blame unavailable */ }
    const line = content.split(/\r?\n/)[h.line - 1]?.trim().slice(0, 200)
    out.push({
      id: `${rule}-${file}:${h.line}`, category: "security", severity: "warning", title: TEXT[h.kind].title, location: `${file}:${h.line}`, ageDays,
      detail: `${TEXT[h.kind].detail} Here: ${h.what}.`, ...(line ? { evidence: line } : {}), rule, confidence: h.hidden ? "low" : h.weak ? "medium" : "high",
    } as Issue)
  }
  return out
}

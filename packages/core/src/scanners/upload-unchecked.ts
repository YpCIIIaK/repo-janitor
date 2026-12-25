/**
 * Uploads stored under the ending the client chose, where the code that stores them
 * never looks at what the file is. Read off the function's own text: the question is
 * whether a check exists at all, not whether it holds.
 */
import { stripRanges } from "./upload-text"

export interface Unchecked { at: number; hidden: boolean; what: string; /** Only the type the client claims is looked at. */ claimed?: boolean }

/** What the client called the file. */
const CLIENT_NAME = /getClientOriginal(?:Name|Extension)|getClientFilename|\bclientExtension\b|\$_FILES\b[^;]{0,80}\[\s*['"]name['"]\s*\]|\$\w*(?:file|upload|image|photo|img|logo|avatar|attach|doc|pic)\w*(?:\[[^\]]{1,30}\]){0,2}\[\s*['"]name['"]\s*\]/i
/** Any look at what the file is, or a call that may be one. Taking too much for a check costs a finding, not a false alarm. */
const LOOKS = [
  /(?<!in)valid|\brules\b|mimes?\b|['"]image['"|]|in_array|array_search|array_key_exists|preg_match/i,
  /getimagesize|exif_imagetype|imagecreatefrom|getMime|mime_content|finfo|guess(?:Client)?Extension|->extension\(\)|\bswitch\s*\([^{]*(?:ext|type|mime|name)/i,
  /\$\w*(?:ext|type|mime)\w*(?:\[[^\]]*\])?\)?\s*[!=]==?|[!=]==?\s*\$\w*(?:ext|type|mime)|\['type'\]\s*[!=]=|isset\(\s*(?:self::|static::)?\$?\w*(?:ext|type|mime|allow)/i,
  /(?:allow|accept|permit|check|verif|sanitiz|is_?image|filter|safe|secure|denied|forbid|blacklist|whitelist|resize)\w*\s*[([]/i,
  /['"]\.?(?:php|jpe?g|png|zip|csv|xml|pdf|xlsx?|json|svg)['"]/i,
]
const SERVED = /public_path|['"](?:public|uploads?)\b|\bpublic\b[/'"]|storePublicly|DOCUMENT_ROOT|\bhtdocs\b|\/(?:uploads?|images?|img|media|assets|files)\b/i
const SAVES = /\bmove_uploaded_file\s*\(|->(?:storeAs|storePubliclyAs|move|moveTo|putFileAs)\s*\(/g

/** Checks of the visitor, not of the file, and sentences for people: neither says what may be stored. */
const NOT_ABOUT_FILES = /\b\w*(?:csrf|honeypot|captcha|token|permission|session|login|logged|is_uploaded_file)\w*\s*\(|\bcheck_?(?:access|auth|user|login|role|admin|dir|exist|path|folder|perm)\w*|->filter\(\s*\)|(['"])[^'"\n|,]*\w [a-z][^'"\n|,]*\1/gi
const quiet = (text: string) => text.replace(NOT_ABOUT_FILES, (t) => " ".repeat(t.length))

/** A comparison with the type the client claims, the list it is compared with included. */
const CLAIMED = /\bin_array\s*\(\s*(?:\w+\(\s*)?(?:\$[\w>-]*(?:\[[^\]]+\])*\[\s*['"]type['"]\s*\](?:\[[^\]]*\])?|\$[\w>-]+(?:\([^()]*\))?->getClientMimeType\(\))\s*\)?\s*,\s*(?:\[[^\]]*\]|array\s*\([^()]*\)|[^()]*)\)|\$[\w>-]*(?:\[[^\]]+\])*\[\s*['"]type['"]\s*\](?:\[[^\]]*\])?\s*[!=]==?\s*(['"])[^'"]*\1/gi
/** The list itself, when it stands in a variable: `$types = ['image/png', …]`. */
const TYPE_LIST = /\$\w+\s*=\s*(?:\[|array\s*\()\s*(?:['"][a-z]+\/[\w.+*-]+['"]\s*,?\s*)+[\])]/gi

/** The function a place is in, or the whole script when it is in none. */
function functionAt(code: string, at: number): { text: string; from: number } {
  const whole = { text: code, from: 0 }
  const from = code.lastIndexOf("function ", at)
  const open = from < 0 ? -1 : code.indexOf("{", from)
  if (open < 0 || open > at) return whole
  let depth = 0
  for (let i = open; i < code.length; i++) {
    if (code[i] === "{") depth++
    else if (code[i] === "}" && --depth === 0) return i < at ? whole : { text: code.slice(from, i + 1), from }
  }
  return whole
}

/** The expression a stored name is made of, with the variables in it replaced a few assignments back. */
function madeOf(expr: string, before: string): string {
  let made = expr
  const seen = new Set<string>(["this"])
  for (let hop = 0; hop < 4; hop++) {
    for (const v of new Set([...made.matchAll(/\$(\w+)/g)].map((x) => x[1]!))) {
      if (seen.has(v) || seen.size > 24) continue
      seen.add(v)
      for (const a of before.matchAll(new RegExp(`\\$${v}\\s*\\.?=(?!=)([^;]{1,400});`, "g"))) made += ` ${a[1]}`
    }
  }
  return made
}

export function uncheckedUploads(content: string, lang: "php" | "js" | "py" = "php"): Unchecked[] {
  if (lang !== "php") return elsewhere(content, lang)
  const code = stripRanges(content)
  const out: Unchecked[] = []
  for (const m of code.matchAll(SAVES)) {
    const { text, from } = functionAt(code, m.index)
    const end = code.indexOf(";", m.index)
    const args = code.slice(m.index + m[0].length, end < 0 ? m.index + 400 : end)
    if (m[0].startsWith("->move") && !/getClient|\$_FILES|UploadedFile|->file\(|hasFile/.test(text)) continue
    const made = madeOf(m[0].startsWith("move_up") ? args.slice(args.indexOf(",") + 1) : args, text.slice(0, m.index - from))
    if (!CLIENT_NAME.test(made)) continue
    const said = quiet(text), rest = said.replace(CLAIMED, " ").replace(TYPE_LIST, " "), looked = (t: string) => LOOKS.some((r) => r.test(t))
    if (looked(rest)) continue
    const claimed = rest !== said && looked(said)
    // A request class of the app's own brings its own rules.
    if (/\b(?!Request\b|ServerRequest)\w+Request\s+\$/.test(text.slice(0, 400))) continue
    out.push({ at: m.index, hidden: !SERVED.test(made), ...(claimed ? { claimed, what: "the type compared here is the one the client sent" } : { what: "nothing in this function looks at the extension or the content" }) })
  }
  return out
}

// --- JavaScript and Python -------------------------------------------------------

const OTHER = {
  js: {
    saves: /\bcreateWriteStream\s*\(|\b(?:rename|copyFile|writeFile|move)(?:Sync)?\s*\(|\.mv\s*\(/g,
    name: /\.originalname\b|\.originalFilename\b|\bfiles?\b[\w.$[\]'"?!]*\.name\b/,
    assign: (v: string) => new RegExp(`\\b${v}\\s*=(?![=>])\\s*([^;\\n]{1,300})`, "g"),
    served: /['"`/](?:public|static|www|wwwroot|htdocs)\b/,
  },
  py: {
    saves: /\.save\s*\(|\bopen\s*\((?=[^\n]*['"][wx]b\+?['"])/g,
    name: /\bfile\w*\.(?:filename|name)\b|\b(?:upload\w*|image|photo|avatar|f)\.filename\b/,
    assign: (v: string) => new RegExp(`^[ \\t]*${v}\\s*(?::[^=\\n]+)?=(?!=)\\s*([^\\n]{1,300})`, "gm"),
    served: /['"/](?:static|public|www|wwwroot)\b|STATIC_(?:FOLDER|ROOT|DIR)/,
  },
}
const OTHER_LOOKS = /(?<!in)valid|allow|accept|permit|mime|content_?type|imghdr|Image\.open|sharp\s*\(|magic|file-?type|fileFilter|\bext\w*\b|extname|splitext|suffix|rsplit|endswith|\.test\(|\.match\(|\.split\(\s*['"]\.['"]|check_|check[A-Z]|is_?(?:image|safe)|uuid|nanoid|random|token_hex|hash|['"`]\.?(?:php|jpe?g|png|zip|csv|xml|pdf|xlsx?|json|svg|html?)['"`]/i

/** The outermost function a place is in: a route handler and all its callbacks. */
function handlerAt(code: string, at: number, lang: "js" | "py"): { text: string; from: number } {
  if (lang === "py") {
    const defs = [...code.slice(0, at).matchAll(/^([ \t]*)(?:async\s+)?def\s/gm)], own = defs.at(-1)
    if (!own) return { text: code, from: 0 }
    const rest = code.slice(own.index + own[0].length), end = rest.search(new RegExp(`\\n(?:[ \\t]{0,${own[1]!.length}})(?=[^\\s)\\]#])`))
    return { text: code.slice(own.index, end < 0 ? undefined : own.index + own[0].length + end), from: own.index }
  }
  const open: number[] = []
  for (let i = 0; i < at; i++) if (code[i] === "{") open.push(i); else if (code[i] === "}") open.pop()
  const top = open.find((o) => /(?:=>|\)(?:\s*:\s*[\w<>[\]., |]+)?)\s*$/.test(code.slice(Math.max(0, o - 160), o)))
  if (top === undefined) return { text: code, from: 0 }
  let depth = 0, i = top
  for (; i < code.length; i++) if (code[i] === "{") depth++; else if (code[i] === "}" && --depth === 0) break
  const from = Math.max(0, code.lastIndexOf("\n", top))
  return { text: code.slice(from, i + 1), from }
}

function elsewhere(content: string, lang: "js" | "py"): Unchecked[] {
  const say = OTHER[lang], out: Unchecked[] = []
  if (/fileFilter|limits_ext|UPLOAD_EXTENSIONS/.test(content)) return out
  const code = lang === "js" ? stripRanges(content) : content.replace(/(?<=^|\s)#[^\n]*/g, (t) => " ".repeat(t.length))
  for (const m of code.matchAll(say.saves)) {
    const { text, from } = handlerAt(code, m.index, lang), args = code.slice(m.index + m[0].length, m.index + m[0].length + 240).split(/;|\n\s*\n|\bas\s|\)\s*\n/)[0]!
    const before = text.slice(0, m.index - from)
    let made = args
    const seen = new Set<string>()
    for (let hop = 0; hop < 3; hop++) for (const v of new Set([...made.matchAll(/(?<![.\w$])([A-Za-z_$][\w$]*)(?!\s*[(.\w$])/g)].map((x) => x[1]!))) {
      if (seen.has(v) || seen.size > 24) continue
      seen.add(v)
      for (const a of (before + "\n" + (hop ? "" : code.slice(0, from))).matchAll(say.assign(v.replace(/\$/g, "\\$")))) made += ` ${a[1]}`
    }
    if (!say.name.test(made) || OTHER_LOOKS.test(quiet(text))) continue
    out.push({ at: m.index, hidden: !say.served.test(made), what: "nothing in this function looks at the extension or the content" })
  }
  return out
}

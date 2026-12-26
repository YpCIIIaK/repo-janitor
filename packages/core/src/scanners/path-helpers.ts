/**
 * The project's own "is this path inside that folder" helpers, found by what they do, not by their name:
 * a short function that compares two paths and returns the answer (or throws).
 */
const PY_CHECK = /os\.path\.commonpath|commonprefix|is_relative_to\s*\(|\.relative_to\s*\(|\.startswith\s*\([^)\n]*(?:\bsep\b|['"][/\\]{1,2}['"])/
const JS_CHECK = /path\.relative\s*\(|\b\w+\s*\+\s*(?:path\.)?sep\b[^]{0,300}\.startsWith\s*\(\s*\w+\s*\)|\.startsWith\s*\([^;\n]*(?:\bsep\b|['"`][/\\]{1,2}['"`]|\/`)/
const PY_DEF = /^([ \t]*)(?:async[ \t]+)?def[ \t]+(\w+)[ \t]*\([^)]*\)[^:\n]*:[^\n]*\n((?:\1[ \t]+[^\n]*\n|[ \t]*\r?\n){1,40})/gm
const JS_DEF = /(?:function\s+(\w+)\s*\([^)]*\)[^{;]{0,80}\{|(?:const|let|var)\s+(\w+)\s*=\s*(?:async\s*)?(?:function\s*)?\([^)]*\)[^{;=]{0,80}(?:=>\s*)?\{?|^\s+(?:(?:private|public|protected|static|async)\s+)*(\w+)\s*\([^)]*\)[^{;]{0,80}\{)/gm

export function pathHelpers(contents: Iterable<string>, lang: "py" | "js"): RegExp | null {
  const names = new Set<string>()
  for (const text of contents) {
    if (!(lang === "py" ? PY_CHECK : JS_CHECK).test(text)) continue
    if (lang === "py") {
      for (const m of text.matchAll(PY_DEF)) if (PY_CHECK.test(m[3]) && /\breturn\b|\braise\b/.test(m[3]) && !/\bopen\s*\(|@\w+\.(?:route|get|post)/.test(m[3])) names.add(m[2])
    } else {
      for (const m of text.matchAll(JS_DEF)) {
        const name = m[1] ?? m[2] ?? m[3]
        if (!name || /^(?:if|for|while|switch|catch|function)$/.test(name)) continue
        const from = (m.index ?? 0) + m[0].length
        const body = text.slice(from, from + 900).split(/\n(?:\}|\s{0,2}\}\s*\n)/)[0]
        if (JS_CHECK.test(body) && /\breturn\b|\bthrow\b|=>\s*$/.test(m[0] + body) && !/\b(?:readFile|createReadStream|sendFile|writeFile|unlink|rm)\w*\s*\(/.test(body)) names.add(name)
      }
    }
  }
  const usable = [...names].filter((n) => n.length > 3)
  return usable.length ? new RegExp(`\\b(?:${usable.join("|")})\\s*\\(`) : null
}

import { linesOf } from "./memo"

/** `if x not in KNOWN:` / `if (!KNOWN.includes(x)) {`: what follows runs because the value failed the check. */
const FAILED = /^\s*(?:\}\s*)?(?:el(?:se )?)?if\b.*(?:\bnot\s+in\b|\bnot\s+(?:re\.|[\w.]*\b(?:is|match|fullmatch|validate|check|has|allowed|valid)\w*\s*\(|[\w.]+\.is\w+\()|!\s*[\w$.[\]]+(?:\.\w+)*\s*\(|!\s*\/)/

/**
 * The text above a sink, without the checks the value has failed by the time it gets there:
 * `if lexer not in LEXERS: return HttpResponse("bad lexer " + lexer)` protects what comes after the if, not its body.
 */
export function above(content: string, start: number, line: number): string {
  const lines = linesOf(content), out = lines.slice(start, line)
  const indent = (l: string) => /^[ \t]*/.exec(l)![0].length
  let at = indent(lines[line - 1] ?? "")
  for (let i = line - 2; i >= Math.max(start, line - 40) && at > 0; i--) {
    const l = lines[i]!
    if (!l.trim() || indent(l) >= at || /^\s*[)\]}]/.test(l) && !/\bif\b/.test(l)) continue
    at = indent(l)
    if (FAILED.test(l) && !/\bor\b|\|\|/.test(l)) out[i - start] = ""
  }
  return out.join("\n")
}

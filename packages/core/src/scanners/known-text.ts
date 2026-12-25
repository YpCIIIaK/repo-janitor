/**
 * The text a variable was given last above a line, when it is written there in full:
 * `const sql = "… {id}"`, and further down `sql.replace("{id}", id)`.
 */
export function knownText(content: string, name: string, line: number): string | undefined {
  const given = new RegExp(`(?<![\\w$.>])${name.replace(/[^\w]/g, "\\$&")}\\s*(?::\\s*string\\s*)?=(?![=>])\\s*`, "g")
  let found: string | undefined
  let at = 0, row = 1
  for (const m of content.matchAll(given)) {
    for (let i = content.indexOf("\n", at); i >= 0 && i < m.index; i = content.indexOf("\n", i + 1)) row++
    at = m.index
    if (row >= line) break
    const from = m.index + m[0].length
    const text = /^(?:"((?:[^"\\]|\\[\s\S])*)"|'((?:[^'\\]|\\[\s\S])*)'|`((?:[^`\\$]|\\[\s\S]|\$(?!\{))*)`)\s*(?=[;,)\n]|$)/.exec(content.slice(from, from + 20_000))
    // Anything else given to the name hides the text above it.
    found = text ? text[1] ?? text[2] ?? text[3] : undefined
  }
  return found
}

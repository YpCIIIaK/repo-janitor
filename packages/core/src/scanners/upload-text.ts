/** Comments blanked out, every other character where it was. Strings are kept: `"http://x"` is not a comment. */
export function stripRanges(content: string): string {
  const blank = (s: string) => s.replace(/[^\n]/g, " ")
  return content.replace(/'(?:\\[\s\S]|[^'\\]){0,4000}'|"(?:\\[\s\S]|[^"\\]){0,4000}"|\/\*[\s\S]*?\*\/|\/\/[^\n]*|(?<![\w$&])#(?!\[)[^\n]*/g,
    (t) => (t[0] === "'" || t[0] === '"' ? t : blank(t)))
}

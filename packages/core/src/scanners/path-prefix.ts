/**
 * `resolved.startsWith(base)` without a trailing separator: `/srv/files-old/x` starts with `/srv/files`,
 * so a neighbour directory whose name merely begins with the base's name passes the check.
 *
 * True only when the whole picture is visible: the checked value was resolved, the base is a variable
 * whose assignment we can read and which a resolver returned (resolvers drop the trailing slash), and
 * no other containment check stands beside it.
 */
export function weakPrefixCheck(window: string, content: string): boolean {
  if (/path\.relative\s*\(|\brelative_to\b|is_relative_to|commonpath|safe_join|isPathInside|isSubPath|\bsep\b|['"`]\.\.(?:\/)?['"`]/.test(window)) return false
  if (/\+\s*['"`][/\\]{1,2}['"`]|\}[/\\]{1,2}[`'"]/.test(window)) return false
  if (!/\b(?:resolve|realpath|realpathSync|normpath|abspath|normalize)\s*\(/.test(window)) return false
  if (/os\.path\.commonprefix\s*\(/.test(window)) return true
  for (const m of window.matchAll(/\.starts[wW]ith\s*\(\s*(?:str\(\s*)?((?:this\.|self\.)?[A-Za-z_$][\w$]*)\s*\)/g)) {
    const base = m[1].replace(/\$/g, "\\$&").replace(/\./g, "\\.")
    const set = [...content.matchAll(new RegExp(`(?:^|[^\\w$.])${base}\\s*(?::\\s*\\w+\\s*)?=(?![=>])\\s*([^\\n]+)`, "g"))].map((x) => x[1])
    if (!set.length) continue
    // Every assignment comes from a resolver, and none leaves a slash at the end.
    if (set.every((e) => /\b(?:resolve|realpath|realpathSync|abspath|normpath|cwd|getcwd|dirname)\s*\(/.test(e) && !/[/\\]['"`]\s*\)*\s*;?\s*$/.test(e))) return true
  }
  return false
}

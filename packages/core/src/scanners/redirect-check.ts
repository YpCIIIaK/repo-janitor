/**
 * A redirect check that lets another site through: "starts with `/`" also accepts `//evil.com` and `/\evil.com`,
 * and "has no netloc" (Python's urlparse) also accepts `https:///evil.com` and `/\evil.com`. Browsers open the
 * other site in each case.
 *
 * True only when that is the whole check: any sign of a second look (the second character, a backslash, the
 * host, origin or scheme, an allowlist, a named helper) makes it false.
 */
export function weakRedirectCheck(window: string): boolean {
  if (pinnedSite(window)) return false
  const code = window.replace(/^\s*(?:\/\/|#|\*|\/\*).*$/gm, "")
  if (/\\\\|['"`]\/\/|\\\/\\\/|\^\/|\[\s*1\s*\]|charAt\(\s*1|\[\s*:\s*2\s*\]|slice\(\s*0\s*,\s*2|\blstrip\b|normpath|resolve\(/.test(code)) return false
  if (/host|origin|scheme|protocol|domain|urljoin|allow|white_?list|trusted|new URL\b|url_has_|resolve_url/i.test(code)) return false
  if (/\b_*(?:is|has|check|validate|verify|ensure|assert|sanitize|clean|safe)_?\w*(?:url|redirect|path|next|safe|valid|local|relative|internal)\w*\s*\(/i.test(code)) return false
  if (/\.starts[wW]ith\s*\(\s*(['"`])\/\1\s*\)/.test(code)) return true
  // `if urlparse(next).netloc: abort()`; a comparison with our own host has "host" in it and was ruled out above.
  return /\burlparse\s*\(/.test(code) && /\.netloc\b(?!\s*(?:[!=]=|in\b)\s*[^'"\s])/.test(code)
}

/**
 * A check that does hold the target to one site: the whole origin with its closing slash (`https://good.com/`),
 * a host suffix that starts with a dot (`.good.com`), or a leading slash together with a look at the second character.
 */
export function pinnedSite(window: string): boolean {
  const code = window.replace(/^\s*(?:\/\/|#|\*|\/\*).*$/gm, "")
  if (/starts_?with\s*\([^)\n]*['"`]https?:\/\/[\w.-]+(?::\d+)?\/[^'"`]*['"`]/i.test(code)) return true
  if (/(?:netloc|host(?:name)?)\b[^\n]{0,30}\.ends_?with\s*\(\s*['"`]\.[\w-]+\.[\w.-]+['"`]|str_ends_with\s*\(\s*\$\w*host\w*\s*,\s*['"]\.[\w-]+\.[\w.-]+['"]/i.test(code)) return true
  // /^\/[a-z]/, /^\/(?!\/)/, /^\/[^\/]/
  if (/\^\\?\/(?:\[(?:a-z|A-Z|\\w|\^\\?\/)|\\w|\(\?!(?:\\?\/|\[\\?\/))/.test(code)) return true
  const slash = /(?:starts_?with|strpos|strncmp)\s*\([^)\n]*['"`]\/['"`]|\[\s*0\s*\]\s*[!=]==?\s*['"`]\/['"`]/i.test(code)
  return slash && (/(?:starts_?with|strpos|strncmp|substr)\s*\([^\n]*['"`]\/\/['"`]/i.test(code) || /\[\s*1\s*\]\s*[!=]==?\s*['"`]\//.test(code))
}

/**
 * Does the text before a value already decide which site a browser opens? Unknown pieces are written as `\0`.
 * `/a`, `?x=`, `index.php?id=`, `https://good.com/` do; an empty text, `/` (the value may start with a second slash),
 * `//` and `https://` do not.
 */
export function siteFixed(before: string): boolean {
  const s = before.replace(/^\s*location\s*:\s*/i, "")
  if (/^(?:[a-z][\w+.-]*:|\0+:?)?\/\//i.test(s)) return /^[^/]*\/\/[^/\\?#]+[/?#]/.test(s)
  if (/^(?:\/[^/\\]|[?#])/.test(s)) return true
  // A name of our own, or an address of our own and then a path.
  if (/^[\w.\0-]+[/?#]/.test(s)) return true
  return /^[\w.-]+$/.test(s) && !/^(?:h|ht|htt|https?|j|ja|jav|javascript|data|\/)$/i.test(s)
}

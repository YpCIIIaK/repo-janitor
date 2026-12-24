/**
 * A redirect check that lets another site through: "starts with `/`" also accepts `//evil.com` and `/\evil.com`,
 * and "has no netloc" (Python's urlparse) also accepts `https:///evil.com` and `/\evil.com`. Browsers open the
 * other site in each case.
 *
 * True only when that is the whole check: any sign of a second look (the second character, a backslash, the
 * host, origin or scheme, an allowlist, a named helper) makes it false.
 */
export function weakRedirectCheck(window: string): boolean {
  const code = window.replace(/^\s*(?:\/\/|#|\*|\/\*).*$/gm, "")
  if (/\\\\|['"`]\/\/|\\\/\\\/|\^\/|\[\s*1\s*\]|charAt\(\s*1|\[\s*:\s*2\s*\]|slice\(\s*0\s*,\s*2|\blstrip\b|normpath|resolve\(/.test(code)) return false
  if (/host|origin|scheme|protocol|domain|urljoin|allow|white_?list|trusted|new URL\b|url_has_|resolve_url/i.test(code)) return false
  if (/\b_*(?:is|has|check|validate|verify|ensure|assert|sanitize|clean|safe)_?\w*(?:url|redirect|path|next|safe|valid|local|relative|internal)\w*\s*\(/i.test(code)) return false
  if (/\.starts[wW]ith\s*\(\s*(['"`])\/\1\s*\)/.test(code)) return true
  // `if urlparse(next).netloc: abort()`; a comparison with our own host has "host" in it and was ruled out above.
  return /\burlparse\s*\(/.test(code) && /\.netloc\b(?!\s*(?:[!=]=|in\b)\s*[^'"\s])/.test(code)
}

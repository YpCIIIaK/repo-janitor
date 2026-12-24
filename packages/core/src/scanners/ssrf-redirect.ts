import type { Severity } from "../schema"

interface At { text?: string; file?: string; line: number }

export const redirectRule = (engine: string) => ({
  id: `${engine}-ssrf-redirect`,
  title: "The address is checked, but the request follows redirects",
  detail:
    "The URL is checked against internal addresses before the request, and the HTTP client then follows redirects on its own. " +
    "An allowed public address can answer with a redirect to `http://169.254.169.254/` or `http://localhost/`, which nobody checks. " +
    "Turn redirects off, or check the address of every hop.",
  severity: "warning" as Severity,
})

/** A check of where the address leads: internal ranges, not a list of our own hosts (those do not redirect to order). */
const ADDRESS_CHECK =
  /\b(?:is|has|assert|check|validate|verify|ensure|guard|reject|block)_?\w*(?:ssrf|private|internal|public|loopback|external|remote_?allowed|safe_?ur[il]|url_?safe|ur[il]_?is_?safe)\w*\s*\(|NO_PRIV_RANGE|\bis_private\b|\bipaddress\.|wp_http_validate_url|169\.254/i
/** Clients that check or pin the address of each connection they open. */
const EACH_HOP =
  /\blookup\s*:|pinned|\bdispatcher\b|(?<!user[-_]?)agent\s*[:=(]|adapter|\btransport\b|event_hooks|NoPrivateNetwork|SafeHttp|safe_?(?:fetch|request|get|http)|wp_safe_remote|CURLOPT_RESOLVE|on_?redirect|ssrf_?(?:filter|agent|proxy|client)/i
const TURNED_ON = /CURLOPT_FOLLOWLOCATION\s*(?:,|=>)\s*(?:true|1)\b|(?:allow|follow)_redirects['"]?\s*(?:=|:|=>)\s*true\b|\bredirect\s*:\s*['"]follow['"]/i
const BY_DEFAULT: Record<string, RegExp> = {
  "php-taint": /\b(?:file_get_contents|get_headers|fopen|copy|readfile|getimagesize|simplexml_load_file|wp_remote_\w+)\s*\(|\bHttp::|\bguzzle/i,
  "js-taint": /(?<![\w.])fetch\s*\(|\baxios\b|\bgot\s*[.(]|\bsuperagent\b|\bky\s*[.(]/,
  "py-taint": /\brequests\.\w+\s*\(|\bsession\.(?:get|post|put|request|head)\s*\(|\burlopen\s*\(|\burlretrieve\s*\(/,
}

/** Redirects are off, or followed by hand. */
const HANDLED: Record<string, RegExp> = {
  "php-taint": /follow_location|max_redirects|allow_redirects|withoutRedirecting|['"]redirection['"]|CURLOPT_FOLLOWLOCATION/i,
  "js-taint": /\bredirect\s*:|maxRedirects|followRedirect|\.redirected\b|\b30[12378]\b/i,
  "py-taint": /allow_redirects|max_redirects|follow_redirects|is_redirect|\b30[12378]\b/i,
}

/** The first line of a named function. */
const STARTS = /^\s*(?:async\s+)?def\s+\w|^\s*(?:(?:export|default|async|public|private|protected|static|final)\s+)*function\b\s*&?\s*\w/

const code = (lines: string[]) => lines.filter((l) => !/^\s*(?:\/\/|#|\*|\/\*)/.test(l)).join("\n")

/**
 * The address was checked once and the client goes wherever the answer sends it.
 * False when redirects are off or handled by hand near the request, or the
 * client checks every connection.
 */
export function redirectsFollowed(engine: string, contents: Map<string, string>, steps: At[], at: { file: string; line: number }): boolean {
  const near = (s: At, above: number, below: number) => {
    const lines = (contents.get(s.file ?? at.file) ?? "").split(/\r?\n/)
    // Within the function: the next one's checks are about something else.
    let from = s.line - 1
    while (from > 0 && s.line - 1 - from < above && !STARTS.test(lines[from] ?? "")) from--
    let to = s.line
    while (to < lines.length && to < s.line + below && !STARTS.test(lines[to])) to++
    return code(lines.slice(from, to))
  }
  const known = steps.filter((s) => s.line > 0)
  // The request is at the end of the path; when the path ends just before it, where the finding is.
  const ends = [...known.slice(-1), at].map((s) => ({ call: near(s, 1, 3), around: near(s, 60, 25) }))
  if (ends.some((e) => EACH_HOP.test(e.around)) || ![...known, at].some((s) => ADDRESS_CHECK.test(near(s, 30, 12)))) return false
  return ends.some((e) => TURNED_ON.test(e.around) || !HANDLED[engine]?.test(e.around) && !!BY_DEFAULT[engine]?.test(e.call))
}

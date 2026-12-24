/** Where in a page a value lands, read from the literal markup right before it. */
export type HtmlPlace = "attribute" | "unquoted attribute" | "event handler" | "link" | "script"

const OPEN_ATTR = /<([a-zA-Z][\w:-]*)(?:\s+[\w:@.-]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?)*\s+([\w:@.-]+)\s*=\s*("[^"]*|'[^']*|[^\s"'>]*)$/
const IN_STRING = /^(?:[^'"\\]|\\.|'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")*(['"])(?:(?!\1)[^\\]|\\.)*$/

/** undefined when the markup before the value is not visible, or the value is plain text between tags. */
export function htmlPlace(before: string): HtmlPlace | undefined {
  // The tag being written now: everything before it is irrelevant, and long literals stay cheap.
  const recent = before.slice(-1500)
  const script = recent.toLowerCase().lastIndexOf("<script")
  if (script >= 0) {
    const inside = recent.slice(script)
    if (!/<\/script/i.test(inside) && /^<script\b[^>]*>/i.test(inside)) {
      const line = (inside.split("\n").pop() ?? "").slice(-300)
      return IN_STRING.test(line) ? "attribute" : "script"
    }
  }
  const open = recent.lastIndexOf("<")
  const m = open >= 0 ? OPEN_ATTR.exec(recent.slice(open).slice(0, 600)) : null
  if (!m) return undefined
  const [, tag, attr, value] = m
  if (/^on[a-z]+$/i.test(attr)) return "event handler"
  if (!/^["']/.test(value)) return "unquoted attribute"
  const follows = /^(?:href|action|formaction|xlink:href)$/i.test(attr) && !/^(?:link|base|image|use)$/i.test(tag)
  const loads = /^src$/i.test(attr) && /^(?:iframe|frame|embed|script)$/i.test(tag)
  return value.length === 1 && (follows || loads) ? "link" : "attribute"
}

/** Whether an escaper still protects a value at this place. */
export function escapeHolds(place: HtmlPlace, how: "esc:html" | "esc:tags", hasTextBefore: boolean): boolean {
  // strip_tags and sanitize_text_field keep quotes: enough between tags, not inside one.
  if (how === "esc:tags") return false
  if (place === "attribute") return true
  // A literal start (`/item?id=` . $x) has fixed the scheme; without one `javascript:` fits.
  return place === "link" && hasTextBefore
}

export const PLACE_TEXT: Record<HtmlPlace, string> = {
  attribute: "a quoted value",
  "unquoted attribute": "an unquoted attribute",
  "event handler": "an event handler attribute",
  link: "the start of a link",
  script: "a script",
}

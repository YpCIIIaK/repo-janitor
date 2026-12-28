import type { Issue } from "../schema"

/**
 * A framework that reads the request and opens the file itself, called from 196 pages, is one thing to fix, not 196:
 * findings built or ending in the same line become the most certain one, which names the other callers.
 */
const MANY_CALLERS = 8
export function mergeSamePath(issues: Issue[], inside: Map<Issue, string>) {
  const groups = new Map<string, Issue[]>()
  for (const [i, k] of inside) groups.set(k, [...(groups.get(k) ?? []), i])
  const drop = new Set<Issue>()
  const rank = { high: 0, medium: 1, low: 2 } as Record<string, number>
  for (const l of groups.values()) {
    // A few callers may each need their own check; many mean that the shared code is the place to fix.
    if (l.length < MANY_CALLERS) continue
    const [best, ...rest] = [...l].sort((a, b) => (rank[a.confidence ?? "high"] ?? 0) - (rank[b.confidence ?? "high"] ?? 0))
    for (const i of rest) drop.add(i)
    best.places = rest.map((i) => i.location)
    const named = rest.slice(0, 10).map((i) => i.location).join(", ")
    best.detail += ` The same path is also entered from ${named}${rest.length > 10 ? ` and ${rest.length - 10} more places` : ""}.`
  }
  if (drop.size) issues.splice(0, issues.length, ...issues.filter((i) => !drop.has(i)))
}

/**
 * The line where the value first became part of a path or a string, when the dangerous call is elsewhere:
 * `wikiPath(domain)` used by 93 file calls is one place to fix.
 */
export function builtAt(kind: string, sink: { file: string; line: number }, steps: { text: string; file: string; line: number }[]): string | undefined {
  const s = steps.find((x) => /(?:^|\.)(?:join|resolve|joinpath)\(\)|^Path \/$/.test(x.text))
  return kind === "file" && s && s.line > 0 && (s.file !== sink.file || s.line !== sink.line) ? `${kind}|${s.file}:${s.line}` : undefined
}

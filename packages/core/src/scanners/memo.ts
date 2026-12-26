/**
 * What is asked about the same file over and over: its lines, whether it mentions something. The deep engines
 * follow every call with its own arguments, so a file of a megabyte would be cut into lines tens of thousands of times.
 */
interface About { lines?: string[]; tests: Map<string, boolean> }

const KEPT = 64
const files = new Map<string, About>()

function about(content: string): About {
  let a = files.get(content)
  if (a) return a
  if (files.size >= KEPT) files.delete(files.keys().next().value!)
  a = { tests: new Map() }
  files.set(content, a)
  return a
}

/** The lines of a file. Shared: read them, do not change them. */
export const linesOf = (content: string): readonly string[] => {
  const a = about(content)
  return (a.lines ??= content.split(/\r?\n/))
}

/** Does the file match? For patterns without the g and y flags. */
export function mentions(content: string, pattern: RegExp | string): boolean {
  const { tests } = about(content)
  const key = String(pattern)
  let v = tests.get(key)
  if (v === undefined) tests.set(key, (v = (typeof pattern === "string" ? new RegExp(pattern) : pattern).test(content)))
  return v
}

import type { Issue } from "./schema"
import type { ScanContext } from "./scanner"

/**
 * Ages for findings, asked without waiting: the reader answers one file's lines
 * with one `git blame`, which only works when they are asked for together.
 * `done()` before returning the findings.
 */
export function lineAges(ctx: ScanContext) {
  const asked: Promise<void>[] = []
  return {
    /** The finding keeps its age of 0 when blame cannot tell. */
    set<T extends Issue>(issue: T, file: string, line: number): T {
      asked.push((async () => { issue.ageDays = await ctx.git.blameAgeDays(file, line) })().catch(() => {}))
      return issue
    },
    done: () => Promise.all(asked),
  }
}

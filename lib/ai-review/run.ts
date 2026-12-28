import { firstQuestion, JSON_ONLY, NO_MORE_LOOKUPS, readVerdict, REVIEW_ROUNDS, SYSTEM, type ReviewFinding, type ReviewVerdict } from "./prompt"
import type { Project } from "./project"

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool"
  content: string
  tool_calls?: { id: string; type?: string; function: { name: string; arguments: string } }[]
  tool_call_id?: string
  reasoning_details?: unknown
}
/** One request to a model. `quick`: no more thinking, a short answer. */
export type Ask = (messages: ChatMessage[], opts: { tools: boolean; quick: boolean }) => Promise<ChatMessage>

/** Review one finding: read, look things up a few times, decide. */
export async function reviewFinding(project: Project, f: ReviewFinding, ask: Ask, locale: "en" | "ru" = "en"): Promise<ReviewVerdict> {
  const { code, about } = await project.around(f)
  const question = firstQuestion(f, code, about, locale)
  const seen = [code]
  const messages: ChatMessage[] = [{ role: "system", content: SYSTEM }, { role: "user", content: question }]
  let rounds = 0
  for (let bad = 0; bad < 2;) {
    const tools = rounds < REVIEW_ROUNDS && bad === 0
    const m = await ask(messages, { tools, quick: bad > 0 })
    if (tools && m.tool_calls?.length) {
      rounds++
      messages.push({ role: "assistant", content: m.content ?? "", tool_calls: m.tool_calls, ...(m.reasoning_details ? { reasoning_details: m.reasoning_details } : {}) })
      for (const [i, c] of m.tool_calls.entries()) {
        let a: Record<string, unknown> = {}
        try { a = JSON.parse(c.function.arguments || "{}") ?? {} } catch { /* empty arguments */ }
        const answer = i >= 8 ? "too many look-ups at once"
          : c.function.name === "grep" ? await project.grep(String(a.text ?? ""), String(a.folder ?? ""))
          : c.function.name === "read" ? await project.read(String(a.file ?? ""), Number(a.from), Number(a.to)) : "no such tool"
        const text = answer.slice(0, 16_000)
        seen.push(text)
        messages.push({ role: "tool", tool_call_id: c.id, content: text })
      }
      if (rounds >= REVIEW_ROUNDS) messages.push({ role: "user", content: NO_MORE_LOOKUPS })
      continue
    }
    const v = readVerdict(m.content ?? "", seen)
    if (v) return v
    bad++
    messages.push({ role: "assistant", content: m.content || "(empty)" }, { role: "user", content: JSON_ONLY })
  }
  return { verdict: "none", chance: 0, why: "", quotes: [], quotesTrue: false }
}

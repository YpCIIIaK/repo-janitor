import { worstCost, type Budget, type Price } from "./budget"
import { REVIEW_MAX_TOKENS, TOOLS } from "./prompt"
import type { Ask, ChatMessage } from "./run"

export type AskErrorCode = "key" | "credits" | "provider" | "unavailable"
export class AskError extends Error {
  constructor(readonly code: AskErrorCode) { super(code) }
}

const ENDPOINT = "https://openrouter.ai/api/v1/chat/completions"
const QUICK_TOKENS = 700

/**
 * Requests to OpenRouter with the visitor's own key. Providers that keep or
 * train on the text are refused, as are prices above `max`, so the amount set
 * aside before each request really is the most it can cost.
 */
export function openRouterAsk(o: { apiKey: string; model: string; max: Price; budget: Budget; signal: AbortSignal; pauseMs?: number }): Ask {
  return async (messages, { tools, quick }) => {
    const maxTokens = quick ? QUICK_TOKENS : REVIEW_MAX_TOKENS
    const body = JSON.stringify({
      model: o.model, messages, max_tokens: maxTokens,
      ...(tools ? { tools: TOOLS } : {}),
      reasoning: quick ? { enabled: false } : { effort: "medium" },
      provider: { data_collection: "deny", max_price: o.max },
      usage: { include: true },
    })
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, (o.pauseMs ?? 1500) * 2 ** (attempt - 1)))
      o.signal.throwIfAborted()
      const worst = worstCost(body.length, maxTokens, o.max)
      const settle = await o.budget.take(worst)
      let status = 0
      try {
        const res = await fetch(ENDPOINT, {
          method: "POST", signal: AbortSignal.any([o.signal, AbortSignal.timeout(150_000)]),
          headers: { Authorization: `Bearer ${o.apiKey}`, "Content-Type": "application/json", "X-Title": "Repo Anti-Rot" }, body,
        })
        status = res.status
        const data = (await res.json().catch(() => null)) as { choices?: { message?: ChatMessage }[]; usage?: { cost?: number }; error?: { code?: number } } | null
        const message = data?.choices?.[0]?.message
        if (res.ok && message) {
          // No price in the answer: count the most it could have been.
          const cost = data?.usage?.cost
          settle(typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : worst)
          return message
        }
        if (typeof data?.error?.code === "number") status = data.error.code
        settle(0)
      } catch (err) {
        // The connection broke after the request was sent: it may have been charged.
        settle(worst)
        if (o.signal.aborted) throw err
        continue
      }
      if (status === 401) throw new AskError("key")
      if (status === 402) throw new AskError("credits")
      if (status === 400 || status === 403 || status === 404) throw new AskError("provider")
    }
    throw new AskError("unavailable")
  }
}

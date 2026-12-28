import "server-only"
import type { Price } from "@/lib/ai-review/budget"

/** `local`: this installation never pays for a review, see scripts/ai-review-local.mjs. */
export function aiReviewMode(): "openrouter" | "local" {
  return process.env.REPO_ANTI_ROT_AI_REVIEW?.trim() === "local" ? "local" : "openrouter"
}

export interface ModelInfo {
  id: string
  name: string
  contextTokens: number
  /** What a request usually costs: the middle of all providers' prices. */
  price: Price
  /** The most we let a provider charge. */
  max: Price
  tools: boolean
}

export const MODEL_ID = /^~?[a-z0-9][\w.-]*\/[\w.-]+(?::[\w-]+)?$/i
const TTL = 30 * 60_000
const cache = new Map<string, { at: number; info: ModelInfo | null }>()

const middle = (a: number[]) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)] }

/**
 * Name, price and abilities of a model from OpenRouter's public catalogue.
 * Null: the catalogue has no such model. Throws when it cannot be reached.
 */
export async function modelInfo(id: string): Promise<ModelInfo | null> {
  if (!MODEL_ID.test(id)) return null
  const hit = cache.get(id)
  if (hit && Date.now() - hit.at < TTL) return hit.info
  const res = await fetch(`https://openrouter.ai/api/v1/models/${id}/endpoints`, { signal: AbortSignal.timeout(10_000) })
  if (!res.ok && res.status !== 404) throw new Error(`Catalogue answered ${res.status}`)
  const data = res.ok ? ((await res.json()) as { data?: { name?: string; endpoints?: { context_length?: number; supported_parameters?: string[]; pricing?: { prompt?: string; completion?: string } }[] } }).data : undefined
  const all = (data?.endpoints ?? []).filter((e) => Number(e.pricing?.prompt) >= 0 && Number(e.pricing?.completion) >= 0)
  let info: ModelInfo | null = null
  if (data && all.length) {
    const price = { prompt: middle(all.map((e) => Number(e.pricing!.prompt) * 1e6)), completion: middle(all.map((e) => Number(e.pricing!.completion) * 1e6)) }
    info = {
      id, name: data.name ?? id, price, max: { prompt: price.prompt * 2, completion: price.completion * 2 },
      contextTokens: Math.max(...all.map((e) => Number(e.context_length) || 0)),
      tools: all.some((e) => e.supported_parameters?.includes("tools")),
    }
  }
  if (cache.size > 500) cache.clear()
  cache.set(id, { at: Date.now(), info })
  return info
}

export function resetModelCache(): void { cache.clear() }

"use client"

import { useSyncExternalStore } from "react"
import type { IssueCategory } from "@/lib/mock-data"
import { REVIEW_LIMITS } from "@/lib/ai-review/types"

/**
 * Client-side AI settings (OpenRouter).
 *
 * The API key lives in localStorage so it survives reloads and never ships in the
 * server bundle. It is sent ONLY to our own same-origin `/api/ai/complete` proxy
 * (in the POST body, over HTTPS) — the browser never calls OpenRouter directly,
 * so the key never appears in third-party network logs or CORS preflights.
 */

export interface AiSettings {
  /** OpenRouter API key. Empty string when not configured. */
  apiKey: string
  /** OpenRouter model id, e.g. "deepseek/deepseek-v4.1-flash-1214". */
  model: string
  /**
   * Fetch public OSV/npm/GitHub facts for advisory and dependency findings.
   * No paid search plugin. Kept under the existing key for saved-settings compatibility.
   */
  webSearch: boolean
  /** The most one AI review may spend, in dollars. */
  limitUsd: number
  /** Categories that also get a short explanation during a confirmed AI scan. */
  categories: Record<IssueCategory, boolean>
}

/** Every category the AI pass can enrich, in display order. */
export const ALL_CATEGORIES: IssueCategory[] = [
  "dead-code",
  "env",
  "dependency",
  "branch",
  "todo",
  "security",
  "hygiene",
]

export interface ModelPreset {
  id: string
  label: string
  contextTokens: number
  note: { en: string; ru: string }
}

/**
 * Suggested models. The field also accepts any other OpenRouter id; Settings asks
 * the catalogue whether an id still exists, because presets do disappear.
 * `contextTokens` scales how much the short explanations feed the model.
 */
export const MODEL_PRESETS: ModelPreset[] = [
  {
    id: "deepseek/deepseek-v4.1-flash-1214", label: "DeepSeek V4.1 Flash", contextTokens: 1_048_576,
    note: { en: "Recommended: the best result for its price in our own test on real findings.", ru: "Рекомендуем: лучшая по цене и качеству в нашей проверке на реальных находках." },
  },
  {
    id: "z-ai/glm-5.3-flash", label: "GLM 5.3 Flash", contextTokens: 1_048_576,
    note: { en: "Similar price, but weaker in the same test.", ru: "Цена похожая, но в той же проверке результат слабее." },
  },
  {
    id: "openai/gpt-oss-120b", label: "GPT-OSS 120B", contextTokens: 131_072,
    note: { en: "Cheap, open weights. Not tested by us.", ru: "Недорогая, с открытыми весами. Мы её не проверяли." },
  },
]

/** The model everything was measured with. */
export const RECOMMENDED_MODEL = MODEL_PRESETS[0].id

const NO_CATEGORIES: Record<IssueCategory, boolean> = {
  "dead-code": false,
  env: false,
  dependency: false,
  branch: false,
  todo: false,
  security: false,
  hygiene: false,
}

export const DEFAULT_SETTINGS: AiSettings = {
  apiKey: "",
  model: RECOMMENDED_MODEL,
  webSearch: false,
  limitUsd: REVIEW_LIMITS.default,
  categories: { ...NO_CATEGORIES },
}

const KEY = "repo-anti-rot:ai-settings:v1"
const EVENT = "repo-anti-rot:ai-settings:changed"

/** A usable spending limit from anything the field or storage holds. */
export function clampLimit(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.min(REVIEW_LIMITS.max, Math.max(REVIEW_LIMITS.min, v)) : REVIEW_LIMITS.default
}

function normalize(raw: unknown): AiSettings {
  const o = (raw ?? {}) as Partial<AiSettings> & { deadCodeEnabled?: boolean }
  const categories = { ...NO_CATEGORIES }
  if (o.categories && typeof o.categories === "object") {
    const saved = o.categories as Record<string, unknown>
    for (const c of ALL_CATEGORIES) {
      if (typeof saved[c] === "boolean") {
        categories[c] = saved[c] as boolean
      }
    }
    // Migrate the legacy `secret` toggle into the broader `security` category.
    if (typeof saved.secret === "boolean") categories.security = saved.secret as boolean
  } else if (typeof o.deadCodeEnabled === "boolean") {
    // migrate the old single-toggle shape
    categories["dead-code"] = o.deadCodeEnabled
  }
  return {
    apiKey: typeof o.apiKey === "string" ? o.apiKey : DEFAULT_SETTINGS.apiKey,
    model: typeof o.model === "string" && o.model.trim() ? o.model : DEFAULT_SETTINGS.model,
    webSearch: typeof o.webSearch === "boolean" ? o.webSearch : DEFAULT_SETTINGS.webSearch,
    limitUsd: clampLimit(o.limitUsd),
    categories,
  }
}

/**
 * Cache namespace for AI verdicts. Folds the web-search toggle into the model key
 * so a web-informed verdict is never confused with a non-web one (toggling web
 * yields a fresh answer instead of a stale cache hit).
 */
export function aiCacheModel(s: AiSettings): string {
  return s.webSearch ? `${s.model}::web` : s.model
}

// ---------------------------------------------------------------------------
// Context budget — scale how much we feed the model to its context window.
// ---------------------------------------------------------------------------

/** A model at/above this many context tokens is treated as "large context". */
const LARGE_CONTEXT_TOKENS = 400_000

/**
 * Best-effort context window for a model id. Known presets report it exactly;
 * for a custom id we read common size hints from the name ("1m", "200k", "128k"),
 * otherwise assume a conservative small window so we never overrun an unknown model.
 */
export function modelContextTokens(modelId: string): number {
  const preset = MODEL_PRESETS.find((m) => m.id === modelId)
  if (preset) return preset.contextTokens
  const id = modelId.toLowerCase()
  if (/\b\d+\s*m\b|[:-]1m\b|1m-/.test(id)) return 1_000_000
  const k = id.match(/(\d{2,4})\s*k\b/)
  if (k) return Number(k[1]) * 1000
  return 128_000
}

/**
 * How much the AI pass may feed a model, scaled to its context window. Large-context
 * models get many more findings per request (and bigger batches / longer summaries)
 * so they can reason across the whole report at once instead of a narrow slice.
 */
export interface AiBudget {
  /** Enrichment: cap on NEW per-finding analyses in one pass. */
  maxIssues: number
  /** Enrichment: findings sent in a single request. */
  batchSize: number
  /** Enrichment: hard ceiling on the per-batch response token budget. */
  enrichTokenCap: number
  /** Executive summary: how many top findings to list in the digest. */
  summaryTopFindings: number
  /** Executive summary: response token budget. */
  summaryMaxTokens: number
}

const SMALL_BUDGET: AiBudget = {
  maxIssues: 40,
  batchSize: 5,
  enrichTokenCap: 3000,
  summaryTopFindings: 12,
  summaryMaxTokens: 500,
}

const LARGE_BUDGET: AiBudget = {
  maxIssues: 200,
  batchSize: 20,
  enrichTokenCap: 8000,
  summaryTopFindings: 60,
  summaryMaxTokens: 900,
}

/** True when the model's context window is big enough for the generous budget. */
export function isLargeContextModel(modelId: string): boolean {
  return modelContextTokens(modelId) >= LARGE_CONTEXT_TOKENS
}

/** The context budget for the active model. */
export function aiBudget(s: AiSettings): AiBudget {
  return isLargeContextModel(s.model) ? LARGE_BUDGET : SMALL_BUDGET
}

/** True when a key is set and at least one category is enabled. Never a permission to spend: see lib/ai-review-client.ts. */
export function isAiEnabled(s: AiSettings): boolean {
  return !!s.apiKey.trim() && ALL_CATEGORIES.some((c) => s.categories[c])
}

/** Categories the user has turned on. */
export function enabledCategories(s: AiSettings): IssueCategory[] {
  return ALL_CATEGORIES.filter((c) => s.categories[c])
}

/** Non-reactive read — for use outside React (e.g. enrichment helpers). */
export function readAiSettings(): AiSettings {
  if (typeof window === "undefined") return DEFAULT_SETTINGS
  try {
    const raw = window.localStorage.getItem(KEY)
    return raw ? normalize(JSON.parse(raw)) : DEFAULT_SETTINGS
  } catch {
    return DEFAULT_SETTINGS
  }
}

export function saveAiSettings(next: AiSettings): void {
  if (typeof window === "undefined") return
  window.localStorage.setItem(KEY, JSON.stringify(normalize(next)))
  window.dispatchEvent(new Event(EVENT))
}

// useSyncExternalStore plumbing with stable snapshots
let cachedString: string | null = null
let cachedValue: AiSettings = DEFAULT_SETTINGS

function getSnapshot(): AiSettings {
  if (typeof window === "undefined") return DEFAULT_SETTINGS
  const raw = window.localStorage.getItem(KEY)
  if (raw === cachedString) return cachedValue
  cachedString = raw
  cachedValue = raw ? normalize(safeParse(raw)) : DEFAULT_SETTINGS
  return cachedValue
}

function safeParse(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return {}
  }
}

function getServerSnapshot(): AiSettings {
  return DEFAULT_SETTINGS
}

function subscribe(callback: () => void): () => void {
  if (typeof window === "undefined") return () => {}
  window.addEventListener("storage", callback)
  window.addEventListener(EVENT, callback)
  return () => {
    window.removeEventListener("storage", callback)
    window.removeEventListener(EVENT, callback)
  }
}

/** React hook: the live AI settings. */
export function useAiSettings(): AiSettings {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)
}

import type { ReviewVerdict } from "./prompt"

export const MAX_REVIEW_FINDINGS = 60
/** Dollars one review may spend. */
export const REVIEW_LIMITS = { min: 0.05, max: 5, default: 0.1 }

export type ReviewStop = "finished" | "limit" | "cancelled" | "key" | "credits" | "provider" | "unavailable" | "clone" | "commit"

export type ReviewEvent =
  | { type: "heartbeat" }
  | { type: "phase"; phase: "clone" | "review" }
  | { type: "result"; id: string; review: ReviewVerdict; spentUsd: number }
  | { type: "done"; reason: ReviewStop; checked: number; total: number; spentUsd: number }

/** What is kept with a finding. */
export interface AiReview extends ReviewVerdict {
  model: string
  at: string
}

"use client"

import { useEffect, useState } from "react"
import type { Issue } from "@/lib/mock-data"
import type { ScanReport } from "@/lib/reports-store"
import type { ModelInfo } from "@/lib/ai-models"
import { readAiSettings, type AiSettings } from "@/lib/ai-settings"
import { TOKENS_PER_FINDING } from "@/lib/ai-review/prompt"
import { MAX_REVIEW_FINDINGS, type AiReview, type ReviewEvent, type ReviewStop } from "@/lib/ai-review/types"
import { DEEP_SCAN_IDS } from "@/lib/scan-selection"
import { resolveScanner } from "@/lib/scanners"

/**
 * Browser side of the AI review. Nothing in this file starts on its own: every
 * caller of `runAiReview` stands behind the confirmation dialog.
 */

const KEY = "repo-anti-rot:ai-review:v1"
const MAX_SAVED = 500

/** The review reads code around a line: deep-engine findings and insecure-code ones. */
export function reviewable(i: Issue): boolean {
  const scanner = resolveScanner(i)
  return (DEEP_SCAN_IDS.includes(scanner ?? "") || scanner === "insecure-code") && i.severity !== "info" && i.confidence !== "low" && /:\d+/.test(i.location)
}

const commitOf = (r: ScanReport) => r.repo.commit ?? (r as { commit?: string }).commit ?? ""
/** A verdict holds for one state of the code only; without a commit it is not reused. */
const cacheKey = (r: ScanReport, model: string, id: string) => `${model}::${r.repo.owner}/${r.repo.name}::${commitOf(r)}::${id}`

function readSaved(): Record<string, AiReview> {
  try { return JSON.parse(window.localStorage.getItem(KEY) ?? "{}") as Record<string, AiReview> } catch { return {} }
}
function save(entries: [string, AiReview][]): void {
  try {
    const all = Object.entries({ ...readSaved(), ...Object.fromEntries(entries) })
    window.localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(all.slice(-MAX_SAVED))))
  } catch { /* storage is full: the verdicts still live in the report */ }
}

/** Put verdicts already paid for on the same commit back into a report. */
export function applyCachedReviews(report: ScanReport, model = readAiSettings().model): ScanReport {
  if (typeof window === "undefined" || !commitOf(report)) return report
  const saved = readSaved()
  return { ...report, issues: report.issues.map((i) => { const r = i.aiReview ?? saved[cacheKey(report, model, i.id)]; return r ? { ...i, aiReview: r } : i }) }
}

const RANK = { critical: 0, warning: 1, info: 2 }
/** Findings the review would ask about now, most severe first. */
export function reviewTargets(report: ScanReport): Issue[] {
  return report.issues.filter((i) => reviewable(i) && !i.aiReview).sort((a, b) => RANK[a.severity] - RANK[b.severity])
}

/** Usual price of reviewing `n` findings, in dollars. */
export function estimateReview(n: number, m: Pick<ModelInfo, "price">): number {
  return (n * (TOKENS_PER_FINDING.prompt * m.price.prompt + TOKENS_PER_FINDING.completion * m.price.completion)) / 1e6
}

export function usd(v: number): string {
  return v === 0 ? "$0" : v < 0.01 ? `$${v.toFixed(4)}` : `$${v.toFixed(2)}`
}

export interface ReviewOutcome { report: ScanReport; reason: ReviewStop; checked: number; left: number; spentUsd: number; error?: string }

export async function runAiReview(report: ScanReport, url: string, o: {
  settings: AiSettings
  limitUsd: number
  locale: "en" | "ru"
  signal?: AbortSignal
  onProgress?: (p: { phase: "clone" | "review"; done: number; total: number; spentUsd: number }) => void
}): Promise<ReviewOutcome> {
  const start = applyCachedReviews(report, o.settings.model)
  const all = reviewTargets(start), targets = all.slice(0, MAX_REVIEW_FINDINGS)
  const got = new Map<string, AiReview>()
  let phase: "clone" | "review" = "clone", done = 0, spentUsd = 0
  let reason: ReviewStop = "finished", error: string | undefined
  const tell = () => o.onProgress?.({ phase, done, total: targets.length, spentUsd })
  const event = (e: ReviewEvent) => {
    if (e.type === "phase") phase = e.phase
    if (e.type === "result") { done++; spentUsd = e.spentUsd; if (e.review.verdict !== "none") got.set(e.id, { ...e.review, model: o.settings.model, at: new Date().toISOString() }) }
    if (e.type === "done") { reason = e.reason; spentUsd = e.spentUsd }
    if (e.type !== "heartbeat") tell()
  }
  if (targets.length) {
    reason = "unavailable" // until the server says how it ended
    tell()
    try {
      const res = await fetch("/api/ai/review", {
        method: "POST", headers: { "Content-Type": "application/json" }, signal: o.signal,
        body: JSON.stringify({
          consent: true, apiKey: o.settings.apiKey.trim(), model: o.settings.model.trim(), limitUsd: o.limitUsd, locale: o.locale, repoUrl: url, commit: commitOf(report),
          findings: targets.map((i) => ({ id: i.id, title: `${i.title}. ${i.detail.split(/(?<=[.])\s/)[0]}`.slice(0, 500), rule: i.rule ?? resolveScanner(i) ?? "", location: i.location, flow: (i.flow ?? []).map(({ text, file, line }) => ({ text, file, line })) })),
        }),
      })
      if (!res.ok || !res.body) error = ((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `HTTP ${res.status}`
      else {
        const reader = res.body.getReader(), decoder = new TextDecoder()
        let buf = ""
        for (;;) {
          const { done: end, value } = await reader.read()
          buf += end ? decoder.decode() : decoder.decode(value, { stream: true })
          const lines = buf.split("\n"); buf = end ? "" : lines.pop()!
          for (const l of lines) if (l.trim()) { try { event(JSON.parse(l) as ReviewEvent) } catch { /* cut line */ } }
          if (end) break
        }
      }
    } catch { if (o.signal?.aborted) reason = "cancelled" }
  }
  if (commitOf(report)) save([...got].map(([id, r]) => [cacheKey(report, o.settings.model, id), r]))
  return {
    report: { ...start, issues: start.issues.map((i) => (got.has(i.id) ? { ...i, aiReview: got.get(i.id) } : i)) },
    reason, checked: got.size, left: all.length - got.size, spentUsd, error,
  }
}

const REASONS: Record<ReviewStop, { en: string; ru: string }> = {
  finished: { en: "", ru: "" },
  limit: { en: "Stopped at your spending limit.", ru: "Остановлено: достигнут ваш лимит расходов." },
  cancelled: { en: "Cancelled. Requests already sent may still be charged.", ru: "Отменено. Уже отправленные запросы могут быть списаны." },
  key: { en: "OpenRouter did not accept the key. Check it in Settings.", ru: "OpenRouter не принял ключ. Проверьте его в настройках." },
  credits: { en: "The OpenRouter account has no credits left, or the key's own limit is used up.", ru: "На счёте OpenRouter кончились деньги или исчерпан лимит самого ключа." },
  provider: { en: "No provider would run this model at its usual price without keeping your data. Choose another model.", ru: "Ни один провайдер не готов запустить эту модель по обычной цене и без сохранения данных. Выберите другую." },
  unavailable: { en: "The review broke off. Verdicts received so far are kept.", ru: "Проверка прервалась. Полученные ответы сохранены." },
  clone: { en: "The repository could not be downloaded. Nothing was spent.", ru: "Не удалось скачать репозиторий. Деньги не потрачены." },
  commit: { en: "The scanned commit is gone from the repository. Scan again. Nothing was spent.", ru: "Проверенного коммита больше нет в репозитории. Просканируйте заново. Деньги не потрачены." },
}
export const stopMessage = (o: Pick<ReviewOutcome, "reason" | "error">, locale: string) => o.error ?? REASONS[o.reason][locale === "ru" ? "ru" : "en"]

export type ModelStatus = { state: "loading" | "unknown" } | { state: "gone"; review: "openrouter" | "local" } | { state: "ok"; review: "openrouter" | "local"; info: ModelInfo }

/** What the catalogue says about a model; null when it is gone, unreachable or paid reviews are off. */
export async function fetchModel(id: string): Promise<ModelInfo | null> {
  try {
    const res = await fetch(`/api/ai/models?id=${encodeURIComponent(id.trim())}`)
    const d = res.ok ? ((await res.json()) as { review: string; model: ModelInfo | null }) : null
    return d?.review === "openrouter" ? d.model : null
  } catch { return null }
}

/** Ask the catalogue about a model id, a moment after typing stops. */
export function useModelStatus(id: string, active: boolean): ModelStatus {
  const [status, setStatus] = useState<{ id: string; s: ModelStatus }>({ id: "", s: { state: "loading" } })
  useEffect(() => {
    if (!active || !id.trim()) return
    const c = new AbortController()
    const timer = setTimeout(async () => {
      let s: ModelStatus = { state: "unknown" }
      try {
        const res = await fetch(`/api/ai/models?id=${encodeURIComponent(id.trim())}`, { signal: c.signal })
        if (res.ok) { const d = (await res.json()) as { review: "openrouter" | "local"; model: ModelInfo | null }; s = d.model ? { state: "ok", review: d.review, info: d.model } : { state: "gone", review: d.review } }
      } catch { if (c.signal.aborted) return }
      setStatus({ id, s })
    }, 350)
    return () => { clearTimeout(timer); c.abort() }
  }, [id, active])
  return status.id === id ? status.s : { state: "loading" }
}

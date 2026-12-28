"use client"

import { useEffect, useRef, useState } from "react"
import { Loader2, Sparkles } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Progress } from "@/components/ui/progress"
import { useLocale } from "@/components/i18n/locale-provider"
import { AiConsentDialog } from "@/components/repo-anti-rot/ai-consent-dialog"
import { reviewTargets, runAiReview, stopMessage, usd } from "@/lib/ai-review-client"
import { readAiSettings } from "@/lib/ai-settings"
import { patchIssues, type StoredRepo } from "@/lib/reports-store"

/** Review the findings of a saved report. Hidden when there is nothing to review. */
export function AiReviewCard({ repo }: { repo: StoredRepo }) {
  const { locale } = useLocale()
  const ru = locale === "ru"
  const [open, setOpen] = useState(false)
  const [run, setRun] = useState<{ label: string; part: number } | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const abort = useRef<AbortController | null>(null)
  useEffect(() => () => abort.current?.abort(), [])

  const left = reviewTargets(repo.latest).length
  const done = repo.latest.issues.filter((i) => i.aiReview)
  const real = done.filter((i) => i.aiReview!.verdict === "real").length
  if (!repo.url || (left === 0 && done.length === 0)) return null

  async function review() {
    const controller = new AbortController()
    abort.current = controller
    setMessage(null)
    setRun({ label: ru ? "Скачиваем код…" : "Downloading the code…", part: 0 })
    const settings = readAiSettings()
    const out = await runAiReview(repo.latest, repo.url!, {
      settings, limitUsd: settings.limitUsd, locale: ru ? "ru" : "en", signal: controller.signal,
      onProgress: (p) => setRun({ part: p.total ? p.done / p.total : 0, label: p.phase === "clone" ? (ru ? "Скачиваем код…" : "Downloading the code…") : ru ? `Проверено ${p.done} из ${p.total} · ${usd(p.spentUsd)}` : `${p.done} of ${p.total} reviewed · ${usd(p.spentUsd)}` }),
    })
    const reviews = new Map(out.report.issues.flatMap((i) => (i.aiReview ? [[i.id, { aiReview: i.aiReview }] as const] : [])))
    let stored = true
    try { patchIssues(repo.id, repo.latest.generatedAt, reviews) } catch { stored = false }
    setRun(null)
    setMessage([
      ru ? `Проверено: ${out.checked}, потрачено ${usd(out.spentUsd)}.` : `Reviewed: ${out.checked}, spent ${usd(out.spentUsd)}.`,
      stopMessage(out, locale),
      stored ? "" : ru ? "Память браузера заполнена: ответы не сохранились в отчёте." : "Browser storage is full: the verdicts were not saved with the report.",
    ].filter(Boolean).join(" "))
  }

  return (
    <Card>
      <CardContent className="space-y-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="flex items-center gap-1.5 text-sm font-medium"><Sparkles className="size-4 text-primary" />{ru ? "Проверка находок с ИИ" : "AI review of findings"}</p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {done.length > 0 && (ru ? `Похоже на настоящие: ${real}, на ложные: ${done.length - real}. ` : `Look real: ${real}, look false: ${done.length - real}. `)}
              {left > 0 ? (ru ? `Ждут проверки: ${left}. Запускается только с вашим ключом и согласием.` : `Waiting for a review: ${left}. Runs only with your key and your consent.`) : ru ? "Проверено всё, что можно." : "Everything that can be reviewed is done."}
            </p>
          </div>
          {run ? <Button size="sm" variant="outline" onClick={() => abort.current?.abort()}>{ru ? "Остановить" : "Stop"}</Button>
            : left > 0 && <Button size="sm" onClick={() => setOpen(true)}><Sparkles className="size-4" />{ru ? "Проверить" : "Review"}</Button>}
        </div>
        {run && <div className="space-y-1.5"><p className="flex items-center gap-1.5 text-xs text-muted-foreground"><Loader2 className="size-3.5 animate-spin" />{run.label}</p><Progress value={run.part * 100} /></div>}
        {message && <p role="status" className="text-xs text-muted-foreground">{message}</p>}
      </CardContent>
      <AiConsentDialog open={open} onOpenChange={setOpen} count={left} onConfirm={() => void review()} />
    </Card>
  )
}

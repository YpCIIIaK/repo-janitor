"use client"

import { useState } from "react"
import { Eye, EyeOff, ShieldCheck, Sparkles } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { useLocale } from "@/components/i18n/locale-provider"
import { AiModelPicker } from "@/components/repo-anti-rot/ai-model-picker"
import { clampLimit, enabledCategories, readAiSettings, saveAiSettings } from "@/lib/ai-settings"
import { estimateReview, usd, useModelStatus } from "@/lib/ai-review-client"
import { MAX_REVIEW_FINDINGS, REVIEW_LIMITS } from "@/lib/ai-review/types"

/**
 * The only door to a paid AI review: whose key, which model, how much at most,
 * what leaves the site. The agreement is asked every time and never stored.
 */
export function AiConsentDialog({ open, onOpenChange, count, withNotes = false, onConfirm }: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Findings to review; null before the scan, when nobody knows. */
  count: number | null
  /** The confirmed run also writes the short explanations chosen in Settings. */
  withNotes?: boolean
  onConfirm: () => void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[90vh] flex-col overflow-hidden sm:max-w-lg">
        {/* Mounted per opening: the form starts from saved settings, without agreement. */}
        {open && <Form count={count} withNotes={withNotes} onCancel={() => onOpenChange(false)} onConfirm={() => { onConfirm(); onOpenChange(false) }} />}
      </DialogContent>
    </Dialog>
  )
}

function Form({ count, withNotes, onCancel, onConfirm }: { count: number | null; withNotes: boolean; onCancel: () => void; onConfirm: () => void }) {
  const { locale } = useLocale()
  const ru = locale === "ru"
  const [settings, setSettings] = useState(readAiSettings)
  const [limit, setLimit] = useState(String(settings.limitUsd))
  const [agreed, setAgreed] = useState(false)
  const [showKey, setShowKey] = useState(false)
  const status = useModelStatus(settings.model, true)
  const local = (status.state === "ok" || status.state === "gone") && status.review === "local"
  const n = Number(limit.replace(",", "."))
  const limitOk = limit.trim() !== "" && n >= REVIEW_LIMITS.min && n <= REVIEW_LIMITS.max
  const known = status.state === "ok" && status.info.tools
  const planned = count === null ? null : Math.min(count, MAX_REVIEW_FINDINGS)
  const cost = known && planned !== null ? estimateReview(planned, status.info) : null
  const notes = withNotes && enabledCategories(settings).length > 0
  const ready = settings.apiKey.trim() && known && limitOk && agreed && !local

  function confirm() {
    if (!ready) return
    saveAiSettings({ ...settings, limitUsd: clampLimit(n) })
    onConfirm()
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2"><Sparkles className="size-4 text-primary" />{ru ? "Проверка с ИИ" : "AI review"}</DialogTitle>
        <DialogDescription>
          {ru ? "Модель читает код вокруг опасных находок и говорит, какие похожи на настоящие, а какие нет. Она может ошибиться: ничего не удаляется, оценка репозитория не меняется." : "The model reads the code around dangerous findings and says which look real and which do not. It can be wrong: nothing is removed and the score stays the same."}
        </DialogDescription>
      </DialogHeader>
      <div className="-mx-1 min-h-0 flex-1 space-y-4 overflow-y-auto thin-scrollbar px-1 py-1">
        {local && <p role="alert" className="rounded-md border border-border bg-muted/40 p-3 text-sm">{ru ? "На этой установке платная проверка выключена в конфиге. Используйте scripts/ai-review-local.mjs." : "Paid review is switched off in this installation's config. Use scripts/ai-review-local.mjs."}</p>}
        <div className="space-y-1.5">
          <Label htmlFor="consent-key">{ru ? "Ваш API-ключ OpenRouter" : "Your OpenRouter API key"}</Label>
          <div className="relative">
            <Input id="consent-key" type={showKey ? "text" : "password"} value={settings.apiKey} onChange={(e) => setSettings({ ...settings, apiKey: e.target.value })} placeholder="sk-or-v1-…" className="pr-9 font-mono text-sm" autoComplete="off" />
            <button type="button" onClick={() => setShowKey((s) => !s)} aria-label={showKey ? (ru ? "Скрыть ключ" : "Hide key") : (ru ? "Показать ключ" : "Show key")} className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground">
              {showKey ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
            </button>
          </div>
          <p className="text-xs text-muted-foreground">
            {ru ? "Хранится только в этом браузере. Получить: " : "Kept only in this browser. Get one: "}
            <a href="https://openrouter.ai/keys" target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:text-foreground">openrouter.ai/keys</a>.
          </p>
        </div>
        <AiModelPicker idPrefix="consent" model={settings.model} status={status} onChange={(model) => setSettings({ ...settings, model })} />
        <div className="space-y-1.5">
          <Label htmlFor="consent-limit">{ru ? "Потратить не больше, $ на репозиторий" : "Spend at most, $ per repository"}</Label>
          <Input id="consent-limit" inputMode="decimal" value={limit} onChange={(e) => setLimit(e.target.value)} aria-invalid={!limitOk} className="w-28 text-sm" />
          <p className="text-xs text-muted-foreground">
            {!limitOk ? (ru ? `От ${REVIEW_LIMITS.min} до ${REVIEW_LIMITS.max}.` : `From ${REVIEW_LIMITS.min} to ${REVIEW_LIMITS.max}.`)
              : cost !== null ? (ru ? `Находок к проверке: ${planned}. Обычно это ≈ ${usd(cost)}.` : `Findings to review: ${planned}. That usually costs ≈ ${usd(cost)}.`)
              : ru ? `Сколько будет находок, станет ясно после скана. За один раз проверяется не больше ${MAX_REVIEW_FINDINGS}.` : `The number of findings is known only after the scan. At most ${MAX_REVIEW_FINDINGS} are reviewed at once.`}
            {limitOk && cost !== null && cost > n && (ru ? " Лимита хватит не на все." : " The limit will not cover all of them.")}
          </p>
        </div>
        <div className="flex items-start gap-2 rounded-md border border-border bg-muted/30 p-3 text-xs text-muted-foreground">
          <ShieldCheck className="mt-0.5 size-4 shrink-0 text-primary" />
          <p>
            {ru ? "Через наш сервер в OpenRouter уйдут описания находок и куски кода репозитория, которые модель попросит прочитать. Найденные ключи и пароли закрываются, файлы вроде .env не отправляются. Провайдеры, которые сохраняют данные, запрещены. Деньги списываются с вашего счёта OpenRouter."
              : "Finding descriptions and the pieces of the repository's code the model asks to read go through our server to OpenRouter. Keys and passwords we recognise are masked and files such as .env are not sent. Providers that keep data are refused. Your OpenRouter account pays."}
            {notes && (ru ? " На остаток лимита модель напишет короткие пояснения по категориям, выбранным в настройках." : " What is left of the limit goes to short explanations for the categories chosen in Settings.")}
          </p>
        </div>
        <label className="flex cursor-pointer items-start gap-2 text-sm">
          <Checkbox checked={agreed} onCheckedChange={(v) => setAgreed(v === true)} className="mt-0.5" />
          {ru ? "Разрешаю отправить код и потратить деньги в пределах лимита" : "I agree to send the code and to spend money within the limit"}
        </label>
      </div>
      <div className="flex justify-end gap-2">
        <Button variant="outline" onClick={onCancel}>{ru ? "Отмена" : "Cancel"}</Button>
        <Button onClick={confirm} disabled={!ready}>{count === null ? (ru ? "Включить для этого скана" : "Turn on for this scan") : (ru ? "Проверить" : "Review")}</Button>
      </div>
    </>
  )
}

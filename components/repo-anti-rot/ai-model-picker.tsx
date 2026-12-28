"use client"

import { Star } from "lucide-react"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { useLocale } from "@/components/i18n/locale-provider"
import { MODEL_PRESETS, RECOMMENDED_MODEL } from "@/lib/ai-settings"
import { estimateReview, usd, type ModelStatus } from "@/lib/ai-review-client"
import { cn } from "@/lib/utils"

/** Choose a model: ours first and marked, any other OpenRouter id by hand, with its live price. */
export function AiModelPicker({ idPrefix, model, status, onChange }: { idPrefix: string; model: string; status: ModelStatus; onChange: (id: string) => void }) {
  const { locale } = useLocale()
  const ru = locale === "ru"
  const preset = MODEL_PRESETS.find((m) => m.id === model)
  return (
    <div className="space-y-1.5">
      <Label htmlFor={`${idPrefix}-model`}>{ru ? "Модель" : "Model"}</Label>
      <div className="flex flex-wrap gap-1.5">
        {MODEL_PRESETS.map((m) => (
          <button
            key={m.id}
            type="button"
            aria-pressed={model === m.id}
            onClick={() => onChange(m.id)}
            className={cn(
              "flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs transition-colors",
              model === m.id ? "border-primary/40 bg-primary/10 text-primary" : "border-border text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
            title={m.id}
          >
            {m.id === RECOMMENDED_MODEL && <Star className="size-3 fill-current" />}
            {m.label}
            {m.id === RECOMMENDED_MODEL && <span className="font-medium">· {ru ? "цена и качество" : "best value"}</span>}
          </button>
        ))}
      </div>
      <Input id={`${idPrefix}-model`} value={model} onChange={(e) => onChange(e.target.value)} placeholder="vendor/model-id" className="font-mono text-sm" autoComplete="off" spellCheck={false} />
      <p className="text-xs text-muted-foreground" role="status">
        {preset ? preset.note[ru ? "ru" : "en"] : ru ? `Своя модель: мы её не проверяли. Лучшая по цене и качеству у нас ${MODEL_PRESETS[0].label}.` : `Your own choice, not tested by us. Our best value is ${MODEL_PRESETS[0].label}.`}{" "}
        {status.state === "ok" && (
          <>
            {ru ? "Обычная цена: " : "Usual price: "}
            {status.info.price.prompt + status.info.price.completion === 0 ? (ru ? "бесплатно" : "free") : `≈ ${usd(estimateReview(1, status.info))} ${ru ? "за находку" : "per finding"}`}.
            {!status.info.tools && <span className="text-destructive"> {ru ? "Не умеет искать по коду: для проверки находок не подойдёт." : "Cannot look things up in code, so it cannot review findings."}</span>}
          </>
        )}
        {status.state === "gone" && <span className="text-destructive">{ru ? "Такой модели на OpenRouter нет или её убрали. Выберите другую." : "OpenRouter has no such model, or it was removed. Choose another one."}</span>}
        {status.state === "unknown" && (ru ? "Не удалось узнать цену." : "The price could not be checked.")}
      </p>
    </div>
  )
}

import { NextResponse } from "next/server"
import { aiReviewMode, modelInfo } from "@/lib/ai-models"
import { clientIp, limitsFromEnv } from "@/lib/scan-limits"
import { allowRate } from "@/lib/watch-rate"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/** Is this model still offered, and what does it cost? No key needed. */
export async function GET(request: Request) {
  const id = new URL(request.url).searchParams.get("id")?.trim() ?? ""
  const headers = { "Cache-Control": "no-store" }
  if (!allowRate(`ai-models:${clientIp(request, limitsFromEnv().trustedProxyHops)}`, 60, 60_000)) {
    return NextResponse.json({ error: "Too many requests" }, { status: 429, headers })
  }
  try {
    return NextResponse.json({ review: aiReviewMode(), model: await modelInfo(id) }, { headers })
  } catch {
    return NextResponse.json({ error: "OpenRouter's catalogue is not reachable" }, { status: 502, headers })
  }
}

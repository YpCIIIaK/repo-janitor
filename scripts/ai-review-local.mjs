#!/usr/bin/env node
// Review findings without OpenRouter: the same questions the site asks, for a reviewer you already have.
//   node scripts/ai-review-local.mjs prepare <report.json> <checkout> <questions.json> [--ru]
//   node scripts/ai-review-local.mjs apply <report.json> <checkout> <answers.json> <out.json> [--by name]
// answers: [{ "id", "verdict": "real"|"false", "chance_real", "quotes": [], "why" }]
// Nothing here opens a network connection. Needs `pnpm run build:packages` once.
import { readFileSync, writeFileSync } from "node:fs"
import { firstQuestion, readVerdict, SYSTEM } from "../lib/ai-review/prompt.ts"
import { openProject } from "../lib/ai-review/project.ts"
import { isSecretFile, maskSecrets } from "../packages/core/dist/index.js"

const args = process.argv.slice(2), by = args.includes("--by") ? args.splice(args.indexOf("--by"), 2)[1] : "local"
const ru = args.includes("--ru"), [cmd, reportPath, root, ...rest] = args.filter((a) => a !== "--ru")
if (!["prepare", "apply"].includes(cmd) || rest.length !== (cmd === "apply" ? 2 : 1)) { console.error(readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(1, 7).join("\n")); process.exit(2) }
const report = JSON.parse(readFileSync(reportPath, "utf8")), project = await openProject(root, maskSecrets, isSecretFile)
const wanted = (i) => /^(?:php-taint|js-taint|py-taint|insecure-code)$/.test(i.scanner ?? "") && i.severity !== "info" && i.confidence !== "low" && /:\d+/.test(i.location)
const finding = (i) => ({ id: i.id, title: `${i.title}. ${i.detail.split(/(?<=[.])\s/)[0]}`, rule: i.rule ?? i.scanner, location: i.location, flow: i.flow ?? [] })

if (cmd === "prepare") {
  const questions = []
  for (const i of report.issues.filter(wanted)) { const f = finding(i), { code, about } = await project.around(f); questions.push({ id: i.id, question: firstQuestion(f, code, about, ru ? "ru" : "en") }) }
  writeFileSync(rest[0], JSON.stringify({ instructions: SYSTEM, checkout: root, questions }, null, 1))
  console.log(`${questions.length} question(s) written`)
} else {
  const answers = new Map(JSON.parse(readFileSync(rest[0], "utf8")).map((a) => [a.id, a]))
  // A local reviewer reads files itself, so its quotes are looked for in the whole project.
  const all = []
  for (const f of project.files) for (let from = 1, part; (part = await project.read(f, from, from + 220)) && from <= Number(/\((\d+) lines\)/.exec(part)?.[1] ?? 0); from += 221) all.push(part)
  let n = 0
  for (const i of report.issues) {
    const a = answers.get(i.id), v = a && readVerdict(JSON.stringify(a), all)
    if (v) { i.aiReview = { ...v, model: by, at: new Date().toISOString() }; n++ }
  }
  writeFileSync(rest[1], JSON.stringify(report, null, 2))
  console.log(`${n} of ${answers.size} answer(s) applied`)
}

#!/usr/bin/env node
/**
 * Grow the corpus by thousands of repositories in minutes instead of days.
 *
 *   node benchmark/extend-corpus.mjs draw  --random 4000 --web 6000 [--seed N]   → extension.json (resumable)
 *   node benchmark/extend-corpus.mjs apply [--state file]                        pin HEAD SHAs, add to corpus.json
 *
 * Two layers, kept apart because they answer different questions:
 *
 * random — a cluster sample of the population random-layer.mjs describes. A creation-date
 *   window is kept with probability (its repos / 1000), then one page of it is taken with
 *   probability proportional to the page's size, then up to TAKE repos of that page. A repo's
 *   chance does not depend on its window or page, so percentages stay unbiased; repos of one
 *   window are alike, so confidence intervals are a little wider than for single draws.
 *
 * web — applications the deep engines are for: server-side PHP, Python, JavaScript,
 *   TypeScript, Java, Ruby, Go and C#, found by framework topic. A targeted set: it goes to
 *   the general track and never into corpus-wide percentages of the random layer.
 *
 * Uses the GitHub CLI for search (30 requests a minute when signed in).
 */
import { execFile } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

const run = promisify(execFile)
const here = dirname(fileURLToPath(import.meta.url))
const corpusPath = join(here, "corpus.json")
const DAY = 86_400_000
const CAP = 1000
const TAKE = 20
const MAX_KB = { random: 1_500_000, web: 300_000 }

/** Framework topics per language: what marks a repository as a request-serving application. */
export const WEB = {
  PHP: ["laravel", "symfony", "codeigniter", "wordpress-plugin", "cms", "yii2", "crm", "erp", "php", "ecommerce", "self-hosted", "admin-panel"],
  Python: ["flask", "django", "fastapi", "tornado", "aiohttp", "self-hosted", "webapp", "cms", "streamlit", "api"],
  JavaScript: ["express", "expressjs", "koa", "fastify", "mern-stack", "nodejs", "self-hosted", "socket-io", "cms", "webapp"],
  TypeScript: ["nestjs", "nextjs", "express", "fastify", "self-hosted", "trpc", "cms", "webapp"],
  Java: ["spring-boot", "spring-mvc", "servlet", "self-hosted", "rest-api"],
  Ruby: ["rails", "ruby-on-rails", "sinatra", "self-hosted"],
  Go: ["gin", "echo", "fiber", "self-hosted", "rest-api", "webapp"],
  "C#": ["aspnetcore", "aspnet-mvc", "blazor", "self-hosted", "webapi"],
}
/** Shares of the web layer: weighted to the languages with a data-flow engine. */
export const WEB_SHARE = { PHP: 0.28, Python: 0.24, JavaScript: 0.18, TypeScript: 0.14, Java: 0.05, Ruby: 0.04, Go: 0.04, "C#": 0.03 }

/** Deterministic RNG (mulberry32). */
export function rng(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), a | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function shuffle(list, rand) {
  const a = [...list]
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a
}

/** Repo name in the corpus, as random-layer.mjs makes it. */
export const nameOf = (url) => url.replace(/^https:\/\/github\.com\//i, "").toLowerCase().replace(/[^a-z0-9]+/g, "-")
const day = (ms) => new Date(ms).toISOString().slice(0, 10)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let last = 0
async function search(q, page = 1, perPage = 100, sort) {
  const wait = last + 2100 - Date.now()
  if (wait > 0) await sleep(wait)
  last = Date.now()
  const args = ["api", "-X", "GET", "search/repositories", "-f", `q=${q}`, "-F", `per_page=${perPage}`, "-F", `page=${page}`]
  if (sort) args.push("-f", `sort=${sort}`)
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      return JSON.parse((await run("gh", args, { maxBuffer: 1 << 28 })).stdout)
    } catch (e) {
      if (/HTTP 422/.test(e.stderr ?? "")) return { total_count: 0, items: [] }
      if (attempt === 5) throw e
      await sleep(15_000 * (attempt + 1))
    }
  }
}

const opt = (k, d) => (process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : d)
const statePath = opt("--state", join(here, "extension.json"))

async function draw() {
  const want = { random: Number(opt("--random", 4000)), web: Number(opt("--web", 6000)) }
  const today = Date.parse(day(Date.now()))
  const state = existsSync(statePath)
    ? JSON.parse(readFileSync(statePath, "utf8"))
    : { seed: Number(opt("--seed", day(today).replaceAll("-", ""))), drawnAt: day(today), rounds: 0, windowsDone: [], queries: {}, picked: [] }
  const save = () => writeFileSync(statePath, JSON.stringify(state) + "\n")
  const at = Date.parse(state.drawnAt)
  const since = day(at - 365 * DAY), lastDay = at - 30 * DAY
  const base = `pushed:>=${since} stars:>=10 fork:false archived:false`
  const corpus = JSON.parse(readFileSync(corpusPath, "utf8"))
  const known = new Set([...corpus, ...state.picked].map((r) => r.url.toLowerCase()))
  const names = new Set([...corpus.map((r) => r.name), ...state.picked.map((r) => nameOf(r.url))])
  const add = (r, layer, extra) => {
    const url = r.html_url
    if (known.has(url.toLowerCase()) || names.has(nameOf(url)) || r.size > MAX_KB[layer] || !r.size) return false
    known.add(url.toLowerCase()); names.add(nameOf(url))
    state.picked.push({ url, layer, stars: r.stargazers_count, language: r.language, branch: r.default_branch, ...extra })
    return true
  }
  const have = (layer) => state.picked.filter((p) => p.layer === layer).length

  const windows = []
  for (let t = Date.UTC(2010, 0, 1); t < lastDay; ) {
    const y = new Date(t).getUTCFullYear()
    const end = Math.min(t + (y <= 2019 ? 7 : y <= 2022 ? 4 : y <= 2024 ? 3 : 1) * DAY, lastDay)
    windows.push([day(t), day(end - DAY)])
    t = end
  }
  const doneWindows = new Set(state.windowsDone)
  while (have("random") < want.random && doneWindows.size < windows.length) {
    // One generator per round: a resumed draw continues the same sequence.
    const rand = rng(state.seed + 7919 * state.rounds++)
    const w = Math.floor(rand() * windows.length), u = rand(), at2 = rand()
    if (doneWindows.has(w)) continue
    const q = `created:${windows[w][0]}..${windows[w][1]} ${base}`
    const count = Math.min((await search(q, 1, 1)).total_count ?? 0, CAP)
    if (!count || u >= count / CAP) { save(); continue }
    doneWindows.add(w); state.windowsDone = [...doneWindows]
    const page = Math.floor(Math.floor(at2 * count) / 100) + 1
    const items = (await search(q, page, 100)).items ?? []
    let n = 0
    for (const r of shuffle(items, rand)) if (n < TAKE && have("random") < want.random && add(r, "random")) n++
    save()
    if (state.windowsDone.length % 20 === 0) console.log(`random ${have("random")}/${want.random}, ${state.rounds} rounds`)
  }

  for (const [lang, share] of Object.entries(WEB_SHARE)) {
    const target = Math.round(want.web * share)
    const count = () => state.picked.filter((p) => p.layer === "web" && p.webLang === lang).length
    // Star bands keep small projects in: search alone would return the famous ones.
    const bands = ["10..30", "31..100", "101..500", "501..100000"]
    const combos = shuffle(WEB[lang].flatMap((t) => bands.map((b) => [t, b])), rng(state.seed + lang.length))
    for (let page = 1; page <= 5 && count() < target; page++)
      for (const [topic, band] of combos) {
        if (count() >= target) break
        const q = `language:"${lang}" topic:${topic} pushed:>=${since} stars:${band} fork:false archived:false`
        if (state.queries[`${q}#${page}`]) continue
        const items = (await search(q, page, 100, "updated")).items ?? []
        // At most 60 of a query, so no topic fills the layer.
        let n = 0
        for (const r of shuffle(items, rng(state.seed + page))) if (n < 60 && count() < target && add(r, "web", { webLang: lang, topic })) n++
        state.queries[`${q}#${page}`] = n
        save()
      }
    console.log(`web ${lang} ${count()}/${target}`)
  }
  save()
  console.log(`done: random ${have("random")}, web ${have("web")}`)
}

async function apply() {
  const state = JSON.parse(readFileSync(statePath, "utf8"))
  const corpus = JSON.parse(readFileSync(corpusPath, "utf8"))
  const urls = new Set(corpus.map((r) => r.url.toLowerCase()))
  const queue = state.picked.filter((p) => !urls.has(p.url.toLowerCase()))
  const total = queue.length
  let added = 0, gone = 0
  const worker = async () => {
    for (let p; (p = queue.shift()); ) {
      let sha = p.sha
      for (let attempt = 0; !sha && attempt < 2; attempt++) {
        try {
          sha = (await run("git", ["ls-remote", p.url, "HEAD"], { timeout: 30_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } })).stdout.split(/\s/)[0]
        } catch { /* retried once, then counted as gone */ }
      }
      if (!sha) { gone++; continue }
      corpus.push({ name: nameOf(p.url), url: p.url, sha, ...(p.layer === "random" ? { layer: "random" } : { tracks: ["general"] }) })
      if (++added % 500 === 0) console.log(`${added}/${total}`)
    }
  }
  await Promise.all(Array.from({ length: 12 }, worker))
  writeFileSync(corpusPath, JSON.stringify(corpus, null, 2) + "\n")
  console.log(`added ${added}, unreachable ${gone}; corpus ${corpus.length}`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const cmd = process.argv[2]
  if (cmd === "draw") await draw()
  else if (cmd === "apply") await apply()
  else { console.error("usage: extend-corpus.mjs draw --random N --web N | apply"); process.exitCode = 1 }
}

#!/usr/bin/env node
/**
 * Fast recall loop for the deep engines: the same cases and the same judge as
 * recall.mjs, run in process against the cached snapshots (case-cache.mjs).
 *
 *   node benchmark/recall-fast.mjs --cases app.json [--lang javascript] [--class xss] [--out r.json] [--compare old.json] [--jobs 4]
 *
 * What makes it fast enough to run after every engine change:
 *   - trees are unpacked once (<cache>/tree/<id>/v whole, /f only the files the fix touches);
 *   - only the case's own engine runs, inside a worker, without a CLI start per tree;
 *   - the fixed tree is scanned only when the vulnerable one has a finding in scope.
 * Three numbers per class:
 *   hit      the strict verdict of recall.mjs: the fix removes a finding of the class;
 *   hit*     the same, or the fix takes it out of the default report (a check it adds lowers the confidence);
 *   found    the default report names the class in a file (or on a path through one) the fix touches,
 *            whether or not we can tell that the fix is enough.
 *
 * A scan over TIMEOUT seconds is a verdict of its own ("timeout"), never a silent miss.
 *
 * Differences from recall.mjs, by design: no git history (no ages) and no repo profile.
 * Use recall.mjs for published numbers.
 */
import { spawnSync } from "node:child_process"
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { setTimeout, clearTimeout } from "node:timers"
import { fileURLToPath, pathToFileURL } from "node:url"
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads"
import { CACHE, buildSnapshot, hasSnapshot, readMeta, snapshotOf } from "./case-cache.mjs"
import { judge } from "./recall.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const ENGINE = { php: "php-taint", javascript: "js-taint", python: "py-taint" }

function sh(cmd, args, opts) {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 1 << 28, ...opts })
  if (r.status !== 0) throw new Error(`${cmd} ${args[0]}: ${(r.stderr || "").slice(0, 200)}`)
}

/** Unpack a case once: v = the vulnerable tree, f = the fixed version of the touched files, gone = files the fix deletes. */
export function unpack(c) {
  const base = join(CACHE, "tree", c.id)
  if (existsSync(join(base, "ready.json"))) return { base, ...JSON.parse(readFileSync(join(base, "ready.json"), "utf8")) }
  if (!hasSnapshot(c.id)) buildSnapshot(c)
  const p = snapshotOf(c.id)
  const v = join(base, "v"), f = join(base, "f")
  rmSync(base, { recursive: true, force: true })
  mkdirSync(v, { recursive: true }); mkdirSync(f, { recursive: true })
  sh("tar", ["-xzf", p.tar, "-C", v])
  const gone = []
  if (statSync(p.patch).size) {
    const names = [...readFileSync(p.patch, "utf8").matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)].flatMap((m) => [m[1], m[2]])
    const t = mkdtempSync(join(tmpdir(), "rjfix-"))
    try {
      sh("git", ["-C", t, "init", "-q"])
      for (const n of new Set(names)) if (existsSync(join(v, n))) cpSync(join(v, n), join(t, n), { recursive: true })
      sh("git", ["-C", t, "apply", "--whitespace=nowarn", p.patch])
      for (const n of new Set(names)) {
        if (existsSync(join(t, n))) cpSync(join(t, n), join(f, n), { recursive: true })
        else if (existsSync(join(v, n))) gone.push(n)
      }
    } finally { rmSync(t, { recursive: true, force: true }) }
  }
  writeFileSync(join(base, "ready.json"), JSON.stringify({ gone }))
  return { base, gone }
}

function walk(root) {
  const out = []
  const go = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      if (e.isDirectory()) { if (e.name !== ".git" && e.name !== "node_modules") go(p) }
      else if (e.isFile()) out.push(relative(root, p))
    }
  }
  if (existsSync(root)) go(root)
  return out
}

/** A read-only scan context over one or two directories: files of `over` win over `base`. */
export function dirContext(base, over, gone = []) {
  const top = new Set(over ? walk(over) : [])
  const skip = new Set(gone)
  const files = [...new Set([...walk(base), ...top])].filter((f) => !skip.has(f)).sort()
  const known = new Set(files)
  const at = (f) => join(top.has(f) ? over : base, f)
  return {
    root: base, repo: { owner: "", name: "case", defaultBranch: "main" }, files, log: () => {},
    readFile: async (f) => { try { return known.has(f) ? readFileSync(at(f), "utf8") : null } catch { return null } },
    fileExists: async (f) => known.has(f),
    fileSize: async (f) => { try { return known.has(f) ? statSync(at(f)).size : null } catch { return null } },
    git: { blameAgeDays: async () => 0, listBranches: async () => [] },
  }
}

/** The fix removed a finding, or took it out of the default report. */
const isHit = (r) => r.verdict === "hit" || r.visible === true

const slim = (issues) => issues.map((i) => {
  const m = /^(.*?):(\d+)/.exec(i.location ?? "")
  return { rule: i.rule ?? "", id: i.id, conf: i.confidence, file: m ? m[1] : i.location, line: m ? +m[2] : 0, via: [i.flow ?? [], ...(i.altFlows ?? [])].flat().map((s) => s.file).filter(Boolean) }
})

if (!isMainThread) {
  const { addonScanners } = await import(pathToFileURL(workerData.core).href)
  parentPort.on("message", async (c) => {
    const t0 = Date.now()
    try {
      const { base, gone } = unpack(c)
      const meta = readMeta(c.id)
      const files = [...meta.langChanged, ...(meta.templatesChanged ?? [])]
      const scanner = addonScanners.find((s) => s.id === ENGINE[c.language])
      const vuln = slim(await scanner.run(dirContext(join(base, "v"))))
      let r = judge(c, vuln, [], files), visible = false
      if (r.verdict === "hit") {
        const fixed = slim(await scanner.run(dirContext(join(base, "v"), join(base, "f"), gone)))
        r = judge(c, vuln, fixed, files)
        const seen = (list) => list.filter((x) => x.conf !== "low")
        visible = judge(c, seen(vuln), seen(fixed), files).verdict === "hit"
      }
      const shown = vuln.filter((x) => x.conf !== "low")
      parentPort.postMessage({ id: c.id, language: c.language, class: c.class, ...r, visible, flagged: judge(c, shown, [], files).verdict === "hit", total: vuln.length, shown: shown.length, inFiles: vuln.filter((x) => files.includes(x.file)).slice(0, 12).map((x) => `${x.rule} ${x.file}:${x.line} ${x.conf}`), ms: Date.now() - t0 })
    } catch (e) {
      parentPort.postMessage({ id: c.id, language: c.language, class: c.class, verdict: "error", error: String(e.message).slice(0, 200), ms: Date.now() - t0 })
    }
  })
  parentPort.postMessage("ready")
}

async function main() {
  const arg = (n, d) => (process.argv.includes(`--${n}`) ? process.argv[process.argv.indexOf(`--${n}`) + 1] : d)
  const lang = arg("lang")?.split(","), cls = arg("class")?.split(","), ids = arg("ids")?.split(",")
  const timeout = Number(arg("timeout", 120)) * 1000
  const core = arg("core", join(here, "..", "packages", "core", "dist", "index.js"))
  const cases = JSON.parse(readFileSync(arg("cases"), "utf8")).filter((c) => (!lang || lang.includes(c.language)) && (!cls || cls.includes(c.class)) && (!ids || ids.includes(c.id)) && ENGINE[c.language])
  // Every verdict goes to <out>l as it comes; --resume continues an interrupted run from there.
  const journal = arg("out") ? `${arg("out")}l` : ""
  const results = journal && process.argv.includes("--resume") && existsSync(journal) ? readFileSync(journal, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []
  if (journal && !results.length) writeFileSync(journal, "")
  const have = new Set(results.map((r) => r.id)), queue = cases.filter((c) => !have.has(c.id))
  const done = (r) => { results.push(r); if (journal) appendFileSync(journal, JSON.stringify(r) + "\n") }
  const lane = () => new Promise((finish) => {
    let w, timer, cur
    const next = () => {
      cur = queue.shift()
      if (!cur) { w.terminate(); finish(); return }
      timer = setTimeout(() => { done({ id: cur.id, language: cur.language, class: cur.class, verdict: "timeout", ms: timeout }); w.removeAllListeners(); w.terminate(); start() }, timeout)
      w.postMessage(cur)
    }
    const start = () => {
      w = new Worker(fileURLToPath(import.meta.url), { workerData: { core }, resourceLimits: { maxOldGenerationSizeMb: 3000 } })
      w.on("message", (m) => { if (m !== "ready") { clearTimeout(timer); done(m) } next() })
      w.on("error", (e) => { clearTimeout(timer); if (cur) done({ id: cur.id, language: cur.language, class: cur.class, verdict: "error", error: String(e.message).slice(0, 200) }); start() })
    }
    start()
  })
  const t0 = Date.now()
  await Promise.all(Array.from({ length: Number(arg("jobs", 4)) }, lane))
  results.sort((a, b) => a.id.localeCompare(b.id))
  if (arg("out")) writeFileSync(arg("out"), JSON.stringify(results, null, 1) + "\n")
  const old = arg("compare") ? new Map(JSON.parse(readFileSync(arg("compare"), "utf8")).map((r) => [r.id, r])) : null
  const rows = {}
  for (const r of results) {
    for (const k of [`${r.language}/${r.class}`, `${r.language}/ALL`, "ALL"]) {
      const row = (rows[k] ??= { n: 0, hit: 0, near: 0, miss: 0, timeout: 0, error: 0, star: 0, found: 0, old: 0, oldStar: 0, oldFound: 0 })
      row.n++; row[r.verdict]++
      const o = old?.get(r.id)
      if (isHit(r)) row.star++
      if (r.flagged) row.found++
      if (o?.verdict === "hit") row.old++
      if (o && isHit(o)) row.oldStar++
      if (o?.flagged) row.oldFound++
    }
  }
  for (const [k, r] of Object.entries(rows).sort()) console.log(`${k.padEnd(28)} n ${String(r.n).padStart(3)}  hit ${old ? `${r.old}->` : ""}${r.hit}  hit* ${old ? `${r.oldStar}->` : ""}${r.star}  found ${old ? `${r.oldFound}->` : ""}${r.found}${r.timeout ? `  timeout ${r.timeout}` : ""}${r.error ? `  error ${r.error}` : ""}`)
  if (old) {
    const moved = (from, to) => results.filter((r) => old.has(r.id) && from(isHit(old.get(r.id))) && to(isHit(r))).map((r) => `${r.language}/${r.class} ${r.id}`)
    console.log("gained:", moved((v) => !v, (v) => v))
    console.log("lost:", moved((v) => v, (v) => !v))
  }
  console.log(`${Math.round((Date.now() - t0) / 1000)} s`)
}
if (isMainThread && process.argv[1] === fileURLToPath(import.meta.url)) await main()

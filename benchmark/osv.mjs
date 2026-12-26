#!/usr/bin/env node
/**
 * The online part of a scan, which the offline benchmark leaves out: known
 * vulnerabilities in dependencies (OSV, `vulnerable-deps`) and dependency
 * licenses (npm registry, `license-risk`).
 *
 * Only manifests and lockfiles are needed, so each repo is one blob-less commit
 * and those files of it: kilobytes instead of the full tree. The dependency check
 * runs in this process, so an advisory is downloaded once for all repos; licenses
 * are kept from an earlier check of the same commit. Output: .results/<repo>.osv.json.
 *
 *   node benchmark/osv.mjs [repo…]     missing or stale repos (resumable)
 *   BENCH_JOBS=6                       parallel repos
 */
import { inShard } from "./shard.mjs"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, "..")
const cli = join(root, "packages", "cli", "dist", "index.js")
const work = join(here, ".osvcache")
const outDir = join(here, ".results")
mkdirSync(work, { recursive: true })
mkdirSync(outDir, { recursive: true })
/** Raise when vulnerable-deps reads more: older results are then checked again. */
const DEPS_VERSION = 2
const corpus = JSON.parse(readFileSync(join(here, "corpus.json"), "utf8"))
const only = process.argv.slice(2)
/** Scanners that need the network and are left out of the offline benchmark. */
const ONLINE = ["vulnerable-deps", "license-risk"]
const auditModule = pathToFileURL(join(here, "network-audit.mjs")).href
const networkRetries = Number(process.env.BENCH_NETWORK_RETRIES ?? 2)
if (!Number.isInteger(networkRetries) || networkRetries < 0 || networkRetries > 5) throw new Error("BENCH_NETWORK_RETRIES must be 0..5")

/** Every file name the vulnerable-deps scanner reads, at any depth. */
const SPARSE = [
  "package.json", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "yarn.lock",
  "bun.lock", "bun.lockb", "pyproject.toml", "poetry.lock", "uv.lock", "Pipfile", "Pipfile.lock", "requirements*.txt",
  "*requirements*.txt", "pdm.lock", "pylock.toml", "pom.xml", "build.gradle", "build.gradle.kts", "gradle.lockfile",
  "*.csproj", "*.fsproj", "*.vbproj", "packages.config", "packages.lock.json", "Directory.Packages.props", "mix.lock", "pubspec.lock", "Package.resolved",
  "requirements/*.txt", "go.mod", "go.sum", "Cargo.toml", "Cargo.lock", "Gemfile", "Gemfile.lock", "composer.json", "composer.lock",
].flatMap((p) => [`/${p}`, `**/${p}`]).concat(["/LICENSE*", "/LICENCE*", "/COPYING*", "/license*"]).concat(["!**/node_modules/**", "!**/vendor/**", "!**/third_party/**"])

function sh(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], ...opts })
    let out = ""
    let err = ""
    p.stdout.on("data", (d) => (out += d))
    p.stderr.on("data", (d) => (err += d))
    p.on("error", (e) => resolve({ status: -1, out, err: e.message }))
    p.on("close", (status) => resolve({ status, out, err }))
  })
}

/** Of an advisory only what the scanner looks at: thousands of them stay in memory. */
const slim = (v) => v && {
  id: v.id, summary: v.summary, aliases: v.aliases, database_specific: v.database_specific && { severity: v.database_specific.severity },
  affected: v.affected?.map((a) => ({ package: a.package, database_specific: a.database_specific && { severity: a.database_specific.severity }, ranges: a.ranges?.map((x) => ({ type: x.type, events: x.events })) })),
}
const advisories = new Map()

/** Parsed JSON, null for 404; anything else fails the repo instead of passing for a clean one. */
async function request(url, body) {
  let last
  for (let attempt = 0; attempt <= networkRetries * 2; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt))
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(60_000), ...(body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) })
      if (res.ok) return await res.json()
      await res.body?.cancel()
      if (res.status === 404) return null
      last = `HTTP ${res.status}`
      if (res.status === 400) break
    } catch (e) { last = e.cause?.code ?? e.message }
  }
  throw new Error(`network incomplete: ${new URL(url).pathname.slice(0, 40)} ${last}`)
}

const { scanRepo, selectScanners } = await import(pathToFileURL(join(root, "packages", "cli", "dist", "context.js")).href)
const [depsScanner] = selectScanners(["vulnerable-deps"]).scanners
const DEP_FILE = /(?:^|\/)(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lock|pyproject\.toml|poetry\.lock|uv\.lock|pdm\.lock|pylock\.toml|Pipfile\.lock|[\w.-]*requirements[\w.-]*\.txt|requirements\/[\w.-]+\.txt|go\.mod|Cargo\.(?:toml|lock)|Gemfile(?:\.lock)?|composer\.(?:json|lock)|pom\.xml|build\.gradle(?:\.kts)?|gradle\.lockfile|[^/]+\.(?:cs|fs|vb)proj|packages\.(?:config|lock\.json)|Directory\.Packages\.props|mix\.lock|pubspec\.lock|Package\.resolved)$/

/** Which ecosystem a dependency file belongs to: the denominators of the shares on /state. */
const ECOSYSTEM = [["npm", /^(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lock)$/], ["Go", /^go\.mod$/], ["crates.io", /^Cargo\./], ["RubyGems", /^Gemfile/], ["Packagist", /^composer\./],
  ["Maven", /^(?:pom\.xml|build\.gradle(?:\.kts)?|gradle\.lockfile)$/], ["NuGet", /proj$|^packages\.|^Directory\.Packages/], ["Hex", /^mix\.lock$/], ["Pub", /^pubspec\.lock$/], ["SwiftURL", /^Package\.resolved$/], ["PyPI", /./]]
const NOT_OURS = /(?:^|\/)(?:node_modules|vendor|third_party|testdata|test-?data|__fixtures__|fixtures?|__tests__|\.yarn|bower_components|site-packages|target)\//i
const ecosystemsOf = (files) => [...new Set(files.filter((f) => DEP_FILE.test(f) && !NOT_OURS.test(f)).map((f) => ECOSYSTEM.find(([, re]) => re.test(f.split("/").at(-1)))[0]))].sort()

const keep = (i) => ({ id: i.id, scanner: i.scanner, severity: i.severity, title: i.title, location: i.location, confidence: i.confidence,
  ecosystem: i.analysisRef?.ecosystem, ...(/also allows the fixed version/.test(i.detail ?? "") ? { onlyMinimum: true } : {}) })

async function dependencies(dir) {
  let ctx, failure
  const strict = (f) => async (...args) => { try { return await f(...args) } catch (e) { failure ??= e; throw e } }
  const report = await scanRepo(dir, undefined, [depsScanner], { adapt: (c) => {
    ctx = c
    c.postJson = strict((url, body) => request(url, body))
    c.fetchJson = strict((url) => {
      // One promise per advisory; a failed one is asked for again next time.
      if (!advisories.has(url)) advisories.set(url, request(url).then(slim).catch((e) => { advisories.delete(url); throw e }))
      return advisories.get(url)
    })
  } })
  const failed = report.diagnostics?.failedScanners ?? []
  if (failure || failed.length || !ctx) throw failure ?? new Error(`vulnerable-deps failed: ${JSON.stringify(failed)}`)
  return [...(report.issues ?? []), ...(report.lowConfidence ?? [])].filter((i) => i.scanner === "vulnerable-deps").map(keep)
}

/** npm licenses through the CLI, for commits that were never checked. */
async function licenses(dir, outPath) {
  const tmp = `${outPath}.pending`, auditPath = `${outPath}.network.pending`
  const env = { ...process.env, BENCH_NETWORK_AUDIT_FILE: auditPath }
  delete env.REPO_ANTI_ROT_OFFLINE
  try {
    for (let attempt = 0; ; attempt++) {
      rmSync(auditPath, { force: true })
      const scan = await sh("node", ["--import", auditModule, cli, "scan", dir, "--only", "license-risk", "--format", "json", "--output", tmp], { env })
      let networkAudit
      try { networkAudit = JSON.parse(readFileSync(auditPath, "utf8")) } catch { networkAudit = null }
      if ((scan.status === 0 || scan.status === 2) && networkAudit?.version === 2 && networkAudit.transportOK) {
        const report = JSON.parse(readFileSync(tmp, "utf8")), failed = report.diagnostics?.failedScanners ?? []
        if (failed.length) throw new Error(`license-risk failed: ${JSON.stringify(failed)}`)
        return { networkAudit, findings: [...(report.issues ?? []), ...(report.lowConfidence ?? [])].filter((i) => i.scanner === "license-risk").map(keep) }
      }
      if (networkAudit?.transportOK !== false || attempt >= networkRetries) throw new Error(`scan failed: ${scan.err.trim().split("\n").pop() || "missing network audit"}`)
      await new Promise((resolve) => setTimeout(resolve, Math.min(45000, 15000 * (attempt + 1))))
    }
  } finally {
    rmSync(tmp, { force: true })
    rmSync(auditPath, { force: true })
  }
}

async function one(repo) {
  const outPath = join(outDir, `${repo.name}.osv.json`)
  let prev = null
  if (existsSync(outPath)) prev = JSON.parse(readFileSync(outPath, "utf8"))
  if (prev?.sha !== repo.sha) prev = null
  const knownLicenses = prev?.scanners?.includes("license-risk") && prev.networkAudit?.transportOK !== false
  if (prev?.depsVersion === DEPS_VERSION && prev.ecosystems && knownLicenses) return "cached"
  const dir = join(work, repo.name)
  rmSync(dir, { recursive: true, force: true })
  try {
    const git = (...a) => sh("git", ["-C", dir, ...a], { env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_LFS_SKIP_SMUDGE: "1" }, timeout: 300_000 })
    mkdirSync(dir, { recursive: true })
    await git("init", "-q")
    await git("remote", "add", "origin", repo.url)
    // What a partial clone needs to load the few files later.
    await git("config", "remote.origin.promisor", "true")
    await git("config", "remote.origin.partialclonefilter", "blob:none")
    let c
    for (let attempt = 0; attempt < 3; attempt++) {
      c = await git("fetch", "--quiet", "--depth", "1", "--filter=blob:none", "origin", repo.sha)
      if (c.status === 0) break
      if (/not found|could not read Username|not our ref|access|403|404/i.test(c.err)) break
      await new Promise((r) => setTimeout(r, 5000 * 2 ** attempt))
    }
    if (c.status !== 0) throw new Error(`fetch failed: ${c.err.trim().split("\n").pop()}`)
    const tree = await git("-c", "core.quotePath=false", "ls-tree", "-r", "--name-only", "FETCH_HEAD")
    if (tree.status !== 0) throw new Error(`ls-tree failed: ${tree.err.trim().split("\n").pop()}`)
    const ecosystems = ecosystemsOf(tree.out.split("\n"))
    const relevant = ecosystems.length > 0
    let findings = [], networkAudit = prev?.networkAudit
    if (relevant) {
      await git("sparse-checkout", "set", "--no-cone", ...SPARSE)
      const co = await git("checkout", "--quiet", "FETCH_HEAD")
      if (co.status !== 0) throw new Error(`checkout failed: ${co.err.trim().split("\n").pop()}`)
      findings = await dependencies(dir)
    }
    if (knownLicenses) findings.push(...prev.findings.filter((i) => i.scanner === "license-risk"))
    else if (relevant) { const l = await licenses(dir, outPath); findings.push(...l.findings); networkAudit = l.networkAudit }
    const ready = `${outPath}.ready`
    writeFileSync(ready, JSON.stringify({ repo: repo.name, sha: repo.sha, scanners: ONLINE, depsVersion: DEPS_VERSION, ecosystems, checkedAt: new Date().toISOString(), networkAudit, findings }))
    renameSync(ready, outPath)
    return `${findings.length} vulnerable`
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const queue = inShard(corpus).filter((r) => !only.length || only.includes(r.name))
const jobs = Number(process.env.BENCH_JOBS ?? 6)
let failures = 0
await Promise.all(
  Array.from({ length: jobs }, async () => {
    while (queue.length) {
      const r = queue.shift()
      try {
        const res = await one(r)
        if (res !== "cached") console.log(`${r.name.padEnd(36)} ${res}`)
      } catch (e) {
        failures++
        console.error(`${r.name}: ${e.message}`)
      }
    }
  }),
)
console.log(failures ? `${failures} repos failed; rerun to retry them.` : "all repos checked")
if (failures) process.exitCode = 1

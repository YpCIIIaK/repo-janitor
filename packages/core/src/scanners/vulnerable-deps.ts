import type { Scanner, ScanContext } from "../scanner"
import type { Issue, Severity } from "../schema"
import { collectManifestDeps, inDir, projectDirs } from "../manifests"
import { computeNpmPackageInstances, computeNpmProdSet } from "../lockgraph"
import { parseYarnDependencyResearch } from "../yarn-dependency-research"

/**
 * Vulnerable Dependencies scanner ⭐.
 *
 * Cross-references the project's dependencies against the public OSV database
 * (https://osv.dev) and reports packages with known security advisories (CVEs /
 * GHSAs). OSV needs no API key. Polyglot: npm, PyPI, Go, crates.io, RubyGems and
 * Packagist are all checked in one batch, so Python/Go/Rust/Ruby/PHP repos get
 * real findings too — not just npm projects.
 *
 * Versions are resolved as precisely as possible:
 *  1. exact installed version from a committed lockfile (package-lock.json,
 *     pnpm-lock.yaml, yarn.lock, poetry.lock, Pipfile.lock, Cargo.lock,
 *     Gemfile.lock), else
 *  2. the floor of the declared range in the manifest (package.json,
 *     requirements.txt, pyproject.toml, go.mod, Cargo.toml, Gemfile).
 *
 * The whole dependency set is checked in a single `querybatch` POST; advisory
 * details are then fetched only for the (usually few) packages that actually
 * matched, keeping the network cost to ~1 request for a clean repo.
 *
 * Severity is calibrated, not copied: HIGH is kept apart from CRITICAL, and
 * findings on build/test-only paths are lowered a step. See {@link mapSeverity}.
 *
 * Needs `ctx.postJson` (POST). With no network adapter the scanner is a no-op.
 */

const OSV_BATCH_URL = "https://api.osv.dev/v1/querybatch"
const OSV_VULN_URL = "https://api.osv.dev/v1/vulns/"
const MAX_DETAILS = 400 // cap advisory-detail fetches so a pathological repo can't spam OSV
const DETAILS_AT_ONCE = 16
const OSV_BATCH_MAX = 1000 // OSV querybatch accepts up to 1000 queries per request
const MAX_QUERIES = 6000 // overall ceiling so a giant lockfile can't spam OSV

interface OsvBatchResponse {
  results?: { vulns?: { id: string }[] }[]
}

interface OsvVuln {
  id: string
  summary?: string
  aliases?: string[]
  severity?: { type?: string; score?: string }[]
  database_specific?: { severity?: string }
  affected?: {
    package?: { ecosystem?: string; name?: string }
    ranges?: { type?: string; events?: { introduced?: string; fixed?: string }[] }[]
    database_specific?: { severity?: string }
  }[]
}

/** Strip a semver range down to its base version, e.g. "^1.2.3" → "1.2.3". */
function rangeFloor(range: string | undefined): string | null {
  const m = (range ?? "").match(/(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/)
  return m ? m[1] : null
}

/** Escape a package name for safe use inside a RegExp. */
function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/**
 * Resolve the exact installed version for each package from committed lockfiles,
 * falling back to the declared range floor. Returns a map name → version.
 */
async function resolveVersions(
  ctx: ScanContext,
  declared: Record<string, string>,
): Promise<Map<string, string>> {
  const resolved = new Map<string, string>()
  const names = Object.keys(declared)
  const fileSet = new Set(ctx.files)

  // 1) package-lock.json / npm-shrinkwrap.json — structured JSON, most reliable.
  for (const lf of ["package-lock.json", "npm-shrinkwrap.json"]) {
    if (!fileSet.has(lf)) continue
    const txt = await ctx.readFile(lf)
    if (!txt) continue
    try {
      const json = JSON.parse(txt) as {
        packages?: Record<string, { version?: string }>
        dependencies?: Record<string, { version?: string }>
      }
      // npm v7+: keyed by "node_modules/<name>" (top-level wins for our purpose).
      for (const [key, val] of Object.entries(json.packages ?? {})) {
        const m = key.match(/node_modules\/((?:@[^/]+\/)?[^/]+)$/)
        if (m && typeof val?.version === "string" && !resolved.has(m[1])) {
          resolved.set(m[1], val.version)
        }
      }
      // npm v6: flat map keyed by name.
      for (const [name, val] of Object.entries(json.dependencies ?? {})) {
        if (typeof val?.version === "string" && !resolved.has(name)) {
          resolved.set(name, val.version)
        }
      }
    } catch {
      /* malformed lockfile — fall through to other sources */
    }
  }

  // 2) pnpm-lock.yaml — match "/<name>@<version>" or "/<name>/<version>" entries.
  if (fileSet.has("pnpm-lock.yaml")) {
    const txt = await ctx.readFile("pnpm-lock.yaml")
    if (txt) {
      for (const name of names) {
        if (resolved.has(name)) continue
        const re = new RegExp(`(?:^|\\n)\\s*['"]?/?${escapeRe(name)}[@/](\\d+\\.\\d+\\.\\d+[^\\s:'"()]*)`)
        const m = txt.match(re)
        if (m) resolved.set(name, m[1])
      }
    }
  }

  // 3) yarn.lock — find the block header for the package, then its `version "x"`.
  if (fileSet.has("yarn.lock")) {
    const txt = await ctx.readFile("yarn.lock")
    if (txt) {
      for (const name of names) {
        if (resolved.has(name)) continue
        const re = new RegExp(
          `(?:^|\\n)"?${escapeRe(name)}@[^\\n]*\\n(?:[^\\n]*\\n)*?\\s+version:?\\s+"?(\\d+\\.\\d+\\.\\d+[^\\s"]*)`,
        )
        const m = txt.match(re)
        if (m) resolved.set(name, m[1])
      }
    }
  }

  // 4) Fallback: declared range floor from package.json.
  for (const name of names) {
    if (resolved.has(name)) continue
    const floor = rangeFloor(declared[name])
    if (floor) resolved.set(name, floor)
  }

  return resolved
}

const SEVERITY_RANK: Record<Severity, number> = { info: 1, warning: 2, critical: 3 }

/** One step down our three-level scale. */
function downgrade(sev: Severity): Severity {
  return sev === "critical" ? "warning" : "info"
}

/**
 * Workspaces that ship next to a project but are not the project: its docs
 * site, examples, playgrounds, benchmarks and test apps. zod's score fell to F
 * on ~95 advisories in packages/docs (Next.js and UI kits of the docs site),
 * none in the library itself. They stay reported — a deployed docs site with
 * a vulnerable Next.js is still worth fixing — one severity step lower.
 */
const AUXILIARY_WORKSPACE_RE =
  /(^|\/)(?:docs?|documentation|website|site|www|_?examples?|samples?|demos?|playgrounds?|sandbox|bench(?:mark)?s?|e2e|tests?|fixtures?)\//i

/**
 * Map an OSV/GHSA severity label to our three-level scale.
 *
 * Two calibrations matter more than the mapping itself, because both otherwise
 * manufacture false criticals and destroy trust in the score:
 *
 *  1. **HIGH is not CRITICAL.** Collapsing them makes every `high` advisory tank
 *     the grade. HIGH only reaches `critical` when there is a demonstrated runtime
 *     path — i.e. the package is a *direct production* dependency, so the affected
 *     code is one hop from code the project actually wrote.
 *  2. **Build-only paths are not production risk.** A DoS in a package reachable
 *     only through eslint/vitest/tsup cannot run in the deployed artefact, so it
 *     drops a step. `runtime === null` means the lockfile graph was unreadable —
 *     we do not guess, and leave the severity as published.
 */
function mapSeverity(
  label: string | undefined,
  opts: { runtime: boolean | null; direct: boolean },
): Severity {
  const inProd = opts.runtime !== false
  let sev: Severity
  switch ((label ?? "").toUpperCase()) {
    case "CRITICAL":
      sev = "critical"
      break
    case "HIGH":
      sev = inProd && opts.direct ? "critical" : "warning"
      break
    case "MODERATE":
    case "MEDIUM":
      sev = "warning"
      break
    case "LOW":
      sev = "info"
      break
    default:
      // It is still a real, confirmed vulnerability — never silently drop it.
      sev = "warning"
  }
  return opts.runtime === false ? downgrade(sev) : sev
}

/** Pick severity for the package being queried, never from another affected row. */
function severityLabel(vuln: OsvVuln, ecosystem: string, name: string): string | undefined {
  return vuln.database_specific?.severity ?? vuln.affected?.find(
    (aff) => aff.package?.ecosystem === ecosystem && sameName(ecosystem, aff.package?.name, name),
  )?.database_specific?.severity
}

function compareVersions(a: string, b: string): number | null {
  // 1.55, 1.2.3, 2.9.10.8, 31.1-jre, 5.3.0.RELEASE
  const parse = (value: string) => value.match(/^v?(\d+(?:\.\d+)*)(?:[-+].*|\.?[A-Za-z].*)?$/)?.[1].split(".").map(Number)
  const av = parse(a)
  const bv = parse(b)
  if (!av || !bv) return null
  for (let i = 0; i < Math.max(av.length, bv.length); i++) if ((av[i] ?? 0) !== (bv[i] ?? 0)) return (av[i] ?? 0) - (bv[i] ?? 0)
  return 0
}

/** One package can be written in several ways: `Foo_Bar` and `foo-bar` on PyPI. */
function sameName(ecosystem: string, a: string | undefined, b: string): boolean {
  if (ecosystem === "PyPI") return a?.toLowerCase().replace(/[-_.]+/g, "-") === b.toLowerCase().replace(/[-_.]+/g, "-")
  return ecosystem === "NuGet" || ecosystem === "Packagist" || ecosystem === "SwiftURL" ? a?.toLowerCase() === b.toLowerCase() : a === b
}

/** Fixed version for the affected interval containing the queried version. */
function fixedVersion(vuln: OsvVuln, ecosystem: string, name: string, version: string): string | null {
  for (const aff of vuln.affected ?? []) {
    if (aff.package?.ecosystem !== ecosystem || !sameName(ecosystem, aff.package?.name, name)) continue
    for (const range of aff.ranges ?? []) {
      let active = false
      for (const ev of range.events ?? []) {
        if (ev.introduced) {
          const cmp = ev.introduced === "0" ? 1 : compareVersions(version, ev.introduced)
          if (cmp === null) return null
          if (cmp >= 0) active = true
        }
        if (ev.fixed) {
          const cmp = compareVersions(version, ev.fixed)
          if (cmp === null) return null
          if (active && cmp < 0) return ev.fixed
          if (cmp >= 0) active = false
        }
      }
    }
  }
  return null
}

/**
 * Without a lockfile a range installs its newest version. Does `^6.4` allow the fixed one?
 * Then the project is not known to be vulnerable: only its declared minimum is.
 */
function rangeAllows(range: string | undefined, fixed: string): boolean {
  if (!range) return false
  const num = (v: string) => v.split(/[-+]/)[0].split(".").map(Number)
  return range.split("||").some((alt) => {
    const parts = [...alt.matchAll(/(\^|~>|~=|~|>=|<=|===?|!=|>|<|)\s*v?(\d+(?:\.\d+)*)/g)]
    if (!parts.length || !parts.some((p) => /^(?:\^|~>|~=|~|>=|>)$/.test(p[1]))) return false
    return parts.every(([, op, v]) => {
      const cmp = compareVersions(fixed, v)
      if (cmp === null) return false
      const base = num(v)
      // The number of leading parts that must stay the same.
      const same = op === "^" ? Math.max(1, base.findIndex((n) => n > 0) + 1) : op === "~>" || op === "~=" ? Math.max(1, base.length - 1) : op === "~" ? Math.min(2, base.length) : 0
      const f = num(fixed)
      if (same) return cmp >= 0 && base.slice(0, same).every((n, i) => (f[i] ?? 0) === n)
      return op === ">=" ? cmp >= 0 : op === ">" ? cmp > 0 : op === "<" ? cmp < 0 : op === "<=" ? cmp <= 0 : op === "!=" ? cmp !== 0 : cmp === 0
    })
  })
}

/** Some version is recorded as fixed, whether or not it can be compared with ours. */
function hasFix(vuln: OsvVuln, ecosystem: string, name: string): boolean {
  return (vuln.affected ?? []).some((a) => a.package?.ecosystem === ecosystem && sameName(ecosystem, a.package?.name, name) && (a.ranges ?? []).some((x) => x.type !== "GIT" && (x.events ?? []).some((e) => e.fixed)))
}

/** Prefer a CVE alias for display; fall back to the OSV/GHSA id. */
function displayId(vuln: OsvVuln): string {
  return (vuln.aliases ?? []).find((a) => a.startsWith("CVE-")) ?? vuln.id
}

interface QueryItem {
  ecosystem: string
  name: string
  version: string
  /** manifest the dependency was declared in — becomes the finding location */
  manifest: string
  /**
   * Does a production install reach this package? Computed from the lockfile
   * graph (see `../lockgraph`), not from any tool's `dev` flag. `null` = the
   * graph could not be read, so the question is genuinely unanswered.
   */
  runtime: boolean | null
  /** declared directly in the manifest (false = pulled in transitively) */
  direct: boolean
  /** the declared range, when `version` is only the lowest one it allows */
  range?: string
  /** worked out by an external resolver, not read from a file */
  resolved?: boolean
  /** lockfile install path or pnpm importer/snapshot chain */
  dependencyPath?: string[]
}

function normalizeNpmDeclaration(name: string, range: string): { name: string; range: string } {
  if (!range.startsWith("npm:")) return { name, range }
  const target = range.slice(4)
  const at = target.lastIndexOf("@")
  return at > 0 ? { name: target.slice(0, at), range: target.slice(at + 1) } : { name, range }
}

/**
 * Enumerate EVERY installed npm package (direct + transitive) with its exact
 * version from a committed lockfile, so `npm audit`-style transitive
 * vulnerabilities are caught — not just the handful in package.json. Returns null
 * when no recognized npm lockfile is present, signalling the caller to fall back
 * to declared-only floors.
 */
async function enumerateNpmInstalled(
  ctx: ScanContext,
  fileSet: Set<string>,
): Promise<{ name: string; version: string; dev: boolean }[] | null> {
  const installed = new Map<string, { name: string; version: string; dev: boolean }>()
  let sawLockfile = false

  const add = (name: string, version: string, dev: boolean) => {
    if (!name || !version) return
    const key = `${name}\0${version}`
    const existing = installed.get(key)
    if (!existing) installed.set(key, { name, version, dev })
    else if (existing.dev && !dev) installed.set(key, { name, version, dev: false })
  }

  // package-lock.json / npm-shrinkwrap.json — structured JSON, most reliable.
  for (const lf of ["package-lock.json", "npm-shrinkwrap.json"]) {
    if (!fileSet.has(lf)) continue
    const txt = await ctx.readFile(lf)
    if (!txt) continue
    sawLockfile = true
    try {
      const json = JSON.parse(txt) as {
        packages?: Record<string, { version?: string; dev?: boolean }>
        dependencies?: Record<string, { version?: string; dev?: boolean; dependencies?: unknown }>
      }
      // npm v7+: flat `packages` map keyed by install path; every node_modules
      // entry (nested or not) is an installed package.
      for (const [key, val] of Object.entries(json.packages ?? {})) {
        const m = key.match(/(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)$/)
        if (m && typeof val?.version === "string") add(m[1], val.version, val.dev === true)
      }
      // npm v6: nested `dependencies` tree — walk it depth-first.
      const walk = (deps: Record<string, { version?: string; dev?: boolean; dependencies?: unknown }> | undefined) => {
        for (const [name, val] of Object.entries(deps ?? {})) {
          if (typeof val?.version === "string") add(name, val.version, val.dev === true)
          walk(val?.dependencies as typeof deps)
        }
      }
      walk(json.dependencies)
    } catch {
      /* malformed lockfile — try the next source */
    }
  }

  // pnpm-lock.yaml — enumerate every `packages:` entry key. Handles both the
  // leading-slash form (`/name@1.2.3:`) and the slashless v9 form (`name@1.2.3:`).
  if (fileSet.has("pnpm-lock.yaml")) {
    const txt = await ctx.readFile("pnpm-lock.yaml")
    if (txt) {
      sawLockfile = true
      // `/name@1.2.3:`, `'@scope/name@1.2.3(peer@1)':` and, before v6, `/@scope/name/1.2.3_peer@1:`.
      const re = /^ {2}['"]?\/?((?:@[^/\s@'"]+\/)?[^/\s@'"]+)[@/](\d+\.\d+\.\d+[^\s:(_'"]*)[^\n]*:[^\S\n]*(?:\{\})?\r?$((?:\r?\n {4}.*)*)/gm
      let m: RegExpExecArray | null
      while ((m = re.exec(txt))) add(m[1], m[2], /^ {4}dev: true\s*$/m.test(m[3]))
    }
  }

  // yarn.lock — each block header `name@range:` is followed by `version "x"`.
  if (fileSet.has("yarn.lock")) {
    const txt = await ctx.readFile("yarn.lock")
    if (txt) {
      sawLockfile = true
      let name: string | undefined
      for (const line of txt.split(/\r?\n/)) {
        // `"@scope/name@^1.0.0", "@scope/name@^1.2.0":`, `alias@npm:real@^1.0.0:`
        const head = /^"?((?:@[^/\s@"]+\/)?[^@\s,"]+)@(?:npm:((?:@[^/\s@"]+\/)?[^@\s,"]+)@)?.*:$/.exec(line)
        if (head) { name = head[2] ?? head[1]; continue }
        const version = name && /^ {2}version:?\s+"?(\d+\.\d+\.\d+[^\s"]*)/.exec(line)
        if (name && version) { add(name, version[1], false); name = undefined }
      }
    }
  }

  return sawLockfile ? [...installed.values()] : null
}

async function enumerateYarnInstalled(ctx: ScanContext, fileSet: Set<string>) {
  if (!fileSet.has("yarn.lock")) return null
  const text = await ctx.readFile("yarn.lock")
  if (!text) return null
  const manifests = new Map<string, string>()
  for (const file of fileSet) if (file === "package.json" || file.endsWith("/package.json")) {
    const body = await ctx.readFile(file)
    if (body) manifests.set(file === "package.json" ? "." : file.slice(0, -13), body)
  }
  let graph: ReturnType<typeof parseYarnDependencyResearch>
  try { graph = parseYarnDependencyResearch(text, manifests, { maxNodes: MAX_QUERIES, maxEdges: MAX_QUERIES * 3 }) }
  catch { return null }
  if (!graph) return null
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]))
  const incoming = new Map<string, typeof graph.edges>()
  for (const edge of graph.edges) incoming.set(edge.to, [...(incoming.get(edge.to) ?? []), edge])
  return graph.nodes.filter((node) => node.kind === "package" && node.version).map((node) => {
    const projectEdges = (incoming.get(node.id) ?? []).filter((edge) => nodes.get(edge.from)?.kind === "project")
    const importer = projectEdges.map((edge) => nodes.get(edge.from)?.importer).find((value): value is string => Boolean(value)) ?? "."
    return {
      name: node.name,
      version: node.version!,
      runtime: node.runtime === "production" || node.runtime === "both",
      direct: projectEdges.length > 0,
      manifest: importer === "." ? "package.json" : `${importer}/package.json`,
      paths: undefined as string[] | undefined,
    }
  })
}

/** npm packages of one project directory, exact versions from its lockfile when there is one. */
async function collectNpm(ctx: ScanContext): Promise<QueryItem[]> {
  const queryList: QueryItem[] = []
  const fileSet = new Set(ctx.files)
  const raw = await ctx.readFile("package.json")
  let pkgJson: {
    dependencies?: Record<string, string>
    devDependencies?: Record<string, string>
    optionalDependencies?: Record<string, string>
  } = {}
  if (raw) {
    try { pkgJson = JSON.parse(raw) as typeof pkgJson } catch { /* lockfile analysis still works */ }
  }
      const declared: Record<string, string> = {}
      const devNames = new Set<string>()
      const prodNames = new Set<string>()
      for (const [name, range] of Object.entries(pkgJson.devDependencies ?? {})) {
        const normalized = normalizeNpmDeclaration(name, range)
        declared[normalized.name] = normalized.range
        devNames.add(normalized.name)
      }
      for (const group of [pkgJson.dependencies ?? {}, pkgJson.optionalDependencies ?? {}]) {
        for (const [name, range] of Object.entries(group)) {
          const normalized = normalizeNpmDeclaration(name, range)
          declared[normalized.name] = normalized.range
          prodNames.add(normalized.name)
        }
      }
      const declaredNames = new Set(Object.keys(declared))
      // Production reachability from the lockfile graph; null when unreadable.
      const prodSet = await computeNpmProdSet(ctx, fileSet)
      const exactInstances = await computeNpmPackageInstances(ctx, fileSet)
      const yarnInstances = exactInstances ? null : await enumerateYarnInstalled(ctx, fileSet)
      const graphInstances = exactInstances ?? yarnInstances
      const exactRuntime = graphInstances ? new Map<string, boolean>() : null
      for (const item of graphInstances ?? []) {
        const key = `${item.name}\0${item.version}`
        exactRuntime!.set(key, (exactRuntime!.get(key) ?? false) || item.runtime)
      }
      const isRuntime = (name: string, version?: string): boolean | null => {
        if (version && exactRuntime?.has(`${name}\0${version}`)) return exactRuntime.get(`${name}\0${version}`)!
        // A package declared in this manifest's production groups ships when
        // no exact lockfile instance classification is available.
        if (prodNames.has(name)) return true
        if (prodSet) return prodSet.has(name)
        // No graph: the manifest still tells us about its own direct deps.
        if (devNames.has(name)) return false
        return null
      }
      // Prefer the FULL installed tree from a lockfile (transitive included,
      // like `npm audit`); fall back to declared-only floors with no lockfile.
      const installed = graphInstances ?? await enumerateNpmInstalled(ctx, fileSet)
      if (installed) {
        for (const item of installed) {
          const { name, version } = item
          const exact = "runtime" in item
          queryList.push({
            ecosystem: "npm",
            name,
            version,
            manifest: exact ? item.manifest : "package.json",
            runtime: isRuntime(name, version) ?? (!exact && item.dev ? false : null),
            direct: exact ? item.direct && (item.manifest !== "package.json" || declaredNames.has(name)) : declaredNames.has(name),
            dependencyPath: exact ? item.paths : undefined,
          })
        }
      } else if (Object.keys(declared).length > 0) {
        const versions = await resolveVersions(ctx, declared)
        for (const [name, version] of versions) {
          queryList.push({ ecosystem: "npm", name, version, manifest: "package.json", runtime: isRuntime(name), direct: true, range: declared[name] })
        }
      }
  return queryList
}

export const vulnerableDepsScanner: Scanner = {
  id: "vulnerable-deps",
  category: "security",
  async run(ctx: ScanContext): Promise<Issue[]> {
    if (!ctx.postJson) return [] // offline → no vulnerability data available

    const queryList: QueryItem[] = []

    // 1) npm — the root, and every directory with a JS lockfile of its own.
    for (const dir of await projectDirs(ctx)) {
      if (!dir) { queryList.push(...await collectNpm(ctx)); continue }
      const sub = inDir(ctx, dir)
      if (sub.files.some((f) => /^(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml)$/.test(f)))
        queryList.push(...(await collectNpm(sub)).map((q) => ({ ...q, manifest: `${dir}/${q.manifest}` })))
    }

    // 2) Polyglot — Python / Go / Rust / Ruby manifests & lockfiles.
    for (const d of await collectManifestDeps(ctx)) {
      const fromLockfile = /(?:\.lock|lock$)/i.test(d.manifest)
      const devOnly = d.dev || /(?:^|[-/])dev(?:\.|[-/])/i.test(d.manifest)
      // A lockfile enumerates transitive packages too. Calling every row direct
      // turns ordinary HIGH advisories into false criticals. Without a graph we
      // keep runtime unknown, but directness must stay conservative.
      queryList.push({
        ecosystem: d.ecosystem,
        name: d.name,
        version: d.version,
        manifest: d.manifest,
        runtime: devOnly ? false : null,
        direct: d.direct ?? !fromLockfile,
        range: d.range,
      })
    }

    // 3) What an external tool resolved: files we do not read, and dependencies of dependencies.
    if (ctx.externalPackages) {
      const key = (q: { ecosystem: string; name: string; version: string }) => `${q.ecosystem}\0${q.name.toLowerCase()}\0${q.version}`
      const known = new Set(queryList.map(key))
      for (const p of await ctx.externalPackages() ?? []) {
        if (known.has(key(p))) continue
        known.add(key(p))
        queryList.push({ ecosystem: p.ecosystem, name: p.name, version: p.version, manifest: p.manifest, runtime: p.dev ? false : null, direct: false, resolved: p.resolved })
      }
    }

    if (queryList.length === 0) return []
    if (queryList.length > MAX_QUERIES) queryList.length = MAX_QUERIES

    // Batch the (possibly large, transitive) set in OSV-sized chunks and
    // concatenate the results so they stay aligned with the query order.
    const results: NonNullable<OsvBatchResponse["results"]> = []
    for (let i = 0; i < queryList.length; i += OSV_BATCH_MAX) {
      const chunk = queryList.slice(i, i + OSV_BATCH_MAX)
      const batch = (await ctx.postJson(OSV_BATCH_URL, {
        queries: chunk.map((q) => ({ package: { ecosystem: q.ecosystem, name: q.name }, version: q.version })),
      })) as OsvBatchResponse | null
      if (!batch?.results) return [] // network failure or unexpected shape → degrade quietly
      results.push(...batch.results)
    }

    // Collect hits, aligned to the query order.
    const hits: (QueryItem & { vulnId: string })[] = []
    results.forEach((res, i) => {
      const q = queryList[i]
      if (!q) return
      for (const v of res.vulns ?? []) {
        if (v?.id) hits.push({ ...q, vulnId: v.id })
      }
    })
    if (hits.length === 0) return []

    // Fetch advisory details once per unique vuln id (GET → ctx.fetchJson).
    const details = new Map<string, OsvVuln | null>()
    const uniqueIds = [...new Set(hits.map((h) => h.vulnId))].slice(0, MAX_DETAILS)
    let next = 0
    await Promise.all(Array.from({ length: DETAILS_AT_ONCE }, async () => {
      while (next < uniqueIds.length) {
        const id = uniqueIds[next++]
        details.set(id, ctx.fetchJson ? ((await ctx.fetchJson(`${OSV_VULN_URL}${encodeURIComponent(id)}`)) as OsvVuln | null) : null)
      }
    }))

    // Keyed by what the reader actually sees — package + displayed advisory id —
    // so the same CVE reported under two GHSA rows collapses into one finding.
    // The GitHub advisory database really does carry duplicates: lodash 4.17.20
    // matches both GHSA-35jh-r3h4-6jhm and GHSA-r5fr-rjxr-66jc, and both are
    // CVE-2021-23337. Listing it twice looks like the scanner cannot count.
    const byDisplayId = new Map<string, Issue>()
    const seen = new Set<string>()
    for (const hit of hits) {
      const key = `${hit.name}::${hit.version}::${hit.vulnId}`
      if (seen.has(key)) continue // one finding per package+advisory
      seen.add(key)

      const vuln = details.get(hit.vulnId)
      const label = vuln ? severityLabel(vuln, hit.ecosystem, hit.name) : undefined
      const id = vuln ? displayId(vuln) : hit.vulnId
      const summary = vuln?.summary?.trim()
      const fixed = vuln ? fixedVersion(vuln, hit.ecosystem, hit.name, hit.version) : null

      const fixHint = fixed
        ? `Fixed in ${fixed} — upgrade to ${fixed} or later.`
        : !vuln ? "See the advisory for the fixed version."
          : hasFix(vuln, hit.ecosystem, hit.name) ? "A fixed version exists — see the advisory for the one on your branch."
            : "No fixed version has been published yet."
      const kindNote = hit.direct ? "" : " (transitive dependency)"
      // Say plainly why a high-severity advisory may be scored below its label.
      const auxiliary = AUXILIARY_WORKSPACE_RE.test(hit.manifest.replace(/\\/g, "/"))
      const onlyFloor = fixed !== null && rangeAllows(hit.range, fixed)
      const pathNote = onlyFloor
        ? ` No lockfile: \`${hit.range?.trim()}\` also allows the fixed version, so a fresh install is not affected; raise the minimum and commit a lockfile.` :
        hit.resolved
          ? " The version was worked out by OSV-Scanner, not read from a lockfile, so what you have installed may differ and severity is lowered."
        : hit.runtime === false
          ? " Build/test-only path — not reachable from the production install, so severity is lowered."
          : auxiliary
            ? " Declared by the project's docs site, examples or tests, not the published package, so severity is lowered."
            : ""
      const evidence = hit.dependencyPath?.length
        ? `Dependency path: ${hit.dependencyPath.join(" → ")}`
        : undefined
      const detail =
        `${summary ? `${summary} ` : ""}${hit.name}@${hit.version} (${hit.ecosystem}) is affected by ${id}` +
        `${label ? ` (${label.toLowerCase()} severity)` : ""}. ${fixHint}` +
        `${kindNote}${pathNote} Advisory: https://osv.dev/${hit.vulnId}`

      const issue: Issue = {
        // Stable across the duplicate rows: derived from the displayed id, not
        // from whichever GHSA happened to come back first.
        id: `vuln-${hit.name}-${id}`,
        category: "security",
        severity: onlyFloor ? "info" : auxiliary || hit.resolved
          ? downgrade(mapSeverity(label, { runtime: hit.runtime, direct: hit.direct }))
          : mapSeverity(label, { runtime: hit.runtime, direct: hit.direct }),
        title: `${hit.name}@${hit.version} has a known vulnerability (${id})`,
        location: hit.manifest,
        ageDays: 0,
        detail,
        ...(evidence ? { evidence } : {}),
        analysisRef: {
          kind: "dependency",
          ecosystem: hit.ecosystem,
          package: hit.name,
          version: hit.version,
          advisoryId: hit.vulnId,
        },
      }

      const dupeKey = `${hit.name}::${id}`
      const existing = byDisplayId.get(dupeKey)
      // Duplicate rows can disagree on severity and on whether a fix is recorded.
      // Keep the worse one — under-reporting a vulnerability is the costlier error.
      if (!existing || SEVERITY_RANK[issue.severity] > SEVERITY_RANK[existing.severity]) {
        byDisplayId.set(dupeKey, issue)
      }
    }

    return [...byDisplayId.values()]
  },
}

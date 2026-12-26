import type { ManifestDep } from "./manifests"

/**
 * Readers for the dependency files of ecosystems that need no graph: one file in,
 * a flat list out. Each takes the text and the name it is reported under.
 */

type Read = (text: string, manifest: string) => ManifestDep[]

/** `[[package]]` tables of uv.lock, pdm.lock, poetry.lock and pylock.toml. */
const pythonLock: Read = (text, manifest) => {
  const out: ManifestDep[] = []
  for (const block of text.split(/^\[\[packages?\]\][ \t]*$/m).slice(1)) {
    const head = block.split(/^\[/m)[0]
    const name = /^name\s*=\s*"([^"]+)"/m.exec(head)?.[1], version = /^version\s*=\s*"([^"]+)"/m.exec(head)?.[1]
    // The project itself and its workspace members are not installed from PyPI.
    if (!name || !version || /^source\s*=\s*\{\s*(?:editable|virtual|directory|path)\b/m.test(head)) continue
    out.push({ ecosystem: "PyPI", name: name.toLowerCase(), version, manifest, direct: false })
  }
  return out
}

/** `"phoenix": {:hex, :phoenix, "1.7.0", ...` */
const mixLock: Read = (text, manifest) =>
  [...text.matchAll(/^\s*"[^"]+":\s*\{:hex,\s*:"?([\w.-]+)"?,\s*"([^"]+)"/gm)].map((m) => ({ ecosystem: "Hex", name: m[1], version: m[2], manifest, direct: false }))

/** pubspec.lock: two-space package keys, their fields four spaces deep. */
const pubLock: Read = (text, manifest) => {
  const out: ManifestDep[] = []
  for (const m of text.matchAll(/^ {2}([\w]+):\r?\n((?: {4}.*(?:\r?\n|$))+)/gm)) {
    const field = (k: string) => new RegExp(`^ {4}${k}:\\s*"?([^"\\r\\n]+)"?`, "m").exec(m[2])?.[1].trim()
    const version = field("version"), kind = field("dependency") ?? ""
    if (field("source") !== "hosted" || !version) continue
    out.push({ ecosystem: "Pub", name: m[1], version, manifest, direct: kind.startsWith("direct"), ...(kind === "direct dev" ? { dev: true } : {}) })
  }
  return out
}

/** Swift's Package.resolved, both layouts. OSV names a Swift package by its address without the scheme. */
const swiftResolved: Read = (text, manifest) => {
  try {
    const json = JSON.parse(text) as { pins?: SwiftPin[]; object?: { pins?: SwiftPin[] } }
    return (json.pins ?? json.object?.pins ?? []).flatMap((p) => {
      const url = p.location ?? p.repositoryURL, version = p.state?.version
      return url && version ? [{ ecosystem: "SwiftURL" as const, name: url.replace(/^\w+:\/\//, "").replace(/\.git$/, ""), version, manifest, direct: false }] : []
    })
  } catch { return [] }
}
interface SwiftPin { location?: string; repositoryURL?: string; state?: { version?: string | null } }

/** `"name": ["name@1.2.3", ...` in the packages of bun.lock. */
const bunLock: Read = (text, manifest) =>
  [...text.matchAll(/^\s+"[^"]+":\s*\["((?:@[^/"]+\/)?[^@"/]+)@(\d+\.\d+\.\d+[^"]*)"/gm)].map((m) => ({ ecosystem: "npm", name: m[1], version: m[2], manifest, direct: false }))

/** NuGet's packages.lock.json: target framework → package → what was resolved. */
const nugetLock: Read = (text, manifest) => {
  try {
    const json = JSON.parse(text) as { dependencies?: Record<string, Record<string, { type?: string; resolved?: string }>> }
    return Object.values(json.dependencies ?? {}).flatMap((group) => Object.entries(group).flatMap(([name, v]) =>
      v?.resolved ? [{ ecosystem: "NuGet" as const, name, version: v.resolved, manifest, direct: v.type === "Direct" }] : []))
  } catch { return [] }
}

/** `<package id="X" version="1.2.3">` and `<PackageReference Include="X" Version="1.2.3">`, the version also as a child. */
const nugetProject: Read = (text, manifest) => {
  const out: ManifestDep[] = [], xml = text.replace(/<!--[\s\S]*?-->/g, "")
  for (const m of xml.matchAll(/<(?:package|PackageReference|PackageVersion|GlobalPackageReference)\s([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:PackageReference|PackageVersion|GlobalPackageReference)>|>)/g)) {
    const attr = (k: string) => new RegExp(`\\b${k}\\s*=\\s*"([^"]+)"`, "i").exec(m[1])?.[1]
    const name = attr("id") ?? attr("Include") ?? attr("Update"), version = attr("version") ?? attr("VersionOverride") ?? /<Version>\s*([^<]+?)\s*<\/Version>/i.exec(m[2] ?? "")?.[1]
    // `[1.2.3]` is a pin; ranges and `$(Property)` say nothing certain.
    const exact = version && /^\[?(\d+(?:\.\d+)+(?:-[\w.-]+)?)\]?$/.exec(version)?.[1]
    if (!name || !exact) continue
    out.push({ ecosystem: "NuGet", name, version: exact, manifest, direct: true, ...(/PrivateAssets\s*=\s*"all"/i.test(m[1]) || /<PrivateAssets>\s*all\s*</i.test(m[2] ?? "") ? { dev: true } : {}) })
  }
  return out
}

/** `group:artifact:1.2.3=compileClasspath,runtimeClasspath` */
const gradleLock: Read = (text, manifest) =>
  [...text.matchAll(/^([\w.-]+:[\w.-]+):([\w.+-]+)=(.*)$/gm)].map((m) => ({ ecosystem: "Maven", name: m[1], version: m[2], manifest, direct: false, ...(m[3] && m[3].split(",").every((c) => /test/i.test(c)) ? { dev: true } : {}) }))

/** Dependencies with their version written in the call: `implementation("group:artifact:1.2.3")`. */
const gradleBuild: Read = (text, manifest) => {
  const code = text.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "")
  return [...code.matchAll(/\b(\w*(?:implementation|api|compileOnly|runtimeOnly|compile|kapt|ksp|classpath|annotationProcessor))\b\s*\(?\s*(?:platform\s*\(\s*)?["']([\w.-]+:[\w.-]+):(\d[\w.-]*)(?:@\w+)?["']/gi)]
    .filter((m) => !/^(?:kapt|ksp|classpath|annotationProcessor)$/i.test(m[1]))
    .map((m) => ({ ecosystem: "Maven", name: m[2], version: m[3], manifest, direct: true, ...(/test/i.test(m[1]) ? { dev: true } : {}) }))
}

/** By the name of the file. */
export function readerFor(path: string): Read | undefined {
  const base = path.slice(path.lastIndexOf("/") + 1)
  switch (base) {
    case "uv.lock": case "pdm.lock": case "pylock.toml": return pythonLock
    case "mix.lock": return mixLock
    case "pubspec.lock": return pubLock
    case "Package.resolved": return swiftResolved
    case "bun.lock": return bunLock
    case "packages.lock.json": return nugetLock
    case "packages.config": case "Directory.Packages.props": return nugetProject
    case "gradle.lockfile": return gradleLock
    case "build.gradle": case "build.gradle.kts": return gradleBuild
  }
  return /\.(?:cs|fs|vb)proj$/.test(base) ? nugetProject : undefined
}

// ---------------------------------------------------------------------------
// Maven
// ---------------------------------------------------------------------------

interface Pom { path: string; own: string; props: Map<string, string>; parent?: string }

function readPom(path: string, text: string): Pom {
  const xml = text.replace(/<!--[\s\S]*?-->/g, "")
  const props = new Map<string, string>()
  for (const block of xml.matchAll(/<properties>([\s\S]*?)<\/properties>/g))
    for (const m of block[1].matchAll(/<([\w.-]+)>\s*([^<]*?)\s*<\/\1>/g)) if (!props.has(m[1])) props.set(m[1], m[2])
  const parentBlock = /<parent>([\s\S]*?)<\/parent>/.exec(xml)?.[1]
  const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ""
  let parent: string | undefined
  if (parentBlock) {
    const rel = /<relativePath>\s*([^<]*?)\s*<\/relativePath>/.exec(parentBlock)?.[1] ?? "../pom.xml"
    const parts = dir ? dir.split("/") : []
    for (const p of (rel.endsWith(".xml") ? rel : `${rel}/pom.xml`).split("/")) { if (p === "..") parts.pop(); else if (p && p !== ".") parts.push(p) }
    parent = parts.join("/")
  }
  // Plugins run at build time and their dependencies are not the project's.
  return { path, props, parent, own: xml.replace(/<build>[\s\S]*?<\/build>|<reporting>[\s\S]*?<\/reporting>|<exclusions>[\s\S]*?<\/exclusions>/g, "") }
}

/** Dependencies of all pom.xml files whose version is written there or in a property of the file or its parents. */
export function readPoms(files: Map<string, string>): ManifestDep[] {
  const poms = new Map([...files].map(([path, text]) => [path, readPom(path, text)]))
  const out: ManifestDep[] = []
  for (const pom of poms.values()) {
    const chain: Pom[] = []
    for (let p: Pom | undefined = pom; p && chain.length < 8 && !chain.includes(p); p = p.parent !== undefined ? poms.get(p.parent) : undefined) chain.push(p)
    const value = (s: string, depth = 0): string | undefined => {
      const m = /^\$\{([\w.-]+)\}$/.exec(s)
      if (!m) return /^\[?\d[\w.+-]*\]?$/.test(s) ? s.replace(/[[\]]/g, "") : undefined
      const next = depth < 5 ? chain.find((p) => p.props.has(m[1]))?.props.get(m[1]) : undefined
      return next === undefined ? undefined : value(next, depth + 1)
    }
    for (const m of pom.own.matchAll(/<dependency>([\s\S]*?)<\/dependency>/g)) {
      const field = (k: string) => new RegExp(`<${k}>\\s*([^<]*?)\\s*</${k}>`).exec(m[1])?.[1]
      const group = field("groupId"), artifact = field("artifactId"), raw = field("version"), version = raw && value(raw)
      if (!group || !artifact || !version || /\$\{/.test(group + artifact) || field("scope") === "import") continue
      out.push({ ecosystem: "Maven", name: `${group}:${artifact}`, version, manifest: pom.path, direct: true, ...(field("scope") === "test" ? { dev: true } : {}) })
    }
  }
  return out
}

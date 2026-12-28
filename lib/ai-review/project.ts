import { lstat, readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import type { ReviewFinding } from "./prompt"

/**
 * What the reviewing model may see of a checkout: a list of source files, a
 * literal search and a bounded read. Symbolic links are never followed, files
 * that hold credentials are left out, and all text passes through `mask`.
 */
export interface Project {
  files: string[]
  read(file: string, from?: number, to?: number): Promise<string>
  grep(text: string, folder?: string): Promise<string>
  /** Code around every step of the finding, and the first lines of the README. */
  around(f: ReviewFinding): Promise<{ code: string; about: string }>
}

const SKIP = /^(?:\.git|node_modules|vendor|dist|build|\.next|__pycache__|venv|\.venv)$/
const CODE = /\.(?:[cm]?[jt]sx?|vue|svelte|py|php|phtml|twig|html?|ya?ml|toml|json|md|rst|txt|conf|ini|htaccess|inc|module|tpl|jinja2?)$|(?:^|\/)(?:Dockerfile|nginx[^/]*)$/i
const MAX_ENTRIES = 60_000
const MAX_FILE = 1_000_000
const MAX_CACHE = 48 * 1024 * 1024

const cut = (l: string, n = 260) => (l.length > n ? l.slice(0, n) + " …" : l)
const whole = (v: unknown) => (Number.isFinite(Number(v)) ? Math.trunc(Number(v)) : 0)

export async function openProject(root: string, mask: (text: string) => string, isSecretFile: (file: string) => boolean): Promise<Project> {
  const files: string[] = []
  let visited = 0
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 24) return
    for (const e of await readdir(join(root, dir), { withFileTypes: true })) {
      if (++visited > MAX_ENTRIES) return
      if (SKIP.test(e.name)) continue
      const rel = dir ? `${dir}/${e.name}` : e.name
      if (e.isDirectory()) await walk(rel, depth + 1)
      else if (e.isFile() && CODE.test(rel) && !/\.min\.js$/.test(rel) && !isSecretFile(rel)) files.push(rel)
    }
  }
  await walk("", 0)
  const known = new Set(files)
  const cache = new Map<string, string>()
  let held = 0
  const text = async (file: string): Promise<string> => {
    const hit = cache.get(file)
    if (hit !== undefined) return hit
    let body = ""
    try { if ((await lstat(join(root, file))).size <= MAX_FILE) body = mask(await readFile(join(root, file), "utf8")) } catch { /* unreadable: empty */ }
    if (held + body.length > MAX_CACHE) { cache.clear(); held = 0 }
    cache.set(file, body); held += body.length
    return body
  }

  const read = async (file: string, from?: number, to?: number) => {
    if (!known.has(file)) return `no such file: ${cut(file, 120)}`
    const lines = (await text(file)).split(/\r?\n/)
    const a = Math.max(1, whole(from) || 1)
    const b = Math.min(lines.length, whole(to) || a + 120, a + 220)
    return `${file} (${lines.length} lines)\n` + lines.slice(a - 1, b).map((l, i) => `${a + i}: ${cut(l)}`).join("\n")
  }

  const grep = async (needle: string, folder = "") => {
    if (needle.length < 2) return "query too short"
    const low = needle.toLowerCase(), hits: string[] = []
    for (const f of files) {
      if (folder && !f.startsWith(folder)) continue
      const t = await text(f)
      if (!t.toLowerCase().includes(low)) continue
      let per = 0
      const lines = t.split(/\r?\n/)
      for (let i = 0; i < lines.length && per < 6; i++) if (lines[i].toLowerCase().includes(low)) { hits.push(`${f}:${i + 1}: ${cut(lines[i].trim(), 200)}`); per++ }
      if (hits.length >= 50) break
    }
    return hits.length ? hits.slice(0, 50).join("\n") : "nothing found"
  }

  const around = async (f: ReviewFinding) => {
    const at = /^(.*?):(\d+)/.exec(f.location)
    const steps = [...f.flow, ...(at ? [{ file: at[1], line: Number(at[2]) }] : [])]
    const byFile = new Map<string, [number, number][]>()
    for (const s of steps) if (s.file && s.line) byFile.set(s.file, [...(byFile.get(s.file) ?? []), [s.line - 25, s.line + 12]])
    let code = ""
    for (const [file, ranges] of byFile) {
      const joined: [number, number][] = []
      for (const [a, b] of ranges.sort((x, y) => x[0] - y[0])) { const p = joined.at(-1); if (p && a <= p[1] + 5) p[1] = Math.max(p[1], b); else joined.push([a, b]) }
      for (const [a, b] of joined.slice(0, 4)) if (code.length < 40_000) code += `\n--- ${await read(file, a, b)}\n`
    }
    const readme = files.find((x) => /^readme\.(md|rst|txt)$/i.test(x))
    const about = readme ? (await text(readme)).replace(/!?\[[^\]]*\]\([^)]*\)|<[^>]+>/g, "").replace(/\s+/g, " ").slice(0, 900) : ""
    return { code, about }
  }
  return { files, read, grep, around }
}

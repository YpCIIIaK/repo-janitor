#!/usr/bin/env node
/**
 * The deep engines on the labelled cases of other analysers.
 *
 *   node benchmark/external-cases.mjs --src <dir> [--fetch] [--core <core.js>] [--out now.json] [--against before.json] [--misses CWE-089]
 *
 * CodeQL marks the lines its queries must report (`// $ Alert`); Psalm lists PHP snippets that must and must
 * not be reported; Progpilot has a table of what each file of its suite holds. All three are MIT licensed. Nothing
 * of theirs is copied into this repository: `--fetch` clones the folders that are needed into <dir>.
 * The code is only read, never run.
 *
 * Their labels are not our goal. CodeQL also reports what we leave out on purpose (command-line arguments,
 * library parameters), and a case is a few lines where an app is a thousand files. What it is good for: seeing at
 * once what a change gains and loses (`--against`), and finding sinks nobody here has thought of (`--misses`).
 */
import { execFileSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { join, relative, resolve } from "node:path"

const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? undefined : process.argv[i + 1] }
const here = import.meta.dirname, src = resolve(arg("src") ?? "external-cases")

const SOURCES = {
  codeql: ["https://github.com/github/codeql", ["/javascript/ql/test/query-tests/Security/", "/python/ql/test/query-tests/Security/", "/python/ql/test/experimental/query-tests/Security/"]],
  psalm: ["https://github.com/vimeo/psalm", ["/tests/TaintTest.php"]],
  progpilot: ["https://github.com/designsecurity/progpilot", ["/projects/tests/"]],
}
if (process.argv.includes("--fetch")) for (const [name, [url, folders]] of Object.entries(SOURCES)) {
  const to = join(src, name)
  if (existsSync(to)) continue
  execFileSync("git", ["clone", "-q", "--depth", "1", "--filter=blob:none", "--no-checkout", url, to], { stdio: "inherit" })
  execFileSync("git", ["-C", to, "sparse-checkout", "set", "--no-cone", ...folders], { stdio: "inherit" })
  execFileSync("git", ["-C", to, "checkout", "-q"], { stdio: "inherit" })
}

const core = await import(resolve(arg("core") ?? join(here, "../packages/core/dist/index.js")))
const engine = (id) => core.addonScanners.find((s) => s.id === id)
const context = (files) => ({ files: [...files.keys()], readFile: async (f) => files.get(f) ?? null, fileSize: async (f) => files.get(f)?.length ?? null, exists: async (f) => files.has(f), log() {} })
const shown = (issues) => issues.filter((i) => i.confidence !== "low")

/** Every case: { set, group, name, want: number of labels, shown, low, extra }. */
const cases = []

// ---- CodeQL: one project per folder, a label on a line
const CLASSES = { js: /^CWE-(?:022|078|079|089|094|502|601|611|643|918)$/, py: /^CWE-(?:022|074|078|079|089|090|094|502|601|611|643|918|943)/ }
const CODE = /\.(?:js|jsx|ts|tsx|mjs|cjs|vue|html|ejs|hbs|py|json)$/
const walk = (d) => readdirSync(d).flatMap((n) => { const p = join(d, n); return statSync(p).isDirectory() ? walk(p) : [p] })
// The engines skip folders and files called "test" and "example".
const neutral = (path) => path.replace(/tests?/gi, "t").replace(/examples?/gi, "e").replace(/node_modules/g, "nm")
for (const [lang, folder] of [["js", SOURCES.codeql[1][0]], ["py", SOURCES.codeql[1][1]], ["py", SOURCES.codeql[1][2]]]) {
  const base = join(src, "codeql", folder)
  if (!existsSync(base)) continue
  for (const cwe of readdirSync(base).filter((d) => CLASSES[lang].test(d))) {
    const top = join(base, cwe), isDir = (n) => statSync(join(top, n)).isDirectory(), names = readdirSync(top)
    for (const [name, paths] of [[".", names.filter((n) => !isDir(n)).map((n) => join(top, n))], ...names.filter(isDir).map((n) => [n, walk(join(top, n))])]) {
      const files = new Map(), labels = []
      for (const path of paths.filter((p) => CODE.test(p))) {
        const file = neutral(relative(join(top, name), path))
        files.set(file, readFileSync(path, "utf8").split("\n").map((line, i) => {
          const m = /(?:\/\/|#|<!--|\/\*|\{\s*\/\*)\s*\$\s*(.*)$/.exec(line)
          if (m && /(?:^|\s)Alert\b/.test(m[1].replace(/(?:MISSING|SPURIOUS):.*$/, ""))) labels.push({ file, line: i + 1, text: line.trim().slice(0, 160) })
          // Their notes are not part of the program.
          return m ? line.slice(0, m.index) : line.replace(/(^|\s)(?:\/\/|#)\s*(?:OK|BAD|NOT OK|GOOD|safe|unsafe)\b.*$/i, "$1")
        }).join("\n"))
      }
      if (!files.size) continue
      const found = await engine(`${lang}-taint`).run(context(files))
      const near = (issue, l) => [issue.location, ...(issue.flow ?? []).map((s) => `${s.file}:${s.line}`)].some((at) => { const m = /^(.*):(\d+)$/.exec(at ?? ""); return m && m[1] === l.file && Math.abs(Number(m[2]) - l.line) <= 1 })
      for (const l of labels) {
        const hits = found.filter((i) => near(i, l))
        cases.push({ set: `codeql ${lang}`, group: cwe, name: `${cwe}/${name}/${l.file}:${l.line}`, text: l.text, want: true, got: shown(hits).length ? "shown" : hits.length ? "low" : "" })
      }
      for (const i of shown(found)) if (!labels.some((l) => near(i, l))) cases.push({ set: `codeql ${lang}`, group: cwe, name: `${cwe}/${name}/${i.location}`, text: i.rule, want: false, got: "shown" })
    }
  }
}

// ---- Psalm and Progpilot: one file per case
const snippets = []
const psalm = join(src, "psalm/tests/TaintTest.php")
if (existsSync(psalm)) {
  const { Engine } = createRequire(join(here, "../packages/core/package.json"))("php-parser")
  const str = (n) => n?.kind === "string" || n?.kind === "nowdoc" ? n.value : n?.kind === "encapsed" && n.value.every((v) => v.kind === "string") ? n.value.map((v) => v.value).join("") : undefined
  const visit = (n, f) => { if (!n || typeof n !== "object") return; if (Array.isArray(n)) return n.forEach((x) => visit(x, f)); f(n); for (const k in n) if (k !== "loc") visit(n[k], f) }
  const tree = new Engine({ parser: { php8: true, suppressErrors: true }, ast: { withPositions: true } }).parseCode(readFileSync(psalm, "utf8"), "TaintTest.php")
  visit(tree, (m) => {
    const list = m.kind === "method" ? String(m.name?.name ?? m.name) : ""
    if (!/^provider(?:Valid|Invalid)CodeParse$/.test(list)) return
    visit(m.body, (n) => {
      if (n.kind !== "entry" || !str(n.key) || n.value?.kind !== "array") return
      const get = (k, i) => str((n.value.items.find((x) => x?.key && str(x.key) === k) ?? n.value.items[i])?.value)
      const code = get("code", 0)
      // Their annotations name sources and sinks of their own.
      if (!code?.includes("<?php") || /@psalm-(?:taint|flow|assert)/.test(code)) return
      snippets.push({ set: "psalm", group: list.includes("Invalid") ? (get("error_message", 1) ?? "?").split(" ")[0] : "fine", name: str(n.key), code, want: list.includes("Invalid") })
    })
  })
}
const table = join(src, "progpilot/projects/tests/testvulntestsuite.php")
if (existsSync(table)) for (const m of readFileSync(table, "utf8").matchAll(/"\.\/(tests\/vulntestsuite\/[^"]+)",\s*(\[\]|\[\s*\[[\s\S]*?\]\s*\])/g)) {
  const path = join(src, "progpilot/projects/tests", m[1]), kinds = [...m[2].matchAll(/"([a-z_ ]+)"\s*\]/g)].map((x) => x[1])
  if (existsSync(path)) snippets.push({ set: "progpilot", group: kinds[0] ?? "fine", name: m[1].split("/").pop(), code: readFileSync(path, "utf8"), want: kinds.length > 0 })
}
for (const { code, ...c } of snippets) {
  const found = await engine("php-taint").run(context(new Map([["app/a.php", code]])))
  cases.push({ ...c, text: code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, " ").slice(0, 300), got: shown(found).length ? "shown" : found.length ? "low" : "" })
}

// ---- What came out
for (const set of new Set(cases.map((c) => c.set))) {
  const bad = cases.filter((c) => c.set === set && c.want), fine = cases.filter((c) => c.set === set && !c.want), count = (l, g) => l.filter((c) => c.got === g).length
  console.log(`${set}: ${bad.length} labelled, ${count(bad, "shown")} shown, ${count(bad, "low")} low | ${count(fine, "shown")} shown where nothing is labelled`)
  const groups = Map.groupBy(bad, (c) => c.group)
  for (const [g, l] of [...groups].sort((a, b) => b[1].length - a[1].length).filter(([, l]) => l.length > 4)) console.log(`  ${g.padEnd(44)} ${count(l, "shown")}/${l.length}`)
}
if (arg("misses")) for (const c of cases) if (c.want && c.got !== "shown" && c.group.includes(arg("misses"))) console.log(`- ${c.name}\n    ${c.text}`)
if (arg("against")) {
  const key = (c) => `${c.set} ${c.name} ${c.text}`, before = new Map(JSON.parse(readFileSync(arg("against"), "utf8")).map((c) => [key(c), c])), now = new Map(cases.map((c) => [key(c), c]))
  for (const k of new Set([...before.keys(), ...now.keys()])) {
    const [a, b] = [before.get(k)?.got === "shown", now.get(k)?.got === "shown"], c = now.get(k) ?? before.get(k)
    if (a !== b) console.log(`${b === c.want ? "better" : "worse "} ${b ? "+" : "-"} ${c.set} ${c.name}`)
  }
}
if (arg("out")) writeFileSync(arg("out"), JSON.stringify(cases))

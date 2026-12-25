#!/usr/bin/env node
/**
 * Save a long corpus scan while it runs, so a lost machine costs minutes, not the whole scan.
 *
 *   node benchmark/checkpoint.mjs save <names.json>      pack finished, not yet saved repos and push them
 *   node benchmark/checkpoint.mjs restore                unpack every saved part into this checkout
 *
 * `archive.mjs` sorts the whole corpus into chunks, so adding repos rewrites every chunk. Here parts are
 * only ever added: part-000.tar.gz, part-001.tar.gz… on the `bench-checkpoint` branch of the private data
 * repo. Once the scan is complete, `archive.mjs pack && push` stores it properly and the branch can go.
 */
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const here = resolve(process.env.BENCH_DIR || dirname(fileURLToPath(import.meta.url)))
const REMOTE = process.env.BENCH_DATA_REMOTE || "https://github.com/YpCIIIaK/repo-janitor-data"
const BRANCH = "bench-checkpoint"
/** A repo's files: the result is written last, so a repo with a result is complete. */
export const filesOf = (n) => [`.results/${n}.json`, `.results/${n}.report.json`, `.history/${n}.json`, `.inventory/${n}.json`, `.gitlog/${n}.json.gz`]

/** Finished repos not in any saved part; a result younger than a minute may still have files on the way. */
export function pending(names, saved, dir, now = Date.now()) {
  const have = new Set(saved)
  return names.filter((n) => {
    const f = join(dir, `.results/${n}.json`)
    return !have.has(n) && existsSync(f) && now - statSync(f).mtimeMs > 60_000
  })
}

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 2 ** 28, ...opts })
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ").slice(0, 200)} failed:\n${r.stderr}`)
  return r.stdout
}

/** The branch in a directory of its own; a new orphan branch when the remote has none. */
function checkout() {
  const dir = mkdtempSync(join(tmpdir(), "bench-checkpoint-"))
  // Half a gigabyte or more each time: left behind, a long scan's saves fill the disk.
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }))
  const exists = spawnSync("git", ["ls-remote", "--exit-code", "--heads", REMOTE, BRANCH]).status === 0
  if (exists) sh("git", ["clone", "--quiet", "--depth", "1", "--branch", BRANCH, REMOTE, dir])
  else {
    sh("git", ["init", "--quiet", "-b", BRANCH, dir])
    sh("git", ["-C", dir, "remote", "add", "origin", REMOTE])
  }
  return dir
}

const partsIn = (dir) => readdirSync(dir).filter((f) => /^part-\d+\.json$/.test(f)).sort()

function save(namesFile) {
  const dir = checkout()
  const parts = partsIn(dir)
  const saved = parts.flatMap((f) => JSON.parse(readFileSync(join(dir, f), "utf8")))
  const todo = pending(JSON.parse(readFileSync(namesFile, "utf8")), saved, here)
  if (!todo.length) return console.log(`nothing new: ${saved.length} repos saved`)
  const id = `part-${String(parts.length).padStart(3, "0")}`
  const list = join(dir, ".git", "files.txt")
  writeFileSync(list, todo.flatMap(filesOf).filter((f) => existsSync(join(here, f))).join("\n") + "\n")
  sh("tar", ["-czf", join(dir, `${id}.tar.gz`), "-C", here, "-T", list])
  writeFileSync(join(dir, `${id}.json`), JSON.stringify(todo) + "\n")
  sh("git", ["-C", dir, "add", `${id}.tar.gz`, `${id}.json`])
  sh("git", ["-C", dir, "commit", "--quiet", "-m", `checkpoint: ${saved.length + todo.length} repos`])
  sh("git", ["-C", dir, "push", "--quiet", "origin", `HEAD:${BRANCH}`])
  console.log(`saved ${todo.length} repos (${(statSync(join(dir, `${id}.tar.gz`)).size / 1e6).toFixed(1)} MB), ${saved.length + todo.length} in all`)
}

function restore() {
  const dir = checkout()
  mkdirSync(join(here, ".results"), { recursive: true })
  for (const f of partsIn(dir)) sh("tar", ["-xzf", join(dir, f.replace(/json$/, "tar.gz")), "-C", here])
  console.log(`restored ${partsIn(dir).length} parts`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , cmd, arg] = process.argv
  if (cmd === "save" && arg) save(arg)
  else if (cmd === "restore") restore()
  else { console.error("usage: checkpoint.mjs save <names.json> | restore"); process.exit(1) }
}

import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { filesOf, pending } from "./checkpoint.mjs"

test("pending: finished, unsaved repos, and none whose files may still be on the way", () => {
  const dir = mkdtempSync(join(tmpdir(), "checkpoint-"))
  mkdirSync(join(dir, ".results"))
  const old = new Date(Date.now() - 300_000)
  for (const n of ["done", "saved", "fresh"]) {
    writeFileSync(join(dir, filesOf(n)[0]), "{}")
    if (n !== "fresh") utimesSync(join(dir, filesOf(n)[0]), old, old)
  }
  assert.deepEqual(pending(["done", "saved", "fresh", "not-scanned"], ["saved"], dir), ["done"])
})

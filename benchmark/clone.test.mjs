import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { cloneUpTo } from "./clone.mjs"

test("a clone over the limit is refused and leaves nothing behind", async () => {
  const root = mkdtempSync(join(tmpdir(), "clone-"))
  try {
    const src = join(root, "src"), git = (...a) => execFileSync("git", ["-C", src, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { stdio: "ignore" })
    execFileSync("git", ["init", "--quiet", src])
    writeFileSync(join(src, "a.bin"), randomBytes(3 * 1048576))
    git("add", "a.bin"); git("commit", "-qm", "a")
    const small = await cloneUpTo(`file://${src}`, join(root, "ok"), 10, 20)
    assert.equal(small.status, 0); assert.equal(small.tooLarge, false); assert.ok(existsSync(join(root, "ok/.git")))
    const big = await cloneUpTo(`file://${src}`, join(root, "big"), 1, 20)
    assert.equal(big.tooLarge, true); assert.ok(!existsSync(join(root, "big")))
    const none = await cloneUpTo(`file://${root}/none`, join(root, "x"), 1, 20)
    assert.notEqual(none.status, 0); assert.equal(none.tooLarge, false)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

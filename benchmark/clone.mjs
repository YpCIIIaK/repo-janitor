import { setInterval, clearInterval } from "node:timers"
import { spawn } from "node:child_process"
import { readdirSync, rmSync, statSync } from "node:fs"
import { join } from "node:path"

/** Megabytes of object data in a clone, finished or still coming in. */
export function objectsMb(dir) {
  let bytes = 0
  try { for (const f of readdirSync(join(dir, ".git/objects/pack"))) try { bytes += statSync(join(dir, ".git/objects/pack", f)).size } catch { /* renamed meanwhile */ } } catch { /* not there yet */ }
  return bytes / 1048576
}

/**
 * `git clone --no-checkout` that gives up as soon as more than `maxMb` have arrived: a repository that will be
 * refused for its size must not hold a worker and the network for its whole download.
 */
export function cloneUpTo(url, dir, maxMb, every = 2000) {
  return new Promise((resolve) => {
    const p = spawn("git", ["-c", "core.longpaths=true", "clone", "--quiet", "--no-checkout", url, dir], { stdio: ["ignore", "ignore", "pipe"] })
    let stderr = "", mb = 0
    const timer = setInterval(() => {
      // The largest size seen counts: a stopped git removes its directory, and the next look would find nothing.
      mb = Math.max(mb, objectsMb(dir))
      if (mb > maxMb) p.kill("SIGTERM")
    }, every)
    const done = (status, error) => {
      clearInterval(timer)
      if (status === 0) mb = Math.max(mb, objectsMb(dir))
      const tooLarge = mb > maxMb
      if (tooLarge) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
      resolve({ status, stderr: error ?? stderr, tooLarge, mb: Math.round(mb) })
    }
    p.stderr.on("data", (d) => (stderr = (stderr + d).slice(-4000)))
    p.on("error", (e) => done(-1, e.message))
    p.on("close", (status) => done(status))
  })
}

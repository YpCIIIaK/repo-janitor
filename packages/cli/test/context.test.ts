import { describe, it, expect } from "vitest"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, unlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { SimpleGit } from "simple-git"
import { blameReader, buildScanContext, getRepoMetadata, parseBlame, probePublishedUrl } from "../src/context"
import type { SafeResponse } from "../src/safe-network"

describe("probePublishedUrl", () => {
  function requester(statuses: number[]) {
    const calls: Array<"GET" | "HEAD" | "POST"> = []
    const request = async (url: string, options: { method?: "GET" | "HEAD" | "POST" } = {}) => {
      calls.push(options.method ?? "GET")
      const status = statuses.shift()
      if (status === undefined) throw new Error("unexpected request")
      return { status, url, text: "" } satisfies SafeResponse
    }
    return { calls, request }
  }

  it.each([404, 410])("confirms a HEAD %i with the GET a browser uses", async (headStatus) => {
    const fake = requester([headStatus, 200])
    const result = await probePublishedUrl("https://github.com/acme/widget", fake.request)

    expect(fake.calls).toEqual(["HEAD", "GET"])
    expect(result.status).toBe(200)
  })

  it("keeps a genuinely missing link dead when GET confirms the 404", async () => {
    const fake = requester([404, 404])
    const result = await probePublishedUrl("https://github.com/acme/missing", fake.request)

    expect(fake.calls).toEqual(["HEAD", "GET"])
    expect(result.status).toBe(404)
  })

  it("does not spend a GET on a successful HEAD", async () => {
    const fake = requester([200])
    const result = await probePublishedUrl("https://github.com/acme/widget", fake.request)

    expect(fake.calls).toEqual(["HEAD"])
    expect(result.status).toBe(200)
  })
})

/**
 * Build a fake SimpleGit exposing only the methods getRepoMetadata calls.
 * Each can be overridden to simulate remotes, branches, HEAD or failures.
 */
function fakeGit(over: {
  remotes?: { name: string; refs: { fetch?: string; push?: string } }[]
  branch?: string
  head?: string
  throwOn?: "getRemotes"
}): SimpleGit {
  return {
    getRemotes: async () => {
      if (over.throwOn === "getRemotes") throw new Error("not a git repo")
      return over.remotes ?? []
    },
    branch: async () => ({ current: over.branch ?? "" }),
    revparse: async () => over.head ?? "",
  } as unknown as SimpleGit
}

describe("getRepoMetadata", () => {
  it("parses an https GitHub remote into owner/name", async () => {
    const git = fakeGit({
      remotes: [{ name: "origin", refs: { fetch: "https://github.com/acme/widget.git" } }],
      branch: "main",
      head: "abc123\n",
    })
    const meta = await getRepoMetadata(git, "/tmp/widget")
    expect(meta.owner).toBe("acme")
    expect(meta.name).toBe("widget")
    expect(meta.defaultBranch).toBe("main")
    expect(meta.commit).toBe("abc123")
  })

  it("parses an SSH (git@) remote", async () => {
    const git = fakeGit({
      remotes: [{ name: "origin", refs: { push: "git@github.com:acme/widget.git" } }],
      branch: "develop",
    })
    const meta = await getRepoMetadata(git, "/tmp/x")
    expect(meta.owner).toBe("acme")
    expect(meta.name).toBe("widget")
    expect(meta.defaultBranch).toBe("develop")
  })

  it("strips a trailing .git and handles remotes without it", async () => {
    const git = fakeGit({
      remotes: [{ name: "origin", refs: { fetch: "https://gitlab.com/group/proj" } }],
    })
    const meta = await getRepoMetadata(git, "/tmp/x")
    expect(meta.owner).toBe("group")
    expect(meta.name).toBe("proj")
  })

  it("falls back to the folder name under 'local' when there is no remote", async () => {
    const git = fakeGit({ remotes: [], branch: "trunk" })
    const meta = await getRepoMetadata(git, "/home/me/cool-project")
    expect(meta.owner).toBe("local")
    expect(meta.name).toBe("cool-project")
    expect(meta.defaultBranch).toBe("trunk")
  })

  it("degrades to a usable identity when git is unavailable", async () => {
    const git = fakeGit({ throwOn: "getRemotes" })
    const meta = await getRepoMetadata(git, "/home/me/proj")
    expect(meta.owner).toBe("local")
    expect(meta.name).toBe("proj")
    expect(meta.defaultBranch).toBe("main")
    expect(meta.commit).toBeUndefined()
  })

  it("defaults the branch to main when current branch is empty", async () => {
    const git = fakeGit({
      remotes: [{ name: "origin", refs: { fetch: "https://github.com/a/b.git" } }],
      branch: "",
    })
    const meta = await getRepoMetadata(git, "/tmp/b")
    expect(meta.defaultBranch).toBe("main")
  })
})

/**
 * Exercises the REAL git adapter (not a fake) against a throwaway repo, so a
 * regression like "simple-git has no .blame()" — which silently made every age 0
 * — is caught. Creates a repo with a back-dated commit and asserts the computed
 * age matches.
 */
describe("buildScanContext git.blameAgeDays (real git)", () => {
  function makeRepo(): string {
    const dir = mkdtempSync(join(tmpdir(), "rar-blame-"))
    const run = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: dir,
        stdio: "ignore",
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      })
    run("init", "-q")
    run("config", "user.email", "test@example.com")
    run("config", "user.name", "Test")
    run("config", "commit.gpgsign", "false")
    return dir
  }

  function commitFileAt(dir: string, name: string, body: string, isoDate: string) {
    writeFileSync(join(dir, name), body)
    execFileSync("git", ["add", name], { cwd: dir, stdio: "ignore" })
    execFileSync("git", ["commit", "-q", "-m", `add ${name}`], {
      cwd: dir,
      stdio: "ignore",
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: isoDate,
        GIT_COMMITTER_DATE: isoDate,
      },
    })
  }

  it("returns the real committed-line age in days", async () => {
    const dir = makeRepo()
    try {
      // Commit a file dated 400 days ago.
      const days = 400
      const when = new Date(Date.now() - days * 86400_000).toISOString()
      commitFileAt(dir, "a.txt", "hello\nworld\n", when)

      const ctx = await buildScanContext(dir)
      const age = await ctx.git.blameAgeDays("a.txt", 1)

      // Allow a couple days of slack for date rounding / test-clock drift.
      expect(age).toBeGreaterThanOrEqual(days - 2)
      expect(age).toBeLessThanOrEqual(days + 2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("returns 0 for a line that isn't committed / file missing", async () => {
    const dir = makeRepo()
    try {
      commitFileAt(dir, "a.txt", "one\n", new Date().toISOString())
      const ctx = await buildScanContext(dir)
      // Line beyond the file and a non-existent file both degrade to 0, not throw.
      expect(await ctx.git.blameAgeDays("a.txt", 999)).toBe(0)
      expect(await ctx.git.blameAgeDays("nope.txt", 1)).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

/**
 * Exercises the REAL git history adapter: commit a file, then delete it in a
 * later commit, and assert `historyAdditions` still surfaces the line introduced
 * by the first commit (the basis for finding secrets removed from the tree).
 */
describe("buildScanContext git.historyAdditions (real git)", () => {
  function makeRepo(): string {
    const dir = mkdtempSync(join(tmpdir(), "rar-hist-"))
    const run = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: dir,
        stdio: "ignore",
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      })
    run("init", "-q")
    run("config", "user.email", "test@example.com")
    run("config", "user.name", "Test")
    run("config", "commit.gpgsign", "false")
    return dir
  }

  const commit = (dir: string, msg: string) =>
    execFileSync("git", ["commit", "-q", "-m", msg], { cwd: dir, stdio: "ignore" })
  const add = (dir: string, name: string) =>
    execFileSync("git", ["add", "-A", name], { cwd: dir, stdio: "ignore" })

  it("surfaces a line introduced by a past commit even after the file is deleted", async () => {
    const dir = makeRepo()
    try {
      const secret = 'const k = "AKIAIOSFODNN7EXAMPLE"'
      writeFileSync(join(dir, "seed.ts"), `${secret}\n`)
      add(dir, "seed.ts")
      commit(dir, "add seed")

      // Delete the file in a later commit — gone from the working tree.
      unlinkSync(join(dir, "seed.ts"))
      add(dir, "seed.ts")
      commit(dir, "remove seed")

      const ctx = await buildScanContext(dir)
      const additions = ctx.git.historyAdditions
        ? await ctx.git.historyAdditions({ maxCommits: 50 })
        : []

      const hit = additions.find((a) => a.text.includes("AKIAIOSFODNN7EXAMPLE"))
      expect(hit).toBeDefined()
      expect(hit!.file).toBe("seed.ts")
      expect(hit!.commit).toMatch(/^[0-9a-f]{7,}$/)
      expect(hit!.date).toBeGreaterThan(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("streams a history with a huge one-line file instead of buffering it", async () => {
    // NewPipeExtractor's multi-megabyte JSON mocks made the buffered `git log -p`
    // exceed V8's string limit and crash the scan.
    const dir = makeRepo()
    try {
      writeFileSync(join(dir, "mock.json"), `${"x".repeat(3 * 1024 * 1024)}\n`)
      writeFileSync(join(dir, "seed.ts"), 'const k = "AKIAIOSFODNN7EXAMPLE"\n')
      add(dir, ".")
      commit(dir, "fixtures")

      const ctx = await buildScanContext(dir)
      const additions = ctx.git.historyAdditions ? await ctx.git.historyAdditions({ maxCommits: 5 }) : []
      expect(additions.some((a) => a.text.includes("AKIAIOSFODNN7EXAMPLE"))).toBe(true)
      expect(additions.every((a) => a.text.length <= 4000)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("returns [] for a non-git directory (degrades, never throws)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rar-nogit-"))
    try {
      const ctx = await buildScanContext(dir)
      const additions = ctx.git.historyAdditions
        ? await ctx.git.historyAdditions()
        : []
      expect(additions).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("buildScanContext file collection", () => {
  it("uses a stable path order for capped scanners", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rar-order-"))
    try {
      mkdirSync(join(dir, "a"))
      writeFileSync(join(dir, "z.ts"), "export const z = 1")
      writeFileSync(join(dir, "a", "b.ts"), "export const b = 1")
      writeFileSync(join(dir, "A.ts"), "export const a = 1")
      for (let i = 0; i < 3; i++) {
        expect((await buildScanContext(dir)).files).toEqual(["A.ts", "a/b.ts", "z.ts"])
      }
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
  it("does not scan this tool's own state directory", async () => {
    // CI scored this repository 83 instead of 93 on a "high-entropy secret"
    // that was a watch-subscription id our own test run had written to
    // .repo-anti-rot/ minutes earlier. A tool that reports its own runtime
    // output as a finding in the project it is scanning is measuring itself.
    const dir = mkdtempSync(join(tmpdir(), "rar-state-"))
    try {
      mkdirSync(join(dir, ".repo-anti-rot", "shared"), { recursive: true })
      writeFileSync(join(dir, ".repo-anti-rot", "watch-subscriptions.json"), "{}")
      writeFileSync(join(dir, ".repo-anti-rot", "shared", "abc.json"), "{}")
      writeFileSync(join(dir, "src.ts"), "export const x = 1\n")
      // The CONFIG file has no trailing slash and is committed source: it must
      // stay visible, or per-project configuration stops being scannable.
      writeFileSync(join(dir, ".repo-anti-rot.json"), "{}")

      const ctx = await buildScanContext(dir)
      const files = ctx.files.map((f) => f.replace(/\\/g, "/"))

      expect(files.some((f) => f.startsWith(".repo-anti-rot/"))).toBe(false)
      expect(files).toContain("src.ts")
      expect(files).toContain(".repo-anti-rot.json")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("line ages", () => {
  const A = "a".repeat(40), B = "b".repeat(40), DAY = 86_400_000
  const porcelain = (rows: [string, number, number?][]) => rows.map(([sha, line, time]) => `${sha} 1 ${line} 1\n${time ? `author x\ncommitter-time ${time}\nfilename f\n` : ""}\tcommitter-time 1`).join("\n")

  it("a commit's details follow only its first line", () => {
    expect([...parseBlame(porcelain([[A, 3, 100], [B, 5, 200], [A, 9]]))]).toEqual([[3, 100_000], [5, 200_000], [9, 100_000]])
  })

  it("lines asked for together take one call per file, and are remembered", async () => {
    const calls: [string, number[]][] = []
    const age = blameReader(async (file, lines) => { calls.push([file, lines]); return porcelain(lines.map((n) => [String(n % 10).repeat(40), n, 10 * 86_400])) }, () => 30 * DAY)
    expect(await Promise.all([age("a", 1), age("b", 2), age("a", 3), age("a", 1)])).toEqual([20, 20, 20, 20])
    expect(calls).toEqual([["a", [1, 3]], ["b", [2]]])
    await age("a", 3)
    expect(calls.length).toBe(2)
  })

  it("one line git cannot answer for does not cost the others their age", async () => {
    const age = blameReader(async (_, lines) => { if (lines.includes(99)) throw new Error("file has only 5 lines"); return porcelain(lines.map((n) => [A, n, 10 * 86_400])) }, () => 30 * DAY)
    expect(await Promise.all([age("a", 1), age("a", 99), age("a", 2)])).toEqual([20, 0, 20])
  })

  it("reads added lines from the history past a line of megabytes", async () => {
    const root = mkdtempSync(join(tmpdir(), "history-"))
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: root })
    try {
      git("init", "-q")
      writeFileSync(join(root, "a.js"), `first = "é"\n${"x".repeat(3_000_000)}\nlast = 2\n`)
      git("add", "a.js"); git("commit", "-qm", "one")
      writeFileSync(join(root, "a.js"), "+++ plus\nno newline")
      git("commit", "-qam", "two")
      const ctx = await buildScanContext(root)
      const texts = (await ctx.git.historyAdditions!({ maxCommits: 10 })).map((x) => x.text)
      expect(texts).toEqual(["no newline", 'first = "é"', "last = 2"])
      expect(await ctx.git.blameAgeDays("a.js", 2)).toBe(0)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})

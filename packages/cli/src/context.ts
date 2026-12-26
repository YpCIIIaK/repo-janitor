import { promises as fs } from "fs";
import { osvScannerPackages } from "./osv-scanner";
import { spawn } from "child_process";
import { glob } from "tinyglobby";
import { simpleGit, type SimpleGit } from "simple-git";
import { runScan, loadConfig } from "@repo-anti-rot/core";
import type {
  ScanContext,
  ScanReport,
  ScanProgress,
  HistoryAddition,
  Scanner,
} from "@repo-anti-rot/core";
import { basename, join, relative, isAbsolute, resolve } from "path";
import { safeRequest } from "./safe-network";

/**
 * Node implementation of the engine's `ScanContext` (tinyglobby + simple-git +
 * fetch). Lives here, not in the bin, so both the CLI and the GitHub Action build
 * the exact same context. Keep all IO in this file.
 */

export interface RepoMetadata {
  owner: string;
  name: string;
  defaultBranch: string;
  /** HEAD commit SHA at scan time (undefined if not a git repo) — for permalinks. */
  commit?: string;
}

type UrlRequest = typeof safeRequest;

/**
 * Check a human-facing URL without trusting a HEAD-only 404/410.
 *
 * GitHub and a number of CDN/WAF frontends do not always route HEAD exactly as
 * they route the GET a browser performs.  Treating that HEAD response as proof
 * made working repository, issue and documentation links appear dead.  A GET is
 * therefore the confirmation request for both unsupported HEAD responses and
 * the two statuses the scanner can report as a dead link.
 */
export async function probePublishedUrl(
  url: string,
  request: UrlRequest = safeRequest,
): Promise<{ status: number; url?: string }> {
  let res = await request(url, { method: "HEAD" });
  if ([404, 405, 410, 501].includes(res.status)) {
    res = await request(url);
  }
  return { status: res.status, url: res.url };
}

export async function getRepoMetadata(git: SimpleGit, root: string): Promise<RepoMetadata> {
  // Local-repo fallback: derive a readable name from the folder rather than
  // "unknown-repo", so scanning a repo without a GitHub remote still reads well.
  const folderName = basename(root) || "local-repo";

  // Best-effort current branch (works for any git repo, even with no remote).
  const currentBranch = async (): Promise<string> => {
    try {
      const branch = await git.branch();
      return branch.current || "main";
    } catch {
      return "main";
    }
  };

  // Best-effort HEAD commit SHA — used to build frozen GitHub permalinks.
  const headSha = async (): Promise<string | undefined> => {
    try {
      const sha = await git.revparse(["HEAD"]);
      return sha.trim() || undefined;
    } catch {
      return undefined;
    }
  };

  try {
    const remotes = await git.getRemotes(true);
    const origin = remotes.find(r => r.name === 'origin');
    const remoteUrl = origin?.refs?.push || origin?.refs?.fetch;

    if (remoteUrl) {
      // git@github.com:owner/repo.git  OR  https://host/owner/repo.git
      const match =
        remoteUrl.match(/git@[^:]+:([^/]+)\/([^/]+?)(?:\.git)?$/) ||
        remoteUrl.match(/[^/]+:\/\/[^/]+\/([^/]+)\/([^/]+?)(?:\.git)?$/);
      if (match) {
        const [, owner, name] = match;
        return { owner, name, defaultBranch: await currentBranch(), commit: await headSha() };
      }
    }

    // Git repo but no parseable remote → use the folder name under a "local" owner.
    return { owner: "local", name: folderName, defaultBranch: await currentBranch(), commit: await headSha() };
  } catch {
    // Not a git repo (or git unavailable) → still produce a usable identity.
    return { owner: "local", name: folderName, defaultBranch: "main" };
  }
}

/**
 * Run git and hand each stdout line to `onLine` as it arrives; return false to
 * stop early (the process is killed). Lines longer than MAX_BUFFERED are
 * dropped rather than accumulated, so no single string can grow without bound.
 */
function streamLines(cwd: string, args: string[], wanted: (first: number) => boolean, onLine: (line: string) => boolean): Promise<void> {
  // Longer than any line the callers keep, whatever its characters take in bytes.
  const MAX_LINE_BYTES = 1 << 14;
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd, stdio: ["ignore", "pipe", "ignore"] });
    let pending: Buffer | null = null;
    let skipping = false;
    let stopped = false;
    // Work on bytes: a minified bundle in the history is one line of megabytes,
    // and most lines of a patch are never looked at.
    child.stdout.on("data", (chunk: Buffer) => {
      if (stopped) return;
      let from = 0;
      for (;;) {
        const end = chunk.indexOf(10, from);
        if (end < 0) break;
        if (skipping) {
          skipping = false; // tail of an over-long line
        } else {
          const line: Buffer = pending ? Buffer.concat([pending, chunk.subarray(from, end)]) : chunk.subarray(from, end);
          if (line.length <= MAX_LINE_BYTES && (!line.length || wanted(line[0])) && !onLine(line.toString("utf8"))) {
            stopped = true;
            child.kill();
            return;
          }
        }
        pending = null;
        from = end + 1;
      }
      if (skipping || from >= chunk.length) return;
      const rest = chunk.subarray(from);
      const kept: Buffer = pending ? Buffer.concat([pending, rest]) : Buffer.from(rest);
      pending = kept.length > MAX_LINE_BYTES || !wanted(kept[0]) ? null : kept;
      skipping = pending === null;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (!stopped && pending && !skipping) onLine(pending.toString("utf8"));
      if (code !== 0 && !stopped) reject(new Error(`git ${args[0]} exited with ${code}`));
      else resolve();
    });
  });
}

/**
 * Files whose past nobody searches: other people's code, build output, pictures.
 * One blog kept its bundles in git and had six gigabytes of patches in a hundred
 * commits, which also used up the line limit before its own code was reached.
 */
const NOT_IN_HISTORY = [
  "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "composer.lock", "Cargo.lock", "poetry.lock", "go.sum",
  "*.min.js", "*.min.mjs", "*.min.cjs", "*.min.css", "*.map", "*.svg", "*.css", "*.pdf", "*.woff*", "*.ttf", "*.eot",
  "*.png", "*.jpg", "*.jpeg", "*.gif", "*.webp", "*.ico", "vendor/**", "node_modules/**", ".yarn/**",
];

/** Ages from `git blame --porcelain`: the commit's details follow only its first line. */
export function parseBlame(out: string): Map<number, number> {
  const times = new Map<string, number>(), lines: [number, string][] = [];
  let sha = "";
  for (const l of out.split("\n")) {
    const head = /^([0-9a-f]{40,64}) \d+ (\d+)/.exec(l);
    if (head) { sha = head[1]; lines.push([Number(head[2]), sha]); continue; }
    if (l.startsWith("committer-time ")) times.set(sha, parseInt(l.slice(15), 10) * 1000);
  }
  return new Map(lines.flatMap(([n, s]) => (times.has(s) ? [[n, times.get(s)!] as [number, number]] : [])));
}

/**
 * Line ages, asked for one at a time and answered per file: everything requested
 * in the same turn goes to one `git blame`, a few files at once. A repository
 * with ten thousand TODOs used to start ten thousand processes, one by one.
 */
export function blameReader(blame: (file: string, lines: number[]) => Promise<string>, now = Date.now) {
  const MAX_RANGES = 200, AT_ONCE = 4;
  type Ask = { line: number; done: (age: number) => void };
  const known = new Map<string, Promise<number>>();
  const asked = new Map<string, Ask[]>();
  const queue: [string, Ask[]][] = [];
  let running = 0, scheduled = false;
  const age = (at: number | undefined) => (at === undefined ? 0 : Math.max(0, Math.floor((now() - at) / 86_400_000)));
  const answer = async (file: string, asks: Ask[]) => {
    try {
      const ages = parseBlame(await blame(file, [...new Set(asks.map((a) => a.line))]));
      for (const a of asks) a.done(age(ages.get(a.line)));
    } catch {
      // One line past the end fails the whole call: ask again one by one.
      // A single line that fails is uncommitted, or git is not there: unknown age.
      if (asks.length === 1) return asks[0].done(0);
      for (const a of asks) await answer(file, [a]);
    }
  };
  const next = () => {
    while (running < AT_ONCE && queue.length) {
      const [file, asks] = queue.shift()!;
      running++;
      void answer(file, asks).finally(() => { running--; next(); });
    }
  };
  return (file: string, line: number): Promise<number> => {
    const key = `${file}\0${line}`;
    const hit = known.get(key);
    if (hit) return hit;
    const promise = new Promise<number>((done) => {
      const l = asked.get(file);
      if (l) l.push({ line, done });
      else asked.set(file, [{ line, done }]);
    });
    known.set(key, promise);
    if (!scheduled) {
      scheduled = true;
      setImmediate(() => {
        scheduled = false;
        for (const [f, l] of asked) for (let i = 0; i < l.length; i += MAX_RANGES) queue.push([f, l.slice(i, i + MAX_RANGES)]);
        asked.clear();
        next();
      });
    }
    return promise;
  };
}

const LOCKFILE = /(?:^|[\\/])(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|composer\.lock|packages\.lock\.json|Package\.resolved|[\w.-]+\.lock)$/;

export async function buildScanContext(root: string): Promise<ScanContext> {
  const git = simpleGit(root);

  // Get repository metadata
  const repo = await getRepoMetadata(git, root);
  let history: "shallow" | "available" | "unavailable" = "unavailable";
  try { history = (await git.revparse(["--is-shallow-repository"])).trim() === "true" ? "shallow" : "available"; } catch { /* not a git repository */ }

  // Per-project config (.repo-anti-rot.json) — defaults when absent/invalid.
  let realRoot: Promise<string> | undefined;
  const readRel = async (relPath: string): Promise<string | null> => {
    try {
      const base = await (realRoot ??= fs.realpath(root));
      const file = await fs.realpath(resolve(root, relPath));
      const rel = relative(base, file);
      if (!rel || rel === ".." || rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(rel)) return null;
      const info = await fs.stat(file);
      // The lockfile of a large monorepo is bigger than any source worth reading.
      if (!info.isFile() || info.size > (LOCKFILE.test(relPath) ? 32 : 2) * 1024 * 1024) return null;
      return await fs.readFile(file, "utf-8");
    } catch {
      return null;
    }
  };
  const config = await loadConfig(readRel, (msg) => console.warn(`[repo-anti-rot] ${msg}`));

  // Get list of files (excluding node_modules, .git, etc. plus user ignore globs)
  const files = await glob([
    "**/*",
    "!**/node_modules/**",
    "!**/.git/**",
    "!**/dist/**",
    "!**/build/**",
    "!**/coverage/**",
    "!**/.next/**",
    // This tool's own state directory: saved reports, share snapshots, watch
    // subscriptions. It is runtime output, not source, and reading it produces
    // findings about ourselves — CI scored this repository 83 instead of 93 on
    // a "high-entropy secret" that was a subscription id written by our own
    // test run minutes earlier. The config FILE (.repo-anti-rot.json, no
    // trailing slash) is deliberately still scanned; it is committed source.
    "!**/.repo-anti-rot/**",
    "!**/*.log"
  ], {
    cwd: root,
    dot: true,
    onlyFiles: true,
    followSymbolicLinks: false,
    ignore: config.ignore,
  });

  return {
    root,
    history,
    repo,
    config,
    // Filesystem enumeration completes in different orders across OSes/runs.
    // Stable ordering keeps capped scanners and duplicate identities repeatable.
    files: files.sort(),
    readFile: readRel,
    fileExists: async (relPath: string): Promise<boolean> => {
      // Validate the real target/boundary first, then check spelling explicitly:
      // Windows can read README_zh_cn.md when only README_zh_CN.md exists.
      if (await readRel(relPath) === null) return false;
      const parts = relPath.replace(/\\/g, "/").split("/");
      if (parts.some(part => !part || part === "." || part === "..")) return false;
      let dir = root;
      try {
        for (const part of parts) {
          if (!(await fs.readdir(dir)).includes(part)) return false;
          dir = join(dir, part);
        }
        return true;
      } catch { return false; }
    },
    fileSize: async (relPath: string): Promise<number | null> => {
      try {
        const stat = await fs.stat(join(root, relPath));
        return stat.isFile() ? stat.size : null;
      } catch {
        return null;
      }
    },
    git: {
      // simple-git has no `.blame()` helper, so drive porcelain blame through `raw`.
      // The `-L a,b` ranges limit it to the lines we care about; `--` keeps paths
      // that look like options unambiguous.
      blameAgeDays: blameReader((relPath, lines) =>
        git.raw(["blame", "--porcelain", ...lines.flatMap((n) => ["-L", `${n},${n}`]), "--", relPath])),
      listBranches: async (): Promise<{ name: string; lastCommit: string; behind: number; ageDays: number }[]> => {
        try {
          const branches = await git.branch(['--all', '--no-color']);
          const remoteBranches = branches.all
            .filter(branch => branch.startsWith('remotes/origin/') && !branch.includes('HEAD'))
            .map(branch => branch.replace('remotes/origin/', ''));

          const result = [];
          for (const branchName of remoteBranches) {
            try {
              // Last commit hash + timestamp on this branch → ageDays since inactivity
              const logResult = await git.log([branchName, '-1', '--format=%H,%ct']);
              const logLines = (logResult as unknown as { all?: string[] }).all || [];
              if (logLines.length === 0) {
                result.push({ name: branchName, lastCommit: "unknown", behind: 0, ageDays: 0 });
                continue;
              }

              const [hash, timestampStr] = logLines[0].split(',');
              const timestamp = parseInt(timestampStr, 10) * 1000;
              const ageDays = Math.max(0, Math.floor((Date.now() - timestamp) / (1000 * 60 * 60 * 24)));

              // Commits this branch is behind the default branch (0 if up to date / unknown)
              let behind = 0;
              try {
                const count = await git.raw([
                  'rev-list',
                  '--count',
                  `${branchName}..origin/${repo.defaultBranch}`,
                ]);
                behind = Math.max(0, parseInt(count.trim(), 10) || 0);
              } catch {
                // default branch ref may be missing locally — leave behind = 0
              }

              result.push({ name: branchName, lastCommit: hash, behind, ageDays });
            } catch {
              result.push({ name: branchName, lastCommit: "unknown", behind: 0, ageDays: 0 });
            }
          }
          return result;
        } catch {
          return [];
        }
      },
      historyAdditions: async (opts?: { maxCommits?: number }): Promise<HistoryAddition[]> => {
        const maxCommits = opts?.maxCommits ?? 1000;
        // Safety caps so a giant repo can't exhaust memory/time.
        const MAX_LINES = 100_000; // total additions returned
        const MAX_LINE_LEN = 4000; // skip minified/blob lines
        try {
          // `-U0` drops diff context so only true additions appear; the custom
          // --format emits ONLY a parseable header (sha + author epoch) per
          // commit, so commit messages can't leak in as fake "+ " lines.
          // Streamed, not buffered: `git log -p` over 1000 commits of a repo with
          // large fixtures (NewPipeExtractor's JSON mocks) exceeds V8's maximum
          // string length and used to crash the whole scan.
          const additions: HistoryAddition[] = [];
          let commit = "";
          let date = 0;
          let file: string | null = null;
          await streamLines(
            root,
            [
              "-c", "core.quotePath=false",
              "log",
              "--no-merges",
              "-U0",
              "-n", String(maxCommits),
              "--format=%x01%h%x02%at",
              "-p",
              "--", ".", ...NOT_IN_HISTORY.map((g) => `:(exclude,icase,glob)**/${g}`),
            ],
            // Headers (\x01, "diff --git") and added lines.
            (first) => first === 1 || first === 43 || first === 100,
            (line) => {
              if (line.startsWith("\x01")) {
                const [sha, at] = line.slice(1).split("\x02");
                commit = sha ?? "";
                date = (parseInt(at ?? "0", 10) || 0) * 1000;
                file = null;
                return true;
              }
              if (line.startsWith("diff --git")) {
                file = null;
                return true;
              }
              if (line.startsWith("+++ ")) {
                const path = line.slice(4).trim();
                file = path === "/dev/null" ? null : path.replace(/^b\//, "");
                return true;
              }
              // An added line (but not the `+++` file header).
              if (line.startsWith("+") && !line.startsWith("+++") && file && commit) {
                const text = line.slice(1);
                if (text.length <= MAX_LINE_LEN) {
                  additions.push({ commit, date, file, text });
                  if (additions.length >= MAX_LINES) return false;
                }
              }
              return true;
            },
          );
          return additions;
        } catch {
          // not a git repo / git unavailable → secrets scanner stays working-tree only
          return [];
        }
      },
      activity: async () => {
        try {
          // %ae is only a grouping key; it is reduced to counts by the summary and
          // never reaches the report.
          const out = await git.raw(['log', '--no-merges', '--since=1.year', '--format=%ae%x02%ct']);
          const commits = out
            .split('\n')
            .filter(Boolean)
            .map((line) => {
              const [author, ct] = line.split('\x02');
              return { author: (author ?? '').toLowerCase(), at: (parseInt(ct ?? '0', 10) || 0) * 1000 };
            });
          const last = (await git.raw(['log', '-1', '--format=%ct'])).trim();
          return { commits, lastCommitAt: last ? parseInt(last, 10) * 1000 : null };
        } catch {
          return { commits: [], lastCommitAt: null };
        }
      },
      fileOwnership: async (): Promise<Record<string, { authors: number; ageDays: number }>> => {
        try {
          // One pass over history. \x01 marks a commit header, \x02 splits
          // author|timestamp — control chars so author names can't collide with
          // the delimiter. core.quotePath=false keeps unicode paths readable.
          const out = await git.raw([
            '-c', 'core.quotePath=false',
            'log', '--no-merges', '--format=%x01%an%x02%ct', '--name-only',
          ]);

          const acc = new Map<string, { authors: Set<string>; last: number }>();
          let author = '';
          let ts = 0;
          for (const line of out.split('\n')) {
            if (line.startsWith('\x01')) {
              const [an, ct] = line.slice(1).split('\x02');
              author = an ?? '';
              ts = (parseInt(ct ?? '0', 10) || 0) * 1000;
            } else {
              const file = line.trim();
              if (!file) continue;
              let entry = acc.get(file);
              if (!entry) {
                entry = { authors: new Set<string>(), last: 0 };
                acc.set(file, entry);
              }
              entry.authors.add(author);
              if (ts > entry.last) entry.last = ts;
            }
          }

          const now = Date.now();
          const result: Record<string, { authors: number; ageDays: number }> = {};
          for (const [file, entry] of acc) {
            result[file] = {
              authors: entry.authors.size,
              ageDays: Math.max(0, Math.floor((now - entry.last) / (1000 * 60 * 60 * 24))),
            };
          }
          return result;
        } catch {
          return {};
        }
      },
    },
    fetchJson: async (url: string): Promise<unknown | null> => {
      try {
        const res = await safeRequest(url);
        if (res.status < 200 || res.status >= 300) return null;
        return JSON.parse(res.text);
      } catch {
        // offline / network error → caller degrades to offline mode
        return null;
      }
    },
    postJson: async (url: string, body: unknown): Promise<unknown | null> => {
      try {
        const res = await safeRequest(url, { method: "POST", body: JSON.stringify(body) });
        if (res.status < 200 || res.status >= 300) return null;
        return JSON.parse(res.text);
      } catch {
        // offline / network error → caller degrades to offline mode
        return null;
      }
    },
    headUrl: async (url: string): Promise<{ status: number; url?: string } | null> => {
      // A per-request timeout matters more here than anywhere else: a link
      // scanner without one hangs the whole scan on the first unresponsive host.
      try {
        return await probePublishedUrl(url);
      } catch {
        // DNS failure, refused connection, or the timeout above. Reported as
        // "unreachable", which the scanner treats differently from a 404.
        return null;
      }
    },
    log: (msg: string) => {
      // stderr: leftover-debug treats console.log as a leftover, and CLI
      // diagnostics belong on stderr next to --progress anyway.
      console.error(`[repo-anti-rot] ${msg}`);
    }
  };
}

export { checkOsvScanner } from "./osv-scanner";
export { selectScanners } from "@repo-anti-rot/core";

/** Scan a single repository path and return its validated report. */
export async function scanRepo(
  root: string,
  onProgress?: (p: ScanProgress) => void,
  scanners?: Scanner[],
  options: { osvScanner?: string; adapt?: (ctx: ScanContext) => void } = {},
): Promise<ScanReport> {
  const ctx = await buildScanContext(root);
  options.adapt?.(ctx);
  if (options.osvScanner) {
    const bin = options.osvScanner;
    ctx.externalPackages = () => osvScannerPackages(bin, root, ctx.log);
  }
  // Reproducible runs (the scanner benchmark): no registry, OSV or link checks,
  // so results depend only on the checked-out tree.
  if (process.env.REPO_ANTI_ROT_OFFLINE === "1") {
    delete ctx.fetchJson;
    delete ctx.postJson;
    delete ctx.headUrl;
    delete ctx.externalPackages;
  }
  return runScan(ctx, scanners, onProgress);
}

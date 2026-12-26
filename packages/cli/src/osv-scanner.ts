import { spawn } from "node:child_process";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";

/**
 * Optional adapter for Google's OSV-Scanner (https://github.com/google/osv-scanner,
 * Apache-2.0). It resolves dependencies of dependencies for manifests without a
 * lockfile and reads formats we do not. Only its package list is used: advisories,
 * severity and wording stay the same as for everything else.
 *
 * The program is never bundled, downloaded or looked for on its own: it runs only
 * when the user names it. Its code analysis is switched off because for some
 * languages it builds the project, which would run code of the scanned repository.
 */

export interface ExternalPackage { ecosystem: string; name: string; version: string; manifest: string; dev?: boolean; resolved?: boolean }

const TIMEOUT_MS = 5 * 60_000;

function run(bin: string, args: string[], cwd: string, timeout: number): Promise<{ code: number | null; err: string; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, stdio: ["ignore", "pipe", "pipe"], timeout });
    let err = "", out = "";
    child.stdout.on("data", (d: Buffer) => { if (out.length < 20_000) out += d.toString("utf8"); });
    child.stderr.on("data", (d: Buffer) => { if (err.length < 20_000) err += d.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, err, out }));
  });
}

/** Throws with a message for the user when the program cannot be started. */
export async function checkOsvScanner(bin: string): Promise<string> {
  try {
    const { code, out, err } = await run(bin, ["--version"], tmpdir(), 20_000);
    const version = /osv-scanner version:?\s*v?(\d+)(\.[\w.-]+)?/i.exec(out + err);
    if (code !== 0 || !version) throw new Error("it did not report an osv-scanner version");
    if (Number(version[1]) < 2) throw new Error("version 2 or later is needed");
    return version[1] + (version[2] ?? "");
  } catch (e) {
    throw new Error(`Cannot run OSV-Scanner ("${bin}"): ${(e as Error).message}. Install it from https://google.github.io/osv-scanner/ or drop the option.`);
  }
}

/** The packages in a JSON report made with --all-packages. */
export function readOsvReport(text: string, root: string): ExternalPackage[] {
  const json = JSON.parse(text) as { results?: { source?: { path?: string; type?: string }; packages?: { package?: { name?: string; version?: string; ecosystem?: string }; dependency_groups?: string[] }[] }[] | null };
  const out: ExternalPackage[] = [];
  for (const result of json.results ?? []) {
    // Some versions print absolute paths without the leading slash.
    const raw = result.source?.path ?? "";
    const path = isAbsolute(raw) || !sep.startsWith("/") ? raw : sep + raw;
    const rel = relative(root, path);
    const manifest = !rel || rel.startsWith("..") || isAbsolute(rel) ? "." : rel.split(sep).join("/");
    // What is written in the file is a "lockfile" to it; what it worked out itself is not.
    const resolved = result.source?.type === "unknown";
    // The written version of `x>=1.2` is only the lowest allowed one, and pins we read ourselves.
    if (!resolved && result.source?.type && /requirements[^/]*\.txt$|(?:^|\/)requirements\/[^/]+\.txt$/i.test(manifest)) continue;
    for (const { package: p, dependency_groups: groups } of result.packages ?? []) {
      if (!p?.name || !p.version || !p.ecosystem) continue;
      const dev = !!groups?.length && groups.every((g) => /^(?:dev|develop|development|test|testing|tests|lint|docs?)$|test/i.test(g));
      out.push({ ecosystem: p.ecosystem, name: p.name, version: p.version, manifest, ...(dev ? { dev } : {}), resolved });
    }
  }
  // Both may be there for one package of one file: the resolved version is the one installed.
  const key = (p: ExternalPackage) => `${p.manifest}\0${p.ecosystem}\0${p.name.toLowerCase()}`;
  const known = new Set(out.filter((p) => p.resolved).map(key));
  return out.filter((p) => p.resolved || !known.has(key(p))).map(({ resolved, ...p }) => (resolved ? { ...p, resolved } : p));
}

/** All packages OSV-Scanner finds under `root`, or null (and a log line) when it fails. */
export async function osvScannerPackages(bin: string, root: string, log: (m: string) => void): Promise<ExternalPackage[] | null> {
  const dir = await mkdtemp(join(tmpdir(), "repo-anti-rot-osv-"));
  try {
    const file = join(dir, "report.json"), real = await realpath(root);
    // 0: nothing vulnerable, 1: something is; anything else may still have written a usable report.
    const { code, err } = await run(bin, ["scan", "source", "--recursive", "--all-packages", "--no-call-analysis=all", "--allow-no-lockfiles", "--format", "json", "--output-file", file, real], dir, TIMEOUT_MS);
    try {
      const packages = readOsvReport(await readFile(file, "utf8"), real);
      if (code !== 0 && code !== 1) log(`OSV-Scanner ended with ${code}; using the ${packages.length} package(s) it did report`);
      return packages;
    } catch {
      log(`OSV-Scanner gave no report (${code === null ? "stopped after the time limit" : `exit ${code}`}): ${err.trim().split("\n").at(-1)?.slice(0, 300) ?? ""}`);
      return null;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

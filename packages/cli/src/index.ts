#!/usr/bin/env node

import { Command } from "commander";
import { promises as fs } from "fs";
import {
  ALL_SCANNER_IDS,
  formatQuickWinsTerminal,
  parseOnlyOption,
  quickWins,
  renderReport,
  selectScanners,
  evaluateQualityGate,
  scanReportSchema,
} from "@repo-anti-rot/core";
import type { ScanReport, NewFindingThreshold } from "@repo-anti-rot/core";
import { join } from "path";
import { scanRepo } from "./context";
import { checkOsvScanner } from "./osv-scanner";
import { reportFileName } from "./naming";

// Injected at build time from package.json by tsup (see tsup.config.ts).
declare const __CLI_VERSION__: string;
const version = typeof __CLI_VERSION__ === "string" ? __CLI_VERSION__ : "0.0.0";

/** Render a report as the requested string format (json | terminal | md). */
function serializeReport(report: ScanReport, format: string): string {
  return renderReport(report, format);
}

/**
 * Discover immediate subdirectories of `dir` that are git repositories
 * (contain a `.git` entry). Returns them sorted by name.
 */
async function discoverRepos(dir: string): Promise<{ name: string; path: string }[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const repos: { name: string; path: string }[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const path = join(dir, entry.name);
    try {
      await fs.stat(join(path, ".git"));
      repos.push({ name: entry.name, path });
    } catch {
      // not a git repo, skip
    }
  }
  return repos.sort((a, b) => a.name.localeCompare(b.name));
}

function registerScan(program: Command) {
  program
    .command("scan")
    .description("Scan a single repository for health and decay metrics")
    // Positional path, because `repo-anti-rot scan .` is how everyone will type it
    // (and it's the first line of the README). Without this commander accepts the
    // argument and silently discards it, scanning the cwd instead — the worst
    // possible outcome for a tool whose whole output is about a specific repo.
    .argument("[path]", "Path to repository to scan", ".")
    .option("-p, --path <path>", "Path to repository to scan (same as the positional argument)")
    .option("-f, --format <format>", "Output format (json, terminal, md, sarif)", "terminal")
    .option("-o, --output <file>", "Output file path")
    .option("--progress", "Emit machine-readable progress events to stderr")
    .option(
      "--only <ids>",
      "Run only these scanners (comma-separated ids, e.g. secrets,ci-health)",
    )
    .option("--all", "Also list low-confidence findings (rules that are often wrong); they never affect the score")
    .option("--osv-scanner [path]", "Also use an installed OSV-Scanner (v2) to resolve more dependencies")
    .option("--fix", "After the scan, print the top quick-wins to fix first")
    .option("--baseline <file>", "Previous JSON report; gate only findings absent from this baseline")
    .option("--fail-on-new <severity>", "Exit 2 on new findings at this severity or higher (critical, warning, info, never)", "never")
    .option("--min-score <score>", "Exit 2 when the overall score is below this minimum (0–100)")
    .option("--fix-limit <n>", "How many quick-wins to list with --fix", (v) => parseInt(v, 10), 8)
    .action(async (pathArg: string, options) => {
      try {
        // `--path` wins when given explicitly, so existing scripts keep working.
        const root = await fs.realpath(options.path ?? pathArg);
        console.error(`Scanning repository at: ${root}`);
        if (!["critical", "warning", "info", "never"].includes(options.failOnNew)) throw new Error("Invalid --fail-on-new threshold");
        const minScore = options.minScore === undefined ? undefined : Number(options.minScore);
        if (minScore !== undefined && (!Number.isFinite(minScore) || minScore < 0 || minScore > 100)) throw new Error("--min-score must be between 0 and 100");
        const baseline = options.baseline ? scanReportSchema.parse(JSON.parse(await fs.readFile(options.baseline, "utf8"))) : undefined;

        const only = parseOnlyOption(options.only)
        const { scanners, unknown } = selectScanners(only)
        if (unknown.length > 0) {
          console.error(
            `Unknown scanner id(s): ${unknown.join(", ")}. Known: ${ALL_SCANNER_IDS.join(", ")}`,
          )
          process.exit(1)
        }
        if (scanners.length === 0) {
          console.error("No scanners selected. Pass valid ids to --only, or omit --only for all.")
          process.exit(1)
        }
        if (only) {
          console.error(`Running ${scanners.length} scanner(s): ${scanners.map((s) => s.id).join(", ")}`)
        }

        // With --progress, stream one NDJSON line per scanner to stderr so a parent
        // process (the dashboard's /api/scan) can render real progress.
        const onProgress = options.progress
          ? (p: { scanner?: string; completed: number; total: number }) =>
              process.stderr.write(`@@PROGRESS@@${JSON.stringify(p)}\n`)
          : undefined;

        const osvScanner = options.osvScanner === true ? "osv-scanner" : options.osvScanner;
        if (osvScanner) console.error(`Using OSV-Scanner ${await checkOsvScanner(osvScanner)}`);
        const scanned = await scanRepo(root, onProgress, only ? scanners : undefined, { osvScanner });
        // --all folds the low-confidence findings back into the list; the score
        // still comes from the confident ones.
        const report = options.all && scanned.lowConfidence?.length
          ? { ...scanned, issues: [...scanned.issues, ...scanned.lowConfidence], lowConfidence: undefined }
          : scanned;
        const output = serializeReport(report, options.format);

        if (options.output) {
          await fs.writeFile(options.output, output, "utf-8");
          console.error(`Results written to: ${options.output}`);
        } else {
          console.log(output);
        }

        if (options.fix) {
          const limit = Number.isFinite(options.fixLimit) && options.fixLimit > 0 ? options.fixLimit : 8;
          const wins = quickWins(report.issues, limit);
          console.error("\n" + formatQuickWinsTerminal(wins));
        }
        const gate = evaluateQualityGate(report, { baseline, failOnNew: options.failOnNew as NewFindingThreshold, minScore });
        if (!gate.passed) {
          console.error(`Quality gate failed: ${gate.blocking.length} new blocking finding(s)${gate.belowMinimum ? `; score ${report.score} below ${minScore}` : ""}${gate.incomplete ? "; one or more scanners failed" : ""}.`);
          process.exitCode = 2;
        }
      } catch (err) {
        console.error("Error during scan:", err);
        process.exit(1);
      }
    });
}

function registerBatch(program: Command) {
  program
    .command("batch")
    .description("Scan many repositories under a directory, one report per repo")
    .argument("<dir>", "Directory containing cloned repositories (each a subfolder)")
    .option("-f, --format <format>", "Report format (json, terminal, md, sarif)", "json")
    .option("-o, --out-dir <dir>", "Write one report file per repo into this directory")
    .option("-r, --repos <names>", "Only scan these subfolders (comma-separated)")
    .option("-l, --limit <n>", "Scan at most N repositories", (v) => parseInt(v, 10))
    .action(async (dir: string, options) => {
      try {
        const base = await fs.realpath(dir);
        let repos = await discoverRepos(base);

        if (options.repos) {
          const wanted = new Set(
            String(options.repos)
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean),
          );
          repos = repos.filter((r) => wanted.has(r.name));
        }

        if (Number.isFinite(options.limit) && options.limit > 0) {
          repos = repos.slice(0, options.limit);
        }

        if (repos.length === 0) {
          console.error(`No git repositories found to scan under: ${base}`);
          process.exit(1);
        }

        if (options.outDir) {
          await fs.mkdir(options.outDir, { recursive: true });
        }

        console.log(`Found ${repos.length} repositor${repos.length === 1 ? "y" : "ies"} to scan under ${base}\n`);

        const summary: { name: string; score: number | null; grade: string; issues: number; error?: string }[] = [];

        // Scan sequentially so progress is readable and memory stays flat.
        for (let i = 0; i < repos.length; i++) {
          const repo = repos[i];
          const prefix = `[${i + 1}/${repos.length}] ${repo.name}`;
          try {
            const report = await scanRepo(repo.path);
            const output = serializeReport(report, options.format);

            if (options.outDir) {
              const file = join(options.outDir, reportFileName(repo.name, options.format));
              await fs.writeFile(file, output, "utf-8");
              console.log(`${prefix} → ${report.grade} (${report.score}/100, ${report.issues.length} issues) → ${file}`);
            } else {
              console.log(`${prefix} → ${report.grade} (${report.score}/100, ${report.issues.length} issues)`);
            }

            summary.push({
              name: repo.name,
              score: report.score,
              grade: report.grade,
              issues: report.issues.length,
            });
          } catch (err) {
            // One bad repo must not abort the whole batch.
            console.error(`${prefix} → FAILED: ${String(err)}`);
            summary.push({ name: repo.name, score: null, grade: "-", issues: 0, error: String(err) });
          }
        }

        const ok = summary.filter((s) => s.score !== null);
        const failed = summary.filter((s) => s.score === null);
        console.log(`\nDone: ${ok.length} scanned, ${failed.length} failed.`);
        if (ok.length > 0) {
          const avg = Math.round(ok.reduce((sum, s) => sum + (s.score ?? 0), 0) / ok.length);
          console.log(`Average score: ${avg}/100`);
        }

        if (options.outDir) {
          const indexFile = join(options.outDir, "summary.json");
          await fs.writeFile(indexFile, JSON.stringify(summary, null, 2), "utf-8");
          console.log(`Summary written to: ${indexFile}`);
        }
      } catch (err) {
        console.error("Error during batch scan:", err);
        process.exit(1);
      }
    });
}

async function main() {
  const program = new Command();

  program
    .name("repo-janitor")
    .description("CLI for Repo Anti-Rot repository health scanning")
    .version(version);

  registerScan(program);
  registerBatch(program);

  program.parse();
}

main().catch(err => {
  console.error("Fatal error:", err);
  process.exit(1);
});

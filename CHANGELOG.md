# Changelog

Notable changes. Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added
- AI review of findings: a model reads the scanned commit and says which dangerous findings look real. Only with your own OpenRouter key, a confirmation every time and a spending limit the server keeps. `REPO_ANTI_ROT_AI_REVIEW=local` and `scripts/ai-review-local.mjs` review without OpenRouter.
- `vulnerable-deps`: lockfiles and pinned versions in every directory, not only the root; Maven, Gradle, NuGet, Hex, Pub, Swift, bun and uv.
- `--osv-scanner [path]` (CLI) and `osv-scanner` (Action): use an installed OSV-Scanner to resolve more dependencies.
- `/state`: vulnerable dependencies broken down by ecosystem.
- `/state`: 11 ecosystems instead of 6, every project of a repository, all repositories checked again on 2026-12-26.
- Benchmark: `BENCH_SHARD=k/n` to split rescans and OSV checks across parallel jobs; `BENCH_DATA_BRANCH` for staging archives.
- Local rescan dashboard (`pnpm local:rescan`).
- CONTRIBUTING, SECURITY, CODE_OF_CONDUCT and this changelog.

### Changed
- AI never runs by itself any more: not after a scan, a repeated scan or a scheduled one.
- Default AI model is DeepSeek V4.1 Flash; Settings shows the live price of a model and says when it no longer exists.
- Deep engines ask who starts a path: a folder or address typed whole by an administrator, or a server that answers only on this machine, is hidden by default; an administrator's id pasted into a path stays, one step lower. The finding says why.
- Deep engines no longer claim "high" confidence: on 250 hand-labelled findings it was right hardly more often than "medium" (19% and 14%).
- Deep engines follow checks a value passed on the way: the project's own validators, patterns kept in constants or other files, Laravel and Symfony form rules, upload type rules, same-host helpers, `event.origin`.
- Deep engines keep the fields of an object apart in more places: records in dicts and lists, nested writes, loops, tuples (Python), records under a computed key (JavaScript), helpers that read a key given by the call (PHP, Python, JavaScript).
- Deep engines read checks a project writes itself: a helper that gives the path back only from its own folder, a decorator, a loop over what is allowed, known field names, names quoted for SQL by hand, Joi schemas on a route, `regex:` rules that fix the site (Laravel). Python: functions that come by `import *`.
- Deep engines find a check for an administrator in other files: on the route that names the handler, where a router is mounted, in a parent class, in the page included at the top, and `requireAdmin()` inside the handler. A folder or an address called `admin` is not a check, and one open way in is enough to leave a finding as it was.
- Benchmark corpus: 10,000 distinct projects (10,007 pinned records), fully rescanned on the current scanners.
- Calibration: fewer false positives in `commented-code` and `insecure-sql-interpolated`.

### Fixed
- AI settings: five of the seven suggested models, the default among them, no longer existed on OpenRouter.
- Dashboard: "new" and "fixed" compared a scan with itself, because one scan was saved twice.
- Deep engines: a pattern full of backslashes could hang the upload check; one application took over 10 minutes, now 8 seconds.
- Deep engines, fewer false positives: `match` arms and CodeIgniter's `show_error()` in PHP, query values in Next.js and Fastify, shell commands reported as SQL.
- CLI: lockfiles over 2 MB were skipped without a word; the limit for them is now 32 MB.
- `vulnerable-deps`: scoped packages in some pnpm lockfiles were skipped; a range that also allows the fixed version is a note, not a finding; versions such as `1.55` no longer read as "no fix published"; indirect Go modules are not called direct.
- Java diagnostic-string SQL, prose/maths comment, read-only Docker socket and PHP provenance false positives/negatives.

### Security
- Upgraded next (16.4.6), zod (4.6), sharp, vite (7.3.8) and vitest to versions without known advisories.

## [1.0.0]

First tagged release: scanner core, CLI, GitHub Action and dashboard.

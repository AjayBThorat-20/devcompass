# DevCompass Architecture

This is internal/developer documentation: how the codebase is put together, how
data flows through a command, and where to look when adding or changing
behavior. For install/usage docs see [README.md](../README.md); for the dev
setup and PR process see [CONTRIBUTING.md](../CONTRIBUTING.md).

## Mental model

```
bin/devcompass.js  →  src/cli/commands/*.cmd.js  →  src/features/<name>/  →  src/core/  +  src/shared/
     (entry)              (commander wiring)          (business logic)        (engine)      (infra)
```

- **`bin/devcompass.js`** — the executable. Registers 30 top-level commands across 29 files in `src/cli/commands/`, invokes async commands via `program.parseAsync(process.argv)`, plus a special case: run with **no arguments** (or `--verbose` alone) and it invokes `require('../src/features/analyze').runAnalyze({ mode: 'default', zeroConfig: true, comprehensive: true, _entrypoint: 'cli' })` using the shared `ScanPlan`.
- **`src/cli/commands/*.cmd.js`** — thin commander.js wiring only. Each file exports `function registerXCommand(program) { ... }` (plus `scan.cmd.js` exporting `discover` and `scan`). Feature modules are `require`d *inside* the `.action()` handler (not at file top), keeping command registration cheap across all 30 commands.
- **`src/features/<name>/`** — one directory per feature (`analyze`, `container`, `doctor`, `ecosystems`, `monitor`, `preinstall`, `protect`, `reachability`, `release`, `setup`, `team`, `unused`, `mcp`, `fix`, `cve`, `history`, `graph`, `ai`, `config`, `backup`, `clean`, `security`, `quality`, `alerts`). A `.cmd.js` file only ever imports its feature's `index.js` (or `<name>.command.js`) — never reaches into another feature's internals directly.
- **`src/core/`** — the shared analysis engine: issue model, severity scoring,
  health score, ranking, risk classification. Feature-agnostic; features feed
  it data, it doesn't know about CLI commands.
- **`src/shared/`** — cross-cutting infrastructure used by everything:
  logging, error handling, caching, backups, encryption, the npm registry
  client, process/temp-file lifecycle management.
- **`src/dashboard/`** — a static HTML/CSS/JS app (D3-based) that the `graph`
  feature generates and writes to disk. Not a server — it's templated and
  inlined into one self-contained HTML file per run.

## Directory reference

```
bin/devcompass.js        CLI entrypoint, command registration, no-args→analyze shortcut

src/cli/commands/*.cmd.js   commander definitions, one file per top-level command

src/core/
  config/
    project-config.js      project-level config loader (devcompass.config.json), ignore filters
    org-policy.js          non-overridable org -> team -> project EffectivePolicy resolver, schema & waiver validation
    scan-options.js        tri-state CLI/SDK/MCP policy parity & required-check resolver
  discovery/
    index.js               read-only repository, lockfile conflict, framework, container & symlink discovery
    scan-plan.js           unified tri-state ScanPlan builder shared by bare CLI, scan, analyze, SDK & MCP
  graph/
    index.js               dependency graph loader (package-lock.json v2/v3 + workspaces, delegates yarn/pnpm/bun)
    lockfiles.js           zero-dependency parsers for yarn.lock, pnpm-lock.yaml, bun.lock
    workspaces.js          npm/yarn workspaces & pnpm-workspace.yaml member discovery
    why.js                 breadth-first dependency path tracer
  models/issue.model.js     canonical Issue class + factory/validator
  services/
    coverage.js            canonical versioned coverage contract shared across analyze, monitor, team, release & renderers
    baseline.js            differential triage baseline storage (.devcompass-baseline.json)
    incremental-cache.js   incremental dependency/source fingerprinting, lockfile diff & collector reuse
    policy-gate.js         CI policy evaluation (--fail-on, `--fail-on-license`, exit codes)
    issue-collector.js      merges/dedupes raw collector output into Issue[]
    issue-context.js        enriches issues with direct/devOnly/buildOnly/optional/unused scope, `why` chains & overrides
    health-calculator.js    HealthCalculator.calculate(issues) → asymptotic 0-10 score
    issue-ranker.js         priority scoring, top-N, grouping, safe/risky split
    risk-classifier.js      classifies a fix as safe/moderate/risky
    snapshot-manager.js     bridges core → features/history (the one core→feature dependency)
  formatters/console-formatter.js   shared chalk-based console rendering
  utils/
    severity.js             severity level constants + comparison helpers

src/index.js                public programmatic API entrypoint (exports analyze, discoverRepository, buildScanPlan, runDoctor, runSetup, evaluateHierarchicalPolicy, watchProject, checkWatch, runProtectedInstall, createTeamServer, createEvidenceBundle, verifyEvidenceBundle, replayEvidenceBundle, analyzeCrossLangReachability, etc.)
types/index.d.ts            TypeScript declarations for the public API
schema/                     JSON schemas: config-v1.json, analysis-result-v1.json

src/shared/
  utils/            http-client (built-in fetch), logger, backup-manager/-restorer,
                     devcompass-home (0700/0600 permissions), read-secret (--*-stdin/TTY),
                     encryption, output-manager, analysis-cache, ast-cache, file-cache,
                     rate-limiter, semver-validator, circuit-breaker, run-npm,
                     process-manager, constants, ...
  services/registry-client.js   npm registry HTTP client (LRU + disk cache, retry/backoff, supply-chain metadata)

src/features/<name>/
  index.js | <name>.command.js   the ONLY file a .cmd.js ever imports
  *.database.js                  better-sqlite3 schema + queries (singleton), where applicable
  *-loader.js / *-saver.js / *.service.js   business logic on top of the DB
  collectors/ | renderers/       analyze-specific: data gathering vs. output formatting (console/json/sarif/markdown/cyclonedx/sbom/spdx)
  mcp/                           stdio JSON-RPC 2.0 MCP server (`server.js`, bounded framing/concurrency/allowedRoots) and 9 tool/resource handlers (`tools.js`)
  container/                     Dockerfile/Compose auditor (`dockerfile.scanner.js`), OS distro/APK/DPKG/RPM SQLite parser (`os-packages.parser.js`), streaming tar/OCI/rootfs inspector (`image.tar.js`), & OS CVE + BOM orchestrator (`index.js`)
  cve/                           OSV/NVD/KEV/EPSS clients + Direct GitHub Advisory DB snapshot provider (`github-advisory.provider.js`, `snapshot-store.js`, `range-matcher.js`)
  doctor/                        environment, parser, advisory & permission diagnostics (`index.js`)
  ecosystems/                    extensible multi-language registry (`registry.js`), zero-dep adapters (`adapters/{python,go,rust,java}.adapter.js`), & polyglot OSV + BOM/why orchestrator (`index.js`)
  monitor/                       continuous drift & KEV monitoring DB with separate baseline/last_complete/last_attempt snapshots, scope checks & retriable HTTPS webhooks (`index.js`)
  preinstall/                    multi-PM full-tree pre-install vetting & rollback (`tree-resolver.js`, `preinstall.checker.js`, `package-spec.js`, `index.js`)
  protect/                       guarded PM install wrapper (specs, manifest/frozen, ambiguous rejection), redacted JSONL ledger (`0600` + rotation) & shell shims (`index.js`)
  reachability/                  JS/TS `oxc-parser` AST import/call graph (`source-graph.builder.js`, `reachability.analyzer.js`) + conservative Python/Go cross-lang reachability (`cross-lang.analyzer.js`: Python AST + dist-to-module mapping, Go lexer + dot imports)
  release/                       canonical v2 SHA-256 + separated integrity/authentication (HMAC-SHA256 / Ed25519) Release Evidence Bundles & full-input deterministic replay (`index.js`)
  setup/                         guided reversible setup adapters for Cursor/Claude/Codex/VS Code/CI with managed hash ownership checks & executable verification (`index.js`)
  team/                          self-hosted org posture SQLite store (composite `(org, repo, project, component, branch)` keys, canonical coverage, pruning/backup) & RBAC/rate-limited HTTP dashboard/API (`index.js`; terminate TLS via reverse proxy)
  unused/                        complete unused code scanner (`ast-code.scanner.js` oxc AST + `knip.runner.js` + `unused.analyzer.js` + `renderers.js`)
  migrations/ | utils/           fix-specific: registry.js/usage-scanner.js/ai-migrator.js
                                  (--migrate-syntax codemods), package-diff.js
src/features/security/           supply-chain.analyzer.js, script-scanner.js, source-scanner.js (package/tarball JS malware scan), provenance.verifier.js (Sigstore DSSE/SLSA crypto verification), & slopsquatting.detector.js (hallucination/confusion/compound risk)
scripts/               Repo maintenance scripts (scripts/lint.js, scripts/sync-docs-metrics.js, scripts/benchmark.js)

src/dashboard/            static HTML/CSS/JS template for `graph`/`timeline` output
  index.html                 template with {{GRAPH_DATA}} / {{CLUSTERING_CODE}} placeholders
  scripts/                   utils → tooltip → stats → controls → layouts → core (load order)
  styles/                    base/layout/controls/graph/themes.css

data/*.json                static reference tables (license risk, quality alternatives, ...)
test/unit/*.test.js         node:test unit tests, flat (not mirrored to src/ structure)
```

## Request flow: `devcompass analyze`

`src/features/analyze/index.js` is the clearest example of the whole pattern
end to end:

1. Load `package.json` via `shared/utils/file-cache.js` (mtime-cached read).
2. Run collectors concurrently with `Promise.all` via `runCollector(...)` — failed or unavailable collectors return structured `{ status: 'failed', incomplete: true }` results (aggregated into canonical `metadata.coverage`) rather than silently degrading to `[]` (`DEBUG=1` logs failures):
   - `collectors/cve.collector.js`, `license.collector.js`,
     `quality.collector.js`, `security.collector.js`,
     `dependency.collector.js` (outdated + unused) run by default when applicable.
   - `ecosystem.collector.js` and `predictive.collector.js` call GitHub's API
     and are skipped unless opted into (`includeEcosystem` option); `unused-code.collector.js`,
     `container.collector.js`, and `polyglot.collector.js` use tri-state discovery via
     `ScanPlan` (`undefined` = auto-discover when matching files exist, `true` = force on,
     `false` / `--no-*` = explicitly disabled).
3. Feed every collector's output into `core/services/issue-collector.js`
   (`collector.addCVEIssues(...)`, etc.) — this is the normalization point:
   it dedupes findings per package (`mergeByPackage`), picks the
   better-informed entry when e.g. both `npm audit` and a CVE lookup flag the
   same package, and maps everything to `core/models/issue.model.js` `Issue`
   instances via `createIssue()`.
4. `collector.getAll()` → `core/services/health-calculator.js`
   `HealthCalculator.calculate(issues)`: starts at `10.0`, uses an asymptotic
   category penalty model where each category's penalty approaches a fixed cap
   (`CATEGORY_CAPS`: security 5, license 1.5, quality 1.5, outdated 1.5,
   unused 0.5) via `cap * (1 - Math.exp(-sum / cap))`. Double-weighting is
   avoided by scoring solely by severity (CRITICAL 3.0, HIGH 2.0, MEDIUM 1.2,
   LOW 0.3). Hard score ceilings ensure serious vulnerabilities cannot hide
   behind a "Good" score: any CRITICAL vulnerability or CISA KEV finding caps
   the score at 3.9; any HIGH caps the score at 5.9.
5. Unless `--no-cache` is passed, cache the result (`shared/utils/analysis-cache.js`, 24h TTL, stored under
   `~/.devcompass/cache/` keyed by project path hash) and render it —
   `renderers/` picks default / `--deep` / `--json` / `--format sarif` / `--format markdown` / `--format cyclonedx` (`sbom`) / `--format spdx`.
6. Unless `--no-history`/silent, `core/services/snapshot-manager.js` →
   `features/history/snapshot-saver.js` persists a snapshot to
   `~/.devcompass/history.db` for later `history`/`compare`/`timeline` use.
7. If `--ci` or policy gates (`--fail-on`, `--fail-on-license`, `--baseline`,
   or config `failOn`) are configured, `policy-gate.js` evaluates the issues
   and sets `process.exitCode = result.exitCode` (0: pass, 1: policy/threshold
   violation, 2: incomplete security scan — fail-closed by default unless `--allow-incomplete`,
   3: CLI parse, config validation, AI/input error, or fatal error).

Other features follow the same shape with less machinery: a command file
dispatches on a subcommand, delegates to a `*.database.js` singleton for
persistence and one or more `*.service.js`/`*-loader.js` files for logic, and
renders with `chalk` directly or via `core/formatters/console-formatter.js`.

## The `Issue` model and scoring pipeline

Every finding — CVE, license conflict, outdated package, unused dependency,
supply-chain flag — is normalized into a `core/models/issue.model.js` `Issue`
before it's scored, ranked, or rendered. This is the contract between
collectors and everything downstream:

```
collector output (raw, shape varies per collector)
  → IssueCollector.add*Issues()   (core/services/issue-collector.js)
  → IssueCollector.getAll()        merges duplicates, returns Issue[]
  → HealthCalculator.calculate()   Issue[] → 0-10 score
  → IssueRanker                    Issue[] → priority-sorted / grouped / safe-vs-risky
  → risk-classifier.classifyFixRisk()   per-issue: safe | moderate | risky
```

If you're adding a new collector (a new source of findings), the integration
point is `IssueCollector` — add an `addXIssues()` method there and a
corresponding `add*Issues()` call in the feature that wires it in (see
`features/analyze/index.js`), not a bespoke scoring path.

> **Resolved duplication** (CL-07): this codebase used to have four
> independent severity/priority tables — `core/utils/severity.js`, the
> `SEVERITY_WEIGHTS`/`SEVERITY_COLORS` exports in `core/models/issue.model.js`,
> `data/priorities.json`, and inline penalty tables in
> `health-calculator.js`/`issue-ranker.js` — that had already drifted apart
> (`MEDIUM` was a different color in two of them). `core/utils/severity.js`
> is now the only source: `issue.model.js` re-exports `SEVERITY_LEVELS` as
> `SEVERITY_WEIGHTS` instead of defining its own, `console-formatter.js`
> reads the CLI color/icon palette from it, and `data/priorities.json` (only
> ever read by the now-deleted, unreferenced `recommendation.service.js`) is
> gone. `test/unit/severity.test.js` has a regression test that fails if
> `health-calculator.js` and `issue-ranker.js` ever disagree with it on
> ordering again.

## CLI command pattern

```js
// src/cli/commands/<name>.cmd.js
module.exports = function registerXCommand(program) {
  program
    .command('x <subcommand>')          // or a flat command with --flags
    .description('...')
    .option('--limit <number>', '...', parseIntOption, 30)  // see gotcha below
    .action(async (subcommand, options) => {
      const xCommand = require('../../features/x/x.command');  // lazy require
      await xCommand({ ...options, _: ['x', subcommand] });
    });
};
```

**Commander numeric-option gotcha**: commander calls an option parser as
`parseArg(value, previousValue)`. Passing the bare `parseInt` breaks, because
`previousValue` becomes the radix argument. Every command with a numeric flag
defines a local wrapper:

```js
const parseIntOption = (value) => parseInt(value, 10);
```

Follow this pattern (see `history.cmd.js`, `graph.cmd.js`) rather than passing
`parseInt` directly.

## Databases

better-sqlite3, seven independent lazy-initialized single-file databases, all global
(`~/.devcompass/*.db` or `$DEVCOMPASS_HOME`, per-user — distinct from the project-local
`.devcompass/` directory that `shared/utils/output-manager.js` manages for
cache/backups/graphs/reports per analyzed project):

| DB / Ledger file | Feature | Purpose |
|---|---|---|
| `~/.devcompass/history.db` | `features/history/history.database.js` | `snapshots` / `packages` / `dependencies` tables — every `analyze`/`scan` run's results, for `history`/`compare`/`timeline` |
| `~/.devcompass/cve.db` | `features/cve/database.js` | `vulnerability_cache` and `api_keys` tables for cached OSV/NVD results and optional NVD keys |
| `~/.devcompass/advisory-index.db` | `features/cve/snapshot-store.js` | Atomic GitHub Advisory DB snapshot generations (`cve sync`), checksums, and range matching |
| `~/.devcompass/ai.db` | `features/ai/ai.database.js` | `llm_providers`, `ai_conversations`, `ai_usage` (monthly cost/token tracking) |
| `~/.devcompass/config.db` | `features/config/config.database.js` | generic key/value store (`config` table), used by CLI settings and the GitHub token manager |
| `~/.devcompass/monitor.db` | `features/monitor/index.js` | `watches`, `drift_events`, and `check_runs` tables — continuous drift, KEV promotion & idempotency history |
| `~/.devcompass/team.db` | `features/team/index.js` | `team_reports` table — self-hosted org posture snapshots & localhost server state |
| `~/.devcompass/install-audit.jsonl` | `features/protect/index.js` | append-only guarded package install audit ledger (`0600`) |

All are opened lazily in WAL mode on first query, respect `DEVCOMPASS_HOME`,
support tuned pragmas (`history.database.js`: `synchronous=NORMAL`, `cache_size=10000`,
64MB mmap, `foreign_keys=ON`), and close cleanly on `SIGINT`/`SIGTERM`/`exit` via
`wal_checkpoint(TRUNCATE)`.

## Fix sessions (`--migrate-syntax` undo trail)

`devcompass backup` snapshots `package.json` and any present lockfile
(`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`, `bun.lockb`) via
`shared/utils/backup-manager.js`, enforcing symlink/canonical-path containment
and skipping `fix-sessions/` during cleanup (`cleanOldBackups`).
`devcompass fix --migrate-syntax` (and `fix --verify` auto-rollback) additionally snapshot
source files alongside manifests/lockfiles using a dedicated undo trail:

1. `features/fix/services/fix-session.service.js`'s `FixSessionManager`
   starts a session (`.devcompass-backups/fix-sessions/fix-<timestamp>/`) and
   snapshots `package.json` and any present lockfile (`package-lock.json`,
   `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`, `bun.lockb`) into it *before* package-manager
   commands run.
2. `features/fix/services/syntax-migrator.service.js` runs after the version
   bumps land: for every `update` action that crossed a major version, it
   finds source files referencing that package
   (`migrations/usage-scanner.js`, a bounded text scan — not a real module
   resolver), tries a built-in codemod (`migrations/registry.js` — covering
   `uuid`, `rimraf`, `glob`, `mkdirp`, `chalk`, `node-fetch`, and `express`),
   and falls back to the configured AI provider (`migrations/ai-migrator.js`,
   which sanity-checks the response size before trusting it) when no codemod is
   registered. Each file about to be rewritten is snapshotted into the same
   session first.
3. `finalize()` writes `session.json` (the list of touched files) and a
   `latest.json` pointer in `fix-sessions/`. `devcompass fix undo` reads
   `latest.json` and copies every listed file back from the session
   directory — independent of, and not visible to, `devcompass backup list`.

If nothing was actually rewritten (no major bumps, or every candidate file
was skipped/errored), the session directory is deleted instead of finalized
— there's nothing to undo.

## Dashboard (`graph` / `timeline` output)

The dashboard is not a running server — `features/graph/graph.exporter.js`
(`GraphExporter.generateHTML()`) treats `src/dashboard/index.html` as a
template:

1. Uses `safeInlineJson()` (`\u003c` / `\u003e` escaping) and function-replacer
   `String.replace` to safely embed `window.graphData = {...}` into `{{GRAPH_DATA}}`
   without HTML `<script>` breakout XSS or `$&`/`$$` replacement issues.
2. String-replaces `{{CLUSTERING_CODE}}` with the contents of
   `features/graph/graph.clustering.js` (its `module.exports` stripped),
   inlined straight into a `<script>` tag.
3. `inlineAllAssets()` inlines every file under `styles/*.css` and
   `scripts/*.js` into the HTML too, producing a single self-contained file
   with no external network dependency (D3 is vendored locally under
   `src/dashboard/vendor/d3.v7.min.js` and inlined directly).
   `generateFallbackHTML()` provides a minimal D3 force-graph if the template
   file is somehow missing.

Client-side JS load order (and rough responsibility split):
`utils.js` (pure helpers) → `tooltip.js` → `stats.js` → `controls.js`
(zoom/pan/search/theme/keyboard shortcuts/export) → `layouts.js` (the
`LayoutEngine` with 5 renderers: tree/force/radial/conflict/analytics) →
`core.js` (bootstrap: validates `window.graphData`, wires everything up,
exposes `window.DevCompass` as the page's public API, defaults to the tree
layout).

If you're changing how the graph looks, `layouts.js` is almost always the
right file. If you're changing what data reaches the page, it's
`graph.exporter.js` and `graph.generator.js`.

## `data/*.json` reference tables

Static lookup tables consumed by collectors/services, not generated at
runtime:

- `license-risks.json` — SPDX id → risk level (AGPL=critical, GPL=high,
  LGPL/MPL/EPL/CDDL=medium, MIT/ISC/BSD/Apache=low). The authoritative table
  for the license collector.
- `gpl-alternatives.json` / `quality-alternatives.json` — package name →
  `{replacement, reason}` for the "suggest an alternative" fix path. Adding
  entries here is a listed "good first issue" in CONTRIBUTING.md.
- `popular-packages.json` — known-package whitelist, used to avoid
  false-positive typosquat/unused flags on well-known packages.
- `knip-config.json` — passed straight to the `knip` dependency for unused-
  dependency detection (entry points, ignore globs, framework skip-list).
- `tracked-repos.json` — GitHub repo metadata backing
  `features/alerts/github-tracker.service.js` and the predictive collector.
- `vulnerable-symbols.json` — curated GHSA/CVE exported function and subpath
  specs used by reachability tracing (`features/reachability/vulnerable-symbols.js`).

(`priorities.json` and `batch-categories.json`, and the batch-fix service
files that read them, were deleted (CL-01/CL-07) — `priorities.json` was a
severity table only the dead `recommendation.service.js` read, and
`batch-categories.json` only backed the never-implemented `fix --batch`
mode, which printed "not yet available" and has been removed along with
`--batch`/`--batch-mode`/`--only`/`--skip`.)

## Testing

- `npm run lint` → runs `scripts/lint.js` (syntax checks via `node --check`, JSON validation, LF/no-BOM checks, and banned legacy-API guards).
- `npm run docs:check` → runs `scripts/sync-docs-metrics.js --check` to ensure README JS/JSON/aggressive counts and Exit Codes match live repo state (`npm run docs:sync` updates them).
- `npm test` → `node --test test/unit/*.test.js` (Node's built-in test runner). Flat
  directory, **not** mirrored 1:1 to `src/` — files are named for the
  behavior/regression under test (e.g. `cve-installed-version.test.js`,
  `unused-deps-fallback.test.js`), each importing its target module directly
  by relative path. Most files lead with a comment on *why* that path was
  worth testing (a prior bug, an easy-to-miss edge case) — follow that
  convention for new tests.
- `npm run test:coverage` → `c8` coverage verification with `--lines 85` threshold across `src/**` (excluding static `src/dashboard/**` assets).
- `npm run test:aggressive` → offline fuzzing, policy/baseline gates, SARIF/CycloneDX/SPDX schema checks, container/polyglot gates, cycle pathfinding, traversal guards, and 20x parallel SQLite stress suite (`26` checks).
- Manual/integration coverage lives in shell scripts under `test/integration/`
  (`test-all-commands.sh`, `test-production-scenarios.sh`,
  `test-complete-suite.sh`, etc.), run against fixture projects generated by
  `create-test-projects.sh` into `test/project1-simple/` …
  `test/project5-deprecated/` (gitignored, regenerated on demand). CI runs them
  as a blocking job (`.github/workflows/ci.yml`, `integration-smoke`) against
  live OSV/npm-registry/GitHub APIs, alongside `version-guard` and `test`
  (`npm ci`, `npm run lint`, `npm run docs:check`, `npm run test:coverage`,
  `npm run test:aggressive`, and `npm audit --audit-level=high`).

## Adding a new command or feature

1. Create `src/features/<name>/` with an `index.js` (or `<name>.command.js`)
   exporting the entrypoint function(s) — this is the only file the CLI layer
   will ever import.
2. If it needs persistence, add `<name>.database.js` following the singleton
   pattern in `features/history/history.database.js` (WAL mode, pragmas,
   close-on-exit handlers) and keep it under `~/.devcompass/` for global state
   or route through `shared/utils/output-manager.js` for per-project state.
3. If it produces findings that should affect the health score, feed them
   through `core/services/issue-collector.js` (`Issue` model) rather than
   building a parallel scoring path.
4. Add `src/cli/commands/<name>.cmd.js`: `program.command(...)`, lazy-require
   the feature inside `.action()`, use the `parseIntOption` wrapper for any
   numeric flags.
5. Register it in `bin/devcompass.js` alongside the other 29
   `require('../src/cli/commands/...')(program)` calls.
6. Add a `test/unit/<behavior>.test.js` for the non-obvious logic, and update
   the README command reference + CHANGELOG for user-facing behavior (per the
   CONTRIBUTING.md PR checklist).

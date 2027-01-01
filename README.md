# 🧭 DevCompass

Run zero-config scans (`devcompass` / `devcompass scan`), sync local CC BY 4.0 GitHub Advisory DB snapshots (`devcompass cve sync`), check packages BEFORE installing (`devcompass check` / `devcompass protect`), audit Dockerfiles & Linux RPM/APK/DPKG container images (`devcompass container`), scan Python, Go, Rust & Java ecosystems (`devcompass polyglot`), prove JS/TS + Python/Go CVE reachability (`devcompass reachability`), expose 9 hardened security tools to AI coding agents over MCP (`devcompass mcp` / `devcompass setup`), monitor baseline/KEV drift (`devcompass monitor`), enforce org policy floors (`devcompass policy`), host team posture dashboards (`devcompass team`), seal deterministic Release Evidence Bundles (`devcompass release`), and audit `npm`, `pnpm`, `yarn`, and `bun` trees — with SARIF/CycloneDX+VEX/SPDX export, a GitHub Action CI gate, and verified auto-fix.

[![CI](https://github.com/AjayBThorat-20/devcompass/actions/workflows/ci.yml/badge.svg)](https://github.com/AjayBThorat-20/devcompass/actions/workflows/ci.yml)
[![CodeQL](https://github.com/AjayBThorat-20/devcompass/actions/workflows/codeql.yml/badge.svg)](https://github.com/AjayBThorat-20/devcompass/actions/workflows/codeql.yml)
[![OpenSSF Scorecard](https://api.securityscorecards.dev/projects/github.com/AjayBThorat-20/devcompass/badge)](https://securityscorecards.dev/viewer/?uri=github.com/AjayBThorat-20/devcompass)
[![npm](https://img.shields.io/npm/v/devcompass.svg)](https://www.npmjs.com/package/devcompass)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

![devcompass analyze on a project with vulnerable dependencies](docs/assets/demo-analyze.gif)

`npm audit` and Dependabot are already in your workflow — DevCompass isn't trying to replace them. It adds license-conflict detection, unused-dependency detection, a historical health score, and safe auto-fix with automatic backup, in one local CLI with no GitHub integration required.

## Requirements

Node.js `20.19+` or `22.12+` (DevCompass `require()`s ESM-only dependencies such as `open` and `knip`, which need the built-in `require(esm)` support those versions added; Node 21 and 22.0–22.11 aren't supported). Whole-tree dependency graphs support `package-lock.json` (including npm workspaces), `pnpm-lock.yaml`, `yarn.lock` (v1 & Berry), and text `bun.lock` (see Limitations).

| OS | CI-Verified Node Versions | Notes |
|---|---|---|
| Linux (`ubuntu-latest`) | `20.19.0`, `20.x`, `22.12.0`, `22.x`, `24.x` | Full floor and LTS coverage |
| Windows (`windows-latest`) | `22.x`, `24.x` | Node `20` excluded on Windows Server 2025 CI due to missing `better-sqlite3` v115 prebuild / VS18 `node-gyp` build toolchain |
| macOS (`macos-latest`) | `24.x` | Gated on Node `24` in CI; Node `20`/`22` validated on Linux/Windows |

## Quick start

```bash
npx devcompass discover   # read-only discovery: ecosystems, containers, conflicts & ScanPlan
npx devcompass scan       # zero-config comprehensive scan (or run bare `npx devcompass`)
npx devcompass doctor     # read-only check of Node/PMs, native parsers, advisories & 0700/0600 storage
```

Sync local advisories & pin for your team / MCP agents:

```bash
npm install --save-dev devcompass
npx devcompass cve sync             # local CC BY 4.0 GitHub Advisory DB snapshot
npx devcompass setup cursor --yes   # guided MCP config (cursor | claude | codex | vscode | ci)
```

Screen packages BEFORE installing (multi-PM lockfile integrity, slopsquatting, install hooks, KEV CVEs, typosquats, license gates):

```bash
npx devcompass check express lodash --install
npx devcompass protect run npm install express
```

## Pre-install protection & MCP server

Screen candidate npm packages **before** `npm install` writes `node_modules` or runs lifecycle scripts:

```bash
devcompass check express lodash                  # verify before installing (alias: preinstall)
devcompass check express --inspect-source        # force in-memory .tgz tarball source & SHA-512 verification
devcompass check express --install               # runs npm/pnpm/yarn/bun ONLY when exitCode === 0
devcompass check @scope/pkg@^2.0 --strict        # treat non-blocking warnings as exit code 1
devcompass check my-pkg --fail-on-unknown-license --fail-on-invalid-license --json
```

`devcompass check` detects missing/404 slopsquatting hints (`package-not-found`, AI hallucination affixes, delimiter/token swaps, scope confusion, internal dependency confusion), malicious lifecycle hooks and helper JS source (`credential-exfiltration`, `c2-webhook-exfil`, `install-hook-backdoor`, `obfuscated-execution` via in-memory `.tgz` scanning), unpinned `http://` / `git://` sources, OSV vulnerabilities enriched with CISA KEV & EPSS, download-verified typosquats, cryptographic Sigstore DSSE provenance verification (`digest-mismatch`, `repo-mismatch`, `invalid`) & provenance downgrades, maintainer handoffs, tarball size spikes, compound 0-day droppers, and `devcompass.config.json` license rules.

Run DevCompass as a zero-dependency **Model Context Protocol (MCP)** stdio server for AI coding agents (Claude Code, Cursor, VS Code Copilot, Codex):

```bash
devcompass mcp --print-config   # print ready-to-paste mcpServers JSON
devcompass mcp --allowed-root /path/to/repo --timeout 60000 --max-concurrent 4
devcompass setup cursor         # preview MCP/CI integration (add --yes to apply, --status to verify handshake)
```

Exposes 9 tools (`devcompass_check_package`, `devcompass_analyze`, `devcompass_container`, `devcompass_polyglot`, `devcompass_unused_code`, `devcompass_reachability`, `devcompass_why`, `devcompass_fix_plan`, `devcompass_check_config`) and 2 schema resources (`devcompass://schema/analysis-result-v1`, `devcompass://schema/config-v1`) supporting MCP `2025-03-26` and `2024-11-05` with transport-isolated stdout, `8 KiB` header / `2 MiB` frame caps, canonical `allowedRoots` symlink containment, concurrency queue bounds, and strict `-32602` validation. `devcompass check` also verifies SRI integrity hashes & duplicate occurrences across `npm`, `pnpm`, `yarn`, and `bun` lockfiles with mid-install rollback recovery.

## Multi-language ecosystems (Python, Go, Rust, Java + Custom)

Zero-dependency extensible adapters scan Python (`poetry.lock`, `uv.lock`, `Pipfile.lock`, recursive `requirements*.txt`, `pyproject.toml`, `.venv` licenses), Go (`go.mod` `replace` + `// indirect`, `go.sum`, `go.work`), Rust (`Cargo.lock`, `Cargo.toml` workspaces), Java (`pom.xml` multi-module + properties, `gradle.lockfile`, `build.gradle`, `libs.versions.toml`), and user-registered adapters (`registerEcosystemAdapter`):

```bash
devcompass polyglot                               # auto-detect & scan Python, Go, Rust, Java (alias: lang)
devcompass polyglot --lang python,rust --fail-on high --format sarif > polyglot.sarif
devcompass analyze                                # works directly in non-JS repos with no package.json
devcompass analyze --polyglot --format cyclonedx  # unified JS + PyPI/Go/Cargo/Maven CycloneDX BOM
devcompass why smallvec --lang rust               # trace transitive paths across language lockfiles
```

## Container & OS package security

Audit Dockerfiles, Compose manifests, `.dockerignore`, OCI/Docker image tarballs (`.tar` / `.tar.gz` streamed in O(1) memory with AUFS/OCI layer whiteouts), extracted Linux rootfs trees, and local Docker/Podman images for misconfigurations, redacted inline secrets, and OS package CVEs (Alpine APK, Debian/Ubuntu/Distroless DPKG, and RPM SQLite `rpmdb.sqlite`) enriched with CISA KEV + EPSS:

```bash
devcompass container                              # scan Dockerfiles, Compose YAML & local image tree
devcompass container --tarball ./image.tar.gz --format sarif > container.sarif
devcompass container --image my-api:latest --fail-on critical
devcompass container ./image.tar --format cyclonedx > container-bom.json
devcompass analyze --container --fail-on high     # include container & OS CVEs inside unified project scan
```

## Vulnerability reachability

Prove whether vulnerable packages and specific vulnerable functions are actually imported and called from live project entrypoints (and transitive `node_modules` hops / monorepo workspaces):

```bash
devcompass reachability                         # map CVEs across JS/TS source import & call graphs
devcompass reach lodash --symbol template       # check if a specific package/function is invoked
devcompass reach pyyaml --lang python --symbol load        # Python cross-lang reachability
devcompass reach gopkg.in/yaml.v3 --lang go --symbol Unmarshal # Go cross-lang reachability
devcompass reachability --fail-on-reachable --format sarif > reachability.sarif
devcompass analyze --fail-on high --reachable-only   # gate CI only on reachable CVEs when coverageComplete
devcompass why qs --reach                            # combine lockfile paths with source callers
```

Classifies JS/TS issues (`oxc-parser` + OSV `ecosystem_specific` + `data/vulnerable-symbols.json`) and Python/Go sources (`cross-lang.analyzer.js`, falling back to `unknown` on dynamic reflection) conservatively into `function-reachable`, `package-reachable`, `function-not-reached`, `not-imported`, or `unknown` — feeding SARIF `codeFlows` and CycloneDX 1.5 VEX (`exploitable` vs `code_not_reachable`) automatically.

## Complete unused code analysis

Detect dead code across JS, TS, JSX, TSX, ESM, CommonJS, and workspaces using **Knip + `oxc-parser` AST scanning**:

```bash
devcompass unused                             # scan files, exports, functions, TS types, deps, unlisted & unresolved
devcompass unused --type functions,types      # filter categories (all, files, exports, functions, types, dependencies, unlisted, unresolved)
devcompass unused --production --ignore-tests # ignore test files and dev-only exports
devcompass unused --format sarif > unused.sarif # SARIF 2.1.0 with file:line locations for GitHub Code Scanning
devcompass unused --fail-on-unused            # exit 1 in CI when dead code is detected (--max-unused N for budgets)
devcompass analyze --unused-code              # include dead files/exports/functions/types in full project analysis
```

## Why not just npm audit or Dependabot?

| | npm audit | Dependabot | DevCompass |
|---|---|---|---|
| CVE scanning | ✅ (GitHub Advisory DB) | ✅ | ✅ (OSV + local GitHub Advisory DB + npm audit) |
| License-conflict detection | ❌ | ❌ | ✅ |
| Unused-dependency detection | ❌ | ❌ | ✅ |
| Historical health score | ❌ | ❌ | ✅ |
| Safe auto-fix with backup | ❌ | PR-based | ✅ |
| Requires GitHub integration | no | yes | no |

## What it checks

| Check | Source | Notes |
|---|---|---|
| Vulnerability reachability | `oxc-parser` AST + OSV + `data/vulnerable-symbols.json` | Maps source import chains, transitive `node_modules` hops, SARIF `codeFlows`, and CycloneDX VEX (`devcompass reachability`, `--reachable-only`) |
| Container & OS package security | Dockerfile / Compose / streaming tar + OSV + KEV/EPSS | Audits multi-stage Dockerfiles, redacted secrets, Compose flags, OCI/Docker image archives (`.tar.gz`), and Alpine/Debian/Distroless/RPM SQLite (`rpmdb.sqlite`) OS CVEs (`devcompass container`, `analyze --container`) |
| Multi-language ecosystems | Zero-dependency adapters + OSV + KEV/EPSS | Extensible parsers for Python (`poetry.lock`, `uv.lock`, `requirements.txt`), Go (`go.mod`, `go.sum`, `go.work`), Rust (`Cargo.lock`), Java (`pom.xml`, `gradle.lockfile`), and custom `registerEcosystemAdapter()` plugins (`devcompass polyglot`, `analyze --polyglot`) |
| Known vulnerabilities | OSV (whole tree via lockfile) + local GitHub Advisory DB (`cve sync`) + npm audit (full tree, HIGH/CRITICAL) | Local advisory DB enables offline CVE checks; online results cached 24 h |
| License risk | Installed package metadata | GPL/AGPL-family licenses flagged |
| Unused dependencies & dead code | knip + `oxc-parser` AST | Unused deps (default) + files, exports, unexported functions, TS types, unlisted & unresolved imports (`devcompass unused` / `--unused-code`) |
| Outdated packages | npm registry | Patch, minor and major |
| Typosquatting & supply chain | Name/slopsquat patterns, lifecycle & package JS source inspection (`node` install helpers, C2 webhooks, credential theft, obfuscated eval, `.tgz` integrity), cryptographic DSSE provenance & repo match, `http://`/`git://`, provenance downgrades, maintainer transfers, size jumps | Offline source + live registry |

## AI features (optional)

`devcompass ai recommend`, `ai ask "<question>"`, and `ai alternatives <package>` use your own OpenAI, Anthropic, Google, or local Ollama key — configured with `devcompass llm add --provider <name>`. Off by default; only dependency names/versions (never source code) are sent to the configured provider.

## Use it in CI (GitHub Actions, SARIF & SBOM)

```yaml
- run: npx devcompass analyze --fail-on high --format sarif > devcompass.sarif
- uses: github/codeql-action/upload-sarif@v4
  with:
    sarif_file: devcompass.sarif
```

`--fail-on <critical|high|medium|low|kev>` exits 1 when a finding at or above that severity exists — the recommended way to gate CI, since it targets a specific kind of finding rather than an aggregate score. Add `--reachable-only` to ignore statically proven unreachable CVEs (`not-imported` / `function-not-reached`), `--fail-on-license <SPDX-ids>` (e.g. `GPL-3.0,AGPL-3.0`), `--fail-on-unknown-license`, or `--fail-on-invalid-license` to enforce strict license compliance, or `--baseline` (after `devcompass baseline save`) so an existing project can adopt a gate without fixing every pre-existing finding first. Gated runs (`--fail-on`, `--fail-on-license`, `--ci`) fail closed with exit code `2` whenever a security collector or lockfile graph is incomplete/skipped unless `--allow-incomplete` is passed. `--format <sarif|markdown|json|cyclonedx|sbom|spdx>` (or `--json`) provides CI-ready output for GitHub security alerts, PR summaries, or CycloneDX 1.5 (+ VEX) / SPDX 2.3 SBOM export; `--no-cache` bypasses `~/.devcompass/cache`; `--offline` runs local-only checks; `--ci --threshold <score>` (the older health-score gate) still works too. Or use the official [`action.yml`](action.yml): `uses: AjayBThorat-20/devcompass@v7.0.0` with `fail-on: high` (and `pr-comment: 'true'` for sticky PR comments).

A project-level `devcompass.config.json` can set the same `failOn` policy, strict `policy` flags (`failOnUnknownLicense`, `failOnInvalidLicense`, `failOnIncomplete`, `allowIncomplete`, `reachableOnly`), incremental cache defaults (`cache: { incremental, ttlSeconds }`), an `ignore` list (each entry needs a `reason`), and per-check toggles — see the [docs](https://devcompass.ajaythorat.com) for the schema. For faster repeat CI/local scans, pass `devcompass analyze --incremental` (or `--cache-ttl <seconds>`) to reuse unchanged dependency/source collectors, diff lockfile changes cleanly, and hit the per-file `oxc-parser` AST cache (`--no-incremental` forces a full collector run).

## Fix issues

```bash
devcompass fix --dry-run      # preview every change
devcompass fix                # apply safe fixes (npm, pnpm, yarn, or bun; backed up first)
devcompass fix --overrides    # pin patched versions for transitive CVEs (overrides / resolutions)
devcompass fix --verify       # run tests after fixing (--test-cmd overrides default) and roll back on failure
devcompass fix --migrate-syntax # rewrite breaking major-upgrade imports/calls (built-in codemods + AI fallback; pair with --allow-external-ai under --yes)
devcompass fix --all          # include riskier fixes — still never removes a package
devcompass fix --remove-unused  # also uninstall packages flagged unused (heuristic — check first)
devcompass fix undo           # revert source rewrites from the last --migrate-syntax run
devcompass backup list        # find the backup to restore if you need to roll back
```

## Other commands

- `devcompass discover [path]` / `devcompass scan [path]` — inspect project ecosystems/conflicts/limitations read-only or run zero-config comprehensive scans (`--allow-root-scan` overrides `/` and `$HOME` safety guards)
- `devcompass doctor [path]` — read-only checks for Node, PM tools, `oxc-parser`, advisory snapshots, and `0700`/`0600` local permissions (`--fix` opt-in, `--check-network`)
- `devcompass setup <cursor|claude|codex|vscode|ci>` — preview/apply pinned MCP or GitHub Actions configs cleanly (`--yes`, `--status` live handshake, `--uninstall`)
- `devcompass monitor <watch|check|list|unwatch>` — continuous inventory drift & KEV promotion tracking in `~/.devcompass/monitor.db` (`--fail-on-drift`, validated HTTPS `--webhook`)
- `devcompass protect <run|shim|history>` — guarded `npm`/`pnpm`/`yarn`/`bun` install wrapper logging to `~/.devcompass/install-audit.jsonl` + opt-in `bash`/`zsh`/`powershell` shell shims
- `devcompass policy <check|explain>` — evaluate non-overridable organization → team → project policy floors (`minFailOn`, `requiresStrict`, `bannedLicenses`, `approvedBy` waivers)
- `devcompass team <publish|list|summary|serve>` — self-hosted org posture tracking in `~/.devcompass/team.db` (`0600`, keyed by org/repo/project/component/branch with canonical coverage) + RBAC/rate-limited HTTP dashboard/API (auth required on non-loopback binds; terminate TLS via reverse proxy)
- `devcompass release <bundle|verify|replay>` — create canonical v2 SHA-256 + optional HMAC-SHA256 / Ed25519 evidence bundles (full policy inputs, coverage, fingerprints, advisory provenance/digest, CycloneDX, SARIF, SPDX) with separated integrity vs authentication checks and deterministic replay
- `devcompass baseline save` / `show` — snapshot today's findings so `analyze --baseline --fail-on high` only fails on new ones
- `devcompass container [target]` — audit Dockerfiles, Compose YAML, OCI/Docker image tarballs, rootfs dirs & OS CVEs incl. `rpmdb.sqlite` (`alias: docker`; also `analyze --container`, `--image`, `--container-tarball`)
- `devcompass polyglot [target]` — scan Python, Go, Rust, Java, and registered custom ecosystems (`aliases: lang, ecosystems`; also `analyze --polyglot`, `--langs`, or `analyze` in non-JS directories)
- `devcompass why <package>` — show every path from the project root to an installed package across `npm`/`pnpm`/`yarn`/`bun` AND Python/Go/Rust/Java lockfiles (`--lang`, `--reach`)
- `devcompass reachability [package]` — trace JS/TS (`oxc-parser`) and Python/Go (`--lang python|go`) source imports and call sites (`alias: reach`)
- `devcompass graph` — interactive dependency graph (5 layouts), `--open` to view in a browser
- `devcompass snapshot` / `compare` / `history` / `timeline` — track the health score over time
- **`devcompass cve`**: sync CC BY 4.0 GitHub Advisory DB snapshots (`cve sync|status [--archive <path>]`), manage optional NVD API keys (`--api-key-stdin`), and manage CVE cache
- **`devcompass llm`**: configure an AI provider (`--token-stdin` recommended)
- **`devcompass config`**: explain validated `devcompass.config.json` & policy origins (`--explain`), view/set GitHub tokens (`--github-token-stdin` or `GITHUB_TOKEN`)
- **`devcompass clean`**: clear cached output

## Exit Codes

| Exit Code | Meaning |
| --- | --- |
| `0` | Scan completed and passed all active thresholds / policy gates (or no policy active). |
| `1` | Policy violation (`--fail-on`, `--fail-on-license`, `--fail-on-unknown-license`, `--fail-on-invalid-license`, `--fail-on-unused`, `--threshold`, pre-install block, or rollback). |
| `2` | Scan or verification could not confirm completeness (offline skipped checks, unreachable registry/advisory service, unsupported lockfile/RPM BerkeleyDB database, or incomplete remediation rescan under strict mode). |
| `3` | Invalid CLI usage, conflicting policy flags (`--fail-on-incomplete` + `--allow-incomplete`), invalid `devcompass.config.json`, or runtime provider error. |

## Limitations

- Whole-tree OSV analysis, `devcompass why`, and `devcompass graph` support `package-lock.json` (v2/v3 including workspaces), `pnpm-lock.yaml`, `yarn.lock`, and text `bun.lock`. Monorepo workspaces (`package.json` `workspaces` and `pnpm-workspace.yaml`) aggregate member dependencies automatically. Binary `bun.lockb` and npm v1 lockfiles report `incomplete` and fall back to direct dependencies.
- Container OS inventory supports Alpine APK, Debian/Ubuntu/Distroless DPKG, and RPM SQLite databases (`rpmdb.sqlite` / RPM manifests) natively; legacy BerkeleyDB `Packages` images flag `incomplete` unless exported with `rpmdb.sqlite` or a structured manifest.
- Cross-language Python/Go reachability (`cross-lang.analyzer.js`) uses `python3 -B` AST parsing when available (JS tokenizer fallback otherwise) and a lexer-aware Go import/dot-import scanner. Because full transitive dependency internals and Go SSA/type resolution are not evaluated, negative results conservatively report `unknown` (`coverageComplete: false`) and never waive policies or emit CycloneDX VEX `not_affected`.
- Offline CVE scanning uses the local GitHub Advisory DB snapshot (`devcompass cve sync`) when present without calling online enrichment (`NVD`/`KEV`/`EPSS`); missing, stale, partial, or unsupported range snapshots report `incomplete: true` instead of clean.
- Local `devcompass protect` isolated lockfile-only preflight resolution is implemented and verified for `npm` and `pnpm`; `yarn` and `bun` require an explicit resolver or fail closed when preflight verification is unsupported.
- `devcompass team serve` is a self-hosted HTTP MVP; non-loopback binds require authentication (`bearerToken`/`tokens`) and must sit behind a TLS-terminating reverse proxy.
- `devcompass monitor watch` registers baselines and `monitor check` performs one-shot checks (ideal for CI/cron); opt-in in-process scheduling is available via `startMonitorScheduler()` in the programmatic API.
- `npm audit` (HIGH and CRITICAL findings) applies to npm projects only; automated `devcompass fix` supports `npm`, `pnpm`, `yarn`, and `bun`.
- Unused-dependency and typosquat detection are heuristics (static-import analysis and name-similarity checks) — check before acting on them, especially before removing a package.
- Package names and versions are sent to OSV, the npm registry and GitHub. Source code is never uploaded. AI features are optional and off by default.
- Local state (`~/.devcompass`) uses `0700` directory / `0600` file permissions where supported and salted `scrypt` + AES-256-GCM obfuscation, yet remains local to the host user — prefer environment variables (`GITHUB_TOKEN`, `OPENAI_API_KEY`, etc.) or `--*-stdin` flags in CI and shared environments.

## Programmatic API & TypeScript

DevCompass also exports its core engine with shipped declarations ([`types/index.d.ts`](types/index.d.ts)):

```js
const {
  analyze,
  discoverRepository,
  buildScanPlan,
  runDoctor,
  runSetup,
  evaluateHierarchicalPolicy,
  watchProject,
  checkWatch,
  diffInventories,
  runProtectedInstall,
  createTeamServer,
  createEvidenceBundle,
  verifyEvidenceBundle,
  replayEvidenceBundle,
  analyzeContainer,
  analyzeEcosystems,
  whyEcosystem,
  registerEcosystemAdapter,
  analyzeReachability,
  analyzeCrossLangReachability,
  buildSourceImportGraph,
  analyzeUnusedCode,
  checkPackage,
  checkPackages,
  createMcpServer,
  evaluatePolicy,
  createFixPlan,
  why,
  loadDependencyGraph
} = require('devcompass');

const plan = buildScanPlan('.', { zeroConfig: true });
const gate = await checkPackage('express@^4.18.0', { offline: false });
const poly = await analyzeEcosystems('.', { langs: 'python,rust', failOn: 'high' });
const container = await analyzeContainer('.', { tarball: './image.tar.gz', failOn: 'critical' });
const reach = await analyzeReachability('.', { targetPackage: 'lodash', symbols: ['template'], offline: true });
const xreach = analyzeCrossLangReachability('./py-service', { lang: 'python', targets: [{ name: 'pyyaml', symbols: ['load'] }] });
const unused = await analyzeUnusedCode('.', { ignoreTests: true });
const result = await analyze({ projectPath: '.', offline: true });
const policy = evaluatePolicy(result.issues, { failOn: 'high', reachableOnly: true });
const bundle = await createEvidenceBundle('.', { failOn: 'high' });
const replay = replayEvidenceBundle(bundle);
```

## Testing & Verification

```bash
npm run lint             # zero-dependency syntax, JSON, LF, and safety checks (297 JS, 10 JSON)
npm run docs:check       # verify synced README metrics & Exit Codes table
npm run test:coverage    # 539 unit tests via node:test + c8 (--lines 85 gate; 537 executed, 537 pass, 0 skip, 88.45% line coverage)
npm run test:aggressive  # 26 fuzzing, policy-gate, container, polyglot, SARIF/SBOM, traversal, and 20x concurrency checks
npm run benchmark        # reproducible 2,000-node JS, 400-pkg Py/Rs/Go, container tar, AST cache & incremental benchmarks
```

Measured offline benchmark (`npm run benchmark -- --json`, Node `v24.23.0`, `linux-x64`, 2,000 nodes / 3,949 edges, 101 source files):
`loadDependencyGraph`: 21.39 ms · `why` (100 queries): 13.42 ms · `evaluatePolicy` (2,000 SPDX checks): 2.33 ms · SARIF 2.1.0 (50 findings): 4.85 ms · CycloneDX 1.5 (2,000 nodes): 7.39 ms · SPDX 2.3 (2,000 nodes): 7.66 ms · SQLite CVE cache (`getMany` 2,000 pkgs): 1.13 ms · `buildSourceImportGraph` (101 files cold → warm): 79.74 ms → 2.24 ms · `analyze --incremental` (2,000 nodes cold → warm): 548.09 ms → 21.06 ms · `scanContainerConfigs`: 3.9 ms · `inspectImageTarball` (200 OS pkgs): 9.84 ms · `detect+parseEcosystems` (400 Py/Rs/Go): 5.81 ms.

## Documentation

Full flag reference for every command, configuration, architecture notes ([`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)), and FAQ: https://devcompass.ajaythorat.com

Version history: [CHANGELOG.md](CHANGELOG.md). Breaking-change & stabilization notes (v5.0.0, v6.x → v7.0): [MIGRATION.md](MIGRATION.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Good first issues are labeled [`good first issue`](https://github.com/AjayBThorat-20/devcompass/labels/good%20first%20issue).

## License

MIT © Ajay Thorat

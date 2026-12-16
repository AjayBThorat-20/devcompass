# 🧭 DevCompass

Check packages BEFORE you install (`devcompass check`), audit Dockerfiles & container images (`devcompass container`), scan Python, Go, Rust & Java ecosystems (`devcompass polyglot`), prove which vulnerabilities your JS/TS source actually reaches (`devcompass reachability`), expose security tools to AI coding agents over MCP (`devcompass mcp`), and audit `npm`, `pnpm`, `yarn`, and `bun` trees for known vulnerabilities (OSV, npm audit, CISA KEV, EPSS), supply-chain risks, risky licenses, unused code, and outdated packages — with SARIF/CycloneDX+VEX/SPDX export, a GitHub Action CI gate, and verified auto-fix.

[![CI](https://github.com/AjayBThorat-20/devcompass/actions/workflows/ci.yml/badge.svg)](https://github.com/AjayBThorat-20/devcompass/actions/workflows/ci.yml)
[![CodeQL](https://github.com/AjayBThorat-20/devcompass/actions/workflows/codeql.yml/badge.svg)](https://github.com/AjayBThorat-20/devcompass/actions/workflows/codeql.yml)
[![OpenSSF Scorecard](https://api.securityscorecards.dev/projects/github.com/AjayBThorat-20/devcompass/badge)](https://securityscorecards.dev/viewer/?uri=github.com/AjayBThorat-20/devcompass)
[![npm](https://img.shields.io/npm/v/devcompass.svg)](https://www.npmjs.com/package/devcompass)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

![devcompass analyze on a project with vulnerable dependencies](docs/assets/demo-analyze.gif)

`npm audit` and Dependabot are already in your workflow — DevCompass isn't trying to replace them. It adds license-conflict detection, unused-dependency detection, a historical health score, and safe auto-fix with automatic backup, in one local CLI with no GitHub integration required.

## Requirements

Node.js 20.19+ or 22.12+ (DevCompass `require()`s ESM-only dependencies such as `open` and `knip`, which need the built-in `require(esm)` support those versions added; Node 21 and 22.0–22.11 aren't supported). Whole-tree dependency graphs support `package-lock.json` (including npm workspaces), `pnpm-lock.yaml`, `yarn.lock` (v1 & Berry), and text `bun.lock` (see Limitations).

## Quick start

```bash
npx devcompass analyze
```

Pin it for your team:

```bash
npm install --save-dev devcompass
npx devcompass analyze
```

Screen packages BEFORE installing (slopsquatting, install hooks, KEV CVEs, typosquats, license gates):

```bash
npx devcompass check express lodash --install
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
devcompass mcp                  # start stdio JSON-RPC 2.0 MCP server
```

Exposes 9 tools (`devcompass_check_package`, `devcompass_analyze`, `devcompass_container`, `devcompass_polyglot`, `devcompass_unused_code`, `devcompass_reachability`, `devcompass_why`, `devcompass_fix_plan`, `devcompass_check_config`) and 2 schema resources (`devcompass://schema/analysis-result-v1`, `devcompass://schema/config-v1`) supporting MCP `2025-03-26` and `2024-11-05` with strict stdout framing.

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

Audit Dockerfiles, Compose manifests, `.dockerignore`, OCI/Docker image tarballs (`.tar` / `.tar.gz` streamed in O(1) memory with AUFS/OCI layer whiteouts), extracted Linux rootfs trees, and local Docker/Podman images for misconfigurations, redacted inline secrets, and OS package CVEs (Alpine APK, Debian/Ubuntu/Distroless DPKG) enriched with CISA KEV + EPSS:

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
devcompass reachability                         # map CVEs across source import & call graphs
devcompass reach lodash --symbol template       # check if a specific package/function is invoked
devcompass reachability --fail-on-reachable --format sarif > reachability.sarif
devcompass analyze --fail-on high --reachable-only   # gate CI only on reachable CVEs
devcompass why qs --reach                            # combine lockfile paths with source callers
```

Classifies issues into `function-reachable`, `package-reachable`, `function-not-reached`, `not-imported`, or `unknown` using OSV `ecosystem_specific` metadata, curated rules (`data/vulnerable-symbols.json`), and `oxc-parser` call-graph tracing — feeding SARIF `codeFlows` and CycloneDX 1.5 VEX (`exploitable` vs `code_not_reachable`) automatically.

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
| CVE scanning | ✅ (GitHub Advisory DB) | ✅ | ✅ (OSV + npm audit) |
| License-conflict detection | ❌ | ❌ | ✅ |
| Unused-dependency detection | ❌ | ❌ | ✅ |
| Historical health score | ❌ | ❌ | ✅ |
| Safe auto-fix with backup | ❌ | PR-based | ✅ |
| Requires GitHub integration | no | yes | no |

## What it checks

| Check | Source | Notes |
|---|---|---|
| Vulnerability reachability | `oxc-parser` AST + OSV + `data/vulnerable-symbols.json` | Maps source import chains, transitive `node_modules` hops, SARIF `codeFlows`, and CycloneDX VEX (`devcompass reachability`, `--reachable-only`) |
| Container & OS package security | Dockerfile / Compose / streaming tar + OSV + KEV/EPSS | Audits multi-stage Dockerfiles, redacted secrets, Compose flags, OCI/Docker image archives (`.tar.gz`), and Alpine/Debian/Distroless OS CVEs (`devcompass container`, `analyze --container`) |
| Multi-language ecosystems | Zero-dependency adapters + OSV + KEV/EPSS | Extensible parsers for Python (`poetry.lock`, `uv.lock`, `requirements.txt`), Go (`go.mod`, `go.sum`, `go.work`), Rust (`Cargo.lock`), Java (`pom.xml`, `gradle.lockfile`), and custom `registerEcosystemAdapter()` plugins (`devcompass polyglot`, `analyze --polyglot`) |
| Known vulnerabilities | OSV (whole tree via the lockfile) + npm audit (full tree, HIGH/CRITICAL) | Cached for 24 h |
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

`--fail-on <critical|high|medium|low|kev>` exits 1 when a finding at or above that severity exists — the recommended way to gate CI, since it targets a specific kind of finding rather than an aggregate score. Add `--reachable-only` to ignore statically proven unreachable CVEs (`not-imported` / `function-not-reached`), `--fail-on-license <SPDX-ids>` (e.g. `GPL-3.0,AGPL-3.0`), `--fail-on-unknown-license`, or `--fail-on-invalid-license` to enforce strict license compliance, or `--baseline` (after `devcompass baseline save`) so an existing project can adopt a gate without fixing every pre-existing finding first. Gated runs (`--fail-on`, `--fail-on-license`, `--ci`) fail closed with exit code `2` whenever a security collector or lockfile graph is incomplete/skipped unless `--allow-incomplete` is passed. `--format <sarif|markdown|json|cyclonedx|sbom|spdx>` (or `--json`) provides CI-ready output for GitHub security alerts, PR summaries, or CycloneDX 1.5 (+ VEX) / SPDX 2.3 SBOM export; `--no-cache` bypasses `~/.devcompass/cache`; `--offline` runs local-only checks; `--ci --threshold <score>` (the older health-score gate) still works too. Or use the official [`action.yml`](action.yml): `uses: AjayBThorat-20/devcompass@v6.0.1` with `fail-on: high` (and `pr-comment: 'true'` for sticky PR comments).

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

- `devcompass baseline save` / `show` — snapshot today's findings so `analyze --baseline --fail-on high` only fails on new ones
- `devcompass container [target]` — audit Dockerfiles, Compose YAML, OCI/Docker image tarballs, rootfs dirs & OS CVEs (`alias: docker`; also `analyze --container`, `--image`, `--container-tarball`)
- `devcompass polyglot [target]` — scan Python, Go, Rust, Java, and registered custom ecosystems (`aliases: lang, ecosystems`; also `analyze --polyglot`, `--langs`, or `analyze` in non-JS directories)
- `devcompass why <package>` — show every path from the project root to an installed package across `npm`/`pnpm`/`yarn`/`bun` AND Python/Go/Rust/Java lockfiles (`--lang`, `--reach`)
- `devcompass reachability [package]` — trace source import graphs and vulnerable-function call sites (`alias: reach`)
- `devcompass graph` — interactive dependency graph (5 layouts), `--open` to view in a browser
- `devcompass snapshot` / `compare` / `history` / `timeline` — track the health score over time
- `devcompass cve` — manage the optional NVD API key and CVE cache
- `devcompass llm` — configure an AI provider
- `devcompass config` — view/set configuration
- `devcompass clean` — clear cached output

## Limitations

- Whole-tree OSV analysis, `devcompass why`, and `devcompass graph` support `package-lock.json` (v2/v3 including workspaces), `pnpm-lock.yaml`, `yarn.lock`, and text `bun.lock`. Monorepo workspaces (`package.json` `workspaces` and `pnpm-workspace.yaml`) aggregate member dependencies automatically. Binary `bun.lockb` and npm v1 lockfiles report `incomplete` and fall back to direct dependencies.
- `npm audit` (HIGH and CRITICAL findings) applies to npm projects only; automated `devcompass fix` supports `npm`, `pnpm`, `yarn`, and `bun`.
- Unused-dependency and typosquat detection are heuristics (static-import analysis and name-similarity checks) — check before acting on them, especially before removing a package.
- Package names and versions are sent to OSV, the npm registry and GitHub. Source code is never uploaded. AI features are optional and off by default.
- API keys/tokens saved via `devcompass config`/`devcompass cve key` are stored locally, obfuscated, not strongly encrypted — prefer environment variables (`GITHUB_TOKEN`, `OPENAI_API_KEY`, etc.), especially in CI.

## Programmatic API & TypeScript

DevCompass also exports its core engine with shipped declarations ([`types/index.d.ts`](types/index.d.ts)):

```js
const {
  analyze,
  analyzeContainer,
  analyzeEcosystems,
  whyEcosystem,
  registerEcosystemAdapter,
  analyzeReachability,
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

const gate = await checkPackage('express@^4.18.0', { offline: false });
const poly = await analyzeEcosystems('.', { langs: 'python,rust', failOn: 'high' });
const container = await analyzeContainer('.', { tarball: './image.tar.gz', failOn: 'critical' });
const reach = await analyzeReachability('.', { targetPackage: 'lodash', symbols: ['template'], offline: true });
const unused = await analyzeUnusedCode('.', { ignoreTests: true });
const result = await analyze({ projectPath: '.', offline: true });
const policy = evaluatePolicy(result.issues, { failOn: 'high', reachableOnly: true });
```

## Testing & Verification

```bash
npm run lint             # zero-dependency syntax, JSON, LF, and safety checks (259 JS, 10 JSON)
npm run test:coverage    # 472 unit tests via node:test + c8 (--lines 85 gate; 90.05% line coverage)
npm run test:aggressive  # 26 fuzzing, policy-gate, container, polyglot, SARIF/SBOM, traversal, and concurrency checks
npm run benchmark        # reproducible 2,000-node JS, 400-pkg Py/Rs/Go, container tar, AST cache & incremental benchmarks
```

Measured offline benchmark (`npm run benchmark -- --json`, Node `v24.23.0`, `linux-x64`, 2,000 nodes / 3,949 edges, 101 source files):
`loadDependencyGraph`: 19.51 ms · `why` (100 queries): 11.79 ms · `evaluatePolicy` (2,000 SPDX checks): 2.16 ms · SARIF 2.1.0 (50 findings): 4.91 ms · CycloneDX 1.5 (2,000 nodes): 10.42 ms · SPDX 2.3 (2,000 nodes): 8.19 ms · SQLite CVE cache (`getMany` 2,000 pkgs): 0.32 ms · `buildSourceImportGraph` (101 files cold → warm): 60.2 ms → 2.07 ms · `analyze --incremental` (2,000 nodes cold → warm): 511.48 ms → 16.59 ms · `scanContainerConfigs`: 3.5 ms · `inspectImageTarball` (200 OS pkgs): 8.76 ms · `detect+parseEcosystems` (400 Py/Rs/Go): 5.66 ms.

## Documentation

Full flag reference for every command, configuration, architecture notes ([`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)), and FAQ: https://devcompass.ajaythorat.com

Version history: [CHANGELOG.md](CHANGELOG.md). Breaking-change notes (v5.0.0): [MIGRATION.md](MIGRATION.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Good first issues are labeled [`good first issue`](https://github.com/AjayBThorat-20/devcompass/labels/good%20first%20issue).

## License

MIT © Ajay Thorat

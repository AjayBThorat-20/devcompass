# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Versions before 4.0.0: see [docs/archive/CHANGELOG-1.x-3.x.md](docs/archive/CHANGELOG-1.x-3.x.md).

## [7.0.0] - 2026-12-24

### Added

- **Zero-Config Discovery, `scan`, `discover`, `doctor` & Guided `setup` (`src/core/discovery/`, `src/features/doctor/`, `src/features/setup/`, `src/cli/commands/scan.cmd.js`)**:
  - Bare `devcompass` invocations and `devcompass scan [path]` run a unified `ScanPlan` (`buildScanPlan()`) auto-discovering JS/TS manifests/lockfiles, lockfile conflicts, workspaces, frameworks, Dockerfiles/Compose containers, Python/Go/Rust/Java ecosystems, and skipped symlinks while guarding against accidental `/` or `$HOME` scans (`--allow-root-scan`).
  - Added read-only `devcompass discover [path]`, read-only-by-default `devcompass doctor [path]` (checking Node/PM tools, `oxc-parser`, `better-sqlite3`, local advisory index & `0700`/`0600` permissions with opt-in `--fix` and `--check-network`), `devcompass config --explain`, and reversible `devcompass setup <cursor|claude|codex|vscode|ci>` (`--yes` confirmation, workspace `--allowed-root` binding, `--status` live MCP handshake check, `--uninstall`).
- **Direct GitHub Advisory Database Provider & Native Linux RPM Container Support (`src/features/cve/github-advisory.provider.js`, `snapshot-store.js`, `range-matcher.js`, `src/features/container/os-packages.parser.js`)**:
  - Added `devcompass cve sync|status [--archive <path>]` ingesting CC BY 4.0 GitHub Advisory JSON/`.tar.gz` records into atomic SQLite snapshot generations with semver, PEP 440 PyPI, and Go interval matching — enabling fast offline CVE resolution and retiring legacy `npm audit` noise cleanly when synced.
  - Added native Linux RPM SQLite (`rpmdb.sqlite`), binary RPM header blobs (`parseRpmHeaderBlob`), and RPM manifest inventory parsing in container scans (`pkg:rpm/...`), keeping legacy BerkeleyDB `Packages` images marked `incomplete: true`.
- **Volume II Platform Commands (`monitor`, `protect`, `reachability --lang`, `policy`, `team`, `release`)**:
  - `devcompass monitor <watch|check|list|unwatch>` (`src/features/monitor/index.js`, `~/.devcompass/monitor.db`) for baseline drift tracking, CISA KEV promotions, `--fail-on-drift`, and validated HTTPS webhooks.
  - `devcompass protect <run|shim|history>` (`src/features/protect/index.js`, `~/.devcompass/install-audit.jsonl`) for guarded `npm`/`pnpm`/`yarn`/`bun` installs and `bash`/`zsh`/`powershell` shell shims.
  - Cross-language source reachability (`src/features/reachability/cross-lang.analyzer.js`, `devcompass reachability --lang python|go`) with dynamic reflection fallback to `unknown`.
  - Hierarchical org policy engine (`src/core/config/org-policy.js`, `devcompass policy check|explain`) enforcing non-overridable org → team → project floors and `approvedBy` / max-expiry waiver rules (`schema/config-v1.json`).
  - Self-hosted team posture server (`src/features/team/index.js`, `~/.devcompass/team.db`, `devcompass team publish|list|summary|serve`) with localhost binding, timing-safe Bearer auth, payload bounds, and XSS-escaped HTML dashboard.
  - Release Evidence Bundles (`src/features/release/index.js`, `devcompass release bundle|verify|replay`) sealing canonical SHA-256 + optional HMAC-SHA256 digests over scan, CycloneDX, SARIF, SPDX, and advisory snapshots with offline deterministic policy replay.
- **Public API & Verification**:
  - Exported `discoverRepository`, `buildScanPlan`, `runDoctor`, `runSetup`, `evaluateHierarchicalPolicy`, `watchProject`, `checkWatch`, `diffInventories`, `runProtectedInstall`, `createTeamServer`, `createEvidenceBundle`, `verifyEvidenceBundle`, `replayEvidenceBundle`, and `analyzeCrossLangReachability` in `src/index.js` + `types/index.d.ts`.
  - Added automated README metric & Exit Codes table verification (`npm run docs:sync` / `docs:check` via `scripts/sync-docs-metrics.js` wired into `.github/workflows/ci.yml`), expanded unit tests (`step32`–`step36`), and upgraded `test/integration/aggressive-suite.js` with 20x parallel CLI SQLite concurrency checks.

### Fixed & Hardened

- Unified tri-state policy option resolution & MCP/API parity (`src/core/config/scan-options.js`), coverage gap reporting, conservative `--reachable-only` (`coverageComplete === true`), separated `verifyTargetedVulnerabilities` buckets (`fix/index.js`), multi-PM (`yarn.lock`, `pnpm-lock.yaml`, `bun.lock`) integrity + occurrence verification and mid-install rollback in `devcompass check`, MCP framing/timeout/concurrency/`allowedRoots` bounds, `BackupRestorer` allowlist & `cleanOldBackups` exclusion, non-fabricated uncached AI context (`healthScore: null`), `0700`/`0600` home/DB permissions + `--*-stdin` secret helpers (`read-secret.js`), stored DB key priority, and removal of deprecated `async-executor.js`.
- **Canonical Coverage Contract & Zero-Config Tri-State Parity (`src/core/services/coverage.js`, `src/core/discovery/scan-plan.js`, `src/features/analyze/index.js`, `src/features/mcp/tools.js`)**: unified versioned coverage (`applicable`, `completed`, `partial`, `skipped`, `failed`, `notApplicable`, `gaps`, `engines`, `advisoryGeneration`) across `analyze`, `monitor`, `team`, `release`, and renderers; switched `analyze` and MCP `devcompass_analyze` engine options to tri-state (`undefined` = auto via `ScanPlan`, `true` = requested, `false` = disabled) with origin tracking; stopped `default.renderer.js` and `markdown.renderer.js` from reporting "healthy / No issues found" when security coverage is incomplete (`P2-01`, `P2-04`).
- **Package Guard Coverage & Audit Secret Redaction (`src/features/protect/index.js`, `src/features/preinstall/index.js`, `src/features/preinstall/tree-resolver.js`, `src/cli/commands/protect.cmd.js`)**: covered install aliases, manifest-only/CI/frozen-lockfile installs, workspace/flag-with-value parsing, and `--` separators across `npm`/`pnpm`/`yarn`/`bun`; rejected ambiguous/global/conflicting commands fail-closed instead of labeling them protected; preserved wrapper PM and allowed passthrough flags into preflight/install execution; separated `manifestRestored` vs `dependencyRollbackExact`/`dependencyStateRestored` recovery reporting; expanded bash/zsh guard shim; redacted credentials/tokens/URL userinfo from `~/.devcompass/install-audit.jsonl` (`0600`) with rotation (`P0-01`, `P1-07`).
- **Cross-Language Reachability False-Negative Fixes & Conservative Semantics (`src/features/reachability/cross-lang.analyzer.js`, `src/features/analyze/index.js`)**: added Python distribution-to-module mapping (`PyYAML` → `yaml`, `Pillow` → `PIL`, etc.), multiline parenthesized/backslash imports, local module re-exports, comment/string stripping, and optional `python3 -B` AST parsing (JS tokenizer fallback otherwise); added lexer-aware Go comment/string handling, dot-import resolution, blank-import init side-effect and build-constraint detection; enforced conservative `unknown` (`coverageComplete: false`) whenever completeness gaps exist; wired positive/unknown-only cross-language evidence into `analyze` (`P0-02`, `P1-08`).
- **Monitoring Complete-Baseline Preservation & Retriable Webhooks (`src/features/monitor/index.js`, `src/cli/commands/monitor.cmd.js`)**: read canonical `metadata.coverage` instead of only `metadata.incomplete`; separated `baseline`, `last_complete`, and `last_attempt` snapshots with monotonic `scan_sequence` and `check_runs` idempotency keys; refused to overwrite complete baselines or emit `resolved` on incomplete/scope-incompatible scans (exiting `2`); emitted distinct `new-finding`, `kev-promotion`, `severity-escalation`, `resolved`, `incomplete`, `recovery`, and `delivery-failure` events; added exponential-backoff webhook retries and opt-in `startMonitorScheduler()` helper (`P0-03`, `P1-06`).
- **Unified Immutable `EffectivePolicy` Hierarchy (`src/core/config/org-policy.js`, `src/core/config/scan-options.js`, `src/core/config/project-config.js`, `schema/config-v1.json`, `src/features/analyze/collectors/index.js`, `src/cli/commands/policy.cmd.js`)**: added strict schema validation for org/team policies; enforced merged org+team waiver governance (including `id`-based `unwaivablePackages`/`unwaivableRules` parsing, `allowedApprovers`, `scope`, `createdAt`, and strictest `maxWaiverDays`) and mandatory `requiredChecks`; added `"reachability"` to valid `checks` keys; differentiated `policy explain` (config only) from `policy check` (full scan evaluation) (`P0-04`).
- **Release Evidence Bundle v2, Auth Separation & Full-Input Replay (`src/features/release/index.js`, `src/cli/commands/release.cmd.js`)**: stored complete normalized `policyInputs`, `coverage`, `scanPlan`, `identity` (commit SHA + fingerprints), and content-addressed advisory provenance/summaries (`advisoryContentDigest`, `matchedAdvisories`); separated `integrityValid` from HMAC-SHA256 / Ed25519 `authenticated` verification (`--require-signature`, `--key-id`); preserved recorded exit codes in `release bundle`; replayed full package inventory, `onlyDirect`, `baseline`, hierarchy violations, and incomplete coverage deterministically (`P0-05`, `P1-10`).
- **Offline Advisory DB Integration & Ingestion Safety (`src/features/cve/snapshot-store.js`, `github-advisory.provider.js`, `range-matcher.js`, `vulnerability-checker.js`, `src/features/analyze/collectors/index.js`, `cve.collector.js`, `src/features/ecosystems/index.js`)**: resolved advisory capability (`fresh-local`, `stale-local`, `network-fallback`, `missing`) prior to collector selection so offline `npm` and polyglot scans use local snapshots without network enrichment calls while marking missing/stale/partial/`GIT`-range scans `incomplete`; tracked `expected`/`accepted`/`rejected`/`filtered` counts, SHA-256 checksums, and partial reasons during archive ingestion while preserving strict atomic rollback on direct `ingestOsvRecords()` errors (`P0-06`, `P1-09`).
- **Team Posture Hardening, Setup Safety & Doctor Diagnostics (`src/features/team/index.js`, `src/cli/commands/team.cmd.js`, `src/features/setup/index.js`, `src/cli/commands/setup.cmd.js`, `src/features/doctor/index.js`)**: stored canonical coverage and composite `(org_id, repo_id, project_name, component, branch)` keys with deterministic `rowid` tie-breaking; refused unauthenticated non-loopback binds; added RBAC/org-scoped tokens, audit logging, rate limiting, retention pruning, and online SQLite backup; stamped managed CI workflows with SHA-256 ownership headers blocking accidental delete/overwrite of user or modified workflows; validated configured MCP executable/pinning/roots with optional live stdio handshake; expanded `doctor` native module, `monitor.db`/`team.db`, and cache-writability checks (`P1-01`–`P1-05`, `P2-02`, `P2-03`).
- **Tests**: updated `test/unit/step36-v63x-v700-platform.test.js` for conservative cross-language reachability and added `test/unit/step37-v701-audit-stabilization.test.js` covering P0-01..P0-06, P1-01..P1-10, and P2-01..P2-04.
- **Rev02 Re-Audit Closures (`test/unit/step38-v701-rev02-reaudit.test.js`)**:
  - **Canonical Coverage & Monitor (`src/core/services/coverage.js`, `src/features/monitor/index.js`)**: made `isCoverageComplete({})` fail closed (`false`); derived `complete`/`allChecksComplete`/`gaps` directly from normalized `engines` state (fixing absent required `scanPlanEngines` and failed `collectorStatus` without `incompleteById`); added one-time `baseline-initialized` recovery when the initial watch baseline was incomplete; persisted original `exit_code`/`result_json` in `check_runs` for accurate `idempotencyKey` replay; moved baseline diffing inside `recordTxn.immediate()` for concurrent safety.
  - **Package Guard, Workspace & Audit (`src/features/protect/index.js`, `src/features/preinstall/tree-resolver.js`)**: discovered workspace member dependencies via `loadWorkspacePackages()` during manifest installs (closing empty-root workspace bypass) and refused unresolvable workspace declarations; routed bare/flag-only `yarn`/`pnpm`/`bun` calls through the guard shim; enforced containment on `--prefix`/`-C`/`--cwd`/`--lockfile-dir`/`--workspace`; copied `pnpm-workspace.yaml` and contained workspace member manifests into isolated preflight `tempDir`; enforced strict symmetric expected occurrence path & count checks; switched audit log redaction to recursive `redactDeep()`.
  - **Policy Parity, MCP Trust Boundary & Explicit CLI (`src/features/preinstall/preinstall.checker.js`, `src/cli/commands/check.cmd.js`, `src/features/mcp/server.js`, `src/features/mcp/tools.js`, `src/cli/commands/analyze.cmd.js`)**: replaced preinstall's local `resolveEffectivePolicy()` with the central hierarchy resolver (enforcing org/team floors, `requiresStrict`, licenses, and waiver/policy violations); confined caller-supplied MCP `orgPolicy`/`teamPolicy` paths to `allowedRoots` and refused overriding server/env-bound trusted policies; updated explicit `devcompass analyze` CLI to tri-state zero-config parity (`--no-unused-code`, `--no-container`, `--no-polyglot`).
  - **Offline Advisory Cache Bypass, Release Snapshot & Archive Error Safety (`src/features/cve/vulnerability-checker.js`, `src/features/ecosystems/index.js`, `src/features/cve/snapshot-store.js`, `src/features/cve/github-advisory.provider.js`, `src/features/release/index.js`, `src/cli/commands/release.cmd.js`)**: resolved local-generation mode before reading unversioned per-package `cacheManager` so newer/stale/partial generations always take effect offline for both `npm` and polyglot scans; fixed `strict` archive error propagation in `syncFromArchiveStream()`; added `exportActiveGenerationSnapshot()` and optional `--embed-advisory-snapshot` checksummed full-snapshot export in release evidence bundles; separated `mode: 'hypothetical-override'` from `'enforcement-replay'` while preserving hierarchy violations.
  - **Real `npm`/`pnpm` Preflight, `fix` Policy Parity & Labeled Reachability Corpus (`src/features/preinstall/tree-resolver.js`, `src/features/fix/index.js`, `src/cli/commands/fix.cmd.js`, `test/unit/step39-real-preflight-and-corpus.test.js`)**: added isolated `pnpm --lockfile-only --ignore-scripts` preflight resolution alongside `npm` (forwarding `env` cleanly and refusing `yarn`/`bun` substitution); wired `orgPolicy`/`teamPolicy` and mandatory `requiresStrict` enforcement through `runFix()` and `fix.cmd.js` (pre-fix and post-fix scans + `--allow-incomplete` block); verified real `npm 10.9.8` and `pnpm 12.10.1` against an isolated loopback HTTP mock registry (transitive resolution, exact `sha512` SRI match, `postinstall` never executed) plus a labeled Python (native AST + JS fallback) and Go reachability corpus.
  - **GitHub Action Tri-State/Policy Parity, Legacy `monitor.db` Migration Fix & Operational Verification (`action.yml`, `src/features/monitor/index.js`, `test/unit/step40-action-migrations-and-rate-limit.test.js`)**: switched `container`/`polyglot` defaults to tri-state `''`, added tri-state `unused-code` plus `org-policy`/`team-policy` inputs (`--no-container`, `--no-polyglot`, `--no-unused-code`, `--org-policy`, `--team-policy`), and guarded empty `--fail-on` (keeping `version` default at `7.0.0`); moved `idx_drift_idem` creation below the additive `ALTER TABLE drift_events` migration in `monitor/index.js` so pre-v7.0.1 `monitor.db` upgrades preserve rows without `SQLITE_ERROR`; verified legacy `team.db`/`monitor.db`/`advisory-index.db` migrations, `team` HTTP `429` rate limiting and online backup restore, and real `npm` isolated workspace-monorepo preflight.
  - **CLI, Action, Types, Monitor Webhook & `why()` Parity (`test/unit/step42-cli-types-monitor-release-parity.test.js`)**: persisted webhook delivery outcome on `check_runs` for idempotent replay and removed planned-engine fallback in `monitor/index.js`; exported `getWatchStatus` & `startMonitorScheduler` from `src/index.js` and updated `types/index.d.ts` (`orgPolicy`, `teamPolicy`, `jobPolicy`, `coverage`, `discovery`, `scanPlan`, `advisoryIndex`, `allowedRoots`, `truncated`); added `policy`/`release`/`team` CLI parity flags & subcommands (`--ed25519-*`, `--expected-advisory-generation`, `--tokens-file`, `prune`, `backup`, license/reachability/tri-state toggles) and forwarded tri-state engine toggles inside `createEvidenceBundle()`; added `fail-on-unknown-license`, `fail-on-invalid-license`, `offline`, and tri-state `reachability` (`--no-reachability`) to `action.yml`; softened `"Installed safely"` message in `preinstall/index.js` and exposed `dependencyRollbackExact` in `fix/index.js`; added `truncated` indicator on `why()` entries; documented `6.x → 7.0.0 / 7.0.1` changes in `MIGRATION.md`.
  - **Hardening, Journal Recovery, MCP Cancellation & Packed Tarball Smoke (`test/unit/step43-hardening-and-tarball-smoke.test.js`)**: enforced `maxArchiveBytes` (512 MiB default) on `syncFromUrl()` content-length and stream bytes; added advisory staleness/partial diagnostics and `setup` status summary to `doctor/index.js`; narrowed `setup/index.js` CI detection away from unrelated comments; persisted pre-mutation `status: 'applying'` journal inside `FixSessionManager` with `findPendingSessions()` recovery discovery; included ignore expiries and `orgPolicy`/`teamPolicy` hashes in `incremental-cache.js` `policyHash` (forwarded from `analyze/index.js`); suppressed late JSON-RPC responses for MCP `notifications/cancelled`; verified packed npm tarball extraction running `bin/devcompass.js --version`.
  - **Final Audit Polish (`test/unit/step44-final-audit-polish.test.js`)**: expanded `protect.redactSensitiveString()` to cover AWS `AKIA*` keys, `Basic` auth headers, `gh[pousr]_*` tokens, and inline `key=value` secrets; updated `setup --status` to validate configured MCP entries (executable, version pin, `--allowed-root`); forwarded OSV `ecosystem_specific.imports[].symbols` / `vulnerableSymbols` onto polyglot security issue metadata in `ecosystems/index.js`.
  - **5-Document Cross-Audit P0 & P1 Bug Fixes (`test/unit/step41-all-docs-p0-p1-fixes.test.js`)**: enforced org/team `requiresStrict` across `preinstall.checker.js` early exits and batch resolution (`checkPackagesBeforeInstall`), `scan-options.js` (`failOnIncomplete: false`), `monitor/index.js` (plus `missing-advisory-generation` check, recovery/resolved webhook delivery, `--org-policy`/`--team-policy` in `monitor.cmd.js`), and `release/index.js` (`isCoverageComplete`, strict lock on `policyOverride`, manifest/keyId consistency); fixed `org-policy.js` inverted `allowLicenses` conflict check, waiver-only `policyConfigured`, `DEVCOMPASS_ORG_POLICY`/`DEVCOMPASS_TEAM_POLICY` anti-shadowing, and expanded `cliDisableMap`; fixed `protect/index.js` bash/zsh shim `_dc_skip` flag bypass and `--filter`/`-F` containment; added `pkg:rpm/` OS classification to CycloneDX & SPDX; declared direct dependency `@sigstore/protobuf-specs` in `package.json`/`package-lock.json`; fixed `release.yml` `--paginate --slurp` & ordered `github-actions` check-run selection; wired offline local advisory DB lookup into `container/index.js`; forwarded trusted policies into MCP `devcompass_check_package`/`devcompass_fix_plan` and `FixExecutor`; fixed `team.cmd.js` `--org default` filtering and added `MAX_BODY_BYTES` cap on `/api/v1/admin/prune`; fixed `coverage.js` fail-closed `status`/`gaps`, `range-matcher.js` unknown range types & space-separated clauses, `github-advisory.provider.js` `hasReadySnapshot` partial check, `core/graph/index.js` `npm-shrinkwrap.json`, `incremental-cache.js` & `analyze/index.js` `advisoryGeneration`/`tsconfig.*.json` keys + atomic `summaryFile`, `source-scanner.js` truncation reporting, `script-scanner.js` secret redaction, `registry-client.js` `fetchBatch` options forwarding, `cross-lang.analyzer.js` aliased Python re-exports, `setup/index.js` cross-OS VS Code path + `realpathSync` + atomic write + failed-handshake backup restore, `scan.cmd.js` flag parity, `cve test` non-zero exit code & stdin error exit `3` parity, and refreshed `SECURITY.md` (`7.x`) and `docs/ARCHITECTURE.md`.
- **Cross-Platform CI Fixes (`src/features/setup/index.js`, `test/unit/step43-hardening-and-tarball-smoke.test.js`)**: replaced `where`/`which` subprocess probe with a pure-JS `PATH`/`PATHEXT` lookup in `checkExecutableAvailable()` (eliminating Windows timeouts) and switched the `step43` `npm pack` smoke test to `cross-spawn` with a temp-dir npm cache.

## [6.0.2] - 2026-12-17

### Security & Reliability

- **Full Sigstore TUF/Rekor + Signer Identity Verification (`provenance.verifier.js`, `preinstall.checker.js`, `preinstall/index.js`)**: integrated `@sigstore/verify@^3.1.1`, `@sigstore/tuf@^4.0.2`, and `@sigstore/bundle@^4.0.0` (compatible with Node `^20.19.0 || >=22.12.0`), caching Sigstore TUF `TrustedRoot` under `$DEVCOMPASS_HOME/cache/sigstore-tuf`, enforcing Fulcio X.509 chains, CT SCTs, Rekor inclusion SET/Merkle proofs, and workflow SAN + OIDC issuer identity policies, while reporting separate `signatureValid`, `chainTrusted`, `identityMatched`, `digestMatched`, and `complete` booleans.
- **Full-Tree Pre-Install Resolution & Integrity Rollback (`tree-resolver.js`, `registry-client.js`, `package-spec.js`, `preinstall.checker.js`, `preinstall/index.js`)**: reads configured default and `@scope:registry` mirrors from `.npmrc` and `npm_config_registry` env overrides, aligns `resolveTargetVersion` range matching with npm (`dist-tags.latest` preference and exact-vs-range disambiguation), resolves transitive dependencies in isolated temporary directories via `npm install --package-lock-only --ignore-scripts`, screens every resolved transitive package before installing, and verifies post-install `package-lock.json` integrity with automatic manifest/lockfile rollback on mismatch.
- **`devcompass fix` Pre-Install Screening & Tight Overrides (`fix.executor.js`, `npm.executor.js`, `package-diff.js`, `preview.renderer.js`, `progress.renderer.js`, `fix.cmd.js`)**: screens `update`, `override`, and `replace` target specs through `checkPackageBeforeInstall` before invoking package managers, and writes exact pinned overrides (or opt-in `^` via `--caret-overrides`) instead of unbounded `>=` ranges.
- **Tarball Streaming Limits, Base-256 Parsing & Truncation Safety (`source-scanner.js`, `preinstall.checker.js`)**: replaced custom async tar reading with `tar-stream@^3.3.0`, added binary base-256 size decoding alongside octal headers, retained `package.json`, install hooks, and manifest entrypoints ahead of file-count limits while surfacing `truncated` / `incomplete` flags instead of silent truncation, and streamed tarball HTTP downloads with abort enforcement past configurable `maxTarballBytes`.
- **Publish-Order Downgrades & Workspace Dependency Confusion (`registry-client.js`, `supply-chain.analyzer.js`, `workspaces.js`)**: restricted `provenanceDowngrade` and `maintainerTransfer` checks strictly to versions published chronologically prior to the inspected version, and passed discovered monorepo `localWorkspaceNames` into `detectDependencyConfusionRisk`.

## [6.0.1] - 2026-12-16

### Security & Correctness

- **Fail-Closed Policy & CI Gates (`policy-gate.js`, `analyze`, `action.yml`, `container`, `polyglot`)**: gated scans (`--fail-on`, `--fail-on-license`, `--fail-on-unknown-license`, `--fail-on-invalid-license`, `--ci`) now exit `2` by default when security collectors or dependency graphs are incomplete/skipped, with explicit `--allow-incomplete` (`policy.allowIncomplete`) opt-out; confirmed policy violations still exit `1` and `action.yml` defaults `fail-on-incomplete` to `'true'`.
- **Honest Sigstore Provenance & Safe `--install` (`provenance.verifier.js`, `preinstall.checker.js`, `preinstall/index.js`)**: stopped claiming full crypto/Rekor verification without trust-chain validation (`trustChainChecked: false`, `'signature valid, trust chain not checked'`), marked missing subject versions/digests/offline attestations `incomplete: true`, blocked remote URL specs unless `--allow-remote` is passed, pinned `check --install` to exact resolved `name@version` with `--ignore-scripts`, and refused `--install` on incomplete checks.
- **Incremental Cache Expiry & Isolation (`incremental-cache.js`, `analyze/index.js`)**: excluded non-reusable `container` and `polyglot` collectors from incremental caching and preserved original `fetchedAt`/`expiresAt` windows across cache hits and CVE diff reuses.
- **Strict Reachability Coverage & CycloneDX VEX (`source-graph.builder.js`, `reachability.analyzer.js`, `cyclonedx.renderer.js`)**: tracked AST parse errors, unresolved local/alias imports, and missing entry points so incomplete graphs report `unknown` instead of `not-imported`, and suppressed CycloneDX VEX `not_affected` (`code_not_reachable`) claims unless reachability coverage is complete.
- **Remediation Verification & Rollback Safety (`fix/index.js`, `npm.executor.js`)**: checked `collectorStatus.cve.status` (and `security` for NpmAudit) on pre-fix and post-fix scans, inspected unfiltered issues (`_allIssuesBeforeIgnores`), enforced plain-`fix` exit `2` on incomplete/unfixed CVEs with session retention for `devcompass fix undo`, cleaned fix-created lockfiles on `--verify` rollback via `npm ci`, restored `package.json` on failed overrides, and raised PM execution timeouts to `180s`.
- **Ecosystems, Container & Lazy `oxc-parser` (`python.adapter.js`, `image.tar.js`, `container/index.js`, `ast-code.scanner.js`)**: added Python `-c`/`--constraint` and `--requirement=` support while flagging missing/circular includes as incomplete, marked RPM/unsupported OS container images lacking APK/DPKG databases `incomplete: true`, and made `oxc-parser` lazy-loaded so unsupported/blocked native binaries degrade gracefully without crashing `analyze`.
- **CI, Release & Process Hygiene (`ci.yml`, `release.yml`, `action.yml`, `process-manager.js`, `bin/devcompass.js`, `supply-chain.analyzer.js`)**: gated npm publishing behind CI check-run verification and full coverage+aggressive test runs, pinned `action.yml` to `6.0.1` and `release.yml` to `npm@11.11.0`, tested `ubuntu-latest` Node `20.19.0`/`22.12.0` engine floors with Windows symlink guards in `step18`, centralized DB SQLite cleanup in `processManager`, standardized CLI input/AI error exit code `3`, and flagged partial `fetchBatch`/`npm audit` failures as incomplete.

## [6.0.0] - 2026-12-15

### Added

- **Extensible Multi-Language Ecosystem Platform (`devcompass polyglot [target]` / aliases `lang`, `ecosystems`, `src/features/ecosystems/`)**:
  - **Custom Adapter Registry (`src/features/ecosystems/registry.js`)**: standardizes `detect(projectPath)` and `parse(projectPath)` across built-in adapters and third-party/custom adapters via `registerEcosystemAdapter(adapter)` / `listEcosystemAdapters()`.
  - **Python (`python.adapter.js` — OSV `PyPI`, `pkg:pypi/...`)**: parses `poetry.lock`, `uv.lock`, `Pipfile.lock`, recursive `requirements*.txt` (`-r` includes + line numbers), `pyproject.toml` (`[project]` + `[tool.poetry]`), PEP 503 name normalization, and local `.venv`/`venv` `*.dist-info/METADATA` licenses.
  - **Go (`go.adapter.js` — OSV `Go`, `pkg:golang/...`)**: parses `go.mod` (`// indirect`, `replace` upstream fork & local `./path` exclusions), `go.sum`, and `go.work` multi-module workspaces.
  - **Rust (`rust.adapter.js` — OSV `crates.io`, `pkg:cargo/...`)**: builds full transitive crate graphs from `Cargo.lock` v1–v4 and `Cargo.toml` workspaces (`workspace.dependencies` / `dev-dependencies`), falling back safely with `incomplete: true` when `Cargo.lock` is missing.
  - **Java (`java.adapter.js` — OSV `Maven`, `pkg:maven/...`)**: parses multi-module `pom.xml` (`${...}` property interpolation + `<dependencyManagement>` + `<scope>test</scope>`), `gradle.lockfile`, `build.gradle`/`build.gradle.kts`, and `gradle/libs.versions.toml` catalogs.
  - **Polyglot Orchestration & `why` Path Tracing (`src/features/ecosystems/index.js`, `src/cli/commands/why.cmd.js`)**: batch-queries OSV per ecosystem via SQLite `cacheManager.getMany`/`setMany`, enriches CVEs with CISA KEV + FIRST EPSS + ecosystem-specific remediation hints, traces multi-language dependency chains via `whyEcosystem()` (`devcompass why <pkg> [--lang ...]`), evaluates policy gates & `.devcompass-baseline.json`, and exports SARIF 2.1.0, CycloneDX 1.5 (`type: 'library'` + language/ecosystem PURLs), SPDX 2.3, JSON, and Markdown.
- **Unified `analyze`, `FixPlanner`, Reachability Guard, MCP, Action & Public API**:
  - Added opt-in `polyglot` collector (`src/features/analyze/collectors/polyglot.collector.js`, `analyze --polyglot`, `--langs <list>`, `checks.polyglot`), plus automatic non-JS fallback in `runAnalyze()` when `package.json` is absent and Python/Go/Rust/Java manifests exist (leaving missing/empty dirs throwing `'No package.json found in project directory'`).
  - Isolated polyglot keys in `IssueCollector` (`addPolyglotIssues`), guarded `metadata.kind === 'ecosystem'` as manual `'review'` in `FixPlanner` (and preserved `direct`/`via` context in `issue-context.js` and `reachability.analyzer.js` so `--reachable-only` never misclassifies polyglot CVEs as unimported JS packages).
  - Added 9th MCP tool `devcompass_polyglot` (+ `includePolyglot`/`polyglotLangs` on `devcompass_analyze`), added `polyglot`/`langs` inputs & bumped `action.yml` default major version to `6`, added `"polyglot"` to `schema/config-v1.json`, bumped version to `6.0.0`, and exported `analyzeEcosystems`, `whyEcosystem`, `registerEcosystemAdapter`, and `listEcosystemAdapters` in `src/index.js` + `types/index.d.ts`.

### Fixed

- **TypeScript Path Aliases, Next.js App Router & Knip `--production` Accuracy**: added `loadTsPathResolver` (`tsconfig.json`/`tsconfig.app.json`/`tsconfig.base.json`/`jsconfig.json` `paths` + `baseUrl` with JSONC `extends` support and AST cache invalidation), Next.js App/Pages Router entries + `'use server'` Server Action entrypoints across `src/features/unused/ast-code.scanner.js` and `src/features/reachability/source-graph.builder.js`; updated `buildEffectiveKnipConfig(..., { production })` in `knip.runner.js` to append Knip `!` production markers so `--production` never marks imported production dependencies unused, and ignored `postcss-load-config` JSDoc type imports in `data/knip-config.json`.
- **Streaming Large-Tarball Source Inspection, OSV+NpmAudit Messages & Fix/Graph Polish**: added streaming tar entry extraction (`extractTarballEntriesAsync` / `scanTarballBufferAsync` in `src/features/security/source-scanner.js` and wired into `preinstall.checker.js` with 30s download timeout) so >16 MB packages like `next` no longer fail with `Cannot create a Buffer larger than 16777216 bytes`; preserved descriptive OSV advisory summaries and metadata during `OSV+NpmAudit` merges in `IssueCollector`; deduplicated multi-version transitive `"overrides"` hints in `preview.renderer.js`; raised `npm audit --json` timeout (`60s`); and displayed clean resolved paths for external `graph -o` destinations outside project root.

### Verified

- Added `test/unit/step28-v600-polyglot.test.js` and `test/unit/step29-v600-realworld-fixes.test.js`, extended `scripts/benchmark.js` (`detect+parseEcosystems(400 Py/Rs/Go)`: `5.47 ms` on Node `v24.23.0` `linux-x64`), and updated `step20`, `step22`, and `test/integration/aggressive-suite.js` (`462` unit tests across `25` suites with `90.03%` line coverage, `26` aggressive checks, and `258` JS / `10` JSON lint checks).

## [5.6.0] - 2026-12-14

### Added

- **Container Security engine (`devcompass container [target]` / alias `docker`, `src/features/container/`)**:
  - **Dockerfile / Containerfile & Compose manifest auditor (`dockerfile.scanner.js`)**: parses multi-stage Dockerfiles (`# escape=` directives + line continuations), `.dockerignore` build-context hygiene, and Compose YAML manifests (`docker-compose*.yml`, `compose*.yml`) without new runtime dependencies. Flags root runtime users across final/inherited stages (ignoring `scratch` / `distroless:nonroot` / `chainguard`), floating `:latest`/omitted tags, unpinned image digests, hardcoded secrets with guaranteed `<redacted>` output masking, disabled TLS (`NODE_TLS_REJECT_UNAUTHORIZED=0`), cleartext `http://` artifact downloads, `curl|sh` pipe-to-shell, unsafe npm `--unsafe-perm`, privilege escalation (`sudo`/`chmod 777`), exposed control/SSH/Telnet ports (`22`/`23`/`2375`/`9229`/`5005`), retained apt/apk/yum caches, missing `HEALTHCHECK`, missing/incomplete `.dockerignore`, and Compose `privileged: true`, `/var/run/docker.sock` mounts, host namespaces, and `cap_add` (`ALL`/`SYS_ADMIN`).
  - **Zero-dependency streaming image tarball, OCI layout, rootfs & runtime inspector (`image.tar.js`)**: streams POSIX USTAR, PAX extended headers (`>100` char paths), base-256 sizes, and gzipped Docker `docker save` archives or OCI image layouts in O(1) memory (`stream.Writable` + `zlib.createGunzip` auto-detect), applies `.wh.*` and `.wh..wh..opq` whiteouts across stacked layers, extracts bundled `node_modules/*/package.json` manifests + image config risks (`User`, `Env` secret redaction, `Healthcheck`), supports extracted Linux rootfs trees (`inspectImageDirectory`), and safely invokes `docker`/`podman save -o` with image-reference argument/metacharacter validation (`inspectLocalRuntimeImage`).
  - **Linux distro & OS package OSV + KEV/EPSS scanning (`os-packages.parser.js`, `osv.client.js`, `src/features/container/index.js`)**: detects Alpine (`Alpine:vX.Y`), Debian (`Debian:N` via `/etc/os-release` / `/etc/debian_version` codenames), Ubuntu, Wolfi, Chainguard, AlmaLinux, Rocky, RHEL, and Amazon Linux; parses Alpine `/lib/apk/db/installed` and Debian/Ubuntu/Distroless `/var/lib/dpkg/status` (+ `status.d/*`) into normalized PURLs (`pkg:apk/...`, `pkg:deb/...`); extends `osvClient` + `cacheManager` SQLite caching for multi-ecosystem batch queries (including Debian source-package lookup deduplication + `IMPORTANT`/`MODERATE`/`NEGLIGIBLE` severity mapping); and enriches findings with CISA KEV, FIRST EPSS, upgrade hints, SARIF 2.1.0, CycloneDX 1.5 (`operating-system` components + PURLs), SPDX 2.3, JSON (`schemaVersion: 1`), and Markdown outputs.
- **Unified `analyze`, `FixPlanner`, `action.yml`, MCP & Public API integration**: added opt-in `container` collector (`src/features/analyze/collectors/container.collector.js`, `analyze --container`, `--image <ref>`, `--container-tarball <file>`), isolated OS-vs-npm package keys inside `IssueCollector`, guarded container findings as manual `'review'` only in `FixPlanner` (never auto-upgraded via npm), added `checks.container` to `schema/config-v1.json`, added the 8th MCP tool `devcompass_container` (+ `includeContainer`/`containerImage`/`containerTarball` on `devcompass_analyze`), added `container`/`image`/`container-tarball` inputs to `action.yml`, and exported `analyzeContainer` in `src/index.js` and `types/index.d.ts`.

### Verified

- Added `test/unit/step27-v560-container.test.js`, extended `scripts/benchmark.js` (`scanContainerConfigs`: `15.41 ms`, streaming `inspectImageTarball` 200 OS pkgs: `38.26 ms` on Node `v24.23.0` `linux-x64`), and updated `step20`, `step22`, and `test/integration/aggressive-suite.js` (`453` unit tests passing across `23` suites with `91.15%` line coverage, `24` aggressive contract checks, `248` JS / `10` JSON lint checks, and `devcompass-5.6.0.tgz` `npm pack --dry-run` clean with `193` files).

## [5.5.0] - 2026-12-14

### Added

- **Incremental scanning & lockfile dependency diffing (`src/core/services/incremental-cache.js`, `analyze --incremental` / `--no-incremental` / `--cache-ttl <seconds>`)**: computes independent cryptographic dependency (`package.json`, workspace manifests, active lockfile, `devcompass.config.json`, `node_modules` markers) and source-tree fingerprints plus lockfile graph snapshots under `~/.devcompass/cache/incremental/`. When `--incremental` (or `devcompass.config.json` `cache.incremental`) is enabled, unchanged dependency collectors and complete source collectors are reused within TTL without repeating lockfile parses, Knip runs, or registry/OSV traffic — while source-only edits re-run source checks only, dependency updates diff added/updated/removed packages so CVE scans query only changed `name@version` targets, and failed/partial collector states are never reused.
- **Content-addressed per-file AST cache (`src/shared/utils/ast-cache.js`)**: persists `oxc-parser` AST analysis summaries (`reachability` import/call graphs and `unused` dead-function/export metadata) under `~/.devcompass/cache/ast/` keyed by `relPath`, file `size` + `mtimeMs` + SHA-256 content digest, and workspace config — eliminating redundant file reads and double AST parses inside `scanAstUnusedCode` (`--no-cache` bypasses all caches; `devcompass clean --cache` cleans `ast/` and `incremental/` stores too).
- **Schema, MCP, Action & TypeScript integration**: added `cache: { incremental, ttlSeconds }` validation in `src/core/config/project-config.js` + `schema/config-v1.json`, `incremental` and `cacheTtlSeconds` inputs on `devcompass_analyze` (plus `noCache` on `devcompass_reachability` / `devcompass_unused_code`) in `src/features/mcp/tools.js`, `incremental` / `cache-ttl` inputs in `action.yml`, and `incremental` / `astCache` declarations in `types/index.d.ts`.

### Changed & Optimized

- **Batch SQLite CVE caching (`src/features/cve/cache.manager.js`, `vulnerability-checker.js`)**: replaced per-package `SELECT` and auto-committed `INSERT` loops with `getMany()` and single-transaction `setMany()`, cutting 2,000-package cache reads to `0.38 ms` and writes to `44.08 ms`.
- **SPDX AST & verdict memoization (`src/core/utils/spdx.js`, `src/core/services/policy-gate.js`)**: bounded AST LRU cache + per-run license verdict caching cuts 2,000-package `evaluatePolicy()` runtime from ~`14.9 ms` to `2.35 ms`.
- **Measured benchmarks (`scripts/benchmark.js`, Node `v24.23.0`, `linux-x64`, 2,000 nodes / 101 source files)**: `buildSourceImportGraph` `55.75 ms` (cold) → `2.07 ms` (warm AST cache); offline `analyze --incremental` `504.17 ms` (cold) → `17.1 ms` (warm).

### Verified

- Added `test/unit/step26-v550-incremental.test.js` and updated `step20-section5-and-coverage.test.js` (`447` unit tests passing across `22` suites with `91.48%` line coverage, `22` aggressive contract checks, and `241` JS / `10` JSON lint checks).

## [5.4.1] - 2026-12-13

### Fixed

- **CI `version-guard` release tag race & Node 24 action upgrades (`.github/workflows/*.yml`, `action.yml`)**: updated `version-guard` in `.github/workflows/ci.yml` to verify whether an existing `v<version>` tag and published npm `gitHead` point to the exact `HEAD` commit (preventing false failures when `main` and a release tag are pushed together), passed workflow context via `env:` instead of inline shell interpolation, and upgraded pinned action SHAs across all workflows and `action.yml` to Node 24 (`actions/checkout@v7.0.1`, `actions/setup-node@v7.2.0`, `actions/upload-artifact@v7.0.2`, `actions/github-script@v9.0.0`, `github/codeql-action@v4.39.6`, `ossf/scorecard-action@v2.6.0`).
- **Package & upstream docs alignment (`llms.txt`, `README.md`)**: updated `llms.txt` to list all 7 MCP tools (including `devcompass_reachability`) and aligned `README.md` unit test count (`441` unit tests across `21` suites, `91.31%` line coverage) and CI regression tests (`step11-nocache-sbom-action-lint.test.js`).

## [5.4.0] - 2026-12-13

### Added

- **Vulnerability Reachability engine (`devcompass reachability [package]` / alias `reach`, `src/features/reachability/`)**: builds AST-backed JS/TS/JSX/TSX source import & call-site graphs via `oxc-parser` (reusing shared AST utilities, scope-aware parameter shadowing, workspace entrypoint & subpath edges, and bounded `node_modules` intra-package BFS up to 4 hops) paired with OSV `affected[].ecosystem_specific` symbol extraction and curated advisory rules (`data/vulnerable-symbols.json`). Classifies findings conservatively as `function-reachable`, `package-reachable`, `function-not-reached`, `not-imported`, or `unknown` with exact `file:line:col` caller chains — never marking unparsed or dynamic `require()`/`import()` projects as unreachable.
- **Policy gating, CI workflows, SARIF `codeFlows` & CycloneDX VEX (`analyze`, `why`, `policy-gate`)**: automatically enriches `devcompass analyze` security issues with `metadata.reachability` (`--no-reachability` to skip), adds `--reachable-only` (and `devcompass.config.json` `policy.reachableOnly`) to ignore statically proven unreachable CVEs in policy gates, attaches `codeFlows` caller chains in OASIS SARIF 2.1.0, emits CycloneDX 1.5 VEX `analysis` statements (`exploitable` vs `not_affected` with `code_not_reachable` justification), and adds `devcompass why <pkg> --reach`.
- **MCP & Programmatic API**: added the 7th stdio MCP tool `devcompass_reachability` alongside `includeReachability` / `reachableOnly` parameters on `devcompass_analyze`, exported `analyzeReachability` and `buildSourceImportGraph` from `src/index.js`, and added strict reachability types to `types/index.d.ts`.

### Verified

- Added `test/unit/step25-v540-reachability.test.js` and updated API/MCP assertions (`440` unit tests passing across `21` suites with `91.31%` line coverage, `22` aggressive contract checks, and `238` JS / `10` JSON lint checks).

## [5.3.0] - 2026-12-13

### Added

- **Complete unused code & dead-symbol analysis (`devcompass unused` / `deadcode`, `src/features/unused/`)**: combines `knip` cross-file reachability with `oxc-parser` AST scanning (`knip+oxc` engine + zero-subprocess `oxc-fallback`) across JavaScript, TypeScript, JSX, TSX, ESM, CommonJS, and monorepo workspaces to detect **unused files** (`unused-file`), **unused exports** (`unused-export`), **unexported dead functions & classes** (`unused-function`, including self-recursive dead helpers with scope-aware parameter/block shadow exclusion and UTF-16 line/column offsets), **unused TypeScript types, interfaces & enums** (`unused-type`, `unused-enum-member`), **duplicate exports** (`duplicate-export`), **unused dependencies** (`unused`), **unlisted third-party imports** (`unlisted-dependency`), and **broken relative imports** (`unresolved-import`). Supports `--type <categories>`, `--production`, `--include-entry-exports`, `--ignore-tests`, `--no-gitignore`, `-W/--workspace`, `--no-ast`, `--no-knip`, `--fail-on-unused`, `--max-unused`, `--fail-on-incomplete`, and `--format console|json|sarif|markdown`.
- **Opt-in `analyze --unused-code` & schema wiring**: registered `unused-code` in `collectors/index.js`, added `--unused-code` to `devcompass analyze` (and `checks["unused-code"].enabled` to `schema/config-v1.json`) while deduplicating package-level `unused` findings and extending `sarif.renderer.js` with file/line/column `physicalLocation` regions and per-symbol `primaryLocationLineHash/v1` fingerprints.
- **MCP & Programmatic API**: added the 6th stdio MCP tool `devcompass_unused_code` (`src/features/mcp/tools.js`) alongside `includeUnusedCode` on `devcompass_analyze`, exported `analyzeUnusedCode` from `src/index.js`, and added strict `UnusedCategory`, `UnusedCodeOptions`, `UnusedLocationItem`, and `UnusedCodeResult` definitions to `types/index.d.ts`.

### Fixed

- **Remediation & graph safety**: updated `FixPlanner` (`fix.planner.js`), `issue-context.js`, `graph.generator.js`, and `issue-collector.js` so file/symbol dead-code findings remain distinct `'review'` actions and never schedule `npm uninstall` or pollute dependency graph nodes.
- **Quality cleanup & test hardening**: removed dead unexported `normalizeLicense` helper caught by `oxc-parser` in `dynamic-license.service.js`, eliminated duplicated Knip helpers between `knip.runner.js` and `unused-deps.collector.js`, and added Step 24 tests (`436` unit tests passing across `20` suites with `91.51%` line coverage, `22` aggressive contract checks, and `231` JS / `9` JSON lint checks).

## [5.2.0] - 2026-12-13

### Added

- **Package source & in-memory `.tgz` malware analysis** (`src/features/security/source-scanner.js`, `http-client.js` `responseType: 'buffer'`): resolves JS files referenced by install hooks (e.g. `node ./scripts/setup.js`), package entry files, and bounded `node_modules` directories in `security-local` (offline) plus in-memory POSIX `ustar` `.tgz` archives with SRI SHA-512 digest verification (`--inspect-source` on `devcompass check` / `devcompass_check_package` MCP tool, and automatic when local install-hook targets exist alongside `dist.tarball`). Flags `credential-exfiltration`, `c2-webhook-exfil`, `install-hook-backdoor`, `obfuscated-execution`, and `tarball-integrity-mismatch` without false positives on benign HTTP/env/process libraries.
- **Cryptographic Sigstore DSSE provenance & registry signature verification** (`src/features/security/provenance.verifier.js`): verifies DSSE Pre-Authentication Encoding signatures against Fulcio ECDSA P-256 X.509 certificates and Ed25519 keys using built-in `node:crypto`, validates Fulcio certificate validity windows against Rekor `integratedTime`, confirms in-toto Statement subject `<pkg>@<ver>` & SHA-512 tarball digests (`digest-mismatch`), cross-checks attested SLSA source repositories against declared `package.json` `repository` URLs (`repo-mismatch`), supports npm ECDSA `dist.signatures` verification, and detects **provenance downgrades** (`provenance-downgrade`) when an unattested release follows signed versions.
- **Hallucinated package, slopsquatting & compound risk engine** (`src/features/security/slopsquatting.detector.js`, expanded `data/popular-packages.json`, `registryClient.wasNotFound`): detects LLM hallucination prefixes/suffixes, delimiter/token swaps, scoped impersonation, internal dependency-confusion patterns (`dependency-confusion`), declared-but-404 registry dependencies (`hallucinated-package`), and correlated 0-day dropper risk (`compound-risk`).
- **Pipeline & reporting wiring**: registered `malicious-source`, `provenance-downgrade`, `provenance-mismatch`, `hallucinated-package`, `dependency-confusion`, and `compound-risk` across `IssueCollector`, `Issue`, `policy-gate`, SARIF v2.1.0, and CycloneDX 1.5 (`NON_VULN_SECURITY_RULES`).
- **Verification**: added Step 23 tests (`430` unit tests passing across `19` suites with `91.53%` line coverage, `22` aggressive contract checks, and `223` JS / `9` JSON lint checks).

## [5.1.0] - 2026-12-13

### Added

- **Pre-install package protection** (`devcompass check <packages...>` / alias `preinstall`, `src/features/preinstall/`): screens candidate npm specs before `npm install` writes `node_modules` or runs lifecycle scripts — detecting missing 404 packages (slopsquatting hints via `fetchRawPackument`), malicious `preinstall`/`install`/`postinstall`/`prepare` scripts, unpinned `http://` / `git://` URLs, OSV vulnerabilities enriched with CISA KEV & FIRST EPSS, download-verified typosquatting, maintainer transfers, unpacked tarball size spikes, missing npm `dist.attestations` provenance, deprecation, and `devcompass.config.json` license policy violations (`--strict`, `--fail-on`, `--fail-on-license`, `--fail-on-unknown-license`, `--fail-on-invalid-license`, `--fail-on-incomplete`, `--offline`, `--no-cache`, `--json`, and gated `--install` / `-D, --save-dev` / `--dry-run` across `npm`, `pnpm`, `yarn`, and `bun`).
- **Zero-dependency stdio MCP server** (`devcompass mcp` & `devcompass mcp --print-config`, `src/features/mcp/`): speaks strict JSON-RPC 2.0 over stdio (supporting MCP protocol versions `2025-03-26` and `2024-11-05` with newline-delimited and `Content-Length` framing and stdout isolation under `--verbose`), exposing 5 tools (`devcompass_check_package`, `devcompass_analyze`, `devcompass_why`, `devcompass_fix_plan`, `devcompass_check_config`) and 2 JSON Schema resources (`devcompass://schema/analysis-result-v1`, `devcompass://schema/config-v1`) for Claude Code, Cursor, VS Code Copilot, and Codex.
- **Programmatic API & TypeScript declarations** (`src/index.js`, `types/index.d.ts`): exported `checkPackage`, `checkPackages`, and `createMcpServer`, alongside `PreinstallVerdict`, `PreinstallFinding`, `PreinstallOptions`, `PreinstallPackageResult`, `PreinstallBatchResult`, and `McpServer` types.
- **Verification**: added Step 22 unit, CLI, stream, and spawned MCP stdio tests (`425` unit tests passing across `18` suites with `91.86%` line coverage, `22` aggressive contract checks, and `219` JS / `9` JSON lint checks).

## [5.0.2] - 2026-12-13

### Added

- `--fail-on-unknown-license` and `--fail-on-invalid-license` CLI flags on `devcompass analyze` plus `"policy": { "failOnUnknownLicense", "failOnInvalidLicense" }` in `devcompass.config.json` and `schema/config-v1.json`.
- `--allow-external-ai` opt-in flag on `devcompass fix` so `-y/--yes` never implicitly authorizes uploading source files to external AI providers.
- Declared `"oxc-parser": "^0.130.0"` directly in `package.json` dependencies (matching lockfile resolution) and loaded it directly in `ai-migrator.js`.
- Shared `test/integration/isolate-home.sh` helper isolating `DEVCOMPASS_HOME` across all integration bash suites, and enabled blocking `integration-smoke` runs in `.github/workflows/ci.yml`.
- Reproducible `npm run benchmark` results and synced test counts (`419` unit tests, `92.13%` line coverage across `17` suites) in `README.md`.

### Fixed

- Incomplete post-fix CVE verification in `src/features/fix/index.js` now sets `status: 'security_verification_incomplete'`, `verified: false`, `applicationVerified: true`, `securityVerified: false`, and `exitCode: 2` instead of reporting `verified: true` when OSV rescanning cannot complete.
- `FixPlanner` (`src/features/fix/planners/fix.planner.js`) now preserves `advisoryIds` and `sourceIssueIds` on `FixAction` objects and merges them cleanly in `collapseUpdates()` without losing security tracking when consolidated with higher non-security updates.
- `spdx.js` (`isValidSpdxId`) and `policy-gate.js` (`classifyLicenseStatus`) now detect malformed SPDX identifiers (such as `MIT/Apache-2.0` or `MIT AND`) and unrecognized/missing/UNLICENSED licenses accurately under strict license policy settings.
- `test/integration/test-all-phases.sh` now fails on unexpected `devcompass analyze` exit codes (`>= 2`) instead of ignoring them with `|| true`.

## [5.0.1] - 2026-12-13

### Added

- Offline `security-local` collector (`src/features/analyze/collectors/security-local.collector.js`) so local install-script and unpinned-source checks still run under `--offline`.
- Single-scan `--summary-file` flag on `devcompass analyze`, updating `action.yml` to run a single scan for both SARIF and sticky PR Markdown summary comments.
- Cached reverse-BFS adjacency indexing in `src/core/graph/why.js` and `npm run benchmark` (`scripts/benchmark.js`).
- Blocking `windows-latest` (Node 22 and 24) CI matrix jobs in `.github/workflows/ci.yml`.

### Fixed

- Normalized collector execution contract (`CollectorResult` with `status`, `durationMs`, and `errors`) so rejected collectors propagate `incomplete` status instead of appearing as clean zero-finding scans.
- Recursive SPDX `AND`/`OR`/`WITH` expression parser (`src/core/utils/spdx.js`) for license policy gating (`policy-gate.js`) and dynamic license evaluation (`dynamic-license.service.js`), preventing parenthesized expression bypasses.
- Remediation state reporting (`RemediationStatus` including `partial_verified`, `partial_execution`, `verification_failed`, `verification_skipped`, `execution_failed`, `rolled_back`, and `rollback_incomplete`), post-fix targeted CVE rescanning, and exact `name@version` direct/transitive matching in `FixPlanner`.
- Prerelease version preservation (`SemverValidator.parsePreservingPrerelease`) during patched-version selection and fix comparison.
- Expanded fallback unused-dependency scanning across framework directories with a low-confidence guard preventing automatic fallback removal unless explicitly enabled.
- AI source migration validation (`src/features/fix/migrations/ai-migrator.js`) with syntax verification, secret scanning, and explicit external-AI consent confirmation.
- Graph `--output` relative directory path resolution from project root (`src/features/graph/index.js`).
- Cross-platform Windows stability (`cross-spawn` `^7.1.2`, SQLite handle closure before temp directory cleanup, `os.tmpdir()`/`path.join` paths, LF `.gitattributes`) and CI/integration fixes (`NO_COLOR`/`FORCE_COLOR=0` isolation, `llm add` setup, and `snapshot list` count parsing across 413 unit tests and 22 aggressive checks).

## [5.0.0] - 2026-12-10

Implements the correctness fixes, architecture updates, and competitive enhancements over v4.1.8. See [MIGRATION.md](MIGRATION.md) for the breaking changes.

### Added

- `--fail-on <severity>` and `--fail-on-license <licenses>` policy gates for `analyze`, with documented exit codes (0 pass, 1 policy violation, 2 incomplete scan with `--fail-on-incomplete`, 3 crash). `--only-direct` excludes transitive findings from the gate.
- `--format sarif`, `--format markdown`, `--format cyclonedx` (`--format sbom` alias), and `--format spdx` output for `analyze`, alongside the existing console/`--json` output. SARIF includes manifest/lockfile line resolution, `security-severity` scores, `partialFingerprints`, and `suppressions` for accepted risks; Markdown adds scope/path context and `overrides` snippets for PR comments; CycloneDX emits a v1.5 SBOM with PURLs, dependency edges, and VEX `analysis` entries; SPDX emits an SPDX v2.3 JSON SBOM.
- `analyze --no-cache`: bypasses reading and writing `~/.devcompass/cache` (`analysis-cache.json`, registry cache, and `vulnerability_cache` lookups).
- Monorepo workspace aggregation (`src/core/graph/workspaces.js`) across `package.json` `workspaces` and `pnpm-workspace.yaml`, plus static supply-chain script/source inspection (`src/features/security/script-scanner.js`) and npm registry signals (recent maintainer/publisher handoffs, unpacked tarball size jumps, and `dist.attestations` provenance tracking).
- `devcompass baseline save` / `baseline show`, and `analyze --baseline`: only findings missing from a committed `.devcompass-baseline.json` can fail a `--fail-on` gate, so an existing project can adopt a strict gate without fixing everything on day one.
- `devcompass.config.json`: a project-level config file (`failOn`, `ignore` with required `reason` and optional `expires`, per-check `checks.<id>.enabled`). Documented on the site with no code reading it before now.
- `action.yml`: an official GitHub Action (`uses: AjayBThorat-20/devcompass@v5`) with `upload-sarif@v4` and optional sticky `pull_request` summary comments (`pr-comment: 'true'`).
- A public programmatic API (`require('devcompass')`): `analyze`, `createFixPlan`, `loadProjectConfig`, `applyIgnores`, `evaluatePolicy`, `saveBaseline`/`loadBaseline`/`applyBaseline`, `HealthCalculator`. These signatures are now part of the semver promise.
- `analyze --json`'s output now carries a `schemaVersion` (currently `1`), with the shape published at `schema/analysis-result-v1.json` — a CI pipeline parsing it can now detect a future incompatible change instead of silently breaking on it.
- `analyze --offline`: skips every collector that needs the network (OSV, npm audit, the npm registry, GitHub), running only the checks that work from what's already on disk (license, unused).
- Every finding now carries a `ruleId` (e.g. `vuln`, `typosquat`, `outdated/major`), a `confidence` (`high`/`medium`/`low` — heuristics like unused/typosquat are never `high`), and the full list of `advisoryIds` it merged (previously only the first GHSA/CVE id was kept, though a count was computed and silently discarded). A finding's `id` is now `<ruleId>:<package>@<version>[:<advisoryId>]`, matching the format `devcompass.config.json`'s `ignore[].id` expects.

- `fix --remove-unused`: uninstalls packages flagged as unused. Removal is now always an explicit choice — `--all` no longer sweeps it up, because unused detection is a heuristic.
- `devcompass why <package>`: shows every path from the project root to an installed package, so a vulnerable/outdated transitive dependency like `qs` nested under `express` is traceable back to what pulled it in.
- `devcompass clean` now has a `-p, --path <path>` option, matching every other command — previously it could only ever operate on the current directory.
- TypeScript declarations (`types/index.d.ts`) matching the public programmatic API (`require('devcompass')`), including structured `FixAction`, `FixPlan`, `PolicyMatch`, and `AnalyzeMetadata` interfaces, plus `"types"` in `package.json` `exports`.
- `fix --verify` (with optional `--test-cmd`): runs tests after applying fixes and automatically restores `package.json`, lockfiles, and codemod-modified source files on failure; `fix --overrides` pins patched versions for vulnerable transitive dependencies in manifest `overrides`/`resolutions`; automated `devcompass fix`, `fix undo`, and `devcompass backup` now support `pnpm`, `yarn`, and `bun` lockfiles in addition to `npm`; built-in codemods cover `uuid`, `rimraf`, `glob`, `mkdirp`, `chalk`, `node-fetch`, and `express`.
- Zero-dependency lint check (`npm run lint` via `scripts/lint.js`) wired into CI and `prepublishOnly`, coverage floor raised to `--lines 85` (`90.98%` actual line coverage across 395 unit tests), and `npm run test:aggressive` (22 fuzz/contract checks) integrated into CI and `test/integration/test-complete-suite.sh`.
- Replaced `axios` and raw `https.get` across all network clients with Node 20+ built-in `fetch` (`src/shared/utils/http-client.js`) using `AbortSignal.timeout`, reducing dependencies (zero `axios`), and standardized `SIGINT`/`SIGTERM`/exit WAL checkpoint handlers across all 4 SQLite databases.
- Multi-lockfile and monorepo dependency graphs (`src/core/graph/index.js` + `lockfiles.js`), supporting npm workspaces, `pnpm-lock.yaml` (v5-v9), `yarn.lock` (Classic v1 & Berry), and text `bun.lock` (JSONC) in addition to single-project `package-lock.json`, plus issue reachability/scope enrichment (`direct`, `devOnly`, `buildOnly`, `optional`, `unused`, `via` chains, and `overrideSuggestion`). Binary `bun.lockb` and npm lockfileVersion 1 still report `incomplete` gracefully.

### Changed

- **The OSV check now covers the whole dependency tree, not just direct dependencies.** Every installed `name@version` from the lockfile graph is checked, so a vulnerability in a transitive package is found on its own rather than only when npm audit happens to also flag it (and npm audit's results are filtered to HIGH/CRITICAL). Measured on a fixture whose only problem was a CRITICAL prototype-pollution advisory in a transitively-installed `minimist@1.2.5`: the identical project scored **9.2/10 "Excellent" before this change and 3.9/10 "Critical" after**. Projects without a usable `package-lock.json` (pnpm/yarn/bun, or no lockfile) keep the previous direct-dependency behavior rather than losing the check.
- **`npm-check-updates` is gone** (−6 MB). The outdated check now uses the npm registry client this project already ships plus `semver`. `wanted` is now the highest published version the declared range allows (e.g. `4.1.2` for `chalk@^4.0.0`); npm-check-updates always reported the latest version, even across a major the range doesn't allow.
- `osvClient.batchQuery` chunks large batches (200 per request, 4 in flight) instead of sending every package in one POST — necessary now that it receives whole trees, and it means one slow or rejected chunk no longer fails every package in the scan.
- A security finding can now only be auto-applied without `--all` when its confidence is `high` (real advisory/audit data) — `safeFix: true` alone is no longer sufficient, closing a gap where a heuristic match (e.g. typosquat) could in principle have been miscategorized as auto-fixable.
- Collectors run from one registry (`src/features/analyze/collectors/index.js`) instead of a hardcoded list in `analyze`'s core — a new check is one file plus one entry, and `--offline`/`devcompass.config.json`'s per-check `enabled` now apply to every collector uniformly instead of each needing its own bespoke wiring.
- An informational "N package(s) run code during install" list in `analyze`, sourced from the lockfile's `hasInstallScript` field — not a scored security issue.
- **`fix` never removes a package unless you pass `--remove-unused`** — including under `--all`. Unused detection is a heuristic (dynamic `require`, CLI-only packages, framework conventions), so removal is an explicit, single-purpose choice. The preview says so and names the flag when it holds removals back.
- **`fix` no longer installs a transitive dependency as a new top-level one.** A vulnerable/outdated package that isn't declared in `package.json` becomes a "Needs manual action" item with a suggested `overrides`/`resolutions` snippet, shown in its own preview section instead of being silently counted under "Will apply".
- **Semver-major npm audit fixes are no longer marked "safe".** `fixAvailable`'s `{ isSemVerMajor: true }` form is now correctly treated as breaking.
- **The health score formula changed.** Each category's penalty now approaches a cap instead of growing without limit (so a large project with only minor issues doesn't score worse than a small one with a critical vulnerability), and any CRITICAL vulnerability caps the score at 3.9, any HIGH at 5.9.
- **Typosquat detection now requires download-count evidence**, not just a one-character name difference from a popular package — this was flagging real packages (preact, vuex, nuxi, cuid, mysql2) as look-alikes. It also no longer suggests "Replace with X"; it's a review-only heuristic.
- **The install-script check now reads the lockfile's `hasInstallScript` field** (the whole dependency tree) instead of the scanned project's own `package.json` scripts, which was checking the wrong thing entirely.
- **`analyze` writes nothing to the project directory anymore** (previously created `.devcompass/cache/` and an empty `temp/`). The analysis cache moved to `~/.devcompass/cache/`, keyed by a hash of the project path.
- **`--ci --json` output is valid JSON again when the check passes** — the "CI Check Passed" line moved to stderr, and the exit code comes from a return value instead of the process exiting mid-write.
- **`clean --backups` now actually cleans backups.** It was pointed at `<project>/.devcompass/backups/`, a folder nothing ever wrote to; backups live in `<project>/.devcompass-backups/`, which `clean --backups` (and `--cache`, now also covering `~/.devcompass/cache/`) targets correctly now.
- A failed "outdated" scan is now reported as incomplete instead of silently looking like "everything is up to date".
- `npm-check-updates` and `knip` now run via their library/bundled APIs instead of `npx`, so they can't silently resolve a different version than the one DevCompass ships with, and no longer need network access to do it.
- npm install/uninstall calls go through `cross-spawn` instead of `execFileSync('npm', ...)`, which failed to spawn `npm.cmd` on Windows. The unused-dependency fallback no longer shells out to `grep` (also missing on Windows by default) — it's a plain JS file scan now.
- The four separate severity/priority tables (`severity.js`, `issue.model.js`, `data/priorities.json`, inline tables in `health-calculator.js`/`issue-ranker.js`) are down to one (`core/utils/severity.js`); everything else imports from it.
- `GITHUB_TOKEN`/`GH_TOKEN`, `NVD_API_KEY`, and `OPENAI_API_KEY`/`ANTHROPIC_API_KEY`/`GEMINI_API_KEY` are read from the environment first, before the locally-stored value — no more needing to run a `config`/`llm add`/`cve key` command just to get a key into CI.
- Duplicate findings for the same package across collectors are merged correctly (an ecosystem alert typed `vulnerability` is now typed `security`, not `quality`, so it merges with the matching CVE finding instead of double-counting).
- A finding's version is always the installed one, never an advisory's vulnerable *range* (e.g. `<=4.17.23`).
- NVD enrichment now looks up the CVE id from an OSV record's `aliases` instead of passing the GHSA id straight through, which NVD's API silently never matched.
- vulnerability descriptions built from npm audit's `via` field now use the advisory's real title instead of a list of package names.
- **Ecosystem and predictive checks are off by default now.** They call GitHub's API, which allows only 60 requests/hour without a token — a review found this failing for every one of 7 sample packages. Opt in with `analyze --ecosystem`, or `checks.ecosystem.enabled: true` in `devcompass.config.json` to turn it on for good (ideally alongside `GITHUB_TOKEN`).
- **Removed runtime `uuid` dependency** in favor of Node's built-in `crypto.randomUUID()`, while retaining `engines.node` (`^20.19.0 || >=22.12.0`) for ESM-only `open@11` and `knip` (`require(esm)`). Removed dead legacy UI/report/license files and hardened `GraphExporter`, timeline HTML generation, AI streaming (`StringDecoder` + `x-goog-api-key`), and `fix-session` path safety.
- `better-sqlite3` 11 → 12 (12.11.1). 11.x crashed natively at process exit on Node 24 (`Statement::~Statement`); 12.x officially supports Node 20–26. Not 13.x, which requires Node ≥22 and would contradict the `engines` range above.
- Fixed `SemverValidator.isPrerelease()` and `SemverValidator.maxSatisfying()` stripping prerelease tags via `semver.coerce()` instead of parsing prerelease identifiers first, fixed `DependencyClusterer` categorizing `vite` under Vue instead of Build & Bundle, guarded `CostTracker.formatStats()` and `history.command` `showStats()` against null/empty rows, prevented `BackupManager.cleanOldBackups()` from sorting/pruning `.devcompass-backups/fix-sessions`, wrapped `aiDatabase.setDefaultProvider()` in an atomic SQLite transaction, and preserved explicit `healthScore: 0` in `snapshot-manager.js`.
- Hardened credential & filesystem safety: stripped `api_key`/secret fields from enumerable `provider.config` in `token.manager.js`, enforced symlink & canonical `realpathSync()` root containment in `BackupManager`, `BackupRestorer`, `FixSessionManager`, and `cleanCommand`, expanded `unused-deps.collector.js` fallback config detection to TypeScript/dot-rc configs, switched `bin/devcompass.js` to `program.parseAsync()`, and added `--ignore-scripts` for third-party scans in `weekly-real-projects.yml`.
- CI now tests Node 20 alongside 22 and 24, so the declared `^20.19.0` support is actually exercised rather than assumed.

### Removed

- `analyze --ai` and `--ai-provider`: this only ever returned a fixed template sentence, never called a model. Use `devcompass ai recommend` instead.
- `fix --batch`, `--batch-mode`, `--only`, `--skip`: these only ever printed "Batch mode features are not yet available". `--dry`/`--preview` still work as aliases for `--dry-run`.
- The unused, unreachable `outdated.collector.js`, `npm-audit.collector.js`, `recommendation.service.js`, and the batch-fix service files (`batch-executor`, `batch-selector`, `supply-chain-fixer`, `license-conflict-fixer`, `quality-fixer`) — the last of those would have "fixed" a flagged typosquat by uninstalling it and installing the look-alike it matched against, which given the false positives above would have replaced `preact` with `react`.
- The `d3` npm dependency (31 packages, 6.6 MB) and its CDN `<script src="https://d3js.org/...">` tag — d3 is now a single vendored, inlined file, so the dashboard/graph/timeline HTML also works fully offline.
- The local-install warning in `devcompass.js` ("DevCompass is installed locally — npm install -g devcompass"), which fired for global installs and `npx` too and discouraged pinning DevCompass as a devDependency, the actually-recommended setup for teams/CI.

### Security

- Token/key storage is now described accurately in-product ("stored locally, obfuscated") instead of "AES-256-GCM encrypted" — the key is derived from hostname/username and a salt file stored in the same folder as the data, so it isn't meaningfully protecting anything from someone who can read that folder.

## [4.1.8] - 2026-09-11

### Fixed

- README's "Version History" section had drifted out of sync with this changelog (was missing v4.1.6/v4.1.7). No functional changes.

## [4.1.7] - 2026-09-11

### Security

- Hardened remaining `execSync`/`exec` template-literal call sites to `execFile(Sync)` with argv arrays, so shell interpretation is impossible by construction.
- AI provider `baseURL` config is now validated as http(s) before use.
- Added regression coverage for prior security fixes (shell:true removal, base-URL protocol validation, adversarial package-name payloads).

### Added

- CI version-guard job: fails a PR/push if `package.json`'s version already has a git tag or isn't strictly greater than what's published on npm.
- `release.yml` now publishes via a `vX.Y.Z` tag push, gated on the tag matching `package.json`'s version.
- CodeQL and OpenSSF Scorecard workflows, linked as README badges.
- `c8`-based `npm run test:coverage` with a 60% line floor, wired into CI.
- README AI Integration Guide now documents the exact request payload AI features send.

### Changed

- Consolidated the root-level test shell scripts into `test/integration/` and wired all of them into `npm run test:integration`; fixed a couple of stale assertions and a `.gitignore` gap.

## [4.1.6] - 2026-09-05

### Fixed

- `engines.node` understated the real requirement (said `>=14.0.0`; `commander@^14` needs `>=20`). Now `>=20.0.0`. `llms.txt` had the same wrong claim, also corrected.
- `main` pointed at a nonexistent `src/index.js`, breaking `require('devcompass')`. Removed — this is a CLI-only tool with no public programmatic API.

### Changed

- Added `prepublishOnly` to run the test suite before every `npm publish`.
- Removed `.npmignore`, which duplicated the `files` allowlist in `package.json`.

## [4.1.5] - 2026-09-05

### Added

- `devcompass fix --migrate-syntax`: for major-version updates in the fix plan, rewrites source call-sites via a built-in codemod registry, falling back to your configured AI provider. Nothing is committed.
- `devcompass fix undo`: reverts the most recent `--migrate-syntax` run from a dedicated session snapshot.
- Live `package.json` diff in `fix`'s preview, plus a note on which flagged packages are transitive.

### Fixed

- `fix` could plan to both remove and update the same package when flagged by two different collectors. The planner now dedupes in favor of `remove`.

## [4.1.4] - 2026-09-01

### Fixed

- GitHub token could leak to a third-party host on redirect; the API client now only attaches `Authorization` when the host is actually `api.github.com`, with explicit, capped redirect handling.
- Dashboard XSS: package name/version/issue-title strings are now escaped before being interpolated into dashboard HTML.
- `graph --layout analytics` was rejected due to a missing entry in `validLayouts`.
- Predictive/security/ecosystem scans silently reported "clean" on partial failure; each collector now surfaces an `incomplete` warning instead.
- A few falsy-zero/undefined bugs in snapshot persistence.

### Added

- `docs/ARCHITECTURE.md` — internal developer documentation.
- `docs/TEST_AUDIT.md` — audit of the test suite against the source it exercises.

### Removed

- Dead code: `src/shared/utils/ci-handler.js`, orphaned `devcompass.config.json`, and the duplicated `.github/CONTRIBUTING.md`.

## [4.1.3] - 2026-08-28

### Docs

- Regenerated `demo-overview.gif`, `demo-analyze.gif`, and `demo-fix.gif` — the previous recordings were five releases stale.

## [4.1.2] - 2026-08-28

### Docs

- Fixed the maintainer portfolio link across README, `llms.txt`, and `package.json` to `https://www.ajaythorat.com`.

## [4.1.1] - 2026-08-26

### Added

- FAQ section in the README.
- `llms.txt` at the repo root.
- Maintainer portfolio/LinkedIn links in README and `llms.txt`.
- Expanded `package.json` keywords and GitHub repo topics.

## [4.1.0] - 2026-08-25

### Fixed

- CVE severity/CVSS score/fix-version were never real for any `analyze` scan — OSV's batch-query endpoint only returns `{id, modified}`; each unique advisory is now hydrated via OSV's per-vulnerability endpoint before parsing.
- CVSS base score was misread as the CVSS spec version for OSV's vector-string format; replaced with an actual CVSS v3.1 base-score calculation.
- CVSS-derived severity could never reach CRITICAL due to an early return on HIGH.
- "Safe fix" always reported `false`; the patched version is now actually extracted from OSV data.
- `devcompass fix` could silently run without a backup on backup failure.
- CLI numeric flags (`--limit`, `--width`, `--height`, `--keep`, `--days`) were silently corrupted by a `parseInt`-as-option-parser bug.
- `analyze --ci --threshold 0` silently reverted to the default 7.0.
- `llm test <provider>` always reported success, even for a revoked/invalid key.
- AI chat had no real multi-turn memory.
- Batch-fix mode ran with no backup and mutated `process.cwd()` instead of `--path`.
- Outdated-dependency check silently returned "no issues" for projects without `package-lock.json`.
- Dependency graph dropped all transitive dependencies for npm lockfileVersion 1.
- NVD circuit breaker could stay permanently tripped; replaced with the shared `CircuitBreaker`.
- Assorted smaller correctness fixes: unguarded array-index crashes on AI provider responses, a UTC/local day-boundary bug in the AI daily spend cap, a `0`-token Ollama count being overwritten, a CVE cache stats double-subtraction, a `"."` backup name bypassing the path-traversal guard, and a leading-range-operator regex bug.

### Added

- Test coverage for `health-calculator.js` and `risk-classifier.js`.
- An `integration-smoke` CI job (informational, not a merge gate) against real fixture projects and live OSV/npm-registry/GitHub APIs.

### Changed

- Consolidated several duplicated implementations onto shared counterparts (sanitization, severity ranking, AI provider boilerplate, retry/backoff constants).
- Removed dead module `core/utils/validators.js`.

## [4.0.0] - 2026-08-19

### Fixed

- `analyze` hanging on real projects — `npm audit` was being run once per dependency instead of once per project; a 19-dependency project went from hanging past 120s to ~25s.
- CVE cache existed but was never actually used by `analyze`; it now is.
- CVE checks used the declared version range instead of the installed version, causing false positives/negatives.
- CVE scan failures were silently reported as "0 vulnerabilities"; now flagged as an incomplete scan.
- Duplicate issues from more than one collector double-counted the health score; now merged.
- Custom AI provider base URLs were silently ignored due to a naming mismatch.
- AI daily cost limit didn't persist across CLI invocations; now backed by persisted conversation records.
- `mysql2` was false-flagged as typosquatting `mysql`, plus a handful of smaller collector/graph/snapshot bugs.

### Removed

- `scoring.service.js` — a dead, unreferenced health-score formula that diverged from the one actually in use.

### Docs

- Added a README comparison table against `npm audit`/Dependabot and a `CONTRIBUTING.md` guide.

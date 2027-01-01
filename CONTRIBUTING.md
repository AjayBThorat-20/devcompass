# Contributing to DevCompass

Thanks for considering a contribution — this is a solo-maintained project, and
even small PRs (a typo fix, a new package alternative) genuinely help.

## Ground rules

- Be respectful — see [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
- Open an issue before starting anything larger than ~50 lines, so we can
  agree on the approach before you invest the time.
- Security issues: **do not** open a public issue. Email
  ajaythorat988@gmail.com instead.

## Development setup

```bash
git clone https://github.com/YOUR_USERNAME/devcompass.git
cd devcompass
npm install

# Link the CLI so `devcompass` resolves to your local checkout
npm link

# Run it against any project
cd /path/to/some-project
devcompass analyze
```

## Project layout

```
bin/                 CLI entrypoint
src/cli/              Command definitions (commander)
src/core/              Shared engine logic (health scoring, config, graph, policy gate)
src/features/          One directory per feature area:
  analyze/              Core analysis + renderers (console/json/sarif/markdown/cyclonedx/sbom/spdx)
  ai/                    LLM providers (built-in fetch), prompts, chat/conversation state
  container/             Dockerfile, Compose, OCI/Docker image tarball & OS CVE scanning (APK/DPKG/RPM SQLite)
  cve/                   OSV/NVD clients, exploit risk (KEV/EPSS), CVE cache, & GitHub Advisory DB snapshot store
  doctor/                Read-only environment, parser, advisory & storage permission diagnostics
  ecosystems/            Multi-language adapters & OSV scanning (Python, Go, Rust, Java + custom registry)
  monitor/               Baseline/KEV drift monitoring (`monitor.db`), scope checks & retriable webhooks
  security/              Supply-chain, package/tarball source scanning, cryptographic provenance, & slopsquatting detection
  preinstall/, protect/  Pre-install gate (`devcompass check`), guarded install wrapper & shell shims (`install-audit.jsonl`)
  mcp/, setup/           Stdio JSON-RPC MCP server (`devcompass mcp`) & guided IDE/CI setup (`devcompass setup`)
  reachability/          JS/TS `oxc-parser` AST call graphs & conservative Python/Go cross-language reachability
  release/               Canonical v2 SHA-256 + HMAC/Ed25519 Release Evidence Bundles & deterministic replay
  team/                  Self-hosted org posture store (`team.db`) & RBAC/rate-limited HTTP dashboard/API
  unused/                Complete unused code engine (`knip` + `oxc-parser` AST for files, exports, functions, TS types, unlisted/unresolved imports)
  quality/               License, dependency, and security quality checks
  fix/                   Auto-fix planners/executors (npm/pnpm/yarn/bun), --overrides, --verify,
                          --migrate-syntax codemods (fix/migrations/), and undo trail (`devcompass fix undo`)
  backup/, clean/        Pre-fix backups and rollback/cleanup
  history/               SQLite-backed tracking, snapshots, and comparisons
  graph/                 Dependency graph generation/export/clustering
  alerts/, config/       Update tracking and user/CLI configuration
src/dashboard/          Interactive graph/timeline HTML + client-side JS
scripts/               Repo maintenance scripts (scripts/lint.js, scripts/sync-docs-metrics.js, scripts/benchmark.js)
types/, schema/        TypeScript declarations (types/index.d.ts) & JSON schemas (schema/)
data/                  JSON reference data (license lists, alternatives, knip config)
test/unit/             Unit tests (node:test)
test/integration/      Aggressive self-contained fuzz/contract suite + shell smoke scripts
test/project*/         Fixture projects used by the manual test-*.sh scripts
```

If you're not sure where something belongs, open a draft PR early and ask —
better than guessing and having to move files later.

For a deeper look at how the pieces fit together — the analyze pipeline, the
`Issue` model and scoring, the CLI command pattern, the SQLite databases, and
the dashboard's HTML templating — see
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Running tests

```bash
npm run lint          # syntax, JSON, line-ending, and safety checks (scripts/lint.js)
npm run docs:check    # verify synced README metrics & Exit Codes table (scripts/sync-docs-metrics.js)
npm test              # unit tests (node --test test/unit/*.test.js)
npm run test:coverage # unit tests + c8 coverage check (--lines 85)
npm run test:aggressive # offline fuzzing, policy-gate, SBOM/SARIF, and concurrency tests
```

There are also broader manual smoke-test scripts under `test/integration/`
(`test-all-commands.sh`, `test-production-scenarios.sh`, etc., run together
via `npm run test:integration`) that exercise the CLI end-to-end against the
fixture projects in `test/`. These aren't part of `npm test` — run them
directly if you're touching CLI wiring, output rendering, or anything that
spans multiple commands.

## Making changes

1. Fork the repo and create a branch: `git checkout -b feature/short-name`
2. Make your change, add/update tests under `test/unit/` for anything in
   `src/`
3. Run `npm run lint`, `npm run docs:check`, `npm run test:coverage`, and `npm run test:aggressive` and confirm they pass
4. Commit using [Conventional Commits](https://www.conventionalcommits.org/):
   `feat: ...`, `fix: ...`, `docs: ...`, `chore: ...`, `refactor: ...`
5. Push and open a PR against `main`. Describe *why*, not just *what* — link
   the issue if there is one.

### PR checklist

- [ ] `npm run lint`, `npm run docs:check`, `npm run test:coverage`, and `npm run test:aggressive` pass
- [ ] New/changed behavior has a test in `test/unit/`
- [ ] No hardcoded secrets, API keys, or absolute local paths
- [ ] README/CHANGELOG updated if user-facing behavior changed

## Versioning policy

- **Major:** removing or renaming a command or flag, changing exit codes, an incompatible change to the JSON output, dropping a Node version, or changing what `fix` does by default.
- **Minor:** new commands, flags, checks or output fields.
- **Patch:** bug fixes that don't change any interface.

Changes are batched into one release every 2–4 weeks rather than shipped individually, so contributors and users can review a coherent set of changes per version instead of tracking many same-day releases.

## Good first issues

Low-risk areas that don't require deep familiarity with the codebase:

- **Package alternatives** — add entries to `data/quality-alternatives.json`
  (deprecated/heavy packages → lighter modern replacements) or
  `data/gpl-alternatives.json` (GPL-licensed packages → permissively-licensed
  alternatives)
- **Codemods** — add a built-in transform to
  `src/features/fix/migrations/registry.js` for another package's
  breaking-change syntax, used by `devcompass fix --migrate-syntax`. The
  registry only needs to cover packages you've personally verified a
  transform for — anything not listed there already falls back to the
  configured AI provider, so an entry should be a real, tested rewrite for a
  specific major-version bump (see `uuid`, `rimraf`, `glob`, `mkdirp`, `chalk`, `node-fetch`, and `express` entries for examples)
- **AI prompts** — improve wording/structure in
  `src/features/ai/prompt.templates.js`
- **Graph layouts** — enhance `src/dashboard/scripts/layouts.js` (tree,
  force-directed, radial, conflict views)
- **Docs** — fix typos, clarify unclear sections, add missing examples to
  the README's command reference
- **Test coverage** — `test/unit/` has room to grow; picking an untested
  file under `src/features/` and adding a test is always welcome

Issues labeled `good first issue` on GitHub are pre-scoped starting points if
you'd rather not pick your own.

## Questions

Open a [GitHub issue](https://github.com/AjayBThorat-20/devcompass/issues) or
email ajaythorat988@gmail.com.

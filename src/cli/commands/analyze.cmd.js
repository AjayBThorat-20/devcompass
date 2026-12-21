// src/cli/commands/analyze.cmd.js

const chalk = require('chalk');
const logger = require('../../shared/utils/logger').default;

// Exit codes: 0 pass; 1 a policy gate or --ci threshold failed; 2 the scan
// didn't complete and --fail-on-incomplete is set; 3 DevCompass itself
// couldn't run (bad flag or config, unreadable package.json) — so a CI
// pipeline can tell "your dependencies failed the policy" from "the check
// broke".
const EXIT_ERROR = 3;

module.exports = function registerAnalyzeCommand(program) {
  program
    .command('analyze')
    .description('Analyze your project dependencies with CVE detection')
    .option('-p, --path <path>', 'Project path', process.cwd())
    .option('--deep', 'Show detailed analysis (all issues)')
    .option('--json', 'Output results as JSON (shorthand for --format json)')
    .option('--format <format>', 'Output format: console, json, sarif, markdown, cyclonedx, sbom, spdx')
    .option('--fail-on <level>', 'Exit 1 if any finding is at or above this severity: critical, high, medium, low — or kev for known-exploited vulnerabilities only')
    .option('--fail-on-license <licenses>', 'Exit 1 if any installed package uses one of these licenses (comma-separated SPDX ids, e.g. GPL-3.0,AGPL-3.0)')
    .option('--fail-on-unknown-license', 'Exit 1 if any installed package has a missing, UNLICENSED, or unrecognized license')
    .option('--fail-on-invalid-license', 'Exit 1 if any installed package has a malformed SPDX license expression')
    .option('--only-direct', 'Policy gates ignore packages not declared in package.json')
    .option('--reachable-only', 'Policy gates ignore statically proven unreachable vulnerabilities')
    .option('--no-reachability', 'Skip AST source-import and vulnerable-function reachability analysis')
    .option('--baseline', 'Policy gates ignore findings recorded in .devcompass-baseline.json (see `devcompass baseline save`)')
    .option('--fail-on-incomplete', 'Exit 2 if any check could not complete or was skipped (default when gated)')
    .option('--allow-incomplete', 'Opt out of exit 2 when security checks are skipped or incomplete under a policy gate or --ci')
    .option('--ci', 'CI mode - exit with error code if score below threshold')
    .option('--threshold <score>', 'Health score threshold for CI mode (default: 7.0)', '7.0')
    .option('--ecosystem', 'Also run the ecosystem/predictive checks (they call GitHub\'s API: 60 requests an hour without GITHUB_TOKEN)')
    .option('--unused-code', 'Also check unused files, exports, functions, TypeScript types, unlisted deps, and unresolved imports')
    .option('--no-unused-code', 'Skip unused-code analysis even in comprehensive auto-discovery mode')
    .option('--container', 'Also scan Dockerfiles, Compose files, container image archives, and OS package CVEs')
    .option('--no-container', 'Skip detected Dockerfile/Compose container checks')
    .option('--image <ref>', 'Inspect a local Docker/Podman image reference alongside project dependencies (implies --container)')
    .option('--container-tarball <file>', 'Inspect a Docker/OCI image tarball alongside project dependencies (implies --container)')
    .option('--polyglot', 'Also scan Python, Go, Rust, and Java dependencies alongside npm/pnpm/yarn/bun')
    .option('--no-polyglot', 'Skip detected Python/Go/Rust/Java ecosystem checks')
    .option('--langs <list>', 'Filter multi-language ecosystems (e.g. python,go,rust,java — implies --polyglot)')
    .option('--org-policy <file>', 'Path to organization policy JSON file')
    .option('--team-policy <file>', 'Path to team policy JSON file')
    .option('--offline', 'Skip every check that needs the network')
    .option('--silent', 'Silent mode - no output')
    .option('--no-history', 'Skip saving snapshot to history database')
    .option('--no-cache', 'Bypass reading and writing analysis and registry caches under ~/.devcompass/cache')
    .option('--incremental', 'Reuse unchanged collectors, lockfiles, and AST caches across runs (diffing lockfile changes)')
    .option('--no-incremental', 'Force full collector execution even if cache.incremental is enabled in devcompass.config.json')
    .option('--cache-ttl <seconds>', 'Maximum age in seconds for reusing network collectors in --incremental mode (default: 3600)')
    .option('--summary-file <file>', 'Write a Markdown summary alongside primary output without scanning twice')
    .action(async (options) => {
      try {
        if (options.ci && options.threshold) {
          const threshold = parseFloat(options.threshold);
          if (isNaN(threshold) || threshold < 0 || threshold > 10) {
            console.error(chalk.red('\n❌ Threshold must be a number between 0 and 10\n'));
            process.exit(EXIT_ERROR);
          }
          options.ciThreshold = threshold;
        }
        const format = options.format || (options.json ? 'json' : null);
        if (format && !['console', 'json', 'sarif', 'markdown', 'cyclonedx', 'sbom', 'spdx'].includes(format)) {
          console.error(chalk.red('\n❌ --format must be one of: console, json, sarif, markdown, cyclonedx, sbom, spdx\n'));
          process.exit(EXIT_ERROR);
        }

        const failOnLicenses = options.failOnLicense
          ? options.failOnLicense.split(',').map(s => s.trim()).filter(Boolean)
          : null;

        let cacheTtlSeconds = null;
        if (options.cacheTtl !== undefined) {
          const parsedTtl = Number(options.cacheTtl);
          if (!Number.isInteger(parsedTtl) || parsedTtl < 0) {
            console.error(chalk.red('\n❌ --cache-ttl must be a non-negative integer (seconds)\n'));
            process.exit(EXIT_ERROR);
          }
          cacheTtlSeconds = parsedTtl;
        }

        const { runAnalyze } = require('../../features/analyze');
        const result = await runAnalyze({
          mode: options.deep ? 'deep' : 'default',
          projectPath: options.path,
          json: options.json,
          format,
          saveHistory: options.history !== false,
          noCache: options.cache === false,
          incremental: options.incremental !== undefined ? Boolean(options.incremental) : null,
          cacheTtlSeconds,
          ci: options.ci,
          ciThreshold: options.ciThreshold !== undefined ? options.ciThreshold : 7.0,
          silent: options.silent,
          failOn: options.failOn || null,
          failOnLicenses,
          failOnUnknownLicense: options.failOnUnknownLicense === true ? true : null,
          failOnInvalidLicense: options.failOnInvalidLicense === true ? true : null,
          reachableOnly: options.reachableOnly === true ? true : null,
          includeReachability: options.reachability === false ? false : undefined,
          onlyDirect: options.onlyDirect === true,
          failOnIncomplete: options.failOnIncomplete === true ? true : null,
          allowIncomplete: options.allowIncomplete === true ? true : null,
          orgPolicy: options.orgPolicy || null,
          teamPolicy: options.teamPolicy || null,
          zeroConfig: true,
          comprehensive: true,
          _entrypoint: 'cli',
          baseline: !!options.baseline,
          includeEcosystem: !!options.ecosystem,
          includeUnusedCode: options.unusedCode === false ? false : (options.unusedCode === true ? true : undefined),
          includeContainer: (options.container === true || options.image || options.containerTarball)
            ? true
            : (options.container === false ? false : undefined),
          containerImage: options.image || null,
          containerTarball: options.containerTarball || null,
          includePolyglot: (options.polyglot === true || options.langs)
            ? true
            : (options.polyglot === false ? false : undefined),
          polyglotLangs: options.langs || null,
          offline: !!options.offline,
          summaryFile: options.summaryFile || null
        });
        // A policy gate (a flag, or devcompass.config.json's failOn) sets the
        // exit code on its own, with or without --ci.
        if (options.ci || result.metadata?.policy) process.exitCode = result.exitCode;
      } catch (error) {
        console.error(chalk.red('\n❌ Analysis failed:'), error.message);
        logger.debug(error.stack);
        process.exit(EXIT_ERROR);
      }
    });
};

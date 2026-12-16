// src/cli/commands/polyglot.cmd.js
//
// `devcompass polyglot [target]` (aliases: `lang`, `ecosystems`)
// Scans Python (PyPI), Go, Rust (Cargo), Java (Maven/Gradle), and registered
// custom language ecosystems for OSV CVEs, CISA KEV/EPSS, licenses, and BOM/SARIF.

const chalk = require('chalk');
const { validateFailOn, EXIT_CODES } = require('../../core/services/policy-gate');
const logger = require('../../shared/utils/logger').default;

const VALID_FORMATS = ['console', 'json', 'sarif', 'markdown', 'cyclonedx', 'sbom', 'spdx'];

module.exports = function registerPolyglotCommand(program) {
  program
    .command('polyglot [target]')
    .alias('lang')
    .alias('ecosystems')
    .description('Scan Python, Go, Rust, and Java dependencies for OS/ecosystem OSV CVEs, KEV/EPSS, licenses, and SBOM/SARIF')
    .option('-p, --path <path>', 'Project directory containing language manifests/lockfiles', process.cwd())
    .option('-l, --lang <list>', 'Filter ecosystems/languages (e.g. python,go,rust,java)')
    .option('--json', 'Output JSON report (shorthand for --format json)')
    .option('--format <format>', 'Output format: console, json, sarif, markdown, cyclonedx, sbom, spdx')
    .option('--offline', 'Parse lockfiles/manifests locally and use cache without querying OSV')
    .option('--no-cache', 'Bypass ~/.devcompass/cache CVE cache')
    .option('--only-direct', 'Evaluate policy gates only on direct dependencies')
    .option('--baseline', 'Only fail on new findings not in .devcompass-baseline.json')
    .option('--fail-on <level>', 'Fail (exit 1) at or above severity: critical, high, medium, low, kev')
    .option('--fail-on-license <licenses>', 'Comma-separated restricted SPDX licenses')
    .option('--fail-on-incomplete', 'Exit 2 if lockfiles are missing or OSV lookups were skipped/failed')
    .option('--allow-incomplete', 'Opt out of exit 2 when gated polyglot lookups are skipped or incomplete')
    .action(async (targetArg, options) => {
      try {
        const format = String(options.format || (options.json ? 'json' : 'console')).toLowerCase();
        if (!VALID_FORMATS.includes(format)) {
          console.error(chalk.red(`\n❌ --format must be one of: ${VALID_FORMATS.join(', ')}\n`));
          process.exitCode = EXIT_CODES.ERROR;
          return;
        }

        const failOn = options.failOn ? validateFailOn(options.failOn) : null;
        const failOnLicenses = options.failOnLicense
          ? String(options.failOnLicense).split(',').map(s => s.trim()).filter(Boolean)
          : null;
        const targetPath = targetArg || options.path || process.cwd();

        const { analyzeEcosystems, renderEcosystemReport } = require('../../features/ecosystems');
        const report = await analyzeEcosystems(targetPath, {
          langs: options.lang || null,
          offline: Boolean(options.offline),
          useCache: options.cache !== false,
          onlyDirect: Boolean(options.onlyDirect),
          baseline: Boolean(options.baseline),
          failOn,
          failOnLicenses,
          failOnIncomplete: options.failOnIncomplete ? true : null,
          allowIncomplete: !!options.allowIncomplete
        });

        renderEcosystemReport(report, format);
        if (report.exitCode !== EXIT_CODES.PASS) {
          process.exitCode = report.exitCode;
        }
      } catch (error) {
        console.error(chalk.red('\n❌ polyglot scan failed:'), error.message);
        logger.debug(error.stack);
        process.exitCode = EXIT_CODES.ERROR;
      }
    });
};

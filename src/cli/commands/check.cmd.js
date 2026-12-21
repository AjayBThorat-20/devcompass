// src/cli/commands/check.cmd.js

const chalk = require('chalk');
const logger = require('../../shared/utils/logger').default;

const EXIT_ERROR = 3;

module.exports = function registerCheckCommand(program) {
  program
    .command('check <packages...>')
    .alias('preinstall')
    .description('Check packages BEFORE installing (OSV CVEs, KEV/EPSS, install scripts, typosquatting/slopsquatting, provenance, and license policy)')
    .option('-p, --path <path>', 'Project directory (reads devcompass.config.json)', process.cwd())
    .option('--json', 'Output structured JSON report')
    .option('--strict', 'Treat warnings (benign install scripts, deprecation, size jumps) as exit code 1')
    .option('--fail-on <level>', 'Severity threshold that blocks installation (critical, high, medium, low, kev)')
    .option('--fail-on-license <licenses>', 'Comma-separated SPDX license ids to block')
    .option('--fail-on-unknown-license', 'Block packages with missing, UNLICENSED, or unrecognized licenses')
    .option('--fail-on-invalid-license', 'Block packages with malformed SPDX license expressions')
    .option('--fail-on-incomplete', 'Exit 2 if npm registry, OSV, or download verification could not complete')
    .option('--org-policy <file>', 'Path to organization policy JSON file')
    .option('--team-policy <file>', 'Path to team policy JSON file')
    .option('--offline', 'Skip network lookups and report incomplete state cleanly')
    .option('--no-cache', 'Bypass reading and writing ~/.devcompass/cache')
    .option('--inspect-source', 'Download and statically inspect package tarball source code in memory without installing')
    .option('--install', 'Run the project package manager install ONLY if every package passes the check (pinned @version --ignore-scripts)')
    .option('--allow-remote', 'Allow https://, git+ssh://, github:, or file: specs under --install')
    .option('-D, --save-dev', 'With --install, add checked packages as devDependencies')
    .option('--dry-run', 'With --install, print the package manager command without installing')
    .action(async (packages, options) => {
      try {
        const failOnLicenses = options.failOnLicense
          ? options.failOnLicense.split(',').map(s => s.trim()).filter(Boolean)
          : null;

        const { runCheck } = require('../../features/preinstall');
        const result = await runCheck(packages, {
          projectPath: options.path,
          json: !!options.json,
          strict: !!options.strict,
          failOn: options.failOn || null,
          failOnLicenses,
          failOnUnknownLicense: options.failOnUnknownLicense === true ? true : null,
          failOnInvalidLicense: options.failOnInvalidLicense === true ? true : null,
          failOnIncomplete: !!options.failOnIncomplete,
          orgPolicy: options.orgPolicy || null,
          teamPolicy: options.teamPolicy || null,
          offline: !!options.offline,
          useCache: options.cache !== false,
          inspectSource: !!options.inspectSource,
          install: !!options.install,
          allowRemote: !!options.allowRemote,
          saveDev: !!options.saveDev,
          dryRun: !!options.dryRun
        });
        if (result && typeof result.exitCode === 'number' && result.exitCode !== 0) {
          process.exitCode = result.exitCode;
        }
      } catch (error) {
        console.error(chalk.red('\n❌ Pre-install check failed:'), error.message);
        logger.debug(error.stack);
        process.exit(EXIT_ERROR);
      }
    });
};

// src/cli/commands/container.cmd.js
//
// `devcompass container [target]` (alias: `docker`)
// Scans Dockerfiles, Compose files, container image tarballs, OCI layouts,
// unpacked rootfs trees, and local Docker/Podman images for misconfigurations
// and OS package CVEs (with CISA KEV + EPSS enrichment).

const chalk = require('chalk');
const { validateFailOn, EXIT_CODES } = require('../../core/services/policy-gate');
const logger = require('../../shared/utils/logger').default;

const VALID_FORMATS = ['console', 'json', 'sarif', 'markdown', 'cyclonedx', 'sbom', 'spdx'];

module.exports = function registerContainerCommand(program) {
  program
    .command('container [target]')
    .alias('docker')
    .description('Scan Dockerfiles, Compose files, and container images for misconfigurations and OS package CVEs')
    .option('-p, --path <path>', 'Project path, Dockerfile, unpacked rootfs/OCI dir, or image tarball', process.cwd())
    .option('-f, --dockerfile <file>', 'Specific Dockerfile or Compose file path')
    .option('-t, --tarball <file>', 'Inspect a Docker `docker save` or OCI image tarball (.tar/.tar.gz)')
    .option('-i, --image <ref>', 'Inspect a local Docker or Podman image reference via safe save')
    .option('--json', 'Output JSON report (shorthand for --format json)')
    .option('--format <format>', 'Output format: console, json, sarif, markdown, cyclonedx, sbom, spdx')
    .option('--offline', 'Run Dockerfile/Compose/image extraction locally without querying OSV')
    .option('--no-cache', 'Bypass ~/.devcompass/cache CVE cache')
    .option('--fail-on <level>', 'Fail (exit 1) at or above severity: critical, high, medium, low, kev')
    .option('--fail-on-incomplete', 'Exit 2 if OS package OSV lookups were skipped or failed')
    .option('--allow-incomplete', 'Opt out of exit 2 when gated container lookups are skipped or incomplete')
    .action(async (targetArg, options) => {
      try {
        const format = String(options.format || (options.json ? 'json' : 'console')).toLowerCase();
        if (!VALID_FORMATS.includes(format)) {
          console.error(chalk.red(`\n❌ --format must be one of: ${VALID_FORMATS.join(', ')}\n`));
          process.exitCode = EXIT_CODES.ERROR;
          return;
        }

        const failOn = options.failOn ? validateFailOn(options.failOn) : null;
        const targetPath = targetArg || options.path || process.cwd();

        const { analyzeContainer, renderContainerReport } = require('../../features/container');
        const report = await analyzeContainer(targetPath, {
          dockerfile: options.dockerfile || null,
          tarball: options.tarball || null,
          image: options.image || null,
          offline: Boolean(options.offline),
          useCache: options.cache !== false,
          failOn,
          failOnIncomplete: options.failOnIncomplete ? true : null,
          allowIncomplete: !!options.allowIncomplete
        });

        renderContainerReport(report, format);
        if (report.exitCode !== EXIT_CODES.PASS) {
          process.exitCode = report.exitCode;
        }
      } catch (error) {
        console.error(chalk.red('\n❌ container scan failed:'), error.message);
        logger.debug(error.stack);
        process.exitCode = EXIT_CODES.ERROR;
      }
    });
};

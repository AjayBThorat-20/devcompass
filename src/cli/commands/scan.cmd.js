// src/cli/commands/scan.cmd.js
//
// Zero-configuration `discover` & `scan` commands (`DX-01`–`DX-28`).
// - `devcompass discover [path]`: read-only ecosystem, workspace, container, and ScanPlan inspection
// - `devcompass scan [path]`: runs the comprehensive zero-config ScanPlan across all detected engines

const chalk = require('chalk');

module.exports = function registerScanCommands(program) {
  program
    .command('discover')
    .description('Discover languages, package managers, workspaces, containers, and applicable DevCompass engines (read-only)')
    .argument('[path]', 'Project directory path')
    .option('-p, --path <path>', 'Project directory path')
    .option('--offline', 'Plan for offline-only execution')
    .option('--allow-root-scan', 'Allow scanning even if target is filesystem root or home directory')
    .option('--json', 'Output discovery report & ScanPlan JSON')
    .action((pathArg, options) => {
      const { buildScanPlan } = require('../../core/discovery/scan-plan');
      try {
        const target = pathArg || options.path || process.cwd();
        const plan = buildScanPlan(target, {
          zeroConfig: true,
          comprehensive: true,
          offline: Boolean(options.offline),
          allowRootScan: Boolean(options.allowRootScan),
          _entrypoint: 'cli'
        });
        if (options.json) {
          console.log(JSON.stringify(plan, null, 2));
          return;
        }
        const d = plan.discovery;
        console.log(chalk.bold.cyan(`\n🔍 DevCompass Project Discovery (${d.projectName}@${d.projectVersion})\n`));
        console.log(`  Path:        ${d.projectPath}`);
        console.log(`  Package Mgr: ${d.packageManagers.primary || 'none'}${d.packageManagers.lockfiles.length > 0 ? ` (${d.packageManagers.lockfiles.map(l => l.file).join(', ')})` : ''}`);
        if (d.frameworks.length > 0) console.log(`  Frameworks:  ${d.frameworks.join(', ')}`);
        if (d.ecosystems.nonJs.length > 0) console.log(`  Polyglot:    ${d.ecosystems.nonJs.map(e => e.id).join(', ')}`);
        if (d.containers.dockerfiles.length > 0 || d.containers.composeFiles.length > 0) {
          console.log(`  Containers:  ${d.containers.dockerfiles.length} Dockerfile(s), ${d.containers.composeFiles.length} Compose file(s)`);
        }
        console.log('\n  Applicable Engines:');
        for (const eng of plan.engines) {
          const mark = eng.enabled ? chalk.green('✔') : chalk.gray('○');
          console.log(`    ${mark} ${eng.id.padEnd(16)} — ${eng.reason}`);
        }
        if (plan.conflicts.length > 0) {
          console.log(chalk.yellow('\n  Conflicts:'));
          for (const c of plan.conflicts) console.log(chalk.yellow(`    ⚠ ${c}`));
        }
        if (plan.limitations.length > 0) {
          console.log(chalk.yellow('\n  Limitations:'));
          for (const l of plan.limitations) console.log(chalk.yellow(`    ℹ ${l}`));
        }
        console.log('');
      } catch (error) {
        console.error(chalk.red(`\n❌ Discovery error: ${error.message}\n`));
        process.exitCode = 3;
      }
    });

  program
    .command('scan')
    .description('Zero-configuration comprehensive security, reachability, container, and polyglot scan')
    .argument('[path]', 'Project directory path')
    .option('-p, --path <path>', 'Project directory path')
    .option('--json', 'Output JSON report')
    .option('--format <format>', 'Output format: console, deep, json, sarif, markdown, cyclonedx, sbom, spdx')
    .option('--offline', 'Run offline-capable checks only')
    .option('--no-cache', 'Bypass cache')
    .option('--incremental', 'Reuse unchanged collectors and AST caches across runs')
    .option('--fail-on <level>', 'Fail on severity at or above: critical, high, medium, low, kev')
    .option('--fail-on-license <licenses>', 'Comma-separated blocked SPDX licenses')
    .option('--fail-on-unknown-license', 'Fail policy gate on unknown package licenses')
    .option('--fail-on-invalid-license', 'Fail policy gate on invalid SPDX license expressions')
    .option('--org-policy <file>', 'Organization policy JSON file (non-overridable floor)')
    .option('--team-policy <file>', 'Team policy JSON file (non-overridable floor)')
    .option('--cache-ttl <seconds>', 'Maximum age in seconds for reusing cached network collectors in incremental mode')
    .option('--image <ref>', 'Local Docker/Podman image reference to inspect (implies container scan)')
    .option('--container-tarball <path>', 'Path to Docker/OCI image tarball to inspect (implies container scan)')
    .option('--langs <langs>', 'Comma-separated language filter for polyglot scanning (e.g. python,go,rust,java)')
    .option('--summary-file <path>', 'Write a Markdown summary from the same scan snapshot')
    .option('--fail-on-incomplete', 'Exit 2 when any scan check is incomplete or skipped')
    .option('--allow-incomplete', 'Permit incomplete checks cleanly without failing the gate')
    .option('--baseline', 'Report/gate only findings missing from .devcompass-baseline.json')
    .option('--only-direct', 'Restrict policy matching to direct dependencies')
    .option('--reachable-only', 'Exclude statically verified unreachable CVEs from policy failure')
    .option('--no-container', 'Skip detected Dockerfile/Compose container checks')
    .option('--no-polyglot', 'Skip detected Python/Go/Rust/Java ecosystem checks')
    .option('--no-unused-code', 'Skip opt-in AST/Knip dead code checks')
    .option('--no-reachability', 'Skip AST reachability tracing')
    .option('--allow-root-scan', 'Allow scanning bare root/home directory')
    .action(async (pathArg, options) => {
      const { runAnalyze } = require('../../features/analyze');
      const target = pathArg || options.path || process.cwd();
      try {
        const format = options.json ? 'json' : (options.format || 'console');
        const failOnLicenses = options.failOnLicense
          ? String(options.failOnLicense).split(',').map(s => s.trim()).filter(Boolean)
          : null;
        const cacheTtlSeconds = options.cacheTtl !== undefined ? Number.parseInt(options.cacheTtl, 10) : null;
        const result = await runAnalyze({
          projectPath: target,
          mode: format === 'deep' ? 'deep' : 'default',
          format: format === 'deep' ? 'console' : format,
          json: Boolean(options.json),
          zeroConfig: true,
          comprehensive: true,
          offline: Boolean(options.offline),
          noCache: options.cache === false,
          incremental: options.incremental ? true : null,
          cacheTtlSeconds: Number.isFinite(cacheTtlSeconds) ? cacheTtlSeconds : null,
          failOn: options.failOn || null,
          failOnLicenses,
          failOnUnknownLicense: Boolean(options.failOnUnknownLicense),
          failOnInvalidLicense: Boolean(options.failOnInvalidLicense),
          orgPolicy: options.orgPolicy || null,
          teamPolicy: options.teamPolicy || null,
          failOnIncomplete: options.failOnIncomplete === true ? true : null,
          allowIncomplete: options.allowIncomplete === true ? true : null,
          baseline: Boolean(options.baseline),
          onlyDirect: Boolean(options.onlyDirect),
          reachableOnly: options.reachableOnly ? true : null,
          includeContainer: (options.image || options.containerTarball) ? true : (options.container === false ? false : undefined),
          containerImage: options.image || null,
          containerTarball: options.containerTarball || null,
          includePolyglot: options.langs ? true : (options.polyglot === false ? false : undefined),
          polyglotLangs: options.langs || null,
          includeUnusedCode: options.unusedCode === false ? false : undefined,
          includeReachability: options.reachability === false ? false : undefined,
          summaryFile: options.summaryFile || null,
          allowRootScan: Boolean(options.allowRootScan),
          _entrypoint: 'cli'
        });
        if (result && result.exitCode !== undefined && result.exitCode !== 0) {
          process.exitCode = result.exitCode;
        }
      } catch (error) {
        console.error(chalk.red(`\n❌ Error: ${error.message}\n`));
        process.exitCode = 3;
      }
    });
};

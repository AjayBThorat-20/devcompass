// src/cli/commands/policy.cmd.js

module.exports = function registerPolicyCommand(program) {
  program
    .command('policy')
    .description('Explain resolved EffectivePolicy or check a codebase against org -> team -> project floors')
    .argument('[action]', 'Action: check | explain', 'check')
    .argument('[path]', 'Project directory path')
    .option('-p, --path <path>', 'Project path')
    .option('--org-policy <file>', 'Path to organization policy JSON file')
    .option('--team-policy <file>', 'Path to team policy JSON file')
    .option('--fail-on <level>', 'CLI override fail-on severity')
    .option('--fail-on-license <licenses>', 'Comma-separated blocked SPDX licenses')
    .option('--fail-on-unknown-license', 'Fail policy gate on unknown package licenses')
    .option('--fail-on-invalid-license', 'Fail policy gate on invalid SPDX license expressions')
    .option('--reachable-only', 'Exclude statically verified unreachable CVEs from policy failure')
    .option('--only-direct', 'Restrict policy matching to direct dependencies')
    .option('--baseline', 'Report/gate only findings missing from .devcompass-baseline.json')
    .option('--fail-on-incomplete', 'Exit 2 when any scan check is incomplete or skipped')
    .option('--allow-incomplete', 'Attempt waiver for incomplete checks')
    .option('--no-container', 'Skip detected Dockerfile/Compose container checks')
    .option('--no-polyglot', 'Skip detected Python/Go/Rust/Java ecosystem checks')
    .option('--no-unused-code', 'Skip AST/Knip dead code checks')
    .option('--no-reachability', 'Skip AST reachability tracing')
    .option('--offline', 'Run offline-capable checks only during `policy check`')
    .option('--config-only', 'Validate policy configuration and waivers without scanning the repository')
    .option('--json', 'Output structured JSON')
    .action(async (action, pathArg, options) => {
      const { evaluateHierarchicalPolicy } = require('../../core/config/org-policy');
      const { runAnalyze } = require('../../features/analyze');
      const targetPath = pathArg || options.path || process.cwd();
      const failOnLicenses = options.failOnLicense
        ? String(options.failOnLicense).split(',').map(s => s.trim()).filter(Boolean)
        : null;
      const triOpts = {
        includeContainer: options.container === false ? false : undefined,
        includePolyglot: options.polyglot === false ? false : undefined,
        includeUnusedCode: options.unusedCode === false ? false : undefined,
        includeReachability: options.reachability === false ? false : undefined
      };
      try {
        let scanResult = null;
        if (action === 'check' && !options.configOnly) {
          scanResult = await runAnalyze({
            projectPath: targetPath,
            mode: 'silent',
            silent: true,
            json: false,
            saveHistory: false,
            zeroConfig: true,
            offline: Boolean(options.offline),
            orgPolicy: options.orgPolicy || null,
            teamPolicy: options.teamPolicy || null,
            failOn: options.failOn || null,
            failOnLicenses,
            failOnUnknownLicense: Boolean(options.failOnUnknownLicense),
            failOnInvalidLicense: Boolean(options.failOnInvalidLicense),
            reachableOnly: options.reachableOnly ? true : null,
            onlyDirect: Boolean(options.onlyDirect),
            baseline: Boolean(options.baseline),
            failOnIncomplete: options.failOnIncomplete === true ? true : null,
            allowIncomplete: options.allowIncomplete === true ? true : null,
            ...triOpts,
            _entrypoint: 'cli'
          });
        }

        const res = evaluateHierarchicalPolicy({
          projectPath: targetPath,
          orgPolicy: options.orgPolicy || null,
          teamPolicy: options.teamPolicy || null,
          cliOptions: {
            failOn: options.failOn || null,
            failOnLicenses,
            failOnUnknownLicense: Boolean(options.failOnUnknownLicense),
            failOnInvalidLicense: Boolean(options.failOnInvalidLicense),
            reachableOnly: options.reachableOnly ? true : null,
            onlyDirect: Boolean(options.onlyDirect),
            failOnIncomplete: options.failOnIncomplete === true ? true : null,
            allowIncomplete: options.allowIncomplete === true ? true : null,
            ...triOpts
          },
          scanResult
        });
        if (options.json) {
          console.log(JSON.stringify({ mode: action === 'explain' ? 'explain' : (options.configOnly ? 'config-check' : 'scan-check'), ...res }, null, 2));
        } else {
          if (action === 'explain') {
            console.log(`Policy (explain — configuration only, codebase not scanned): ${res.compliant ? '✔ Valid' : '❌ Policy conflicts found'}`);
          } else {
            console.log(`Policy (check${options.configOnly ? ' — config only' : ''}): ${res.compliant ? '✔ Compliant' : '❌ Violations found'}`);
          }
          console.log(`  Effective failOn:   ${res.effectivePolicy.failOn || 'none'} (${res.effectivePolicy.origins.failOn})`);
          console.log(`  Banned licenses:    ${res.effectivePolicy.failOnLicenses.join(', ') || 'none'}`);
          console.log(`  Required checks:    ${res.effectivePolicy.requiredChecks.join(', ') || 'none'}`);
          if (res.scanDecision) {
            console.log(`  Scan evaluation:    exitCode=${res.scanDecision.exitCode}, matched=${res.scanDecision.matchedCount}, coverageComplete=${res.scanDecision.coverageComplete}`);
          }
          res.waiverViolations.forEach(v => console.error(`  ❌ Waiver: ${v}`));
          res.policyViolations.forEach(v => console.error(`  ❌ Policy: ${v}`));
        }
        if (!res.compliant) {
          process.exitCode = res.scanDecision?.exitCode === 2 ? 2 : 1;
        }
      } catch (error) {
        console.error(`❌ Policy error: ${error.message}`);
        process.exitCode = 3;
      }
    });
};

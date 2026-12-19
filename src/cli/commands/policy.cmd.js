// src/cli/commands/policy.cmd.js

module.exports = function registerPolicyCommand(program) {
  program
    .command('policy')
    .description('Evaluate organization -> team -> project hierarchical policy floors & waiver compliance')
    .argument('[action]', 'Action: check | explain', 'check')
    .argument('[path]', 'Project directory path')
    .option('-p, --path <path>', 'Project path')
    .option('--org-policy <file>', 'Path to organization policy JSON file')
    .option('--team-policy <file>', 'Path to team policy JSON file')
    .option('--fail-on <level>', 'CLI override fail-on severity')
    .option('--allow-incomplete', 'Attempt waiver for incomplete checks')
    .option('--json', 'Output structured JSON')
    .action((action, pathArg, options) => {
      const { evaluateHierarchicalPolicy } = require('../../core/config/org-policy');
      try {
        const res = evaluateHierarchicalPolicy({
          projectPath: pathArg || options.path || process.cwd(),
          orgPolicy: options.orgPolicy || null,
          teamPolicy: options.teamPolicy || null,
          cliOptions: {
            failOn: options.failOn || null,
            allowIncomplete: options.allowIncomplete === true ? true : null
          }
        });
        if (options.json) {
          console.log(JSON.stringify(res, null, 2));
        } else {
          console.log(`Policy (${action}): ${res.compliant ? '✔ Compliant' : '❌ Violations found'}`);
          console.log(`  Effective failOn: ${res.effectivePolicy.failOn || 'none'} (${res.effectivePolicy.origins.failOn})`);
          console.log(`  Banned licenses:  ${res.effectivePolicy.failOnLicenses.join(', ') || 'none'}`);
          res.waiverViolations.forEach(v => console.error(`  ❌ ${v}`));
        }
        if (!res.compliant) process.exitCode = 1;
      } catch (error) {
        console.error(`❌ Policy error: ${error.message}`);
        process.exitCode = 3;
      }
    });
};

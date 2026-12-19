// src/cli/commands/doctor.cmd.js

module.exports = function registerDoctorCommand(program) {
  program
    .command('doctor')
    .description('Diagnose Node/PM runtime, native parsers, local storage permissions, workspace setup, and optional connectivity')
    .argument('[path]', 'Project directory (defaults to current working directory)')
    .option('-p, --path <path>', 'Project directory path')
    .option('--check-network', 'Probe connectivity to OSV, npm registry, and GitHub API')
    .option('--fix', 'Apply opt-in safe local repairs (e.g. tighten 0700/0600 storage permissions)')
    .option('--json', 'Output structured diagnostics JSON')
    .action(async (pathArg, options) => {
      const { runDoctor } = require('../../features/doctor');
      const targetPath = pathArg || options.path || process.cwd();
      try {
        const report = await runDoctor({
          projectPath: targetPath,
          checkNetwork: Boolean(options.checkNetwork),
          fix: Boolean(options.fix),
          json: Boolean(options.json)
        });
        if (!report.ok) process.exitCode = 1;
      } catch (error) {
        console.error(`❌ Doctor failed: ${error.message}`);
        process.exitCode = 3;
      }
    });
};

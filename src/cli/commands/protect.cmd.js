// src/cli/commands/protect.cmd.js

module.exports = function registerProtectCommand(program) {
  program
    .command('protect')
    .description('Guarded package install wrapper & install audit log (run, shim, history)')
    .argument('[action]', 'Action: run | shim | history', 'history')
    .argument('[pm]', 'Package manager: npm | pnpm | yarn | bun')
    .argument('[args...]', 'Arguments to pass cleanly to the package manager')
    .option('-p, --path <path>', 'Project path')
    .option('--shell <shell>', 'Shell format for shim: bash | zsh | powershell', 'bash')
    .option('--strict', 'Treat warnings as blocking')
    .option('--offline', 'Run offline checks only')
    .option('--fail-on <level>', 'Fail on severity at or above: critical, high, medium, low, kev')
    .option('--fail-on-incomplete', 'Block installation when pre-install scan is incomplete')
    .option('--org-policy <file>', 'Path to organization policy JSON file')
    .option('--team-policy <file>', 'Path to team policy JSON file')
    .option('--json', 'Output JSON')
    .action(async (action, pm, pmArgs, options) => {
      const protect = require('../../features/protect');
      try {
        if (action === 'shim') {
          const text = protect.generateProtectShim({ packageManager: pm || 'npm', shell: options.shell });
          console.log(text);
          return;
        }
        if (action === 'run') {
          const res = await protect.runProtectedInstall(pm || 'npm', pmArgs || [], {
            projectPath: options.path || process.cwd(),
            strict: Boolean(options.strict),
            offline: Boolean(options.offline),
            failOn: options.failOn || null,
            failOnIncomplete: Boolean(options.failOnIncomplete),
            orgPolicy: options.orgPolicy || null,
            teamPolicy: options.teamPolicy || null,
            json: Boolean(options.json)
          });
          if (options.json) console.log(JSON.stringify(res, null, 2));
          if (res.exitCode !== undefined && res.exitCode !== 0) process.exitCode = res.exitCode;
          return;
        }
        const history = protect.readAuditHistory();
        if (options.json) console.log(JSON.stringify(history, null, 2));
        else if (history.length === 0) console.log('No guarded install events recorded yet.');
        else history.forEach(h => console.log(`[${h.timestamp}] ${h.pm} ${h.specs.join(' ')} -> ${h.verdict} (exit=${h.exitCode})`));
      } catch (error) {
        console.error(`❌ Protect error: ${error.message}`);
        process.exitCode = 3;
      }
    });
};

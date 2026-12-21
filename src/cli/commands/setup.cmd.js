// src/cli/commands/setup.cmd.js

module.exports = function registerSetupCommand(program) {
  program
    .command('setup')
    .description('Configure, verify, or uninstall DevCompass MCP/CI integration (cursor, claude, codex, vscode, ci)')
    .argument('[target]', 'Integration target: cursor | claude | codex | vscode | ci')
    .option('-p, --path <path>', 'Project workspace root path')
    .option('--scope <scope>', 'Config scope: project or user', 'project')
    .option('--yes', 'Apply changes (without --yes, previews safely without writing)')
    .option('--dry-run', 'Preview config changes without writing')
    .option('--status', 'Inspect existing integrations and run MCP handshake check')
    .option('--uninstall', 'Remove DevCompass registration while keeping existing user entries')
    .option('--force', 'Override ownership/modification safety guard when updating or uninstalling CI workflows')
    .option('--verify-live-command', 'Run a live stdio MCP handshake against the configured executable')
    .option('--json', 'Output structured JSON')
    .action(async (target, options) => {
      const { runSetup } = require('../../features/setup');
      try {
        const res = await runSetup(target || null, {
          projectPath: options.path || process.cwd(),
          scope: options.scope || 'project',
          yes: Boolean(options.yes),
          dryRun: Boolean(options.dryRun),
          statusOnly: Boolean(options.status || !target),
          uninstall: Boolean(options.uninstall),
          force: Boolean(options.force),
          verifyLiveCommand: Boolean(options.verifyLiveCommand),
          json: Boolean(options.json)
        });
        if (res.handshake && !res.handshake.ok) process.exitCode = 1;
      } catch (error) {
        console.error(`❌ Setup failed: ${error.message}`);
        process.exitCode = 3;
      }
    });
};

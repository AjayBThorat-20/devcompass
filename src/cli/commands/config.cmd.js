// src/cli/commands/config.cmd.js

module.exports = function registerConfigCommand(program) {
  program
    .command('config')
    .description('Configure DevCompass settings')
    .option('--github-token <token>', 'Set GitHub Personal Access Token')
    .option('--remove-github-token', 'Remove GitHub token')
    .option('--show', 'Show current configuration')
    .action(async (options) => {
      const config = require('../../features/config');
      await config(options);
    });
};
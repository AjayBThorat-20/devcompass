// src/cli/commands/backup.cmd.js

// See graph.cmd.js for why parseInt can't be passed to commander bare.
const parseIntOption = (value) => parseInt(value, 10);

module.exports = function registerBackupCommand(program) {
  program
    .command('backup <action>')
    .description('Manage backups (list, restore, clean, info)')
    .option('-p, --path <path>', 'Project path', process.cwd())
    .option('-n, --name <name>', 'Backup name (for restore/info commands)')
    .option('-f, --force', 'Skip confirmation prompts', false)
    .option('--keep <number>', 'Number of backups to keep (for clean command)', parseIntOption, 5)
    .action(async (action, options) => {
      const backup = require('../../features/backup');
      await backup(action, options);
    });
};
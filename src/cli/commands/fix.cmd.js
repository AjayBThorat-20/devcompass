// src/cli/commands/fix.cmd.js

const chalk = require('chalk');
const logger = require('../../shared/utils/logger').default;

module.exports = function registerFixCommand(program) {
  program
    .command('fix [action]')
    .description('Fix issues automatically with safe defaults (or `fix undo` to revert the last --migrate-syntax run)')
    .option('-p, --path <path>', 'Project path', process.cwd())
    .option('--all', 'Apply all fixes including risky ones (never removes a package — see --remove-unused)')
    .option('--remove-unused', 'Also uninstall packages flagged as unused. Detection is a heuristic (dynamic requires, CLI-only deps, framework conventions), so confirm nothing imports them first')
    .option('--overrides', 'Pin patched versions in package.json "overrides" for vulnerable transitive dependencies')
    .option('-y, --yes', 'Skip confirmation prompt', false)
    .option('--dry-run', 'Show what would be fixed without making changes')
    .option('--dry', 'Alias for --dry-run')
    .option('--preview', 'Preview fixes without applying')
    .option('--verbose', 'Show detailed output')
    .option('--migrate-syntax', 'On major-version fixes, also rewrite source call-sites (built-in codemods, falling back to your configured AI provider) — nothing is committed; verify with your tests, or run `devcompass fix undo`')
    .option('--allow-external-ai', 'Permit --migrate-syntax to upload source files to a configured external AI provider (required with -y/--yes in non-interactive runs)', false)
    .option('--verify', 'Run the project test suite after applying fixes and automatically roll back on failure')
    .option('--test-cmd <command>', 'Custom test command used with --verify (default: detected package manager test)')
    .option('--allow-incomplete', 'Allow installing fixes even if pre-install target screening is incomplete (e.g. offline)', false)
    .option('--org-policy <file>', 'Path to organization policy JSON file')
    .option('--team-policy <file>', 'Path to team policy JSON file')
    .option('--caret-overrides', 'Write ^version instead of exact pinned versions for --overrides', false)
    .action(async (action, options) => {
      try {
        if (action === 'undo') {
          const { runFixUndo } = require('../../features/fix');
          await runFixUndo({ projectPath: options.path });
          return;
        }
        if (action) {
          console.error(chalk.red(`\n❌ Unknown fix action "${action}". Did you mean: devcompass fix undo?`));
          process.exitCode = 1;
          return;
        }

        const { runFix } = require('../../features/fix');
        await runFix({
          mode: options.all ? 'all' : 'safe',
          projectPath: options.path,
          skipConfirm: options.yes,
          dryRun: options.dryRun || options.dry || options.preview,
          preview: options.preview,
          removeUnused: !!options.removeUnused,
          includeOverrides: !!options.overrides,
          verbose: options.verbose,
          migrateSyntax: options.migrateSyntax,
          allowExternalAI: !!options.allowExternalAi,
          allowIncomplete: !!options.allowIncomplete,
          orgPolicy: options.orgPolicy || null,
          teamPolicy: options.teamPolicy || null,
          overrideRange: options.caretOverrides ? 'caret' : 'exact',
          verify: !!options.verify,
          testCmd: options.testCmd || null
        });
      } catch (error) {
        console.error(chalk.red('\n❌ Fix failed:'), error.message);
        logger.debug(error.stack);
        process.exitCode = 1;
      }
    });
};
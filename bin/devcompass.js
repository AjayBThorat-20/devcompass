#!/usr/bin/env node

const { Command } = require('commander');
const chalk = require('chalk');
const packageJson = require('../package.json');
const logger = require('../src/shared/utils/logger').default;

// CL-08: --verbose (or DEBUG=1) should raise the log level before any
// subcommand action runs. Checked directly against argv (rather than only
// via a Commander preAction hook) so it also takes effect on paths that
// exit before Commander's action lifecycle runs, e.g. `--version`.
// Root-level flag is `--verbose` only (no `-v`) since `-v` is already bound
// to `--version` below, and some subcommands (fix, ai, compare, snapshot)
// declare their own local `-v/--verbose` for bespoke logic.
if (process.argv.includes('--verbose')) {
  logger.setLevel('debug');
}

const program = new Command();

program
  .exitOverride()
  .name('devcompass')
  .description('Checks npm dependencies for vulnerabilities, license risks, unused and outdated packages, with a CI gate')
  .version(packageJson.version, '-v, --version', 'Display version information')
  .option('--verbose', 'Enable verbose/debug logging (same as DEBUG=1)')
  .addHelpText('after', `
${chalk.gray('Author:')} Ajay Thorat
${chalk.gray('GitHub:')} ${chalk.cyan('https://github.com/AjayBThorat-20/devcompass')}
${chalk.gray('Docs:')}   ${chalk.cyan('https://devcompass.ajaythorat.com')}
  `);

require('../src/cli/commands/analyze.cmd')(program);
require('../src/cli/commands/check.cmd')(program);
require('../src/cli/commands/unused.cmd')(program);
require('../src/cli/commands/mcp.cmd')(program);
require('../src/cli/commands/baseline.cmd')(program);
require('../src/cli/commands/fix.cmd')(program);
require('../src/cli/commands/backup.cmd')(program);
require('../src/cli/commands/graph.cmd')(program);
require('../src/cli/commands/why.cmd')(program);
require('../src/cli/commands/reachability.cmd')(program);
require('../src/cli/commands/history.cmd')(program);
require('../src/cli/commands/compare.cmd')(program);
require('../src/cli/commands/snapshot.cmd')(program);
require('../src/cli/commands/timeline.cmd')(program);
require('../src/cli/commands/cve.cmd')(program);
require('../src/cli/commands/llm.cmd')(program);
require('../src/cli/commands/ai.cmd')(program);
require('../src/cli/commands/config.cmd')(program);
require('../src/cli/commands/clean.cmd')(program);
require('../src/cli/commands/container.cmd')(program);
require('../src/cli/commands/polyglot.cmd')(program);
require('../src/cli/commands/scan.cmd')(program);
require('../src/cli/commands/doctor.cmd')(program);
require('../src/cli/commands/setup.cmd')(program);
require('../src/cli/commands/monitor.cmd')(program);
require('../src/cli/commands/protect.cmd')(program);
require('../src/cli/commands/team.cmd')(program);
require('../src/cli/commands/policy.cmd')(program);
require('../src/cli/commands/release.cmd')(program);

const cliArgs = process.argv.slice(2);
const isDefaultAnalyze = cliArgs.length === 0 || (cliArgs.length === 1 && cliArgs[0] === '--verbose');

if (isDefaultAnalyze) {
  (async () => {
    try {
      const { runAnalyze } = require('../src/features/analyze');
      const result = await runAnalyze({ mode: 'default', zeroConfig: true, comprehensive: true, _entrypoint: 'cli' });
      if (result && result.exitCode !== undefined && result.exitCode !== 0) {
        process.exitCode = result.exitCode;
      }
    } catch (error) {
      console.error(chalk.red('\n❌ Error:'), error.message);
      logger.debug(error.stack);
      process.exitCode = 3;
    }
  })();
} else {
  program.parseAsync(process.argv).catch((error) => {
    // Help display & --version throw CommanderError with exitCode === 0 under exitOverride().
    if (error && error.code && String(error.code).startsWith('commander.') && error.exitCode === 0) {
      return;
    }
    // Commander already printed parse errors before throwing under exitOverride().
    if (!error?.code || !String(error.code).startsWith('commander.')) {
      console.error(chalk.red('\n❌ Error:'), error.message);
      logger.debug(error.stack);
    }
    process.exitCode = 3;
  });
}
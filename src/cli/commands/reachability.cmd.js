// src/cli/commands/reachability.cmd.js
//
// `devcompass reachability [package]` (alias: `reach`)
// Traces source import graphs, entrypoint paths, node_modules package hops,
// and vulnerable-function call sites for vulnerabilities or target packages.

const chalk = require('chalk');
const logger = require('../../shared/utils/logger').default;

const VALID_FORMATS = ['console', 'json', 'sarif', 'markdown'];
const EXIT_ERROR = 3;

module.exports = function registerReachabilityCommand(program) {
  program
    .command('reachability [package]')
    .alias('reach')
    .description('Trace source import graphs and vulnerable-function call reachability')
    .option('-p, --path <path>', 'Project path', process.cwd())
    .option('--lang <ecosystem>', 'Trace non-JS reachability (e.g. python, go)')
    .option('--symbol <list>', 'Comma-separated function/export names to trace (e.g. template,merge)')
    .option('--json', 'Output JSON report (shorthand for --format json)')
    .option('--format <format>', 'Output format: console, json, sarif, markdown')
    .option('--production', 'Ignore test files when checking reachability')
    .option('--offline', 'Analyze local dependency imports without querying OSV/NVD')
    .option('--no-node-modules', 'Skip intra-package node_modules AST traversal')
    .option('--no-cache', 'Bypass ~/.devcompass/cache CVE cache')
    .option('--fail-on-reachable', 'Exit 1 if any vulnerability or target package is reachable')
    .option('--fail-on-incomplete', 'Exit 2 if CVE lookup or lockfile graph is incomplete')
    .action(async (packageArg, options) => {
      try {
        const format = options.format || (options.json ? 'json' : 'console');
        if (!VALID_FORMATS.includes(format)) {
          console.error(chalk.red(`\n❌ --format must be one of: ${VALID_FORMATS.join(', ')}\n`));
          process.exitCode = EXIT_ERROR;
          return;
        }

        const { analyzeReachability, analyzeCrossLangReachability, renderReachabilityReport } = require('../../features/reachability');
        if (options.lang && !['js', 'javascript', 'ts', 'typescript', 'npm'].includes(String(options.lang).toLowerCase())) {
          const syms = options.symbol ? String(options.symbol).split(',').map(s => s.trim()).filter(Boolean) : [];
          const cross = analyzeCrossLangReachability(options.path, {
            lang: options.lang,
            targets: packageArg ? [{ name: packageArg, symbols: syms }] : []
          });
          console.log(JSON.stringify(cross, null, 2));
          if (options.failOnReachable && cross.findings.some(f => f.reachable)) process.exitCode = 1;
          else if (options.failOnIncomplete && !cross.coverageComplete) process.exitCode = 2;
          return;
        }
        const report = await analyzeReachability(options.path, {
          targetPackage: packageArg || null,
          symbols: options.symbol || null,
          offline: Boolean(options.offline),
          production: Boolean(options.production),
          inspectNodeModules: options.nodeModules !== false,
          useCache: options.cache !== false,
          failOnReachable: Boolean(options.failOnReachable),
          failOnIncomplete: Boolean(options.failOnIncomplete)
        });

        renderReachabilityReport(report, format);
        if (report.exitCode !== 0) process.exitCode = report.exitCode;
      } catch (error) {
        console.error(chalk.red('\n❌ reachability failed:'), error.message);
        logger.debug(error.stack);
        process.exitCode = EXIT_ERROR;
      }
    });
};

// src/cli/commands/unused.cmd.js
//
// `devcompass unused` — Complete unused code analysis (unused files, exports,
// unexported functions, TypeScript types/interfaces/enums, dependencies,
// unlisted dependencies, and unresolved imports).

const path = require('path');
const chalk = require('chalk');
const logger = require('../../shared/utils/logger').default;

const VALID_FORMATS = ['console', 'json', 'sarif', 'markdown'];
const EXIT_ERROR = 3;

module.exports = function registerUnusedCommand(program) {
  program
    .command('unused [targetPath]')
    .alias('deadcode')
    .description('Detect unused files, exports, functions, TypeScript types, dependencies, unlisted imports, and unresolved paths')
    .option('-p, --path <path>', 'Project path')
    .option('--type <categories>', 'Comma-separated categories: all, files, exports, functions, types, dependencies, unlisted, unresolved, enumMembers, duplicates', 'all')
    .option('--json', 'Output structured JSON report (shorthand for --format json)')
    .option('--format <format>', 'Output format: console, json, sarif, markdown')
    .option('--production', 'Analyze only production source code and dependencies (exclude test entries & devDependencies)')
    .option('--include-entry-exports', 'Also flag unused exports in package/project entry files')
    .option('--ignore-tests', 'Keep tests as consumers while filtering findings located in test files')
    .option('--no-gitignore', 'Include files ignored by .gitignore')
    .option('-W, --workspace <filter...>', 'Filter monorepo workspaces by name, path, or glob')
    .option('--no-ast', 'Disable oxc-parser AST unexported dead-function scan')
    .option('--no-knip', 'Use pure oxc-parser AST scanner without Knip subprocess')
    .option('--fail-on-unused', 'Exit 1 when any unused item is detected')
    .option('--max-unused <count>', 'Exit 1 when total unused findings exceed <count>')
    .option('--strict', 'Exit 1 on any unused finding (alias for --fail-on-unused)')
    .option('--fail-on-incomplete', 'Exit 2 if full scan fell back to partial AST mode')
    .option('--no-cache', 'Bypass ~/.devcompass/cache AST file cache')
    .action(async (targetPath, options) => {
      try {
        const format = options.format || (options.json ? 'json' : 'console');
        if (!VALID_FORMATS.includes(format)) {
          console.error(chalk.red(`\n❌ --format must be one of: ${VALID_FORMATS.join(', ')}\n`));
          process.exitCode = EXIT_ERROR;
          return;
        }

        let maxUnused = null;
        if (options.maxUnused !== undefined) {
          const parsedMax = Number(options.maxUnused);
          if (!Number.isInteger(parsedMax) || parsedMax < 0) {
            console.error(chalk.red('\n❌ --max-unused must be a non-negative integer\n'));
            process.exitCode = EXIT_ERROR;
            return;
          }
          maxUnused = parsedMax;
        }

        const projectPath = path.resolve(options.path || targetPath || process.cwd());
        const { analyzeUnusedCode, renderUnusedReport } = require('../../features/unused');

        const report = await analyzeUnusedCode(projectPath, {
          types: options.type,
          production: Boolean(options.production),
          includeEntryExports: Boolean(options.includeEntryExports),
          ignoreTests: Boolean(options.ignoreTests),
          noGitignore: options.gitignore === false,
          workspace: options.workspace || null,
          useKnip: options.knip !== false,
          includeAst: options.ast !== false,
          useCache: options.cache !== false,
          failOnUnused: Boolean(options.failOnUnused),
          maxUnused,
          strict: Boolean(options.strict),
          failOnIncomplete: Boolean(options.failOnIncomplete)
        });

        renderUnusedReport(report, { format });

        if (report.exitCode && report.exitCode !== 0) {
          process.exitCode = report.exitCode;
        }
      } catch (error) {
        console.error(chalk.red('\n❌ Unused code analysis failed:'), error.message);
        logger.debug(error.stack);
        process.exitCode = EXIT_ERROR;
      }
    });
};

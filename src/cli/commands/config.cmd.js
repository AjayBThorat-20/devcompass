// src/cli/commands/config.cmd.js

module.exports = function registerConfigCommand(program) {
  program
    .command('config')
    .description('Configure DevCompass settings or explain effective policy configuration')
    .option('-p, --path <path>', 'Project directory for --explain')
    .option('--explain', 'Explain validated devcompass.config.json settings and policy origins')
    .option('--json', 'Output JSON (with --explain)')
    .option('--github-token <token>', 'Set GitHub Personal Access Token (discouraged: prefer --github-token-stdin or GITHUB_TOKEN)')
    .option('--github-token-stdin', 'Read GitHub Personal Access Token securely from stdin')
    .option('--remove-github-token', 'Remove GitHub token')
    .option('--show', 'Show current configuration')
    .action(async (options) => {
      const config = require('../../features/config');
      const { resolveCliSecret } = require('../../shared/utils/read-secret');
      const resolvedOptions = { ...options };
      if (options.githubToken || options.githubTokenStdin) {
        try {
          const secret = await resolveCliSecret({
            explicitValue: options.githubToken || null,
            fromStdin: Boolean(options.githubTokenStdin),
            promptText: 'Enter GitHub Personal Access Token: ',
            flagName: '--github-token',
            stdinHint: '--github-token-stdin'
          });
          if (secret) resolvedOptions.githubToken = secret;
        } catch (err) {
          console.error(`❌ ${err.message}`);
          process.exitCode = 3;
          return;
        }
      }
      await config(resolvedOptions);
    });
};
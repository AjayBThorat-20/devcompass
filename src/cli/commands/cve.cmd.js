// src/cli/commands/cve.cmd.js

module.exports = function registerCveCommand(program) {
  program
    .command('cve')
    .description('Manage CVE vulnerability databases and API keys')
    .argument('[subcommand]', 'CVE subcommand (key, test, cache, sync, status)')
    .option('--set', 'Set API key')
    .option('--api-key <key>', 'API key value (discouraged: prefer --api-key-stdin or interactive prompt)')
    .option('--api-key-stdin', 'Read API key securely from stdin')
    .option('--key <key>', 'API key value (alias; prefer --api-key-stdin)')
    .option('--remove', 'Remove API key')
    .option('--list', 'List all API keys')
    .option('--clear', 'Clear cache')
    .option('--stats', 'Show cache statistics')
    .option('--archive <path>', 'Sync advisory index from local tar/tar.gz snapshot archive')
    .option('--json', 'Print JSON output for advisory sync/status')
    .action(async (subcommand, options) => {
      const cveCommand = require('../../features/cve');
      const { resolveCliSecret } = require('../../shared/utils/read-secret');
      const resolvedOptions = { ...options };
      if (subcommand === 'key' && (options.set || options.apiKeyStdin || options.apiKey || options.key)) {
        const raw = options.apiKey || options.key || null;
        if (raw || options.apiKeyStdin || (options.set && process.stdin.isTTY)) {
          try {
            const secret = await resolveCliSecret({
              explicitValue: raw,
              fromStdin: Boolean(options.apiKeyStdin),
              promptText: 'Enter NVD API key: ',
              flagName: options.key ? '--key' : '--api-key',
              stdinHint: '--api-key-stdin'
            });
            if (secret) resolvedOptions.apiKey = secret;
          } catch (err) {
            console.error(`❌ ${err.message}`);
            process.exitCode = 1;
            return;
          }
        }
      }
      await cveCommand(subcommand, resolvedOptions);
    });
};
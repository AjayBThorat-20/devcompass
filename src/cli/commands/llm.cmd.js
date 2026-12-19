// src/cli/commands/llm.cmd.js

module.exports = function registerLlmCommand(program) {
  program
    .command('llm')
    .description('Manage AI/LLM providers and settings')
    .argument('[subcommand]', 'LLM subcommand')
    .argument('[provider]', 'Provider name')
    .option('--provider <name>', 'Provider name')
    .option('--token <token>', 'API token/key (discouraged: prefer --token-stdin or interactive prompt)')
    .option('--token-stdin', 'Read API token/key securely from stdin')
    .option('--model <model>', 'Model name')
    .option('--base-url <url>', 'Base URL (for local models)')
    .action(async (subcommand, provider, options) => {
      const llmCommand = require('../../features/ai/llm.command');
      const { resolveCliSecret } = require('../../shared/utils/read-secret');
      const providerName = provider || options.provider;
      const resolvedOptions = { ...options };
      if ((subcommand === 'add' || subcommand === 'update') && (options.token || options.tokenStdin || (subcommand === 'add' && providerName && providerName !== 'local' && process.stdin.isTTY))) {
        try {
          const secret = await resolveCliSecret({
            explicitValue: options.token || null,
            fromStdin: Boolean(options.tokenStdin),
            promptText: `Enter ${providerName || 'provider'} API key: `,
            flagName: '--token',
            stdinHint: '--token-stdin'
          });
          if (secret) resolvedOptions.token = secret;
        } catch (err) {
          console.error(`❌ ${err.message}`);
          process.exitCode = 1;
          return;
        }
      }
      switch (subcommand) {
        case 'add': await llmCommand.addProvider(resolvedOptions); break;
        case 'list': llmCommand.listProviders(); break;
        case 'default': llmCommand.setDefaultProvider(providerName); break;
        case 'update': llmCommand.updateProvider(providerName, resolvedOptions); break;
        case 'remove': llmCommand.removeProvider(providerName); break;
        case 'test': await llmCommand.testProvider(providerName); break;
        case 'stats': llmCommand.showStats(resolvedOptions); break;
        default: llmCommand.showHelp();
      }
    });
};
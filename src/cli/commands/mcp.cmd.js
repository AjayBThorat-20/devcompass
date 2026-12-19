// src/cli/commands/mcp.cmd.js

const chalk = require('chalk');
const logger = require('../../shared/utils/logger').default;

module.exports = function registerMcpCommand(program) {
  program
    .command('mcp')
    .description('Start a stdio Model Context Protocol (MCP) server for AI coding agents (Claude Code, Cursor, Copilot, Codex)')
    .option('--print-config', 'Print ready-to-paste MCP client configuration JSON and exit')
    .option('--allowed-root <path...>', 'Restrict MCP workspace paths to the specified root directory(ies) (defaults to cwd)')
    .option('--timeout <ms>', 'Per-tool execution timeout in milliseconds (default: 60000)')
    .option('--max-concurrent <n>', 'Maximum concurrent MCP tool invocations (default: 4)')
    .action(async (options) => {
      try {
        const { createMcpServer, buildMcpClientConfig } = require('../../features/mcp/server');
        if (options.printConfig) {
          console.log(JSON.stringify(buildMcpClientConfig(), null, 2));
          return;
        }
        const serverOpts = {};
        if (Array.isArray(options.allowedRoot) && options.allowedRoot.length > 0) {
          serverOpts.allowedRoots = options.allowedRoot;
        }
        if (options.timeout !== undefined) {
          const parsedTimeout = Number.parseInt(options.timeout, 10);
          if (!Number.isFinite(parsedTimeout) || parsedTimeout <= 0) {
            throw new Error(`Invalid --timeout value: ${options.timeout}`);
          }
          serverOpts.toolTimeoutMs = parsedTimeout;
        }
        if (options.maxConcurrent !== undefined) {
          const parsedMax = Number.parseInt(options.maxConcurrent, 10);
          if (!Number.isFinite(parsedMax) || parsedMax < 1) {
            throw new Error(`Invalid --max-concurrent value: ${options.maxConcurrent}`);
          }
          serverOpts.maxConcurrentCalls = parsedMax;
        }
        const server = createMcpServer(serverOpts);
        await server.start();
      } catch (error) {
        console.error(chalk.red('\n❌ MCP server failed:'), error.message);
        logger.debug(error.stack);
        process.exitCode = 1;
      }
    });
};

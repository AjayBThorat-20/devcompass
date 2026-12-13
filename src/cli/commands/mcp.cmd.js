// src/cli/commands/mcp.cmd.js

const chalk = require('chalk');
const logger = require('../../shared/utils/logger').default;

module.exports = function registerMcpCommand(program) {
  program
    .command('mcp')
    .description('Start a stdio Model Context Protocol (MCP) server for AI coding agents (Claude Code, Cursor, Copilot, Codex)')
    .option('--print-config', 'Print ready-to-paste MCP client configuration JSON and exit')
    .action(async (options) => {
      try {
        const { createMcpServer, buildMcpClientConfig } = require('../../features/mcp/server');
        if (options.printConfig) {
          console.log(JSON.stringify(buildMcpClientConfig(), null, 2));
          return;
        }
        const server = createMcpServer();
        await server.start();
      } catch (error) {
        console.error(chalk.red('\n❌ MCP server failed:'), error.message);
        logger.debug(error.stack);
        process.exitCode = 1;
      }
    });
};

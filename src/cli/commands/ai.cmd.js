// src/cli/commands/ai.cmd.js

const chalk = require('chalk');

module.exports = function registerAiCommand(program) {
  program
    .command('ai')
    .description('AI-powered dependency analysis')
    .argument('[subcommand]', 'AI subcommand (ask, recommend, alternatives, chat)')
    .argument('[args...]', 'Additional arguments')
    .option('-p, --path <path>', 'Project path', process.cwd())
    .option('--provider <name>', 'AI provider to use')
    .option('--stream', 'Stream responses in real-time', true)
    .option('--no-stream', 'Wait for complete response')
    .option('--verbose', 'Show detailed information')
    .action(async (subcommand, args, options) => {
      const aiCommand = require('../../features/ai/ai.command');
      const projectPath = options.path || process.cwd();
      switch (subcommand) {
        case 'ask': {
          const question = args.join(' ');
          if (!question) { console.log(chalk.red('❌ Question required')); process.exitCode = 3; return; }
          await aiCommand.askQuestion(question, projectPath, options);
          break;
        }
        case 'recommend': await aiCommand.getRecommendations(projectPath, options); break;
        case 'alternatives': {
          const packageName = args[0];
          if (!packageName) { console.log(chalk.red('❌ Package name required')); process.exitCode = 3; return; }
          await aiCommand.getAlternatives(packageName, projectPath, options);
          break;
        }
        case 'chat': await aiCommand.startChat(projectPath, options); break;
        default:
          console.log(chalk.yellow('\n⚠️ Invalid AI command\n'));
          console.log('  devcompass ai ask "question"');
          console.log('  devcompass ai recommend');
          console.log('  devcompass ai alternatives <package>');
          console.log('  devcompass ai chat\n');
          process.exitCode = 3;
      }
    });
};
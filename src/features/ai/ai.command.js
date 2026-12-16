// src/features/ai/ai.command.js

const chalk = require('chalk');
const path = require('path');
const { randomUUID } = require('crypto');

const tokenManager = require('./token.manager');
const conversationManager = require('./conversation.manager');
const contextBuilder = require('./context.builder');
const costTracker = require('./cost.tracker');
const aiDatabase = require('./ai.database');
const promptTemplates = require('./prompt.templates');
const RateLimiter = require('../../shared/utils/rate-limiter');
const logger = require('../../shared/utils/logger').default;

let currentProvider = null;
const rateLimiter = new RateLimiter(10, 60000);
const DAILY_COST_LIMIT = 10.0;

function withCancellationHandler() {
  const handler = () => {
    console.log(chalk.yellow('\n⚠️ Cancelling AI request...'));
    if (currentProvider?.cancel) currentProvider.cancel();
    console.log(chalk.gray('Request cancelled.\n'));
    process.exitCode = 130;
  };
  process.on('SIGINT', handler);
  return () => process.off('SIGINT', handler);
}

// Backed by ai_conversations (persisted per-request, with a real timestamp) rather
// than an in-memory counter — each `devcompass ai ask` is a fresh CLI process, so an
// in-memory-only counter reset to 0 on every single invocation and never actually
// stopped anyone from blowing past the daily limit across separate commands.
function getTodaySpend() {
  try {
    return aiDatabase.getTodaySpend();
  } catch (error) {
    logger.debug('Could not read today\'s AI spend:', error.message);
    return 0;
  }
}

function checkDailyCostLimit(estimatedCost) {
  const todaySpend = getTodaySpend();
  if (todaySpend + estimatedCost > DAILY_COST_LIMIT) {
    throw new Error(`Daily cost limit reached ($${DAILY_COST_LIMIT}). Spent $${todaySpend.toFixed(2)} today.`);
  }
}

async function getProvider(providerName = null) {
  try {
    const provider = tokenManager.getProvider(providerName);
    if (!provider) {
      console.log(chalk.red('\n❌ No AI provider configured'));
      console.log(chalk.cyan('\nSetup:\n  devcompass llm add --provider openai --token YOUR_API_KEY\n'));
      process.exitCode = 3;
      return null;
    }
    return provider;
  } catch (error) {
    if (error.message.includes('No default provider')) {
      console.log(chalk.red('\n❌ No AI provider configured'));
      console.log(chalk.cyan('\n  devcompass llm add --provider openai --token YOUR_API_KEY\n'));
    } else {
      console.log(chalk.red('\n❌ AI Provider Error:'), chalk.gray(error.message + '\n'));
    }
    process.exitCode = 3;
    return null;
  }
}

async function askQuestion(question, projectPath = process.cwd(), options = {}) {
  const cleanupSigint = options.handleSigint === false ? () => {} : withCancellationHandler();
  try {
    if (!rateLimiter.tryAcquire()) {
      const wait = Math.ceil(rateLimiter.getTimeUntilReset() / 1000);
      throw new Error(`Rate limit exceeded. Please wait ${wait} seconds.`);
    }

    const provider = await getProvider(options.provider || null);
    if (!provider) return;
    currentProvider = provider;

    const resolvedPath = path.resolve(options.projectPath || projectPath || process.cwd());
    const context = options.context || await contextBuilder.buildContext(resolvedPath);

    const conversationId = options.conversationId || randomUUID();
    // Prior turns for this conversationId — read before this turn, and only
    // persisted alongside the assistant reply once a non-empty response
    // completes so failed/blocked turns never leave dangling user messages.
    const priorMessages = typeof conversationManager.getMessages === 'function'
      ? conversationManager.getMessages(conversationId).slice(-10).map(m => ({ role: m.role, content: m.content }))
      : [];

    const userContent = priorMessages.length === 0
      ? promptTemplates.buildAnalysisContext(context, question)
      : question;
    const messages = [
      { role: 'system', content: promptTemplates.getSystemPrompt('qa') },
      ...priorMessages,
      { role: 'user', content: userContent }
    ];

    const estimatedInputTokens = Math.ceil(JSON.stringify(messages).length / 4);
    // Bounded by the actual max output the request can produce (rather than a
    // flat guess of 500) so the pre-flight daily-cost check is a real upper
    // bound instead of routinely underestimating long streamed responses.
    const assumedMaxOutputTokens = options.maxTokens || 2000;
    const estimatedCost = provider.estimateCost ? provider.estimateCost(estimatedInputTokens, assumedMaxOutputTokens) : 0;
    checkDailyCostLimit(estimatedCost);

    let fullResponse = '';
    let hasOutput = false;
    let actualUsage = null;
    process.stdout.write(chalk.cyan('\n🤖 '));

    try {
      if (options.stream === false) {
        const result = await provider.sendPrompt(messages, options);
        fullResponse = result?.content || '';
        actualUsage = result?.usage || null;
        if (fullResponse) {
          process.stdout.write(fullResponse);
          hasOutput = true;
        }
      } else {
        actualUsage = await provider.streamPrompt(messages, (chunk) => {
          if (chunk) { process.stdout.write(chunk); fullResponse += chunk; hasOutput = true; }
        }, options);
      }
    } catch (streamError) {
      // Node's dual-stack connection errors (e.g. a refused localhost connection to
      // Ollama) surface as an AggregateError with an empty top-level `.message`.
      const errorMessage = streamError.message || streamError.code || streamError.errors?.[0]?.message || 'Unknown error';
      console.error(chalk.red('\n\n❌ Streaming Error:'), errorMessage);
      if (streamError.code === 'ECONNREFUSED' || errorMessage.includes('ECONNREFUSED')) {
        console.log(chalk.yellow('\n💡 Is Ollama running? Start with: ollama serve\n'));
      }
      currentProvider = null;
      process.exitCode = 3;
      return;
    }

    process.stdout.write('\n\n');

    if (!hasOutput || !fullResponse.trim()) {
      console.log(chalk.yellow('⚠️  Received empty response from AI provider'));
      console.log(chalk.gray('  devcompass llm test local\n'));
      currentProvider = null;
      process.exitCode = 3;
      return;
    }

    if (typeof conversationManager.addMessage === 'function') {
      await conversationManager.addMessage(conversationId, 'user', question);
      await conversationManager.addMessage(conversationId, 'assistant', fullResponse);
    }

    // A provider legitimately reporting 0 tokens (e.g. local/Ollama, which
    // doesn't return usage at all) is real data, not a missing value — `||`
    // would treat that 0 as falsy and silently substitute the rough estimate,
    // permanently skewing persisted token totals for that provider.
    const finalInputTokens = typeof actualUsage?.inputTokens === 'number' ? actualUsage.inputTokens : estimatedInputTokens;
    const finalOutputTokens = typeof actualUsage?.outputTokens === 'number' ? actualUsage.outputTokens : Math.ceil(fullResponse.length / 4);
    const finalCost = provider.estimateCost ? provider.estimateCost(finalInputTokens, finalOutputTokens) : 0;

    const providerId = provider?.config?.id ?? provider?.id ?? null;
    if (providerId) {
      costTracker.trackUsage(providerId, finalInputTokens + finalOutputTokens, finalCost);
    }
    try {
      await conversationManager.saveConversation(providerId, 'ask', null, question, fullResponse, finalInputTokens + finalOutputTokens, finalCost);
    } catch (error) {
      logger.debug('Could not persist conversation:', error.message);
    }

    const todaySpend = getTodaySpend();
    console.log(chalk.gray(`💰 Cost: $${finalCost.toFixed(4)} | Daily: $${todaySpend.toFixed(2)}/$${DAILY_COST_LIMIT}`));
    currentProvider = null;
  } catch (error) {
    currentProvider = null;
    if (error.message === 'Request cancelled by user') {
      console.log(chalk.yellow('\nOperation cancelled.'));
      process.exitCode = 130;
      return;
    }
    console.error(chalk.red('\n❌ Error:'), error.message);
    logger.debug(chalk.gray(error.stack));
    process.exitCode = 3;
  } finally {
    cleanupSigint();
  }
}

async function getRecommendations(projectPath = process.cwd(), options = {}) {
  return askQuestion('Analyze this project and provide recommendations.', projectPath, options);
}

async function getAlternatives(packageName, projectPath = process.cwd(), options = {}) {
  return askQuestion(`Suggest alternatives for package: ${packageName}`, projectPath, options);
}

async function startChat(projectPath = process.cwd(), options = {}) {
  const readline = require('readline');
  let rl = null;
  try {
    const provider = await getProvider(options.provider || null);
    if (!provider) return;
    currentProvider = provider;

    rl = readline.createInterface({
      input: options.input || process.stdin,
      output: options.output || process.stdout
    });

    console.log(chalk.cyan('\n💬 DevCompass AI Chat\n'));
    console.log(chalk.gray('Type your questions. Type "exit" or press Ctrl+C to exit.\n'));

    const chatOptions = { ...options, conversationId: options.conversationId || randomUUID(), handleSigint: false };
    let closed = false;
    let isAsking = false;

    rl.on('close', () => {
      closed = true;
    });

    rl.on('SIGINT', () => {
      if (isAsking) {
        if (currentProvider?.cancel) currentProvider.cancel();
        return;
      }
      closed = true;
      rl.close();
    });

    while (!closed) {
      const input = await new Promise((resolve) => {
        if (closed) {
          resolve(null);
          return;
        }
        const onClose = () => resolve(null);
        rl.once('close', onClose);
        try {
          rl.question(chalk.green('You: '), (answer) => {
            rl.off('close', onClose);
            resolve(answer);
          });
        } catch {
          rl.off('close', onClose);
          resolve(null);
        }
      });

      if (input === null || closed) break;
      const trimmed = input.trim();
      if (!trimmed) continue;
      if (trimmed === 'exit' || trimmed === 'quit') {
        closed = true;
        rl.close();
        break;
      }

      isAsking = true;
      try {
        await askQuestion(trimmed, projectPath, chatOptions);
      } finally {
        isAsking = false;
      }
    }
  } catch (error) {
    currentProvider = null;
    console.error(chalk.red('\n❌ Error:'), error.message);
    process.exitCode = 3;
  } finally {
    if (rl) {
      try { rl.close(); } catch { /* ignore */ }
    }
    currentProvider = null;
  }
}

module.exports = { askQuestion, getRecommendations, getAlternatives, startChat };
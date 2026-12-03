// src/features/ai/providers/anthropic.provider.js

const BaseProvider = require('./base.provider');
const httpClient = require('../../../shared/utils/http-client');

class AnthropicProvider extends BaseProvider {
  constructor(config = {}) {
    super(config);
    this.baseURL = this.resolveBaseURL(config.baseURL, 'https://api.anthropic.com/v1');
    this.model = config.model || 'claude-sonnet-4-20250514';
    this.pricing = {
      'claude-sonnet-4-20250514': { input: 3.00 / 1000000, output: 15.00 / 1000000 },
      'claude-sonnet-4-5-20250929': { input: 3.00 / 1000000, output: 15.00 / 1000000 },
      'claude-opus-4-20250514': { input: 15.00 / 1000000, output: 75.00 / 1000000 },
      'claude-opus-4-5-20251101': { input: 5.00 / 1000000, output: 25.00 / 1000000 },
      'claude-haiku-4-20250301': { input: 0.80 / 1000000, output: 4.00 / 1000000 },
      'claude-haiku-4-5-20251001': { input: 1.00 / 1000000, output: 5.00 / 1000000 }
    };
  }

  _getHeaders() {
    return { 'x-api-key': this.getApiKey(), 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' };
  }

  _splitSystemMessages(messages) {
    const systemParts = [];
    const chatMessages = [];
    for (const msg of messages || []) {
      if (msg.role === 'system') {
        if (msg.content) systemParts.push(msg.content);
      } else {
        chatMessages.push(msg);
      }
    }
    return {
      system: systemParts.length > 0 ? systemParts.join('\n\n') : undefined,
      messages: chatMessages
    };
  }

  async sendPrompt(messages, options = {}) {
    const controller = this.createAbortController();
    try {
      const { system, messages: chatMessages } = this._splitSystemMessages(messages);
      const body = {
        model: options.model || this.model,
        messages: chatMessages,
        max_tokens: options.maxTokens ?? 4096,
        temperature: options.temperature ?? 0.7
      };
      if (system) body.system = system;

      const response = await httpClient.post(`${this.baseURL}/messages`, body, {
        headers: this._getHeaders(),
        timeout: options.timeout ?? 60000,
        signal: controller.signal
      });
      this.clearAbortController();
      const block = response.data.content?.find(b => b.type === 'text');
      if (!block) throw new Error('Anthropic response contained no text content');
      const inputTokens = response.data.usage?.input_tokens ?? 0;
      const outputTokens = response.data.usage?.output_tokens ?? 0;
      return {
        content: block.text,
        usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens }
      };
    } catch (error) {
      this.handleRequestError(error);
    }
  }

  async streamPrompt(messages, onChunk, options = {}) {
    const controller = this.createAbortController();
    try {
      const { system, messages: chatMessages } = this._splitSystemMessages(messages);
      const body = {
        model: options.model || this.model,
        messages: chatMessages,
        max_tokens: options.maxTokens ?? 4096,
        temperature: options.temperature ?? 0.7,
        stream: true
      };
      if (system) body.system = system;

      const response = await httpClient.post(`${this.baseURL}/messages`, body, {
        headers: this._getHeaders(),
        timeout: options.timeout ?? 120000,
        responseType: 'stream',
        signal: controller.signal
      });

      let usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
      for await (const line of this.streamLines(response.data)) {
        if (!line.startsWith('data: ')) continue;
        const data = line.slice(6);
        try {
          const parsed = JSON.parse(data);
          if (parsed.type === 'content_block_delta') { const content = parsed.delta?.text; if (content) onChunk(content); }
          if (parsed.type === 'message_delta' && parsed.usage) usage.outputTokens = parsed.usage.output_tokens;
          if (parsed.type === 'message_start' && parsed.message?.usage) usage.inputTokens = parsed.message.usage.input_tokens;
        } catch (e) { /* skip */ }
      }
      usage.totalTokens = usage.inputTokens + usage.outputTokens;
      this.clearAbortController();
      return usage;
    } catch (error) {
      this.handleRequestError(error);
    }
  }

  estimateCost(inputTokens, outputTokens) {
    const pricing = this.pricing[this.model] || this.pricing['claude-sonnet-4-20250514'];
    return (inputTokens * pricing.input) + (outputTokens * pricing.output);
  }
}

module.exports = AnthropicProvider;
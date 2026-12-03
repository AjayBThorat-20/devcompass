// src/features/ai/providers/openai.provider.js

const BaseProvider = require('./base.provider');
const httpClient = require('../../../shared/utils/http-client');

class OpenAIProvider extends BaseProvider {
  constructor(config = {}) {
    super(config);
    this.baseURL = this.resolveBaseURL(config.baseURL, 'https://api.openai.com/v1');
    this.model = config.model || 'gpt-4o-mini';
    this.pricing = {
      'gpt-4o-mini': { input: 0.15 / 1000000, output: 0.60 / 1000000 },
      'gpt-4o': { input: 2.50 / 1000000, output: 10.00 / 1000000 },
      'gpt-4-turbo': { input: 10.00 / 1000000, output: 30.00 / 1000000 },
      'gpt-4.1': { input: 2.00 / 1000000, output: 8.00 / 1000000 },
      'gpt-4.1-mini': { input: 0.40 / 1000000, output: 1.60 / 1000000 },
      'gpt-4.1-nano': { input: 0.10 / 1000000, output: 0.40 / 1000000 },
      'o4-mini': { input: 1.10 / 1000000, output: 4.40 / 1000000 }
    };
  }

  _getHeaders() {
    return { 'Authorization': `Bearer ${this.getApiKey()}`, 'Content-Type': 'application/json' };
  }

  async sendPrompt(messages, options = {}) {
    const controller = this.createAbortController();
    try {
      const response = await httpClient.post(`${this.baseURL}/chat/completions`, {
        model: options.model || this.model,
        messages,
        temperature: options.temperature ?? 0.7,
        max_tokens: options.maxTokens ?? 2000
      }, { headers: this._getHeaders(), timeout: options.timeout ?? 60000, signal: controller.signal });
      this.clearAbortController();
      const choice = response.data.choices?.[0];
      if (!choice) throw new Error('OpenAI response contained no choices (possibly filtered)');
      const rawUsage = response.data.usage || {};
      return {
        content: choice.message?.content || '',
        usage: {
          inputTokens: rawUsage.prompt_tokens ?? 0,
          outputTokens: rawUsage.completion_tokens ?? 0,
          totalTokens: rawUsage.total_tokens ?? ((rawUsage.prompt_tokens ?? 0) + (rawUsage.completion_tokens ?? 0))
        }
      };
    } catch (error) {
      this.handleRequestError(error);
    }
  }

  async streamPrompt(messages, onChunk, options = {}) {
    const controller = this.createAbortController();
    try {
      const response = await httpClient.post(`${this.baseURL}/chat/completions`, {
        model: options.model || this.model,
        messages,
        temperature: options.temperature ?? 0.7,
        max_tokens: options.maxTokens ?? 2000,
        stream: true,
        stream_options: { include_usage: true }
      }, { headers: this._getHeaders(), timeout: options.timeout ?? 120000, responseType: 'stream', signal: controller.signal });

      let usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
      for await (const line of this.streamLines(response.data)) {
        if (!line.startsWith('data: ')) continue;
        const data = line.slice(6);
        if (data === '[DONE]') continue;
        try {
          const parsed = JSON.parse(data);
          const content = parsed.choices?.[0]?.delta?.content;
          if (content) onChunk(content);
          if (parsed.usage) {
            usage = {
              inputTokens: parsed.usage.prompt_tokens ?? 0,
              outputTokens: parsed.usage.completion_tokens ?? 0,
              totalTokens: parsed.usage.total_tokens ?? 0
            };
          }
        } catch (e) { /* skip */ }
      }
      this.clearAbortController();
      return usage;
    } catch (error) {
      this.handleRequestError(error);
    }
  }

  estimateCost(inputTokens, outputTokens) {
    const pricing = this.pricing[this.model] || this.pricing['gpt-4o-mini'];
    return (inputTokens * pricing.input) + (outputTokens * pricing.output);
  }
}

module.exports = OpenAIProvider;
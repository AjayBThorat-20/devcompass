// src/features/ai/providers/google.provider.js

const BaseProvider = require('./base.provider');
const httpClient = require('../../../shared/utils/http-client');

class GoogleProvider extends BaseProvider {
  constructor(config = {}) {
    super(config);
    this.baseURL = this.resolveBaseURL(config.baseURL, 'https://generativelanguage.googleapis.com/v1beta');
    this.model = config.model || 'gemini-2.5-flash';
    this.pricing = {
      'gemini-2.5-flash': { input: 0.30 / 1000000, output: 2.50 / 1000000 },
      'gemini-2.5-pro': { input: 1.25 / 1000000, output: 10.00 / 1000000 },
      'gemini-2.0-flash': { input: 0.10 / 1000000, output: 0.40 / 1000000 },
      'gemini-2.0-flash-exp': { input: 0, output: 0 },
      'gemini-1.5-pro': { input: 1.25 / 1000000, output: 5.00 / 1000000 },
      'gemini-1.5-flash': { input: 0.075 / 1000000, output: 0.30 / 1000000 }
    };
  }

  _buildRequestPayload(messages, options) {
    const systemParts = [];
    const contents = [];
    for (const msg of messages || []) {
      if (msg.role === 'system') {
        if (msg.content) systemParts.push({ text: msg.content });
      } else {
        contents.push({
          role: msg.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: msg.content }]
        });
      }
    }
    const payload = {
      contents,
      generationConfig: {
        temperature: options.temperature ?? 0.7,
        maxOutputTokens: options.maxTokens ?? 2048
      }
    };
    if (systemParts.length > 0) payload.systemInstruction = { parts: systemParts };
    return payload;
  }

  _getHeaders() {
    return { 'Content-Type': 'application/json', 'x-goog-api-key': this.getApiKey() };
  }

  async sendPrompt(messages, options = {}) {
    const controller = this.createAbortController();
    try {
      const response = await httpClient.post(
        `${this.baseURL}/models/${this.model}:generateContent`,
        this._buildRequestPayload(messages, options),
        { headers: this._getHeaders(), timeout: options.timeout ?? 60000, signal: controller.signal }
      );
      this.clearAbortController();
      const candidate = response.data.candidates?.[0];
      if (!candidate) throw new Error('Gemini response contained no candidates (likely blocked by safety filters)');
      const text = candidate.content?.parts?.[0]?.text;
      if (typeof text !== 'string') throw new Error('Gemini response contained no text content');
      const usage = response.data.usageMetadata || {};
      return { content: text, usage: { inputTokens: usage.promptTokenCount || 0, outputTokens: usage.candidatesTokenCount || 0, totalTokens: usage.totalTokenCount || 0 } };
    } catch (error) {
      this.handleRequestError(error);
    }
  }

  async streamPrompt(messages, onChunk, options = {}) {
    const controller = this.createAbortController();
    try {
      const response = await httpClient.post(
        `${this.baseURL}/models/${this.model}:streamGenerateContent?alt=sse`,
        this._buildRequestPayload(messages, options),
        { headers: this._getHeaders(), timeout: options.timeout ?? 120000, responseType: 'stream', signal: controller.signal }
      );

      let usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
      for await (const line of this.streamLines(response.data)) {
        if (!line.startsWith('data: ')) continue;
        try {
          const parsed = JSON.parse(line.slice(6));
          const text = parsed.candidates?.[0]?.content?.parts?.[0]?.text;
          if (text) onChunk(text);
          if (parsed.usageMetadata) {
            usage = { inputTokens: parsed.usageMetadata.promptTokenCount || 0, outputTokens: parsed.usageMetadata.candidatesTokenCount || 0, totalTokens: parsed.usageMetadata.totalTokenCount || 0 };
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
    const pricing = this.pricing[this.model] || this.pricing['gemini-2.5-flash'];
    return (inputTokens * pricing.input) + (outputTokens * pricing.output);
  }
}

module.exports = GoogleProvider;
// src/features/ai/token.manager.js

const aiDatabase = require('./ai.database');
const { encrypt, decrypt, decryptWithStatus, maskToken } = require('../../shared/utils/encryption');

const OpenAIProvider = require('./providers/openai.provider');
const AnthropicProvider = require('./providers/anthropic.provider');
const GoogleProvider = require('./providers/google.provider');
const LocalProvider = require('./providers/local.provider');

// CL-06: check the environment before falling back to the stored (locally
// obfuscated, not truly encrypted — see encryption.js) key, so CI and other
// non-interactive environments never have to run `devcompass llm add
// --token` just to get a key onto disk.
const ENV_API_KEYS = { openai: 'OPENAI_API_KEY', anthropic: 'ANTHROPIC_API_KEY', google: 'GEMINI_API_KEY' };
const DEFAULT_ENV_MODELS = {
  openai: 'gpt-4o-mini',
  anthropic: 'claude-sonnet-4-20250514',
  google: 'gemini-2.5-flash'
};

class TokenManager {
  addProvider(provider, apiKey, model, baseUrl = null) {
    try {
      const encryptedKey = encrypt(apiKey);
      aiDatabase.addProvider(provider, encryptedKey, model, baseUrl);
      const providers = aiDatabase.getAllProviders();
      if (providers.length === 1) aiDatabase.setDefaultProvider(provider);
      return { success: true, message: `Provider "${provider}" added successfully` };
    } catch (error) {
      return { success: false, message: error.message };
    }
  }

  _envConfigFor(providerName) {
    if (providerName) {
      const envVar = ENV_API_KEYS[providerName];
      if (envVar && process.env[envVar]) {
        return { id: null, provider: providerName, model: DEFAULT_ENV_MODELS[providerName], base_url: null, is_active: 1 };
      }
      return null;
    }
    for (const [name, envVar] of Object.entries(ENV_API_KEYS)) {
      if (process.env[envVar]) {
        return { id: null, provider: name, model: DEFAULT_ENV_MODELS[name], base_url: null, is_active: 1 };
      }
    }
    return null;
  }

  getProvider(providerName = null) {
    let config;
    if (providerName) {
      config = aiDatabase.getProvider(providerName) || this._envConfigFor(providerName);
    } else {
      config = aiDatabase.getDefaultProvider() || this._envConfigFor(null);
    }

    if (!config) {
      throw new Error(providerName ? `Provider "${providerName}" not found` : 'No default provider configured. Add one with: devcompass llm add');
    }
    if (!config.is_active) throw new Error(`Provider "${config.provider}" is disabled`);

    const {
      api_key: _omitStoredKey,
      apiKey: _omitApiKey,
      token: _omitToken,
      secret: _omitSecret,
      ...safeConfig
    } = config;
    const providerConfig = {
      ...safeConfig,
      id: config.id,
      provider: config.provider,
      baseURL: config.baseURL || config.base_url
    };
    let instance;

    switch (config.provider) {
      case 'openai': instance = new OpenAIProvider(providerConfig); break;
      case 'anthropic': instance = new AnthropicProvider(providerConfig); break;
      case 'google': instance = new GoogleProvider(providerConfig); break;
      case 'local': instance = new LocalProvider(providerConfig); break;
      default: throw new Error(`Unknown provider: ${config.provider}`);
    }

    instance.id = providerConfig.id;
    instance.provider = providerConfig.provider;
    instance.config = providerConfig;
    instance._getDecryptedKey = () => {
      if (config.api_key) {
        const res = decryptWithStatus(config.api_key);
        if (res.plaintext) {
          if (res.usedLegacyKey && config.provider) {
            try {
              const upgraded = encrypt(res.plaintext);
              if (upgraded) aiDatabase.updateProvider(config.provider, { api_key: upgraded });
            } catch { /* best-effort re-encryption */ }
          }
          return res.plaintext;
        }
      }
      return process.env[ENV_API_KEYS[config.provider]] || null;
    };

    return instance;
  }

  listProviders() {
    return aiDatabase.getAllProviders().map(p => ({
      id: p.id,
      provider: p.provider,
      model: p.model,
      baseUrl: p.base_url,
      isDefault: p.is_default === 1,
      isActive: p.is_active === 1,
      apiKey: maskToken(decrypt(p.api_key)),
      createdAt: p.created_at
    }));
  }

  setDefault(provider) {
    try {
      const config = aiDatabase.getProvider(provider);
      if (!config) throw new Error(`Provider "${provider}" not found`);
      aiDatabase.setDefaultProvider(provider);
      return { success: true, message: `Default provider set to "${provider}"` };
    } catch (error) {
      return { success: false, message: error.message };
    }
  }

  updateProvider(provider, updates) {
    try {
      const config = aiDatabase.getProvider(provider);
      if (!config) throw new Error(`Provider "${provider}" not found`);
      if (updates.api_key) updates.api_key = encrypt(updates.api_key);
      aiDatabase.updateProvider(provider, updates);
      return { success: true, message: `Provider "${provider}" updated` };
    } catch (error) {
      return { success: false, message: error.message };
    }
  }

  removeProvider(provider) {
    try {
      const config = aiDatabase.getProvider(provider);
      if (!config) throw new Error(`Provider "${provider}" not found`);
      aiDatabase.removeProvider(provider);
      return { success: true, message: `Provider "${provider}" removed` };
    } catch (error) {
      return { success: false, message: error.message };
    }
  }

  async testProvider(provider) {
    try {
      const instance = this.getProvider(provider);
      if (typeof instance.test === 'function') return await instance.test();
      return { success: true, message: `Provider "${provider}" is configured` };
    } catch (error) {
      return { success: false, message: error.message };
    }
  }
}

module.exports = new TokenManager();
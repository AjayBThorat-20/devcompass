// src/features/ai/ai.database.js

const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const { getDevCompassHome, ensureSecureDir, secureFilePermissions } = require('../../shared/utils/devcompass-home');
const processManager = require('../../shared/utils/process-manager');

const ALLOWED_UPDATE_FIELDS = new Set(['api_key', 'model', 'base_url', 'is_active', 'max_tokens', 'temperature']);

class AIDatabase {
  constructor() {
    this._db = null;
  }

  get db() {
    if (!this._db) {
      const dbDir = ensureSecureDir(getDevCompassHome());
      const dbPath = path.join(dbDir, 'ai.db');
      this._db = new Database(dbPath);
      secureFilePermissions(dbPath, 0o600);
      this._db.pragma('journal_mode = WAL');
      this.initSchema();
    }
    return this._db;
  }

  initSchema() {
    this._db.exec(`
      CREATE TABLE IF NOT EXISTS llm_providers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        provider TEXT NOT NULL,
        api_key TEXT,
        base_url TEXT,
        model TEXT NOT NULL,
        is_default BOOLEAN DEFAULT 0,
        is_active BOOLEAN DEFAULT 1,
        max_tokens INTEGER DEFAULT 4096,
        temperature REAL DEFAULT 0.7,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(provider)
      );

      CREATE TABLE IF NOT EXISTS ai_conversations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        provider_id INTEGER,
        command TEXT NOT NULL,
        command_output TEXT,
        user_prompt TEXT,
        ai_response TEXT,
        tokens_used INTEGER DEFAULT 0,
        cost REAL DEFAULT 0.0,
        timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (provider_id) REFERENCES llm_providers(id) ON DELETE SET NULL
      );

      CREATE TABLE IF NOT EXISTS ai_usage (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        provider_id INTEGER,
        year INTEGER NOT NULL,
        month INTEGER NOT NULL,
        total_tokens INTEGER DEFAULT 0,
        total_cost REAL DEFAULT 0.0,
        request_count INTEGER DEFAULT 0,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (provider_id) REFERENCES llm_providers(id) ON DELETE CASCADE,
        UNIQUE(provider_id, year, month)
      );

      CREATE INDEX IF NOT EXISTS idx_conversations_session ON ai_conversations(session_id);
      CREATE INDEX IF NOT EXISTS idx_conversations_timestamp ON ai_conversations(timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_usage_date ON ai_usage(year, month);
    `);
  }

  addProvider(provider, apiKey, model, baseUrl = null) {
    return this.db.prepare(`
      INSERT INTO llm_providers (provider, api_key, model, base_url)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(provider) DO UPDATE SET
        api_key = excluded.api_key,
        model = excluded.model,
        base_url = excluded.base_url,
        is_active = 1,
        updated_at = CURRENT_TIMESTAMP
    `).run(provider, apiKey, model, baseUrl);
  }

  getProvider(provider) {
    return this.db.prepare('SELECT * FROM llm_providers WHERE provider = ?').get(provider);
  }

  getDefaultProvider() {
    return this.db.prepare('SELECT * FROM llm_providers WHERE is_default = 1 LIMIT 1').get();
  }

  getAllProviders() {
    return this.db.prepare('SELECT * FROM llm_providers ORDER BY is_default DESC, provider ASC').all();
  }

  setDefaultProvider(provider) {
    const apply = this.db.transaction((targetProvider) => {
      const existing = this.db.prepare('SELECT id FROM llm_providers WHERE provider = ?').get(targetProvider);
      if (!existing) throw new Error(`Provider "${targetProvider}" not found`);
      this.db.prepare('UPDATE llm_providers SET is_default = 0').run();
      this.db.prepare('UPDATE llm_providers SET is_default = 1 WHERE provider = ?').run(targetProvider);
    });
    apply(provider);
  }

  updateProvider(provider, updates) {
    const keys = Object.keys(updates).filter(k => ALLOWED_UPDATE_FIELDS.has(k));
    if (keys.length === 0) throw new Error('No valid provider fields specified for update');
    const fields = keys.map(k => `${k} = ?`).join(', ');
    const values = [...keys.map(k => updates[k]), provider];
    this.db.prepare(`UPDATE llm_providers SET ${fields}, updated_at = CURRENT_TIMESTAMP WHERE provider = ?`).run(...values);
  }

  removeProvider(provider) {
    this.db.prepare('DELETE FROM llm_providers WHERE provider = ?').run(provider);
  }

  saveConversation(sessionId, providerId, command, commandOutput, userPrompt, aiResponse, tokensUsed, cost) {
    return this.db.prepare(`
      INSERT INTO ai_conversations (session_id, provider_id, command, command_output, user_prompt, ai_response, tokens_used, cost)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(sessionId, providerId, command, commandOutput, userPrompt, aiResponse, tokensUsed, cost);
  }

  getConversationHistory(sessionId, limit = 10) {
    return this.db.prepare('SELECT * FROM ai_conversations WHERE session_id = ? ORDER BY timestamp DESC LIMIT ?').all(sessionId, limit);
  }

  trackUsage(providerId, tokens, cost) {
    const now = new Date();
    const year = now.getFullYear();
    const month = now.getMonth() + 1;
    this.db.prepare(`
      INSERT INTO ai_usage (provider_id, year, month, total_tokens, total_cost, request_count)
      VALUES (?, ?, ?, ?, ?, 1)
      ON CONFLICT(provider_id, year, month) DO UPDATE SET
        total_tokens = total_tokens + ?,
        total_cost = total_cost + ?,
        request_count = request_count + 1,
        updated_at = CURRENT_TIMESTAMP
    `).run(providerId, year, month, tokens, cost, tokens, cost);
  }

  getTodaySpend() {
    // `timestamp` is stored via SQLite's CURRENT_TIMESTAMP, which is UTC, but
    // date('now') is also UTC — so "today" here meant the UTC calendar day,
    // not the user's local day. For anyone west of UTC, the daily cap could
    // stay tripped for hours after their local midnight because the UTC day
    // hadn't rolled over yet. Compute the local day's start and compare
    // against that instead.
    const now = new Date();
    const startOfLocalDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const startOfLocalDayUTC = startOfLocalDay.toISOString().slice(0, 19).replace('T', ' ');
    const result = this.db.prepare(
      `SELECT COALESCE(SUM(cost), 0) as total FROM ai_conversations WHERE timestamp >= ?`
    ).get(startOfLocalDayUTC);
    return result.total;
  }

  getUsageStats(year, month) {
    const query = month ? 'SELECT * FROM ai_usage WHERE year = ? AND month = ?' : 'SELECT * FROM ai_usage WHERE year = ?';
    const params = month ? [year, month] : [year];
    return this.db.prepare(query).all(...params);
  }

  close() {
    if (this._db) {
      try {
        this._db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
        this._db.close();
      } catch (error) { /* ignore */ }
      finally { this._db = null; }
    }
  }
}

const instance = new AIDatabase();
process.on('exit', () => instance.close());
processManager.registerCleanup(() => instance.close());

module.exports = instance;
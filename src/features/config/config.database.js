// src/features/config/config.database.js

const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const { getDevCompassHome, ensureSecureDir, secureFilePermissions } = require('../../shared/utils/devcompass-home');
const processManager = require('../../shared/utils/process-manager');

let _db = null;

function initDatabase() {
  if (_db) return _db;
  const configDir = ensureSecureDir(getDevCompassHome());
  const dbPath = path.join(configDir, 'config.db');
  const db = new Database(dbPath);
  secureFilePermissions(dbPath, 0o600);
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS config (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      encrypted INTEGER DEFAULT 0,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    )
  `);
  _db = db;
  return _db;
}

function getDatabase() { return initDatabase(); }

function close() {
  if (_db) {
    try {
      _db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      _db.close();
    } catch (error) { /* ignore */ }
    finally { _db = null; }
  }
}

process.on('exit', close);
processManager.registerCleanup(close);

module.exports = {
  getDatabase,
  initDatabase,
  close,
  get DB_PATH() { return path.join(getDevCompassHome(), 'config.db'); },
  get CONFIG_DIR() { return getDevCompassHome(); }
};
// src/features/monitor/index.js
//
// v6.3 Continuous Monitoring & Drift Engine (`MON-01`–`MON-05`):
// Persists lightweight baseline inventories in `~/.devcompass/monitor.db` (`0600`),
// diffs new scans against stored baselines without mutating projects, tracks KEV
// promotions and advisory/package/license drift, and validates optional webhooks.

const Database = require('better-sqlite3');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const chalk = require('chalk');
const { getDevCompassHome, ensureSecureDir, secureFilePermissions } = require('../../shared/utils/devcompass-home');
const processManager = require('../../shared/utils/process-manager');
const { runAnalyze } = require('../analyze');
const httpClient = require('../../shared/utils/http-client');

let _db = null;
let _dbPath = null;

function resolveDbPath() {
  return path.join(getDevCompassHome(), 'monitor.db');
}

function getDb() {
  const target = resolveDbPath();
  if (_db && _dbPath === target) return _db;
  if (_db && _dbPath !== target) close();

  ensureSecureDir(getDevCompassHome());
  const db = new Database(target);
  secureFilePermissions(target, 0o600);
  db.pragma('foreign_keys = ON');
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS watches (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      project_path TEXT NOT NULL UNIQUE,
      snapshot_json TEXT NOT NULL,
      last_checked_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS drift_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      watch_id TEXT NOT NULL REFERENCES watches(id) ON DELETE CASCADE,
      drift_type TEXT NOT NULL,
      target_id TEXT NOT NULL,
      severity TEXT NOT NULL,
      detail_json TEXT NOT NULL,
      detected_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_drift_watch ON drift_events(watch_id, detected_at DESC);
  `);
  _db = db;
  _dbPath = target;
  return _db;
}

function close() {
  if (_db) {
    try {
      _db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      _db.close();
    } catch { /* ignore */ }
    finally {
      _db = null;
      _dbPath = null;
    }
  }
}

process.on('exit', close);
processManager.registerCleanup(close);

function normalizeSnapshotFromAnalysis(projectPath, analysis) {
  const issues = (analysis?.issues || []).map(i => ({
    id: i.id,
    ruleId: i.ruleId,
    name: i.name,
    version: i.version || 'unknown',
    type: i.type,
    severity: i.severity,
    advisoryIds: Array.isArray(i.advisoryIds) ? i.advisoryIds : [],
    knownExploited: Boolean(i.metadata?.knownExploited),
    license: i.metadata?.license || null
  }));
  return {
    projectPath: path.resolve(projectPath),
    projectName: analysis?.metadata?.projectName || path.basename(projectPath),
    healthScore: analysis?.healthScore ?? null,
    incomplete: Boolean(analysis?.metadata?.incomplete),
    capturedAt: new Date().toISOString(),
    issues
  };
}

function diffInventories(prevSnapshot, currentSnapshot) {
  const prevById = new Map((prevSnapshot?.issues || []).map(i => [i.id, i]));
  const currById = new Map((currentSnapshot?.issues || []).map(i => [i.id, i]));

  const newFindings = [];
  const resolvedFindings = [];
  const kevPromotions = [];
  const severityEscalations = [];
  const sevRank = { LOW: 1, MEDIUM: 2, HIGH: 3, CRITICAL: 4 };

  for (const [id, curr] of currById.entries()) {
    const prev = prevById.get(id);
    if (!prev) {
      newFindings.push(curr);
      continue;
    }
    if (!prev.knownExploited && curr.knownExploited) {
      kevPromotions.push(curr);
    }
    if ((sevRank[curr.severity] || 0) > (sevRank[prev.severity] || 0)) {
      severityEscalations.push({ id, from: prev.severity, to: curr.severity, issue: curr });
    }
  }

  for (const [id, prev] of prevById.entries()) {
    if (!currById.has(id)) {
      resolvedFindings.push(prev);
    }
  }

  const hasDrift = newFindings.length > 0 || kevPromotions.length > 0 || severityEscalations.length > 0 || resolvedFindings.length > 0;
  return {
    hasDrift,
    hasRegression: newFindings.length > 0 || kevPromotions.length > 0 || severityEscalations.length > 0,
    summary: {
      newFindings: newFindings.length,
      resolvedFindings: resolvedFindings.length,
      kevPromotions: kevPromotions.length,
      severityEscalations: severityEscalations.length
    },
    newFindings,
    resolvedFindings,
    kevPromotions,
    severityEscalations
  };
}

function validateWebhookUrl(rawUrl) {
  const parsed = new URL(String(rawUrl));
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1'))) {
    throw new Error('Monitor webhook URL must use https:// (or localhost http:// for local testing)');
  }
  return parsed.toString();
}

async function sendWebhookNotification(webhookUrl, payload, { postFn = httpClient.post } = {}) {
  const validUrl = validateWebhookUrl(webhookUrl);
  const res = await postFn(validUrl, payload, {
    timeout: 5000,
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'DevCompass-Monitor' }
  });
  return { ok: !res || res.status < 400, status: res?.status ?? 200 };
}

async function watchProject(projectPath = process.cwd(), options = {}) {
  const resolved = path.resolve(projectPath);
  const analyzeFn = options.analyzeFn || runAnalyze;
  const analysis = await analyzeFn({
    projectPath: resolved,
    offline: Boolean(options.offline),
    silent: true,
    saveHistory: false,
    zeroConfig: true
  });
  const snapshot = normalizeSnapshotFromAnalysis(resolved, analysis);
  const db = getDb();
  const watchId = `watch-${crypto.createHash('sha256').update(resolved).digest('hex').slice(0, 12)}`;
  db.prepare(`
    INSERT INTO watches (id, name, project_path, snapshot_json, last_checked_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(project_path) DO UPDATE SET
      name = excluded.name,
      snapshot_json = excluded.snapshot_json,
      last_checked_at = excluded.last_checked_at
  `).run(watchId, options.name || snapshot.projectName, resolved, JSON.stringify(snapshot), snapshot.capturedAt);

  return { id: watchId, projectPath: resolved, name: options.name || snapshot.projectName, snapshot };
}

async function checkWatch(projectPath = process.cwd(), options = {}) {
  const resolved = path.resolve(projectPath);
  const db = getDb();
  const row = db.prepare('SELECT id, name, project_path, snapshot_json, last_checked_at FROM watches WHERE project_path = ? OR id = ?').get(resolved, String(projectPath));
  if (!row) {
    throw new Error(`Project is not registered in monitor watches (${resolved}); run \`devcompass monitor watch\` first.`);
  }

  const prevSnapshot = JSON.parse(row.snapshot_json);
  const analyzeFn = options.analyzeFn || runAnalyze;
  const currentAnalysis = await analyzeFn({
    projectPath: row.project_path,
    offline: Boolean(options.offline),
    silent: true,
    saveHistory: false,
    zeroConfig: true
  });
  const currentSnapshot = normalizeSnapshotFromAnalysis(row.project_path, currentAnalysis);
  const drift = diffInventories(prevSnapshot, currentSnapshot);

  const insertEvent = db.prepare('INSERT INTO drift_events (watch_id, drift_type, target_id, severity, detail_json) VALUES (?, ?, ?, ?, ?)');
  const recordTxn = db.transaction(() => {
    for (const f of drift.newFindings) {
      insertEvent.run(row.id, 'new-finding', f.id, f.severity || 'MEDIUM', JSON.stringify(f));
    }
    for (const k of drift.kevPromotions) {
      insertEvent.run(row.id, 'kev-promotion', k.id, 'CRITICAL', JSON.stringify(k));
    }
    for (const esc of drift.severityEscalations) {
      insertEvent.run(row.id, 'severity-escalation', esc.id, esc.to, JSON.stringify(esc));
    }
    if (options.updateBaseline !== false) {
      db.prepare('UPDATE watches SET snapshot_json = ?, last_checked_at = ? WHERE id = ?')
        .run(JSON.stringify(currentSnapshot), currentSnapshot.capturedAt, row.id);
    }
  });
  recordTxn();

  let webhookResult = null;
  if (options.webhookUrl && drift.hasRegression) {
    webhookResult = await sendWebhookNotification(options.webhookUrl, {
      event: 'devcompass.monitor.drift',
      watchId: row.id,
      projectPath: row.project_path,
      summary: drift.summary,
      checkedAt: currentSnapshot.capturedAt
    }, options.webhookPost ? { postFn: options.webhookPost } : {});
  }

  return {
    watchId: row.id,
    name: row.name,
    projectPath: row.project_path,
    checkedAt: currentSnapshot.capturedAt,
    drift,
    webhook: webhookResult,
    exitCode: options.failOnDrift && drift.hasRegression ? 1 : 0
  };
}

function listWatches() {
  const target = resolveDbPath();
  if (!_db && !fs.existsSync(target)) return [];
  const db = getDb();
  return db.prepare('SELECT id, name, project_path, last_checked_at, created_at FROM watches ORDER BY last_checked_at DESC').all();
}

function getDriftEvents(watchId) {
  const db = getDb();
  return db.prepare('SELECT id, drift_type, target_id, severity, detail_json, detected_at FROM drift_events WHERE watch_id = ? ORDER BY id DESC').all(watchId)
    .map(r => ({ ...r, detail: JSON.parse(r.detail_json) }));
}

function unwatchProject(projectPathOrId) {
  const db = getDb();
  const resolved = path.resolve(String(projectPathOrId || ''));
  const res = db.prepare('DELETE FROM watches WHERE project_path = ? OR id = ?').run(resolved, String(projectPathOrId || ''));
  return { removed: res.changes > 0 };
}

function renderMonitorCheck(res) {
  console.log(chalk.bold.cyan(`\n👁️  Monitor Check: ${res.name} (${res.projectPath})`));
  if (!res.drift.hasDrift) {
    console.log(chalk.green('  ✔ No new findings, KEV promotions, or severity escalations since last check.\n'));
    return;
  }
  const s = res.drift.summary;
  console.log(chalk.yellow(`  Drift detected: ${s.newFindings} new · ${s.kevPromotions} KEV promotion(s) · ${s.severityEscalations} escalation(s) · ${s.resolvedFindings} resolved\n`));
}

module.exports = {
  resolveDbPath,
  close,
  diffInventories,
  validateWebhookUrl,
  watchProject,
  checkWatch,
  listWatches,
  getDriftEvents,
  unwatchProject,
  renderMonitorCheck
};

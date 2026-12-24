// src/features/monitor/index.js
//
// v6.3 / v7.0.1 Continuous Monitoring & Drift Engine (`MON-01`–`MON-05`, `P0-03`, `P1-06`):
// Persists separate `baseline`, `last_complete`, and `last_attempt` snapshots in
// `~/.devcompass/monitor.db` (`0600`), reads the canonical coverage contract,
// refuses to overwrite complete baselines or mark findings resolved on incomplete
// or scope-incompatible scans, emits distinct regression/recovery/resolved/incomplete/
// delivery-failure events with monotonic scan IDs and idempotency keys, supports
// retriable HTTPS webhooks with backoff, and provides an opt-in scheduler helper.

const Database = require('better-sqlite3');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const chalk = require('chalk');
const { getDevCompassHome, ensureSecureDir, secureFilePermissions } = require('../../shared/utils/devcompass-home');
const processManager = require('../../shared/utils/process-manager');
const { runAnalyze } = require('../analyze');
const { isCoverageComplete, extractCoverageSummary } = require('../../core/services/coverage');
const { EXIT_CODES } = require('../../core/services/policy-gate');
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
      baseline_snapshot_json TEXT,
      last_complete_snapshot_json TEXT,
      last_attempt_snapshot_json TEXT,
      last_acknowledged_at TEXT,
      scan_sequence INTEGER NOT NULL DEFAULT 0,
      last_delivery_status TEXT,
      last_delivery_error TEXT,
      last_checked_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS drift_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      watch_id TEXT NOT NULL REFERENCES watches(id) ON DELETE CASCADE,
      drift_type TEXT NOT NULL,
      target_id TEXT NOT NULL,
      severity TEXT NOT NULL,
      scan_sequence INTEGER,
      idempotency_key TEXT,
      detail_json TEXT NOT NULL,
      detected_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS check_runs (
      watch_id TEXT NOT NULL REFERENCES watches(id) ON DELETE CASCADE,
      idempotency_key TEXT NOT NULL,
      scan_sequence INTEGER NOT NULL,
      exit_code INTEGER NOT NULL DEFAULT 0,
      result_json TEXT,
      recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (watch_id, idempotency_key)
    );

    CREATE INDEX IF NOT EXISTS idx_drift_watch ON drift_events(watch_id, detected_at DESC);
  `);

  // Additive migration for pre-v7.0.1 monitor.db files
  const watchCols = new Set(db.prepare('PRAGMA table_info(watches)').all().map(c => c.name));
  for (const [col, def] of [
    ['baseline_snapshot_json', 'TEXT'],
    ['last_complete_snapshot_json', 'TEXT'],
    ['last_attempt_snapshot_json', 'TEXT'],
    ['last_acknowledged_at', 'TEXT'],
    ['scan_sequence', 'INTEGER NOT NULL DEFAULT 0'],
    ['last_delivery_status', 'TEXT'],
    ['last_delivery_error', 'TEXT']
  ]) {
    if (!watchCols.has(col)) db.exec(`ALTER TABLE watches ADD COLUMN ${col} ${def};`);
  }
  const eventCols = new Set(db.prepare('PRAGMA table_info(drift_events)').all().map(c => c.name));
  if (!eventCols.has('scan_sequence')) db.exec('ALTER TABLE drift_events ADD COLUMN scan_sequence INTEGER;');
  if (!eventCols.has('idempotency_key')) db.exec('ALTER TABLE drift_events ADD COLUMN idempotency_key TEXT;');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_drift_idem ON drift_events(watch_id, idempotency_key) WHERE idempotency_key IS NOT NULL;');
  const runCols = new Set(db.prepare('PRAGMA table_info(check_runs)').all().map(c => c.name));
  if (!runCols.has('exit_code')) db.exec('ALTER TABLE check_runs ADD COLUMN exit_code INTEGER NOT NULL DEFAULT 0;');
  if (!runCols.has('result_json')) db.exec('ALTER TABLE check_runs ADD COLUMN result_json TEXT;');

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

function normalizeSnapshotFromAnalysis(projectPath, analysis, { scanSequence = null, scanId = null } = {}) {
  const metadata = analysis?.metadata || {};
  const coverage = extractCoverageSummary(metadata);
  const complete = isCoverageComplete(metadata);
  const incomplete = !complete || Boolean(metadata.incomplete);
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
  const engines = Array.isArray(coverage.completed)
    ? [...coverage.completed].sort()
    : [];
  const advisoryGeneration = coverage.advisoryGeneration || metadata.advisoryIndex?.generationId || null;

  return {
    schemaVersion: 2,
    scanId: scanId || `scan-${crypto.randomBytes(6).toString('hex')}`,
    scanSequence,
    projectPath: path.resolve(projectPath),
    projectName: metadata.projectName || path.basename(projectPath),
    healthScore: analysis?.healthScore ?? null,
    complete: !incomplete,
    incomplete,
    coverage,
    engines,
    advisoryGeneration,
    exitCode: analysis?.exitCode ?? 0,
    capturedAt: new Date().toISOString(),
    issues
  };
}

function areScopesComparable(baselineSnapshot, currentSnapshot) {
  if (!baselineSnapshot || !currentSnapshot) return { comparable: false, reason: 'missing-snapshot' };
  if (baselineSnapshot.incomplete) return { comparable: false, reason: 'baseline-incomplete' };
  if (currentSnapshot.incomplete) return { comparable: false, reason: 'current-incomplete' };

  const baseEngines = Array.isArray(baselineSnapshot.engines) ? baselineSnapshot.engines : [];
  const currEngines = new Set(Array.isArray(currentSnapshot.engines) ? currentSnapshot.engines : []);
  if (baseEngines.length > 0) {
    const missing = baseEngines.filter(e => !currEngines.has(e));
    if (missing.length > 0) {
      return { comparable: false, reason: `missing-engines:${missing.join(',')}`, missingEngines: missing };
    }
  }
  if (baselineSnapshot.advisoryGeneration && !currentSnapshot.advisoryGeneration) {
    return { comparable: false, reason: 'missing-advisory-generation', missingEngines: [] };
  }
  return {
    comparable: true,
    reason: null,
    missingEngines: [],
    advisoryGenerationChanged: Boolean(
      baselineSnapshot.advisoryGeneration
      && currentSnapshot.advisoryGeneration
      && baselineSnapshot.advisoryGeneration !== currentSnapshot.advisoryGeneration
    )
  };
}

function diffInventories(prevSnapshot, currentSnapshot) {
  const prevById = new Map((prevSnapshot?.issues || []).map(i => [i.id, i]));
  const currById = new Map((currentSnapshot?.issues || []).map(i => [i.id, i]));
  const scopeCheck = areScopesComparable(prevSnapshot, currentSnapshot);
  const canResolve = scopeCheck.comparable && !currentSnapshot?.incomplete;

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

  // Only declare missing findings resolved when both snapshots are complete and scope-compatible!
  if (canResolve) {
    for (const [id, prev] of prevById.entries()) {
      if (!currById.has(id)) {
        resolvedFindings.push(prev);
      }
    }
  }

  const hasRegression = newFindings.length > 0 || kevPromotions.length > 0 || severityEscalations.length > 0;
  const incompleteDetected = Boolean(currentSnapshot?.incomplete || !scopeCheck.comparable);
  const hasDrift = hasRegression || resolvedFindings.length > 0 || incompleteDetected;

  return {
    hasDrift,
    hasRegression,
    incomplete: Boolean(currentSnapshot?.incomplete),
    scopeComparable: scopeCheck.comparable,
    scopeReason: scopeCheck.reason,
    summary: {
      newFindings: newFindings.length,
      resolvedFindings: resolvedFindings.length,
      kevPromotions: kevPromotions.length,
      severityEscalations: severityEscalations.length,
      incomplete: Boolean(currentSnapshot?.incomplete)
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

function computeNextBackoffMs(attempt, baseDelayMs = 250) {
  return Math.min(30000, baseDelayMs * (2 ** Math.max(0, attempt - 1)));
}

async function sendWebhookNotification(webhookUrl, payload, {
  postFn = httpClient.post,
  maxRetries = 2,
  baseDelayMs = 250,
  sleepFn = ms => new Promise(r => setTimeout(r, ms))
} = {}) {
  const validUrl = validateWebhookUrl(webhookUrl);
  let lastError = null;
  let lastStatus = null;
  const maxAttempts = Math.max(1, (Number.isInteger(maxRetries) ? maxRetries : 2) + 1);

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await postFn(validUrl, payload, {
        timeout: 5000,
        headers: { 'Content-Type': 'application/json', 'User-Agent': 'DevCompass-Monitor' }
      });
      lastStatus = res?.status ?? 200;
      if (!res || lastStatus < 400) {
        return { ok: true, status: lastStatus, attempts: attempt };
      }
      lastError = `Webhook returned HTTP ${lastStatus}`;
      // Retry only 429 or 5xx
      if (lastStatus !== 429 && lastStatus < 500) break;
    } catch (err) {
      lastError = err.message || 'Webhook delivery error';
    }
    if (attempt < maxAttempts) {
      await sleepFn(computeNextBackoffMs(attempt, baseDelayMs));
    }
  }
  return { ok: false, status: lastStatus, attempts: maxAttempts, error: lastError || 'Webhook delivery failed' };
}

async function watchProject(projectPath = process.cwd(), options = {}) {
  const resolved = path.resolve(projectPath);
  const analyzeFn = options.analyzeFn || runAnalyze;
  const analysis = await analyzeFn({
    projectPath: resolved,
    offline: Boolean(options.offline),
    orgPolicy: options.orgPolicy || null,
    teamPolicy: options.teamPolicy || null,
    silent: true,
    saveHistory: false,
    zeroConfig: true
  });
  const db = getDb();
  const watchId = `watch-${crypto.createHash('sha256').update(resolved).digest('hex').slice(0, 12)}`;
  const existing = db.prepare('SELECT scan_sequence, baseline_snapshot_json, snapshot_json FROM watches WHERE id = ?').get(watchId);
  const nextSeq = (existing?.scan_sequence || 0) + 1;
  const snapshot = normalizeSnapshotFromAnalysis(resolved, analysis, { scanSequence: nextSeq });

  const prevBaselineRaw = existing?.baseline_snapshot_json || existing?.snapshot_json || null;
  const prevBaseline = prevBaselineRaw ? JSON.parse(prevBaselineRaw) : null;
  const preservePrevBaseline = Boolean(snapshot.incomplete && prevBaseline && !prevBaseline.incomplete);
  const effectiveBaseline = preservePrevBaseline ? prevBaseline : snapshot;
  const lastComplete = snapshot.incomplete ? (prevBaseline && !prevBaseline.incomplete ? prevBaseline : null) : snapshot;
  const ackAt = preservePrevBaseline ? null : (snapshot.incomplete ? null : snapshot.capturedAt);

  db.prepare(`
    INSERT INTO watches (
      id, name, project_path, snapshot_json, baseline_snapshot_json,
      last_complete_snapshot_json, last_attempt_snapshot_json,
      last_acknowledged_at, scan_sequence, last_checked_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(project_path) DO UPDATE SET
      name = excluded.name,
      snapshot_json = excluded.snapshot_json,
      baseline_snapshot_json = excluded.baseline_snapshot_json,
      last_complete_snapshot_json = COALESCE(excluded.last_complete_snapshot_json, watches.last_complete_snapshot_json),
      last_attempt_snapshot_json = excluded.last_attempt_snapshot_json,
      last_acknowledged_at = COALESCE(excluded.last_acknowledged_at, watches.last_acknowledged_at),
      scan_sequence = excluded.scan_sequence,
      last_checked_at = excluded.last_checked_at
  `).run(
    watchId,
    options.name || snapshot.projectName,
    resolved,
    JSON.stringify(effectiveBaseline),
    JSON.stringify(effectiveBaseline),
    lastComplete ? JSON.stringify(lastComplete) : null,
    JSON.stringify(snapshot),
    ackAt,
    nextSeq,
    snapshot.capturedAt
  );

  return {
    id: watchId,
    projectPath: resolved,
    name: options.name || snapshot.projectName,
    scanSequence: nextSeq,
    baselinePreserved: preservePrevBaseline,
    incomplete: snapshot.incomplete,
    snapshot
  };
}

async function checkWatch(projectPath = process.cwd(), options = {}) {
  const resolved = path.resolve(projectPath);
  const db = getDb();
  const row = db.prepare(`
    SELECT id, name, project_path, snapshot_json, baseline_snapshot_json,
           last_complete_snapshot_json, last_attempt_snapshot_json,
           last_acknowledged_at, scan_sequence, last_checked_at
    FROM watches WHERE project_path = ? OR id = ?
  `).get(resolved, String(projectPath));
  if (!row) {
    throw new Error(`Project is not registered in monitor watches (${resolved}); run \`devcompass monitor watch\` first.`);
  }

  const idemKey = options.idempotencyKey ? String(options.idempotencyKey) : null;
  if (idemKey) {
    const seen = db.prepare('SELECT scan_sequence, exit_code, result_json FROM check_runs WHERE watch_id = ? AND idempotency_key = ?').get(row.id, idemKey);
    if (seen) {
      let prior = null;
      try { prior = seen.result_json ? JSON.parse(seen.result_json) : null; } catch { prior = null; }
      return {
        ...(prior || { watchId: row.id, name: row.name, projectPath: row.project_path }),
        scanSequence: seen.scan_sequence,
        duplicate: true,
        exitCode: Number.isInteger(seen.exit_code) ? seen.exit_code : 0
      };
    }
  }

  const analyzeFn = options.analyzeFn || runAnalyze;
  const currentAnalysis = await analyzeFn({
    projectPath: row.project_path,
    offline: Boolean(options.offline),
    orgPolicy: options.orgPolicy || null,
    teamPolicy: options.teamPolicy || null,
    silent: true,
    saveHistory: false,
    zeroConfig: true
  });

  const currentSnapshot = normalizeSnapshotFromAnalysis(row.project_path, currentAnalysis);
  const insertEvent = db.prepare(`
    INSERT OR IGNORE INTO drift_events (watch_id, drift_type, target_id, severity, scan_sequence, idempotency_key, detail_json)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  let baselineUpdated = false;
  let baselineInitializedFromIncomplete = false;
  let recoveredFromIncomplete = false;
  let drift = null;
  let preTxnExitCode = EXIT_CODES.PASS;
  let duplicateInsideTxn = null;

  // Read live transactional baseline, sequence, and idempotency inside IMMEDIATE
  // transaction so concurrent checkWatch() calls never diff against stale data.
  const recordTxn = db.transaction(() => {
    if (idemKey) {
      const seenLive = db.prepare('SELECT scan_sequence, exit_code, result_json FROM check_runs WHERE watch_id = ? AND idempotency_key = ?').get(row.id, idemKey);
      if (seenLive) {
        let prior = null;
        try { prior = seenLive.result_json ? JSON.parse(seenLive.result_json) : null; } catch { prior = null; }
        duplicateInsideTxn = {
          ...(prior || { watchId: row.id, name: row.name, projectPath: row.project_path }),
          scanSequence: seenLive.scan_sequence,
          duplicate: true,
          exitCode: Number.isInteger(seenLive.exit_code) ? seenLive.exit_code : 0
        };
        return;
      }
    }

    const liveRow = db.prepare(`
      SELECT snapshot_json, baseline_snapshot_json, last_attempt_snapshot_json, scan_sequence
      FROM watches WHERE id = ?
    `).get(row.id);
    const liveBaseline = JSON.parse(liveRow.baseline_snapshot_json || liveRow.snapshot_json);
    const livePrevAttempt = liveRow.last_attempt_snapshot_json ? JSON.parse(liveRow.last_attempt_snapshot_json) : liveBaseline;
    const liveSeq = (liveRow?.scan_sequence || 0) + 1;
    currentSnapshot.scanSequence = liveSeq;

    // One-time controlled promotion when the initial watch baseline was incomplete
    // and this is the first complete scan (avoids bogus diffs against invalid baseline).
    baselineInitializedFromIncomplete = Boolean(liveBaseline.incomplete && !currentSnapshot.incomplete);
    recoveredFromIncomplete = Boolean(livePrevAttempt?.incomplete && !currentSnapshot.incomplete);

    if (baselineInitializedFromIncomplete) {
      drift = {
        hasDrift: false,
        hasRegression: false,
        incomplete: false,
        scopeComparable: true,
        scopeReason: 'baseline-initialized-from-first-complete',
        summary: { newFindings: 0, resolvedFindings: 0, kevPromotions: 0, severityEscalations: 0, incomplete: false },
        newFindings: [],
        resolvedFindings: [],
        kevPromotions: [],
        severityEscalations: []
      };
      insertEvent.run(
        row.id,
        'baseline-initialized',
        currentSnapshot.scanId,
        'LOW',
        liveSeq,
        idemKey ? `${idemKey}:init` : null,
        JSON.stringify({ message: 'Promoted first complete scan to replace initial incomplete watch baseline', issueCount: currentSnapshot.issues.length })
      );
      insertEvent.run(
        row.id,
        'recovery',
        currentSnapshot.scanId,
        'LOW',
        liveSeq,
        idemKey ? `${idemKey}:rec` : null,
        JSON.stringify({ message: 'Monitoring coverage recovered to first complete baseline' })
      );
    } else {
      drift = diffInventories(liveBaseline, currentSnapshot);
      for (const f of drift.newFindings) {
        insertEvent.run(row.id, 'new-finding', f.id, f.severity || 'MEDIUM', liveSeq, idemKey ? `${idemKey}:new:${f.id}` : null, JSON.stringify(f));
      }
      for (const k of drift.kevPromotions) {
        insertEvent.run(row.id, 'kev-promotion', k.id, 'CRITICAL', liveSeq, idemKey ? `${idemKey}:kev:${k.id}` : null, JSON.stringify(k));
      }
      for (const esc of drift.severityEscalations) {
        insertEvent.run(row.id, 'severity-escalation', esc.id, esc.to, liveSeq, idemKey ? `${idemKey}:esc:${esc.id}` : null, JSON.stringify(esc));
      }
      for (const r of drift.resolvedFindings) {
        insertEvent.run(row.id, 'resolved', r.id, r.severity || 'LOW', liveSeq, idemKey ? `${idemKey}:res:${r.id}` : null, JSON.stringify(r));
      }
      if (currentSnapshot.incomplete || !drift.scopeComparable) {
        insertEvent.run(
          row.id,
          'incomplete',
          currentSnapshot.scanId,
          'MEDIUM',
          liveSeq,
          idemKey ? `${idemKey}:inc` : null,
          JSON.stringify({
            reason: currentSnapshot.incomplete ? 'coverage-incomplete' : drift.scopeReason,
            gaps: currentSnapshot.coverage?.gaps || [],
            baselineRetained: true
          })
        );
      } else if (recoveredFromIncomplete) {
        insertEvent.run(
          row.id,
          'recovery',
          currentSnapshot.scanId,
          'LOW',
          liveSeq,
          idemKey ? `${idemKey}:rec` : null,
          JSON.stringify({ message: 'Monitoring coverage recovered to complete scan' })
        );
      }
    }

    const shouldAdvanceBaseline = Boolean(
      !currentSnapshot.incomplete
      && (baselineInitializedFromIncomplete || (
        drift.scopeComparable
        && options.updateBaseline !== false
        && (!options.explicitAcknowledge || options.acknowledgeBaseline === true)
      ))
    );

    const { resolveEffectivePolicy } = require('../../core/config/org-policy');
    const effPolicy = resolveEffectivePolicy({
      projectPath: row.project_path,
      orgPolicy: options.orgPolicy || null,
      teamPolicy: options.teamPolicy || null,
      rawOptions: { allowIncomplete: Boolean(options.allowIncomplete) },
      contextSource: 'cli'
    });
    const allowInc = effPolicy.requiresStrict ? false : Boolean(options.allowIncomplete);

    if (currentSnapshot.incomplete && !allowInc) {
      preTxnExitCode = EXIT_CODES.INCOMPLETE;
    } else if (options.failOnDrift && drift.hasRegression) {
      preTxnExitCode = EXIT_CODES.POLICY_VIOLATION;
    }

    if (shouldAdvanceBaseline) {
      baselineUpdated = true;
      db.prepare(`
        UPDATE watches
        SET snapshot_json = ?, baseline_snapshot_json = ?, last_complete_snapshot_json = ?,
            last_attempt_snapshot_json = ?, last_acknowledged_at = ?, scan_sequence = ?, last_checked_at = ?
        WHERE id = ?
      `).run(
        JSON.stringify(currentSnapshot),
        JSON.stringify(currentSnapshot),
        JSON.stringify(currentSnapshot),
        JSON.stringify(currentSnapshot),
        currentSnapshot.capturedAt,
        liveSeq,
        currentSnapshot.capturedAt,
        row.id
      );
    } else if (!currentSnapshot.incomplete) {
      db.prepare(`
        UPDATE watches
        SET last_complete_snapshot_json = ?, last_attempt_snapshot_json = ?, scan_sequence = ?, last_checked_at = ?
        WHERE id = ?
      `).run(JSON.stringify(currentSnapshot), JSON.stringify(currentSnapshot), liveSeq, currentSnapshot.capturedAt, row.id);
    } else {
      // Incomplete attempt: NEVER overwrite baseline_snapshot_json or last_complete_snapshot_json
      db.prepare(`
        UPDATE watches
        SET last_attempt_snapshot_json = ?, scan_sequence = ?, last_checked_at = ?
        WHERE id = ?
      `).run(JSON.stringify(currentSnapshot), liveSeq, currentSnapshot.capturedAt, row.id);
    }

    if (idemKey) {
      const snapshotResult = {
        watchId: row.id,
        name: row.name,
        projectPath: row.project_path,
        scanSequence: liveSeq,
        checkedAt: currentSnapshot.capturedAt,
        incomplete: currentSnapshot.incomplete,
        coverage: currentSnapshot.coverage,
        baselineUpdated,
        baselineRetained: !baselineUpdated,
        baselineInitializedFromIncomplete,
        recoveredFromIncomplete,
        drift,
        exitCode: preTxnExitCode
      };
      db.prepare('INSERT OR IGNORE INTO check_runs (watch_id, idempotency_key, scan_sequence, exit_code, result_json) VALUES (?, ?, ?, ?, ?)')
        .run(row.id, idemKey, liveSeq, preTxnExitCode, JSON.stringify(snapshotResult));
    }
  });
  recordTxn.immediate();

  if (duplicateInsideTxn) return duplicateInsideTxn;

  let webhookResult = null;
  const shouldNotify = Boolean(
    options.webhookUrl && (
      drift.hasRegression
      || currentSnapshot.incomplete
      || !drift.scopeComparable
      || recoveredFromIncomplete
      || (drift.resolvedFindings && drift.resolvedFindings.length > 0)
    )
  );
  if (shouldNotify) {
    webhookResult = await sendWebhookNotification(options.webhookUrl, {
      event: currentSnapshot.incomplete ? 'devcompass.monitor.incomplete' : 'devcompass.monitor.drift',
      watchId: row.id,
      scanSequence: currentSnapshot.scanSequence,
      projectPath: row.project_path,
      incomplete: currentSnapshot.incomplete,
      baselineRetained: !baselineUpdated,
      summary: drift.summary,
      checkedAt: currentSnapshot.capturedAt
    }, {
      ...(options.webhookPost ? { postFn: options.webhookPost } : {}),
      ...(options.webhookRetries !== undefined ? { maxRetries: options.webhookRetries } : {}),
      ...(options.webhookBaseDelayMs !== undefined ? { baseDelayMs: options.webhookBaseDelayMs } : {}),
      ...(options.sleepFn ? { sleepFn: options.sleepFn } : {})
    });

    db.prepare('UPDATE watches SET last_delivery_status = ?, last_delivery_error = ? WHERE id = ?')
      .run(webhookResult.ok ? 'delivered' : 'failed', webhookResult.ok ? null : (webhookResult.error || 'failed'), row.id);

    if (!webhookResult.ok) {
      insertEvent.run(
        row.id,
        'delivery-failure',
        currentSnapshot.scanId,
        'MEDIUM',
        currentSnapshot.scanSequence,
        idemKey ? `${idemKey}:dlvfail` : null,
        JSON.stringify({ url: 'configured-webhook', attempts: webhookResult.attempts, error: webhookResult.error })
      );
    }
    if (idemKey) {
      const existingRun = db.prepare('SELECT result_json FROM check_runs WHERE watch_id = ? AND idempotency_key = ?').get(row.id, idemKey);
      if (existingRun?.result_json) {
        try {
          const parsed = JSON.parse(existingRun.result_json);
          parsed.webhook = webhookResult;
          db.prepare('UPDATE check_runs SET result_json = ? WHERE watch_id = ? AND idempotency_key = ?')
            .run(JSON.stringify(parsed), row.id, idemKey);
        } catch { /* ignore */ }
      }
    }
  }

  return {
    watchId: row.id,
    name: row.name,
    projectPath: row.project_path,
    scanSequence: currentSnapshot.scanSequence,
    checkedAt: currentSnapshot.capturedAt,
    incomplete: currentSnapshot.incomplete,
    coverage: currentSnapshot.coverage,
    baselineUpdated,
    baselineRetained: !baselineUpdated,
    baselineInitializedFromIncomplete,
    recoveredFromIncomplete,
    drift,
    webhook: webhookResult,
    exitCode: preTxnExitCode
  };
}

function getWatchStatus(projectPathOrId) {
  const db = getDb();
  const resolved = path.resolve(String(projectPathOrId || ''));
  const row = db.prepare(`
    SELECT id, name, project_path, baseline_snapshot_json, last_complete_snapshot_json,
           last_attempt_snapshot_json, last_acknowledged_at, scan_sequence,
           last_delivery_status, last_delivery_error, last_checked_at, created_at
    FROM watches WHERE project_path = ? OR id = ?
  `).get(resolved, String(projectPathOrId || ''));
  if (!row) return null;
  const parse = v => { try { return v ? JSON.parse(v) : null; } catch { return null; } };
  return {
    id: row.id,
    name: row.name,
    projectPath: row.project_path,
    scanSequence: row.scan_sequence,
    lastAcknowledgedAt: row.last_acknowledged_at,
    lastCheckedAt: row.last_checked_at,
    createdAt: row.created_at,
    lastDeliveryStatus: row.last_delivery_status,
    lastDeliveryError: row.last_delivery_error,
    baseline: parse(row.baseline_snapshot_json),
    lastComplete: parse(row.last_complete_snapshot_json),
    lastAttempt: parse(row.last_attempt_snapshot_json)
  };
}

function listWatches() {
  const target = resolveDbPath();
  if (!_db && !fs.existsSync(target)) return [];
  const db = getDb();
  return db.prepare(`
    SELECT id, name, project_path, scan_sequence, last_delivery_status, last_checked_at, created_at
    FROM watches ORDER BY last_checked_at DESC
  `).all();
}

function getDriftEvents(watchId) {
  const db = getDb();
  return db.prepare(`
    SELECT id, drift_type, target_id, severity, scan_sequence, detail_json, detected_at
    FROM drift_events WHERE watch_id = ? ORDER BY id DESC
  `).all(watchId).map(r => ({ ...r, detail: JSON.parse(r.detail_json) }));
}

function unwatchProject(projectPathOrId) {
  const db = getDb();
  const resolved = path.resolve(String(projectPathOrId || ''));
  const res = db.prepare('DELETE FROM watches WHERE project_path = ? OR id = ?').run(resolved, String(projectPathOrId || ''));
  return { removed: res.changes > 0 };
}

/**
 * Opt-in in-process scheduler helper (`P1-06`). Prevents overlapping runs via
 * in-flight lock and exposes `stop()`. For CI, prefer one-shot `monitor check`.
 */
function startMonitorScheduler(projectPath, { intervalMs = 3600000, checkOptions = {}, onResult = null, onError = null } = {}) {
  let running = false;
  let stopped = false;
  const tick = async () => {
    if (stopped || running) return;
    running = true;
    try {
      const res = await checkWatch(projectPath, checkOptions);
      if (typeof onResult === 'function') onResult(res);
    } catch (err) {
      if (typeof onError === 'function') onError(err);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, Math.max(100, intervalMs));
  if (typeof timer.unref === 'function') timer.unref();
  return {
    triggerNow: tick,
    stop: () => {
      stopped = true;
      clearInterval(timer);
    }
  };
}

function renderMonitorCheck(res) {
  console.log(chalk.bold.cyan(`\n👁️  Monitor Check: ${res.name} (${res.projectPath}) [seq #${res.scanSequence}]`));
  if (res.incomplete) {
    console.log(chalk.yellow(`  ⚠ Scan incomplete (gaps: ${(res.coverage?.gaps || []).join(', ') || 'unknown'}) — prior complete baseline retained.\n`));
    return;
  }
  if (!res.drift.hasDrift) {
    console.log(chalk.green('  ✔ No new findings, KEV promotions, or severity escalations since last complete baseline.\n'));
    return;
  }
  const s = res.drift.summary;
  console.log(chalk.yellow(`  Drift detected: ${s.newFindings} new · ${s.kevPromotions} KEV promotion(s) · ${s.severityEscalations} escalation(s) · ${s.resolvedFindings} resolved\n`));
}

module.exports = {
  resolveDbPath,
  close,
  normalizeSnapshotFromAnalysis,
  areScopesComparable,
  diffInventories,
  validateWebhookUrl,
  computeNextBackoffMs,
  sendWebhookNotification,
  watchProject,
  checkWatch,
  getWatchStatus,
  listWatches,
  getDriftEvents,
  unwatchProject,
  startMonitorScheduler,
  renderMonitorCheck
};

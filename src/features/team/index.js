// src/features/team/index.js
//
// v6.6 Self-Hosted Team Storage & Posture Server (`TEAM-01`–`TEAM-05`):
// Stores organization/project scan snapshots in `~/.devcompass/team.db` (`0600`)
// and provides a localhost-bound zero-dependency HTTP API & XSS-escaped HTML
// dashboard with optional timing-safe Bearer authentication and bounded payloads.

const Database = require('better-sqlite3');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { getDevCompassHome, ensureSecureDir, secureFilePermissions } = require('../../shared/utils/devcompass-home');
const processManager = require('../../shared/utils/process-manager');
const { runAnalyze } = require('../analyze');

const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB
let _db = null;
let _dbPath = null;

function resolveDbPath() {
  return path.join(getDevCompassHome(), 'team.db');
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
    CREATE TABLE IF NOT EXISTS team_reports (
      id TEXT PRIMARY KEY,
      org_id TEXT NOT NULL DEFAULT 'default',
      project_name TEXT NOT NULL,
      project_path TEXT,
      branch TEXT DEFAULT 'main',
      commit_sha TEXT,
      health_score REAL,
      critical_count INTEGER NOT NULL DEFAULT 0,
      high_count INTEGER NOT NULL DEFAULT 0,
      medium_count INTEGER NOT NULL DEFAULT 0,
      low_count INTEGER NOT NULL DEFAULT 0,
      total_issues INTEGER NOT NULL DEFAULT 0,
      incomplete INTEGER NOT NULL DEFAULT 0,
      exit_code INTEGER NOT NULL DEFAULT 0,
      payload_json TEXT NOT NULL,
      recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_team_org_proj ON team_reports(org_id, project_name, recorded_at DESC);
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

function validateReportPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Team report payload must be a JSON object');
  }
  const projectName = payload.projectName || payload.project?.name || payload.metadata?.projectName;
  if (!projectName || typeof projectName !== 'string') {
    throw new Error('Team report payload missing required project name');
  }
  const issues = Array.isArray(payload.issues) ? payload.issues : [];
  const summary = payload.summary || {
    critical: issues.filter(i => i.severity === 'CRITICAL').length,
    high: issues.filter(i => i.severity === 'HIGH').length,
    medium: issues.filter(i => i.severity === 'MEDIUM').length,
    low: issues.filter(i => i.severity === 'LOW').length,
    total: issues.length
  };
  return {
    orgId: String(payload.orgId || 'default'),
    projectName: String(projectName),
    projectPath: payload.projectPath || payload.project?.path || payload.metadata?.projectPath || null,
    branch: String(payload.branch || 'main'),
    commitSha: payload.commitSha ? String(payload.commitSha) : null,
    healthScore: typeof payload.healthScore === 'number' ? payload.healthScore : null,
    critical: Number(summary.critical || 0),
    high: Number(summary.high || 0),
    medium: Number(summary.medium || 0),
    low: Number(summary.low || 0),
    total: Number(summary.total ?? issues.length),
    incomplete: Boolean(payload.incomplete ?? payload.metadata?.incomplete),
    exitCode: Number(payload.exitCode ?? payload.metadata?.exitCode ?? 0)
  };
}

function ingestReport(payload) {
  const norm = validateReportPayload(payload);
  const id = `rpt-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const db = getDb();
  const recordedAt = new Date().toISOString();
  db.prepare(`
    INSERT INTO team_reports (
      id, org_id, project_name, project_path, branch, commit_sha,
      health_score, critical_count, high_count, medium_count, low_count,
      total_issues, incomplete, exit_code, payload_json, recorded_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, norm.orgId, norm.projectName, norm.projectPath, norm.branch, norm.commitSha,
    norm.healthScore, norm.critical, norm.high, norm.medium, norm.low,
    norm.total, norm.incomplete ? 1 : 0, norm.exitCode, JSON.stringify(payload), recordedAt
  );
  return { id, ...norm, recordedAt };
}

async function publishProject(projectPath = process.cwd(), options = {}) {
  const resolved = path.resolve(projectPath);
  const analyzeFn = options.analyzeFn || runAnalyze;
  const analysis = await analyzeFn({
    projectPath: resolved,
    offline: Boolean(options.offline),
    silent: true,
    saveHistory: false,
    zeroConfig: true
  });
  return ingestReport({
    orgId: options.orgId || 'default',
    branch: options.branch || 'main',
    commitSha: options.commitSha || null,
    projectName: analysis.metadata?.projectName || path.basename(resolved),
    projectPath: resolved,
    healthScore: analysis.healthScore,
    issues: analysis.issues,
    incomplete: Boolean(analysis.metadata?.incomplete),
    exitCode: analysis.exitCode
  });
}

function listProjectPosture(orgId = null) {
  const target = resolveDbPath();
  if (!_db && !fs.existsSync(target)) return [];
  const db = getDb();
  const rows = orgId
    ? db.prepare(`
      SELECT t1.* FROM team_reports t1
      INNER JOIN (
        SELECT project_name, MAX(recorded_at) AS max_dt FROM team_reports WHERE org_id = ? GROUP BY project_name
      ) t2 ON t1.project_name = t2.project_name AND t1.recorded_at = t2.max_dt
      WHERE t1.org_id = ?
      ORDER BY t1.project_name ASC
    `).all(orgId, orgId)
    : db.prepare(`
      SELECT t1.* FROM team_reports t1
      INNER JOIN (
        SELECT project_name, MAX(recorded_at) AS max_dt FROM team_reports GROUP BY project_name
      ) t2 ON t1.project_name = t2.project_name AND t1.recorded_at = t2.max_dt
      ORDER BY t1.project_name ASC
    `).all();
  return rows.map(r => ({
    id: r.id,
    orgId: r.org_id,
    projectName: r.project_name,
    branch: r.branch,
    commitSha: r.commit_sha,
    healthScore: r.health_score,
    critical: r.critical_count,
    high: r.high_count,
    medium: r.medium_count,
    low: r.low_count,
    totalIssues: r.total_issues,
    incomplete: Boolean(r.incomplete),
    exitCode: r.exit_code,
    recordedAt: r.recorded_at
  }));
}

function getOrgSummary(orgId = null) {
  const projects = listProjectPosture(orgId);
  return {
    orgId: orgId || 'all',
    projectCount: projects.length,
    criticalTotal: projects.reduce((s, p) => s + p.critical, 0),
    highTotal: projects.reduce((s, p) => s + p.high, 0),
    incompleteProjects: projects.filter(p => p.incomplete).length,
    failingProjects: projects.filter(p => p.exitCode !== 0).length,
    projects
  };
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function timingSafeBearerMatch(authHeader, expectedToken) {
  if (!expectedToken) return true;
  if (!authHeader || typeof authHeader !== 'string') return false;
  const m = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!m) return false;
  const provided = Buffer.from(m[1], 'utf8');
  const expected = Buffer.from(String(expectedToken), 'utf8');
  if (provided.length !== expected.length) return false;
  return crypto.timingSafeEqual(provided, expected);
}

function createTeamServer({ host = '127.0.0.1', port = 0, bearerToken = null } = {}) {
  const securityHeaders = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'"
  };

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${host}`);

    if (req.method === 'GET' && reqUrl.pathname === '/healthz') {
      res.writeHead(200, { ...securityHeaders, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }

    if (bearerToken && !timingSafeBearerMatch(req.headers.authorization, bearerToken)) {
      res.writeHead(401, { ...securityHeaders, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/api/v1/projects') {
      const orgId = reqUrl.searchParams.get('org') || null;
      res.writeHead(200, { ...securityHeaders, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ projects: listProjectPosture(orgId) }));
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/api/v1/summary') {
      const orgId = reqUrl.searchParams.get('org') || null;
      res.writeHead(200, { ...securityHeaders, 'Content-Type': 'application/json' });
      res.end(JSON.stringify(getOrgSummary(orgId)));
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/api/v1/reports') {
      let bytes = 0;
      const chunks = [];
      let aborted = false;
      req.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > MAX_BODY_BYTES) {
          aborted = true;
          res.writeHead(413, { ...securityHeaders, 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Payload too large' }));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (aborted) return;
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const saved = ingestReport(body);
          res.writeHead(201, { ...securityHeaders, 'Content-Type': 'application/json' });
          res.end(JSON.stringify(saved));
        } catch (err) {
          res.writeHead(400, { ...securityHeaders, 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/') {
      const summary = getOrgSummary();
      const rowsHtml = summary.projects.map(p => (
        `<tr><td>${escapeHtml(p.projectName)}</td><td>${escapeHtml(p.branch)}</td><td>${escapeHtml(p.healthScore ?? 'N/A')}</td><td>${p.critical}</td><td>${p.high}</td><td>${p.incomplete ? 'incomplete' : 'complete'}</td></tr>`
      )).join('');
      const html = `<!doctype html><html><head><meta charset="utf-8"><title>DevCompass Team Posture</title></head><body><h1>DevCompass Organization Posture</h1><p>Projects: ${summary.projectCount} | Critical: ${summary.criticalTotal} | High: ${summary.highTotal}</p><table><thead><tr><th>Project</th><th>Branch</th><th>Health</th><th>Critical</th><th>High</th><th>Coverage</th></tr></thead><tbody>${rowsHtml}</tbody></table></body></html>`;
      res.writeHead(200, { ...securityHeaders, 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    res.writeHead(404, { ...securityHeaders, 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  return {
    server,
    start: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        const addr = server.address();
        resolve({ host: addr.address, port: addr.port, url: `http://${addr.address}:${addr.port}` });
      });
    }),
    stop: () => new Promise(resolve => server.close(() => resolve()))
  };
}

module.exports = {
  resolveDbPath,
  close,
  validateReportPayload,
  ingestReport,
  publishProject,
  listProjectPosture,
  getOrgSummary,
  createTeamServer
};

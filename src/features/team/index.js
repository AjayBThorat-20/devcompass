// src/features/team/index.js
//
// v6.6 / v7.0.1 Self-Hosted Team Storage & Posture Server (`TEAM-01`–`TEAM-05`, `P1-01`–`P1-03`):
// Stores organization/repository/component/branch scan snapshots in
// `~/.devcompass/team.db` (`0600`) using the canonical coverage contract, stable
// composite identity keys, and deterministic tie-breaking. Serves an XSS-escaped
// HTML dashboard and JSON API requiring authentication on non-loopback binds,
// supporting RBAC/org-scoped tokens, rate limiting, audit logging, retention
// pruning, and online SQLite backups. Terminate TLS via a reverse proxy for
// remote deployments.

const Database = require('better-sqlite3');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const pkg = require('../../../package.json');
const { getDevCompassHome, ensureSecureDir, secureFilePermissions } = require('../../shared/utils/devcompass-home');
const processManager = require('../../shared/utils/process-manager');
const { runAnalyze } = require('../analyze');
const { isCoverageComplete, extractCoverageSummary } = require('../../core/services/coverage');

const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const ROLE_RANK = Object.freeze({ read: 1, write: 2, admin: 3 });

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
      repo_id TEXT NOT NULL DEFAULT '',
      project_name TEXT NOT NULL,
      component TEXT NOT NULL DEFAULT '',
      project_path TEXT,
      branch TEXT NOT NULL DEFAULT 'main',
      commit_sha TEXT,
      health_score REAL,
      critical_count INTEGER NOT NULL DEFAULT 0,
      high_count INTEGER NOT NULL DEFAULT 0,
      medium_count INTEGER NOT NULL DEFAULT 0,
      low_count INTEGER NOT NULL DEFAULT 0,
      total_issues INTEGER NOT NULL DEFAULT 0,
      incomplete INTEGER NOT NULL DEFAULT 0,
      coverage_status TEXT NOT NULL DEFAULT 'complete',
      coverage_json TEXT,
      scan_profile TEXT,
      tool_version TEXT,
      advisory_generation TEXT,
      exit_code INTEGER NOT NULL DEFAULT 0,
      payload_json TEXT NOT NULL,
      recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_team_org_proj ON team_reports(org_id, project_name, recorded_at DESC);
  `);

  // Additive migrations for pre-v7.0.1 team.db files
  const cols = new Set(db.prepare('PRAGMA table_info(team_reports)').all().map(c => c.name));
  for (const [col, def] of [
    ['repo_id', "TEXT NOT NULL DEFAULT ''"],
    ['component', "TEXT NOT NULL DEFAULT ''"],
    ['coverage_status', "TEXT NOT NULL DEFAULT 'complete'"],
    ['coverage_json', 'TEXT'],
    ['scan_profile', 'TEXT'],
    ['tool_version', 'TEXT'],
    ['advisory_generation', 'TEXT']
  ]) {
    if (!cols.has(col)) db.exec(`ALTER TABLE team_reports ADD COLUMN ${col} ${def};`);
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_team_identity ON team_reports(org_id, repo_id, project_name, component, branch, recorded_at DESC);');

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

  // Canonical coverage extraction (P1-01): prefer metadata.coverage / payload.coverage
  const metaLike = payload.metadata || (payload.coverage ? { coverage: payload.coverage } : { incomplete: payload.incomplete });
  const coverage = extractCoverageSummary(metaLike);
  const hasExplicitIncomplete = typeof payload.incomplete === 'boolean';
  const complete = payload.coverage || payload.metadata
    ? isCoverageComplete(metaLike)
    : !Boolean(payload.incomplete);
  const incomplete = hasExplicitIncomplete ? (payload.incomplete || !complete) : !complete;
  const coverageStatus = incomplete
    ? (coverage.status === 'complete' ? 'incomplete' : coverage.status)
    : (coverage.status || 'complete');

  return {
    orgId: String(payload.orgId || 'default'),
    repoId: String(payload.repoId || payload.repository || payload.metadata?.repoId || ''),
    projectName: String(projectName),
    component: String(payload.component || ''),
    projectPath: payload.projectPath || payload.project?.path || payload.metadata?.projectPath || null,
    branch: String(payload.branch || 'main'),
    commitSha: payload.commitSha ? String(payload.commitSha) : null,
    healthScore: typeof payload.healthScore === 'number' ? payload.healthScore : null,
    critical: Number(summary.critical || 0),
    high: Number(summary.high || 0),
    medium: Number(summary.medium || 0),
    low: Number(summary.low || 0),
    total: Number(summary.total ?? issues.length),
    incomplete,
    coverageStatus,
    coverage,
    scanProfile: payload.scanProfile || (payload.metadata?.scanPlan?.zeroConfig ? 'zero-config' : null),
    toolVersion: payload.toolVersion || payload.version || pkg.version,
    advisoryGeneration: payload.advisoryGeneration || coverage.advisoryGeneration || payload.metadata?.advisoryIndex?.generationId || null,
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
      id, org_id, repo_id, project_name, component, project_path, branch, commit_sha,
      health_score, critical_count, high_count, medium_count, low_count,
      total_issues, incomplete, coverage_status, coverage_json, scan_profile,
      tool_version, advisory_generation, exit_code, payload_json, recorded_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, norm.orgId, norm.repoId, norm.projectName, norm.component, norm.projectPath, norm.branch, norm.commitSha,
    norm.healthScore, norm.critical, norm.high, norm.medium, norm.low,
    norm.total, norm.incomplete ? 1 : 0, norm.coverageStatus, JSON.stringify(norm.coverage), norm.scanProfile,
    norm.toolVersion, norm.advisoryGeneration, norm.exitCode, JSON.stringify(payload), recordedAt
  );
  return { id, ...norm, recordedAt };
}

async function publishProject(projectPath = process.cwd(), options = {}) {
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
  const coverage = extractCoverageSummary(analysis.metadata);
  const complete = isCoverageComplete(analysis.metadata);
  return ingestReport({
    orgId: options.orgId || 'default',
    repoId: options.repoId || '',
    component: options.component || '',
    branch: options.branch || 'main',
    commitSha: options.commitSha || null,
    projectName: analysis.metadata?.projectName || path.basename(resolved),
    projectPath: resolved,
    healthScore: analysis.healthScore,
    issues: analysis.issues,
    metadata: analysis.metadata,
    coverage,
    incomplete: !complete,
    toolVersion: pkg.version,
    advisoryGeneration: coverage.advisoryGeneration || analysis.metadata?.advisoryIndex?.generationId || null,
    exitCode: analysis.exitCode
  });
}

/**
 * Lists latest posture keyed stably by `(org_id, repo_id, project_name, component, branch)`
 * with deterministic tie-breaking on equal timestamps via SQLite `rowid` (`P1-02`).
 */
function listProjectPosture(orgId = null, { allowedOrgs = null } = {}) {
  const target = resolveDbPath();
  if (!_db && !fs.existsSync(target)) return [];
  const db = getDb();

  let where = '';
  const params = [];
  if (orgId) {
    where = 'WHERE org_id = ?';
    params.push(orgId);
  } else if (Array.isArray(allowedOrgs) && !allowedOrgs.includes('*')) {
    if (allowedOrgs.length === 0) return [];
    where = `WHERE org_id IN (${allowedOrgs.map(() => '?').join(',')})`;
    params.push(...allowedOrgs);
  }

  const rows = db.prepare(`
    SELECT * FROM (
      SELECT *,
        ROW_NUMBER() OVER (
          PARTITION BY org_id, repo_id, project_name, component, branch
          ORDER BY recorded_at DESC, rowid DESC
        ) AS _rn
      FROM team_reports
      ${where}
    )
    WHERE _rn = 1
    ORDER BY org_id ASC, repo_id ASC, project_name ASC, component ASC, branch ASC
  `).all(...params);

  return rows.map(r => {
    let coverage = null;
    try { coverage = r.coverage_json ? JSON.parse(r.coverage_json) : null; } catch { coverage = null; }
    return {
      id: r.id,
      orgId: r.org_id,
      repoId: r.repo_id,
      projectName: r.project_name,
      component: r.component,
      branch: r.branch,
      commitSha: r.commit_sha,
      healthScore: r.health_score,
      critical: r.critical_count,
      high: r.high_count,
      medium: r.medium_count,
      low: r.low_count,
      totalIssues: r.total_issues,
      incomplete: Boolean(r.incomplete),
      coverageStatus: r.coverage_status || (r.incomplete ? 'incomplete' : 'complete'),
      coverageGaps: coverage?.gaps || [],
      scanProfile: r.scan_profile,
      toolVersion: r.tool_version,
      advisoryGeneration: r.advisory_generation,
      exitCode: r.exit_code,
      recordedAt: r.recorded_at
    };
  });
}

function getOrgSummary(orgId = null, options = {}) {
  const projects = listProjectPosture(orgId, options);
  const completeProjects = projects.filter(p => !p.incomplete);
  return {
    orgId: orgId || 'all',
    projectCount: projects.length,
    completeProjectCount: completeProjects.length,
    incompleteProjects: projects.filter(p => p.incomplete).length,
    criticalTotal: projects.reduce((s, p) => s + p.critical, 0),
    highTotal: projects.reduce((s, p) => s + p.high, 0),
    failingProjects: projects.filter(p => p.exitCode !== 0).length,
    projects
  };
}

function pruneOldReports({ maxAgeDays = 90, maxPerIdentity = 100 } = {}) {
  const db = getDb();
  let deleted = 0;
  if (Number.isInteger(maxAgeDays) && maxAgeDays >= 0) {
    const cutoff = new Date(Date.now() - maxAgeDays * 24 * 60 * 60 * 1000).toISOString();
    deleted += db.prepare('DELETE FROM team_reports WHERE recorded_at < ?').run(cutoff).changes;
  }
  if (Number.isInteger(maxPerIdentity) && maxPerIdentity > 0) {
    deleted += db.prepare(`
      DELETE FROM team_reports WHERE id IN (
        SELECT id FROM (
          SELECT id,
            ROW_NUMBER() OVER (
              PARTITION BY org_id, repo_id, project_name, component, branch
              ORDER BY recorded_at DESC, rowid DESC
            ) AS _rn
          FROM team_reports
        ) WHERE _rn > ?
      )
    `).run(maxPerIdentity).changes;
  }
  return { deleted };
}

async function backupDatabase(destinationPath) {
  if (!destinationPath) throw new Error('destinationPath is required for team DB backup');
  const abs = path.resolve(destinationPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const db = getDb();
  await db.backup(abs);
  secureFilePermissions(abs, 0o600);
  return { backupPath: abs };
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function authenticateRequest(authHeader, { bearerToken = null, tokens = null } = {}) {
  const tokenEntries = [];
  if (Array.isArray(tokens) && tokens.length > 0) {
    for (const t of tokens) {
      if (t && typeof t.token === 'string' && t.token) {
        tokenEntries.push({
          token: t.token,
          role: ROLE_RANK[t.role] ? t.role : 'read',
          orgs: Array.isArray(t.orgs) && t.orgs.length > 0 ? t.orgs.map(String) : ['*']
        });
      }
    }
  }
  if (bearerToken) {
    tokenEntries.push({ token: String(bearerToken), role: 'admin', orgs: ['*'] });
  }
  if (tokenEntries.length === 0) {
    return { authenticated: true, principal: { role: 'admin', orgs: ['*'], anonymous: true } };
  }
  if (!authHeader || typeof authHeader !== 'string') return { authenticated: false, principal: null };
  const m = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!m) return { authenticated: false, principal: null };
  const provided = m[1];
  for (const entry of tokenEntries) {
    if (timingSafeEqualStr(provided, entry.token)) {
      return { authenticated: true, principal: { role: entry.role, orgs: entry.orgs, anonymous: false } };
    }
  }
  return { authenticated: false, principal: null };
}

function hasRole(principal, requiredRole) {
  return (ROLE_RANK[principal?.role] || 0) >= (ROLE_RANK[requiredRole] || 99);
}

function isOrgAllowed(principal, orgId) {
  if (!principal || !Array.isArray(principal.orgs)) return false;
  if (principal.orgs.includes('*')) return true;
  if (!orgId) return false;
  return principal.orgs.includes(String(orgId));
}

function createTeamServer({
  host = '127.0.0.1',
  port = 0,
  bearerToken = null,
  tokens = null,
  allowInsecureBind = false,
  rateLimitPerMinute = 120,
  onAuditEvent = null
} = {}) {
  const isLoopback = LOOPBACK_HOSTS.has(String(host));
  const hasAuth = Boolean(bearerToken || (Array.isArray(tokens) && tokens.length > 0));
  if (!isLoopback && !hasAuth && !allowInsecureBind) {
    throw new Error(`Refusing unauthenticated non-loopback bind (${host}). Configure bearerToken/tokens (and terminate TLS via reverse proxy).`);
  }

  const securityHeaders = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'"
  };

  const auditLog = [];
  const rateBuckets = new Map();
  const recordAudit = (req, status, principal = null, orgId = null) => {
    const ev = {
      timestamp: new Date().toISOString(),
      method: req.method,
      path: (req.url || '/').split('?')[0],
      status,
      role: principal?.role || null,
      orgId: orgId || null,
      remoteAddress: req.socket?.remoteAddress || null
    };
    auditLog.push(ev);
    if (auditLog.length > 500) auditLog.shift();
    if (typeof onAuditEvent === 'function') {
      try { onAuditEvent(ev); } catch { /* ignore */ }
    }
  };

  const checkRateLimit = (key) => {
    if (!Number.isFinite(rateLimitPerMinute) || rateLimitPerMinute <= 0) return true;
    const now = Date.now();
    const windowMs = 60 * 1000;
    const bucket = rateBuckets.get(key) || [];
    const recent = bucket.filter(ts => now - ts < windowMs);
    if (recent.length >= rateLimitPerMinute) {
      rateBuckets.set(key, recent);
      return false;
    }
    recent.push(now);
    rateBuckets.set(key, recent);
    return true;
  };

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${host}`);
    const sendJson = (status, body, principal = null, orgId = null) => {
      recordAudit(req, status, principal, orgId);
      res.writeHead(status, { ...securityHeaders, 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (req.method === 'GET' && reqUrl.pathname === '/healthz') {
      sendJson(200, { status: 'ok', tlsNotice: isLoopback ? null : 'Terminate TLS at reverse proxy' });
      return;
    }

    const rateKey = req.socket?.remoteAddress || 'unknown';
    if (!checkRateLimit(rateKey)) {
      sendJson(429, { error: 'Rate limit exceeded' });
      return;
    }

    const auth = authenticateRequest(req.headers.authorization, { bearerToken, tokens });
    if (!auth.authenticated) {
      sendJson(401, { error: 'Unauthorized' });
      return;
    }
    const principal = auth.principal;

    if (req.method === 'GET' && reqUrl.pathname === '/api/v1/projects') {
      const orgId = reqUrl.searchParams.get('org') || null;
      if (orgId && !isOrgAllowed(principal, orgId)) {
        sendJson(403, { error: 'Forbidden for requested organization' }, principal, orgId);
        return;
      }
      sendJson(200, { projects: listProjectPosture(orgId, { allowedOrgs: principal.orgs }) }, principal, orgId);
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/api/v1/summary') {
      const orgId = reqUrl.searchParams.get('org') || null;
      if (orgId && !isOrgAllowed(principal, orgId)) {
        sendJson(403, { error: 'Forbidden for requested organization' }, principal, orgId);
        return;
      }
      sendJson(200, getOrgSummary(orgId, { allowedOrgs: principal.orgs }), principal, orgId);
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/api/v1/audit') {
      if (!hasRole(principal, 'admin')) {
        sendJson(403, { error: 'Admin role required' }, principal);
        return;
      }
      sendJson(200, { events: [...auditLog] }, principal);
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/api/v1/reports') {
      if (!hasRole(principal, 'write')) {
        sendJson(403, { error: 'Write role required' }, principal);
        return;
      }
      let bytes = 0;
      const chunks = [];
      let aborted = false;
      req.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > MAX_BODY_BYTES) {
          aborted = true;
          sendJson(413, { error: 'Payload too large' }, principal);
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (aborted) return;
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const targetOrg = String(body?.orgId || 'default');
          if (!isOrgAllowed(principal, targetOrg)) {
            sendJson(403, { error: `Forbidden for organization "${targetOrg}"` }, principal, targetOrg);
            return;
          }
          const saved = ingestReport(body);
          sendJson(201, saved, principal, targetOrg);
        } catch (err) {
          sendJson(400, { error: err.message }, principal);
        }
      });
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/api/v1/admin/prune') {
      if (!hasRole(principal, 'admin')) {
        sendJson(403, { error: 'Admin role required' }, principal);
        return;
      }
      const chunks = [];
      let totalBytes = 0;
      let aborted = false;
      req.on('data', c => {
        totalBytes += c.length;
        if (totalBytes > MAX_BODY_BYTES) {
          aborted = true;
          sendJson(413, { error: 'Payload too large (max 1 MiB)' }, principal);
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        if (aborted) return;
        try {
          const raw = Buffer.concat(chunks).toString('utf8').trim();
          const body = raw ? JSON.parse(raw) : {};
          sendJson(200, pruneOldReports(body), principal);
        } catch (err) {
          sendJson(400, { error: err.message }, principal);
        }
      });
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/') {
      const summary = getOrgSummary(null, { allowedOrgs: principal.orgs });
      const rowsHtml = summary.projects.map(p => (
        `<tr><td>${escapeHtml(p.orgId)}</td><td>${escapeHtml(p.repoId || p.projectName)}</td><td>${escapeHtml(p.projectName)}</td><td>${escapeHtml(p.branch)}</td><td>${escapeHtml(p.healthScore ?? 'N/A')}</td><td>${p.critical}</td><td>${p.high}</td><td>${escapeHtml(p.coverageStatus)}${p.coverageGaps?.length ? ` (${escapeHtml(p.coverageGaps.join(', '))})` : ''}</td></tr>`
      )).join('');
      const html = `<!doctype html><html><head><meta charset="utf-8"><title>DevCompass Team Posture</title></head><body><h1>DevCompass Organization Posture</h1><p>Projects: ${summary.projectCount} | Complete: ${summary.completeProjectCount} | Incomplete: ${summary.incompleteProjects} | Critical: ${summary.criticalTotal} | High: ${summary.highTotal}</p><table><thead><tr><th>Org</th><th>Repo</th><th>Project</th><th>Branch</th><th>Health</th><th>Critical</th><th>High</th><th>Coverage</th></tr></thead><tbody>${rowsHtml}</tbody></table></body></html>`;
      recordAudit(req, 200, principal);
      res.writeHead(200, { ...securityHeaders, 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    sendJson(404, { error: 'Not found' }, principal);
  });

  return {
    server,
    getAuditLog: () => [...auditLog],
    start: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        const addr = server.address();
        resolve({
          host: addr.address,
          port: addr.port,
          url: `http://${addr.address}:${addr.port}`,
          tlsNotice: isLoopback ? null : 'Non-loopback HTTP bind: terminate TLS via a reverse proxy.'
        });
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
  pruneOldReports,
  backupDatabase,
  authenticateRequest,
  createTeamServer
};

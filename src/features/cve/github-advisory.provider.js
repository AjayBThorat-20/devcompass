// src/features/cve/github-advisory.provider.js
//
// Direct GitHub Advisory Database Provider (CC BY 4.0):
// Normalizes GitHub / OSV JSON records (or streamed `.tar.gz` repository snapshots),
// stores them atomically in SQLite (`snapshot-store.js`), serves fast offline
// vulnerability lookups across supported ecosystems, and provides a shadow
// comparison harness against legacy `npm audit` outputs.

const crypto = require('crypto');
const osvClient = require('./osv.client');
const snapshotStore = require('./snapshot-store');
const { createTarWritable } = require('../container/image.tar');
const { pipeline } = require('stream/promises');
const httpClient = require('../../shared/utils/http-client');

const GITHUB_ADVISORY_ARCHIVE_URL = 'https://github.com/github/advisory-database/archive/refs/heads/main.tar.gz';

function normalizeOsvAdvisoryRecord(raw) {
  if (!raw || typeof raw !== 'object' || !raw.id) {
    throw new Error('Invalid OSV/GitHub advisory record: missing id');
  }
  const cvssScore = osvClient.extractCVSSScore(raw);
  const severity = osvClient.extractSeverity(raw);
  const cvssEntry = Array.isArray(raw.severity)
    ? raw.severity.find(s => s.type === 'CVSS_V3' || s.type === 'CVSS_V4')
    : null;

  return {
    id: String(raw.id),
    aliases: Array.isArray(raw.aliases) ? raw.aliases : [],
    summary: raw.summary || null,
    details: raw.details || null,
    severity,
    cvssScore: typeof cvssScore === 'number' ? cvssScore : null,
    cvssVector: cvssEntry?.score ? String(cvssEntry.score) : null,
    withdrawn: raw.withdrawn || null,
    modified: raw.modified || null,
    published: raw.published || null,
    references: Array.isArray(raw.references) ? raw.references.map(r => r.url).filter(Boolean) : [],
    cwes: Array.isArray(raw.database_specific?.cwe_ids) ? raw.database_specific.cwe_ids : [],
    database_specific: raw.database_specific || null,
    affected: Array.isArray(raw.affected) ? raw.affected : []
  };
}

function ingestOsvRecords(rawRecords, options = {}) {
  const {
    generationId = `ghsa-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
    source = 'github-advisory-database',
    etag = null,
    commitSha = null,
    publishedAt = null,
    syncedAt = new Date().toISOString()
  } = options;

  const normalized = (rawRecords || []).map(normalizeOsvAdvisoryRecord);
  return snapshotStore.ingestGeneration({
    generationId,
    source,
    license: snapshotStore.DEFAULT_LICENSE,
    attribution: snapshotStore.DEFAULT_ATTRIBUTION,
    etag,
    commitSha,
    publishedAt,
    syncedAt,
    advisories: normalized
  });
}

async function syncFromArchiveStream(stream, options = {}) {
  const records = [];
  const maxRecords = Number.isFinite(options.maxRecords) ? options.maxRecords : 250000;
  const tarWriter = createTarWritable({
    shouldCapture: (name, size) => (
      size > 0
      && size <= 2 * 1024 * 1024
      && name.endsWith('.json')
      && (name.includes('/advisories/github-reviewed/') || name.includes('advisories/github-reviewed/') || options.includeUnreviewed === true)
    ),
    onEntry: ({ name, buffer }) => {
      if (records.length >= maxRecords) return;
      try {
        const parsed = JSON.parse(buffer.toString('utf8'));
        if (parsed && parsed.id) records.push(parsed);
      } catch (err) {
        if (options.strict) throw new Error(`Malformed JSON advisory ${name}: ${err.message}`);
      }
    }
  });

  await pipeline(stream, tarWriter);
  if (records.length === 0 && options.allowEmpty !== true) {
    throw new Error('Archive stream contained zero valid advisory records');
  }
  return ingestOsvRecords(records, options);
}

async function syncFromUrl({ url = GITHUB_ADVISORY_ARCHIVE_URL, headers = {}, timeout = 60000 } = {}) {
  const active = snapshotStore.getActiveGeneration();
  const reqHeaders = { ...headers };
  if (active?.etag) reqHeaders['If-None-Match'] = active.etag;

  const response = await httpClient.get(url, {
    responseType: 'stream',
    timeout,
    headers: reqHeaders,
    validateStatus: s => s === 200 || s === 304
  });

  if (response.status === 304) {
    return { status: 'not-modified', generation: active };
  }

  const generation = await syncFromArchiveStream(response.data, {
    etag: response.headers?.etag || null,
    commitSha: response.headers?.['x-github-commit'] || null
  });
  return { status: 'updated', generation };
}

function hasReadySnapshot({ maxAgeHours = 72 } = {}) {
  const gen = snapshotStore.getActiveGeneration();
  if (!gen) return false;
  return !snapshotStore.isSnapshotStale(maxAgeHours);
}

function queryPackage(name, version, ecosystem = 'npm') {
  const vulns = snapshotStore.queryPackage(ecosystem, name, version);
  if (vulns === null) {
    return { package: name, version, vulnerabilities: [], snapshotMissing: true, source: 'GitHubAdvisoryDB' };
  }
  return { package: name, version, vulnerabilities: vulns, source: 'GitHubAdvisoryDB' };
}

function batchQuery(packages, ecosystem = 'npm') {
  const gen = snapshotStore.getActiveGeneration();
  if (!gen) {
    const errRes = packages.map(pkg => ({
      package: pkg.name,
      version: pkg.version,
      vulnerabilities: [],
      error: 'No active GitHub Advisory Database snapshot indexed locally'
    }));
    return errRes;
  }

  return packages.map(pkg => {
    const eco = pkg.ecosystem || ecosystem;
    const matches = snapshotStore.queryPackage(eco, pkg.name, pkg.version);
    return {
      package: pkg.name,
      version: pkg.version,
      ecosystem: eco,
      vulnerabilities: matches || [],
      source: 'GitHubAdvisoryDB'
    };
  });
}

function compareWithNpmAudit(directFindings = [], npmAuditFindings = []) {
  const norm = (list) => {
    const out = new Set();
    for (const item of list || []) {
      const name = String(item.package || item.name || '').toLowerCase();
      if (!name) continue;
      out.add(name);
    }
    return out;
  };
  const directSet = norm(directFindings);
  const auditSet = norm(npmAuditFindings);
  const onlyInDirect = Array.from(directSet).filter(k => !auditSet.has(k));
  const onlyInNpmAudit = Array.from(auditSet).filter(k => !directSet.has(k));
  const shared = Array.from(directSet).filter(k => auditSet.has(k));
  return {
    matched: shared.length,
    onlyInDirect,
    onlyInNpmAudit,
    parity: onlyInNpmAudit.length === 0
  };
}

function getStatus() {
  const gen = snapshotStore.getActiveGeneration();
  return {
    available: Boolean(gen),
    generation: gen,
    license: gen?.license || snapshotStore.DEFAULT_LICENSE,
    attribution: gen?.attribution || snapshotStore.DEFAULT_ATTRIBUTION,
    dbPath: snapshotStore.resolveDbPath()
  };
}

module.exports = {
  GITHUB_ADVISORY_ARCHIVE_URL,
  normalizeOsvAdvisoryRecord,
  ingestOsvRecords,
  syncFromArchiveStream,
  syncFromUrl,
  hasReadySnapshot,
  queryPackage,
  batchQuery,
  compareWithNpmAudit,
  getStatus
};

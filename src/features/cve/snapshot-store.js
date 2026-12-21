// src/features/cve/snapshot-store.js
//
// Local generationed SQLite store for Direct GitHub Advisory Database snapshots
// (`~/.devcompass/advisory-index.db`). Enforces `PRAGMA foreign_keys = ON`,
// atomic generation activation with cascade cleanup, CC BY 4.0 attribution metadata,
// and an indexed per-generation match cache (`match_cache`).

const Database = require('better-sqlite3');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { getDevCompassHome, ensureSecureDir, secureFilePermissions } = require('../../shared/utils/devcompass-home');
const processManager = require('../../shared/utils/process-manager');
const { normalizePackageNameForEcosystem, evaluateAffectedEntry } = require('./range-matcher');

const DEFAULT_LICENSE = 'CC-BY-4.0';
const DEFAULT_ATTRIBUTION = 'Vulnerability data derived from the GitHub Advisory Database (https://github.com/github/advisory-database), licensed under CC BY 4.0.';
const SUPPORTED_ECOSYSTEMS = Object.freeze(['npm', 'PyPI', 'Go', 'crates.io', 'Maven', 'RubyGems', 'NuGet', 'Pub', 'Alpine', 'Debian', 'RPM']);

let _db = null;
let _dbPath = null;

function resolveDbPath() {
  return path.join(getDevCompassHome(), 'advisory-index.db');
}

function initSchema(db) {
  db.pragma('foreign_keys = ON');
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS generation (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL DEFAULT 'github-advisory-database',
      license TEXT NOT NULL DEFAULT '${DEFAULT_LICENSE}',
      attribution TEXT NOT NULL DEFAULT '${DEFAULT_ATTRIBUTION.replace(/'/g, "''")}',
      etag TEXT,
      commit_sha TEXT,
      advisory_count INTEGER NOT NULL DEFAULT 0,
      expected_count INTEGER,
      accepted_count INTEGER NOT NULL DEFAULT 0,
      rejected_count INTEGER NOT NULL DEFAULT 0,
      filtered_count INTEGER NOT NULL DEFAULT 0,
      checksum_sha256 TEXT,
      completeness_status TEXT NOT NULL DEFAULT 'complete',
      partial_reasons_json TEXT,
      status TEXT NOT NULL DEFAULT 'staging',
      published_at TEXT,
      synced_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS advisory (
      generation_id TEXT NOT NULL REFERENCES generation(id) ON DELETE CASCADE,
      ghsa_id TEXT NOT NULL,
      cve_id TEXT,
      severity TEXT NOT NULL,
      cvss_score REAL,
      cvss_vector TEXT,
      summary TEXT,
      details TEXT,
      withdrawn_at TEXT,
      modified_at TEXT,
      published_at TEXT,
      references_json TEXT,
      cwes_json TEXT,
      PRIMARY KEY (generation_id, ghsa_id)
    );

    CREATE TABLE IF NOT EXISTS affected (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      generation_id TEXT NOT NULL,
      ghsa_id TEXT NOT NULL,
      ecosystem TEXT NOT NULL,
      package_name TEXT NOT NULL,
      normalized_name TEXT NOT NULL,
      ranges_json TEXT NOT NULL,
      versions_json TEXT,
      last_known_affected TEXT,
      ecosystem_specific_json TEXT,
      database_specific_json TEXT,
      FOREIGN KEY (generation_id, ghsa_id) REFERENCES advisory(generation_id, ghsa_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS alias (
      generation_id TEXT NOT NULL,
      ghsa_id TEXT NOT NULL,
      alias_id TEXT NOT NULL,
      PRIMARY KEY (generation_id, ghsa_id, alias_id),
      FOREIGN KEY (generation_id, ghsa_id) REFERENCES advisory(generation_id, ghsa_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS match_cache (
      generation_id TEXT NOT NULL REFERENCES generation(id) ON DELETE CASCADE,
      ecosystem TEXT NOT NULL,
      normalized_name TEXT NOT NULL,
      version TEXT NOT NULL,
      matches_json TEXT NOT NULL,
      cached_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (generation_id, ecosystem, normalized_name, version)
    );

    CREATE INDEX IF NOT EXISTS idx_affected_lookup ON affected(generation_id, ecosystem, normalized_name);
    CREATE INDEX IF NOT EXISTS idx_alias_lookup ON alias(generation_id, alias_id);
    CREATE INDEX IF NOT EXISTS idx_generation_status ON generation(status, synced_at DESC);
  `);

  // Additive migration for pre-v7.0.1 advisory-index.db files
  const cols = new Set(db.prepare('PRAGMA table_info(generation)').all().map(c => c.name));
  const migrations = [
    ['expected_count', 'INTEGER'],
    ['accepted_count', 'INTEGER NOT NULL DEFAULT 0'],
    ['rejected_count', 'INTEGER NOT NULL DEFAULT 0'],
    ['filtered_count', 'INTEGER NOT NULL DEFAULT 0'],
    ['checksum_sha256', 'TEXT'],
    ['completeness_status', "TEXT NOT NULL DEFAULT 'complete'"],
    ['partial_reasons_json', 'TEXT']
  ];
  for (const [col, def] of migrations) {
    if (!cols.has(col)) db.exec(`ALTER TABLE generation ADD COLUMN ${col} ${def};`);
  }
}

function getDb() {
  const targetPath = resolveDbPath();
  if (_db && _dbPath === targetPath) return _db;
  if (_db && _dbPath !== targetPath) close();

  const homeDir = ensureSecureDir(getDevCompassHome());
  const db = new Database(targetPath);
  secureFilePermissions(targetPath, 0o600);
  secureFilePermissions(homeDir, 0o700);
  initSchema(db);
  _db = db;
  _dbPath = targetPath;
  return _db;
}

function close() {
  if (_db) {
    try {
      _db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      _db.close();
    } catch { /* ignore close error */ }
    finally {
      _db = null;
      _dbPath = null;
    }
  }
}

process.on('exit', close);
processManager.registerCleanup(close);

function getActiveGeneration() {
  const targetPath = resolveDbPath();
  if (!_db && !fs.existsSync(targetPath)) return null;
  const db = getDb();
  const row = db.prepare(`
    SELECT id, source, license, attribution, etag, commit_sha, advisory_count,
           expected_count, accepted_count, rejected_count, filtered_count,
           checksum_sha256, completeness_status, partial_reasons_json,
           status, published_at, synced_at
    FROM generation
    WHERE status = 'active'
    ORDER BY synced_at DESC, rowid DESC
    LIMIT 1
  `).get();
  if (!row) return null;
  let partialReasons = [];
  try { partialReasons = row.partial_reasons_json ? JSON.parse(row.partial_reasons_json) : []; } catch { partialReasons = []; }
  return {
    ...row,
    partial_reasons: partialReasons
  };
}

function getGenerationAgeHours(gen = null) {
  const active = gen || getActiveGeneration();
  if (!active || !active.synced_at) return null;
  const ts = Date.parse(active.synced_at);
  if (!Number.isFinite(ts)) return null;
  return Math.max(0, (Date.now() - ts) / (60 * 60 * 1000));
}

function isSnapshotStale(maxAgeHours = 24) {
  const gen = getActiveGeneration();
  const age = getGenerationAgeHours(gen);
  if (age === null) return true;
  return age > maxAgeHours;
}

function isEcosystemSupported(ecosystem) {
  const lower = String(ecosystem || '').toLowerCase();
  return SUPPORTED_ECOSYSTEMS.some(e => e.toLowerCase() === lower);
}

function computeAdvisoriesChecksum(advisories = []) {
  const idsAndMod = advisories
    .map(a => `${a.id}:${a.modified || ''}:${a.severity || ''}`)
    .sort()
    .join('\n');
  return crypto.createHash('sha256').update(idsAndMod, 'utf8').digest('hex');
}

function ingestGeneration({
  generationId,
  source = 'github-advisory-database',
  license = DEFAULT_LICENSE,
  attribution = DEFAULT_ATTRIBUTION,
  etag = null,
  commitSha = null,
  publishedAt = null,
  syncedAt = new Date().toISOString(),
  advisories = [],
  expectedCount = null,
  acceptedCount = null,
  rejectedCount = 0,
  filteredCount = 0,
  checksumSha256 = null,
  completenessStatus = null,
  partialReasons = []
} = {}) {
  if (!generationId) throw new Error('generationId is required for advisory snapshot ingest');
  if (!Array.isArray(advisories)) throw new Error('advisories must be an array');

  const finalAccepted = acceptedCount !== null ? acceptedCount : advisories.length;
  const finalRejected = Number.isInteger(rejectedCount) ? rejectedCount : 0;
  const finalFiltered = Number.isInteger(filteredCount) ? filteredCount : 0;
  const finalExpected = expectedCount !== null ? expectedCount : (finalAccepted + finalRejected + finalFiltered);
  const reasonsList = Array.isArray(partialReasons) ? partialReasons.filter(Boolean) : [];
  const finalCompleteness = completenessStatus || (finalRejected > 0 || reasonsList.length > 0 ? 'partial' : 'complete');
  const finalChecksum = checksumSha256 || computeAdvisoriesChecksum(advisories);

  const db = getDb();
  const insertGen = db.prepare(`
    INSERT INTO generation (
      id, source, license, attribution, etag, commit_sha, advisory_count,
      expected_count, accepted_count, rejected_count, filtered_count,
      checksum_sha256, completeness_status, partial_reasons_json,
      status, published_at, synced_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'staging', ?, ?)
  `);
  const insertAdv = db.prepare(`
    INSERT INTO advisory (
      generation_id, ghsa_id, cve_id, severity, cvss_score, cvss_vector,
      summary, details, withdrawn_at, modified_at, published_at, references_json, cwes_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertAffected = db.prepare(`
    INSERT INTO affected (
      generation_id, ghsa_id, ecosystem, package_name, normalized_name,
      ranges_json, versions_json, last_known_affected, ecosystem_specific_json, database_specific_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertAlias = db.prepare(`
    INSERT OR IGNORE INTO alias (generation_id, ghsa_id, alias_id) VALUES (?, ?, ?)
  `);

  const txn = db.transaction(() => {
    db.prepare('DELETE FROM generation WHERE id = ?').run(generationId);
    insertGen.run(
      generationId, source, license, attribution, etag, commitSha, advisories.length,
      finalExpected, finalAccepted, finalRejected, finalFiltered,
      finalChecksum, finalCompleteness, JSON.stringify(reasonsList),
      publishedAt, syncedAt
    );

    for (const adv of advisories) {
      if (!adv || !adv.id) throw new Error('Malformed advisory record missing required id');
      const ghsaId = String(adv.id);
      const aliases = Array.isArray(adv.aliases) ? adv.aliases : [];
      const cveId = aliases.find(a => String(a).startsWith('CVE-')) || adv.cveId || null;
      const severity = String(adv.severity || adv.database_specific?.severity || 'MEDIUM').toUpperCase();
      const cvssScore = typeof adv.cvssScore === 'number' ? adv.cvssScore : null;
      const cvssVector = adv.cvssVector || null;
      const referencesJson = adv.references ? JSON.stringify(adv.references) : null;
      const cwesJson = adv.cwes ? JSON.stringify(adv.cwes) : (adv.database_specific?.cwe_ids ? JSON.stringify(adv.database_specific.cwe_ids) : null);

      insertAdv.run(
        generationId,
        ghsaId,
        cveId,
        severity,
        cvssScore,
        cvssVector,
        adv.summary || null,
        adv.details || null,
        adv.withdrawn || adv.withdrawn_at || null,
        adv.modified || null,
        adv.published || null,
        referencesJson,
        cwesJson
      );

      for (const al of aliases) {
        if (al) insertAlias.run(generationId, ghsaId, String(al));
      }

      for (const aff of adv.affected || []) {
        const pkgName = aff?.package?.name || aff?.packageName;
        const eco = aff?.package?.ecosystem || aff?.ecosystem;
        if (!pkgName || !eco) continue;
        const normName = normalizePackageNameForEcosystem(pkgName, eco);
        insertAffected.run(
          generationId,
          ghsaId,
          eco,
          pkgName,
          normName,
          JSON.stringify(aff.ranges || []),
          Array.isArray(aff.versions) ? JSON.stringify(aff.versions) : null,
          aff.database_specific?.last_known_affected_version_range || null,
          aff.ecosystem_specific ? JSON.stringify(aff.ecosystem_specific) : null,
          aff.database_specific ? JSON.stringify(aff.database_specific) : null
        );
      }
    }

    // Activate new generation atomically and prune superseded ones (foreign_keys ON cascades cleanly)
    db.prepare("UPDATE generation SET status = 'retired' WHERE status = 'active' AND id != ?").run(generationId);
    db.prepare("UPDATE generation SET status = 'active' WHERE id = ?").run(generationId);
    db.prepare("DELETE FROM generation WHERE status = 'retired' AND id != ?").run(generationId);
  });

  txn();
  return getActiveGeneration();
}

function queryPackageWithProvenance(ecosystem, packageName, version, { useMatchCache = true, maxAgeHours = 72 } = {}) {
  const gen = getActiveGeneration();
  const eco = String(ecosystem || 'npm');
  const supported = isEcosystemSupported(eco);
  if (!gen) {
    return {
      matches: null,
      provenance: {
        provider: 'GitHubAdvisoryDB',
        ecosystem: eco,
        supportedEcosystem: supported,
        generationId: null,
        syncedAt: null,
        ageHours: null,
        stale: true,
        matchingStrategy: 'none',
        unsupportedRangeTypes: [],
        errors: ['No active GitHub Advisory Database snapshot indexed locally']
      }
    };
  }

  const ageHours = getGenerationAgeHours(gen);
  const stale = ageHours === null || ageHours > maxAgeHours;
  const baseProv = {
    provider: 'GitHubAdvisoryDB',
    ecosystem: eco,
    supportedEcosystem: supported,
    generationId: gen.id,
    checksumSha256: gen.checksum_sha256 || null,
    completenessStatus: gen.completeness_status || 'complete',
    syncedAt: gen.synced_at || null,
    ageHours: ageHours !== null ? Number(ageHours.toFixed(2)) : null,
    stale,
    matchingStrategy: 'range+version',
    unsupportedRangeTypes: [],
    errors: supported ? [] : [`Ecosystem "${eco}" is not supported by local range matcher`]
  };

  if (!supported) {
    return { matches: [], provenance: baseProv };
  }

  const db = getDb();
  const normName = normalizePackageNameForEcosystem(packageName, eco);
  const ver = String(version || '').trim();
  if (!normName || !ver) return { matches: [], provenance: baseProv };

  if (useMatchCache) {
    const cached = db.prepare(`
      SELECT matches_json FROM match_cache
      WHERE generation_id = ? AND ecosystem = ? COLLATE NOCASE AND normalized_name = ? AND version = ?
    `).get(gen.id, eco, normName, ver);
    if (cached) {
      try {
        const parsed = JSON.parse(cached.matches_json);
        return {
          matches: Array.isArray(parsed) ? parsed : (parsed.matches || []),
          provenance: {
            ...baseProv,
            matchingStrategy: 'match-cache',
            unsupportedRangeTypes: Array.isArray(parsed?.unsupportedRangeTypes) ? parsed.unsupportedRangeTypes : []
          }
        };
      } catch { /* re-evaluate below */ }
    }
  }

  const rows = db.prepare(`
    SELECT
      a.ghsa_id, a.cve_id, a.severity, a.cvss_score, a.cvss_vector, a.summary,
      a.withdrawn_at, a.modified_at, a.published_at, a.references_json, a.cwes_json,
      af.ecosystem, af.package_name, af.ranges_json, af.versions_json,
      af.last_known_affected, af.ecosystem_specific_json, af.database_specific_json
    FROM affected af
    JOIN advisory a ON a.generation_id = af.generation_id AND a.ghsa_id = af.ghsa_id
    WHERE af.generation_id = ?
      AND af.ecosystem = ? COLLATE NOCASE
      AND af.normalized_name = ?
  `).all(gen.id, eco, normName);

  const matchesById = new Map();
  const unsupportedRangeTypes = new Set();
  const aliasStmt = db.prepare('SELECT alias_id FROM alias WHERE generation_id = ? AND ghsa_id = ?');

  for (const row of rows) {
    if (row.withdrawn_at) continue;
    let ranges = [];
    let versions = null;
    let ecoSpec = null;
    let dbSpec = null;
    try { ranges = JSON.parse(row.ranges_json || '[]'); } catch { unsupportedRangeTypes.add('malformed-ranges-json'); ranges = []; }
    try { versions = row.versions_json ? JSON.parse(row.versions_json) : null; } catch { versions = null; }
    try { ecoSpec = row.ecosystem_specific_json ? JSON.parse(row.ecosystem_specific_json) : null; } catch { ecoSpec = null; }
    try { dbSpec = row.database_specific_json ? JSON.parse(row.database_specific_json) : null; } catch { dbSpec = null; }

    const evalRes = evaluateAffectedEntry({
      version: ver,
      ecosystem: row.ecosystem,
      advisory: { withdrawn_at: row.withdrawn_at },
      affected: {
        ecosystem: row.ecosystem,
        ranges,
        versions,
        lastKnownAffected: row.last_known_affected,
        database_specific: dbSpec
      }
    });
    for (const u of evalRes.unsupportedRangeTypes || []) unsupportedRangeTypes.add(u);
    if (!evalRes.matched) continue;

    if (!matchesById.has(row.ghsa_id)) {
      const aliasRows = aliasStmt.all(gen.id, row.ghsa_id);
      const aliases = aliasRows.map(r => r.alias_id);
      if (row.cve_id && !aliases.includes(row.cve_id)) aliases.push(row.cve_id);
      matchesById.set(row.ghsa_id, {
        id: row.ghsa_id,
        cveId: row.cve_id || null,
        aliases,
        summary: row.summary || 'Security vulnerability detected',
        severity: row.severity || 'MEDIUM',
        cvssScore: typeof row.cvss_score === 'number' ? row.cvss_score : null,
        cvssVector: row.cvss_vector || null,
        fixedVersions: evalRes.fixedVersions || [],
        vulnerableImports: {
          paths: Array.isArray(ecoSpec?.imports) ? ecoSpec.imports.map(i => i.path).filter(Boolean) : [],
          symbols: Array.isArray(ecoSpec?.imports) ? ecoSpec.imports.flatMap(i => i.functions || []).filter(Boolean) : []
        },
        references: row.references_json ? JSON.parse(row.references_json) : [],
        source: 'GitHubAdvisoryDB',
        generationId: gen.id,
        attribution: gen.attribution,
        license: gen.license
      });
    } else {
      const existing = matchesById.get(row.ghsa_id);
      for (const fv of evalRes.fixedVersions || []) {
        if (!existing.fixedVersions.includes(fv)) existing.fixedVersions.push(fv);
      }
    }
  }

  const matchedList = Array.from(matchesById.values());
  const unsupportedList = Array.from(unsupportedRangeTypes);
  if (useMatchCache && unsupportedList.length === 0) {
    db.prepare(`
      INSERT OR REPLACE INTO match_cache (generation_id, ecosystem, normalized_name, version, matches_json)
      VALUES (?, ?, ?, ?, ?)
    `).run(gen.id, eco, normName, ver, JSON.stringify(matchedList));
  }
  return {
    matches: matchedList,
    provenance: {
      ...baseProv,
      unsupportedRangeTypes: unsupportedList
    }
  };
}

function queryPackage(ecosystem, packageName, version, options = {}) {
  return queryPackageWithProvenance(ecosystem, packageName, version, options).matches;
}

function exportAdvisoriesByIds(advisoryIds = []) {
  const gen = getActiveGeneration();
  if (!gen || !Array.isArray(advisoryIds) || advisoryIds.length === 0) return [];
  const db = getDb();
  const unique = Array.from(new Set(advisoryIds.filter(Boolean).map(String)));
  const stmt = db.prepare(`
    SELECT ghsa_id, cve_id, severity, cvss_score, cvss_vector, summary, withdrawn_at, modified_at, published_at
    FROM advisory WHERE generation_id = ? AND ghsa_id = ?
  `);
  const results = [];
  for (const id of unique) {
    const row = stmt.get(gen.id, id);
    if (row) results.push(row);
  }
  return results;
}

function exportActiveGenerationSnapshot() {
  const gen = getActiveGeneration();
  if (!gen) return null;
  const db = getDb();
  const advisories = db.prepare(`
    SELECT ghsa_id, cve_id, severity, cvss_score, cvss_vector, summary, details,
           withdrawn_at, modified_at, published_at, references_json, cwes_json
    FROM advisory WHERE generation_id = ? ORDER BY ghsa_id ASC
  `).all(gen.id);
  const affected = db.prepare(`
    SELECT ghsa_id, ecosystem, package_name, normalized_name, ranges_json,
           versions_json, last_known_affected, ecosystem_specific_json, database_specific_json
    FROM affected WHERE generation_id = ? ORDER BY ghsa_id ASC, ecosystem ASC, normalized_name ASC
  `).all(gen.id);
  const aliases = db.prepare(`
    SELECT ghsa_id, alias_id FROM alias WHERE generation_id = ? ORDER BY ghsa_id ASC, alias_id ASC
  `).all(gen.id);
  return {
    generation: gen,
    advisories,
    affected,
    aliases
  };
}

module.exports = {
  DEFAULT_LICENSE,
  DEFAULT_ATTRIBUTION,
  SUPPORTED_ECOSYSTEMS,
  resolveDbPath,
  getDb,
  close,
  getActiveGeneration,
  getGenerationAgeHours,
  isSnapshotStale,
  isEcosystemSupported,
  computeAdvisoriesChecksum,
  ingestGeneration,
  queryPackage,
  queryPackageWithProvenance,
  exportAdvisoriesByIds,
  exportActiveGenerationSnapshot
};

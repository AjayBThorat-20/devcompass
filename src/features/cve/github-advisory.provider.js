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
    syncedAt = new Date().toISOString(),
    expectedCount = null,
    rejectedCount = 0,
    filteredCount = 0,
    partialReasons = []
  } = options;

  const input = Array.isArray(rawRecords) ? rawRecords : [];
  const normalized = [];
  let localRejected = Number.isInteger(rejectedCount) ? rejectedCount : 0;
  const reasons = Array.isArray(partialReasons) ? [...partialReasons] : [];
  for (const raw of input) {
    try {
      normalized.push(normalizeOsvAdvisoryRecord(raw));
    } catch (err) {
      if (!options.allowPartial) throw err;
      localRejected++;
      if (reasons.length < 20) reasons.push(`Rejected invalid advisory record: ${err.message}`);
    }
  }
  const checksumSha256 = snapshotStore.computeAdvisoriesChecksum(normalized);
  const completenessStatus = localRejected > 0 || reasons.length > 0 ? 'partial' : 'complete';
  return snapshotStore.ingestGeneration({
    generationId,
    source,
    license: snapshotStore.DEFAULT_LICENSE,
    attribution: snapshotStore.DEFAULT_ATTRIBUTION,
    etag,
    commitSha,
    publishedAt,
    syncedAt,
    advisories: normalized,
    expectedCount: expectedCount !== null ? expectedCount : (normalized.length + localRejected + filteredCount),
    acceptedCount: normalized.length,
    rejectedCount: localRejected,
    filteredCount,
    checksumSha256,
    completenessStatus,
    partialReasons: reasons
  });
}

async function syncFromArchiveStream(stream, options = {}) {
  const records = [];
  const maxRecords = Number.isFinite(options.maxRecords) ? options.maxRecords : 250000;
  const maxEntryBytes = Number.isFinite(options.maxEntryBytes) ? options.maxEntryBytes : 2 * 1024 * 1024;
  let rejectedCount = 0;
  let filteredCount = 0;
  let oversizeCount = 0;
  let capExceededCount = 0;
  let strictError = null;
  const partialReasons = [];

  const tarWriter = createTarWritable({
    shouldCapture: (name, size) => {
      if (!name.endsWith('.json')) return false;
      const inScope = name.includes('/advisories/github-reviewed/')
        || name.includes('advisories/github-reviewed/')
        || options.includeUnreviewed === true;
      if (!inScope) {
        filteredCount++;
        return false;
      }
      if (size <= 0) {
        rejectedCount++;
        if (partialReasons.length < 20) partialReasons.push(`empty-entry:${name}`);
        return false;
      }
      if (size > maxEntryBytes) {
        oversizeCount++;
        rejectedCount++;
        if (partialReasons.length < 20) partialReasons.push(`oversize-entry:${name}(${size})`);
        return false;
      }
      return true;
    },
    onEntry: ({ name, buffer }) => {
      if (strictError) return;
      if (records.length >= maxRecords) {
        capExceededCount++;
        rejectedCount++;
        return;
      }
      try {
        const parsed = JSON.parse(buffer.toString('utf8'));
        if (parsed && parsed.id) {
          records.push(parsed);
        } else {
          rejectedCount++;
          if (partialReasons.length < 20) partialReasons.push(`missing-id:${name}`);
          if (options.strict) strictError = new Error(`Advisory ${name} missing required id`);
        }
      } catch (err) {
        rejectedCount++;
        if (partialReasons.length < 20) partialReasons.push(`malformed-json:${name}`);
        if (options.strict) strictError = new Error(`Malformed JSON advisory ${name}: ${err.message}`);
      }
    }
  });

  await pipeline(stream, tarWriter);
  if (strictError) throw strictError;
  if (oversizeCount > 0) partialReasons.push(`oversize-entries:${oversizeCount}`);
  if (capExceededCount > 0) partialReasons.push(`record-cap-exceeded:${capExceededCount}(max=${maxRecords})`);
  if (records.length === 0 && options.allowEmpty !== true) {
    throw new Error('Archive stream contained zero valid advisory records');
  }
  return ingestOsvRecords(records, {
    ...options,
    allowPartial: !options.strict,
    expectedCount: records.length + rejectedCount + filteredCount,
    rejectedCount,
    filteredCount,
    partialReasons
  });
}

const DEFAULT_MAX_ARCHIVE_BYTES = 512 * 1024 * 1024; // 512 MiB compressed archive safety cap

async function syncFromUrl({ url = GITHUB_ADVISORY_ARCHIVE_URL, headers = {}, timeout = 60000, maxArchiveBytes = DEFAULT_MAX_ARCHIVE_BYTES } = {}) {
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

  let receivedBytes = 0;
  const contentLength = Number.parseInt(response.headers?.['content-length'] || '', 10);
  if (Number.isFinite(contentLength) && contentLength > maxArchiveBytes) {
    if (typeof response.data?.destroy === 'function') response.data.destroy();
    throw new Error(`Advisory archive exceeds maxArchiveBytes (${contentLength} > ${maxArchiveBytes})`);
  }
  if (response.data && typeof response.data.on === 'function') {
    response.data.on('data', chunk => {
      receivedBytes += chunk.length;
      if (receivedBytes > maxArchiveBytes) {
        response.data.destroy(new Error(`Advisory archive stream exceeded maxArchiveBytes (${maxArchiveBytes})`));
      }
    });
  }

  const generation = await syncFromArchiveStream(response.data, {
    etag: response.headers?.etag || null,
    commitSha: response.headers?.['x-github-commit'] || null
  });
  return { status: 'updated', generation };
}

function resolveAdvisoryCapability({ offline = false, maxAgeHours = 72 } = {}) {
  const gen = snapshotStore.getActiveGeneration();
  if (!gen) {
    return {
      mode: offline ? 'missing' : 'network-fallback',
      hasLocalSnapshot: false,
      stale: true,
      generationId: null,
      checksumSha256: null,
      completenessStatus: null,
      partialReasons: [],
      syncedAt: null,
      ageHours: null,
      advisoryCount: 0,
      supportedEcosystems: [...snapshotStore.SUPPORTED_ECOSYSTEMS],
      canScanOffline: false,
      enrichmentAvailable: !offline
    };
  }
  const ageHours = snapshotStore.getGenerationAgeHours(gen);
  const stale = ageHours === null || ageHours > maxAgeHours;
  const isPartial = gen.completeness_status === 'partial';
  return {
    mode: stale ? 'stale-local' : 'fresh-local',
    hasLocalSnapshot: true,
    stale,
    isPartial,
    generationId: gen.id,
    checksumSha256: gen.checksum_sha256 || null,
    completenessStatus: gen.completeness_status || 'complete',
    partialReasons: gen.partial_reasons || [],
    syncedAt: gen.synced_at || null,
    ageHours: ageHours !== null ? Number(ageHours.toFixed(2)) : null,
    advisoryCount: gen.advisory_count || 0,
    expectedCount: gen.expected_count ?? gen.advisory_count ?? 0,
    acceptedCount: gen.accepted_count ?? gen.advisory_count ?? 0,
    rejectedCount: gen.rejected_count ?? 0,
    filteredCount: gen.filtered_count ?? 0,
    supportedEcosystems: [...snapshotStore.SUPPORTED_ECOSYSTEMS],
    canScanOffline: true,
    enrichmentAvailable: !offline
  };
}

function hasReadySnapshot({ maxAgeHours = 72 } = {}) {
  const cap = resolveAdvisoryCapability({ maxAgeHours });
  return cap.hasLocalSnapshot && !cap.stale && !cap.isPartial;
}

function queryPackage(name, version, ecosystem = 'npm', options = {}) {
  const { matches, provenance } = snapshotStore.queryPackageWithProvenance(ecosystem, name, version, options);
  if (matches === null) {
    return { package: name, version, vulnerabilities: [], snapshotMissing: true, source: 'GitHubAdvisoryDB', provenance };
  }
  return { package: name, version, vulnerabilities: matches, source: 'GitHubAdvisoryDB', provenance };
}

function batchQuery(packages, ecosystem = 'npm', options = {}) {
  const gen = snapshotStore.getActiveGeneration();
  const maxAgeHours = Number.isFinite(options.maxAgeHours) ? options.maxAgeHours : 72;
  if (!gen) {
    const errRes = packages.map(pkg => ({
      package: pkg.name,
      version: pkg.version,
      ecosystem: pkg.ecosystem || ecosystem,
      vulnerabilities: [],
      error: 'No active GitHub Advisory Database snapshot indexed locally',
      provenance: {
        provider: 'GitHubAdvisoryDB',
        ecosystem: pkg.ecosystem || ecosystem,
        generationId: null,
        stale: true,
        supportedEcosystem: snapshotStore.isEcosystemSupported(pkg.ecosystem || ecosystem),
        unsupportedRangeTypes: [],
        errors: ['No active GitHub Advisory Database snapshot indexed locally']
      }
    }));
    return errRes;
  }

  const unsupportedRanges = [];
  const unsupportedEcosystems = [];
  const results = packages.map(pkg => {
    const eco = pkg.ecosystem || ecosystem;
    const { matches, provenance } = snapshotStore.queryPackageWithProvenance(eco, pkg.name, pkg.version, { maxAgeHours });
    if (!provenance.supportedEcosystem) unsupportedEcosystems.push(eco);
    if (provenance.unsupportedRangeTypes?.length) unsupportedRanges.push(...provenance.unsupportedRangeTypes);
    return {
      package: pkg.name,
      version: pkg.version,
      ecosystem: eco,
      vulnerabilities: matches || [],
      source: 'GitHubAdvisoryDB',
      provenance,
      ...(!provenance.supportedEcosystem ? { error: `Unsupported ecosystem "${eco}" in local advisory DB` } : {}),
      ...(provenance.unsupportedRangeTypes?.length ? { unsupportedRangeTypes: provenance.unsupportedRangeTypes } : {})
    };
  });

  const ageHours = snapshotStore.getGenerationAgeHours(gen);
  Object.defineProperty(results, 'provenance', {
    value: {
      provider: 'GitHubAdvisoryDB',
      generationId: gen.id,
      checksumSha256: gen.checksum_sha256 || null,
      completenessStatus: gen.completeness_status || 'complete',
      syncedAt: gen.synced_at || null,
      ageHours: ageHours !== null ? Number(ageHours.toFixed(2)) : null,
      stale: ageHours === null || ageHours > maxAgeHours,
      unsupportedEcosystems: Array.from(new Set(unsupportedEcosystems)),
      unsupportedRangeTypes: Array.from(new Set(unsupportedRanges))
    },
    enumerable: false
  });
  return results;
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
  resolveAdvisoryCapability,
  hasReadySnapshot,
  queryPackage,
  batchQuery,
  compareWithNpmAudit,
  getStatus
};

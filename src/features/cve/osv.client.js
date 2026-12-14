// src/features/cve/osv.client.js

const httpClient = require('../../shared/utils/http-client');
const chalk = require('chalk');
const pLimit = require('p-limit');
const logger = require('../../shared/utils/logger').default;

const OSV_API = 'https://api.osv.dev/v1';
const hydrateLimit = pLimit(10);
const MAX_HYDRATE_IDS = 300;
// /querybatch takes every package in one POST. That was fine while only
// direct dependencies were queried (tens of packages), but AR-01 feeds the
// whole lockfile tree through here — hundreds to thousands — and one
// oversized request that times out fails *every* package in it at once.
// Chunked so a single slow/rejected chunk only costs that chunk.
const BATCH_CHUNK_SIZE = 200;
const batchLimit = pLimit(4);

class OSVClient {
  async queryPackage(packageName, version, ecosystem = 'npm') {
    try {
      const response = await httpClient.post(`${OSV_API}/query`, {
        package: { name: packageName, ecosystem },
        version
      }, { timeout: 10000, headers: { 'Content-Type': 'application/json' } });

      const vulns = (response.data.vulns || []).map(v => this.parseVulnerability(v));
      return { package: packageName, version, vulnerabilities: vulns, source: 'OSV' };
    } catch (error) {
      logger.debug(chalk.red(`❌ OSV error for ${packageName}:`), error.message);
      return { package: packageName, version, vulnerabilities: [], error: error.message };
    }
  }

  // OSV's /querybatch intentionally returns only {id, modified} per finding —
  // no severity, CVSS, summary, or affected/fixed-version data — to keep
  // batch responses small. Every vulnerability found through the main
  // `analyze` scan (which exclusively uses this batch path) used to be parsed
  // straight from that minimal stub, so severity/CVSS/summary/fix-version
  // were never real: extractSeverity's default ('MEDIUM'), extractCVSSScore's
  // default (null -> 0), and "No summary available" for literally every
  // finding. Each unique id now gets hydrated via GET /v1/vulns/{id} (OSV's
  // documented pattern for batch responses) before parsing.
  async _queryBatchChunk(packages, ecosystem) {
    try {
      const queries = packages.map(pkg => ({
        package: { name: pkg.name, ecosystem: pkg.ecosystem || ecosystem },
        version: pkg.version
      }));
      const response = await httpClient.post(`${OSV_API}/querybatch`, { queries }, {
        timeout: 30000,
        headers: { 'Content-Type': 'application/json' }
      });

      const results = response.data?.results;
      if (!Array.isArray(results)) {
        throw new Error('Unexpected OSV batch response shape');
      }

      return packages.map((pkg, index) => ({
        package: pkg.name,
        version: pkg.version,
        ecosystem: pkg.ecosystem || ecosystem,
        vulns: (results[index]?.vulns || [])
      }));
    } catch (error) {
      logger.debug(chalk.red('❌ OSV batch query failed:'), error.message);
      return packages.map(pkg => ({
        package: pkg.name,
        version: pkg.version,
        ecosystem: pkg.ecosystem || ecosystem,
        vulns: [],
        error: error.message
      }));
    }
  }

  async batchQuery(packages, ecosystem = 'npm') {
    if (!Array.isArray(packages) || packages.length === 0) return [];

    // Split into chunks for /querybatch POSTs so one failing chunk doesn't
    // take the whole scan down, then hydrate the union of unique advisory IDs
    // once at the top level so MAX_HYDRATE_IDS applies globally without
    // duplicate GET /vulns/{id} requests across chunks.
    const chunks = [];
    for (let i = 0; i < packages.length; i += BATCH_CHUNK_SIZE) {
      chunks.push(packages.slice(i, i + BATCH_CHUNK_SIZE));
    }
    const rawChunks = await Promise.all(
      chunks.map(chunk => batchLimit(() => this._queryBatchChunk(chunk, ecosystem)))
    );
    const rawResults = rawChunks.flat();

    const allIds = new Set();
    rawResults.forEach(r => (r.vulns || []).forEach(v => v.id && allIds.add(v.id)));
    const hydrationTruncated = allIds.size > MAX_HYDRATE_IDS;
    const idsToHydrate = Array.from(allIds).slice(0, MAX_HYDRATE_IDS);
    const detailsById = idsToHydrate.length > 0
      ? await this.hydrateVulnDetails(idsToHydrate)
      : new Map();

    if (hydrationTruncated) {
      logger.debug(`OSV detail hydration capped at ${idsToHydrate.length} of ${allIds.size} advisories`);
    }

    const results = rawResults.map(r => (r.error
      ? { package: r.package, version: r.version, ecosystem: r.ecosystem, vulnerabilities: [], error: r.error }
      : {
        package: r.package,
        version: r.version,
        ecosystem: r.ecosystem,
        vulnerabilities: r.vulns.map(v => this.parseVulnerability(detailsById.get(v.id) || v)),
        source: 'OSV'
      }));
    if (hydrationTruncated) {
      results.hydrationTruncated = true;
      results.totalAdvisories = allIds.size;
      results.hydratedAdvisories = idsToHydrate.length;
    }
    return results;
  }

  async hydrateVulnDetails(ids) {
    const details = new Map();
    await Promise.all(ids.map(id => hydrateLimit(async () => {
      try {
        const response = await httpClient.get(`${OSV_API}/vulns/${encodeURIComponent(id)}`, { timeout: 10000 });
        details.set(id, response.data);
      } catch (error) {
        logger.debug(chalk.red(`❌ OSV detail fetch failed for ${id}:`), error.message);
      }
    })));
    return details;
  }

  parseVulnerability(vuln) {
    let summary = 'No summary available';
    if (vuln.summary && vuln.summary.trim()) summary = vuln.summary.substring(0, 150);
    else if (vuln.details && vuln.details.trim()) summary = vuln.details.split('\n')[0].substring(0, 150);

    return {
      id: vuln.id || 'UNKNOWN',
      severity: this.extractSeverity(vuln),
      cvssScore: this.extractCVSSScore(vuln),
      summary,
      details: vuln.details || '',
      references: vuln.references || [],
      aliases: vuln.aliases || [],
      affected: vuln.affected || [],
      vulnerableImports: this.extractVulnerableImports(vuln),
      fixedVersions: this.extractFixedVersions(vuln)
    };
  }

  extractVulnerableImports(vuln) {
    const symbols = new Set();
    const paths = new Set();
    for (const affected of vuln.affected || []) {
      const imports = affected?.ecosystem_specific?.imports;
      if (Array.isArray(imports)) {
        for (const imp of imports) {
          if (imp?.path && typeof imp.path === 'string') paths.add(imp.path);
          if (Array.isArray(imp?.symbols)) {
            imp.symbols.forEach(s => { if (s && typeof s === 'string') symbols.add(s); });
          }
        }
      }
      const ecoFuncs = affected?.ecosystem_specific?.functions || affected?.database_specific?.functions;
      if (Array.isArray(ecoFuncs)) {
        ecoFuncs.forEach(fn => { if (fn && typeof fn === 'string') symbols.add(fn); });
      }
    }
    const dbFuncs = vuln.database_specific?.functions;
    if (Array.isArray(dbFuncs)) {
      dbFuncs.forEach(fn => { if (fn && typeof fn === 'string') symbols.add(fn); });
    }
    return {
      symbols: Array.from(symbols),
      paths: Array.from(paths)
    };
  }

  extractFixedVersions(vuln) {
    const fixed = new Set();
    for (const affected of vuln.affected || []) {
      for (const range of affected.ranges || []) {
        for (const event of range.events || []) {
          if (event.fixed) fixed.add(event.fixed);
        }
      }
    }
    return Array.from(fixed);
  }

  extractSeverity(vuln) {
    const mapSeverityLabel = (raw) => {
      if (!raw || typeof raw !== 'string') return null;
      const s = raw.trim().toUpperCase();
      if (s === 'MODERATE' || s === 'MEDIUM') return 'MEDIUM';
      if (s === 'IMPORTANT' || s === 'HIGH') return 'HIGH';
      if (s === 'CRITICAL') return 'CRITICAL';
      if (s === 'NEGLIGIBLE' || s === 'UNIMPORTANT' || s === 'LOW') return 'LOW';
      return ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'].includes(s) ? s : null;
    };

    const topLabel = mapSeverityLabel(vuln.database_specific?.severity || vuln.ecosystem_specific?.severity);
    if (topLabel) return topLabel;

    const cvssScore = this.computeCVSSFromVuln(vuln);
    if (cvssScore !== null) return this.severityFromScore(cvssScore);

    const affectedLabel = mapSeverityLabel(vuln.affected?.[0]?.database_specific?.severity || vuln.affected?.[0]?.ecosystem_specific?.severity);
    if (affectedLabel) return affectedLabel;
    return 'MEDIUM';
  }

  extractCVSSScore(vuln) {
    return this.computeCVSSFromVuln(vuln);
  }

  severityFromScore(score) {
    if (score >= 9.0) return 'CRITICAL';
    if (score >= 7.0) return 'HIGH';
    if (score >= 4.0) return 'MEDIUM';
    return 'LOW';
  }

  // OSV reports CVSS_V3 severity as either a bare numeric base score, or a full
  // vector string (e.g. "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H") with no
  // score in it at all. Naively regex-matching a number out of the vector string
  // used to grab the CVSS *spec version* ("3.1") instead of the actual score, so
  // vector strings are now computed via the real CVSS v3.1 base-score formula.
  // CVSS_V4 vectors use a different (macro-vector table) formula we don't
  // implement, so those are left unscored rather than misreported.
  computeCVSSFromVuln(vuln) {
    if (!vuln.severity || !Array.isArray(vuln.severity)) return null;
    // Prefer CVSS v3 (which we score accurately) over CVSS v4 even if a CVSS_V4
    // entry appears earlier in the severity array.
    const v3Entries = vuln.severity.filter(s => s.type === 'CVSS_V3' && s.score !== undefined && s.score !== null && s.score !== '');
    const candidates = v3Entries.length > 0
      ? v3Entries
      : vuln.severity.filter(s => s.type === 'CVSS_V4' && s.score !== undefined && s.score !== null && s.score !== '');

    for (const cvss of candidates) {
      const scoreStr = String(cvss.score);
      if (scoreStr.startsWith('CVSS:3')) {
        const metrics = this.parseCVSSv3Vector(scoreStr);
        if (metrics) return this.computeCVSSv3Score(metrics);
        continue;
      }
      if (scoreStr.startsWith('CVSS:')) continue; // CVSS v4+ vector, not scorable here

      const numericScore = parseFloat(scoreStr);
      if (!isNaN(numericScore)) return numericScore;
    }
    return null;
  }

  parseCVSSv3Vector(vectorString) {
    const parts = vectorString.split('/');
    const metrics = {};
    for (let i = 1; i < parts.length; i++) {
      const [key, value] = parts[i].split(':');
      if (key && value) metrics[key] = value;
    }
    const required = ['AV', 'AC', 'PR', 'UI', 'S', 'C', 'I', 'A'];
    if (required.some(k => !metrics[k])) return null;
    return metrics;
  }

  // Reference implementation: https://www.first.org/cvss/v3.1/specification-document#7-3-CVSS-v3-1-Equations
  computeCVSSv3Score(metrics) {
    const AV = { N: 0.85, A: 0.62, L: 0.55, P: 0.2 }[metrics.AV];
    const AC = { L: 0.77, H: 0.44 }[metrics.AC];
    const UI = { N: 0.85, R: 0.62 }[metrics.UI];
    const scope = metrics.S;
    const PR = (scope === 'C'
      ? { N: 0.85, L: 0.68, H: 0.5 }
      : { N: 0.85, L: 0.62, H: 0.27 })[metrics.PR];
    const C = { H: 0.56, L: 0.22, N: 0 }[metrics.C];
    const I = { H: 0.56, L: 0.22, N: 0 }[metrics.I];
    const A = { H: 0.56, L: 0.22, N: 0 }[metrics.A];

    if ([AV, AC, UI, PR, C, I, A].some(v => v === undefined) || (scope !== 'U' && scope !== 'C')) return null;

    const iss = 1 - ((1 - C) * (1 - I) * (1 - A));
    const impact = scope === 'U'
      ? 6.42 * iss
      : 7.52 * (iss - 0.029) - 3.25 * Math.pow(iss - 0.02, 15);
    if (impact <= 0) return 0;

    const exploitability = 8.22 * AV * AC * PR * UI;
    const raw = scope === 'U' ? (impact + exploitability) : 1.08 * (impact + exploitability);
    return this.roundUp1(Math.min(raw, 10));
  }

  roundUp1(value) {
    const intVal = Math.round(value * 100000);
    return intVal % 10000 === 0 ? intVal / 100000 : (Math.floor(intVal / 10000) + 1) / 10;
  }
}

module.exports = new OSVClient();
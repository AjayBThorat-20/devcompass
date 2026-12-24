// src/features/cve/range-matcher.js
//
// Ecosystem-aware OSV & GitHub Advisory Database version matcher:
// - Handles SEMVER (`npm`, `crates.io`, `Go`, `Pub`, `RubyGems`, `NuGet`)
// - Handles ECOSYSTEM comparators (`PyPI` PEP 440 segments, `Maven`, Alpine/Debian/RPM EVR)
// - Handles ordered OSV `ranges[].events` (`introduced`, `fixed`, `last_affected`, `limit`)
// - Handles GitHub `database_specific.last_known_affected_version_range` (`<= x`, `< x`, `>= x, < y`, `= x`)
// - Tracks withdrawn advisories cleanly so retracted entries do not produce false positives.

const semver = require('semver');
const SemverValidator = require('../../shared/utils/semver-validator');

function isAdvisoryWithdrawn(advisory) {
  return Boolean(advisory && (advisory.withdrawn || advisory.withdrawn_at));
}

function normalizePackageNameForEcosystem(name, ecosystem = 'npm') {
  const raw = String(name || '').trim();
  const eco = String(ecosystem || '').toLowerCase();
  if (!raw) return '';
  if (eco === 'pypi') {
    return raw.toLowerCase().replace(/[-_.]+/g, '-');
  }
  if (eco === 'npm' || eco === 'crates.io' || eco === 'rubygems' || eco === 'nuget') {
    return raw.toLowerCase();
  }
  if (eco === 'maven') {
    return raw.toLowerCase();
  }
  return raw;
}

function normalizeGoVersion(v) {
  return String(v || '').trim().replace(/^v/, '');
}

function parsePep440Parts(ver) {
  const clean = String(ver || '').trim().toLowerCase().replace(/^[=v]+/, '').split('+')[0];
  const m = clean.match(/^(?:(\d+)!)?(\d+(?:\.\d+)*)(?:[-_.]?(a|alpha|b|beta|rc|c|pre|preview|dev|post)[-_.]?(\d*))?$/i);
  if (!m) return null;
  const epoch = m[1] ? parseInt(m[1], 10) : 0;
  const release = m[2].split('.').map(n => parseInt(n, 10) || 0);
  const tagMap = { dev: -4, a: -3, alpha: -3, b: -2, beta: -2, c: -1, rc: -1, pre: -1, preview: -1, post: 1 };
  const preRank = m[3] ? (tagMap[m[3]] ?? 0) : 0;
  const preNum = m[4] ? parseInt(m[4], 10) : 0;
  return { epoch, release, preRank, preNum };
}

function compareSegmentArrays(a, b) {
  const maxLen = Math.max(a.length, b.length);
  for (let i = 0; i < maxLen; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

function tokenizeGenericVersion(ver) {
  return String(ver || '')
    .trim()
    .replace(/^v/, '')
    .split(/[.+~:-]+/)
    .filter(Boolean)
    .flatMap(part => {
      const chunks = [];
      const re = /(\d+|[a-zA-Z]+)/g;
      let match;
      while ((match = re.exec(part)) !== null) {
        chunks.push(/^\d+$/.test(match[1]) ? parseInt(match[1], 10) : match[1].toLowerCase());
      }
      return chunks.length > 0 ? chunks : [part.toLowerCase()];
    });
}

function compareGenericTokens(vA, vB) {
  const a = tokenizeGenericVersion(vA);
  const b = tokenizeGenericVersion(vB);
  const maxLen = Math.max(a.length, b.length);
  for (let i = 0; i < maxLen; i++) {
    const x = a[i];
    const y = b[i];
    if (x === undefined && y === undefined) return 0;
    if (x === undefined) return typeof y === 'number' && y === 0 ? 0 : -1;
    if (y === undefined) return typeof x === 'number' && x === 0 ? 0 : 1;
    if (typeof x === 'number' && typeof y === 'number') {
      if (x !== y) return x < y ? -1 : 1;
    } else {
      const sx = String(x);
      const sy = String(y);
      if (sx !== sy) return sx < sy ? -1 : 1;
    }
  }
  return 0;
}

function compareEcosystemVersions(a, b, ecosystem = 'npm', rangeType = 'SEMVER') {
  const eco = String(ecosystem || '').toLowerCase();
  const strA = String(a || '').trim();
  const strB = String(b || '').trim();
  if (strA === strB) return 0;
  if (strB === '0') return 1;
  if (strA === '0') return -1;

  if (eco === 'pypi') {
    const pA = parsePep440Parts(strA);
    const pB = parsePep440Parts(strB);
    if (pA && pB) {
      if (pA.epoch !== pB.epoch) return pA.epoch < pB.epoch ? -1 : 1;
      const relCmp = compareSegmentArrays(pA.release, pB.release);
      if (relCmp !== 0) return relCmp;
      if (pA.preRank !== pB.preRank) return pA.preRank < pB.preRank ? -1 : 1;
      if (pA.preNum !== pB.preNum) return pA.preNum < pB.preNum ? -1 : 1;
      return 0;
    }
  }

  const candA = eco === 'go' ? normalizeGoVersion(strA) : strA;
  const candB = eco === 'go' ? normalizeGoVersion(strB) : strB;

  if (rangeType === 'SEMVER' || eco === 'npm' || eco === 'go' || eco === 'crates.io') {
    const parsedA = SemverValidator.parsePreservingPrerelease(candA);
    const parsedB = SemverValidator.parsePreservingPrerelease(candB);
    if (parsedA && parsedB) {
      return semver.compare(parsedA, parsedB);
    }
  }

  return compareGenericTokens(candA, candB);
}

function getEventVersionAndOrder(ev) {
  if (!ev || typeof ev !== 'object') return null;
  if (ev.introduced !== undefined) return { kind: 'introduced', version: ev.introduced, order: 0 };
  if (ev.fixed !== undefined) return { kind: 'fixed', version: ev.fixed, order: 1 };
  if (ev.last_affected !== undefined) return { kind: 'last_affected', version: ev.last_affected, order: 2 };
  if (ev.limit !== undefined && ev.limit !== '*') return { kind: 'limit', version: ev.limit, order: 3 };
  return null;
}

function matchesRangeEvents(version, range, ecosystem = 'npm') {
  if (!range || !Array.isArray(range.events) || range.events.length === 0) {
    return { matched: false, fixedVersions: [] };
  }
  const rangeType = range.type || 'SEMVER';
  if (!['SEMVER', 'ECOSYSTEM', 'PYPI'].includes(rangeType)) {
    return { matched: false, unsupportedRangeType: rangeType, fixedVersions: [] };
  }

  const normalizedEvents = range.events
    .map(getEventVersionAndOrder)
    .filter(Boolean)
    .sort((a, b) => {
      if (a.version === '0' && b.version !== '0') return -1;
      if (b.version === '0' && a.version !== '0') return 1;
      const cmp = compareEcosystemVersions(a.version, b.version, ecosystem, rangeType);
      return cmp !== 0 ? cmp : a.order - b.order;
    });

  const fixedVersions = normalizedEvents.filter(e => e.kind === 'fixed').map(e => e.version);
  let active = false;

  for (const ev of normalizedEvents) {
    const cmp = ev.version === '0'
      ? 1
      : compareEcosystemVersions(version, ev.version, ecosystem, rangeType);

    if (ev.kind === 'introduced') {
      if (cmp < 0) break;
      active = true;
    } else if (ev.kind === 'fixed' || ev.kind === 'limit') {
      if (cmp < 0) break;
      active = false;
    } else if (ev.kind === 'last_affected') {
      if (cmp <= 0) break;
      active = false;
    }
  }

  return { matched: active, fixedVersions };
}

function matchesRangeClause(version, clause, ecosystem = 'npm') {
  if (!clause || typeof clause !== 'string') return false;
  const parts = clause.includes(',')
    ? clause.split(',').map(p => p.trim()).filter(Boolean)
    : clause.trim().split(/(?<=\S)\s+(?=(?:<=|>=|<|>|==|=))/).map(p => p.trim()).filter(Boolean);
  if (parts.length === 0) return false;
  const defaultRangeType = ['npm', 'go', 'crates.io'].includes(String(ecosystem || '').toLowerCase()) ? 'SEMVER' : 'ECOSYSTEM';

  for (const part of parts) {
    const m = part.match(/^(<=|>=|<|>|==|=)\s*(.+)$/);
    if (!m && !/^[v=\d]/.test(part)) {
      return { matched: false, unsupportedClause: clause };
    }
    const op = m ? (m[1] === '==' ? '=' : m[1]) : '=';
    const target = (m ? m[2] : part).trim();
    const cmp = compareEcosystemVersions(version, target, ecosystem, defaultRangeType);
    if (op === '<' && !(cmp < 0)) return false;
    if (op === '<=' && !(cmp <= 0)) return false;
    if (op === '>' && !(cmp > 0)) return false;
    if (op === '>=' && !(cmp >= 0)) return false;
    if (op === '=' && cmp !== 0) return false;
  }
  return true;
}

function extractFixedVersions(ranges = []) {
  const fixed = [];
  for (const r of ranges || []) {
    for (const ev of r?.events || []) {
      if (ev?.fixed && !fixed.includes(ev.fixed)) fixed.push(ev.fixed);
    }
  }
  return fixed;
}

function evaluateAffectedEntry({ version, affected, advisory = null, ecosystem = 'npm' }) {
  if (advisory && isAdvisoryWithdrawn(advisory)) {
    return { matched: false, withdrawn: true, fixedVersions: [], unsupportedRangeTypes: [] };
  }
  if (!version || !affected) return { matched: false, fixedVersions: [], unsupportedRangeTypes: [] };

  const targetEco = affected.ecosystem || affected.package?.ecosystem || ecosystem;
  const ranges = Array.isArray(affected.ranges) ? affected.ranges : [];
  const fixedVersions = extractFixedVersions(ranges);
  const unsupportedRangeTypes = [];

  if (Array.isArray(affected.versions) && affected.versions.includes(version)) {
    return { matched: true, matchedBy: 'explicit-version', fixedVersions, unsupportedRangeTypes };
  }

  for (const range of ranges) {
    const evalRes = matchesRangeEvents(version, range, targetEco);
    if (evalRes.unsupportedRangeType) {
      unsupportedRangeTypes.push(evalRes.unsupportedRangeType);
    }
    if (evalRes.matched) {
      return { matched: true, matchedBy: 'range', fixedVersions, unsupportedRangeTypes };
    }
  }

  const lastKnownRange = affected.lastKnownAffected
    || affected.database_specific?.last_known_affected_version_range
    || null;
  if (lastKnownRange) {
    const clauseRes = matchesRangeClause(version, lastKnownRange, targetEco);
    if (clauseRes && typeof clauseRes === 'object' && clauseRes.unsupportedClause) {
      unsupportedRangeTypes.push(`clause:${clauseRes.unsupportedClause}`);
    } else if (clauseRes === true) {
      return { matched: true, matchedBy: 'last_known_affected_version_range', fixedVersions, unsupportedRangeTypes };
    }
  }

  return { matched: false, fixedVersions, unsupportedRangeTypes };
}

module.exports = {
  isAdvisoryWithdrawn,
  normalizePackageNameForEcosystem,
  compareEcosystemVersions,
  matchesRangeEvents,
  matchesRangeClause,
  extractFixedVersions,
  evaluateAffectedEntry
};

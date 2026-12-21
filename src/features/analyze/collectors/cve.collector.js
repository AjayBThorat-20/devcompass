// src/features/analyze/collectors/cve.collector.js

const vulnerabilityChecker = require('../../cve/vulnerability-checker');
const semver = require('semver');
const { normalizeSeverity, getSeverityWeight } = require('../../../core/utils/severity');
const SemverValidator = require('../../../shared/utils/semver-validator');
const logger = require('../../../shared/utils/logger').default;

// Picks the version a package needs to move to in order to resolve a
// vulnerability: the nearest "fixed" version above what's installed, or (if
// every known fix is already below the installed version, which shouldn't
// normally happen but guards against bad data) the lowest known fix.
function resolveNearestFix(fixedVersions, installedVersion) {
  if (!Array.isArray(fixedVersions) || fixedVersions.length === 0) return null;
  const candidates = fixedVersions
    .map(v => SemverValidator.parsePreservingPrerelease(typeof v === 'string' ? v : String(v || '')))
    .filter(Boolean);
  if (candidates.length === 0) return null;
  const installed = SemverValidator.parsePreservingPrerelease(
    typeof installedVersion === 'string' ? installedVersion : String(installedVersion || '')
  );
  const above = installed ? candidates.filter(c => semver.gt(c, installed)) : candidates;
  const pool = above.length > 0 ? above : candidates;
  pool.sort(semver.compare);
  return pool[0].version;
}

async function collectCVEData(projectPath, packageJson = null, graph = null, { useCache = true, targetPackages = null, offline = false } = {}) {
  try {
    // AR-01: with a lockfile graph, this checks every installed
    // name@version in the tree, not just the direct dependencies.
    const result = await vulnerabilityChecker.checkProject(projectPath, packageJson, { graph, useCache, targetPackages, offline });
    const rawVulns = result.vulnerabilities || [];

    const issues = rawVulns.length === 0 ? [] : collapsePerPackage(rawVulns);

    // Attached as extra properties on the array (not a shape change) so the
    // Promise.allSettled destructuring in analyze/index.js keeps treating this
    // as a plain issues array — index.js reads .incomplete to warn the user
    // and note it in the JSON metadata instead of reporting a false clean scan.
    if (result.incomplete) {
      issues.incomplete = true;
      issues.incompleteReason = result.error || 'CVE scan could not complete';
    }
    if (result.provenance) issues.provenance = result.provenance;
    if (result.enrichmentStatus) issues.enrichmentStatus = result.enrichmentStatus;

    return issues;
  } catch (error) {
    logger.debug('CVE collection failed:', error.message);
    const issues = [];
    issues.incomplete = true;
    issues.incompleteReason = error.message;
    return issues;
  }
}

function collapsePerPackage(vulns) {
  const byPackage = new Map();

  for (const vuln of vulns) {
    const pkgName = vuln.package || vuln.name;
    if (!pkgName) continue;

    const severity = normalizeSeverity(vuln.severity);
    const rank = getSeverityWeight(severity);
    const installedVersion = vuln.packageVersion || vuln.version;
    const key = `${pkgName}@${installedVersion || 'unknown'}`;
    const cvss = vuln.cvssScore || vuln.cvss || 0;
    const vulnFixVersion = resolveNearestFix(vuln.fixedVersions, installedVersion);
    const vulnSymbols = Array.isArray(vuln.vulnerableImports?.symbols) ? vuln.vulnerableImports.symbols : [];
    const vulnPaths = Array.isArray(vuln.vulnerableImports?.paths) ? vuln.vulnerableImports.paths : [];

    if (!byPackage.has(key)) {
      byPackage.set(key, {
        package: pkgName,
        version: installedVersion,
        severity,
        rank,
        cvss,
        summary: vuln.summary || vuln.title || 'Security vulnerability',
        ids: [vuln.id].filter(Boolean),
        source: vuln.source || 'OSV',
        fixVersion: vulnFixVersion,
        // FT-05: true if *any* merged advisory is KEV-listed; the highest
        // EPSS score among them, since that's the real exploitation risk
        // this package carries.
        knownExploited: !!vuln.knownExploited,
        epssScore: typeof vuln.epssScore === 'number' ? vuln.epssScore : null,
        vulnerableSymbols: [...vulnSymbols],
        vulnerablePaths: [...vulnPaths]
      });
      continue;
    }

    const existing = byPackage.get(key);
    if (vuln.id) existing.ids.push(vuln.id);
    if (vuln.knownExploited) existing.knownExploited = true;
    vulnSymbols.forEach(s => { if (!existing.vulnerableSymbols.includes(s)) existing.vulnerableSymbols.push(s); });
    vulnPaths.forEach(p => { if (!existing.vulnerablePaths.includes(p)) existing.vulnerablePaths.push(p); });
    if (typeof vuln.epssScore === 'number' && (existing.epssScore === null || vuln.epssScore > existing.epssScore)) {
      existing.epssScore = vuln.epssScore;
    }

    // A package needs to move to the highest fix version across all of its
    // vulnerabilities to actually resolve every one of them.
    if (vulnFixVersion) {
      const nextParsed = SemverValidator.parsePreservingPrerelease(vulnFixVersion);
      const currParsed = existing.fixVersion ? SemverValidator.parsePreservingPrerelease(existing.fixVersion) : null;
      if (!currParsed || (nextParsed && semver.gt(nextParsed, currParsed))) {
        existing.fixVersion = vulnFixVersion;
      }
    }

    if (rank > existing.rank) {
      existing.severity = severity;
      existing.rank = rank;
      existing.cvss = cvss || existing.cvss;
      existing.summary = vuln.summary || vuln.title || existing.summary;
    } else if (rank === existing.rank && cvss > existing.cvss) {
      // Among equal-severity vulnerabilities for the same package, surface the
      // worst (highest-CVSS) one rather than whichever was encountered first.
      existing.cvss = cvss;
      existing.summary = vuln.summary || vuln.title || existing.summary;
    }
  }

  return Array.from(byPackage.values()).map(entry => ({
    package: entry.package,
    version: entry.version,
    severity: entry.severity,
    score: entry.cvss,
    summary: entry.ids.length > 1 ? `${entry.summary} (${entry.ids.length} advisories)` : entry.summary,
    risk: entry.ids.slice(0, 5).join(', ') + (entry.ids.length > 5 ? `, +${entry.ids.length - 5} more` : ''),
    source: entry.source,
    id: entry.ids[0],
    // AR-03: every merged advisory id, not just the first (id, kept for
    // backward compatibility with anything reading .id directly).
    advisoryIds: entry.ids,
    advisoryCount: entry.ids.length,
    fixVersion: entry.fixVersion,
    knownExploited: entry.knownExploited,
    epssScore: entry.epssScore,
    ...(entry.vulnerableSymbols.length > 0 ? { vulnerableSymbols: entry.vulnerableSymbols } : {}),
    ...(entry.vulnerablePaths.length > 0 ? { vulnerablePaths: entry.vulnerablePaths } : {})
  }));
}

module.exports = { collectCVEData, collapsePerPackage };
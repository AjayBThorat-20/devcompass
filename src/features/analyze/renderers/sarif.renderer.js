// src/features/analyze/renderers/sarif.renderer.js
//
// FT-03: SARIF 2.1.0 output puts findings in GitHub's Security tab and on
// pull requests (`devcompass analyze --format sarif > devcompass.sarif`,
// then upload with github/codeql-action/upload-sarif).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { version } = require('../../../../package.json');

// Keyed by the base rule id (before any "/subtype", e.g. "outdated/major" ->
// "outdated") — AR-03's Issue model computes issue.ruleId for every real
// finding; this is just the SARIF-facing display text for each one.
const RULE_DESCRIPTIONS = {
  vuln: { name: 'Vulnerable dependency', text: 'A dependency has a known vulnerability.' },
  typosquat: { name: 'Possible typosquat', text: 'A dependency name is suspiciously close to a popular package.' },
  'suspicious-script': { name: 'Suspicious install script', text: 'A dependency lifecycle script contains high-risk shell, download, or obfuscated execution patterns.' },
  'malicious-source': { name: 'Malicious package source pattern', text: 'Package source files contain backdoor, credential exfiltration, C2 webhook, or obfuscated execution patterns.' },
  'provenance-downgrade': { name: 'Provenance attestation downgrade', text: 'The installed/latest release lacks npm provenance attestations despite prior signed versions.' },
  'provenance-mismatch': { name: 'Cryptographic provenance verification failed', text: 'DSSE attestation signature, tarball digest, or attested source repository failed verification.' },
  'hallucinated-package': { name: 'Missing or hallucinated package (404)', text: 'Declared package returned 404 on npm — potential AI hallucination / slopsquatting target.' },
  'dependency-confusion': { name: 'Dependency confusion risk', text: 'Internal-looking package name resolves publicly or is unclaimed without provenance.' },
  'compound-risk': { name: 'Correlated supply-chain risk', text: 'Multiple correlated malicious release signals (new package, no repository/provenance, install hooks, anomalies) detected.' },
  'unpinned-source': { name: 'Unencrypted or unauthenticated dependency source', text: 'A dependency uses unencrypted http:// or unauthenticated git:// transport.' },
  'maintainer-transfer': { name: 'Recent maintainer/publisher change', text: 'A recent package release was published by a new npm user without prior release history.' },
  'tarball-size-jump': { name: 'Unusual package unpacked size jump', text: 'The latest release unpacked size grew sharply compared to the previous release.' },
  'supply-chain': { name: 'Supply-chain risk', text: 'A dependency exhibited an unexpected registry supply-chain signal.' },
  license: { name: 'License risk', text: 'A dependency uses a license flagged as risky.' },
  quality: { name: 'Package quality', text: 'A dependency is deprecated, abandoned or stale.' },
  outdated: { name: 'Outdated dependency', text: 'A dependency has a newer version available.' },
  unused: { name: 'Unused dependency', text: 'A dependency looks unused (heuristic — verify before removing).' },
  'unused-file': { name: 'Unused source file', text: 'A source file is unreachable from project entrypoints.' },
  'unused-export': { name: 'Unused module export', text: 'An exported symbol is not imported anywhere in the project.' },
  'unused-function': { name: 'Unused internal function', text: 'An unexported function or class is never referenced outside its own body.' },
  'unused-type': { name: 'Unused TypeScript type', text: 'An exported TypeScript type, interface, or enum is not referenced.' },
  'unlisted-dependency': { name: 'Unlisted dependency import', text: 'A source file imports a third-party package omitted from package.json.' },
  'unresolved-import': { name: 'Unresolved import path', text: 'A module import specifier could not be resolved to any file or package.' },
  'unused-enum-member': { name: 'Unused TypeScript enum member', text: 'An exported TypeScript enum member is never referenced.' },
  'duplicate-export': { name: 'Duplicate module export', text: 'A binding is exported multiple times under different names.' }
};

const SEVERITY_TO_LEVEL = { CRITICAL: 'error', HIGH: 'error', MEDIUM: 'warning', LOW: 'note' };
const SEVERITY_RANK = { LOW: 1, MEDIUM: 2, HIGH: 3, CRITICAL: 4 };
const SEVERITY_TO_SECURITY_SCORE = { CRITICAL: 9.5, HIGH: 7.5, MEDIUM: 5.0, LOW: 2.0 };
const LOCKFILE_CANDIDATES = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'];

function ruleFor(issue) {
  // Prefer the finding model's own ruleId (AR-03); fall back to a
  // type-derived guess for callers that pass plain, older-shaped objects.
  let id = issue.ruleId;
  if (!id) {
    if (issue.type === 'security') id = issue.source === 'Typosquat' ? 'typosquat' : 'vuln';
    else id = issue.type || 'other';
  }
  const description = RULE_DESCRIPTIONS[id] || RULE_DESCRIPTIONS[id.split('/')[0]] || { name: id, text: 'DevCompass finding.' };
  return { id, name: description.name, text: description.text };
}

function securityScoreForIssue(issue) {
  if (issue.type === 'security' && typeof issue.score === 'number' && issue.score > 0 && issue.score <= 10) {
    return issue.score;
  }
  return SEVERITY_TO_SECURITY_SCORE[issue.severity] ?? 5.0;
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function readLinesIfExists(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  } catch {
    return null;
  }
}

function findPackageJsonLine(lines, packageName) {
  if (!lines) return null;
  const escaped = escapeRegExp(packageName);
  const depSectionPattern = /^\s*"(?:dependencies|devDependencies|optionalDependencies|peerDependencies|overrides)"\s*:\s*\{/;
  const keyPattern = new RegExp(`^\\s*"${escaped}"\\s*:`);
  let inDepSection = false;
  let depth = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!inDepSection) {
      if (depSectionPattern.test(line)) {
        inDepSection = true;
        depth = (line.match(/\{/g) || []).length - (line.match(/\}/g) || []).length;
        if (depth <= 0) inDepSection = false;
      }
      continue;
    }

    if (keyPattern.test(line)) return i + 1;
    depth += (line.match(/\{/g) || []).length - (line.match(/\}/g) || []).length;
    if (depth <= 0) inDepSection = false;
  }
  return null;
}

function findLockfileLine(lines, lockName, packageName, version) {
  if (!lines) return null;
  const escapedPkg = escapeRegExp(packageName);
  const escapedVer = version && version !== 'unknown' ? escapeRegExp(version) : null;

  if (lockName === 'package-lock.json') {
    const pathPattern = new RegExp(`"node_modules/${escapedPkg}"\\s*:`);
    const verPattern = escapedVer ? new RegExp(`"version"\\s*:\\s*"${escapedVer}"`) : null;
    let firstMatch = null;
    for (let i = 0; i < lines.length; i++) {
      if (!pathPattern.test(lines[i])) continue;
      if (!firstMatch) firstMatch = i + 1;
      if (!verPattern) return i + 1;
      for (let j = i + 1; j < Math.min(i + 8, lines.length); j++) {
        if (verPattern.test(lines[j])) return i + 1;
        if (lines[j].includes('}')) break;
      }
    }
    return firstMatch;
  }

  const exactIdPattern = escapedVer ? new RegExp(`(?:^|[\\s"'/,])${escapedPkg}@[^\\s"']*${escapedVer}(?=$|[\\s"':(),])`) : null;
  const namePattern = new RegExp(`(?:^|["'/\\s,])${escapedPkg}[@"':\\s]`);
  let fallback = null;
  for (let i = 0; i < lines.length; i++) {
    if (exactIdPattern && exactIdPattern.test(lines[i])) return i + 1;
    if (!fallback && namePattern.test(lines[i])) fallback = i + 1;
  }
  return fallback;
}

function createLocationResolver(projectPath) {
  const pkgLines = projectPath ? readLinesIfExists(path.join(projectPath, 'package.json')) : null;
  let lockFileName = 'package-lock.json';
  let lockLines = null;

  if (projectPath) {
    for (const candidate of LOCKFILE_CANDIDATES) {
      const candidatePath = path.join(projectPath, candidate);
      if (fs.existsSync(candidatePath)) {
        lockFileName = candidate;
        lockLines = candidate === 'bun.lockb' ? null : readLinesIfExists(candidatePath);
        break;
      }
    }
  }

  return (issue) => {
    if (issue.metadata?.file && issue.metadata?.kind !== 'dependency') {
      const uri = String(issue.metadata.file).replace(/\\/g, '/');
      if (Number.isFinite(issue.metadata.line)) {
        const region = { startLine: Math.max(1, issue.metadata.line) };
        if (Number.isFinite(issue.metadata.col)) region.startColumn = Math.max(1, issue.metadata.col);
        return { artifactLocation: { uri }, region };
      }
      return { artifactLocation: { uri } };
    }

    const name = issue.name || 'unknown';
    const version = issue.version || 'unknown';

    if (projectPath) {
      const lockLine = findLockfileLine(lockLines, lockFileName, name, version);
      // Direct manifest line takes priority for direct issues when present,
      // while nested/transitive findings resolve to the exact lockfile entry.
      const pkgLine = findPackageJsonLine(pkgLines, name);
      if (pkgLine && issue.metadata?.direct !== false) {
        return { artifactLocation: { uri: 'package.json' }, region: { startLine: pkgLine } };
      }
      if (lockLine) {
        return { artifactLocation: { uri: lockFileName }, region: { startLine: lockLine } };
      }
      if (pkgLine) {
        return { artifactLocation: { uri: 'package.json' }, region: { startLine: pkgLine } };
      }
    }

    return { artifactLocation: { uri: lockFileName } };
  };
}

function buildRules(issues) {
  const byId = new Map();
  issues.forEach(issue => {
    const rule = ruleFor(issue);
    const sev = issue.severity || 'MEDIUM';
    const score = securityScoreForIssue(issue);
    if (!byId.has(rule.id)) {
      byId.set(rule.id, {
        rule,
        maxRank: SEVERITY_RANK[sev] || 2,
        maxSeverity: sev,
        maxScore: score
      });
    } else {
      const entry = byId.get(rule.id);
      if ((SEVERITY_RANK[sev] || 0) > entry.maxRank) {
        entry.maxRank = SEVERITY_RANK[sev];
        entry.maxSeverity = sev;
      }
      if (score > entry.maxScore) entry.maxScore = score;
    }
  });

  return Array.from(byId.values()).map(({ rule, maxSeverity, maxScore }) => ({
    id: rule.id,
    name: rule.name,
    shortDescription: { text: rule.text },
    defaultConfiguration: { level: SEVERITY_TO_LEVEL[maxSeverity] || 'warning' },
    properties: {
      tags: rule.id === 'vuln' || rule.id === 'typosquat' || rule.id === 'suspicious-script' || rule.id === 'unpinned-source'
        ? ['security', 'dependencies']
        : ['dependencies'],
      'security-severity': maxScore.toFixed(1)
    }
  }));
}

function buildFingerprint(ruleId, issue, uri) {
  const advisories = Array.isArray(issue.advisoryIds) ? [...issue.advisoryIds].sort().join(',') : '';
  const sym = issue.metadata?.symbol || '';
  const line = Number.isFinite(issue.metadata?.line) ? `:${issue.metadata.line}` : '';
  const payload = `${ruleId}|${issue.name || 'unknown'}|${issue.version || 'unknown'}|${advisories}|${uri}${line}|${sym}`;
  return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 32);
}

function buildResult(issue, resolveLocation) {
  const rule = ruleFor(issue);
  const level = SEVERITY_TO_LEVEL[issue.severity] || 'warning';
  const targetLabel = issue.metadata?.file && issue.metadata?.kind !== 'dependency'
    ? (issue.metadata.file + (issue.metadata.symbol ? `#${issue.metadata.symbol}` : ''))
    : `${issue.name || 'unknown'}@${issue.version || 'unknown'}`;
  const physicalLocation = resolveLocation(issue);
  const uri = physicalLocation.artifactLocation.uri;
  const reach = issue.metadata?.reachability;
  const codeFlows = [];
  if (reach && Array.isArray(reach.evidence) && reach.evidence.length > 0) {
    const ev = reach.evidence[0];
    if (ev?.file) {
      const chainParts = Array.isArray(reach.callPaths?.[0]) ? reach.callPaths[0] : [];
      const threadLocations = [];
      for (const hop of chainParts) {
        if (typeof hop !== 'string' || !hop.includes('.') || hop === ev.file) {
          if (typeof hop === 'string' && hop !== ev.file && !hop.includes('node_modules')) {
            threadLocations.push({
              location: {
                physicalLocation: { artifactLocation: { uri: hop }, region: { startLine: 1 } },
                message: { text: `Entry / import edge: ${hop}` }
              }
            });
          }
          continue;
        }
        if (hop !== ev.file) {
          threadLocations.push({
            location: {
              physicalLocation: { artifactLocation: { uri: hop }, region: { startLine: 1 } },
              message: { text: `Imported via ${hop}` }
            }
          });
        }
      }
      threadLocations.push({
        location: {
          physicalLocation: {
            artifactLocation: { uri: ev.file },
            region: { startLine: Math.max(1, ev.line || 1), startColumn: Math.max(1, ev.col || 1) }
          },
          message: { text: ev.chain || `${issue.name}${ev.symbol ? `.${ev.symbol}` : ''} invoked` }
        }
      });
      codeFlows.push({ threadFlows: [{ locations: threadLocations }] });
    }
  }

  return {
    ruleId: rule.id,
    level,
    message: { text: `${targetLabel}: ${issue.message || rule.name}${issue.risk ? ` — ${issue.risk}` : ''}` },
    locations: [{ physicalLocation }],
    ...(codeFlows.length > 0 ? { codeFlows } : {}),
    partialFingerprints: {
      'primaryLocationLineHash/v1': buildFingerprint(rule.id, issue, uri)
    },
    properties: {
      severity: issue.severity,
      securitySeverity: securityScoreForIssue(issue).toFixed(1),
      type: issue.type,
      confidence: issue.confidence,
      safeFix: !!issue.safeFix,
      advisoryIds: issue.advisoryIds || [],
      knownExploited: !!issue.metadata?.knownExploited,
      epssScore: issue.metadata?.epssScore ?? null,
      direct: issue.metadata?.direct ?? null,
      devOnly: issue.metadata?.devOnly ?? null,
      via: issue.metadata?.via || [],
      ...(reach ? {
        reachabilityStatus: reach.status,
        reachable: reach.reachable,
        calledSymbols: reach.calledSymbols || [],
        vulnerableSymbols: reach.vulnerableSymbols || [],
        callPaths: (reach.callPaths || []).map(p => p.join(' -> '))
      } : {})
    }
  };
}

function renderSarifOutput(issues, metadata = {}, context = {}) {
  const resolveLocation = createLocationResolver(metadata?.projectPath || null);
  const ignoredFindings = context?.ignoredFindings || [];
  const ruleSourceIssues = ignoredFindings.length > 0
    ? [...issues, ...ignoredFindings.map(item => item.issue).filter(Boolean)]
    : issues;
  const activeResults = issues.map(issue => buildResult(issue, resolveLocation));
  const suppressedResults = ignoredFindings
    .filter(item => item?.issue && item?.entry)
    .map(({ issue, entry }) => ({
      ...buildResult(issue, resolveLocation),
      suppressions: [{ kind: 'external', justification: entry.reason }]
    }));

  const sarif = {
    version: '2.1.0',
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    runs: [{
      tool: {
        driver: {
          name: 'DevCompass',
          version,
          informationUri: 'https://devcompass.ajaythorat.com',
          rules: buildRules(ruleSourceIssues)
        }
      },
      results: [...activeResults, ...suppressedResults]
    }]
  };
  console.log(JSON.stringify(sarif, null, 2));
}

module.exports = { renderSarifOutput };

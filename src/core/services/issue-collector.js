// src/core/services/issue-collector.js

const semver = require('semver');
const { createIssue } = require('../models/issue.model');
const { getSeverityWeight } = require('../utils/severity');
const SemverValidator = require('../../shared/utils/semver-validator');

class IssueCollector {
  constructor() {
    this.pending = [];
  }

  addCVEIssues(cveData) {
    if (!Array.isArray(cveData)) return;
    cveData.forEach(vuln => {
      const advisoryId = vuln.id || vuln.cve;
      // Prefer a full list when the collector provides one; otherwise the
      // single advisory id this entry carries.
      const advisoryIds = Array.isArray(vuln.advisoryIds) && vuln.advisoryIds.length > 0
        ? vuln.advisoryIds
        : (advisoryId ? [advisoryId] : []);
      this.pending.push({
        name: vuln.package || vuln.name,
        version: vuln.version,
        type: 'security',
        severity: this.mapCVESeverity(vuln.severity),
        confidence: 'high',
        advisoryIds,
        score: vuln.cvss || vuln.score || 0,
        message: vuln.summary || vuln.title || 'Security vulnerability',
        risk: vuln.risk || vuln.description,
        fix: vuln.fixVersion ? `Update to ${vuln.fixVersion}` : 'Update to latest',
        safeFix: this.isSafeUpdate(vuln),
        source: vuln.source || 'CVE',
        metadata: {
          cve: advisoryId,
          cvss: vuln.cvss || vuln.score,
          references: vuln.references,
          knownExploited: !!vuln.knownExploited,
          epssScore: vuln.epssScore ?? null,
          ...(Array.isArray(vuln.vulnerableSymbols) && vuln.vulnerableSymbols.length > 0 ? { vulnerableSymbols: vuln.vulnerableSymbols } : {}),
          ...(Array.isArray(vuln.vulnerablePaths) && vuln.vulnerablePaths.length > 0 ? { vulnerablePaths: vuln.vulnerablePaths } : {})
        }
      });
    });
  }

  addLicenseIssues(licenseData) {
    if (!Array.isArray(licenseData)) return;
    licenseData.forEach(license => {
      if (license.riskLevel === 'low' || license.riskLevel === 'unknown') return;
      this.pending.push({
        name: license.package,
        version: license.version,
        type: 'license',
        severity: this.mapLicenseRisk(license.riskLevel),
        confidence: 'high',
        score: this.getLicenseScore(license.riskLevel),
        message: `${license.license} license`,
        risk: license.risk,
        fix: license.alternative ? `Replace with ${license.alternative.replacement}` : 'Review license',
        safeFix: !!license.alternative,
        source: 'License',
        metadata: { license: license.license, alternative: license.alternative }
      });
    });
  }

  addQualityIssues(qualityData) {
    if (!Array.isArray(qualityData)) return;
    qualityData.forEach(pkg => {
      if (pkg.status === 'healthy') return;
      this.pending.push({
        name: pkg.package,
        version: pkg.version,
        type: 'quality',
        severity: this.mapQualitySeverity(pkg.status),
        confidence: 'medium',
        score: 10 - (pkg.healthScore ?? 5),
        message: this.getQualityMessage(pkg.status),
        risk: pkg.deprecated ? 'Package is deprecated' : `Last updated ${pkg.ageMonths} months ago`,
        fix: pkg.alternative ? `Replace with ${pkg.alternative.replacement}` : 'Find alternative',
        safeFix: false,
        source: 'Quality',
        metadata: { status: pkg.status, lastUpdate: pkg.lastUpdate, ageMonths: pkg.ageMonths, alternative: pkg.alternative }
      });
    });
  }

  addSecurityIssues(securityData) {
    if (!securityData) return;
    const warnings = Array.isArray(securityData) ? securityData : (securityData.warnings || []);

    warnings.forEach(w => {
      if (w.type === 'typosquatting') {
        // Never "Replace with X": the match is a heuristic (name distance +
        // download counts), not a confirmed attack, and swapping in the
        // look-alike unreviewed is its own risk.
        this.pending.push({
          name: w.package,
          version: w.version,
          type: 'security',
          severity: 'HIGH',
          confidence: 'medium',
          score: 8,
          message: 'Possible typosquatting',
          risk: w.warning || w.description || `Similar to ${w.similarTo || w.correctPackage}`,
          fix: `Review before using — confirm this is the package you meant to install, not "${w.similarTo || w.correctPackage}"`,
          safeFix: false,
          source: 'Typosquat',
          metadata: { similarTo: w.similarTo || w.correctPackage, distance: w.distance }
        });
      } else if (w.type === 'vulnerability') {
        this.pending.push({
          name: w.package,
          version: w.version,
          type: 'security',
          severity: this.mapCVESeverity(w.severity),
          confidence: 'high',
          score: 7,
          message: w.description || 'Security vulnerability',
          risk: w.risk,
          fix: 'Run npm audit fix',
          safeFix: !!w.autoFixable,
          source: 'NpmAudit',
          metadata: { url: w.url, range: w.range }
        });
      } else if (w.type === 'suspicious-script') {
        this.pending.push({
          name: w.package,
          version: w.version,
          type: 'security',
          severity: this.mapCVESeverity(w.severity),
          confidence: 'medium',
          score: w.severity === 'critical' ? 9 : 7,
          message: w.description || 'Suspicious package install script',
          risk: w.risk,
          fix: w.fix || 'Inspect install script before running npm install',
          safeFix: false,
          source: 'ScriptScanner',
          metadata: { hook: w.hook, indicators: w.indicators || [], command: w.command }
        });
      } else if (w.type === 'unpinned-source') {
        this.pending.push({
          name: w.package,
          version: w.version,
          type: 'security',
          severity: this.mapCVESeverity(w.severity),
          confidence: 'high',
          score: 7.5,
          message: w.description || 'Unencrypted or unauthenticated dependency source',
          risk: w.risk,
          fix: w.fix || 'Use a pinned npm registry version or https:// tarball',
          safeFix: false,
          source: 'ManifestSource',
          metadata: { sourceUrl: w.version }
        });
      } else if (w.type === 'malicious-source') {
        this.pending.push({
          name: w.package,
          version: w.version,
          type: 'security',
          severity: this.mapCVESeverity(w.severity || 'high'),
          confidence: 'high',
          score: w.severity === 'critical' ? 9.5 : 8,
          message: w.description || 'Malicious code pattern detected in package source',
          risk: w.risk || 'Package source contains backdoor, credential theft, or obfuscated execution patterns',
          fix: w.fix || 'Audit package source files and remove immediately if unauthorized',
          safeFix: false,
          source: 'SourceScanner',
          metadata: {
            file: w.file,
            line: w.line,
            indicators: w.indicators || [],
            files: w.files || []
          }
        });
      } else if (w.type === 'hallucinated-package' || w.type === 'dependency-confusion') {
        this.pending.push({
          name: w.package,
          version: w.version || 'unknown',
          type: 'security',
          severity: this.mapCVESeverity(w.severity || 'high'),
          confidence: w.type === 'hallucinated-package' ? 'high' : 'medium',
          score: w.type === 'hallucinated-package' ? 9 : 7.5,
          message: w.description || w.reason || 'Potential hallucinated or dependency-confusion package',
          risk: w.risk || w.reason || 'Supply-chain namespace or slopsquatting risk',
          fix: w.fix || 'Verify package name and registry scope before installing',
          safeFix: false,
          source: 'Slopsquat',
          metadata: { signalType: w.type }
        });
      } else if (w.type === 'provenance-mismatch') {
        this.pending.push({
          name: w.package,
          version: w.version,
          type: 'security',
          severity: this.mapCVESeverity(w.severity || 'critical'),
          confidence: 'high',
          score: 9.5,
          message: w.description || 'Cryptographic provenance verification failed',
          risk: w.risk || 'Attestation signature, digest, or source repository does not match declared metadata',
          fix: w.fix || 'Do not install until maintainer verifies provenance attestation',
          safeFix: false,
          source: 'ProvenanceVerifier',
          metadata: { status: w.status }
        });
      } else if (w.type === 'maintainer-transfer' || w.type === 'tarball-size-jump' || w.type === 'provenance-downgrade' || w.type === 'compound-risk') {
        this.pending.push({
          name: w.package,
          version: w.version,
          type: 'security',
          severity: this.mapCVESeverity(w.severity),
          confidence: w.type === 'provenance-downgrade' || w.type === 'compound-risk' ? 'high' : 'medium',
          score: w.severity === 'high' || w.severity === 'critical' ? 7.5 : 5,
          message: w.description || w.message || 'Supply-chain anomaly detected',
          risk: w.risk,
          fix: w.fix || 'Review release diff before installing',
          safeFix: false,
          source: 'SupplyChain',
          metadata: {
            signalType: w.type,
            hasProvenance: !!w.hasProvenance,
            ...(w.publisher ? { publisher: w.publisher } : {}),
            ...(typeof w.sizeJumpRatio === 'number' ? { sizeJumpRatio: w.sizeJumpRatio } : {})
          }
        });
      }
    });
  }

  addOutdatedIssues(outdatedData) {
    if (!Array.isArray(outdatedData)) return;
    outdatedData.forEach(pkg => {
      this.pending.push({
        name: pkg.name,
        version: pkg.current,
        type: 'outdated',
        severity: this.mapOutdatedSeverity(pkg),
        confidence: 'high',
        score: this.getOutdatedScore(pkg),
        message: `Outdated: ${pkg.current} → ${pkg.latest}`,
        risk: this.getOutdatedRisk(pkg),
        fix: `Update to ${pkg.latest}`,
        safeFix: this.isSafeUpdate(pkg),
        source: 'NPM',
        metadata: { current: pkg.current, latest: pkg.latest, wanted: pkg.wanted, updateType: pkg.updateType }
      });
    });
  }

  addUnusedIssues(unusedData) {
    if (!Array.isArray(unusedData)) return;
    const isFallback = Boolean(unusedData.fallback);
    unusedData.forEach(pkg => {
      const name = typeof pkg === 'string' ? pkg : pkg.name;
      if (!name) return;
      this.pending.push({
        name,
        version: null,
        type: 'unused',
        severity: 'LOW',
        confidence: 'low',
        score: 2,
        message: isFallback ? 'Unused dependency (heuristic fallback scan)' : 'Unused dependency',
        risk: 'Package is not being used',
        fix: isFallback ? 'Verify framework or dynamic imports before removing' : 'Remove package',
        // Detection is a heuristic, so removal is never a safe fix — `fix`
        // only removes packages with --remove-unused.
        safeFix: false,
        source: 'Unused',
        metadata: { kind: 'dependency', heuristic: true, ...(isFallback ? { fallbackHeuristic: true } : {}) }
      });
    });
  }

  addUnusedCodeIssues(unusedCodeData) {
    if (!Array.isArray(unusedCodeData)) return;
    unusedCodeData.forEach(item => {
      if (!item || !item.name) return;
      this.pending.push({
        id: item.id,
        ruleId: item.ruleId || item.metadata?.signalType || 'unused-export',
        name: item.name,
        version: item.version || 'local',
        type: 'unused',
        severity: item.severity || 'LOW',
        confidence: item.confidence || 'medium',
        score: item.score || 2,
        message: item.message,
        risk: item.risk,
        fix: item.fix,
        safeFix: false,
        source: item.source || 'UnusedCode',
        metadata: item.metadata || {}
      });
    });
  }

  addContainerIssues(containerData) {
    const items = Array.isArray(containerData) ? containerData : containerData?.findings;
    if (!Array.isArray(items)) return;
    items.forEach(item => {
      if (!item || !item.name) return;
      this.pending.push({
        id: item.id,
        ruleId: item.ruleId || (item.source === 'OSPackageCVE' ? 'container-os-vuln' : 'container-root-user'),
        name: item.name,
        version: item.version || 'container',
        type: item.type || 'security',
        severity: item.severity || 'MEDIUM',
        confidence: item.confidence || 'high',
        advisoryIds: Array.isArray(item.advisoryIds) ? item.advisoryIds : [],
        score: typeof item.score === 'number' ? item.score : 5,
        message: item.message || 'Container security issue detected',
        risk: item.risk || 'Container configuration or OS package vulnerability',
        fix: item.fix || 'Review container configuration or rebuild base image',
        safeFix: false,
        source: item.source || 'ContainerDockerfile',
        metadata: { kind: 'container', ...(item.metadata || {}) }
      });
    });
  }

  addPolyglotIssues(polyglotData) {
    const items = Array.isArray(polyglotData) ? polyglotData : polyglotData?.findings;
    if (!Array.isArray(items)) return;
    items.forEach(item => {
      if (!item || !item.name) return;
      this.pending.push({
        id: item.id,
        ruleId: item.ruleId || 'polyglot-vuln',
        name: item.name,
        version: item.version || 'unknown',
        type: item.type || 'security',
        severity: item.severity || 'MEDIUM',
        confidence: item.confidence || 'high',
        advisoryIds: Array.isArray(item.advisoryIds) ? item.advisoryIds : [],
        score: typeof item.score === 'number' ? item.score : 5,
        message: item.message || 'Vulnerability detected',
        risk: item.risk || 'Known vulnerability in ecosystem dependency',
        fix: item.fix || 'Upgrade dependency to a patched version',
        safeFix: false,
        source: item.source || 'OSV',
        metadata: { kind: 'ecosystem', ...(item.metadata || {}) }
      });
    });
  }

  addEcosystemIssues(ecosystemData) {
    if (!Array.isArray(ecosystemData)) return;
    ecosystemData.forEach(alert => {
      this.pending.push({
        name: alert.package,
        version: null, // alert.affected is the vulnerable *range*, not the installed version
        // A vulnerability alert must merge with the CVE finding for the same
        // package (type 'security'), not be counted a second time as quality.
        type: alert.type === 'vulnerability' ? 'security' : 'quality',
        severity: this.mapCVESeverity(alert.severity),
        confidence: 'medium',
        score: 6,
        message: alert.title || 'Known package issue',
        risk: alert.title,
        // Only prefix "Update to" when alert.fix is an actual version — it can
        // also be free text like "Consider alternatives if maintenance has
        // stopped", which "Update to" in front of turns into nonsense.
        fix: alert.fix && semver.valid(alert.fix) ? `Update to ${alert.fix}` : (alert.fix || 'Review manually'),
        safeFix: !!(alert.fix && semver.valid(alert.fix)),
        source: alert.source || 'Ecosystem',
        metadata: { type: alert.type, affectedRange: alert.affected }
      });
    });
  }

  addPredictiveIssues(predictiveData) {
    if (!Array.isArray(predictiveData)) return;
    predictiveData.forEach(warning => {
      this.pending.push({
        name: warning.package,
        version: null,
        type: 'quality',
        severity: this.mapCVESeverity(warning.severity),
        confidence: 'low',
        score: 3,
        message: warning.title || 'Predictive warning',
        risk: warning.description,
        fix: warning.recommendation || 'Monitor for stability',
        safeFix: false,
        source: 'Predictive',
        metadata: { repoUrl: warning.data?.repoUrl, trend: warning.data?.trend }
      });
    });
  }

  getAll() {
    return this.mergeByPackage(this.pending).map(entry => createIssue(entry));
  }

  getByType(type) {
    return this.getAll().filter(issue => issue.type === type);
  }

  getBySeverity(severity) {
    return this.getAll().filter(issue => issue.severity === severity);
  }

  mergeByPackage(entries) {
    const groups = new Map();

    for (const entry of entries) {
      if (!entry || !entry.name) continue;

      const key = entry.metadata?.kind === 'container'
        ? (entry.metadata?.ecosystem
          ? `container-os:${entry.metadata.ecosystem}:${entry.name}`
          : `container-cfg:${entry.id || `${entry.ruleId}:${entry.name}:${entry.version}`}`)
        : (entry.metadata?.kind === 'ecosystem'
          ? `polyglot:${entry.metadata?.ecosystem || entry.metadata?.lang || 'eco'}:${entry.name}`
          : entry.name);
      if (!groups.has(key)) {
        groups.set(key, { canonicalName: entry.name, entries: [] });
      }
      groups.get(key).entries.push(entry);
    }

    const merged = [];

    for (const { canonicalName, entries: group } of groups.values()) {
      if (group.length === 1) {
        merged.push(this.finalizeEntry(group[0]));
        continue;
      }

      const groupResults = this.mergeGroup(canonicalName, group);
      for (const result of groupResults) {
        merged.push(result);
      }
    }

    return merged;
  }

  mergeGroup(name, group) {
    // When multiple distinct installed versions of the same package exist
    // (e.g. direct qs@6.11.0 alongside nested qs@6.5.2), keep each version
    // separate instead of collapsing both into one version. Unversioned entries
    // (such as npm audit / ecosystem alerts) attach to the matching/primary group.
    const distinctVersions = [...new Set(
      group.map(e => e.version).filter(v => v && v !== 'unknown' && v !== '*')
    )];
    if (distinctVersions.length > 1) {
      const primaryVersion = this.installedVersions?.[name] && distinctVersions.includes(this.installedVersions[name])
        ? this.installedVersions[name]
        : distinctVersions[0];
      const byVersion = new Map(distinctVersions.map(v => [v, []]));
      for (const entry of group) {
        const ver = entry.version && entry.version !== 'unknown' && entry.version !== '*' ? entry.version : primaryVersion;
        if (!byVersion.has(ver)) byVersion.set(ver, []);
        byVersion.get(ver).push(entry);
      }
      const multiResults = [];
      for (const subGroup of byVersion.values()) {
        for (const result of this.mergeSingleVersionGroup(name, subGroup)) {
          multiResults.push(result);
        }
      }
      return multiResults;
    }

    return this.mergeSingleVersionGroup(name, group);
  }

  mergeSingleVersionGroup(name, group) {
    const resolvedVersion = this.resolveVersion(group);

    const byType = new Map();
    const NON_CVE_SECURITY_SOURCES = new Set(['Typosquat', 'ScriptScanner', 'SourceScanner', 'ProvenanceVerifier', 'Slopsquat', 'ManifestSource', 'SupplyChain']);
    for (const entry of group) {
      let bucket;
      if (entry.metadata?.kind === 'container') {
        bucket = entry.metadata?.ecosystem
          ? `container-os:${entry.metadata.ecosystem}`
          : `container-cfg:${entry.ruleId || 'container'}:${entry.id || entry.metadata?.line || entry.version}`;
      } else if (entry.metadata?.kind === 'ecosystem') {
        bucket = `polyglot:${entry.metadata?.ecosystem || 'eco'}:${entry.ruleId || 'polyglot-vuln'}`;
      } else if (entry.type === 'security' && NON_CVE_SECURITY_SOURCES.has(entry.source)) {
        bucket = `security:${entry.source}${entry.metadata?.signalType ? `:${entry.metadata.signalType}` : ''}`;
      } else if (entry.type === 'unused' && entry.source === 'UnusedCode') {
        bucket = `unused-code:${entry.ruleId || 'unused'}:${entry.id || entry.metadata?.file || entry.name}`;
      } else {
        bucket = entry.type;
      }
      if (!byType.has(bucket)) byType.set(bucket, []);
      byType.get(bucket).push(entry);
    }

    const results = [];

    for (const [bucket, entries] of byType.entries()) {
      if (entries.length === 1) {
        results.push(this.finalizeEntry({ ...entries[0], version: entries[0].version || resolvedVersion }));
      } else if (bucket === 'security') {
        results.push(this.mergeSecurityEntries(name, resolvedVersion, entries));
      } else {
        results.push(this.mergeDuplicateEntries(name, resolvedVersion, entries));
      }
    }

    return results;
  }

  mergeSecurityEntries(name, version, entries) {
    let best = entries[0];
    let bestRank = getSeverityWeight(best.severity);
    const sources = new Set();
    const fixes = new Set();
    // Every advisory id survives the merge, not just the first one — a
    // package can have several distinct GHSA/CVE advisories merged into one
    // finding.
    const advisoryIds = new Set();

    for (const entry of entries) {
      if (entry.source) sources.add(entry.source);
      if (entry.fix) fixes.add(entry.fix);
      (entry.advisoryIds || []).forEach(id => advisoryIds.add(id));
      if (entry.metadata?.cve) advisoryIds.add(entry.metadata.cve);

      const rank = getSeverityWeight(entry.severity);
      if (rank > bestRank) {
        best = entry;
        bestRank = rank;
      }
    }

    const fixList = Array.from(fixes);
    const preferredFix = fixList.find(f => f.toLowerCase().startsWith('update to') && f.toLowerCase() !== 'update to latest')
      || fixList.find(f => f.toLowerCase().startsWith('replace with'))
      || best.fix
      || 'Run npm audit fix';

    const sourceList = Array.from(sources);
    const advisoryIdList = Array.from(advisoryIds);
    const isGenericVulnMsg = (msg) => !msg || /^Security vulnerability(?:\s+detected)?$/i.test(msg.trim()) || msg === 'No summary available';
    const cveEntryWithScore = entries.find(e => e.metadata && e.metadata.cve && typeof e.score === 'number' && e.score > 0);
    const cveEntryAny = cveEntryWithScore || entries.find(e => e.metadata && e.metadata.cve);
    const descriptiveEntry = [
      cveEntryAny,
      best,
      ...entries
    ].find(e => e && !isGenericVulnMsg(e.message));
    const message = descriptiveEntry
      ? descriptiveEntry.message
      : (entries.length > 1
        ? `Security vulnerability detected (confirmed by ${sourceList.join(' + ')})`
        : (best.message || 'Security vulnerability detected'));

    // `best` picks which entry decides severity, but when a CVE-sourced entry
    // ties (or loses) on severity rank against e.g. an npm-audit entry, `best`
    // could end up being the npm-audit one — which carries a flat placeholder
    // score (7) and no CVSS metadata, silently discarding the real computed
    // CVSS score/advisory data. Surface the CVE entry's metadata whenever one
    // exists, and prefer a real computed CVSS score when available.
    let risk = best.risk || `${best.severity} security vulnerability`;
    if (advisoryIdList.length > 1) {
      risk += ` (${advisoryIdList.length} advisories: ${advisoryIdList.slice(0, 5).join(', ')}${advisoryIdList.length > 5 ? ', ...' : ''})`;
    }

    const mergedMetadata = { ...(cveEntryAny ? cveEntryAny.metadata : (best.metadata || {})) };
    const mergedSymbols = new Set(Array.isArray(mergedMetadata.vulnerableSymbols) ? mergedMetadata.vulnerableSymbols : []);
    const mergedPaths = new Set(Array.isArray(mergedMetadata.vulnerablePaths) ? mergedMetadata.vulnerablePaths : []);
    entries.forEach(e => {
      (e.metadata?.vulnerableSymbols || []).forEach(s => mergedSymbols.add(s));
      (e.metadata?.vulnerablePaths || []).forEach(p => mergedPaths.add(p));
    });
    if (mergedSymbols.size > 0) mergedMetadata.vulnerableSymbols = Array.from(mergedSymbols);
    if (mergedPaths.size > 0) mergedMetadata.vulnerablePaths = Array.from(mergedPaths);

    return this.finalizeEntry({
      name,
      version,
      type: 'security',
      severity: best.severity,
      confidence: this.highestConfidence(entries),
      advisoryIds: advisoryIdList,
      score: cveEntryWithScore ? cveEntryWithScore.score : best.score,
      message,
      risk,
      fix: preferredFix,
      // Judged on the fix actually chosen. A source's own safeFix describes
      // *its* fix — npm audit's "fixable" means `npm audit fix` can resolve
      // it, not that the version picked here (e.g. axios 0.21 -> 0.33) is
      // non-breaking.
      safeFix: this.isSafeUpdate({ version, fixVersion: extractUpdateFixVersion(preferredFix) }),
      source: sourceList.join('+') || 'Security',
      metadata: mergedMetadata
    });
  }

  mergeDuplicateEntries(name, version, entries) {
    let best = entries[0];
    let bestRank = getSeverityWeight(best.severity);
    const sources = new Set();

    for (const entry of entries) {
      if (entry.source) sources.add(entry.source);
      const rank = getSeverityWeight(entry.severity);
      if (rank > bestRank) {
        best = entry;
        bestRank = rank;
      }
    }

    return this.finalizeEntry({
      ...best,
      name,
      version,
      confidence: this.highestConfidence(entries),
      source: Array.from(sources).join('+') || best.source
    });
  }

  // The merged finding is at least as trustworthy as its most-trustworthy
  // contributing source — a heuristic entry merged with a confirmed one
  // shouldn't drag the confirmed one's confidence down.
  highestConfidence(entries) {
    const rank = { high: 3, medium: 2, low: 1 };
    let best = null;
    for (const entry of entries) {
      if ((rank[entry.confidence] || 0) > (rank[best] || 0)) best = entry.confidence;
    }
    return best || 'medium';
  }

  resolveVersion(group) {
    for (const entry of group) {
      if (entry.version && entry.version !== 'unknown' && entry.version !== '*') {
        return entry.version;
      }
    }
    return 'unknown';
  }

  // name -> installed version (from node_modules), used when a collector
  // didn't report one (npm audit findings, typosquat/unused checks, ...).
  setInstalledVersions(map) {
    this.installedVersions = map || {};
  }

  getPendingNames() {
    return [...new Set(this.pending.filter(e => e && e.name).map(e => e.name))];
  }

  finalizeEntry(entry) {
    const known = entry.version && entry.version !== 'unknown' && entry.version !== '*';
    return {
      ...entry,
      version: known ? entry.version : (this.installedVersions?.[entry.name] || 'unknown')
    };
  }

  mapCVESeverity(severity) {
    if (!severity) return 'MEDIUM';
    const s = severity.toLowerCase();
    if (s === 'critical') return 'CRITICAL';
    if (s === 'high') return 'HIGH';
    if (s === 'medium' || s === 'moderate') return 'MEDIUM';
    return 'LOW';
  }

  mapLicenseRisk(risk) {
    if (risk === 'critical') return 'CRITICAL';
    if (risk === 'high') return 'HIGH';
    return 'MEDIUM';
  }

  getLicenseScore(risk) {
    return risk === 'critical' ? 9 : risk === 'high' ? 7 : 5;
  }

  mapQualitySeverity(status) {
    if (status === 'deprecated' || status === 'abandoned') return 'HIGH';
    if (status === 'stale') return 'MEDIUM';
    return 'LOW';
  }

  getQualityMessage(status) {
    return { deprecated: 'Package is deprecated', abandoned: 'Package is abandoned', stale: 'Package is stale' }[status] || 'Quality issue';
  }

  mapOutdatedSeverity(pkg) {
    if (!pkg.current || !pkg.latest) return 'LOW';
    const currVer = semver.coerce(String(pkg.current));
    const latestVer = semver.coerce(String(pkg.latest));
    if (!currVer || !latestVer) return 'LOW';
    const updateType = pkg.updateType || SemverValidator.getUpdateType(currVer.version, latestVer.version);
    if (updateType === 'major') {
      return (semver.major(latestVer) > semver.major(currVer) + 1) ? 'HIGH' : 'MEDIUM';
    }
    return 'LOW';
  }

  getOutdatedScore(pkg) {
    const s = this.mapOutdatedSeverity(pkg);
    return s === 'HIGH' ? 7 : s === 'MEDIUM' ? 5 : 3;
  }

  getOutdatedRisk(pkg) {
    const currVer = semver.coerce(String(pkg.current || '0'));
    const latestVer = semver.coerce(String(pkg.latest || '0'));
    if (!currVer || !latestVer) return 'Version comparison unavailable';
    const updateType = pkg.updateType || SemverValidator.getUpdateType(currVer.version, latestVer.version);
    if (updateType === 'major') {
      return semver.major(latestVer) > semver.major(currVer)
        ? `Major version behind (${semver.major(currVer)} → ${semver.major(latestVer)})`
        : `Breaking 0.x update (${currVer.version} → ${latestVer.version})`;
    }
    return 'Minor or patch updates available';
  }

  // Safe only within the caret range: same major for 1.x and up, but the
  // same minor for 0.x, where a minor bump is a breaking change.
  isSafeUpdate(pkg) {
    const current = SemverValidator.parsePreservingPrerelease(pkg.current || pkg.version);
    const target = SemverValidator.parsePreservingPrerelease(pkg.fixVersion || pkg.latest);
    if (!current || !target) return false;
    return semver.satisfies(target, `^${current.version}`);
  }
}

function extractUpdateFixVersion(fixText) {
  if (typeof fixText !== 'string') return null;
  const match = fixText.match(/^Update to\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)/i);
  return match ? match[1] : null;
}

function createIssueCollector() {
  return new IssueCollector();
}

module.exports = { IssueCollector, createIssueCollector };
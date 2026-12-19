// src/features/security/supply-chain.analyzer.js

const dynamicSecurity = require('../quality/dynamic-security.service');
const registryClient = require('../../shared/services/registry-client');
const githubAdvisoryProvider = require('../cve/github-advisory.provider');
const { scanInstallScripts, scanManifestSources, scanRegistrySignals } = require('./script-scanner');
const { scanPackageSources } = require('./source-scanner');
const { detectDependencyConfusionRisk } = require('./slopsquatting.detector');
const { getLocalWorkspaceNames } = require('../../core/graph/workspaces');
const logger = require('../../shared/utils/logger').default;

const TRUSTED_PACKAGES = new Set([
  'react', 'react-dom', 'next', 'vue', 'nuxt', 'express', 'pg', 'mongoose',
  'axios', 'lodash', 'chalk', 'dotenv', 'typescript', 'webpack', 'vite',
  'jest', 'eslint', 'nodemon', 'rxjs', 'redux', 'socket.io'
]);

// npm audit's `via` mixes advisory objects (with a real `.title`) and plain
// package-name strings (the dependency chain that pulled it in).
function describeVulnerability(via) {
  if (!Array.isArray(via)) return 'Security vulnerability detected';
  const titles = via.filter(v => v && typeof v === 'object' && v.title).map(v => v.title);
  if (titles.length > 0) return titles.join('; ');
  const names = via.filter(v => typeof v === 'string');
  return names.length > 0 ? names.join(', ') : 'Security vulnerability detected';
}

// npm audit's fixAvailable is true, false, or { name, version, isSemVerMajor }.
// Only a fix that stays within the current major version is non-breaking.
function isNonBreakingFix(fixAvailable) {
  if (fixAvailable === true) return true;
  return typeof fixAvailable === 'object' && fixAvailable !== null && fixAvailable.isSemVerMajor === false;
}

function collectLocalSupplyChainWarnings(projectPath, dependencies = {}, packageJson = null, graph = null) {
  const manifestSourceWarnings = scanManifestSources(packageJson || { dependencies });
  const installScriptWarnings = scanInstallScripts(projectPath, graph, dependencies);
  const { findings: sourceFindings } = scanPackageSources(projectPath, graph, dependencies);
  return [...manifestSourceWarnings, ...installScriptWarnings, ...sourceFindings];
}

async function analyzeSupplyChain(projectPath, dependencies = {}, options = {}) {
  const packages = Object.keys(dependencies || {});
  const { graph = null, packageJson = null, useCache = true, registryData = null, includeLocal = true } = options;
  const localWarnings = includeLocal
    ? collectLocalSupplyChainWarnings(projectPath, dependencies, packageJson, graph)
    : [];
  const installScriptWarnings = localWarnings.filter(w => w.type === 'suspicious-script');
  const manifestSourceWarnings = localWarnings.filter(w => w.type === 'unpinned-source');
  const maliciousSourceWarnings = localWarnings.filter(w => w.type === 'malicious-source');
  const emptyResult = {
    warnings: localWarnings,
    total: localWarnings.length,
    summary: {
      typosquatting: 0,
      vulnerabilities: 0,
      suspiciousScripts: installScriptWarnings.length,
      unpinnedSources: manifestSourceWarnings.length,
      maliciousSources: maliciousSourceWarnings.length,
      maintainerTransfers: 0,
      sizeJumps: 0,
      provenanceDowngrades: 0,
      hallucinatedPackages: 0,
      provenanceDeclared: 0
    }
  };

  if (packages.length === 0) return emptyResult;

  try {
    const warnings = [...localWarnings];
    let provenanceDeclared = 0;
    const localWorkspaceNames = Array.isArray(options.localWorkspaceNames)
      ? options.localWorkspaceNames
      : getLocalWorkspaceNames(projectPath, packageJson);

    let pkgRegistryMap = registryData;
    let registryFetchError = null;
    if (!pkgRegistryMap) {
      try {
        pkgRegistryMap = await registryClient.fetchBatch(packages, useCache);
      } catch (err) {
        logger.debug('[supply-chain] Registry supply-chain check skipped:', err.message);
        registryFetchError = err.message || 'Registry lookup failed';
        pkgRegistryMap = new Map();
      }
    }

    if (pkgRegistryMap instanceof Map && pkgRegistryMap.size > 0) {
      for (const [pkgName, pkgMeta] of pkgRegistryMap.entries()) {
        const sc = pkgMeta?.supplyChain;
        if (sc?.hasProvenance) provenanceDeclared++;
        const confusion = detectDependencyConfusionRisk(pkgName, {
          existsOnRegistry: true,
          declaredRepoUrl: sc?.repositoryUrl || null,
          hasProvenance: !!sc?.hasProvenance,
          localWorkspaceNames
        });
        if (confusion) warnings.push(confusion);
      }
      warnings.push(...scanRegistrySignals(pkgRegistryMap));
    }

    for (const pkg of packages) {
      if (typeof registryClient.wasNotFound === 'function' && registryClient.wasNotFound(pkg)) {
        const notFoundConfusion = detectDependencyConfusionRisk(pkg, {
          existsOnRegistry: false,
          localWorkspaceNames
        });
        if (notFoundConfusion) warnings.push(notFoundConfusion);
        warnings.push({
          package: pkg,
          type: 'hallucinated-package',
          severity: 'critical',
          description: `Declared dependency "${pkg}" does not exist on the npm registry (404) — possible LLM hallucination / slopsquatting target`,
          risk: 'Non-existent packages can be claimed by attackers or fail builds unpredictably',
          fix: `Verify spelling or remove "${pkg}" from package.json`
        });
      }
    }

    // A one-character name match is only reported when npm's download
    // counts back it up (see checkTyposquattingRisk). Install scripts are
    // listed separately, as information, from the dependency graph — having
    // one isn't a vulnerability (esbuild, sharp and many others do).
    const candidates = packages.filter(pkg => !TRUSTED_PACKAGES.has(pkg));
    const typosquatResults = (await Promise.all(candidates.map(pkg => dynamicSecurity.checkTyposquattingRisk(pkg)))).filter(Boolean);
    const unverified = typosquatResults.filter(t => t.unverified).map(t => t.package);
    typosquatResults.filter(t => !t.unverified).forEach(typosquat => {
      warnings.push({
        package: typosquat.package,
        type: 'typosquatting',
        severity: 'high',
        description: typosquat.warning,
        correctPackage: typosquat.similarTo,
        distance: typosquat.distance,
        reason: `Package name is ${typosquat.distance} character(s) different from "${typosquat.similarTo}", which has ${typosquat.popularDownloads.toLocaleString('en-US')} downloads a month vs ${typosquat.downloads.toLocaleString('en-US')} for this package`,
        risk: 'Possible typosquatting attack',
        action: 'review',
        autoFixable: false
      });
    });

    let auditResult = { vulnerabilities: [], summary: { total: 0 } };
    const canUseDirectAdvisoryDb = (options.preferDirectAdvisoryDb ?? (process.env.DEVCOMPASS_USE_ADVISORY_DB === '1' || githubAdvisoryProvider.hasReadySnapshot()))
      && !options.useNpmAudit;

    if (canUseDirectAdvisoryDb) {
      const targetList = [];
      const seenPkgIds = new Set();
      if (graph && !graph.incomplete && graph.nodes instanceof Map) {
        for (const node of graph.nodes.values()) {
          if (!node?.name || !node?.version) continue;
          const k = `${node.name}@${node.version}`;
          if (seenPkgIds.has(k)) continue;
          seenPkgIds.add(k);
          targetList.push({ name: node.name, version: node.version, ecosystem: 'npm' });
        }
      } else {
        for (const [depName, depVer] of Object.entries(dependencies || {})) {
          const cleaned = String(depVer || '').replace(/^[^0-9]*/, '');
          if (cleaned) targetList.push({ name: depName, version: cleaned, ecosystem: 'npm' });
        }
      }
      const directBatch = githubAdvisoryProvider.batchQuery(targetList, 'npm');
      const directVulns = [];
      for (const entry of directBatch) {
        for (const v of entry.vulnerabilities || []) {
          directVulns.push({
            package: entry.package,
            version: entry.version,
            severity: String(v.severity || 'MEDIUM').toLowerCase(),
            via: [{ title: v.summary || v.id }],
            fixAvailable: Array.isArray(v.fixedVersions) && v.fixedVersions.length > 0 ? { version: v.fixedVersions[0], isSemVerMajor: false } : false,
            source: 'GitHubAdvisoryDB',
            advisoryId: v.id
          });
        }
      }
      auditResult = {
        vulnerabilities: directVulns,
        source: 'GitHubAdvisoryDB',
        summary: {
          total: directVulns.length,
          critical: directVulns.filter(v => v.severity === 'critical').length,
          high: directVulns.filter(v => v.severity === 'high').length,
          moderate: directVulns.filter(v => v.severity === 'moderate' || v.severity === 'medium').length,
          low: directVulns.filter(v => v.severity === 'low').length
        }
      };
    } else {
      try {
        auditResult = await dynamicSecurity.runNpmAudit(projectPath);
      } catch (error) {
        logger.debug('[supply-chain] npm audit failed:', error.message);
      }
    }

    const vulnArray = Array.isArray(auditResult.vulnerabilities) ? auditResult.vulnerabilities : [];
    for (const vuln of vulnArray) {
      const severity = (vuln.severity || 'moderate').toLowerCase();
      if (severity === 'critical' || severity === 'high') {
        warnings.push({
          package: vuln.package || 'unknown',
          type: 'vulnerability',
          severity,
          // Using only the strings in `via` produced descriptions like
          // "body-parser, qs" instead of the actual vulnerability title.
          description: describeVulnerability(vuln.via),
          reason: vuln.source === 'GitHubAdvisoryDB' ? 'GitHub Advisory DB matched this package' : 'npm audit flagged this package',
          risk: `${severity.toUpperCase()} security vulnerability`,
          action: 'update',
          // fixAvailable can be an object for a fix that needs a major
          // upgrade — truthy, but not a safe fix.
          autoFixable: isNonBreakingFix(vuln.fixAvailable),
          ...(vuln.source ? { source: vuln.source } : {}),
          ...(vuln.advisoryId ? { advisoryId: vuln.advisoryId } : {})
        });
      }
    }

    const notFoundCount = packages.filter(
      pkg => typeof registryClient.wasNotFound === 'function' && registryClient.wasNotFound(pkg)
    ).length;
    const missingRegistryPackages = !registryData
      ? packages.filter(pkg => (
        !(pkgRegistryMap instanceof Map && pkgRegistryMap.has(pkg))
        && !(typeof registryClient.wasNotFound === 'function' && registryClient.wasNotFound(pkg))
      ))
      : [];
    const registryIncomplete = !registryData && (
      Boolean(registryFetchError)
      || (pkgRegistryMap instanceof Map && (pkgRegistryMap.size + notFoundCount) < packages.length)
      || missingRegistryPackages.length > 0
    );

    return {
      warnings,
      total: warnings.length,
      summary: {
        typosquatting: warnings.filter(w => w.type === 'typosquatting').length,
        vulnerabilities: auditResult.summary?.total || 0,
        suspiciousScripts: installScriptWarnings.length,
        unpinnedSources: manifestSourceWarnings.length,
        maliciousSources: maliciousSourceWarnings.length,
        maintainerTransfers: warnings.filter(w => w.type === 'maintainer-transfer').length,
        sizeJumps: warnings.filter(w => w.type === 'tarball-size-jump').length,
        provenanceDowngrades: warnings.filter(w => w.type === 'provenance-downgrade').length,
        hallucinatedPackages: warnings.filter(w => w.type === 'hallucinated-package' || w.type === 'dependency-confusion').length,
        provenanceDeclared,
        critical: auditResult.summary?.critical || 0,
        high: auditResult.summary?.high || 0
      },
      audit: auditResult,
      incomplete: !!auditResult.incomplete || unverified.length > 0 || registryIncomplete,
      incompleteReason: [
        registryIncomplete
          ? (registryFetchError || `registry lookup incomplete (${packages.length - missingRegistryPackages.length}/${packages.length} packages checked)`)
          : null,
        auditResult.incomplete ? (auditResult.incompleteReason || 'npm audit could not be run for this project') : null,
        unverified.length > 0 ? `could not fetch download counts to check ${unverified.join(', ')} for typosquatting` : null
      ].filter(Boolean).join('; ') || undefined
    };
  } catch (error) {
    logger.debug('[supply-chain] Analysis failed:', error.message);
    return { ...emptyResult, incomplete: true, incompleteReason: error.message };
  }
}

module.exports = { analyzeSupplyChain, collectLocalSupplyChainWarnings, isNonBreakingFix, describeVulnerability };
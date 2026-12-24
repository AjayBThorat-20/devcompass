// src/features/ecosystems/index.js
//
// Extensible multi-language ecosystem orchestrator (Python, Go, Rust, Java +
// user-registered adapters) supporting unified OSV + KEV/EPSS scanning,
// transitive `why` path resolution, CI policy gates, baselines, and JSON/SARIF/BOM exports.

const fs = require('fs');
const path = require('path');
const chalk = require('chalk');
const { version: toolVersion } = require('../../../package.json');
const {
  registerEcosystemAdapter,
  getEcosystemAdapter,
  listEcosystemAdapters,
  detectEcosystems,
  normalizeEcosystemFilter
} = require('./registry');
const defaultOsvClient = require('../cve/osv.client');
const githubAdvisoryProvider = require('../cve/github-advisory.provider');
const cacheManager = require('../cve/cache.manager');
const { annotateExploitRisk, compareByExploitRisk, resolveCveId } = require('../cve/exploit-risk.service');
const { createIssue } = require('../../core/models/issue.model');
const { HealthCalculator } = require('../../core/services/health-calculator');
const { evaluatePolicy, EXIT_CODES } = require('../../core/services/policy-gate');
const { loadProjectConfig, applyIgnores } = require('../../core/config/project-config');
const { loadBaseline, applyBaseline } = require('../../core/services/baseline');
const { why } = require('../../core/graph/why');
const { buildSarifLog } = require('../analyze/renderers/sarif.renderer');
const { buildCycloneDxBom } = require('../analyze/renderers/cyclonedx.renderer');
const { buildSpdxBom } = require('../analyze/renderers/spdx.renderer');
const { renderMarkdownOutput } = require('../analyze/renderers/markdown.renderer');
const logger = require('../../shared/utils/logger').default;

function toSeverityUpper(sev) {
  const s = String(sev || 'MEDIUM').toUpperCase();
  if (s === 'CRITICAL' || s === 'HIGH' || s === 'MEDIUM' || s === 'LOW') return s;
  if (s === 'MODERATE') return 'MEDIUM';
  return 'LOW';
}

function defaultCvssForSeverity(sev) {
  switch (toSeverityUpper(sev)) {
    case 'CRITICAL': return 9.2;
    case 'HIGH': return 7.5;
    case 'MEDIUM': return 5.0;
    default: return 2.5;
  }
}

function severityRank(sev) {
  return { CRITICAL: 4, HIGH: 3, MEDIUM: 2, LOW: 1 }[toSeverityUpper(sev)] || 0;
}

function extractFixedVersion(vuln, pkg) {
  const affected = Array.isArray(vuln?.affected) ? vuln.affected : [];
  const names = new Set([pkg.name, pkg.rawName].filter(Boolean));
  const candidates = affected.filter(a => !a.package?.name || names.has(a.package.name));
  const list = candidates.length > 0 ? candidates : affected;

  for (const entry of list) {
    for (const range of entry?.ranges || []) {
      for (const ev of range?.events || []) {
        if (ev && typeof ev.fixed === 'string' && ev.fixed.trim()) {
          return ev.fixed.trim();
        }
      }
    }
  }
  return null;
}

function remediationHint(pkg, fixedVersion) {
  switch (pkg.lang) {
    case 'python':
      return fixedVersion
        ? `Upgrade \`${pkg.rawName || pkg.name}\` to >= ${fixedVersion} (pip/poetry/uv update) and refresh lockfile`
        : `Upgrade \`${pkg.rawName || pkg.name}\` to a patched PyPI release or review transitive pin`;
    case 'go':
      return fixedVersion
        ? `Run \`go get ${pkg.name}@${fixedVersion.startsWith('v') ? fixedVersion : `v${fixedVersion}`} && go mod tidy\``
        : `Update Go module \`${pkg.name}\` via \`go get -u\``;
    case 'rust':
      return fixedVersion
        ? `Run \`cargo update -p ${pkg.name}\` (requires >= ${fixedVersion})`
        : `Update crate \`${pkg.name}\` via \`cargo update -p ${pkg.name}\``;
    case 'java':
      return fixedVersion
        ? `Bump \`${pkg.name}\` to >= ${fixedVersion} in pom.xml / build.gradle (or gradle/libs.versions.toml)`
        : `Upgrade Maven coordinate \`${pkg.name}\` to a non-vulnerable release`;
    default:
      return fixedVersion
        ? `Upgrade \`${pkg.name}\` in ${pkg.ecosystem} to >= ${fixedVersion}`
        : `Upgrade or replace \`${pkg.name}\` (${pkg.ecosystem})`;
  }
}

function buildNormalizedIssue(raw) {
  const issue = createIssue(raw);
  if (raw.ruleId) issue.ruleId = raw.ruleId;
  if (raw.id) issue.id = raw.id;
  if (Array.isArray(raw.advisoryIds)) issue.advisoryIds = raw.advisoryIds;
  if (typeof raw.safeFix === 'boolean') issue.safeFix = raw.safeFix;
  if (raw.confidence) issue.confidence = raw.confidence;
  if (typeof raw.score === 'number') issue.score = raw.score;
  return issue;
}

function buildGraphFromParsed(parsed) {
  const nodes = new Map();
  for (const pkg of parsed.packages || []) {
    if (!nodes.has(pkg.id)) {
      nodes.set(pkg.id, {
        id: pkg.id,
        name: pkg.name,
        version: pkg.version,
        paths: [],
        direct: Boolean(pkg.direct),
        dev: Boolean(pkg.dev),
        optional: Boolean(pkg.optional),
        hasInstallScript: false,
        license: pkg.license || null
      });
    }
  }
  return {
    packageManager: parsed.id,
    ecosystem: parsed.ecosystem,
    nodes,
    edges: parsed.edges || [],
    incomplete: Boolean(parsed.incomplete),
    incompleteReason: parsed.incompleteReason || null
  };
}

/**
 * Queries OSV per ecosystem using SQLite batch cache (`cacheManager.getMany`/`setMany`).
 */
async function queryEcosystemPackages(packages, { offline = false, useCache = true, osvClient = defaultOsvClient } = {}) {
  const byEco = new Map();
  for (const pkg of packages) {
    if (!pkg || !pkg.name || !pkg.version || pkg.version === 'unknown' || !pkg.ecosystem) continue;
    if (!byEco.has(pkg.ecosystem)) byEco.set(pkg.ecosystem, new Map());
    const key = `${pkg.name}@${pkg.version}`;
    if (!byEco.get(pkg.ecosystem).has(key)) {
      byEco.get(pkg.ecosystem).set(key, pkg);
    }
  }

  let incomplete = false;
  const incompleteReasons = [];
  const vulnMap = new Map(); // `${eco}::${name}@${version}` -> { pkg, vulns }

  const offlineLocalCap = offline
    ? githubAdvisoryProvider.resolveAdvisoryCapability({ offline: true })
    : null;

  for (const [ecosystem, targetMap] of byEco.entries()) {
    const targets = Array.from(targetMap.values());
    const misses = [];

    if (offline && offlineLocalCap?.canScanOffline) {
      // Bypass unversioned per-package cacheManager when querying an active local
      // advisory generation so newer snapshots always take effect (Rev02 P0-06).
      const localRes = githubAdvisoryProvider.batchQuery(
        targets.map(m => ({ name: m.name, version: m.version, ecosystem })),
        ecosystem
      );
      const ecoUnsupported = [];
      for (const res of localRes) {
        if (res.error) {
          incomplete = true;
          incompleteReasons.push(res.error);
        }
        if (Array.isArray(res.unsupportedRangeTypes) && res.unsupportedRangeTypes.length > 0) {
          ecoUnsupported.push(...res.unsupportedRangeTypes);
        }
        const pkg = targetMap.get(`${res.package}@${res.version}`);
        if (pkg && Array.isArray(res.vulnerabilities) && res.vulnerabilities.length > 0) {
          vulnMap.set(`${ecosystem}::${pkg.id}`, { pkg, vulns: res.vulnerabilities });
        }
      }
      if (offlineLocalCap.stale) {
        incomplete = true;
        incompleteReasons.push(`${ecosystem} offline scan used stale local advisory snapshot (${offlineLocalCap.generationId})`);
      }
      if (offlineLocalCap.completenessStatus === 'partial') {
        incomplete = true;
        incompleteReasons.push(`${ecosystem} offline scan used partial local advisory snapshot (${offlineLocalCap.generationId})`);
      }
      if (ecoUnsupported.length > 0) {
        incomplete = true;
        incompleteReasons.push(`${ecosystem} encountered unsupported range format(s): ${Array.from(new Set(ecoUnsupported)).join(', ')}`);
      }
      continue;
    }

    if (useCache) {
      let cached = new Map();
      try {
        cached = cacheManager.getMany(targets, ecosystem);
      } catch (error) {
        logger.debug(`Ecosystem cache lookup failed (${ecosystem}):`, error.message);
      }
      for (const pkg of targets) {
        const hit = cached.get(`${pkg.name}@${pkg.version}`);
        if (hit && !hit.error) {
          const vulns = Array.isArray(hit) ? hit : (hit.vulnerabilities || []);
          if (vulns.length > 0) vulnMap.set(`${ecosystem}::${pkg.id}`, { pkg, vulns });
        } else {
          misses.push(pkg);
        }
      }
    } else {
      misses.push(...targets);
    }

    if (misses.length === 0) continue;

    if (offline) {
      incomplete = true;
      incompleteReasons.push(`${ecosystem} OSV CVE check skipped in offline mode (${misses.length} package lookup(s); no local advisory snapshot)`);
      continue;
    }

    let results = [];
    try {
      results = await osvClient.batchQuery(misses.map(m => ({ name: m.name, version: m.version, ecosystem })), ecosystem);
    } catch (error) {
      incomplete = true;
      incompleteReasons.push(`OSV query failed for ${ecosystem}: ${error.message}`);
      continue;
    }

    if (results.hydrationTruncated) {
      incomplete = true;
      incompleteReasons.push(
        `OSV detail hydration truncated (${results.hydratedAdvisories}/${results.totalAdvisories} ${ecosystem} advisories)`
      );
    }

    const toCache = [];
    let erroredCount = 0;
    for (const res of results) {
      if (res.error) {
        erroredCount++;
        continue;
      }
      if (useCache) {
        toCache.push({
          package: res.package,
          version: res.version,
          vulnerabilities: res.vulnerabilities || [],
          source: 'OSV'
        });
      }
      const pkg = targetMap.get(`${res.package}@${res.version}`);
      if (pkg && Array.isArray(res.vulnerabilities) && res.vulnerabilities.length > 0) {
        vulnMap.set(`${ecosystem}::${pkg.id}`, { pkg, vulns: res.vulnerabilities });
      }
    }

    if (erroredCount > 0) {
      incomplete = true;
      incompleteReasons.push(`${erroredCount} OSV lookup(s) failed for ${ecosystem}`);
    }

    if (useCache && toCache.length > 0) {
      try {
        cacheManager.setMany(toCache, ecosystem);
      } catch (error) {
        logger.debug(`Ecosystem cache store failed (${ecosystem}):`, error.message);
      }
    }
  }

  return { vulnMap, incomplete, incompleteReasons };
}

/**
 * Analyzes all detected or requested non-JS language ecosystems in projectPath.
 */
async function analyzeEcosystems(projectPath = process.cwd(), options = {}) {
  const startMs = Date.now();
  const {
    langs = null,
    offline = false,
    useCache = !options.noCache,
    noCache = false,
    failOn = null,
    failOnLicenses = null,
    failOnUnknownLicense = null,
    failOnInvalidLicense = null,
    onlyDirect = false,
    failOnIncomplete = null,
    allowIncomplete = false,
    baseline = false,
    applyConfigIgnores = true,
    osvClient = defaultOsvClient
  } = options;

  const effectiveUseCache = noCache ? false : useCache;
  const resolvedPath = path.resolve(projectPath || process.cwd());
  if (!fs.existsSync(resolvedPath)) {
    throw new Error(`Project directory not found: ${resolvedPath}`);
  }

  // Validate language aliases upfront before scanning
  normalizeEcosystemFilter(langs);
  const detected = detectEcosystems(resolvedPath, { langs });
  const projectConfig = loadProjectConfig(resolvedPath);

  const parsedEcosystems = [];
  const allPackages = [];
  const graphByEco = new Map();
  let incomplete = false;
  const incompleteReasons = [];

  let fallbackName = path.basename(resolvedPath) || 'polyglot-project';
  let fallbackVersion = '1.0.0';

  for (const { adapter, files } of detected) {
    const parsed = adapter.parse(resolvedPath, files);
    const ecoGraph = buildGraphFromParsed(parsed);
    graphByEco.set(parsed.ecosystem, ecoGraph);

    if (parsed.projectName && fallbackName === (path.basename(resolvedPath) || 'polyglot-project')) {
      fallbackName = parsed.projectName;
      fallbackVersion = parsed.projectVersion || '1.0.0';
    }
    if (parsed.incomplete) {
      incomplete = true;
      if (parsed.incompleteReason) incompleteReasons.push(parsed.incompleteReason);
    }

    const pkgs = Array.isArray(parsed.packages) ? parsed.packages : [];
    const unresolvedCount = pkgs.filter(p => !p.version || p.version === 'unknown').length;
    if (unresolvedCount > 0) {
      incomplete = true;
      incompleteReasons.push(`${unresolvedCount} ${parsed.ecosystem} package(s) have unpinned versions and were skipped in OSV matching`);
    }

    parsedEcosystems.push({
      id: parsed.id,
      lang: parsed.lang,
      ecosystem: parsed.ecosystem,
      label: adapter.label || parsed.ecosystem,
      files,
      packageCount: pkgs.length,
      projectName: parsed.projectName,
      projectVersion: parsed.projectVersion,
      incomplete: Boolean(parsed.incomplete),
      incompleteReason: parsed.incompleteReason || null
    });
    allPackages.push(...pkgs);
  }

  const rawFindings = [];
  if (allPackages.length > 0) {
    const queryRes = await queryEcosystemPackages(allPackages, {
      offline,
      useCache: effectiveUseCache,
      osvClient
    });
    if (queryRes.incomplete) {
      incomplete = true;
      incompleteReasons.push(...queryRes.incompleteReasons);
    }

    for (const { pkg, vulns } of queryRes.vulnMap.values()) {
      const enriched = [];
      for (const v of vulns) {
        try {
          enriched.push(await annotateExploitRisk(v, { offline }));
        } catch {
          enriched.push({
            ...v,
            knownExploited: false,
            epssScore: null,
            cveId: resolveCveId(v)
          });
        }
      }
      enriched.sort(compareByExploitRisk);

      const primary = enriched[0];
      let highestSev = 'LOW';
      let highestScore = 0;
      let fixedVersion = null;
      let anyKev = false;
      let maxEpss = null;
      const advisoryIds = [];
      const vulnerableSymbols = new Set();

      for (const v of enriched) {
        advisoryIds.push(v.id);
        const sev = toSeverityUpper(v.severity);
        if (severityRank(sev) > severityRank(highestSev)) highestSev = sev;
        const cvss = typeof v.cvssScore === 'number' && v.cvssScore > 0 ? v.cvssScore : defaultCvssForSeverity(sev);
        if (cvss > highestScore) highestScore = cvss;
        if (v.knownExploited) anyKev = true;
        if (typeof v.epssScore === 'number' && (maxEpss === null || v.epssScore > maxEpss)) maxEpss = v.epssScore;
        if (!fixedVersion) fixedVersion = extractFixedVersion(v, pkg);
        if (Array.isArray(v.vulnerableSymbols)) {
          for (const sym of v.vulnerableSymbols) {
            if (typeof sym === 'string' && sym.trim()) vulnerableSymbols.add(sym.trim());
          }
        }
        if (Array.isArray(v.affected)) {
          for (const aff of v.affected) {
            for (const imp of aff?.ecosystem_specific?.imports || []) {
              for (const sym of imp?.symbols || []) {
                if (typeof sym === 'string' && sym.trim()) vulnerableSymbols.add(sym.trim());
              }
            }
          }
        }
      }

      const ecoGraph = graphByEco.get(pkg.ecosystem);
      let via = [];
      if (ecoGraph && !pkg.direct) {
        try {
          const traced = why(ecoGraph, pkg.name).find(entry => entry.node.id === pkg.id);
          if (traced && traced.paths.length > 0) {
            via = traced.paths.slice(0, 3).map(trail => trail.slice(1).join(' -> ')).filter(Boolean);
          }
        } catch { /* ignore graph trace failures */ }
      }

      rawFindings.push(buildNormalizedIssue({
        id: `polyglot-vuln:${pkg.ecosystem}:${pkg.name}@${pkg.version}`,
        ruleId: 'polyglot-vuln',
        name: pkg.name,
        version: pkg.version,
        type: 'security',
        severity: highestSev,
        confidence: 'high',
        advisoryIds,
        score: highestScore,
        message: `${pkg.ecosystem} vulnerability (${advisoryIds.slice(0, 3).join(', ')}${advisoryIds.length > 3 ? ` +${advisoryIds.length - 3}` : ''}): ${primary.summary || 'Security vulnerability'}`,
        risk: `${highestSev} CVE in ${pkg.ecosystem} package ${pkg.name}@${pkg.version}${anyKev ? ' — CISA KEV actively exploited' : ''}`,
        fix: remediationHint(pkg, fixedVersion),
        safeFix: false,
        source: 'OSV',
        metadata: {
          kind: 'ecosystem',
          lang: pkg.lang,
          ecosystem: pkg.ecosystem,
          purl: pkg.purl,
          direct: Boolean(pkg.direct),
          devOnly: Boolean(pkg.dev),
          optional: Boolean(pkg.optional),
          sourceFile: pkg.sourceFile,
          line: pkg.line || 1,
          via,
          cve: primary.cveId || primary.id,
          cvss: highestScore,
          knownExploited: anyKev,
          epssScore: maxEpss,
          fixVersion: fixedVersion,
          ...(vulnerableSymbols.size > 0 ? { vulnerableSymbols: Array.from(vulnerableSymbols) } : {})
        }
      }));
    }
  }

  const { kept: findings, ignored: ignoredFindings, expired: expiredIgnores } = applyConfigIgnores
    ? applyIgnores(rawFindings, projectConfig)
    : { kept: rawFindings, ignored: [], expired: [] };

  const baselineData = baseline ? loadBaseline(resolvedPath) : null;
  const { known: knownIssues, new: newIssues } = applyBaseline(findings, baselineData);
  const gateCandidates = baselineData ? newIssues : findings;

  const directPackageIds = new Set(allPackages.filter(p => p.direct).map(p => p.id));
  const effectiveFailOn = failOn || projectConfig.policy?.failOn || null;
  const effectiveFailOnIncomplete = failOnIncomplete !== null && failOnIncomplete !== undefined
    ? Boolean(failOnIncomplete)
    : (projectConfig.policy?.failOnIncomplete !== undefined ? Boolean(projectConfig.policy.failOnIncomplete) : null);
  const effectiveAllowIncomplete = Boolean(allowIncomplete || projectConfig.policy?.allowIncomplete);
  const policyResult = evaluatePolicy(gateCandidates, {
    failOn: effectiveFailOn,
    failOnLicenses: failOnLicenses || projectConfig.policy?.failOnLicenses || null,
    failOnUnknownLicense: failOnUnknownLicense ?? projectConfig.policy?.failOnUnknownLicense ?? false,
    failOnInvalidLicense: failOnInvalidLicense ?? projectConfig.policy?.failOnInvalidLicense ?? false,
    onlyDirect: Boolean(onlyDirect),
    directPackageIds,
    packages: allPackages.map(p => ({ name: p.name, version: p.version, license: p.license, direct: p.direct })),
    failOnIncomplete: effectiveFailOnIncomplete,
    allowIncomplete: effectiveAllowIncomplete,
    incomplete
  });

  const healthScore = HealthCalculator.calculate(findings);
  const summary = {
    ecosystemsDetected: parsedEcosystems.length,
    totalPackages: allPackages.length,
    totalFindings: findings.length,
    critical: findings.filter(f => f.severity === 'CRITICAL').length,
    high: findings.filter(f => f.severity === 'HIGH').length,
    medium: findings.filter(f => f.severity === 'MEDIUM').length,
    low: findings.filter(f => f.severity === 'LOW').length,
    knownExploited: findings.filter(f => f.metadata?.knownExploited).length
  };

  let exitCode = EXIT_CODES.PASS;
  if (policyResult.exitCode !== EXIT_CODES.PASS) exitCode = policyResult.exitCode;

  return {
    schemaVersion: 1,
    toolVersion,
    projectName: fallbackName,
    projectVersion: fallbackVersion,
    projectPath: resolvedPath,
    durationMs: Date.now() - startMs,
    offline: Boolean(offline),
    incomplete,
    incompleteReasons: [...new Set(incompleteReasons)],
    ecosystems: parsedEcosystems,
    packages: allPackages,
    findings,
    ignoredFindings,
    expiredIgnores,
    knownIssues,
    newIssues,
    healthScore,
    summary,
    policy: policyResult,
    exitCode
  };
}

/**
 * Traces transitive dependency paths for `packageName` across detected Python/Go/Rust/Java lockfiles.
 */
function whyEcosystem(projectPath = process.cwd(), packageName, { langs = null } = {}) {
  const resolvedPath = path.resolve(projectPath || process.cwd());
  const detected = detectEcosystems(resolvedPath, { langs });
  const matches = [];

  for (const { adapter, files } of detected) {
    const parsed = adapter.parse(resolvedPath, files);
    const graph = buildGraphFromParsed(parsed);
    const hits = why(graph, packageName);
    for (const hit of hits) {
      matches.push({
        ecosystem: parsed.ecosystem,
        lang: parsed.lang,
        projectName: parsed.projectName,
        node: hit.node,
        paths: hit.paths,
        incomplete: parsed.incomplete,
        incompleteReason: parsed.incompleteReason
      });
    }
  }
  return matches;
}

function renderEcosystemConsole(report) {
  const s = report.summary;
  console.log('');
  console.log(chalk.bold.cyan(`🌐 DevCompass Multi-Language Security (${report.projectName}@${report.projectVersion})`));
  console.log(chalk.gray(
    `Ecosystems: ${s.ecosystemsDetected} · Packages: ${s.totalPackages} · Health: ${report.healthScore.toFixed(1)}/10 · Duration: ${report.durationMs}ms`
  ));
  console.log('');

  if (report.ecosystems.length === 0) {
    console.log(chalk.yellow('⚠️  No Python, Go, Rust, or Java manifests/lockfiles found in this directory.\n'));
    return;
  }

  for (const eco of report.ecosystems) {
    console.log(chalk.cyan(`📦 ${eco.label} (${eco.files.join(', ')}) — ${eco.packageCount} package(s)${eco.incomplete ? chalk.yellow(' [incomplete]') : ''}`));
  }
  console.log('');

  if (report.incomplete && report.incompleteReasons?.length > 0) {
    console.log(chalk.yellow(`⚠️  Scan incomplete: ${report.incompleteReasons.join('; ')}\n`));
  }

  if (report.findings.length === 0) {
    console.log(chalk.green('✅ No known vulnerabilities found across detected language ecosystems.\n'));
    return;
  }

  for (const item of report.findings) {
    const sevBadge = item.severity === 'CRITICAL' ? chalk.bgRed.white(' CRITICAL ')
      : item.severity === 'HIGH' ? chalk.red('HIGH    ')
      : item.severity === 'MEDIUM' ? chalk.yellow('MEDIUM  ')
      : chalk.gray('LOW     ');
    const kevTag = item.metadata?.knownExploited ? chalk.bgRed.white(' KEV ') + ' ' : '';
    console.log(`${sevBadge} ${kevTag}${chalk.bold(`${item.name}@${item.version}`)} ${chalk.gray(`[${item.metadata?.ecosystem}]`)}`);
    console.log(chalk.gray(`   → ${item.message}`));
    if (Array.isArray(item.metadata?.via) && item.metadata.via.length > 0) {
      console.log(chalk.gray(`   → Path: ${item.metadata.via[0]}`));
    }
    if (item.fix) console.log(chalk.green(`   ↳ Fix: ${item.fix}`));
    console.log('');
  }

  console.log(chalk.bold(
    `Summary: ${s.totalFindings} finding(s) — Critical: ${s.critical}, High: ${s.high}, Medium: ${s.medium}, Low: ${s.low}${s.knownExploited > 0 ? `, CISA KEV: ${s.knownExploited}` : ''}\n`
  ));
}

function renderEcosystemReport(report, format = 'console') {
  const fmt = String(format || 'console').toLowerCase();
  const meta = {
    projectName: report.projectName,
    projectVersion: report.projectVersion,
    projectPath: report.projectPath,
    healthScore: report.healthScore
  };

  if (fmt === 'json') {
    const out = JSON.stringify(report, null, 2);
    console.log(out);
    return out;
  }
  if (fmt === 'sarif') {
    const out = JSON.stringify(buildSarifLog(report.findings, meta, { ignoredFindings: report.ignoredFindings }), null, 2);
    console.log(out);
    return out;
  }
  if (fmt === 'cyclonedx' || fmt === 'sbom') {
    const out = JSON.stringify(buildCycloneDxBom(report.findings, meta, {
      ignoredFindings: report.ignoredFindings,
      extraPackages: report.packages
    }), null, 2);
    console.log(out);
    return out;
  }
  if (fmt === 'spdx') {
    const out = JSON.stringify(buildSpdxBom(report.findings, meta, { extraPackages: report.packages }), null, 2);
    console.log(out);
    return out;
  }
  if (fmt === 'markdown' || fmt === 'md') {
    const md = renderMarkdownOutput(report.findings, {
      ...meta,
      projectInfo: `${report.projectName}@${report.projectVersion} (Polyglot)`
    }, { returnString: true });
    console.log(md);
    return md;
  }

  renderEcosystemConsole(report);
  return '';
}

module.exports = {
  analyzeEcosystems,
  renderEcosystemConsole,
  renderEcosystemReport,
  whyEcosystem,
  registerEcosystemAdapter,
  getEcosystemAdapter,
  listEcosystemAdapters,
  detectEcosystems,
  queryEcosystemPackages
};

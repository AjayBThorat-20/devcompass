// src/features/container/index.js
//
// End-to-end container security orchestrator for Dockerfiles, Compose manifests,
// container image tarballs (Docker save / OCI layout), extracted rootfs trees,
// local Docker/Podman images, and OS-package CVE + CISA KEV + EPSS scanning.

const fs = require('fs');
const path = require('path');
const chalk = require('chalk');
const { version: toolVersion } = require('../../../package.json');
const { scanContainerConfigs } = require('./dockerfile.scanner');
const {
  inspectImageTarball,
  inspectImageDirectory,
  inspectLocalRuntimeImage
} = require('./image.tar');
const defaultOsvClient = require('../cve/osv.client');
const githubAdvisoryProvider = require('../cve/github-advisory.provider');
const cacheManager = require('../cve/cache.manager');
const { annotateExploitRisk, compareByExploitRisk, resolveCveId } = require('../cve/exploit-risk.service');
const { createIssue } = require('../../core/models/issue.model');
const { HealthCalculator } = require('../../core/services/health-calculator');
const { evaluatePolicy, EXIT_CODES } = require('../../core/services/policy-gate');
const { loadProjectConfig, applyIgnores } = require('../../core/config/project-config');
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

function extractFixedVersionForPkg(vuln, pkg) {
  const affected = Array.isArray(vuln?.affected) ? vuln.affected : [];
  const names = new Set([pkg.name, pkg.sourceName].filter(Boolean));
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

function upgradeHintForPackage(pkg, fixedVersion) {
  const eco = String(pkg.ecosystem || '').toLowerCase();
  if (eco.startsWith('alpine')) {
    return fixedVersion
      ? `Upgrade \`${pkg.name}\` to >= ${fixedVersion} via \`apk add --no-cache '${pkg.name}>=${fixedVersion}'\` and rebuild the image`
      : `Update \`${pkg.name}\` with \`apk upgrade --no-cache\` or switch to an updated Alpine base image`;
  }
  if (eco.startsWith('debian') || eco.startsWith('ubuntu')) {
    return fixedVersion
      ? `Upgrade \`${pkg.name}\` to >= ${fixedVersion} via \`apt-get update && apt-get install -y --only-upgrade ${pkg.name}\` and rebuild`
      : `Apply security upgrades for \`${pkg.name}\` via \`apt-get upgrade\` or rebase on an updated image digest`;
  }
  if (eco === 'npm') {
    return fixedVersion
      ? `Upgrade bundled npm dependency \`${pkg.name}\` to >= ${fixedVersion}`
      : `Upgrade or remove vulnerable bundled npm dependency \`${pkg.name}\``;
  }
  return fixedVersion
    ? `Upgrade \`${pkg.name}\` to >= ${fixedVersion} in the container image`
    : `Review base image and upgrade \`${pkg.name}\` when a patched release is available`;
}

function isTarArchivePath(p) {
  if (!p) return false;
  return /\.(?:tar|tar\.gz|tgz)$/i.test(String(p));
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

async function queryOsvForPackages(packages, { offline = false, useCache = true, osvClient = defaultOsvClient } = {}) {
  const byEco = new Map();
  const lookupLinks = new Map(); // `${eco}::${queryName}@${queryVer}` -> Set<pkg>

  for (const pkg of packages) {
    if (!pkg || !pkg.name || !pkg.version || !pkg.ecosystem) continue;
    if (!byEco.has(pkg.ecosystem)) byEco.set(pkg.ecosystem, new Map());
    const ecoTargets = byEco.get(pkg.ecosystem);

    const addTarget = (qName, qVer) => {
      const qKey = `${qName}@${qVer}`;
      if (!ecoTargets.has(qKey)) {
        ecoTargets.set(qKey, { name: qName, version: qVer, ecosystem: pkg.ecosystem });
      }
      const linkKey = `${pkg.ecosystem}::${qKey}`;
      if (!lookupLinks.has(linkKey)) lookupLinks.set(linkKey, []);
      lookupLinks.get(linkKey).push(pkg);
    };

    addTarget(pkg.name, pkg.version);
    if (pkg.sourceName && pkg.sourceName !== pkg.name) {
      addTarget(pkg.sourceName, pkg.sourceVersion || pkg.version);
    }
  }

  let incomplete = false;
  const incompleteReasons = [];
  const pkgVulnsMap = new Map(); // pkgKey -> { pkg, vulnsById: Map }

  const recordVuln = (pkg, vuln) => {
    const pkgKey = `${pkg.ecosystem}::${pkg.name}@${pkg.version}`;
    if (!pkgVulnsMap.has(pkgKey)) {
      pkgVulnsMap.set(pkgKey, { pkg, vulnsById: new Map() });
    }
    const entry = pkgVulnsMap.get(pkgKey);
    if (vuln?.id && !entry.vulnsById.has(vuln.id)) {
      entry.vulnsById.set(vuln.id, vuln);
    }
  };

  const useLocalAdvisory = typeof osvClient?.batchQuery === 'function' && osvClient === defaultOsvClient;
  const advisoryCapability = useLocalAdvisory
    ? githubAdvisoryProvider.resolveAdvisoryCapability({ offline })
    : { mode: 'missing', hasLocalSnapshot: false, stale: false, isPartial: false };

  for (const [ecosystem, targetMap] of byEco.entries()) {
    const targets = Array.from(targetMap.values());
    const misses = [];

    if (useCache && !(advisoryCapability.hasLocalSnapshot && useLocalAdvisory && offline)) {
      let cachedMap = new Map();
      try {
        cachedMap = cacheManager.getMany(targets, ecosystem);
      } catch (error) {
        logger.debug(`Container cache lookup failed (${ecosystem}):`, error.message);
      }
      for (const t of targets) {
        const hit = cachedMap.get(`${t.name}@${t.version}`);
        if (hit && !hit.error) {
          const vulns = Array.isArray(hit) ? hit : (hit.vulnerabilities || []);
          const linkKey = `${ecosystem}::${t.name}@${t.version}`;
          for (const pkg of lookupLinks.get(linkKey) || []) {
            for (const v of vulns) recordVuln(pkg, v);
          }
        } else {
          misses.push(t);
        }
      }
    } else {
      misses.push(...targets);
    }

    if (misses.length === 0) continue;

    if (offline) {
      if (useLocalAdvisory && advisoryCapability.hasLocalSnapshot) {
        const localRes = githubAdvisoryProvider.batchQuery(misses, ecosystem);
        if (advisoryCapability.stale) {
          incomplete = true;
          incompleteReasons.push(`Local advisory snapshot is stale (${advisoryCapability.ageHours ?? 'unknown'}h) for ${ecosystem}`);
        }
        if (advisoryCapability.isPartial || localRes.incomplete) {
          incomplete = true;
          incompleteReasons.push(localRes.incompleteReason || `Local advisory snapshot is partial for ${ecosystem}`);
        }
        for (const item of localRes) {
          if (!item) continue;
          const linkKey = `${ecosystem}::${item.package}@${item.version}`;
          for (const pkg of lookupLinks.get(linkKey) || []) {
            for (const v of item.vulnerabilities || []) recordVuln(pkg, v);
          }
        }
        continue;
      }
      incomplete = true;
      incompleteReasons.push(`OS package OSV CVE check skipped in offline mode (${misses.length} ${ecosystem} package lookup(s))`);
      continue;
    }

    let results = [];
    try {
      results = await osvClient.batchQuery(misses, ecosystem);
    } catch (error) {
      incomplete = true;
      incompleteReasons.push(`OSV batch query failed for ${ecosystem}: ${error.message}`);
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
      const linkKey = `${ecosystem}::${res.package}@${res.version}`;
      for (const pkg of lookupLinks.get(linkKey) || []) {
        for (const v of res.vulnerabilities || []) recordVuln(pkg, v);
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
        logger.debug(`Container cache store failed (${ecosystem}):`, error.message);
      }
    }
  }

  return { pkgVulnsMap, incomplete, incompleteReasons };
}

/**
 * Runs container security inspection against Dockerfiles, Compose files, image tarballs,
 * unpacked OCI/rootfs directories, or local Docker/Podman image references.
 */
async function analyzeContainer(targetPath = process.cwd(), options = {}) {
  const startMs = Date.now();
  const {
    dockerfile = null,
    tarball = null,
    image = null,
    offline = false,
    useCache = !options.noCache,
    noCache = false,
    failOn = null,
    failOnLicenses = null,
    failOnUnknownLicense = null,
    failOnInvalidLicense = null,
    failOnIncomplete = null,
    allowIncomplete = false,
    applyConfigIgnores = true,
    osvClient = defaultOsvClient,
    runner = undefined
  } = options;

  const effectiveUseCache = noCache ? false : useCache;
  const resolvedTarget = path.resolve(targetPath || process.cwd());
  const targetIsArchive = isTarArchivePath(resolvedTarget) && fs.existsSync(resolvedTarget);

  const effectiveTarball = tarball ? path.resolve(tarball) : (targetIsArchive ? resolvedTarget : null);
  const configRoot = dockerfile ? path.resolve(dockerfile) : resolvedTarget;

  let configDir = process.cwd();
  if (fs.existsSync(resolvedTarget)) {
    configDir = fs.statSync(resolvedTarget).isDirectory() ? resolvedTarget : path.dirname(resolvedTarget);
  }
  const projectConfig = loadProjectConfig(configDir);

  let projectName = path.basename(resolvedTarget) || 'container-project';
  let projectVersion = '1.0.0';
  const rootPkgJsonPath = path.join(configDir, 'package.json');
  if (fs.existsSync(rootPkgJsonPath)) {
    try {
      const pj = JSON.parse(fs.readFileSync(rootPkgJsonPath, 'utf8'));
      if (pj.name) projectName = pj.name;
      if (pj.version) projectVersion = pj.version;
    } catch { /* ignore invalid package.json */ }
  }

  const rawFindings = [];
  let manifestScan = {
    findings: [],
    baseImages: [],
    scannedFiles: [],
    dockerfiles: [],
    composeFiles: []
  };

  if (dockerfile || (!effectiveTarball && !image)) {
    manifestScan = scanContainerConfigs(configRoot);
    for (const f of manifestScan.findings) {
      rawFindings.push(buildNormalizedIssue(f));
    }
  }

  const inventories = [];
  let incomplete = false;
  const incompleteReasons = [];

  if (effectiveTarball) {
    try {
      const inv = await inspectImageTarball(effectiveTarball, { imageTag: image || null });
      if (inv) inventories.push(inv);
    } catch (error) {
      incomplete = true;
      incompleteReasons.push(`Failed to inspect tarball ${effectiveTarball}: ${error.message}`);
    }
  } else if (image) {
    try {
      const inv = await inspectLocalRuntimeImage(image, runner ? { runner } : {});
      if (inv) inventories.push(inv);
    } catch (error) {
      incomplete = true;
      incompleteReasons.push(`Failed to inspect local image ${image}: ${error.message}`);
    }
  } else if (fs.existsSync(resolvedTarget) && fs.statSync(resolvedTarget).isDirectory()) {
    try {
      const inv = await inspectImageDirectory(resolvedTarget);
      if (inv) inventories.push(inv);
    } catch (error) {
      incomplete = true;
      incompleteReasons.push(`Failed to inspect image directory ${resolvedTarget}: ${error.message}`);
    }
  }

  const allOsPackages = [];
  const allBundledNpmPackages = [];

  for (const inv of inventories) {
    const hasDistroIdentity = Boolean(inv.distro?.id && inv.distro.id !== 'unknown');
    if (hasDistroIdentity && inv.hasSupportedPkgDb === false) {
      incomplete = true;
      const distroName = inv.distro?.prettyName || inv.distro?.id || 'unknown';
      const isRpmLike = /^(?:rhel|rocky|almalinux|fedora|centos|amzn|ol|oracle|opensuse|sles|photon)/i.test(inv.distro?.id || '');
      let reasonMsg;
      if (inv.rpmParseError) {
        reasonMsg = `Detected ${distroName} (${inv.imageTag || inv.source}), but RPM SQLite database failed to parse (${inv.rpmParseError})`;
      } else if (inv.hasLegacyRpmBdb) {
        reasonMsg = `Detected ${distroName} (${inv.imageTag || inv.source}), which uses legacy BerkeleyDB RPM Packages — no supported OS package database (APK/DPKG/RPM SQLite) could be scanned`;
      } else if (isRpmLike) {
        reasonMsg = `Detected ${distroName} (${inv.imageTag || inv.source}), which uses RPM packages — no supported OS package database (APK/DPKG/RPM SQLite) could be scanned`;
      } else {
        reasonMsg = `Detected ${distroName} (${inv.imageTag || inv.source}), but no supported OS package database (APK/DPKG/RPM SQLite) was found`;
      }
      incompleteReasons.push(reasonMsg);
    }
    for (const f of inv.configFindings || []) {
      rawFindings.push(buildNormalizedIssue(f));
    }
    for (const pkg of inv.osPackages || []) {
      allOsPackages.push({ ...pkg, image: inv.imageTag || inv.source });
    }
    for (const npkg of inv.npmPackages || []) {
      allBundledNpmPackages.push({ ...npkg, image: inv.imageTag || inv.source });
    }
  }

  const imagePackages = [...allOsPackages, ...allBundledNpmPackages];
  const osVulnSummary = [];

  if (imagePackages.length > 0) {
    const queryRes = await queryOsvForPackages(imagePackages, {
      offline,
      useCache: effectiveUseCache,
      osvClient
    });
    if (queryRes.incomplete) {
      incomplete = true;
      incompleteReasons.push(...queryRes.incompleteReasons);
    }

    for (const { pkg, vulnsById } of queryRes.pkgVulnsMap.values()) {
      const vulns = Array.from(vulnsById.values());
      if (vulns.length === 0) continue;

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

      for (const v of enriched) {
        advisoryIds.push(v.id);
        const sev = toSeverityUpper(v.severity);
        if (severityRank(sev) > severityRank(highestSev)) highestSev = sev;
        const cvss = typeof v.cvssScore === 'number' && v.cvssScore > 0 ? v.cvssScore : defaultCvssForSeverity(sev);
        if (cvss > highestScore) highestScore = cvss;
        if (v.knownExploited) anyKev = true;
        if (typeof v.epssScore === 'number' && (maxEpss === null || v.epssScore > maxEpss)) {
          maxEpss = v.epssScore;
        }
        if (!fixedVersion) fixedVersion = extractFixedVersionForPkg(v, pkg);
      }

      osVulnSummary.push({
        package: pkg.name,
        version: pkg.version,
        ecosystem: pkg.ecosystem,
        purl: pkg.purl,
        image: pkg.image,
        severity: highestSev,
        advisoryIds,
        knownExploited: anyKev,
        epssScore: maxEpss,
        fixVersion: fixedVersion
      });

      rawFindings.push(buildNormalizedIssue({
        id: `container-os-vuln:${pkg.ecosystem}:${pkg.name}@${pkg.version}`,
        ruleId: 'container-os-vuln',
        name: pkg.name,
        version: pkg.version,
        type: 'security',
        severity: highestSev,
        confidence: 'high',
        advisoryIds,
        score: highestScore,
        message: `${pkg.ecosystem} package vulnerability (${advisoryIds.slice(0, 3).join(', ')}${advisoryIds.length > 3 ? ` +${advisoryIds.length - 3}` : ''}): ${primary.summary || 'Security vulnerability'}`,
        risk: `${highestSev} CVE in container image package ${pkg.name}@${pkg.version} (${pkg.ecosystem})${anyKev ? ' — CISA KEV actively exploited' : ''}`,
        fix: upgradeHintForPackage(pkg, fixedVersion),
        safeFix: false,
        source: 'OSPackageCVE',
        metadata: {
          kind: 'container',
          ecosystem: pkg.ecosystem,
          sourceName: pkg.sourceName || pkg.name,
          purl: pkg.purl,
          image: pkg.image,
          direct: true,
          cve: primary.cveId || primary.id,
          cvss: highestScore,
          knownExploited: anyKev,
          epssScore: maxEpss,
          fixVersion: fixedVersion
        }
      }));
    }
  }

  const { kept: findings, ignored: ignoredFindings, expired: expiredIgnores } = applyConfigIgnores
    ? applyIgnores(rawFindings, projectConfig)
    : { kept: rawFindings, ignored: [], expired: [] };

  const effectiveFailOn = failOn || projectConfig.policy?.failOn || null;
  const effectiveFailOnIncomplete = failOnIncomplete !== null && failOnIncomplete !== undefined
    ? Boolean(failOnIncomplete)
    : (projectConfig.policy?.failOnIncomplete !== undefined ? Boolean(projectConfig.policy.failOnIncomplete) : null);
  const effectiveAllowIncomplete = Boolean(allowIncomplete || projectConfig.policy?.allowIncomplete);
  const policyResult = evaluatePolicy(findings, {
    failOn: effectiveFailOn,
    failOnLicenses: failOnLicenses || projectConfig.policy?.failOnLicenses || null,
    failOnUnknownLicense: failOnUnknownLicense ?? projectConfig.policy?.failOnUnknownLicense ?? false,
    failOnInvalidLicense: failOnInvalidLicense ?? projectConfig.policy?.failOnInvalidLicense ?? false,
    failOnIncomplete: effectiveFailOnIncomplete,
    allowIncomplete: effectiveAllowIncomplete,
    incomplete
  });

  const healthScore = HealthCalculator.calculate(findings);
  const summary = {
    dockerfiles: manifestScan.dockerfiles.length,
    composeFiles: manifestScan.composeFiles.length,
    imagesInspected: inventories.length,
    osPackages: allOsPackages.length,
    bundledNpmPackages: allBundledNpmPackages.length,
    vulnerablePackages: osVulnSummary.length,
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
    projectName,
    projectVersion,
    projectPath: resolvedTarget,
    durationMs: Date.now() - startMs,
    offline: Boolean(offline),
    incomplete,
    incompleteReasons,
    manifestScan,
    inventories: inventories.map(inv => ({
      source: inv.source,
      imageTag: inv.imageTag,
      distro: inv.distro,
      hasApkDb: Boolean(inv.hasApkDb),
      hasDpkgDb: Boolean(inv.hasDpkgDb),
      hasRpmDb: Boolean(inv.hasRpmDb),
      hasSupportedPkgDb: Boolean(inv.hasSupportedPkgDb),
      osPackageCount: inv.osPackages.length,
      npmPackageCount: inv.npmPackages.length,
      config: inv.config
    })),
    osPackages: allOsPackages,
    bundledNpmPackages: allBundledNpmPackages,
    osVulnerabilities: osVulnSummary,
    findings,
    ignoredFindings,
    expiredIgnores,
    healthScore,
    summary,
    policy: policyResult,
    exitCode
  };
}

function formatFindingTarget(issue) {
  if (issue.metadata?.ecosystem) {
    return `${issue.name}@${issue.version} [${issue.metadata.ecosystem}]`;
  }
  const loc = issue.metadata?.file || issue.name || 'container';
  return Number.isFinite(issue.metadata?.line) ? `${loc}:${issue.metadata.line}` : loc;
}

function renderContainerConsole(report) {
  const s = report.summary;
  console.log('');
  console.log(chalk.bold.cyan(`🐳 DevCompass Container Security (${report.projectName}@${report.projectVersion})`));
  console.log(chalk.gray(
    `Dockerfiles: ${s.dockerfiles} · Compose: ${s.composeFiles} · Images: ${s.imagesInspected} · OS pkgs: ${s.osPackages} · Health: ${report.healthScore.toFixed(1)}/10 · Duration: ${report.durationMs}ms`
  ));
  console.log('');

  if (report.inventories?.length > 0) {
    for (const inv of report.inventories) {
      const distroLabel = inv.distro?.prettyName || inv.distro?.osvEcosystem || 'unknown OS';
      console.log(chalk.cyan(`📦 Image: ${inv.imageTag || inv.source} (${distroLabel}) — ${inv.osPackageCount} OS package(s), ${inv.npmPackageCount} bundled npm package(s)`));
    }
    console.log('');
  }

  if (report.incomplete && report.incompleteReasons?.length > 0) {
    console.log(chalk.yellow(`⚠️  Container scan incomplete: ${report.incompleteReasons.join('; ')}\n`));
  }

  if (report.findings.length === 0) {
    console.log(chalk.green('✅ No container configuration issues or vulnerable OS packages found.\n'));
    return;
  }

  const badge = sev => {
    if (sev === 'CRITICAL') return chalk.bgRed.white(' CRITICAL ');
    if (sev === 'HIGH') return chalk.red('HIGH    ');
    if (sev === 'MEDIUM') return chalk.yellow('MEDIUM  ');
    return chalk.gray('LOW     ');
  };

  for (const item of report.findings) {
    const kevTag = item.metadata?.knownExploited ? chalk.bgRed.white(' KEV ') + ' ' : '';
    const epssTag = typeof item.metadata?.epssScore === 'number' && item.metadata.epssScore > 0
      ? chalk.magenta(`EPSS ${(item.metadata.epssScore * 100).toFixed(1)}% `)
      : '';
    console.log(`${badge(item.severity)} ${kevTag}${chalk.bold(formatFindingTarget(item))} ${epssTag}${chalk.gray(`[${item.ruleId}]`)}`);
    console.log(chalk.gray(`   → ${item.message}`));
    if (item.fix) console.log(chalk.green(`   ↳ Fix: ${item.fix}`));
    console.log('');
  }

  console.log(chalk.bold(
    `Summary: ${s.totalFindings} finding(s) — Critical: ${s.critical}, High: ${s.high}, Medium: ${s.medium}, Low: ${s.low}${s.knownExploited > 0 ? `, CISA KEV: ${s.knownExploited}` : ''}\n`
  ));
}

function renderContainerMarkdown(report) {
  const s = report.summary;
  const lines = [
    `## DevCompass Container Security — ${report.projectName}@${report.projectVersion}`,
    '',
    `- **Health score:** ${report.healthScore.toFixed(1)} / 10`,
    `- **Scanned:** ${s.dockerfiles} Dockerfile(s), ${s.composeFiles} Compose file(s), ${s.imagesInspected} image(s), ${s.osPackages} OS package(s)`,
    `- **Findings:** CRITICAL ${s.critical} · HIGH ${s.high} · MEDIUM ${s.medium} · LOW ${s.low}${s.knownExploited > 0 ? ` · CISA KEV ${s.knownExploited}` : ''}`,
    ''
  ];

  if (report.incomplete && report.incompleteReasons?.length > 0) {
    lines.push(`> ⚠️ **Incomplete scan:** ${report.incompleteReasons.join('; ')}`);
    lines.push('');
  }

  if (report.findings.length === 0) {
    lines.push('No container misconfigurations or vulnerable OS packages found. ✅');
    return lines.join('\n');
  }

  return renderMarkdownOutput(report.findings, {
    projectName: report.projectName,
    projectInfo: `${report.projectName}@${report.projectVersion} (Container)`,
    healthScore: report.healthScore
  }, { returnString: true });
}

function renderContainerReport(report, format = 'console') {
  const fmt = String(format || 'console').toLowerCase();
  const bomPackages = [...(report.osPackages || []), ...(report.bundledNpmPackages || [])];
  const meta = {
    projectName: report.projectName,
    projectVersion: report.projectVersion,
    projectPath: report.projectPath,
    healthScore: report.healthScore
  };

  if (fmt === 'json') {
    const json = JSON.stringify(report, null, 2);
    console.log(json);
    return json;
  }
  if (fmt === 'sarif') {
    const sarif = buildSarifLog(report.findings, meta, { ignoredFindings: report.ignoredFindings });
    const out = JSON.stringify(sarif, null, 2);
    console.log(out);
    return out;
  }
  if (fmt === 'cyclonedx' || fmt === 'sbom') {
    const bom = buildCycloneDxBom(report.findings, meta, {
      ignoredFindings: report.ignoredFindings,
      extraPackages: bomPackages
    });
    const out = JSON.stringify(bom, null, 2);
    console.log(out);
    return out;
  }
  if (fmt === 'spdx') {
    const doc = buildSpdxBom(report.findings, meta, { extraPackages: bomPackages });
    const out = JSON.stringify(doc, null, 2);
    console.log(out);
    return out;
  }
  if (fmt === 'markdown' || fmt === 'md') {
    const md = renderContainerMarkdown(report);
    console.log(md);
    return md;
  }

  renderContainerConsole(report);
  return '';
}

module.exports = {
  analyzeContainer,
  renderContainerConsole,
  renderContainerMarkdown,
  renderContainerReport,
  queryOsvForPackages,
  extractFixedVersionForPkg
};

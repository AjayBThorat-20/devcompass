// src/features/preinstall/preinstall.checker.js
//
// Pre-install package protection engine. Inspects candidate npm specs BEFORE
// `npm install` writes node_modules or runs lifecycle hooks:
// - Slopsquatting / non-existent package detection (404 + typosquat hints)
// - Typosquatting download-ratio check against popular packages
// - Static inspection of preinstall/install/postinstall/prepare scripts
// - Unpinned http:// and git:// source URL checks (both candidate & deps)
// - OSV CVE lookup enriched with CISA KEV + FIRST EPSS
// - Recursive SPDX license policy & invalid/unknown license checks
// - Maintainer transfer, unpacked tarball size jump, deprecation & provenance

const registryClient = require('../../shared/services/registry-client');
const osvClient = require('../cve/osv.client');
const { annotateExploitRisk, compareByExploitRisk } = require('../cve/exploit-risk.service');
const dynamicSecurity = require('../quality/dynamic-security.service');
const { analyzeScriptString, scanManifestSources, scanRegistrySignals } = require('../security/script-scanner');
const { classifyLicenseStatus, isLicenseBlocked, validateFailOn, EXIT_CODES } = require('../../core/services/policy-gate');
const { loadProjectConfig } = require('../../core/config/project-config');
const { getSeverityWeight } = require('../../core/utils/severity');
const { parsePackageSpec, resolveTargetVersion } = require('./package-spec');

const INSTALL_HOOKS = ['preinstall', 'install', 'postinstall', 'prepare'];
const NEW_PACKAGE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

function determineThresholdBlocker(severity, knownExploited, failOnLevel) {
  if (!failOnLevel) return false;
  if (failOnLevel === 'kev') return Boolean(knownExploited);
  return getSeverityWeight(severity) >= getSeverityWeight(failOnLevel.toUpperCase());
}

function summarizeVerdict(findings, incomplete, { failOn = 'high', strict = false, failOnIncomplete = false } = {}) {
  const effectiveLevel = validateFailOn(failOn) || 'high';
  const hasBlockingFinding = findings.some(f => (
    f.blocking === true
    || (f.blocking !== false && determineThresholdBlocker(f.severity, f.knownExploited, effectiveLevel))
  ));

  let verdict = 'allow';
  if (hasBlockingFinding) verdict = 'block';
  else if (findings.length > 0 || incomplete) verdict = 'warn';

  let exitCode = EXIT_CODES.PASS;
  if (verdict === 'block') exitCode = EXIT_CODES.POLICY_VIOLATION;
  else if (incomplete && failOnIncomplete) exitCode = EXIT_CODES.INCOMPLETE;
  else if (strict && verdict === 'warn') exitCode = EXIT_CODES.POLICY_VIOLATION;

  return { verdict, exitCode };
}

function buildRemoteSpecReport(parsed, rawSpec) {
  const findings = [];
  if (parsed.isUnsafeSource) {
    findings.push({
      ruleId: 'unpinned-source',
      severity: 'HIGH',
      blocking: true,
      message: `Unpinned/insecure ${parsed.sourceType}:// source "${rawSpec}" lacks registry integrity and TLS verification`,
      fix: 'Install a versioned package from https://registry.npmjs.org instead'
    });
  } else {
    findings.push({
      ruleId: 'unverified-remote-source',
      severity: 'MEDIUM',
      blocking: false,
      message: `Direct remote package URL "${rawSpec}" bypasses npm registry provenance and version telemetry`
    });
  }
  return {
    spec: rawSpec,
    package: parsed.name,
    version: null,
    verdict: parsed.isUnsafeSource ? 'block' : 'warn',
    incomplete: false,
    findings,
    installScripts: [],
    vulnerabilities: [],
    license: null,
    provenance: false
  };
}

function inspectCandidateScripts(versionMeta) {
  const scripts = versionMeta?.scripts && typeof versionMeta.scripts === 'object' ? versionMeta.scripts : {};
  const installScripts = [];
  const findings = [];

  for (const hook of INSTALL_HOOKS) {
    const cmd = typeof scripts[hook] === 'string' ? scripts[hook].trim() : '';
    if (!cmd) continue;
    const hits = analyzeScriptString(cmd);
    const truncated = cmd.length > 160 ? `${cmd.slice(0, 157)}...` : cmd;
    installScripts.push({ hook, command: truncated, suspicious: hits.length > 0, indicators: hits.map(h => h.ruleId) });
    if (hits.length > 0) {
      const topSeverity = hits.some(h => h.severity === 'CRITICAL') ? 'CRITICAL' : 'HIGH';
      findings.push({
        ruleId: 'suspicious-script',
        severity: topSeverity,
        blocking: true,
        hook,
        command: truncated,
        indicators: hits.map(h => h.ruleId),
        message: `Suspicious ${hook} script: ${hits.map(h => h.reason).join('; ')}`
      });
    } else {
      findings.push({
        ruleId: 'install-script',
        severity: 'MEDIUM',
        blocking: false,
        hook,
        command: truncated,
        message: `Package defines ${hook} lifecycle script (${truncated})`
      });
    }
  }

  return { installScripts, findings };
}

function resolveEffectivePolicy(options = {}) {
  const {
    projectPath = process.cwd(),
    failOn = null,
    failOnLicenses = null,
    failOnUnknownLicense = null,
    failOnInvalidLicense = null
  } = options;

  const projectConfig = loadProjectConfig(projectPath);

  return {
    failOn: validateFailOn(failOn) || projectConfig?.failOn?.severity || 'high',
    failOnLicenses: failOnLicenses && failOnLicenses.length > 0 ? failOnLicenses : (projectConfig?.failOn?.licenses || []),
    failOnUnknownLicense: failOnUnknownLicense !== null
      ? Boolean(failOnUnknownLicense)
      : Boolean(projectConfig?.policy?.failOnUnknownLicense),
    failOnInvalidLicense: failOnInvalidLicense !== null
      ? Boolean(failOnInvalidLicense)
      : Boolean(projectConfig?.policy?.failOnInvalidLicense)
  };
}

async function checkPackageBeforeInstall(rawSpec, options = {}) {
  const {
    offline = false,
    useCache = true,
    strict = false,
    failOnIncomplete = false,
    nowMs = Date.now(),
    fetchPackument = pkg => registryClient.fetchRawPackument(pkg),
    queryOsv = (name, ver) => osvClient.queryPackage(name, ver),
    annotateExploits = (vulns, opts) => annotateExploitRisk(vulns, opts),
    checkTyposquat = name => dynamicSecurity.checkTyposquattingRisk(name)
  } = options;

  const parsed = parsePackageSpec(rawSpec);
  const policy = resolveEffectivePolicy(options);

  if (parsed.isRemoteUrl) {
    const remote = buildRemoteSpecReport(parsed, rawSpec);
    const { verdict, exitCode } = summarizeVerdict(remote.findings, false, { failOn: policy.failOn, strict, failOnIncomplete });
    return { ...remote, verdict, exitCode };
  }

  if (offline) {
    const findings = [];
    const typoMatch = dynamicSecurity.checkTyposquatting(parsed.name);
    if (typoMatch) {
      findings.push({
        ruleId: 'typosquat-name-match',
        severity: 'MEDIUM',
        blocking: false,
        message: `Package name resembles popular package "${typoMatch.similarTo}" (download telemetry skipped offline)`
      });
    }
    const { verdict, exitCode } = summarizeVerdict(findings, true, { failOn: policy.failOn, strict, failOnIncomplete });
    return {
      spec: rawSpec,
      package: parsed.name,
      version: parsed.requestedSpec || 'unknown',
      verdict,
      exitCode,
      incomplete: true,
      incompleteReason: 'Offline mode — skipped npm registry and OSV checks',
      findings,
      installScripts: [],
      vulnerabilities: [],
      license: null,
      provenance: false
    };
  }

  let incomplete = false;
  const incompleteReasons = [];
  const findings = [];

  const packumentResult = await fetchPackument(parsed.name);
  if (packumentResult.found === false) {
    const lookalike = dynamicSecurity.checkTyposquatting(parsed.name);
    findings.push({
      ruleId: 'package-not-found',
      severity: 'CRITICAL',
      blocking: true,
      message: lookalike
        ? `Package "${parsed.name}" does not exist on npm — looks like a typo of "${lookalike.similarTo}" (possible slopsquatting / hallucinated package)`
        : `Package "${parsed.name}" does not exist on the npm registry (possible hallucinated package or slopsquatting target)`
    });
    const { verdict, exitCode } = summarizeVerdict(findings, false, { failOn: policy.failOn, strict, failOnIncomplete });
    return {
      spec: rawSpec,
      package: parsed.name,
      version: null,
      verdict,
      exitCode,
      incomplete: false,
      findings,
      installScripts: [],
      vulnerabilities: [],
      license: null,
      provenance: false
    };
  }

  if (packumentResult.found === null || !packumentResult.packument) {
    incomplete = true;
    incompleteReasons.push(packumentResult.error || 'Could not reach npm registry');
    const { verdict, exitCode } = summarizeVerdict(findings, true, { failOn: policy.failOn, strict, failOnIncomplete });
    return {
      spec: rawSpec,
      package: parsed.name,
      version: parsed.requestedSpec || 'unknown',
      verdict,
      exitCode,
      incomplete: true,
      incompleteReason: incompleteReasons.join('; '),
      findings,
      installScripts: [],
      vulnerabilities: [],
      license: null,
      provenance: false
    };
  }

  const packument = packumentResult.packument;
  const resolved = resolveTargetVersion(packument, parsed.requestedSpec);
  if (!resolved) {
    findings.push({
      ruleId: 'version-not-found',
      severity: 'HIGH',
      blocking: true,
      message: `No published version of "${parsed.name}" satisfies "${parsed.requestedSpec || 'latest'}"`
    });
    const { verdict, exitCode } = summarizeVerdict(findings, false, { failOn: policy.failOn, strict, failOnIncomplete });
    return {
      spec: rawSpec,
      package: parsed.name,
      version: null,
      verdict,
      exitCode,
      incomplete: false,
      findings,
      installScripts: [],
      vulnerabilities: [],
      license: null,
      provenance: false
    };
  }

  const { version, versionMeta } = resolved;
  const supplyChain = registryClient.extractSupplyChainMetadata(packument, version);

  // 1. Static lifecycle install script & dependency source inspection before install
  const { installScripts, findings: scriptFindings } = inspectCandidateScripts(versionMeta);
  findings.push(...scriptFindings);

  for (const srcWarn of scanManifestSources(versionMeta)) {
    findings.push({
      ruleId: 'unpinned-source',
      severity: 'HIGH',
      blocking: true,
      message: srcWarn.description,
      fix: srcWarn.fix
    });
  }

  // 2. Deprecated version & newly-published package without provenance
  if (versionMeta.deprecated) {
    findings.push({
      ruleId: 'deprecated',
      severity: 'MEDIUM',
      blocking: false,
      message: `Version ${parsed.name}@${version} is deprecated: ${versionMeta.deprecated}`
    });
  }

  const createdAt = packument.time?.created ? new Date(packument.time.created).getTime() : NaN;
  if (Number.isFinite(createdAt) && nowMs - createdAt >= 0 && nowMs - createdAt <= NEW_PACKAGE_WINDOW_MS && !supplyChain.hasProvenance) {
    const ageDays = Math.max(0, Math.floor((nowMs - createdAt) / (24 * 60 * 60 * 1000)));
    findings.push({
      ruleId: 'newly-published',
      severity: 'MEDIUM',
      blocking: false,
      message: `Package "${parsed.name}" was created ${ageDays} day(s) ago without npm provenance attestations`
    });
  }

  // 3. Maintainer transfer and unpacked tarball size jump signals
  const telemetryWarnings = scanRegistrySignals(new Map([[parsed.name, { version, supplyChain }]]), { nowMs });
  for (const warn of telemetryWarnings) {
    findings.push({
      ruleId: warn.type,
      severity: (warn.severity || 'medium').toUpperCase(),
      blocking: false,
      message: warn.description,
      fix: warn.fix
    });
  }

  // 4. License policy gate
  const pkgLicense = versionMeta.license ?? packument.license ?? null;
  const licenseStatus = classifyLicenseStatus(pkgLicense);
  const licenseBlocked = isLicenseBlocked(pkgLicense, policy.failOnLicenses, {
    failOnUnknownLicense: policy.failOnUnknownLicense,
    failOnInvalidLicense: policy.failOnInvalidLicense
  });
  if (licenseBlocked) {
    findings.push({
      ruleId: 'license',
      severity: 'HIGH',
      blocking: true,
      license: licenseStatus.expression,
      licenseStatus: licenseStatus.status,
      message: `License "${licenseStatus.expression}" (${licenseStatus.status}) violates configured license policy`
    });
  }

  // 5. Concurrent OSV + KEV/EPSS vulnerability query and typosquat download verification
  const [osvRes, typoRes] = await Promise.all([
    queryOsv(parsed.name, version),
    checkTyposquat(parsed.name)
  ]);

  let vulnerabilities = [];
  if (osvRes?.error) {
    incomplete = true;
    incompleteReasons.push(`OSV lookup failed: ${osvRes.error}`);
  } else if (Array.isArray(osvRes?.vulnerabilities) && osvRes.vulnerabilities.length > 0) {
    vulnerabilities = await annotateExploits(osvRes.vulnerabilities, { useCache });
    vulnerabilities.sort(compareByExploitRisk);
    for (const v of vulnerabilities) {
      const sev = v.knownExploited ? 'CRITICAL' : (v.severity || 'MEDIUM').toUpperCase();
      findings.push({
        ruleId: 'vuln',
        advisoryId: v.id,
        severity: sev,
        knownExploited: Boolean(v.knownExploited),
        epssScore: v.epssScore ?? null,
        cvssScore: v.cvssScore ?? null,
        fixedVersions: Array.isArray(v.fixedVersions) ? v.fixedVersions : [],
        blocking: determineThresholdBlocker(sev, v.knownExploited, policy.failOn),
        message: `${v.id} (${sev}${v.knownExploited ? ', CISA KEV' : ''}): ${v.summary || 'Known vulnerability'}`
      });
    }
  }

  if (typoRes) {
    if (typoRes.unverified) {
      incomplete = true;
      incompleteReasons.push(`Download counts unavailable for typosquat verification near "${typoRes.similarTo}"`);
      findings.push({
        ruleId: 'typosquat-unverified',
        severity: 'MEDIUM',
        blocking: false,
        message: `Package name is 1 edit away from popular "${typoRes.similarTo}" (download check could not verify)`
      });
    } else {
      findings.push({
        ruleId: 'typosquat',
        severity: 'HIGH',
        blocking: true,
        similarTo: typoRes.similarTo,
        downloads: typoRes.downloads,
        popularDownloads: typoRes.popularDownloads,
        message: `${typoRes.warning} (${typoRes.downloads.toLocaleString('en-US')}/mo vs ${typoRes.popularDownloads.toLocaleString('en-US')}/mo for "${typoRes.similarTo}")`
      });
    }
  }

  const { verdict, exitCode } = summarizeVerdict(findings, incomplete, {
    failOn: policy.failOn,
    strict,
    failOnIncomplete
  });

  return {
    spec: rawSpec,
    package: parsed.name,
    version,
    verdict,
    exitCode,
    incomplete,
    ...(incompleteReasons.length > 0 ? { incompleteReason: incompleteReasons.join('; ') } : {}),
    license: licenseStatus.expression,
    provenance: Boolean(supplyChain.hasProvenance),
    deprecated: versionMeta.deprecated || null,
    installScripts,
    vulnerabilities,
    findings
  };
}

async function checkPackagesBeforeInstall(rawSpecs, options = {}) {
  if (!Array.isArray(rawSpecs) || rawSpecs.length === 0) {
    throw new Error('At least one package name or spec is required');
  }
  const results = [];
  for (const spec of rawSpecs) {
    results.push(await checkPackageBeforeInstall(spec, options));
  }

  const blocked = results.filter(r => r.verdict === 'block').length;
  const warned = results.filter(r => r.verdict === 'warn').length;
  const allowed = results.filter(r => r.verdict === 'allow').length;
  const incomplete = results.some(r => r.incomplete);

  let verdict = 'allow';
  if (blocked > 0) verdict = 'block';
  else if (warned > 0 || incomplete) verdict = 'warn';

  let exitCode = EXIT_CODES.PASS;
  if (blocked > 0) exitCode = EXIT_CODES.POLICY_VIOLATION;
  else if (incomplete && options.failOnIncomplete) exitCode = EXIT_CODES.INCOMPLETE;
  else if (options.strict && verdict === 'warn') exitCode = EXIT_CODES.POLICY_VIOLATION;

  return {
    verdict,
    exitCode,
    incomplete,
    summary: { total: results.length, blocked, warned, allowed },
    results
  };
}

module.exports = { checkPackageBeforeInstall, checkPackagesBeforeInstall };

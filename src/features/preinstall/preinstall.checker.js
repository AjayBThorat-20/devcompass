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
const httpClient = require('../../shared/utils/http-client');
const osvClient = require('../cve/osv.client');
const { annotateExploitRisk, compareByExploitRisk } = require('../cve/exploit-risk.service');
const dynamicSecurity = require('../quality/dynamic-security.service');
const { analyzeScriptString, scanManifestSources, scanRegistrySignals } = require('../security/script-scanner');
const { verifyPackageProvenance } = require('../security/provenance.verifier');
const { parseInstallScriptTargets, scanTarballBufferAsync } = require('../security/source-scanner');
const {
  detectSlopsquattingNamePattern,
  detectDependencyConfusionRisk,
  evaluateCompoundPackageRisk
} = require('../security/slopsquatting.detector');
const { classifyLicenseStatus, isLicenseBlocked, validateFailOn, EXIT_CODES } = require('../../core/services/policy-gate');
const { loadProjectConfig } = require('../../core/config/project-config');
const { resolveEffectivePolicy: resolveCentralEffectivePolicy } = require('../../core/config/org-policy');
const { getLocalWorkspaceNames } = require('../../core/graph/workspaces');
const { getSeverityWeight } = require('../../core/utils/severity');
const { parsePackageSpec, resolveTargetVersion } = require('./package-spec');
const { resolveDependencyTree } = require('./tree-resolver');

const INSTALL_HOOKS = ['preinstall', 'install', 'postinstall', 'prepare'];
const NEW_PACKAGE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_TARBALL_BYTES = 50 * 1024 * 1024;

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

function buildRemoteSpecReport(parsed, rawSpec, { install = false, allowRemote = false } = {}) {
  const findings = [];
  if (parsed.isUnsafeSource) {
    findings.push({
      ruleId: 'unpinned-source',
      severity: 'HIGH',
      blocking: true,
      message: `Unpinned/insecure ${parsed.sourceType}:// source "${rawSpec}" lacks registry integrity and TLS verification`,
      fix: 'Install a versioned package from https://registry.npmjs.org instead'
    });
  } else if (install && !allowRemote) {
    findings.push({
      ruleId: 'unverified-remote-source',
      severity: 'HIGH',
      blocking: true,
      message: `Direct remote package URL "${rawSpec}" cannot be installed with --install unless --allow-remote is passed`,
      fix: 'Install a versioned package from https://registry.npmjs.org or pass --allow-remote explicitly'
    });
  } else {
    findings.push({
      ruleId: 'unverified-remote-source',
      severity: 'MEDIUM',
      blocking: false,
      message: `Direct remote package URL "${rawSpec}" bypasses npm registry provenance and version telemetry`
    });
  }
  const hasBlocking = findings.some(f => f.blocking);
  return {
    spec: rawSpec,
    package: parsed.name,
    version: null,
    verdict: hasBlocking ? 'block' : 'warn',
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
    failOnInvalidLicense = null,
    orgPolicy = null,
    teamPolicy = null,
    jobPolicy = null,
    allowIncomplete = null,
    failOnIncomplete = null
  } = options;

  const projectConfig = loadProjectConfig(projectPath);
  const eff = resolveCentralEffectivePolicy({
    projectPath,
    projectConfig,
    orgPolicy,
    teamPolicy,
    rawOptions: {
      failOn,
      failOnLicenses,
      failOnUnknownLicense,
      failOnInvalidLicense,
      allowIncomplete,
      failOnIncomplete,
      jobPolicy
    },
    contextSource: 'preinstall'
  });

  return {
    failOn: eff.effectiveFailOn || 'high',
    failOnLicenses: [...eff.effectiveFailOnLicenses],
    failOnUnknownLicense: eff.effectiveFailOnUnknownLicense,
    failOnInvalidLicense: eff.effectiveFailOnInvalidLicense,
    requiresStrict: eff.requiresStrict,
    failOnIncomplete: eff.requiresStrict ? true : Boolean(failOnIncomplete || eff.effectiveFailOnIncomplete),
    allowIncomplete: eff.requiresStrict ? false : Boolean(eff.effectiveAllowIncomplete),
    waiverViolations: [...eff.waiverViolations],
    policyViolations: [...eff.policyViolations],
    origins: eff.origins,
    compliant: eff.compliant
  };
}

async function defaultFetchTarball(tarballUrl, { maxBytes = DEFAULT_MAX_TARBALL_BYTES, timeoutMs = 30000 } = {}) {
  const controller = new AbortController();
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : DEFAULT_MAX_TARBALL_BYTES;
  const response = await httpClient.get(tarballUrl, {
    responseType: 'stream',
    timeout: timeoutMs,
    signal: controller.signal,
    headers: { 'User-Agent': 'devcompass-cli' }
  });

  const contentLengthRaw = typeof response.headers?.get === 'function'
    ? response.headers.get('content-length')
    : response.headers?.['content-length'];
  const contentLength = Number(contentLengthRaw);
  if (Number.isFinite(contentLength) && contentLength > limit) {
    controller.abort();
    if (response.data && typeof response.data.cancel === 'function') {
      await response.data.cancel().catch(() => {});
    } else if (response.data && typeof response.data.destroy === 'function') {
      response.data.destroy();
    }
    throw new Error(`Tarball download aborted: Content-Length (${contentLength} bytes) exceeds limit (${limit} bytes)`);
  }

  const body = response.data;
  if (!body) return Buffer.alloc(0);
  if (Buffer.isBuffer(body)) {
    if (body.length > limit) {
      throw new Error(`Tarball download aborted: payload (${body.length} bytes) exceeds limit (${limit} bytes)`);
    }
    return body;
  }

  const chunks = [];
  let totalBytes = 0;

  if (typeof body.getReader === 'function') {
    const reader = body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
        totalBytes += buf.length;
        if (totalBytes > limit) {
          controller.abort();
          await reader.cancel().catch(() => {});
          throw new Error(`Tarball download aborted: stream exceeded limit (${limit} bytes)`);
        }
        chunks.push(buf);
      }
    } finally {
      if (typeof reader.releaseLock === 'function') {
        try { reader.releaseLock(); } catch { /* ignore */ }
      }
    }
    return Buffer.concat(chunks, totalBytes);
  }

  for await (const rawChunk of body) {
    const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
    totalBytes += buf.length;
    if (totalBytes > limit) {
      controller.abort();
      if (typeof body.destroy === 'function') body.destroy();
      throw new Error(`Tarball download aborted: stream exceeded limit (${limit} bytes)`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, totalBytes);
}

async function checkPackageBeforeInstall(rawSpec, options = {}) {
  const {
    offline = false,
    useCache = true,
    strict = false,
    failOnIncomplete = false,
    inspectSource = false,
    install = false,
    allowRemote = false,
    nowMs = Date.now(),
    fetchPackument = (pkg, opts) => registryClient.fetchRawPackument(pkg, opts),
    queryOsv = (name, ver) => osvClient.queryPackage(name, ver),
    annotateExploits = (vulns, opts) => annotateExploitRisk(vulns, opts),
    checkTyposquat = name => dynamicSecurity.checkTyposquattingRisk(name),
    fetchDownloads = null,
    fetchAttestations = undefined,
    trustedRoot = null,
    trustMaterial = null,
    verifyTrustChain = true,
    expectedSan = null,
    expectedIssuer = undefined,
    tufCachePath = null,
    expectedIntegrity = null,
    maxTarballBytes = DEFAULT_MAX_TARBALL_BYTES,
    maxScanFiles = 25,
    maxScanFileBytes = undefined,
    maxScanDecompressedBytes = undefined,
    localWorkspaceNames = null,
    fetchTarball = (url, opts) => defaultFetchTarball(url, opts)
  } = options;

  const projectPath = options.projectPath || process.cwd();
  const workspaceNames = Array.isArray(localWorkspaceNames)
    ? localWorkspaceNames
    : getLocalWorkspaceNames(projectPath);

  const parsed = parsePackageSpec(rawSpec);
  const policy = resolveEffectivePolicy(options);
  const effectiveStrict = Boolean(strict || policy.requiresStrict);
  const effectiveFailOnIncomplete = Boolean(failOnIncomplete || policy.failOnIncomplete);

  if (parsed.isRemoteUrl) {
    const remote = buildRemoteSpecReport(parsed, rawSpec, { install, allowRemote });
    if (policy.waiverViolations.length > 0 || policy.policyViolations.length > 0) {
      for (const v of [...policy.waiverViolations, ...policy.policyViolations]) {
        remote.findings.push({ ruleId: 'policy-hierarchy-violation', severity: 'HIGH', blocking: true, message: v });
      }
    }
    const { verdict, exitCode } = summarizeVerdict(remote.findings, false, { failOn: policy.failOn, strict: effectiveStrict, failOnIncomplete: effectiveFailOnIncomplete });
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
    for (const v of [...policy.waiverViolations, ...policy.policyViolations]) {
      findings.push({ ruleId: 'policy-hierarchy-violation', severity: 'HIGH', blocking: true, message: v });
    }
    const { verdict, exitCode } = summarizeVerdict(findings, true, { failOn: policy.failOn, strict: effectiveStrict, failOnIncomplete: effectiveFailOnIncomplete });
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
  for (const v of [...policy.waiverViolations, ...policy.policyViolations]) {
    findings.push({ ruleId: 'policy-hierarchy-violation', severity: 'HIGH', blocking: true, message: v });
  }

  const packumentResult = await fetchPackument(parsed.name, { projectPath, env: options.env });
  if (packumentResult.found === false) {
    const lookalike = dynamicSecurity.checkTyposquatting(parsed.name);
    const slopPattern = !lookalike ? detectSlopsquattingNamePattern(parsed.name) : null;
    const hintTarget = lookalike?.similarTo || slopPattern?.similarTo || null;
    const confusion = detectDependencyConfusionRisk(parsed.name, {
      existsOnRegistry: false,
      localWorkspaceNames: workspaceNames
    });

    findings.push({
      ruleId: 'package-not-found',
      severity: 'CRITICAL',
      blocking: true,
      ...(hintTarget ? { similarTo: hintTarget } : {}),
      message: hintTarget
        ? `Package "${parsed.name}" does not exist on npm — looks like "${hintTarget}" (${slopPattern ? slopPattern.reason : 'possible slopsquatting / hallucinated package'})`
        : `Package "${parsed.name}" does not exist on the npm registry (possible hallucinated package or slopsquatting target)`
    });
    if (confusion) {
      findings.push({
        ruleId: 'dependency-confusion',
        severity: 'HIGH',
        blocking: true,
        message: confusion.reason
      });
    }
    const { verdict, exitCode } = summarizeVerdict(findings, false, { failOn: policy.failOn, strict: effectiveStrict, failOnIncomplete: effectiveFailOnIncomplete });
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
      provenance: false,
      provenanceVerified: false
    };
  }

  if (packumentResult.found === null || !packumentResult.packument) {
    incomplete = true;
    incompleteReasons.push(packumentResult.error || 'Could not reach npm registry');
    const { verdict, exitCode } = summarizeVerdict(findings, true, { failOn: policy.failOn, strict: effectiveStrict, failOnIncomplete: effectiveFailOnIncomplete });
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
    const { verdict, exitCode } = summarizeVerdict(findings, false, { failOn: policy.failOn, strict: effectiveStrict, failOnIncomplete: effectiveFailOnIncomplete });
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

  if (expectedIntegrity && supplyChain.integrity && expectedIntegrity !== supplyChain.integrity) {
    findings.push({
      ruleId: 'integrity-mismatch',
      severity: 'CRITICAL',
      blocking: true,
      message: `Resolved lockfile integrity for ${parsed.name}@${version} does not match registry dist.integrity`
    });
  }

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

  // 3. Maintainer transfer, unpacked tarball size jump & provenance downgrade signals
  const telemetryWarnings = scanRegistrySignals(new Map([[parsed.name, { version, supplyChain }]]), { nowMs });
  for (const warn of telemetryWarnings) {
    findings.push({
      ruleId: warn.type,
      severity: (warn.severity || 'medium').toUpperCase(),
      blocking: warn.type === 'provenance-downgrade',
      message: warn.description,
      fix: warn.fix
    });
  }

  // 3b. Internal dependency-confusion check for public packages
  const publicConfusion = detectDependencyConfusionRisk(parsed.name, {
    existsOnRegistry: true,
    declaredRepoUrl: supplyChain.repositoryUrl,
    hasProvenance: Boolean(supplyChain.hasProvenance),
    localWorkspaceNames: workspaceNames
  });
  if (publicConfusion) {
    findings.push({
      ruleId: 'dependency-confusion',
      severity: 'HIGH',
      blocking: true,
      message: publicConfusion.reason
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

  // 5. Concurrent OSV + KEV/EPSS query, typosquat download check, cryptographic provenance verification & optional tarball scan
  const localHookTargets = parseInstallScriptTargets(versionMeta.scripts);
  const shouldScanTarball = Boolean(supplyChain.tarballUrl && (inspectSource || localHookTargets.length > 0));

  const provenancePromise = supplyChain.attestationUrl
    ? verifyPackageProvenance({
      packageName: parsed.name,
      version,
      attestationUrl: supplyChain.attestationUrl,
      integrity: supplyChain.integrity,
      declaredRepoUrl: supplyChain.repositoryUrl,
      offline,
      verifyTrustChain,
      trustedRoot,
      trustMaterial,
      expectedSan,
      expectedIssuer,
      tufCachePath,
      ...(fetchAttestations ? { fetchAttestations } : {})
    })
    : Promise.resolve({ present: Boolean(supplyChain.hasProvenance), verified: null, status: supplyChain.hasProvenance ? 'declared' : 'missing', errors: [] });

  const tarballPromise = shouldScanTarball
    ? Promise.resolve()
      .then(() => fetchTarball(supplyChain.tarballUrl, { maxBytes: maxTarballBytes }))
      .then(async buf => ({
        ok: true,
        scan: await scanTarballBufferAsync(buf, {
          integrity: supplyChain.integrity,
          maxFiles: maxScanFiles,
          ...(maxScanFileBytes !== undefined ? { maxFileBytes: maxScanFileBytes } : {}),
          ...(maxScanDecompressedBytes !== undefined ? { maxDecompressedBytes: maxScanDecompressedBytes } : {})
        })
      }))
      .catch(err => ({ ok: false, error: err.message || 'Could not download/scan package tarball' }))
    : Promise.resolve(null);

  const [osvRes, typoRes, provenanceDetails, tarballResult] = await Promise.all([
    queryOsv(parsed.name, version),
    checkTyposquat(parsed.name),
    provenancePromise,
    tarballPromise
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

  let candidateDownloads = typoRes?.downloads ?? null;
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
  } else {
    const slopPattern = detectSlopsquattingNamePattern(parsed.name);
    if (slopPattern && (typeof fetchDownloads === 'function' || !options.checkTyposquat)) {
      const dlFn = fetchDownloads || (name => dynamicSecurity.fetchDownloadsLastMonth(name));
      const [dl, popDl] = await Promise.all([dlFn(parsed.name), dlFn(slopPattern.similarTo)]);
      if (typeof dl === 'number') candidateDownloads = dl;
      if (typeof dl === 'number' && typeof popDl === 'number' && dl < 100000 && popDl >= Math.max(dl, 1) * 50) {
        findings.push({
          ruleId: 'typosquat',
          severity: 'HIGH',
          blocking: true,
          similarTo: slopPattern.similarTo,
          downloads: dl,
          popularDownloads: popDl,
          message: `Possible slopsquatting (${slopPattern.reason}; ${dl.toLocaleString('en-US')}/mo vs ${popDl.toLocaleString('en-US')}/mo for "${slopPattern.similarTo}")`
        });
      }
    }
  }

  // Provenance cryptographic failure & incomplete checks
  if (provenanceDetails && ['invalid', 'digest-mismatch', 'repo-mismatch', 'identity-mismatch', 'untrusted-chain'].includes(provenanceDetails.status)) {
    findings.push({
      ruleId: 'provenance-mismatch',
      severity: (provenanceDetails.status === 'repo-mismatch' || provenanceDetails.status === 'identity-mismatch') ? 'HIGH' : 'CRITICAL',
      blocking: true,
      message: `Provenance verification failed (${provenanceDetails.status}): ${provenanceDetails.errors.join('; ')}`
    });
  } else if (provenanceDetails && provenanceDetails.present && (provenanceDetails.incomplete || provenanceDetails.status === 'incomplete' || provenanceDetails.status === 'unverified')) {
    incomplete = true;
    incompleteReasons.push(provenanceDetails.errors?.[0] || `Provenance verification incomplete (${provenanceDetails.status})`);
  }

  // Tarball in-memory source & SRI integrity findings
  let tarballScanned = false;
  let scanTruncated = false;
  let tarballSourceHits = [];
  if (tarballResult) {
    if (!tarballResult.ok) {
      incomplete = true;
      incompleteReasons.push(`Tarball source scan failed: ${tarballResult.error}`);
    } else {
      tarballScanned = true;
      tarballSourceHits = tarballResult.scan.findings || [];
      if (tarballResult.scan.truncated || tarballResult.scan.incomplete) {
        scanTruncated = true;
        incomplete = true;
        const reasons = Array.isArray(tarballResult.scan.truncatedReasons) && tarballResult.scan.truncatedReasons.length > 0
          ? tarballResult.scan.truncatedReasons.join(', ')
          : 'limits_exceeded';
        incompleteReasons.push(`Tarball source scan truncated (${reasons})`);
      }
      if (tarballResult.scan.integrityMismatch) {
        findings.push({
          ruleId: 'malicious-source',
          severity: 'CRITICAL',
          blocking: true,
          message: tarballSourceHits[0]?.reason || 'Tarball SHA digest mismatch'
        });
      } else {
        for (const hit of tarballSourceHits) {
          findings.push({
            ruleId: 'malicious-source',
            severity: hit.severity || 'HIGH',
            blocking: true,
            indicators: [hit.ruleId],
            message: `${hit.reason} (${hit.file}:${hit.line})`
          });
        }
      }
    }
  }

  // Correlated multi-signal compound risk escalation
  const compound = evaluateCompoundPackageRisk({
    packageName: parsed.name,
    version,
    createdAt: supplyChain.createdAt,
    versionCount: supplyChain.versionCount,
    hasRepository: supplyChain.hasRepository,
    hasProvenance: Boolean(supplyChain.hasProvenance),
    installScripts,
    hasLocalScriptTarget: localHookTargets.length > 0,
    sourceFindings: tarballSourceHits,
    downloads: candidateDownloads,
    maintainerTransfer: supplyChain.maintainerTransfer,
    sizeJumpRatio: supplyChain.sizeJumpRatio,
    nowMs
  });
  if (compound) {
    findings.push({
      ruleId: compound.ruleId,
      severity: compound.severity,
      blocking: compound.blocking,
      indicators: compound.signals,
      message: compound.message
    });
  }

  const { verdict, exitCode } = summarizeVerdict(findings, incomplete, {
    failOn: policy.failOn,
    strict: effectiveStrict,
    failOnIncomplete: effectiveFailOnIncomplete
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
    integrity: supplyChain.integrity || null,
    provenance: Boolean(supplyChain.hasProvenance),
    provenanceVerified: provenanceDetails ? Boolean(provenanceDetails.complete) : null,
    provenanceTrusted: provenanceDetails ? Boolean(provenanceDetails.complete) : null,
    provenanceStatus: provenanceDetails?.status || (supplyChain.hasProvenance ? 'declared' : 'missing'),
    ...(provenanceDetails?.present ? {
      signatureValid: provenanceDetails.signatureValid,
      signatureVerified: Boolean(provenanceDetails.signatureVerified),
      chainTrusted: provenanceDetails.chainTrusted,
      identityMatched: provenanceDetails.identityMatched,
      digestMatched: provenanceDetails.digestMatched,
      provenanceComplete: provenanceDetails.complete,
      provenanceDetails
    } : {}),
    tarballScanned,
    scanTruncated,
    deprecated: versionMeta.deprecated || null,
    installScripts,
    vulnerabilities,
    findings
  };
}

async function runConcurrentMap(items, concurrency, workerFn) {
  const output = new Array(items.length);
  let cursor = 0;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const workers = Array.from({ length: limit }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      output[idx] = await workerFn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return output;
}

async function checkPackagesBeforeInstall(rawSpecs, options = {}) {
  if (!Array.isArray(rawSpecs) || rawSpecs.length === 0) {
    throw new Error('At least one package name or spec is required');
  }

  const singleOpts = { ...options, skipTreeResolution: true, resolveTree: null, lockfileResolver: null };
  const results = [];
  for (const spec of rawSpecs) {
    results.push(await checkPackageBeforeInstall(spec, singleOpts));
  }

  const expectedIntegrities = new Map();
  const expectedOccurrences = new Map();
  const screenedIds = new Set();
  for (const item of results) {
    if (item?.package && item?.version && item.version !== 'unknown') {
      const id = `${item.package}@${item.version}`;
      screenedIds.add(id);
      if (item.integrity) expectedIntegrities.set(id, item.integrity);
      expectedOccurrences.set(id, [{
        id,
        name: item.package,
        version: item.version,
        path: `node_modules/${item.package}`,
        integrity: item.integrity || null
      }]);
    }
  }

  const hasRegistrySpec = rawSpecs.some(raw => {
    try { return !parsePackageSpec(raw).isRemoteUrl; } catch { return false; }
  });
  const shouldResolveTree = Boolean(
    hasRegistrySpec
    && !options.offline
    && !options.skipTreeResolution
    && (
      options.fullTreeResolution === true
      || typeof options.resolveTree === 'function'
      || typeof options.lockfileResolver === 'function'
      || typeof options.fetchPackument !== 'function'
    )
  );

  let treeRes = null;
  let treeIncomplete = false;
  const treeIncompleteReasons = [];
  const transitiveResults = [];

  if (shouldResolveTree) {
    const resolveFn = typeof options.resolveTree === 'function'
      ? options.resolveTree
      : (specs, opts) => resolveDependencyTree(specs, opts);
    treeRes = await resolveFn(rawSpecs, {
      projectPath: options.projectPath || process.cwd(),
      env: options.env,
      timeout: options.treeTimeout,
      packageManager: options.packageManager || 'npm',
      passthroughFlags: Array.isArray(options.passthroughFlags) ? options.passthroughFlags : [],
      registryUrl: options.registryUrl || null,
      lockfileResolver: options.lockfileResolver
    });

    if (!treeRes || !treeRes.ok) {
      treeIncomplete = true;
      treeIncompleteReasons.push(`Full-tree dependency resolution failed: ${treeRes?.error || 'unknown resolution error'}`);
    } else {
      const toScreen = [];
      for (const node of treeRes.nodes || []) {
        if (!node?.name || !node?.version) continue;
        const id = node.id || `${node.name}@${node.version}`;
        if (node.integrity) {
          const prior = expectedIntegrities.get(id);
          if (prior && prior !== node.integrity) {
            const directMatch = results.find(r => `${r.package}@${r.version}` === id);
            if (directMatch) {
              directMatch.findings.push({
                ruleId: 'integrity-mismatch',
                severity: 'CRITICAL',
                blocking: true,
                message: `Lockfile resolved integrity for ${id} differs from registry packument integrity`
              });
              directMatch.verdict = 'block';
              directMatch.exitCode = EXIT_CODES.POLICY_VIOLATION;
            }
          }
          expectedIntegrities.set(id, node.integrity);
        }
        const nodeOccs = (treeRes.occurrences instanceof Map && treeRes.occurrences.get(id))
          || (Array.isArray(node.occurrences) ? node.occurrences : [{ id, name: node.name, version: node.version, path: node.path || null, integrity: node.integrity || null }]);
        expectedOccurrences.set(id, nodeOccs);
        if (!screenedIds.has(id)) {
          toScreen.push({ ...node, id });
        }
      }

      if (toScreen.length > 0) {
        const screened = await runConcurrentMap(toScreen, 5, async (node) => {
          const item = await checkPackageBeforeInstall(node.id, {
            ...singleOpts,
            expectedIntegrity: node.integrity || null
          });
          screenedIds.add(node.id);
          return { ...item, transitive: true };
        });
        transitiveResults.push(...screened);
      }
    }
  }

  const allItems = [...results, ...transitiveResults];
  const blocked = allItems.filter(r => r.verdict === 'block').length;
  const warned = allItems.filter(r => r.verdict === 'warn').length;
  const allowed = results.filter(r => r.verdict === 'allow').length;
  const transitiveBlocked = transitiveResults.filter(r => r.verdict === 'block').length;
  const incomplete = treeIncomplete || allItems.some(r => r.incomplete);

  let verdict = 'allow';
  if (blocked > 0) verdict = 'block';
  else if (warned > 0 || incomplete) verdict = 'warn';

  const batchPolicy = resolveEffectivePolicy(options);
  const batchStrict = Boolean(options.strict || batchPolicy.requiresStrict);
  const batchFailOnIncomplete = Boolean(options.failOnIncomplete || batchPolicy.failOnIncomplete);

  let exitCode = EXIT_CODES.PASS;
  if (blocked > 0) exitCode = EXIT_CODES.POLICY_VIOLATION;
  else if (incomplete && batchFailOnIncomplete) exitCode = EXIT_CODES.INCOMPLETE;
  else if (batchStrict && verdict === 'warn') exitCode = EXIT_CODES.POLICY_VIOLATION;

  const report = {
    verdict,
    exitCode,
    incomplete,
    ...(treeIncompleteReasons.length > 0 ? { incompleteReason: treeIncompleteReasons.join('; ') } : {}),
    treeResolved: shouldResolveTree ? Boolean(treeRes?.ok) : false,
    treeNodesCount: treeRes?.nodes?.length || 0,
    summary: {
      total: results.length,
      blocked,
      warned,
      allowed,
      transitiveScanned: transitiveResults.length,
      transitiveBlocked
    },
    results,
    transitiveResults
  };

  Object.defineProperty(report, '_internal', {
    value: { expectedIntegrities, expectedOccurrences, screenedIds },
    enumerable: false,
    configurable: true
  });

  return report;
}

module.exports = { checkPackageBeforeInstall, checkPackagesBeforeInstall };

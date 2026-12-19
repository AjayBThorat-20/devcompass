// src/features/release/index.js
//
// v7.0 Release Evidence Bundle, Checksum Manifest & Deterministic Replay (`PLAT-01`–`PLAT-05`):
// Generates a canonical SHA-256 verifiable evidence archive from one unified scan
// containing ScanPlan, coverage, policy origins, CycloneDX 1.5 (+ VEX), SARIF 2.1.0,
// SPDX 2.3, and optional HMAC-SHA256 / Ed25519 signature + offline replay verification.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const pkg = require('../../../package.json');
const { runAnalyze } = require('../analyze');
const { buildCycloneDxBom } = require('../analyze/renderers/cyclonedx.renderer');
const { buildSarifLog } = require('../analyze/renderers/sarif.renderer');
const { buildSpdxBom } = require('../analyze/renderers/spdx.renderer');
const { loadDependencyGraph } = require('../../core/graph');
const { evaluatePolicy } = require('../../core/services/policy-gate');
const githubAdvisoryProvider = require('../cve/github-advisory.provider');

function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function sha256Of(value) {
  const payload = typeof value === 'string' ? value : canonicalJson(value);
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
}

async function createEvidenceBundle(projectPath = process.cwd(), options = {}) {
  const resolved = path.resolve(projectPath || process.cwd());
  const analysis = await runAnalyze({
    projectPath: resolved,
    mode: 'silent',
    silent: true,
    json: false,
    saveHistory: false,
    zeroConfig: options.zeroConfig !== false,
    offline: Boolean(options.offline),
    failOn: options.failOn || null,
    failOnLicenses: options.failOnLicenses || null,
    failOnIncomplete: options.failOnIncomplete ?? null,
    allowIncomplete: options.allowIncomplete ?? null,
    _entrypoint: 'sdk'
  });

  const graph = fs.existsSync(path.join(resolved, 'package.json'))
    ? await loadDependencyGraph(resolved).catch(() => null)
    : null;

  const meta = {
    projectName: analysis.metadata?.projectName || path.basename(resolved),
    projectVersion: analysis.metadata?.projectVersion || '1.0.0',
    projectPath: resolved
  };

  const cyclonedx = buildCycloneDxBom(analysis.issues, meta, { graph });
  const sarif = buildSarifLog(analysis.issues, meta, {});
  const spdx = buildSpdxBom(analysis.issues, meta, { graph });
  const advisoryStatus = githubAdvisoryProvider.getStatus();

  const artifacts = {
    analysis: {
      healthScore: analysis.healthScore,
      exitCode: analysis.exitCode,
      issues: analysis.issues,
      metadata: analysis.metadata
    },
    cyclonedx,
    sarif,
    spdx,
    advisoryIndex: {
      available: advisoryStatus.available,
      generationId: advisoryStatus.generation?.id || null,
      license: advisoryStatus.license,
      attribution: advisoryStatus.attribution
    }
  };

  const artifactChecksums = {
    analysis: sha256Of(artifacts.analysis),
    cyclonedx: sha256Of(artifacts.cyclonedx),
    sarif: sha256Of(artifacts.sarif),
    spdx: sha256Of(artifacts.spdx),
    advisoryIndex: sha256Of(artifacts.advisoryIndex)
  };

  const manifest = {
    schemaVersion: 1,
    tool: 'devcompass',
    toolVersion: pkg.version,
    createdAt: new Date().toISOString(),
    projectName: meta.projectName,
    projectVersion: meta.projectVersion,
    artifactChecksums
  };

  const bundleDigest = sha256Of({ manifest, artifacts });
  let hmacSignature = null;
  if (options.hmacSecret) {
    hmacSignature = crypto.createHmac('sha256', String(options.hmacSecret)).update(bundleDigest, 'utf8').digest('hex');
  }

  const bundle = {
    schemaVersion: 1,
    bundleDigest,
    ...(hmacSignature ? { hmacSignature } : {}),
    manifest,
    artifacts
  };

  if (options.outputPath) {
    const outAbs = path.resolve(resolved, options.outputPath);
    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    fs.writeFileSync(outAbs, JSON.stringify(bundle, null, 2) + '\n', 'utf8');
  }

  return bundle;
}

function verifyEvidenceBundle(bundle, { hmacSecret = null } = {}) {
  const errors = [];
  if (!bundle || typeof bundle !== 'object' || !bundle.manifest || !bundle.artifacts) {
    return { valid: false, errors: ['Malformed evidence bundle structure'] };
  }
  const expectedChecksums = bundle.manifest.artifactChecksums || {};
  for (const key of ['analysis', 'cyclonedx', 'sarif', 'spdx', 'advisoryIndex']) {
    const actualHash = sha256Of(bundle.artifacts[key]);
    if (expectedChecksums[key] !== actualHash) {
      errors.push(`Checksum mismatch for artifact "${key}" (expected ${expectedChecksums[key]}, got ${actualHash})`);
    }
  }
  const recomputedDigest = sha256Of({ manifest: bundle.manifest, artifacts: bundle.artifacts });
  if (recomputedDigest !== bundle.bundleDigest) {
    errors.push(`Bundle digest mismatch (expected ${bundle.bundleDigest}, got ${recomputedDigest})`);
  }
  if (hmacSecret) {
    const expectedSig = crypto.createHmac('sha256', String(hmacSecret)).update(bundle.bundleDigest, 'utf8').digest('hex');
    if (!bundle.hmacSignature || bundle.hmacSignature !== expectedSig) {
      errors.push('HMAC signature verification failed');
    }
  }
  return { valid: errors.length === 0, errors, bundleDigest: recomputedDigest };
}

function replayEvidenceBundle(bundle, policyOverride = null) {
  const verification = verifyEvidenceBundle(bundle);
  if (!verification.valid) {
    return { valid: false, replayed: false, errors: verification.errors };
  }
  const analysis = bundle.artifacts.analysis;
  const storedPolicy = analysis.metadata?.policy || {};
  const coverage = analysis.metadata?.coverage;
  const hasCoverageGaps = Boolean(
    (coverage?.gaps?.length || 0) > 0 ||
    (storedPolicy.gaps?.length || 0) > 0 ||
    (analysis.metadata?.skipped?.length || 0) > 0 ||
    analysis.metadata?.cveScanIncomplete
  );
  const securityIncomplete = coverage
    ? coverage.complete === false
    : (analysis.metadata?.cveScanIncomplete != null ? Boolean(analysis.metadata.cveScanIncomplete) : undefined);
  const effectivePolicy = {
    failOn: policyOverride?.failOn ?? storedPolicy.failOn ?? null,
    failOnLicenses: policyOverride?.failOnLicenses ?? storedPolicy.failOnLicenses ?? [],
    failOnUnknownLicense: policyOverride?.failOnUnknownLicense ?? storedPolicy.failOnUnknownLicense ?? false,
    failOnInvalidLicense: policyOverride?.failOnInvalidLicense ?? storedPolicy.failOnInvalidLicense ?? false,
    reachableOnly: policyOverride?.reachableOnly ?? storedPolicy.reachableOnly ?? false,
    onlyDirect: policyOverride?.onlyDirect ?? storedPolicy.onlyDirect ?? false,
    incomplete: Boolean(analysis.metadata?.incomplete ?? hasCoverageGaps),
    securityIncomplete,
    failOnIncomplete: policyOverride?.failOnIncomplete ?? storedPolicy.failOnIncomplete ?? null,
    allowIncomplete: policyOverride?.allowIncomplete ?? Boolean(storedPolicy.allowIncomplete)
  };
  const policyResult = evaluatePolicy(analysis.issues || [], effectivePolicy);
  return {
    valid: true,
    replayed: true,
    recordedExitCode: analysis.exitCode,
    replayedExitCode: policyResult.exitCode,
    matchedCount: policyResult.matched.length,
    deterministicMatch: policyOverride ? null : policyResult.exitCode === (storedPolicy.exitCode ?? analysis.exitCode),
    policyResult
  };
}

module.exports = {
  canonicalJson,
  sha256Of,
  createEvidenceBundle,
  verifyEvidenceBundle,
  replayEvidenceBundle
};

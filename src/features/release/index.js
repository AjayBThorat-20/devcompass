// src/features/release/index.js
//
// v7.0 / v7.0.1 Release Evidence Bundle, Checksum Manifest & Deterministic Replay (`PLAT-01`–`PLAT-05`, `P0-05`, `P1-10`):
// Generates a canonical SHA-256 verifiable evidence archive containing complete
// normalized policy inputs (package/license inventory, direct scope, baseline
// selection, coverage, EffectivePolicy origins, fingerprints, ScanPlan snapshot,
// and content-addressed advisory provenance/summaries), separates digest
// integrity from authenticated HMAC/Ed25519 signature verification, preserves
// gate exit codes, and replays deterministically against stored inputs.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const spawn = require('cross-spawn');
const pkg = require('../../../package.json');
const { runAnalyze } = require('../analyze');
const { buildCycloneDxBom } = require('../analyze/renderers/cyclonedx.renderer');
const { buildSarifLog } = require('../analyze/renderers/sarif.renderer');
const { buildSpdxBom } = require('../analyze/renderers/spdx.renderer');
const { loadDependencyGraph } = require('../../core/graph');
const { evaluatePolicy } = require('../../core/services/policy-gate');
const { isCoverageComplete, extractCoverageSummary } = require('../../core/services/coverage');
const githubAdvisoryProvider = require('../cve/github-advisory.provider');
const snapshotStore = require('../cve/snapshot-store');

const SUPPORTED_SCHEMA_VERSIONS = new Set([1, 2]);
const EVIDENCE_SCHEMA_VERSION = 2;

function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.filter(k => value[k] !== undefined).map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function sha256Of(value) {
  const payload = typeof value === 'string' ? value : canonicalJson(value);
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
}

function hashFileIfExists(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  } catch {
    return null;
  }
}

function collectProjectFingerprints(projectPath) {
  const files = ['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'devcompass.config.json'];
  const out = {};
  for (const rel of files) {
    const h = hashFileIfExists(path.join(projectPath, rel));
    if (h) out[rel] = h;
  }
  return out;
}

function readGitCommitSha(projectPath) {
  try {
    const res = spawn.sync('git', ['rev-parse', 'HEAD'], { cwd: projectPath, encoding: 'utf8', timeout: 3000, windowsHide: true });
    if (!res.error && res.status === 0 && res.stdout.trim()) return res.stdout.trim();
  } catch { /* ignore */ }
  return null;
}

function timingSafeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length !== b.length || a.length === 0) return false;
  try {
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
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
    failOnUnknownLicense: options.failOnUnknownLicense ?? null,
    failOnInvalidLicense: options.failOnInvalidLicense ?? null,
    reachableOnly: options.reachableOnly ?? null,
    onlyDirect: Boolean(options.onlyDirect),
    baseline: Boolean(options.baseline),
    failOnIncomplete: options.failOnIncomplete ?? null,
    allowIncomplete: options.allowIncomplete ?? null,
    orgPolicy: options.orgPolicy || null,
    teamPolicy: options.teamPolicy || null,
    includeContainer: options.includeContainer,
    includePolyglot: options.includePolyglot,
    includeUnusedCode: options.includeUnusedCode,
    includeReachability: options.includeReachability,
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
  const referencedIds = Array.from(new Set(
    (analysis.issues || []).flatMap(i => Array.isArray(i.advisoryIds) ? i.advisoryIds : (i.id ? [i.id] : []))
  ));
  const matchedAdvisories = snapshotStore.exportAdvisoriesByIds(referencedIds);
  const fullAdvisorySnapshot = options.embedAdvisorySnapshot === true
    ? snapshotStore.exportActiveGenerationSnapshot()
    : null;
  const advisoryContentDigest = sha256Of({
    generationId: advisoryStatus.generation?.id || null,
    checksumSha256: advisoryStatus.generation?.checksum_sha256 || null,
    matchedAdvisories,
    ...(fullAdvisorySnapshot ? { fullSnapshotCount: fullAdvisorySnapshot.advisories.length } : {})
  });

  const policyInputs = analysis._policyInputs || {
    packages: graph && !graph.incomplete
      ? Array.from(graph.nodes.values()).map(n => ({ name: n.name, version: n.version, license: n.license, direct: n.direct }))
      : null,
    directDependencies: [],
    directPackageIds: graph && !graph.incomplete
      ? Array.from(graph.nodes.values()).filter(n => n.direct).map(n => n.id)
      : null,
    onlyDirect: Boolean(options.onlyDirect),
    baselineApplied: Boolean(options.baseline),
    baselineSavedAt: analysis.metadata?.baseline?.savedAt || null,
    baselineNewIds: analysis.metadata?.baseline?.newIds || null,
    baselineKnownIds: null
  };

  const coverage = extractCoverageSummary(analysis.metadata);
  const commitSha = options.commitSha || readGitCommitSha(resolved);
  const fingerprints = collectProjectFingerprints(resolved);

  const artifacts = {
    analysis: {
      healthScore: analysis.healthScore,
      exitCode: analysis.exitCode,
      issues: analysis.issues,
      metadata: analysis.metadata
    },
    policyInputs,
    coverage,
    scanPlan: analysis.metadata?.scanPlan || null,
    identity: {
      projectName: meta.projectName,
      projectVersion: meta.projectVersion,
      commitSha,
      fingerprints
    },
    cyclonedx,
    sarif,
    spdx,
    advisoryIndex: {
      available: advisoryStatus.available,
      generationId: advisoryStatus.generation?.id || null,
      checksumSha256: advisoryStatus.generation?.checksum_sha256 || null,
      advisoryCount: advisoryStatus.generation?.advisory_count || 0,
      completenessStatus: advisoryStatus.generation?.completeness_status || null,
      sourceCommit: advisoryStatus.generation?.commit_sha || null,
      syncedAt: advisoryStatus.generation?.synced_at || null,
      advisoryContentDigest,
      matchedAdvisories,
      fullSnapshotEmbedded: Boolean(fullAdvisorySnapshot),
      license: advisoryStatus.license,
      attribution: advisoryStatus.attribution
    },
    ...(fullAdvisorySnapshot ? { advisorySnapshot: fullAdvisorySnapshot } : {})
  };

  const artifactKeys = Object.keys(artifacts);
  const artifactChecksums = {};
  for (const key of artifactKeys) {
    artifactChecksums[key] = sha256Of(artifacts[key]);
  }

  const manifest = {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    tool: 'devcompass',
    toolVersion: pkg.version,
    createdAt: new Date().toISOString(),
    projectName: meta.projectName,
    projectVersion: meta.projectVersion,
    commitSha,
    recordedExitCode: analysis.exitCode,
    ...(options.keyId ? { keyId: String(options.keyId) } : {}),
    artifactChecksums
  };

  const bundleDigest = sha256Of({ manifest, artifacts });
  let hmacSignature = null;
  let ed25519Signature = null;
  let signatureAlgorithm = null;
  if (options.hmacSecret) {
    hmacSignature = crypto.createHmac('sha256', String(options.hmacSecret)).update(bundleDigest, 'utf8').digest('hex');
    signatureAlgorithm = 'hmac-sha256';
  }
  if (options.ed25519PrivateKey) {
    const sig = crypto.sign(null, Buffer.from(bundleDigest, 'utf8'), options.ed25519PrivateKey);
    ed25519Signature = sig.toString('base64');
    signatureAlgorithm = signatureAlgorithm ? `${signatureAlgorithm}+ed25519` : 'ed25519';
  }

  const bundle = {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    bundleDigest,
    ...(signatureAlgorithm ? { signatureAlgorithm } : {}),
    ...(options.keyId ? { keyId: String(options.keyId) } : {}),
    ...(hmacSignature ? { hmacSignature } : {}),
    ...(ed25519Signature ? { ed25519Signature } : {}),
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

function verifyEvidenceBundle(bundle, {
  hmacSecret = null,
  ed25519PublicKey = null,
  requireSignature = false,
  expectedKeyId = null
} = {}) {
  const errors = [];
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle) || !bundle.manifest || !bundle.artifacts) {
    return {
      valid: false,
      integrityValid: false,
      signaturePresent: false,
      signatureValid: null,
      authenticated: false,
      errors: ['Malformed evidence bundle structure']
    };
  }
  if (!SUPPORTED_SCHEMA_VERSIONS.has(bundle.schemaVersion)) {
    return {
      valid: false,
      integrityValid: false,
      signaturePresent: false,
      signatureValid: null,
      authenticated: false,
      errors: [`Unsupported evidence bundle schemaVersion: ${bundle.schemaVersion}`]
    };
  }

  const requiredKeys = bundle.schemaVersion >= 2
    ? ['analysis', 'policyInputs', 'coverage', 'scanPlan', 'identity', 'cyclonedx', 'sarif', 'spdx', 'advisoryIndex']
    : ['analysis', 'cyclonedx', 'sarif', 'spdx', 'advisoryIndex'];
  const expectedChecksums = bundle.manifest.artifactChecksums || {};
  const keysToVerify = Array.from(new Set([...requiredKeys, ...Object.keys(bundle.artifacts)]));
  for (const key of keysToVerify) {
    if (!(key in bundle.artifacts)) {
      errors.push(`Missing required artifact "${key}"`);
      continue;
    }
    const actualHash = sha256Of(bundle.artifacts[key]);
    if (expectedChecksums[key] !== actualHash) {
      errors.push(`Checksum mismatch for artifact "${key}" (expected ${expectedChecksums[key]}, got ${actualHash})`);
    }
  }
  if (bundle.manifest.schemaVersion !== undefined && bundle.manifest.schemaVersion !== bundle.schemaVersion) {
    errors.push(`Manifest schemaVersion mismatch (manifest=${bundle.manifest.schemaVersion}, bundle=${bundle.schemaVersion})`);
  }
  if (bundle.manifest.recordedExitCode !== undefined && bundle.artifacts.analysis?.exitCode !== undefined && bundle.manifest.recordedExitCode !== bundle.artifacts.analysis.exitCode) {
    errors.push(`Manifest recordedExitCode mismatch (manifest=${bundle.manifest.recordedExitCode}, analysis=${bundle.artifacts.analysis.exitCode})`);
  }
  const recomputedDigest = sha256Of({ manifest: bundle.manifest, artifacts: bundle.artifacts });
  if (recomputedDigest !== bundle.bundleDigest) {
    errors.push(`Bundle digest mismatch (expected ${bundle.bundleDigest}, got ${recomputedDigest})`);
  }
  const integrityValid = errors.length === 0;

  const hasHmac = Boolean(bundle.hmacSignature);
  const hasEd25519 = Boolean(bundle.ed25519Signature);
  const signaturePresent = hasHmac || hasEd25519;
  let signatureValid = null;
  let authenticated = false;

  if (expectedKeyId && (bundle.keyId !== expectedKeyId || (bundle.manifest?.keyId && bundle.manifest.keyId !== expectedKeyId))) {
    errors.push(`Unexpected signer keyId "${bundle.keyId || bundle.manifest?.keyId || 'none'}" (expected "${expectedKeyId}")`);
    signatureValid = false;
  }

  if (hmacSecret) {
    const expectedSig = crypto.createHmac('sha256', String(hmacSecret)).update(String(bundle.bundleDigest || ''), 'utf8').digest('hex');
    if (!hasHmac || !timingSafeHexEqual(bundle.hmacSignature, expectedSig)) {
      errors.push('HMAC signature verification failed');
      signatureValid = false;
    } else {
      if (signatureValid !== false) signatureValid = true;
      authenticated = errors.length === 0 && integrityValid;
    }
  }

  if (ed25519PublicKey) {
    try {
      const ok = hasEd25519 && crypto.verify(
        null,
        Buffer.from(String(bundle.bundleDigest || ''), 'utf8'),
        ed25519PublicKey,
        Buffer.from(bundle.ed25519Signature, 'base64')
      );
      if (!ok) {
        errors.push('Ed25519 signature verification failed');
        signatureValid = false;
      } else {
        if (signatureValid !== false) signatureValid = true;
        authenticated = errors.length === 0 && integrityValid;
      }
    } catch (err) {
      errors.push(`Ed25519 signature verification failed: ${err.message}`);
      signatureValid = false;
    }
  }

  if (requireSignature) {
    if (!signaturePresent) {
      errors.push('Signature required by policy, but bundle is unsigned');
      signatureValid = false;
    } else if (!hmacSecret && !ed25519PublicKey) {
      errors.push('Signature required by policy, but no verification key/secret was supplied');
      signatureValid = false;
    } else if (signatureValid !== true) {
      authenticated = false;
    }
  }

  if (signatureValid === false) authenticated = false;

  return {
    valid: errors.length === 0,
    integrityValid,
    signaturePresent,
    signatureValid,
    authenticated,
    keyId: bundle.keyId || bundle.manifest?.keyId || null,
    errors,
    bundleDigest: recomputedDigest
  };
}

function replayEvidenceBundle(bundle, policyOverride = null, verifyOptions = {}) {
  const verification = verifyEvidenceBundle(bundle, verifyOptions);
  if (!verification.valid) {
    return {
      valid: false,
      replayed: false,
      integrityValid: verification.integrityValid,
      authenticated: verification.authenticated,
      errors: verification.errors
    };
  }
  const analysis = bundle.artifacts.analysis;
  const storedPolicy = analysis.metadata?.policy || {};
  const storedInputs = bundle.artifacts.policyInputs || {};
  const storedCov = bundle.artifacts.coverage || extractCoverageSummary(analysis.metadata);
  const complete = bundle.artifacts.coverage
    ? isCoverageComplete({ coverage: storedCov })
    : isCoverageComplete(analysis.metadata);
  const allChecksComplete = storedCov.allChecksComplete ?? (complete && (storedCov.gaps?.length || 0) === 0);

  const expectedGen = verifyOptions?.expectedAdvisoryGeneration || null;
  const bundleGen = bundle.artifacts.advisoryIndex?.generationId || null;
  const advisoryGenerationMismatch = Boolean(expectedGen && expectedGen !== bundleGen);

  const hasBaselineFilter = Boolean(storedInputs.baselineApplied && Array.isArray(storedInputs.baselineNewIds));
  const baselineNewSet = hasBaselineFilter ? new Set(storedInputs.baselineNewIds) : null;
  const candidateIssues = hasBaselineFilter
    ? (analysis.issues || []).filter(i => baselineNewSet.has(i.id))
    : (analysis.issues || []);

  const strictLocked = Boolean(storedPolicy.requiresStrict);
  const effectivePolicy = {
    failOn: policyOverride?.failOn !== undefined ? policyOverride.failOn : (storedPolicy.failOn ?? null),
    failOnLicenses: policyOverride?.failOnLicenses !== undefined ? policyOverride.failOnLicenses : (storedPolicy.failOnLicenses ?? []),
    failOnUnknownLicense: policyOverride?.failOnUnknownLicense !== undefined ? policyOverride.failOnUnknownLicense : (storedPolicy.failOnUnknownLicense ?? false),
    failOnInvalidLicense: policyOverride?.failOnInvalidLicense !== undefined ? policyOverride.failOnInvalidLicense : (storedPolicy.failOnInvalidLicense ?? false),
    reachableOnly: policyOverride?.reachableOnly !== undefined ? policyOverride.reachableOnly : (storedPolicy.reachableOnly ?? false),
    onlyDirect: policyOverride?.onlyDirect !== undefined ? policyOverride.onlyDirect : (storedInputs.onlyDirect ?? storedPolicy.onlyDirect ?? false),
    directDependencies: Array.isArray(storedInputs.directDependencies) ? new Set(storedInputs.directDependencies) : null,
    directPackageIds: Array.isArray(storedInputs.directPackageIds) ? new Set(storedInputs.directPackageIds) : null,
    packages: Array.isArray(storedInputs.packages) ? storedInputs.packages : null,
    incomplete: !allChecksComplete,
    securityIncomplete: !complete,
    failOnIncomplete: strictLocked ? true : (policyOverride?.failOnIncomplete !== undefined ? policyOverride.failOnIncomplete : (storedPolicy.failOnIncomplete ?? null)),
    allowIncomplete: strictLocked ? false : (policyOverride?.allowIncomplete !== undefined ? policyOverride.allowIncomplete : Boolean(storedPolicy.allowIncomplete))
  };

  const hasPolicy = Boolean(
    effectivePolicy.failOn
    || (effectivePolicy.failOnLicenses || []).length > 0
    || effectivePolicy.failOnUnknownLicense
    || effectivePolicy.failOnInvalidLicense
    || effectivePolicy.failOnIncomplete === true
    || Boolean(storedPolicy && Object.keys(storedPolicy).length > 0)
  );
  const policyResult = hasPolicy
    ? evaluatePolicy(candidateIssues, effectivePolicy)
    : { matched: [], incomplete: !allChecksComplete, exitCode: 0 };

  const hasHierarchyViolations = (storedPolicy.waiverViolations?.length || 0) > 0
    || (storedPolicy.policyViolations?.length || 0) > 0;
  const overrideApplied = Boolean(policyOverride && Object.keys(policyOverride).length > 0);
  // Authoritative hierarchy violations are NEVER erased silently; even during
  // hypothetical override replay we explicitly surface `hierarchyViolationsPreserved`.
  const replayedExitCode = hasHierarchyViolations && policyResult.exitCode === 0
    ? 1
    : policyResult.exitCode;

  const originalExitCode = storedPolicy.exitCode ?? analysis.exitCode;
  const match = replayedExitCode === originalExitCode;

  return {
    valid: true,
    replayed: true,
    mode: overrideApplied ? 'hypothetical-override' : 'enforcement-replay',
    integrityValid: verification.integrityValid,
    signaturePresent: verification.signaturePresent,
    signatureValid: verification.signatureValid,
    authenticated: verification.authenticated,
    overrideApplied,
    ...(overrideApplied ? { overrideNotice: 'Hypothetical override applied; authoritative hierarchy violations remain preserved and this is not original policy enforcement.' } : {}),
    hierarchyViolationsPreserved: hasHierarchyViolations,
    originalExitCode,
    recordedExitCode: analysis.exitCode,
    replayedExitCode,
    match,
    deterministicMatch: overrideApplied ? null : match,
    advisoryGeneration: bundleGen,
    advisoryDigest: bundle.artifacts.advisoryIndex?.advisoryContentDigest || null,
    advisoryGenerationMismatch,
    fullSnapshotEmbedded: Boolean(bundle.artifacts.advisorySnapshot),
    matchedCount: policyResult.matched.length,
    policyResult
  };
}

module.exports = {
  EVIDENCE_SCHEMA_VERSION,
  SUPPORTED_SCHEMA_VERSIONS,
  canonicalJson,
  sha256Of,
  createEvidenceBundle,
  verifyEvidenceBundle,
  replayEvidenceBundle
};

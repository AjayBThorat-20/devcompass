// src/core/services/coverage.js
//
// Canonical versioned coverage contract shared by analyze, monitor, team posture,
// policy evaluation, renderers, and release evidence replay.

const COVERAGE_SCHEMA_VERSION = 1;

const ENGINE_STATE = Object.freeze({
  COMPLETED: 'completed',
  PARTIAL: 'partial',
  SKIPPED: 'skipped',
  FAILED: 'failed',
  NOT_APPLICABLE: 'not_applicable'
});

const ENGINE_REMEDIATION = Object.freeze({
  cve: 'Sync a local advisory snapshot (`devcompass cve sync`) for offline scans or re-run with network access.',
  security: 'Re-run with network access to query registry and OSV supply-chain telemetry.',
  'security-local': 'Inspect unreadable manifests or node_modules entries reported in the error.',
  license: 'Re-run with network access or ensure lockfile license metadata is present.',
  quality: 'Re-run with network access to collect npm registry quality telemetry.',
  outdated: 'Re-run with network access to compare installed versions against the registry.',
  unused: 'Verify source files are readable and retry.',
  'unused-code': 'Check that oxc-parser and knip are installed (`devcompass doctor`).',
  ecosystem: 'Re-run online with GITHUB_TOKEN set for higher GitHub API rate limits.',
  predictive: 'Re-run online with GITHUB_TOKEN set for higher GitHub API rate limits.',
  container: 'Provide an accessible image tarball/reference or ensure Dockerfile paths are readable.',
  polyglot: 'Verify Python/Go/Rust/Java manifests are pinned and sync local advisories for offline scans.',
  reachability: 'Verify oxc-parser is installed, source files parse cleanly, and entrypoints exist.',
  'dependency-graph': 'Generate a supported lockfile (package-lock.json, pnpm-lock.yaml, yarn.lock, or bun.lock).'
});

function buildCanonicalCoverage({
  requiredChecks = [],
  disabledRequiredChecks = [],
  collectorStatus = {},
  incompleteById = {},
  skippedOffline = [],
  graph = null,
  reachabilitySummary = null,
  advisoryCapability = null,
  scanPlanEngines = [],
  activeCollectorIds = [],
  securityCollectorIds = new Set(['cve', 'security', 'security-local', 'container', 'polyglot']),
  effectiveReachableOnly = false
} = {}) {
  const requiredSet = new Set(requiredChecks || []);
  const disabledSet = new Set(disabledRequiredChecks || []);
  const skippedSet = new Set(skippedOffline || []);
  const activeSet = new Set(activeCollectorIds || Object.keys(collectorStatus || {}));

  const completed = [];
  const partial = [];
  const skipped = [];
  const failed = [];
  const notApplicable = [];
  const applicable = [];
  const engines = [];
  const seenIds = new Set();

  const pushEngine = (id, state, reason, errors = []) => {
    if (seenIds.has(id)) return;
    seenIds.add(id);
    if (state === ENGINE_STATE.NOT_APPLICABLE) {
      notApplicable.push(id);
    } else {
      applicable.push(id);
      if (state === ENGINE_STATE.COMPLETED) completed.push(id);
      else if (state === ENGINE_STATE.PARTIAL) partial.push(id);
      else if (state === ENGINE_STATE.SKIPPED) skipped.push(id);
      else if (state === ENGINE_STATE.FAILED) failed.push(id);
    }
    engines.push({
      id,
      state,
      required: requiredSet.has(id),
      reason: reason || null,
      remediation: state === ENGINE_STATE.COMPLETED || state === ENGINE_STATE.NOT_APPLICABLE
        ? null
        : (ENGINE_REMEDIATION[id] || null),
      errors: Array.isArray(errors) ? errors.filter(Boolean) : []
    });
  };

  for (const [id, info] of Object.entries(collectorStatus || {})) {
    const rawStatus = info?.status || 'failed';
    const errors = Array.isArray(info?.errors) ? info.errors : [];
    if (disabledSet.has(id)) {
      pushEngine(id, ENGINE_STATE.SKIPPED, errors[0] || `Required check "${id}" disabled in config`, errors);
    } else if (skippedSet.has(id) || rawStatus === 'skipped') {
      pushEngine(id, ENGINE_STATE.SKIPPED, errors[0] || 'Skipped in offline mode', errors);
    } else if (rawStatus === 'failed') {
      pushEngine(id, ENGINE_STATE.FAILED, errors[0] || `${id} collector failed`, errors);
    } else if (rawStatus === 'partial' || incompleteById[id]) {
      pushEngine(id, ENGINE_STATE.PARTIAL, errors[0] || `${id} collector completed partially`, errors);
    } else {
      pushEngine(id, ENGINE_STATE.COMPLETED, id === 'cve' && advisoryCapability?.mode?.includes('local')
        ? `Completed via local advisory DB (${advisoryCapability.generationId || 'unknown'})`
        : 'Completed');
    }
  }

  if (reachabilitySummary && (reachabilitySummary.enabled || reachabilitySummary.incomplete || reachabilitySummary.coverageComplete === false)) {
    if (reachabilitySummary.incomplete || reachabilitySummary.coverageComplete === false) {
      const reason = reachabilitySummary.incompleteReason || reachabilitySummary.error || 'Reachability coverage incomplete';
      pushEngine('reachability', ENGINE_STATE.PARTIAL, reason, [reason]);
    } else {
      pushEngine('reachability', ENGINE_STATE.COMPLETED, 'Completed');
    }
  }

  if (graph?.incomplete) {
    const reason = graph.incompleteReason || 'Dependency graph incomplete';
    pushEngine('dependency-graph', ENGINE_STATE.PARTIAL, reason, [reason]);
  }

  for (const eng of scanPlanEngines || []) {
    if (!eng?.id || seenIds.has(eng.id)) continue;
    if (disabledSet.has(eng.id)) {
      pushEngine(eng.id, ENGINE_STATE.SKIPPED, eng.reason || 'Disabled required check');
    } else if (eng.enabled === false) {
      if (requiredSet.has(eng.id)) {
        pushEngine(eng.id, ENGINE_STATE.SKIPPED, eng.reason || 'Required engine not enabled');
      } else {
        pushEngine(eng.id, ENGINE_STATE.NOT_APPLICABLE, eng.reason || 'Not applicable');
      }
    } else if (!activeSet.has(eng.id) && eng.id !== 'js-dependencies') {
      pushEngine(eng.id, ENGINE_STATE.SKIPPED, eng.reason || 'Enabled in ScanPlan but did not execute');
    }
  }

  // Ensure every explicitly required check is represented in `engines` (fail closed if absent)
  for (const reqId of requiredSet) {
    if (!seenIds.has(reqId)) {
      pushEngine(reqId, ENGINE_STATE.SKIPPED, 'Required check did not execute');
    }
  }

  // Single source of truth: derive `gaps`, `securityGaps`, `complete`, and
  // `allChecksComplete` directly from normalized `engines` state (never solely
  // from duplicated optional flags like `incompleteById` or `skippedOffline`).
  const allGaps = new Set();
  const securityGaps = new Set();
  for (const eng of engines) {
    const isGap = eng.state === ENGINE_STATE.PARTIAL
      || eng.state === ENGINE_STATE.SKIPPED
      || eng.state === ENGINE_STATE.FAILED;
    if (!isGap) continue;
    allGaps.add(eng.id);
    if (
      eng.required
      || securityCollectorIds.has(eng.id)
      || eng.id === 'dependency-graph'
      || disabledSet.has(eng.id)
      || (effectiveReachableOnly && eng.id === 'reachability')
    ) {
      securityGaps.add(eng.id);
    }
  }
  for (const id of disabledSet) {
    allGaps.add(id);
    securityGaps.add(id);
  }
  if (graph?.incomplete) {
    allGaps.add('dependency-graph');
    securityGaps.add('dependency-graph');
  }
  if (advisoryCapability?.stale && activeSet.has('cve') && advisoryCapability?.canScanOffline && advisoryCapability?.mode === 'stale-local') {
    allGaps.add('cve');
    securityGaps.add('cve');
  }

  const gaps = Array.from(allGaps).sort();
  const hasAnyEvidence = engines.some(e => e.state !== ENGINE_STATE.NOT_APPLICABLE) || Boolean(graph?.incomplete);
  const complete = hasAnyEvidence && securityGaps.size === 0 && disabledSet.size === 0;
  const allChecksComplete = hasAnyEvidence
    && partial.length === 0
    && skipped.length === 0
    && failed.length === 0
    && !graph?.incomplete
    && gaps.length === 0;
  const status = allChecksComplete ? 'complete' : (complete ? 'partial' : 'incomplete');

  return {
    schemaVersion: COVERAGE_SCHEMA_VERSION,
    status,
    required: Array.from(requiredSet),
    complete,
    allChecksComplete,
    applicable,
    completed,
    partial,
    skipped,
    failed,
    notApplicable,
    gaps,
    disabledRequiredChecks: Array.from(disabledSet),
    offlineSkipped: Array.from(skippedSet),
    engines,
    advisoryGeneration: advisoryCapability?.generationId || null,
    advisoryStatus: advisoryCapability?.mode || null
  };
}

const DEFAULT_SECURITY_IDS = new Set(['cve', 'security', 'security-local', 'container', 'polyglot']);

/**
 * Canonical completeness check used by monitor, team posture, release replay,
 * and policy verification so every consumer agrees on coverage semantics.
 * Fails closed (`false`) whenever metadata is empty or lacks completeness proof.
 */
function isCoverageComplete(metadata = null) {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return false;

  if (metadata.coverage && typeof metadata.coverage === 'object') {
    if (metadata.coverage.complete !== true) return false;
    if (metadata.coverage.status === 'incomplete' || metadata.coverage.status === 'failed') return false;
    const reqSet = new Set(Array.isArray(metadata.coverage.required) ? metadata.coverage.required : []);
    if (Array.isArray(metadata.coverage.disabledRequiredChecks) && metadata.coverage.disabledRequiredChecks.length > 0) {
      return false;
    }
    if (Array.isArray(metadata.coverage.gaps) && metadata.coverage.gaps.some(id => reqSet.has(id) || DEFAULT_SECURITY_IDS.has(id) || id === 'dependency-graph')) {
      return false;
    }
    if (Array.isArray(metadata.coverage.engines)) {
      for (const eng of metadata.coverage.engines) {
        if (!eng || !eng.id) continue;
        const isBad = eng.state === ENGINE_STATE.PARTIAL || eng.state === ENGINE_STATE.SKIPPED || eng.state === ENGINE_STATE.FAILED;
        if (isBad && (eng.required || reqSet.has(eng.id) || DEFAULT_SECURITY_IDS.has(eng.id) || eng.id === 'dependency-graph')) {
          return false;
        }
      }
    }
    for (const bucket of ['failed', 'skipped', 'partial']) {
      if (Array.isArray(metadata.coverage[bucket])) {
        if (metadata.coverage[bucket].some(id => reqSet.has(id) || DEFAULT_SECURITY_IDS.has(id) || id === 'dependency-graph')) {
          return false;
        }
      }
    }
    return true;
  }

  let hasEvidence = false;
  if (metadata.incomplete === true) return false;
  if (metadata.incomplete === false) hasEvidence = true;

  if (metadata.cveScanIncomplete === true || metadata.securityScanIncomplete === true) {
    return false;
  }
  if (typeof metadata.cveScanIncomplete === 'boolean' || typeof metadata.securityScanIncomplete === 'boolean') {
    hasEvidence = true;
  }

  if (Array.isArray(metadata.disabledRequiredChecks) && metadata.disabledRequiredChecks.length > 0) {
    return false;
  }
  if (Array.isArray(metadata.skippedChecks) && metadata.skippedChecks.some(k => DEFAULT_SECURITY_IDS.has(k))) {
    return false;
  }

  if (metadata.collectorStatus && typeof metadata.collectorStatus === 'object') {
    const entries = Object.entries(metadata.collectorStatus);
    if (entries.length > 0) hasEvidence = true;
    for (const [id, info] of entries) {
      if (DEFAULT_SECURITY_IDS.has(id) && info?.status && info.status !== 'complete') {
        return false;
      }
    }
  }

  if (metadata.scanIncomplete && typeof metadata.scanIncomplete === 'object') {
    const entries = Object.entries(metadata.scanIncomplete);
    if (entries.length > 0) hasEvidence = true;
    const anySecIncomplete = entries.some(([k, v]) => DEFAULT_SECURITY_IDS.has(k) && v === true);
    if (anySecIncomplete) return false;
  }

  // Fail closed when metadata carries no positive completeness evidence (e.g. `{}`)
  return hasEvidence;
}

/**
 * Extracts normalized coverage summary from any analysis metadata object.
 */
function extractCoverageSummary(metadata = null) {
  if (!metadata || typeof metadata !== 'object') {
    return {
      schemaVersion: COVERAGE_SCHEMA_VERSION,
      status: 'incomplete',
      complete: false,
      allChecksComplete: false,
      applicable: [],
      completed: [],
      partial: [],
      skipped: [],
      failed: [],
      notApplicable: [],
      gaps: ['missing-metadata'],
      engines: [],
      advisoryGeneration: null,
      advisoryStatus: null
    };
  }
  const cov = metadata.coverage;
  if (cov && typeof cov === 'object') {
    const complete = typeof cov.complete === 'boolean' ? cov.complete : isCoverageComplete(metadata);
    const gaps = Array.isArray(cov.gaps) ? [...cov.gaps] : [];
    const skipped = Array.isArray(cov.skipped) ? [...cov.skipped] : (Array.isArray(cov.offlineSkipped) ? [...cov.offlineSkipped] : []);
    const partial = Array.isArray(cov.partial) ? [...cov.partial] : [];
    const failed = Array.isArray(cov.failed) ? [...cov.failed] : [];
    const completed = Array.isArray(cov.completed) ? [...cov.completed] : [];
    const notApplicable = Array.isArray(cov.notApplicable) ? [...cov.notApplicable] : [];
    const applicable = Array.isArray(cov.applicable) ? [...cov.applicable] : [...new Set([...completed, ...partial, ...skipped, ...failed])];
    const allChecksComplete = typeof cov.allChecksComplete === 'boolean'
      ? cov.allChecksComplete
      : (complete && gaps.length === 0 && partial.length === 0 && skipped.length === 0 && failed.length === 0);
    return {
      schemaVersion: cov.schemaVersion || COVERAGE_SCHEMA_VERSION,
      status: cov.status || (allChecksComplete ? 'complete' : (complete ? 'partial' : 'incomplete')),
      complete,
      allChecksComplete,
      applicable,
      completed,
      partial,
      skipped,
      failed,
      notApplicable,
      gaps,
      engines: Array.isArray(cov.engines) ? cov.engines : [],
      advisoryGeneration: cov.advisoryGeneration || metadata.advisoryIndex?.generationId || null,
      advisoryStatus: cov.advisoryStatus || null
    };
  }

  const complete = isCoverageComplete(metadata);
  const skipped = Array.isArray(metadata.skippedChecks) ? [...metadata.skippedChecks] : [];
  const gaps = Array.from(new Set([
    ...skipped,
    ...(metadata.scanIncomplete && typeof metadata.scanIncomplete === 'object'
      ? Object.keys(metadata.scanIncomplete).filter(k => metadata.scanIncomplete[k])
      : []),
    ...(metadata.cveScanIncomplete ? ['cve'] : []),
    ...(metadata.securityScanIncomplete ? ['security'] : [])
  ])).sort();
  return {
    schemaVersion: COVERAGE_SCHEMA_VERSION,
    status: complete && gaps.length === 0 ? 'complete' : (complete ? 'partial' : 'incomplete'),
    complete,
    allChecksComplete: complete && gaps.length === 0,
    applicable: [],
    completed: [],
    partial: [],
    skipped,
    failed: [],
    notApplicable: [],
    gaps,
    engines: [],
    advisoryGeneration: metadata.advisoryIndex?.generationId || null,
    advisoryStatus: null
  };
}

/**
 * Concise single-block coverage summary lines (`P2-01`).
 */
function formatCoverageSummary(coverage) {
  if (!coverage || typeof coverage !== 'object') return [];
  const norm = coverage.applicable ? coverage : extractCoverageSummary({ coverage });
  const counts = [
    `applicable: ${norm.applicable.length}`,
    `completed: ${norm.completed.length}`,
    norm.partial.length > 0 ? `partial: ${norm.partial.length}` : null,
    norm.skipped.length > 0 ? `skipped: ${norm.skipped.length}` : null,
    norm.failed.length > 0 ? `failed: ${norm.failed.length}` : null,
    norm.notApplicable.length > 0 ? `not applicable: ${norm.notApplicable.length}` : null
  ].filter(Boolean).join(' · ');

  const lines = [`Coverage (${norm.status}): ${counts}`];
  const nonComplete = (norm.engines || []).filter(e => e.state === ENGINE_STATE.PARTIAL || e.state === ENGINE_STATE.SKIPPED || e.state === ENGINE_STATE.FAILED);
  for (const e of nonComplete) {
    lines.push(`  - ${e.id} [${e.state}]: ${e.reason || 'incomplete'}${e.remediation ? ` -> ${e.remediation}` : ''}`);
  }
  return lines;
}

module.exports = {
  COVERAGE_SCHEMA_VERSION,
  ENGINE_STATE,
  ENGINE_REMEDIATION,
  buildCanonicalCoverage,
  isCoverageComplete,
  extractCoverageSummary,
  formatCoverageSummary
};

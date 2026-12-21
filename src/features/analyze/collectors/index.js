// src/features/analyze/collectors/index.js
//
// The collector registry: every check `analyze` runs is one entry here, so
// adding a check means writing one collector file and adding one entry,
// instead of editing runAnalyze()'s hardcoded list, its result
// destructuring, and its "scan incomplete" messages separately.

const { collectCVEData } = require('./cve.collector');
const { collectLicenseData } = require('./license.collector');
const { collectQualityData } = require('./quality.collector');
const { collectSecurityLocalData } = require('./security-local.collector');
const { collectSecurityData } = require('./security.collector');
const { collectOutdatedData, collectUnusedData } = require('./dependency.collector');
const { collectEcosystemData } = require('./ecosystem.collector');
const { collectPredictiveData } = require('./predictive.collector');
const { collectContainerData } = require('./container.collector');
const { collectPolyglotData } = require('./polyglot.collector');
const logger = require('../../../shared/utils/logger').default;

const COLLECTOR_STATUS = Object.freeze({
  COMPLETE: 'complete',
  PARTIAL: 'partial',
  FAILED: 'failed',
  SKIPPED: 'skipped'
});

function normalizeCollectorResult(rawResult, label = 'Check', durationMs = 0) {
  if (rawResult && !Array.isArray(rawResult) && typeof rawResult === 'object' && Array.isArray(rawResult.findings)) {
    const errors = Array.isArray(rawResult.errors) ? rawResult.errors.filter(Boolean) : [];
    const status = rawResult.status || (rawResult.incomplete ? COLLECTOR_STATUS.PARTIAL : COLLECTOR_STATUS.COMPLETE);
    const incomplete = rawResult.incomplete !== undefined
      ? Boolean(rawResult.incomplete)
      : status !== COLLECTOR_STATUS.COMPLETE;
    return {
      findings: rawResult.findings,
      status,
      durationMs: Number.isFinite(rawResult.durationMs) ? rawResult.durationMs : durationMs,
      errors,
      incomplete,
      incompleteReason: rawResult.incompleteReason || errors[0] || (incomplete ? `${label} scan incomplete` : null),
      ...(Array.isArray(rawResult.packages) ? { packages: rawResult.packages } : {}),
      ...(Array.isArray(rawResult.osPackages) ? { osPackages: rawResult.osPackages } : {}),
      ...(Array.isArray(rawResult.bundledNpmPackages) ? { bundledNpmPackages: rawResult.bundledNpmPackages } : {}),
      ...(Array.isArray(rawResult.ecosystemPackages) ? { ecosystemPackages: rawResult.ecosystemPackages } : {}),
      ...(Array.isArray(rawResult.ecosystems) ? { ecosystems: rawResult.ecosystems } : {}),
      ...(rawResult.summary !== undefined ? { summary: rawResult.summary } : {}),
      ...(Array.isArray(rawResult.inventories) ? { inventories: rawResult.inventories } : {})
    };
  }

  if (!Array.isArray(rawResult)) {
    const reason = `${label} collector returned unexpected result`;
    return {
      findings: [],
      status: COLLECTOR_STATUS.FAILED,
      durationMs,
      errors: [reason],
      incomplete: true,
      incompleteReason: reason
    };
  }

  const incomplete = Boolean(rawResult.incomplete);
  const incompleteReason = rawResult.incompleteReason || (incomplete ? `${label} scan incomplete` : null);
  return {
    findings: rawResult,
    status: incomplete ? COLLECTOR_STATUS.PARTIAL : COLLECTOR_STATUS.COMPLETE,
    durationMs,
    errors: incomplete && incompleteReason ? [incompleteReason] : [],
    incomplete,
    incompleteReason,
    ...(rawResult.provenance ? { provenance: rawResult.provenance } : {}),
    ...(rawResult.enrichmentStatus ? { enrichmentStatus: rawResult.enrichmentStatus } : {})
  };
}

async function runCollector(collectorDef, ctx) {
  const start = Date.now();
  try {
    const raw = await collectorDef.run(ctx);
    return normalizeCollectorResult(raw, collectorDef.label, Date.now() - start);
  } catch (error) {
    const durationMs = Date.now() - start;
    const message = error?.message || `${collectorDef.label} collector failed`;
    logger.debug(`${collectorDef.label} collector failed:`, message);
    return {
      findings: [],
      status: COLLECTOR_STATUS.FAILED,
      durationMs,
      errors: [message],
      incomplete: true,
      incompleteReason: message
    };
  }
}

/**
 * @typedef {object} Collector
 * @property {string} id
 * @property {string} label  used in "<label> scan incomplete" messages
 * @property {boolean} needsNetwork  skipped by --offline
 * @property {boolean} defaultEnabled  whether it runs when nothing (a CLI
 *   flag or devcompass.config.json's checks.<id>.enabled) says otherwise
 * @property {(ctx: {projectPath: string, packageJson: object, graph: object|null}) => Promise<Array>} run
 * @property {(collector: import('../../../core/services/issue-collector').IssueCollector, data: Array) => void} addTo
 * @property {string} incompleteMessage  shown when this collector reports incomplete: true
 */
const COLLECTORS = [
  {
    id: 'cve',
    label: 'CVE',
    needsNetwork: true,
    defaultEnabled: true,
    run: (ctx) => collectCVEData(ctx.projectPath, ctx.packageJson, ctx.graph, {
      useCache: ctx.useCache !== false,
      offline: Boolean(ctx.offline)
    }),
    addTo: (collector, data) => collector.addCVEIssues(data),
    incompleteMessage: 'Vulnerability results below may be missing entries — this is not a confirmed clean scan.'
  },
  {
    id: 'license',
    label: 'License',
    // License data comes from the npm registry (cached), so --offline skips
    // it; --fail-on-license still works offline, from the lockfile.
    needsNetwork: true,
    defaultEnabled: true,
    run: (ctx) => collectLicenseData(ctx.projectPath, ctx.packageJson, ctx.graph, { useCache: ctx.useCache !== false }),
    addTo: (collector, data) => collector.addLicenseIssues(data),
    incompleteMessage: 'License results below may be incomplete.'
  },
  {
    id: 'quality',
    label: 'Quality',
    needsNetwork: true,
    defaultEnabled: true,
    run: (ctx) => collectQualityData(ctx.projectPath, ctx.packageJson, { useCache: ctx.useCache !== false }),
    addTo: (collector, data) => collector.addQualityIssues(data),
    incompleteMessage: 'Quality results below may be incomplete.'
  },
  {
    id: 'security-local',
    label: 'Local Security',
    needsNetwork: false,
    defaultEnabled: true,
    run: (ctx) => collectSecurityLocalData(ctx.projectPath, ctx.packageJson, ctx.graph),
    addTo: (collector, data) => collector.addSecurityIssues(data),
    incompleteMessage: 'Local script and manifest source checks could not finish.'
  },
  {
    id: 'security',
    label: 'Security',
    needsNetwork: true,
    defaultEnabled: true,
    run: (ctx) => collectSecurityData(ctx.projectPath, ctx.packageJson, ctx.graph, { useCache: ctx.useCache !== false }),
    addTo: (collector, data) => collector.addSecurityIssues(data),
    incompleteMessage: 'Vulnerability/supply-chain warnings below may be missing entries — this is not a confirmed clean scan.'
  },
  {
    id: 'outdated',
    label: 'Outdated',
    needsNetwork: true,
    defaultEnabled: true,
    run: (ctx) => collectOutdatedData(ctx.projectPath, ctx.packageJson, { useCache: ctx.useCache !== false }),
    addTo: (collector, data) => collector.addOutdatedIssues(data),
    incompleteMessage: 'This is not a confirmation that all packages are up to date.'
  },
  {
    id: 'unused',
    label: 'Unused',
    needsNetwork: false,
    defaultEnabled: true,
    run: (ctx) => collectUnusedData(ctx.projectPath, ctx.packageJson),
    addTo: (collector, data) => collector.addUnusedIssues(data),
    incompleteMessage: 'Unused-dependency results below may be incomplete.'
  },
  {
    id: 'unused-code',
    label: 'Unused Code',
    needsNetwork: false,
    defaultEnabled: false,
    run: (ctx) => require('./unused-code.collector').collectUnusedCodeData(ctx.projectPath, {
      includeDependencies: ctx.unusedDepsActive === false,
      useCache: ctx.useCache !== false,
      astCache: ctx.astCache || null
    }),
    addTo: (collector, data) => collector.addUnusedCodeIssues(data),
    incompleteMessage: 'Unused files/exports/functions/types results below may be incomplete.'
  },
  {
    // Off unless --ecosystem or checks.ecosystem.enabled opts in: it calls
    // GitHub's API, which allows only 60 requests an hour without a token.
    id: 'ecosystem',
    label: 'Ecosystem',
    needsNetwork: true,
    defaultEnabled: false,
    run: (ctx) => collectEcosystemData(ctx.projectPath, ctx.packageJson),
    addTo: (collector, data) => collector.addEcosystemIssues(data),
    incompleteMessage: 'Ecosystem alerts below may be missing entries.'
  },
  {
    // Same GitHub API limit as ecosystem, and opted into by the same flag.
    id: 'predictive',
    label: 'Predictive',
    needsNetwork: true,
    defaultEnabled: false,
    run: (ctx) => collectPredictiveData(ctx.projectPath, ctx.packageJson),
    addTo: (collector, data) => collector.addPredictiveIssues(data),
    incompleteMessage: 'Bug-activity warnings below may be missing entries for those packages.'
  },
  {
    id: 'container',
    label: 'Container security',
    needsNetwork: false,
    defaultEnabled: false,
    run: (ctx) => collectContainerData(ctx.projectPath, {
      offline: Boolean(ctx.offline),
      useCache: ctx.useCache,
      image: ctx.containerImage || null,
      tarball: ctx.containerTarball || null,
      dockerfile: ctx.dockerfile || null
    }),
    addTo: (collector, data) => collector.addContainerIssues(data),
    incompleteMessage: 'Container OS CVE lookups below may be missing entries for some image packages.'
  },
  {
    id: 'polyglot',
    label: 'Multi-language ecosystems',
    needsNetwork: false,
    defaultEnabled: false,
    run: (ctx) => collectPolyglotData(ctx.projectPath, {
      langs: ctx.polyglotLangs || null,
      offline: Boolean(ctx.offline),
      useCache: ctx.useCache
    }),
    addTo: (collector, data) => collector.addPolyglotIssues(data),
    incompleteMessage: 'Python/Go/Rust/Java OSV CVE lookups below may be incomplete.'
  }
];

const GITHUB_API_CHECKS = ['ecosystem', 'predictive'];
const UNUSED_CODE_CHECKS = ['unused-code'];
const CONTAINER_CHECKS = ['container'];
const POLYGLOT_CHECKS = ['polyglot'];

// Which collectors run: devcompass.config.json's checks.<id>.enabled wins;
// otherwise ecosystem/predictive follow includeEcosystem (--ecosystem),
// unused-code follows includeUnusedCode (--unused-code), and the rest follow
// their own defaultEnabled. offline then drops anything that needs the network,
// whatever turned it on.
const NON_COLLECTOR_CHECK_IDS = ['reachability'];

function resolveEnabledCollectors({ checksConfig = {}, offline = false, advisoryCapability = null, includeEcosystem = false, includeUnusedCode = false, includeContainer = false, includePolyglot = false } = {}) {
  const knownIds = [...COLLECTORS.map(c => c.id), ...NON_COLLECTOR_CHECK_IDS];
  const unknown = Object.keys(checksConfig).filter(id => !knownIds.includes(id));
  if (unknown.length > 0) {
    throw new Error(`devcompass.config.json: unknown check${unknown.length > 1 ? 's' : ''} ${unknown.map(id => `"${id}"`).join(', ')} under "checks" (valid: ${knownIds.join(', ')})`);
  }

  return COLLECTORS.filter(collector => {
    const canRunOffline = collector.id === 'cve' && Boolean(advisoryCapability?.canScanOffline);
    if (offline && collector.needsNetwork && !canRunOffline) return false;
    const enabled = checksConfig[collector.id]?.enabled;
    if (typeof enabled === 'boolean') return enabled;
    if (GITHUB_API_CHECKS.includes(collector.id)) return includeEcosystem;
    if (UNUSED_CODE_CHECKS.includes(collector.id)) return includeUnusedCode;
    if (CONTAINER_CHECKS.includes(collector.id)) return includeContainer;
    if (POLYGLOT_CHECKS.includes(collector.id)) return includePolyglot;
    return collector.defaultEnabled;
  });
}

module.exports = { COLLECTORS, COLLECTOR_STATUS, resolveEnabledCollectors, normalizeCollectorResult, runCollector };

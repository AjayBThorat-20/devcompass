// src/index.js
//
// AR-07: a public programmatic API, so other tools (bots, dashboards, CI
// wrappers) can build on DevCompass's core without shelling out to the CLI
// and parsing text/JSON output. These signatures are part of the semver
// promise (see package.json's "exports" field) — a breaking change to any
// of them is a major-version bump, same as a removed CLI flag.

const { runAnalyze } = require('./features/analyze');
const { createFixPlan } = require('./features/fix/planners/fix.planner');
const { loadProjectConfig, applyIgnores } = require('./core/config/project-config');
const { evaluatePolicy } = require('./core/services/policy-gate');
const { saveBaseline, loadBaseline, applyBaseline } = require('./core/services/baseline');
const { HealthCalculator } = require('./core/services/health-calculator');
const { loadDependencyGraph } = require('./core/graph');
const { why } = require('./core/graph/why');
const { checkPackage, checkPackages } = require('./features/preinstall');
const { createMcpServer } = require('./features/mcp/server');
const { analyzeUnusedCode } = require('./features/unused');
const { analyzeReachability, buildSourceImportGraph, analyzeCrossLangReachability } = require('./features/reachability');
const { analyzeContainer } = require('./features/container');
const { discoverRepository } = require('./core/discovery');
const { buildScanPlan } = require('./core/discovery/scan-plan');
const { runDoctor } = require('./features/doctor');
const { runSetup } = require('./features/setup');
const { evaluateHierarchicalPolicy, resolveEffectivePolicy, validateOrgPolicy } = require('./core/config/org-policy');
const { buildCanonicalCoverage, isCoverageComplete, extractCoverageSummary, formatCoverageSummary } = require('./core/services/coverage');
const { resolveAdvisoryCapability } = require('./features/cve/github-advisory.provider');
const monitor = require('./features/monitor');
const protect = require('./features/protect');
const team = require('./features/team');
const release = require('./features/release');
const {
  analyzeEcosystems,
  whyEcosystem,
  registerEcosystemAdapter,
  listEcosystemAdapters
} = require('./features/ecosystems');

module.exports = {
  analyze: runAnalyze,
  discoverRepository,
  buildScanPlan,
  runDoctor,
  runSetup,
  evaluateHierarchicalPolicy,
  resolveEffectivePolicy,
  validateOrgPolicy,
  buildCanonicalCoverage,
  isCoverageComplete,
  extractCoverageSummary,
  formatCoverageSummary,
  resolveAdvisoryCapability,
  watchProject: monitor.watchProject,
  checkWatch: monitor.checkWatch,
  getWatchStatus: monitor.getWatchStatus,
  startMonitorScheduler: monitor.startMonitorScheduler,
  diffInventories: monitor.diffInventories,
  runProtectedInstall: protect.runProtectedInstall,
  createTeamServer: team.createTeamServer,
  createEvidenceBundle: release.createEvidenceBundle,
  verifyEvidenceBundle: release.verifyEvidenceBundle,
  replayEvidenceBundle: release.replayEvidenceBundle,
  analyzeUnusedCode,
  analyzeReachability,
  analyzeCrossLangReachability,
  analyzeContainer,
  analyzeEcosystems,
  whyEcosystem,
  registerEcosystemAdapter,
  listEcosystemAdapters,
  buildSourceImportGraph,
  checkPackage,
  checkPackages,
  createMcpServer,
  createFixPlan,
  loadProjectConfig,
  applyIgnores,
  evaluatePolicy,
  saveBaseline,
  loadBaseline,
  applyBaseline,
  HealthCalculator,
  loadDependencyGraph,
  why
};

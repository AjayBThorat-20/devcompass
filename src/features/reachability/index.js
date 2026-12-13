// src/features/reachability/index.js

const { buildSourceImportGraph, analyzeSourceFileAst, splitPackageSpecifier } = require('./source-graph.builder');
const { resolveAdvisorySymbolSpec, loadVulnerableSymbolsData } = require('./vulnerable-symbols');
const {
  REACHABILITY_STATUS,
  inspectInstalledPackage,
  findInstalledPackageDir,
  analyzeTargetReachability,
  enrichIssuesWithReachability,
  analyzeReachability
} = require('./reachability.analyzer');
const {
  renderReachabilityConsole,
  renderReachabilityMarkdown,
  renderReachabilitySarif,
  renderReachabilityReport
} = require('./renderers');

module.exports = {
  REACHABILITY_STATUS,
  buildSourceImportGraph,
  analyzeSourceFileAst,
  splitPackageSpecifier,
  resolveAdvisorySymbolSpec,
  loadVulnerableSymbolsData,
  inspectInstalledPackage,
  findInstalledPackageDir,
  analyzeTargetReachability,
  enrichIssuesWithReachability,
  analyzeReachability,
  renderReachabilityConsole,
  renderReachabilityMarkdown,
  renderReachabilitySarif,
  renderReachabilityReport
};

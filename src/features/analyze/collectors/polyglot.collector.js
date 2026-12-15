// src/features/analyze/collectors/polyglot.collector.js
//
// Collector adapter for DevCompass v6.0.0 multi-language ecosystem scanning
// (Python, Go, Rust, Java via `--polyglot`, `--langs`, or auto-detected non-JS projects).

const { analyzeEcosystems } = require('../../ecosystems');
const logger = require('../../../shared/utils/logger').default;

async function collectPolyglotData(projectPath, options = {}) {
  try {
    const report = await analyzeEcosystems(projectPath, {
      langs: options.langs || null,
      offline: Boolean(options.offline),
      useCache: options.useCache !== false,
      applyConfigIgnores: false
    });

    const issues = Array.isArray(report.findings) ? [...report.findings] : [];
    issues.ecosystemPackages = report.packages || [];
    issues.ecosystems = report.ecosystems || [];
    issues.polyglotSummary = report.summary || null;
    if (report.incomplete) {
      issues.incomplete = true;
      issues.incompleteReason = (report.incompleteReasons || []).join('; ') || 'Multi-language OSV CVE lookup incomplete';
    }
    return issues;
  } catch (error) {
    logger.debug('Polyglot collection failed:', error.message);
    const failed = [];
    failed.incomplete = true;
    failed.incompleteReason = error.message || 'Multi-language collection failed';
    return failed;
  }
}

module.exports = { collectPolyglotData };

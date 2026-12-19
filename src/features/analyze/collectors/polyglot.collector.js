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

    const findings = Array.isArray(report.findings) ? [...report.findings] : [];
    const ecosystemPackages = report.packages || [];
    const incompleteReasons = Array.isArray(report.incompleteReasons) ? report.incompleteReasons : [];
    return {
      findings,
      packages: ecosystemPackages,
      ecosystemPackages,
      ecosystems: report.ecosystems || [],
      summary: report.summary || null,
      status: report.incomplete ? 'partial' : 'complete',
      incomplete: Boolean(report.incomplete),
      incompleteReason: report.incomplete ? (incompleteReasons.join('; ') || 'Multi-language OSV CVE lookup incomplete') : null,
      errors: report.incomplete ? (incompleteReasons.length > 0 ? incompleteReasons : ['Multi-language OSV CVE lookup incomplete']) : []
    };
  } catch (error) {
    logger.debug('Polyglot collection failed:', error.message);
    const reason = error.message || 'Multi-language collection failed';
    return {
      findings: [],
      packages: [],
      ecosystemPackages: [],
      ecosystems: [],
      summary: null,
      status: 'failed',
      incomplete: true,
      incompleteReason: reason,
      errors: [reason]
    };
  }
}

module.exports = { collectPolyglotData };

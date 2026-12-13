// src/features/analyze/collectors/unused-code.collector.js
//
// Collector adapter for v5.3.0 complete unused-code intelligence (`--unused-code`
// or `checks['unused-code'].enabled: true` in devcompass.config.json).

const { analyzeUnusedCode } = require('../../unused');
const logger = require('../../../shared/utils/logger').default;

async function collectUnusedCodeData(projectPath, options = {}) {
  try {
    // When the dedicated `unused` dependency collector already runs, exclude
    // `dependencies` here so package-level unused findings are never emitted twice.
    const defaultTypes = options.includeDependencies
      ? 'all'
      : 'files,exports,functions,types,unlisted,unresolved,enumMembers,duplicates';

    const report = await analyzeUnusedCode(projectPath, {
      types: options.types || defaultTypes,
      production: Boolean(options.production),
      includeEntryExports: Boolean(options.includeEntryExports),
      ignoreTests: Boolean(options.ignoreTests),
      useKnip: options.useKnip !== false,
      includeAst: options.includeAst !== false,
      useCache: options.useCache !== false,
      astCache: options.astCache || null
    });

    const issues = Array.isArray(report.issues) ? [...report.issues] : [];
    if (report.astCache) issues.astCache = report.astCache;
    if (report.incomplete) {
      issues.incomplete = true;
      issues.incompleteReason = report.incompleteReason || 'Unused-code scan incomplete';
    }
    return issues;
  } catch (error) {
    logger.debug('Unused code collection failed:', error.message);
    const failed = [];
    failed.incomplete = true;
    failed.incompleteReason = error.message || 'Unused code collection failed';
    return failed;
  }
}

module.exports = { collectUnusedCodeData };

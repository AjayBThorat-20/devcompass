// src/features/analyze/collectors/container.collector.js
//
// Opt-in collector adapter for DevCompass v5.6.0 container security scanning
// (`--container` or `checks.container.enabled: true` in devcompass.config.json).

const { analyzeContainer } = require('../../container');
const logger = require('../../../shared/utils/logger').default;

async function collectContainerData(projectPath, options = {}) {
  try {
    const report = await analyzeContainer(projectPath, {
      dockerfile: options.dockerfile || null,
      tarball: options.tarball || options.containerTarball || null,
      image: options.image || options.containerImage || null,
      offline: Boolean(options.offline),
      useCache: options.useCache !== false,
      applyConfigIgnores: false
    });

    const issues = Array.isArray(report.findings) ? [...report.findings] : [];
    issues.osPackages = report.osPackages || [];
    issues.bundledNpmPackages = report.bundledNpmPackages || [];
    issues.containerSummary = report.summary || null;
    issues.inventories = report.inventories || [];
    if (report.incomplete) {
      issues.incomplete = true;
      issues.incompleteReason = (report.incompleteReasons || []).join('; ') || 'Container OS CVE check incomplete';
    }
    return issues;
  } catch (error) {
    logger.debug('Container collection failed:', error.message);
    const failed = [];
    failed.incomplete = true;
    failed.incompleteReason = error.message || 'Container collection failed';
    return failed;
  }
}

module.exports = { collectContainerData };

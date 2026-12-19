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

    const findings = Array.isArray(report.findings) ? [...report.findings] : [];
    const osPackages = report.osPackages || [];
    const bundledNpmPackages = report.bundledNpmPackages || [];
    const incompleteReasons = Array.isArray(report.incompleteReasons) ? report.incompleteReasons : [];
    return {
      findings,
      packages: [...osPackages, ...bundledNpmPackages],
      osPackages,
      bundledNpmPackages,
      summary: report.summary || null,
      inventories: report.inventories || [],
      status: report.incomplete ? 'partial' : 'complete',
      incomplete: Boolean(report.incomplete),
      incompleteReason: report.incomplete ? (incompleteReasons.join('; ') || 'Container OS CVE check incomplete') : null,
      errors: report.incomplete ? (incompleteReasons.length > 0 ? incompleteReasons : ['Container OS CVE check incomplete']) : []
    };
  } catch (error) {
    logger.debug('Container collection failed:', error.message);
    const reason = error.message || 'Container collection failed';
    return {
      findings: [],
      packages: [],
      osPackages: [],
      bundledNpmPackages: [],
      summary: null,
      inventories: [],
      status: 'failed',
      incomplete: true,
      incompleteReason: reason,
      errors: [reason]
    };
  }
}

module.exports = { collectContainerData };

// src/features/analyze/collectors/quality.collector.js

const fs = require('fs');
const path = require('path');
const dynamicQuality = require('../../quality/dynamic-quality.service');
const logger = require('../../../shared/utils/logger').default;

async function collectQualityData(projectPath, packageJson = null, { useCache = true } = {}) {
  try {
    if (!packageJson) {
      packageJson = JSON.parse(fs.readFileSync(path.join(projectPath, 'package.json'), 'utf8'));
    }
    const dependencies = { ...(packageJson.dependencies || {}), ...(packageJson.devDependencies || {}) };
    const packages = Object.entries(dependencies).map(([name, version]) => ({ name, version }));
    if (packages.length === 0) return [];

    const analyses = await dynamicQuality.analyzeBatch(packages, { useCache });
    const issues = analyses.filter(pkg => pkg.status !== 'healthy').map(pkg => ({
      package: pkg.package,
      version: pkg.version,
      status: pkg.status,
      healthScore: pkg.healthScore,
      lastUpdate: pkg.lastUpdate,
      ageMonths: pkg.ageMonths,
      deprecated: pkg.deprecated,
      alternative: pkg.alternative ? { replacement: pkg.alternative.replacement || pkg.alternative, reason: pkg.alternative.reason } : null
    }));
    if (analyses.incomplete) {
      issues.incomplete = true;
      issues.incompleteReason = analyses.incompleteReason;
    }
    return issues;
  } catch (error) {
    logger.debug('Quality collection failed:', error.message);
    const result = [];
    result.incomplete = true;
    result.incompleteReason = error.message || 'Quality collection failed';
    return result;
  }
}

module.exports = { collectQualityData };
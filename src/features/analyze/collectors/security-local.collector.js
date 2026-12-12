// src/features/analyze/collectors/security-local.collector.js
//
// Offline local supply-chain checks (install scripts in node_modules and
// unpinned http/git URLs in package.json) separated from network registry/OSV
// lookups so `--offline` still flags local supply-chain risks.

const fs = require('fs');
const path = require('path');
const { collectLocalSupplyChainWarnings } = require('../../security/supply-chain.analyzer');
const logger = require('../../../shared/utils/logger').default;

async function collectSecurityLocalData(projectPath, packageJson = null, graph = null) {
  try {
    if (!packageJson) {
      const packageJsonPath = path.join(projectPath, 'package.json');
      if (!fs.existsSync(packageJsonPath)) return [];
      packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
    }
    const dependencies = {
      ...(packageJson.dependencies || {}),
      ...(packageJson.optionalDependencies || {}),
      ...(packageJson.devDependencies || {})
    };
    return collectLocalSupplyChainWarnings(projectPath, dependencies, packageJson, graph);
  } catch (error) {
    logger.debug('Local security collection failed:', error.message);
    const warnings = [];
    warnings.incomplete = true;
    warnings.incompleteReason = error.message || 'Local security scan could not complete';
    return warnings;
  }
}

module.exports = { collectSecurityLocalData };

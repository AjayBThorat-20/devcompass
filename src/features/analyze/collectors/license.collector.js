// src/features/analyze/collectors/license.collector.js

const fs = require('fs');
const path = require('path');
const dynamicLicense = require('../../quality/dynamic-license.service');
const logger = require('../../../shared/utils/logger').default;

async function collectLicenseData(projectPath, packageJson = null) {
  try {
    if (!packageJson) {
      const packageJsonPath = path.join(projectPath, 'package.json');
      if (!fs.existsSync(packageJsonPath)) return [];
      packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
    }

    const dependencies = {
      ...(packageJson.dependencies || {}),
      ...(packageJson.devDependencies || {})
    };

    const entries = Object.entries(dependencies);
    if (entries.length === 0) return [];

    const projectLicense = packageJson.license || 'MIT';
    const localAnalyses = [];
    const needRegistry = [];

    for (const [name, declaredVersion] of entries) {
      const local = readInstalledMetadata(projectPath, name, declaredVersion);
      if (local.license) {
        const analysis = dynamicLicense.analyzePackageData(
          { name, version: local.version, license: local.license },
          local.version
        );
        if (analysis) localAnalyses.push(analysis);
      } else {
        needRegistry.push({ name, version: local.version });
      }
    }

    let remoteAnalyses = [];
    if (needRegistry.length > 0) {
      remoteAnalyses = await dynamicLicense.analyzeBatch(needRegistry);
    }

    const allAnalyses = [...localAnalyses, ...remoteAnalyses];
    const issues = allAnalyses
      .filter(a => a && a.riskLevel !== 'low' && a.riskLevel !== 'unknown')
      .map(a => ({
        package: a.package,
        version: a.version,
        license: a.license,
        riskLevel: a.riskLevel,
        risk: a.risk,
        projectLicense,
        alternative: a.alternative ? { replacement: a.alternative.replacement, reason: a.alternative.reason } : null
      }));

    if (needRegistry.length > 0 && remoteAnalyses.length < needRegistry.length) {
      issues.incomplete = true;
      issues.incompleteReason = `Could not resolve license metadata for ${needRegistry.length - remoteAnalyses.length} package(s)`;
    }

    return issues;
  } catch (error) {
    logger.debug('License collection failed:', error.message);
    const issues = [];
    issues.incomplete = true;
    issues.incompleteReason = error.message;
    return issues;
  }
}

function readInstalledMetadata(projectPath, packageName, declaredVersion) {
  try {
    const installedPackageJsonPath = path.join(projectPath, 'node_modules', packageName, 'package.json');
    if (fs.existsSync(installedPackageJsonPath)) {
      const installedPackageJson = JSON.parse(fs.readFileSync(installedPackageJsonPath, 'utf8'));
      return {
        version: installedPackageJson.version || cleanDeclared(declaredVersion),
        license: installedPackageJson.license || null
      };
    }
  } catch (error) {
    logger.debug(`Could not resolve installed version for ${packageName}:`, error.message);
  }

  return { version: cleanDeclared(declaredVersion), license: null };
}

function cleanDeclared(declaredVersion) {
  if (typeof declaredVersion === 'string') {
    return declaredVersion.replace(/^[\^~>=<\s]+/, '');
  }
  return 'unknown';
}

module.exports = { collectLicenseData };
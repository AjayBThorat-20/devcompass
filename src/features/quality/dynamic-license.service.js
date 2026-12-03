// src/features/quality/dynamic-license.service.js

const path = require('path');
const fs = require('fs');
const registryClient = require('../../shared/services/registry-client');
const logger = require('../../shared/utils/logger').default;

const LICENSE_RISKS = JSON.parse(
  fs.readFileSync(path.join(__dirname, '../../../data/license-risks.json'), 'utf8')
);

const GPL_ALTERNATIVES = JSON.parse(
  fs.readFileSync(path.join(__dirname, '../../../data/gpl-alternatives.json'), 'utf8')
);

async function analyzePackage(packageName, installedVersion = null) {
  const packageData = await registryClient.fetchPackage(packageName);
  if (!packageData) return null;
  return analyzePackageData(packageData, installedVersion);
}

const RISK_RANK = { low: 0, unknown: 1, medium: 2, high: 3, critical: 4 };

function extractLicenseString(license) {
  if (typeof license === 'string') return license.trim() || 'Unknown';
  if (license && typeof license === 'object' && typeof license.type === 'string') {
    return license.type.trim() || 'Unknown';
  }
  return 'Unknown';
}

function evaluateLicenseExpression(license) {
  const raw = extractLicenseString(license);
  if (raw === 'Unknown') {
    return { license: 'Unknown', riskInfo: { level: 'unknown', risk: 'License terms unclear' } };
  }

  // Dual-licensed `A OR B` is usable under whichever alternative has the
  // lowest risk; `A AND B` requires complying with all parts (highest risk).
  const alternatives = raw.replace(/[()]/g, ' ').split(/\s+OR\s+/i).map(s => s.trim()).filter(Boolean);
  if (alternatives.length === 0) {
    return { license: 'Unknown', riskInfo: { level: 'unknown', risk: 'License terms unclear' } };
  }

  let bestAlt = null;
  for (const alt of alternatives) {
    const parts = alt.split(/\s+AND\s+/i).map(s => s.trim()).filter(Boolean);
    let worstPart = null;
    for (const part of parts) {
      const info = LICENSE_RISKS[part] || { level: 'unknown', risk: 'License terms unclear' };
      if (!worstPart || RISK_RANK[info.level] > RISK_RANK[worstPart.info.level]) {
        worstPart = { id: part, info };
      }
    }
    if (worstPart && (!bestAlt || RISK_RANK[worstPart.info.level] < RISK_RANK[bestAlt.info.level])) {
      bestAlt = worstPart;
    }
  }

  if (!bestAlt) {
    return { license: raw, riskInfo: { level: 'unknown', risk: 'License terms unclear' } };
  }

  return {
    license: alternatives.length === 1 && !/\s+AND\s+/i.test(alternatives[0]) ? bestAlt.id : raw,
    riskInfo: bestAlt.info
  };
}

function analyzePackageData(packageData, installedVersion = null) {
  try {
    if (!packageData || !packageData.name) return null;

    const packageName = packageData.name;
    const rawLicense = packageData.license || 'Unknown';
    const { license: normalizedLicense, riskInfo } = evaluateLicenseExpression(rawLicense);

    const resolvedVersion = installedVersion && installedVersion !== 'unknown'
      ? installedVersion
      : (packageData.version || 'unknown');

    return {
      package: packageName,
      version: resolvedVersion,
      license: normalizedLicense,
      riskLevel: riskInfo.level,
      risk: riskInfo.risk,
      isGPL: normalizedLicense.toUpperCase().includes('GPL'),
      isPermissive: riskInfo.level === 'low',
      alternative: riskInfo.level === 'low' || riskInfo.level === 'unknown' ? null : (GPL_ALTERNATIVES[packageName] || null)
    };
  } catch (error) {
    logger.debug('[dynamic-license] analyzePackageData failed:', error.message);
    return null;
  }
}

async function analyzeBatch(packages, { useCache = true } = {}) {
  if (!Array.isArray(packages)) return [];

  const packageArray = packages.map(p => (typeof p === 'string' ? { name: p } : p)).filter(p => p && p.name);
  const packageNames = packageArray.map(p => p.name);

  if (packageNames.length === 0) return [];

  const packageDataMap = await registryClient.fetchBatch(packageNames, useCache);
  const results = [];

  for (const pkg of packageArray) {
    const data = packageDataMap.get(pkg.name);
    if (!data) continue;
    const analysis = analyzePackageData(data, pkg.version);
    if (analysis) results.push(analysis);
  }

  return results;
}

function getLicenseConflicts(analyses, projectLicense = 'MIT') {
  const conflicts = { critical: [], high: [], medium: [], unknown: [], clean: 0 };
  const analysesArray = Array.isArray(analyses) ? analyses : [];

  analysesArray.forEach(analysis => {
    if (!analysis) return;

    const entry = {
      package: analysis.package,
      license: analysis.license,
      projectLicense,
      message: `${analysis.license} license: ${analysis.risk}`,
      alternative: analysis.alternative ? analysis.alternative.replacement : null
    };

    if (analysis.riskLevel === 'critical') conflicts.critical.push(entry);
    else if (analysis.riskLevel === 'high') conflicts.high.push(entry);
    else if (analysis.riskLevel === 'medium') conflicts.medium.push(entry);
    else if (analysis.riskLevel === 'unknown') conflicts.unknown.push(entry);
    else conflicts.clean++;
  });

  return conflicts;
}

function getLicenseRisk(license) {
  return evaluateLicenseExpression(license).riskInfo.level;
}

function isCommercialCompatible(license) {
  const risk = getLicenseRisk(license);
  return risk === 'low' || risk === 'unknown';
}

function normalizeLicense(license) {
  return evaluateLicenseExpression(license).license;
}

module.exports = {
  analyzePackage,
  analyzePackageData,
  analyzeBatch,
  getLicenseConflicts,
  getLicenseRisk,
  isCommercialCompatible,
  LICENSE_RISKS,
  GPL_ALTERNATIVES
};
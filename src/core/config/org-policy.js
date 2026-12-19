// src/core/config/org-policy.js
//
// v6.7 Organization Policy Hierarchy & Waiver Governance (`POL-01`–`POL-05`):
// Enforces non-overridable organization/team policy floors (`minFailOn`,
// `requiresStrict`, `bannedLicenses`, `maxWaiverDays`, `requireWaiverApprover`)
// across org -> team -> project -> CLI layers without allowing lower layers to relax floors.

const fs = require('fs');
const path = require('path');
const { loadProjectConfig } = require('./project-config');
const { resolveScanPolicyOptions } = require('./scan-options');
const { isLicenseBlocked } = require('../services/policy-gate');

const SEV_RANK = { low: 1, medium: 2, high: 3, kev: 3, critical: 4 };

function stricterFailOn(a, b) {
  if (!a) return b || null;
  if (!b) return a || null;
  // Lower rank = more sensitive threshold (`low` blocks >= low, stricter than `critical`)
  return (SEV_RANK[a] || 99) <= (SEV_RANK[b] || 99) ? a : b;
}

function loadOrgPolicyFile(filePath) {
  if (!filePath) return null;
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Organization policy file not found: ${resolved}`);
  }
  const parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Organization policy file must contain a JSON object');
  }
  return parsed;
}

function validateWaiversAgainstOrgPolicy(ignoreList = [], orgPolicy = {}, now = new Date()) {
  const violations = [];
  const maxDays = Number.isFinite(orgPolicy.maxWaiverDays) ? orgPolicy.maxWaiverDays : null;
  const requireApprover = Boolean(orgPolicy.requireWaiverApprover);
  const bannedPackages = new Set(Array.isArray(orgPolicy.unwaivablePackages) ? orgPolicy.unwaivablePackages : []);
  const bannedRules = new Set(Array.isArray(orgPolicy.unwaivableRules) ? orgPolicy.unwaivableRules : []);

  for (const entry of ignoreList || []) {
    if (!entry) continue;
    if (entry.package && bannedPackages.has(entry.package)) {
      violations.push(`Waiver for package "${entry.package}" prohibited by organization policy`);
    }
    if (entry.rule && bannedRules.has(entry.rule)) {
      violations.push(`Waiver for rule "${entry.rule}" prohibited by organization policy`);
    }
    if (requireApprover && (!entry.approvedBy || typeof entry.approvedBy !== 'string' || !entry.approvedBy.trim())) {
      violations.push(`Waiver "${entry.id || entry.package || 'unknown'}" requires an "approvedBy" approver per organization policy`);
    }
    if (maxDays !== null) {
      if (!entry.expires) {
        violations.push(`Waiver "${entry.id || entry.package || 'unknown'}" must declare an "expires" date (max ${maxDays} days) per organization policy`);
      } else {
        const expMs = Date.parse(entry.expires);
        const diffDays = (expMs - now.getTime()) / (24 * 60 * 60 * 1000);
        if (!Number.isFinite(expMs) || diffDays > maxDays) {
          violations.push(`Waiver "${entry.id || entry.package || 'unknown'}" expiry exceeds organization maximum of ${maxDays} day(s)`);
        }
      }
    }
  }
  return violations;
}

function evaluateHierarchicalPolicy({
  projectPath = process.cwd(),
  orgPolicy = null,
  teamPolicy = null,
  cliOptions = {},
  now = new Date()
} = {}) {
  const resolvedProj = path.resolve(projectPath || process.cwd());
  const projectConfig = loadProjectConfig(resolvedProj);
  const org = typeof orgPolicy === 'string' ? loadOrgPolicyFile(orgPolicy) : (orgPolicy || {});
  const team = typeof teamPolicy === 'string' ? loadOrgPolicyFile(teamPolicy) : (teamPolicy || {});

  const mergedRequiresStrict = Boolean(org.requiresStrict || team.requiresStrict);
  const mergedFloorFailOn = stricterFailOn(org.minFailOn || null, team.minFailOn || null);
  const mergedBannedLicenses = Array.from(new Set([
    ...(Array.isArray(org.bannedLicenses) ? org.bannedLicenses : []),
    ...(Array.isArray(team.bannedLicenses) ? team.bannedLicenses : [])
  ]));

  const baseResolved = resolveScanPolicyOptions({
    ...cliOptions,
    jobPolicy: { requiresStrict: mergedRequiresStrict }
  }, projectConfig, { contextSource: 'cli' });

  const finalFailOn = stricterFailOn(baseResolved.effectiveFailOn, mergedFloorFailOn);
  const finalLicenses = Array.from(new Set([
    ...(baseResolved.effectiveFailOnLicenses || []),
    ...mergedBannedLicenses
  ]));

  const waiverViolations = validateWaiversAgainstOrgPolicy(projectConfig.ignore, org, now);

  // Check if CLI tried to permit a banned org license via waiver
  const blockedLicenseConflict = mergedBannedLicenses.some(lic =>
    Array.isArray(cliOptions.allowLicenses) && cliOptions.allowLicenses.some(a => !isLicenseBlocked(a, [lic]))
  );
  if (blockedLicenseConflict) {
    waiverViolations.push('Cannot waive organization-banned licenses');
  }

  return {
    projectPath: resolvedProj,
    compliant: waiverViolations.length === 0,
    waiverViolations,
    effectivePolicy: {
      failOn: finalFailOn,
      failOnFloorApplied: Boolean(mergedFloorFailOn && finalFailOn === mergedFloorFailOn && baseResolved.effectiveFailOn !== mergedFloorFailOn),
      failOnLicenses: finalLicenses,
      requiresStrict: mergedRequiresStrict,
      allowIncomplete: baseResolved.effectiveAllowIncomplete,
      failOnIncomplete: baseResolved.effectiveFailOnIncomplete,
      origins: {
        ...baseResolved.origins,
        failOn: mergedFloorFailOn && finalFailOn === mergedFloorFailOn && baseResolved.effectiveFailOn !== mergedFloorFailOn
          ? 'organization'
          : baseResolved.origins.failOn,
        licenses: mergedBannedLicenses.length > 0 ? 'organization+project' : baseResolved.origins.licenses
      }
    }
  };
}

module.exports = {
  loadOrgPolicyFile,
  validateWaiversAgainstOrgPolicy,
  evaluateHierarchicalPolicy,
  stricterFailOn
};

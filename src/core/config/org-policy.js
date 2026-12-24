// src/core/config/org-policy.js
//
// v6.7 / v7.0.1 Organization Policy Hierarchy & Immutable EffectivePolicy (`POL-01`–`POL-05`, `P0-04`):
// Enforces non-overridable organization/team policy floors (`minFailOn`,
// `requiresStrict`, `bannedLicenses`, `requiredChecks`, `maxWaiverDays`,
// `requireWaiverApprover`, `allowedApprovers`, `unwaivablePackages`,
// `unwaivableRules`) across CLI, SDK, MCP, CI, monitor, protect, fix, and
// release replay without allowing lower layers to relax floors.

const fs = require('fs');
const path = require('path');
const { loadProjectConfig } = require('./project-config');
const { resolveScanPolicyOptions } = require('./scan-options');
const { isLicenseBlocked, validateFailOn, evaluatePolicy } = require('../services/policy-gate');
const { isCoverageComplete, extractCoverageSummary } = require('../services/coverage');

const SEV_RANK = { low: 1, medium: 2, high: 3, kev: 3, critical: 4 };
const ORG_POLICY_KEYS = [
  '$schema',
  'minFailOn',
  'requiresStrict',
  'bannedLicenses',
  'unwaivablePackages',
  'unwaivableRules',
  'requireWaiverApprover',
  'allowedApprovers',
  'maxWaiverDays',
  'requiredChecks',
  'trustedAuthority',
  'projectScope'
];

function stricterFailOn(a, b) {
  if (!a) return b || null;
  if (!b) return a || null;
  // Lower rank = more sensitive threshold (`low` blocks >= low, stricter than `critical`)
  return (SEV_RANK[a] || 99) <= (SEV_RANK[b] || 99) ? a : b;
}

function validateOrgPolicy(raw, label = 'Organization policy') {
  if (raw === null || raw === undefined) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${label} must contain a JSON object`);
  }
  const unknown = Object.keys(raw).filter(k => !ORG_POLICY_KEYS.includes(k));
  if (unknown.length > 0) {
    throw new Error(`${label} contains unknown key(s): ${unknown.join(', ')}`);
  }
  const normalized = { ...raw };
  if (raw.minFailOn !== undefined && raw.minFailOn !== null) {
    normalized.minFailOn = validateFailOn(raw.minFailOn);
  }
  for (const boolKey of ['requiresStrict', 'requireWaiverApprover']) {
    if (raw[boolKey] !== undefined && typeof raw[boolKey] !== 'boolean') {
      throw new Error(`${label}.${boolKey} must be a boolean`);
    }
  }
  for (const arrKey of ['bannedLicenses', 'unwaivablePackages', 'unwaivableRules', 'requiredChecks', 'allowedApprovers']) {
    if (raw[arrKey] !== undefined) {
      if (!Array.isArray(raw[arrKey]) || !raw[arrKey].every(v => typeof v === 'string' && v.trim().length > 0)) {
        throw new Error(`${label}.${arrKey} must be an array of non-empty strings`);
      }
      normalized[arrKey] = raw[arrKey].map(v => v.trim());
    }
  }
  if (raw.maxWaiverDays !== undefined && raw.maxWaiverDays !== null) {
    if (!Number.isInteger(raw.maxWaiverDays) || raw.maxWaiverDays < 0) {
      throw new Error(`${label}.maxWaiverDays must be a non-negative integer`);
    }
  }
  if (raw.trustedAuthority !== undefined && typeof raw.trustedAuthority !== 'string') {
    throw new Error(`${label}.trustedAuthority must be a string`);
  }
  if (raw.projectScope !== undefined && typeof raw.projectScope !== 'string') {
    throw new Error(`${label}.projectScope must be a string`);
  }
  return normalized;
}

function loadOrgPolicyFile(filePath, label = 'Organization policy') {
  if (!filePath) return null;
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`${label} file not found: ${resolved}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  } catch (err) {
    throw new Error(`${label} file is not valid JSON (${resolved}): ${err.message}`);
  }
  return validateOrgPolicy(parsed, label);
}

function mergePolicyConstraints(orgPolicy = {}, teamPolicy = {}) {
  const org = validateOrgPolicy(orgPolicy, 'Organization policy');
  const team = validateOrgPolicy(teamPolicy, 'Team policy');
  const maxDaysCandidates = [org.maxWaiverDays, team.maxWaiverDays].filter(v => Number.isInteger(v));
  const mergedMaxWaiverDays = maxDaysCandidates.length > 0 ? Math.min(...maxDaysCandidates) : null;

  let mergedAllowedApprovers = null;
  if (Array.isArray(org.allowedApprovers) && Array.isArray(team.allowedApprovers)) {
    const teamSet = new Set(team.allowedApprovers);
    mergedAllowedApprovers = org.allowedApprovers.filter(a => teamSet.has(a));
  } else if (Array.isArray(org.allowedApprovers)) {
    mergedAllowedApprovers = [...org.allowedApprovers];
  } else if (Array.isArray(team.allowedApprovers)) {
    mergedAllowedApprovers = [...team.allowedApprovers];
  }

  return {
    minFailOn: stricterFailOn(org.minFailOn || null, team.minFailOn || null),
    minFailOnOrigin: org.minFailOn && (!team.minFailOn || (SEV_RANK[org.minFailOn] || 99) <= (SEV_RANK[team.minFailOn] || 99))
      ? 'organization'
      : (team.minFailOn ? 'team' : null),
    requiresStrict: Boolean(org.requiresStrict || team.requiresStrict),
    bannedLicenses: Array.from(new Set([
      ...(Array.isArray(org.bannedLicenses) ? org.bannedLicenses : []),
      ...(Array.isArray(team.bannedLicenses) ? team.bannedLicenses : [])
    ])),
    unwaivablePackages: Array.from(new Set([
      ...(Array.isArray(org.unwaivablePackages) ? org.unwaivablePackages : []),
      ...(Array.isArray(team.unwaivablePackages) ? team.unwaivablePackages : [])
    ])),
    unwaivableRules: Array.from(new Set([
      ...(Array.isArray(org.unwaivableRules) ? org.unwaivableRules : []),
      ...(Array.isArray(team.unwaivableRules) ? team.unwaivableRules : [])
    ])),
    requiredChecks: Array.from(new Set([
      ...(Array.isArray(org.requiredChecks) ? org.requiredChecks : []),
      ...(Array.isArray(team.requiredChecks) ? team.requiredChecks : [])
    ])),
    requireWaiverApprover: Boolean(org.requireWaiverApprover || team.requireWaiverApprover),
    allowedApprovers: mergedAllowedApprovers,
    maxWaiverDays: mergedMaxWaiverDays,
    trustedAuthority: org.trustedAuthority || team.trustedAuthority || null,
    projectScope: team.projectScope || org.projectScope || null,
    hasOrg: Object.keys(org).length > 0,
    hasTeam: Object.keys(team).length > 0
  };
}

function parseWaiverIdTargets(entry) {
  let pkg = entry.package || null;
  let rule = entry.rule || null;
  if (typeof entry.id === 'string' && entry.id.includes(':')) {
    const firstColon = entry.id.indexOf(':');
    const parsedRule = entry.id.slice(0, firstColon);
    const rest = entry.id.slice(firstColon + 1);
    if (!rule && parsedRule) rule = parsedRule;
    // Handle `vuln:minimist@1.2.8:GHSA-1`, `vuln:@scope/pkg@1.2.3:GHSA-1`, or `license:pkg@1.0.0`
    const atMatch = rest.match(/^(@?[^@:]+)@/);
    if (!pkg && atMatch) pkg = atMatch[1];
  }
  return { pkg, rule };
}

function validateWaiversAgainstOrgPolicy(ignoreList = [], orgPolicy = {}, now = new Date(), { teamPolicy = null, projectScope = null } = {}) {
  const merged = teamPolicy
    ? mergePolicyConstraints(orgPolicy, teamPolicy)
    : mergePolicyConstraints(orgPolicy, {});
  const violations = [];
  const maxDays = merged.maxWaiverDays;
  const requireApprover = merged.requireWaiverApprover;
  const allowedApprovers = merged.allowedApprovers ? new Set(merged.allowedApprovers) : null;
  const bannedPackages = new Set(merged.unwaivablePackages);
  const bannedRules = new Set(merged.unwaivableRules);
  const authorityLabel = merged.hasOrg && merged.hasTeam
    ? 'organization/team policy'
    : (merged.hasTeam ? 'team policy' : 'organization policy');

  for (const entry of ignoreList || []) {
    if (!entry) continue;
    const label = entry.id || entry.package || 'unknown';
    const { pkg: targetPkg, rule: targetRule } = parseWaiverIdTargets(entry);
    if (targetPkg && bannedPackages.has(targetPkg)) {
      violations.push(`Waiver for package "${targetPkg}" prohibited by ${authorityLabel}`);
    }
    if (targetRule && bannedRules.has(targetRule)) {
      violations.push(`Waiver for rule "${targetRule}" prohibited by ${authorityLabel}`);
    }
    if (requireApprover && (!entry.approvedBy || typeof entry.approvedBy !== 'string' || !entry.approvedBy.trim())) {
      violations.push(`Waiver "${label}" requires an "approvedBy" approver per ${authorityLabel}`);
    } else if (allowedApprovers && entry.approvedBy && !allowedApprovers.has(entry.approvedBy.trim())) {
      violations.push(`Waiver "${label}" approver "${entry.approvedBy}" is not in allowed approvers list per ${authorityLabel}`);
    }
    if (projectScope && entry.scope && entry.scope !== projectScope) {
      violations.push(`Waiver "${label}" scope "${entry.scope}" does not match project scope "${projectScope}"`);
    }
    if (maxDays !== null) {
      if (!entry.expires) {
        violations.push(`Waiver "${label}" must declare an "expires" date (max ${maxDays} days) per ${authorityLabel}`);
      } else {
        const expMs = Date.parse(entry.expires);
        const diffDays = (expMs - now.getTime()) / (24 * 60 * 60 * 1000);
        if (!Number.isFinite(expMs)) {
          violations.push(`Waiver "${label}" has an invalid expiry date "${entry.expires}"`);
        } else if (expMs < now.getTime()) {
          violations.push(`Waiver "${label}" expired on "${entry.expires}"`);
        } else if (diffDays > maxDays) {
          violations.push(`Waiver "${label}" expiry exceeds ${authorityLabel} maximum of ${maxDays} day(s)`);
        }
      }
    }
  }
  return violations;
}

function loadPolicyInput(input, envVarName, label, { enforceEnvAuthority = false } = {}) {
  const fromEnv = process.env[envVarName];
  if (enforceEnvAuthority && fromEnv && fromEnv.trim()) {
    const envPolicy = loadOrgPolicyFile(fromEnv.trim(), label);
    if (input !== null && input !== undefined && !(typeof input === 'string' && !input.trim())) {
      const candidate = typeof input === 'object' ? JSON.stringify(validateOrgPolicy(input, label)) : path.resolve(input.trim());
      const trusted = path.resolve(fromEnv.trim());
      if (typeof input === 'object' || candidate !== trusted) {
        throw new Error(`Policy conflict: caller cannot override trusted ${envVarName} authority`);
      }
    }
    return envPolicy;
  }
  if (input && typeof input === 'object') return validateOrgPolicy(input, label);
  if (typeof input === 'string' && input.trim()) return loadOrgPolicyFile(input.trim(), label);
  if (fromEnv && fromEnv.trim()) return loadOrgPolicyFile(fromEnv.trim(), label);
  return {};
}

function resolveEffectivePolicy({
  projectPath = process.cwd(),
  projectConfig = null,
  orgPolicy = null,
  teamPolicy = null,
  cliOptions = {},
  rawOptions = null,
  contextSource = 'sdk',
  now = new Date()
} = {}) {
  const resolvedProj = path.resolve(projectPath || process.cwd());
  const cfg = projectConfig || loadProjectConfig(resolvedProj);
  const callerOpts = rawOptions || cliOptions || {};
  const enforceEnvAuthority = contextSource !== 'trusted';
  const org = loadPolicyInput(orgPolicy ?? callerOpts.orgPolicy, 'DEVCOMPASS_ORG_POLICY', 'Organization policy', { enforceEnvAuthority });
  const team = loadPolicyInput(teamPolicy ?? callerOpts.teamPolicy, 'DEVCOMPASS_TEAM_POLICY', 'Team policy', { enforceEnvAuthority });
  const merged = mergePolicyConstraints(org, team);

  const callerJobPolicy = callerOpts.jobPolicy && typeof callerOpts.jobPolicy === 'object' ? callerOpts.jobPolicy : {};
  const effectiveRequiresStrict = Boolean(merged.requiresStrict || callerJobPolicy.requiresStrict);

  const baseResolved = resolveScanPolicyOptions({
    ...callerOpts,
    jobPolicy: { ...callerJobPolicy, requiresStrict: effectiveRequiresStrict }
  }, cfg, { contextSource });

  const finalFailOn = stricterFailOn(baseResolved.effectiveFailOn, merged.minFailOn);
  const floorApplied = Boolean(merged.minFailOn && finalFailOn === merged.minFailOn && baseResolved.effectiveFailOn !== merged.minFailOn);
  const finalLicenses = Array.from(new Set([
    ...(baseResolved.effectiveFailOnLicenses || []),
    ...merged.bannedLicenses
  ]));

  const waiverViolations = validateWaiversAgainstOrgPolicy(cfg.ignore, org, now, {
    teamPolicy: team,
    projectScope: merged.projectScope || path.basename(resolvedProj)
  });

  const policyViolations = [];
  const blockedLicenseConflict = merged.bannedLicenses.some(lic =>
    Array.isArray(callerOpts.allowLicenses) && callerOpts.allowLicenses.some(a => isLicenseBlocked(a, [lic]))
  );
  if (blockedLicenseConflict) {
    waiverViolations.push('Cannot waive organization/team-banned licenses');
  }

  // Enforce mandatory checks cannot be disabled via project config or CLI options
  const disabledMandatoryChecks = [];
  const cliDisableMap = {
    reachability: callerOpts.includeReachability === false,
    container: callerOpts.includeContainer === false,
    polyglot: callerOpts.includePolyglot === false,
    'unused-code': callerOpts.includeUnusedCode === false,
    cve: callerOpts.includeCve === false,
    security: callerOpts.includeSecurity === false,
    'security-local': callerOpts.includeSecurityLocal === false,
    license: callerOpts.includeLicense === false
  };
  for (const checkId of merged.requiredChecks) {
    const disabledInProject = cfg.checks?.[checkId]?.enabled === false;
    const disabledInCli = Boolean(cliDisableMap[checkId]);
    if (disabledInProject || disabledInCli) {
      disabledMandatoryChecks.push(checkId);
      policyViolations.push(
        `Mandatory check "${checkId}" cannot be disabled (${disabledInCli ? contextSource : 'project config'})`
      );
    }
  }

  const finalRequiredChecks = Array.from(new Set(merged.requiredChecks));
  const origins = Object.freeze({
    ...baseResolved.origins,
    failOn: floorApplied ? (merged.minFailOnOrigin || 'organization') : baseResolved.origins.failOn,
    licenses: merged.bannedLicenses.length > 0
      ? ((baseResolved.effectiveFailOnLicenses || []).length > 0 ? 'organization+project' : (merged.hasOrg ? 'organization' : 'team'))
      : baseResolved.origins.licenses,
    incomplete: effectiveRequiresStrict ? (merged.hasOrg ? 'organization' : 'team') : baseResolved.origins.incomplete
  });

  const policyConfigured = Boolean(
    baseResolved.policyConfigured
    || finalFailOn
    || finalLicenses.length > 0
    || effectiveRequiresStrict
    || finalRequiredChecks.length > 0
    || waiverViolations.length > 0
    || policyViolations.length > 0
  );

  return Object.freeze({
    projectPath: resolvedProj,
    failOn: finalFailOn,
    effectiveFailOn: finalFailOn,
    failOnFloorApplied: floorApplied,
    failOnLicenses: Object.freeze(finalLicenses),
    effectiveFailOnLicenses: Object.freeze(finalLicenses),
    failOnUnknownLicense: baseResolved.effectiveFailOnUnknownLicense,
    effectiveFailOnUnknownLicense: baseResolved.effectiveFailOnUnknownLicense,
    failOnInvalidLicense: baseResolved.effectiveFailOnInvalidLicense,
    effectiveFailOnInvalidLicense: baseResolved.effectiveFailOnInvalidLicense,
    reachableOnly: baseResolved.effectiveReachableOnly,
    effectiveReachableOnly: baseResolved.effectiveReachableOnly,
    requiresStrict: effectiveRequiresStrict,
    allowIncomplete: effectiveRequiresStrict ? false : baseResolved.effectiveAllowIncomplete,
    effectiveAllowIncomplete: effectiveRequiresStrict ? false : baseResolved.effectiveAllowIncomplete,
    failOnIncomplete: effectiveRequiresStrict ? true : baseResolved.effectiveFailOnIncomplete,
    effectiveFailOnIncomplete: effectiveRequiresStrict ? true : baseResolved.effectiveFailOnIncomplete,
    requiredChecks: Object.freeze(finalRequiredChecks),
    disabledMandatoryChecks: Object.freeze(disabledMandatoryChecks),
    policyConfigured,
    authority: Object.freeze({
      hasOrgPolicy: merged.hasOrg,
      hasTeamPolicy: merged.hasTeam,
      trustedAuthority: merged.trustedAuthority,
      projectScope: merged.projectScope
    }),
    origins,
    waiverViolations: Object.freeze(waiverViolations),
    policyViolations: Object.freeze(policyViolations),
    compliant: waiverViolations.length === 0 && policyViolations.length === 0
  });
}

function evaluateHierarchicalPolicy({
  projectPath = process.cwd(),
  orgPolicy = null,
  teamPolicy = null,
  cliOptions = {},
  scanResult = null,
  now = new Date()
} = {}) {
  const effectivePolicy = resolveEffectivePolicy({
    projectPath,
    orgPolicy,
    teamPolicy,
    cliOptions,
    contextSource: 'cli',
    now
  });

  let scanDecision = null;
  if (scanResult && typeof scanResult === 'object') {
    const cov = extractCoverageSummary(scanResult.metadata);
    const complete = isCoverageComplete(scanResult.metadata);
    const policyEval = evaluatePolicy(scanResult.issues || [], {
      failOn: effectivePolicy.failOn,
      failOnLicenses: [...effectivePolicy.failOnLicenses],
      failOnUnknownLicense: effectivePolicy.failOnUnknownLicense,
      failOnInvalidLicense: effectivePolicy.failOnInvalidLicense,
      reachableOnly: effectivePolicy.reachableOnly,
      incomplete: !cov.allChecksComplete,
      securityIncomplete: !complete,
      failOnIncomplete: effectivePolicy.failOnIncomplete,
      allowIncomplete: effectivePolicy.allowIncomplete
    });
    scanDecision = {
      evaluated: true,
      exitCode: policyEval.exitCode,
      matchedCount: policyEval.matched.length,
      coverageComplete: complete,
      coverageGaps: cov.gaps
    };
  }

  const compliant = effectivePolicy.compliant && (!scanDecision || scanDecision.exitCode === 0);
  return {
    projectPath: effectivePolicy.projectPath,
    compliant,
    waiverViolations: [...effectivePolicy.waiverViolations],
    policyViolations: [...effectivePolicy.policyViolations],
    disabledMandatoryChecks: [...effectivePolicy.disabledMandatoryChecks],
    ...(scanDecision ? { scanDecision } : {}),
    effectivePolicy: {
      failOn: effectivePolicy.failOn,
      failOnFloorApplied: effectivePolicy.failOnFloorApplied,
      failOnLicenses: [...effectivePolicy.failOnLicenses],
      failOnUnknownLicense: effectivePolicy.failOnUnknownLicense,
      failOnInvalidLicense: effectivePolicy.failOnInvalidLicense,
      reachableOnly: effectivePolicy.reachableOnly,
      requiresStrict: effectivePolicy.requiresStrict,
      allowIncomplete: effectivePolicy.allowIncomplete,
      failOnIncomplete: effectivePolicy.failOnIncomplete,
      requiredChecks: [...effectivePolicy.requiredChecks],
      authority: effectivePolicy.authority,
      origins: effectivePolicy.origins
    }
  };
}

module.exports = {
  validateOrgPolicy,
  loadOrgPolicyFile,
  mergePolicyConstraints,
  validateWaiversAgainstOrgPolicy,
  resolveEffectivePolicy,
  evaluateHierarchicalPolicy,
  stricterFailOn
};

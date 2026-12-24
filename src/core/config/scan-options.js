// src/core/config/scan-options.js
//
// Shared tri-state option, policy origin, and required-check resolver used by
// CLI (`analyze.cmd.js`), SDK (`runAnalyze`), MCP (`tools.js`), and Action so
// omitted vs explicit `true` / `false` semantics agree across all entrypoints.

const { validateFailOn } = require('../services/policy-gate');

function firstBoolean(...candidates) {
  for (const cand of candidates) {
    if (typeof cand.value === 'boolean') return { value: cand.value, origin: cand.origin };
  }
  return { value: null, origin: 'default' };
}

/**
 * Resolves scan policy options with tri-state precedence:
 *   job floor (if provided) > explicit caller (CLI/MCP/SDK) > project config > default.
 * Preserves `null`/`undefined` omissions and rejects contradictory explicit flags
 * up front (exit code 3).
 */
function resolveScanPolicyOptions(rawOptions = {}, projectConfig = {}, { contextSource = 'sdk' } = {}) {
  const projFailOn = projectConfig.failOn || {};
  const projPolicy = projectConfig.policy || {};
  const jobPolicy = rawOptions.jobPolicy && typeof rawOptions.jobPolicy === 'object' ? rawOptions.jobPolicy : {};

  // Reject contradictory flags within the same layer before any collector runs
  if (rawOptions.failOnIncomplete === true && rawOptions.allowIncomplete === true) {
    throw new Error('Conflicting incomplete-scan options: cannot specify both --fail-on-incomplete and --allow-incomplete');
  }
  if (projPolicy.failOnIncomplete === true && projPolicy.allowIncomplete === true) {
    throw new Error('devcompass.config.json: cannot set both policy.failOnIncomplete and policy.allowIncomplete to true');
  }
  if (jobPolicy.requiresStrict === true && (rawOptions.allowIncomplete === true || rawOptions.failOnIncomplete === false)) {
    throw new Error('Policy conflict: waiver (--allow-incomplete / failOnIncomplete: false) is prohibited by mandatory job/organization policy');
  }

  const callerFailOn = validateFailOn(rawOptions.failOn ?? null);
  const projectFailOn = validateFailOn(projFailOn.severity ?? null);
  const effectiveFailOn = callerFailOn || projectFailOn || null;
  const failOnOrigin = callerFailOn ? contextSource : (projectFailOn ? 'project' : 'default');

  const hasCallerLicenses = Array.isArray(rawOptions.failOnLicenses) && rawOptions.failOnLicenses.length > 0;
  const effectiveFailOnLicenses = hasCallerLicenses ? rawOptions.failOnLicenses : (projFailOn.licenses || []);
  const licensesOrigin = hasCallerLicenses ? contextSource : ((projFailOn.licenses || []).length > 0 ? 'project' : 'default');

  const unknownLicRes = firstBoolean(
    { value: typeof rawOptions.failOnUnknownLicense === 'boolean' ? rawOptions.failOnUnknownLicense : null, origin: contextSource },
    { value: typeof projPolicy.failOnUnknownLicense === 'boolean' ? projPolicy.failOnUnknownLicense : null, origin: 'project' }
  );
  const invalidLicRes = firstBoolean(
    { value: typeof rawOptions.failOnInvalidLicense === 'boolean' ? rawOptions.failOnInvalidLicense : null, origin: contextSource },
    { value: typeof projPolicy.failOnInvalidLicense === 'boolean' ? projPolicy.failOnInvalidLicense : null, origin: 'project' }
  );
  const reachableRes = firstBoolean(
    { value: typeof rawOptions.reachableOnly === 'boolean' ? rawOptions.reachableOnly : null, origin: contextSource },
    { value: typeof projPolicy.reachableOnly === 'boolean' ? projPolicy.reachableOnly : null, origin: 'project' }
  );

  // Incomplete strictness resolution:
  // Caller explicit waiver (`allowIncomplete === true` or `failOnIncomplete === false`) or
  // caller explicit strictness (`failOnIncomplete === true`) overrides project config.
  let effectiveFailOnIncomplete = null;
  let effectiveAllowIncomplete = false;
  let incompleteOrigin = 'default';

  if (jobPolicy.requiresStrict === true) {
    effectiveFailOnIncomplete = true;
    effectiveAllowIncomplete = false;
    incompleteOrigin = 'organization';
  } else if (rawOptions.allowIncomplete === true) {
    effectiveFailOnIncomplete = false;
    effectiveAllowIncomplete = true;
    incompleteOrigin = contextSource;
  } else if (rawOptions.failOnIncomplete === true) {
    effectiveFailOnIncomplete = true;
    effectiveAllowIncomplete = false;
    incompleteOrigin = contextSource;
  } else if (rawOptions.failOnIncomplete === false || rawOptions.allowIncomplete === false) {
    if (rawOptions.failOnIncomplete === false) {
      effectiveFailOnIncomplete = false;
      effectiveAllowIncomplete = true;
    } else {
      // Explicit `allowIncomplete: false` leaves strictness active if gated or configured
      effectiveAllowIncomplete = false;
      effectiveFailOnIncomplete = typeof projPolicy.failOnIncomplete === 'boolean' ? projPolicy.failOnIncomplete : null;
    }
    incompleteOrigin = contextSource;
  } else if (projPolicy.allowIncomplete === true) {
    effectiveFailOnIncomplete = false;
    effectiveAllowIncomplete = true;
    incompleteOrigin = 'project';
  } else if (typeof projPolicy.failOnIncomplete === 'boolean') {
    effectiveFailOnIncomplete = projPolicy.failOnIncomplete;
    effectiveAllowIncomplete = !projPolicy.failOnIncomplete;
    incompleteOrigin = 'project';
  }

  const ciEnabled = Boolean(rawOptions.ci);
  const policyConfigured = Boolean(
    effectiveFailOn
    || effectiveFailOnLicenses.length > 0
    || effectiveFailOnIncomplete === true
    || unknownLicRes.value === true
    || invalidLicRes.value === true
    || ciEnabled
  );

  return {
    effectiveFailOn,
    effectiveFailOnLicenses,
    effectiveFailOnUnknownLicense: Boolean(unknownLicRes.value),
    effectiveFailOnInvalidLicense: Boolean(invalidLicRes.value),
    effectiveReachableOnly: Boolean(reachableRes.value),
    effectiveFailOnIncomplete,
    effectiveAllowIncomplete,
    policyConfigured,
    origins: {
      failOn: failOnOrigin,
      licenses: licensesOrigin,
      failOnUnknownLicense: unknownLicRes.origin,
      failOnInvalidLicense: invalidLicRes.origin,
      reachableOnly: reachableRes.origin,
      incomplete: incompleteOrigin
    }
  };
}

/**
 * Computes required collector IDs and identifies any required collector
 * explicitly disabled in `devcompass.config.json`.
 */
function resolveRequiredChecks({
  policyConfigured = false,
  hasPackageJson = true,
  effectiveFailOn = null,
  ci = false,
  offline = false,
  offlineAdvisoryAvailable = false,
  mandatoryChecks = [],
  effectiveFailOnLicenses = [],
  effectiveFailOnUnknownLicense = false,
  effectiveFailOnInvalidLicense = false,
  effectiveReachableOnly = false,
  graph = null,
  includeContainer = false,
  effectiveIncludePolyglot = false,
  includeReachability = true,
  checksConfig = {}
} = {}) {
  const requiredChecks = new Set(Array.isArray(mandatoryChecks) ? mandatoryChecks : []);
  if (policyConfigured || effectiveFailOn || ci) {
    if (hasPackageJson) {
      requiredChecks.add('cve');
      requiredChecks.add('security-local');
      if (!offline) requiredChecks.add('security');
    }
    if (
      hasPackageJson
      && (effectiveFailOnLicenses.length > 0 || effectiveFailOnUnknownLicense || effectiveFailOnInvalidLicense)
      && (!graph || graph.incomplete)
    ) {
      requiredChecks.add('license');
    }
    if (includeContainer) requiredChecks.add('container');
    if (effectiveIncludePolyglot) requiredChecks.add('polyglot');
    if (hasPackageJson && effectiveReachableOnly && includeReachability === false) {
      requiredChecks.add('reachability');
    }
  }
  if (offline && offlineAdvisoryAvailable && hasPackageJson && (policyConfigured || effectiveFailOn || ci)) {
    requiredChecks.add('cve');
  }

  const required = Array.from(requiredChecks);
  const disabledRequiredChecks = required.filter(id => checksConfig[id]?.enabled === false);
  return { requiredChecks: required, disabledRequiredChecks };
}

module.exports = {
  resolveScanPolicyOptions,
  resolveRequiredChecks
};

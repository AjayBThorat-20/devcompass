// src/core/services/policy-gate.js
//
// Policy gates (`--fail-on <severity>`, `--fail-on-license`). A health-score
// threshold (`--ci --threshold`) says whether a project's *overall* state is
// acceptable; a policy gate says whether a *specific kind* of finding is
// acceptable at all, which is what most teams actually want to enforce in CI
// ("no HIGH or CRITICAL findings"), whatever that does to the score.

const fs = require('fs');
const path = require('path');
const { getSeverityWeight } = require('../utils/severity');
const { parseSpdxExpression, evaluateSpdxAst } = require('../utils/spdx');

const LICENSE_RISKS = JSON.parse(
  fs.readFileSync(path.join(__dirname, '../../../data/license-risks.json'), 'utf8')
);
const KNOWN_LICENSE_IDS = new Set(Object.keys(LICENSE_RISKS).map(k => k.toLowerCase()));
const EXPLICIT_UNKNOWN_LICENSES = new Set(['unknown', 'unlicensed', 'none', 'noassertion']);

const EXIT_CODES = {
  PASS: 0,
  POLICY_VIOLATION: 1,
  INCOMPLETE: 2,
  ERROR: 3
};

const FAIL_ON_LEVELS = ['critical', 'high', 'medium', 'low', 'kev'];

// An unknown level would weigh 0 and match every finding, so it's rejected
// up front instead.
function validateFailOn(failOn) {
  if (failOn === null || failOn === undefined) return null;
  const level = String(failOn).toLowerCase();
  if (!FAIL_ON_LEVELS.includes(level)) {
    throw new Error(`--fail-on must be one of: ${FAIL_ON_LEVELS.join(', ')} (got "${failOn}")`);
  }
  return level;
}

// Any finding at or above the given severity, whatever its type — "fail on
// any HIGH or CRITICAL finding" means exactly that, not just vulnerabilities.
// `kev` (CISA Known Exploited Vulnerabilities) only ever matches a
// vulnerability, since nothing else can be "known exploited".
function matchesSeverityGate(issue, failOn) {
  if (!failOn) return false;
  if (failOn === 'kev') return issue.type === 'security' && !!issue.metadata?.knownExploited;
  return getSeverityWeight(issue.severity) >= getSeverityWeight(failOn.toUpperCase());
}

function licenseId(license) {
  if (typeof license === 'string') return license;
  if (license && typeof license === 'object' && typeof license.type === 'string') return license.type; // pre-SPDX package.json form
  return null;
}

function isKnownLicenseToken(id, exception) {
  const lower = id.toLowerCase();
  if (EXPLICIT_UNKNOWN_LICENSES.has(lower)) return false;
  if (exception) {
    if (KNOWN_LICENSE_IDS.has(`${lower} with ${exception.toLowerCase()}`)) return true;
  }
  const base = lower.replace(/(\+|-(?:only|or-later))$/i, '');
  return KNOWN_LICENSE_IDS.has(lower) || KNOWN_LICENSE_IDS.has(base);
}

// Categorizes a license value as `'valid'` (parsed SPDX using known ids),
// `'invalid'` (malformed SPDX syntax or non-string/object type), or
// `'unknown'` (missing, UNLICENSED/NONE/Unknown, or unrecognized license id).
function classifyLicenseStatus(license) {
  if (license === null || license === undefined) {
    return { status: 'unknown', expression: 'Unknown' };
  }
  if (typeof license !== 'string') {
    if (license && typeof license === 'object' && !Array.isArray(license) && typeof license.type === 'string') {
      return classifyLicenseStatus(license.type);
    }
    return { status: 'invalid', expression: String(license) };
  }

  const trimmed = license.trim();
  if (!trimmed || EXPLICIT_UNKNOWN_LICENSES.has(trimmed.toLowerCase())) {
    return { status: 'unknown', expression: trimmed || 'Unknown' };
  }

  const ast = parseSpdxExpression(trimmed);
  if (!ast) return { status: 'unknown', expression: trimmed };
  if (ast.malformed) return { status: 'invalid', expression: trimmed };

  const allKnown = Boolean(evaluateSpdxAst(ast, {
    onLicense: ({ id, exception }) => isKnownLicenseToken(id, exception),
    onAnd: (left, right) => left && right,
    onOr: (left, right) => left || right
  }));

  return { status: allKnown ? 'valid' : 'unknown', expression: trimmed };
}

// Whether a package's license (an SPDX expression: "MIT", "(MIT OR
// GPL-3.0-only)", "MIT AND (Apache-2.0 OR GPL-3.0-only)", "Apache-2.0 WITH
// LLVM-exception") is blocked by the list. A dual-licensed "MIT OR GPL-3.0"
// can be used under MIT, so an OR-branch is only blocked when *both* sides are
// blocked; an AND-branch is blocked if *either* side is blocked. A listed
// "GPL-3.0" also covers "GPL-3.0-only", "GPL-3.0-or-later" and "GPL-3.0+".
function isLicenseBlocked(license, blockedLicenses, options = {}) {
  const { failOnUnknownLicense = false, failOnInvalidLicense = false } = options;
  if (failOnInvalidLicense || failOnUnknownLicense) {
    const { status } = classifyLicenseStatus(license);
    if (failOnInvalidLicense && status === 'invalid') return true;
    if (failOnUnknownLicense && status === 'unknown') return true;
  }

  const expression = licenseId(license);
  if (!expression || !blockedLicenses || blockedLicenses.length === 0) return false;
  const blocked = blockedLicenses.map(l => l.toLowerCase());
  const isBlockedId = id => {
    const lower = id.toLowerCase();
    return blocked.some(b => lower === b || lower === `${b}-only` || lower === `${b}-or-later` || lower === `${b}+`);
  };
  const ast = parseSpdxExpression(expression);
  if (!ast) return false;
  return Boolean(evaluateSpdxAst(ast, {
    onLicense: ({ id, exception }) => {
      if (isBlockedId(id)) return true;
      return exception ? isBlockedId(`${id} WITH ${exception}`) : false;
    },
    onAnd: (left, right) => left || right,
    onOr: (left, right) => left && right
  }));
}

/**
 * @param {Array} issues  findings, after ignores
 * @param {object} policy
 * @param {string|null} [policy.failOn]  one of FAIL_ON_LEVELS
 * @param {string[]} [policy.failOnLicenses]  SPDX ids
 * @param {boolean} [policy.onlyDirect]  ignore anything not declared in package.json
 * @param {Set<string>|null} [policy.directDependencies]  names declared in package.json
 * @param {Array<{name: string, version: string, license: *, direct: boolean}>|null} [policy.packages]
 *   every installed package with its license (from the lockfile). The
 *   license gate checks these — the whole tree, whatever DevCompass rates
 *   the license — and falls back to license findings when it's null.
 * @param {boolean} [policy.incomplete]  some check didn't run or didn't finish
 * @param {boolean} [policy.failOnIncomplete]
 * @returns {{matched: Array, exitCode: number}}
 */
function evaluatePolicy(issues, policy = {}) {
  const {
    failOn = null,
    failOnLicenses = [],
    failOnUnknownLicense = false,
    failOnInvalidLicense = false,
    reachableOnly = false,
    onlyDirect = false,
    directDependencies = null,
    directPackageIds = null,
    packages = null,
    incomplete = false,
    securityIncomplete = null,
    failOnIncomplete,
    allowIncomplete = false
  } = policy;

  const level = validateFailOn(failOn);
  const licenses = failOnLicenses || [];
  const hasGate = Boolean(level || licenses.length > 0 || failOnUnknownLicense || failOnInvalidLicense);
  const explicitFailOnIncomplete = failOnIncomplete === true;
  const gateIncomplete = explicitFailOnIncomplete
    ? Boolean(incomplete)
    : Boolean(securityIncomplete ?? incomplete);
  const shouldFailOnIncomplete = allowIncomplete
    ? false
    : (failOnIncomplete === false ? false : (explicitFailOnIncomplete || hasGate));

  if (!hasGate) {
    if (Boolean(incomplete) && explicitFailOnIncomplete && !allowIncomplete) {
      return { matched: [], exitCode: EXIT_CODES.INCOMPLETE };
    }
    return { matched: [], exitCode: EXIT_CODES.PASS };
  }

  // Prefer exact name@version matching against graph direct nodes when available,
  // so a vulnerable nested copy (e.g. qs@6.5.2) is not treated as direct just
  // because package.json declares a different version of `qs`.
  const isDirect = issue => {
    if (issue.metadata && typeof issue.metadata.direct === 'boolean') return issue.metadata.direct;
    if (directPackageIds && issue.version && issue.version !== 'unknown') {
      return directPackageIds.has(`${issue.name}@${issue.version}`);
    }
    return !directDependencies || directDependencies.has(issue.name);
  };
  const inScope = issues.filter(issue => {
    if (onlyDirect && !isDirect(issue)) return false;
    // Conservative: only positively verified unreachable issues (`coverageComplete === true`)
    // are excluded when --reachable-only is active. Uncertainty keeps issues in scope.
    const reach = issue.metadata?.reachability;
    if (reachableOnly && issue.type === 'security' && reach?.reachable === false && reach?.coverageComplete === true) {
      return false;
    }
    return true;
  });

  const matched = inScope
    .filter(issue => matchesSeverityGate(issue, level))
    .map(issue => ({ ...issue, matchedBy: 'severity' }));

  if (licenses.length > 0 || failOnUnknownLicense || failOnInvalidLicense) {
    const alreadyMatched = new Set(matched.filter(m => m.type === 'license').map(m => `${m.name}@${m.version}`));
    const candidates = packages
      ? packages.filter(pkg => !onlyDirect || pkg.direct).map(pkg => ({ name: pkg.name, version: pkg.version, license: pkg.license }))
      : inScope.filter(issue => issue.type === 'license').map(issue => ({ name: issue.name, version: issue.version, license: issue.metadata?.license }));
    const verdictCache = new Map();
    for (const candidate of candidates) {
      const cacheKey = typeof candidate.license === 'string'
        ? `s:${candidate.license}`
        : (candidate.license && typeof candidate.license === 'object' && typeof candidate.license.type === 'string'
          ? `o:${candidate.license.type}`
          : null);
      let cachedVerdict = cacheKey ? verdictCache.get(cacheKey) : undefined;
      if (!cachedVerdict) {
        const { status, expression } = classifyLicenseStatus(candidate.license);
        const blockedMatch = licenses.length > 0 && isLicenseBlocked(candidate.license, licenses);
        const invalidMatch = failOnInvalidLicense && status === 'invalid';
        const unknownMatch = failOnUnknownLicense && status === 'unknown';
        cachedVerdict = { status, expression, blockedMatch, invalidMatch, unknownMatch };
        if (cacheKey) verdictCache.set(cacheKey, cachedVerdict);
      }
      const { status, expression, blockedMatch, invalidMatch, unknownMatch } = cachedVerdict;
      if (!blockedMatch && !invalidMatch && !unknownMatch) continue;
      if (alreadyMatched.has(`${candidate.name}@${candidate.version}`)) continue;
      const policyReason = invalidMatch
        ? 'invalid license expression'
        : unknownMatch
          ? 'unknown license'
          : 'blocked license';
      matched.push({
        type: 'license',
        name: candidate.name,
        version: candidate.version,
        metadata: { license: expression, licenseStatus: status, policyReason },
        matchedBy: 'license'
      });
    }
  }

  if (matched.length > 0) {
    return {
      matched,
      incomplete: Boolean(gateIncomplete || incomplete),
      exitCode: EXIT_CODES.POLICY_VIOLATION
    };
  }

  if (gateIncomplete && shouldFailOnIncomplete) {
    return { matched, incomplete: true, exitCode: EXIT_CODES.INCOMPLETE };
  }

  return {
    matched,
    incomplete: Boolean(gateIncomplete || incomplete),
    exitCode: EXIT_CODES.PASS
  };
}

module.exports = { evaluatePolicy, validateFailOn, isLicenseBlocked, classifyLicenseStatus, EXIT_CODES, FAIL_ON_LEVELS };

// src/features/preinstall/package-spec.js
//
// Parses npm install arguments (scoped, tagged, range-pinned, or raw URL specs)
// and resolves concrete versions from npm registry packuments.

const semver = require('semver');
const { sanitizePackageName } = require('../../shared/utils/package-sanitizer');
const SemverValidator = require('../../shared/utils/semver-validator');

const UNSAFE_URL_RE = /^(http:\/\/|git:\/\/)/i;
const REMOTE_URL_RE = /^(https?:\/\/|git\+(?:https?|ssh):\/\/|git:\/\/|github:|gitlab:|bitbucket:|file:)/i;

function parsePackageSpec(rawSpec) {
  if (typeof rawSpec !== 'string' || !rawSpec.trim()) {
    throw new Error('Package spec must be a non-empty string');
  }
  const trimmed = rawSpec.trim();

  if (UNSAFE_URL_RE.test(trimmed)) {
    return {
      raw: trimmed,
      name: trimmed,
      requestedSpec: null,
      isRemoteUrl: true,
      isUnsafeSource: true,
      sourceType: /^http:\/\//i.test(trimmed) ? 'http' : 'git'
    };
  }

  if (REMOTE_URL_RE.test(trimmed)) {
    return {
      raw: trimmed,
      name: trimmed,
      requestedSpec: null,
      isRemoteUrl: true,
      isUnsafeSource: false,
      sourceType: 'remote'
    };
  }

  let name = trimmed;
  let requestedSpec = null;

  if (trimmed.startsWith('@')) {
    const slashIdx = trimmed.indexOf('/');
    if (slashIdx <= 1) throw new Error(`Invalid scoped package name: ${trimmed}`);
    const atAfterScope = trimmed.indexOf('@', slashIdx + 1);
    if (atAfterScope > slashIdx + 1) {
      name = trimmed.slice(0, atAfterScope);
      requestedSpec = trimmed.slice(atAfterScope + 1) || null;
    }
  } else {
    const atIdx = trimmed.indexOf('@');
    if (atIdx > 0) {
      name = trimmed.slice(0, atIdx);
      requestedSpec = trimmed.slice(atIdx + 1) || null;
    }
  }

  sanitizePackageName(name);

  return {
    raw: trimmed,
    name,
    requestedSpec,
    isRemoteUrl: false,
    isUnsafeSource: false,
    sourceType: 'registry'
  };
}

function resolveTargetVersion(packument, requestedSpec = null) {
  if (!packument || typeof packument !== 'object') return null;
  const versionsMap = packument.versions && typeof packument.versions === 'object' ? packument.versions : {};
  const distTags = packument['dist-tags'] && typeof packument['dist-tags'] === 'object' ? packument['dist-tags'] : {};
  const available = Object.keys(versionsMap);

  if (!requestedSpec || requestedSpec === 'latest') {
    const latest = distTags.latest || packument.version;
    if (latest && versionsMap[latest]) return { version: latest, versionMeta: versionsMap[latest] };
    const sorted = available.filter(v => semver.valid(v)).sort(semver.rcompare);
    if (sorted.length > 0) return { version: sorted[0], versionMeta: versionsMap[sorted[0]] };
    return null;
  }

  if (distTags[requestedSpec] && versionsMap[distTags[requestedSpec]]) {
    const tagVer = distTags[requestedSpec];
    return { version: tagVer, versionMeta: versionsMap[tagVer] };
  }

  if (versionsMap[requestedSpec]) {
    return { version: requestedSpec, versionMeta: versionsMap[requestedSpec] };
  }

  if (!/[\^~><=*xX|\s]/.test(requestedSpec)) {
    const parsedExact = SemverValidator.parsePreservingPrerelease(requestedSpec);
    const exactVer = typeof parsedExact === 'string' ? parsedExact : parsedExact?.version;
    if (exactVer && versionsMap[exactVer]) {
      return { version: exactVer, versionMeta: versionsMap[exactVer] };
    }
  }

  const validRange = semver.validRange(requestedSpec, { includePrerelease: true });
  if (validRange) {
    const includePrerelease = /-[0-9A-Za-z]/.test(requestedSpec);
    // Match npm's pick-manifest behavior: prefer `dist-tags.latest` when it satisfies
    // a non-prerelease range and isn't deprecated, avoiding accidental jumps to higher prerelease/canary tags.
    if (!includePrerelease && distTags.latest && versionsMap[distTags.latest] && !versionsMap[distTags.latest].deprecated) {
      if (semver.satisfies(distTags.latest, validRange, { includePrerelease: false })) {
        return { version: distTags.latest, versionMeta: versionsMap[distTags.latest] };
      }
    }

    const nonDeprecated = available.filter(v => !versionsMap[v]?.deprecated);
    let matched = semver.maxSatisfying(nonDeprecated, validRange, { includePrerelease })
      || semver.maxSatisfying(available, validRange, { includePrerelease });

    // Only consider prereleases outside explicit prerelease ranges when zero stable versions match.
    if (!matched && !includePrerelease) {
      matched = semver.maxSatisfying(nonDeprecated, validRange, { includePrerelease: true })
        || semver.maxSatisfying(available, validRange, { includePrerelease: true });
    }
    if (matched && versionsMap[matched]) {
      return { version: matched, versionMeta: versionsMap[matched] };
    }
  }

  return null;
}

module.exports = { parsePackageSpec, resolveTargetVersion };

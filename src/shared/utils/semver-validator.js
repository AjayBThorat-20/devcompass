// src/shared/utils/semver-validator.js

const semver = require('semver');

class SemverValidator {
  static isValid(version) {
    if (!version || typeof version !== 'string') return false;
    return semver.valid(semver.coerce(version)) !== null;
  }

  static coerce(version) {
    if (!version || typeof version !== 'string') return null;
    return semver.coerce(version);
  }

  static clean(version) {
    if (!version || typeof version !== 'string') return null;
    // Strip the *whole* leading range-operator run (">=" is two characters,
    // not one) and return the actually-valid coerced version rather than the
    // merely coerce()-tolerated input string — e.g. ">=1.2.3" used to come back
    // as the still-invalid "=1.2.3", which passed isValid() only because
    // isValid() itself re-coerces leniently.
    const stripped = version.replace(/^[\^~>=<\s]+/, '').trim();
    const coerced = semver.coerce(stripped);
    return coerced ? coerced.version : null;
  }

  // Parses exact or range-prefixed versions while retaining prerelease tags
  // such as -beta.1 or -rc.2 (unlike semver.coerce() without includePrerelease).
  static parsePreservingPrerelease(version) {
    if (!version || typeof version !== 'string') return null;
    const trimmed = version.trim().replace(/^[\^~>=<\s]+/, '');
    if (!trimmed) return null;
    return semver.parse(trimmed, { loose: true }) || semver.coerce(trimmed, { includePrerelease: true });
  }

  static compare(version1, version2) {
    const v1 = this.coerce(version1);
    const v2 = this.coerce(version2);
    if (!v1 || !v2) return 0;
    return semver.compare(v1, v2);
  }

  static satisfies(version, range) {
    const v = this.coerce(version);
    if (!v) return false;
    try {
      return semver.satisfies(v, range);
    } catch (error) {
      return false;
    }
  }

  static getUpdateType(current, latest) {
    const currentVer = this.coerce(current);
    const latestVer = this.coerce(latest);
    if (!currentVer || !latestVer) return 'unknown';
    if (!semver.gt(latestVer, currentVer)) return 'latest';
    // Anything outside the caret range is a breaking change under semver:
    // a major bump, but also a minor bump in 0.x (0.21 -> 0.28) and any
    // bump in 0.0.x — so `fix` never treats one as a safe update.
    if (!semver.satisfies(latestVer, `^${currentVer.version}`)) return 'major';
    if (semver.minor(latestVer) > semver.minor(currentVer)) return 'minor';
    return 'patch';
  }

  static isPrerelease(version) {
    if (!version || typeof version !== 'string') return false;
    const parsed = semver.parse(version.trim()) || this.coerce(version);
    if (!parsed) return false;
    return Array.isArray(parsed.prerelease) && parsed.prerelease.length > 0;
  }

  static maxSatisfying(versions, range) {
    if (!Array.isArray(versions)) return null;
    const validVersions = versions
      .map(v => (typeof v === 'string' && semver.parse(v.trim())) || this.coerce(v))
      .filter(v => v !== null);
    if (validVersions.length === 0) return null;
    try {
      return semver.maxSatisfying(validVersions, range);
    } catch (error) {
      return null;
    }
  }
}

module.exports = SemverValidator;
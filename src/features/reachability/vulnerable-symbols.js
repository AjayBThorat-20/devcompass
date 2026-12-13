// src/features/reachability/vulnerable-symbols.js
//
// Resolves vulnerable exported symbols and module subpaths for a given CVE /
// GHSA finding or package name by combining:
//   1. Structured OSV affected[].ecosystem_specific imports / functions
//   2. Curated advisory rules in data/vulnerable-symbols.json
//   3. Fallback package-level symbol hints (always non-exhaustive)

const fs = require('fs');
const path = require('path');

const DATA_PATH = path.resolve(__dirname, '../../../data/vulnerable-symbols.json');

let cachedData = null;

function loadVulnerableSymbolsData() {
  if (cachedData) return cachedData;
  try {
    const raw = JSON.parse(fs.readFileSync(DATA_PATH, 'utf8'));
    cachedData = {
      advisories: raw?.advisories || {},
      packages: raw?.packages || {}
    };
  } catch {
    cachedData = { advisories: {}, packages: {} };
  }
  return cachedData;
}

function normalizeSymbolList(items) {
  if (!Array.isArray(items)) return [];
  const out = [];
  const seen = new Set();
  for (const item of items) {
    if (!item || typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function normalizeSubpath(subpath, packageName) {
  if (!subpath || typeof subpath !== 'string') return null;
  let cleaned = subpath.trim().replace(/^\.\//, '').replace(/\\/g, '/');
  if (packageName && cleaned.startsWith(`${packageName}/`)) {
    cleaned = cleaned.slice(packageName.length + 1);
  }
  cleaned = cleaned.replace(/\.(?:js|mjs|cjs|ts|tsx)$/i, '');
  return cleaned || null;
}

/**
 * Resolves vulnerable exported functions/subpaths for an issue or package.
 *
 * `exhaustivelyScoped` is true ONLY when every advisory on the finding maps to
 * a known symbol-scoped rule (or user explicitly constrained `--symbol`).
 * Unknown / unscoped advisories keep `exhaustivelyScoped: false` so unrelated
 * named imports are never mistakenly marked unreachable.
 */
function resolveAdvisorySymbolSpec({
  packageName,
  advisoryIds = [],
  vulnerableSymbols = [],
  vulnerablePaths = [],
  explicitSymbols = null
} = {}) {
  const data = loadVulnerableSymbolsData();
  const explicit = normalizeSymbolList(explicitSymbols);
  if (explicit.length > 0) {
    return {
      symbols: explicit,
      subpaths: explicit.filter(s => s !== 'default'),
      exhaustivelyScoped: true,
      matchedBy: 'explicit-flag'
    };
  }

  const symbols = new Set(normalizeSymbolList(vulnerableSymbols));
  const subpaths = new Set(
    normalizeSubpathList(vulnerablePaths, packageName)
  );
  const osvScoped = symbols.size > 0 || subpaths.size > 0;

  const normalizedIds = normalizeSymbolList(advisoryIds);
  let matchedAdvisoryCount = 0;
  let allMatchedExhaustive = true;

  for (const rawId of normalizedIds) {
    const rule = data.advisories[rawId] || data.advisories[rawId.toUpperCase()];
    if (!rule) continue;
    matchedAdvisoryCount++;
    normalizeSymbolList(rule.symbols).forEach(s => symbols.add(s));
    normalizeSubpathList(rule.subpaths, packageName).forEach(p => subpaths.add(p));
    if (!rule.exhaustivelyScoped) {
      allMatchedExhaustive = false;
    }
  }

  if (matchedAdvisoryCount > 0) {
    const everyAdvisoryCovered = matchedAdvisoryCount === normalizedIds.length
      || (osvScoped && normalizedIds.length <= matchedAdvisoryCount + 1);
    return {
      symbols: Array.from(symbols),
      subpaths: Array.from(subpaths),
      exhaustivelyScoped: Boolean(everyAdvisoryCovered && allMatchedExhaustive && symbols.size > 0),
      matchedBy: osvScoped ? 'curated+osv' : 'curated-advisory'
    };
  }

  if (osvScoped) {
    return {
      symbols: Array.from(symbols),
      subpaths: Array.from(subpaths),
      exhaustivelyScoped: normalizedIds.length <= 1,
      matchedBy: 'osv-ecosystem-specific'
    };
  }

  // Package-level hints help surface likely vulnerable calls when matched, but
  // are never treated as exhaustive across unknown CVEs.
  const pkgRule = data.packages[packageName];
  if (pkgRule) {
    return {
      symbols: normalizeSymbolList(pkgRule.symbols),
      subpaths: normalizeSubpathList(pkgRule.subpaths, packageName),
      exhaustivelyScoped: false,
      matchedBy: 'curated-package-hint'
    };
  }

  return {
    symbols: [],
    subpaths: [],
    exhaustivelyScoped: false,
    matchedBy: null
  };
}

function normalizeSubpathList(items, packageName) {
  if (!Array.isArray(items)) return [];
  const out = [];
  const seen = new Set();
  for (const item of items) {
    const norm = normalizeSubpath(item, packageName);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

module.exports = {
  loadVulnerableSymbolsData,
  resolveAdvisorySymbolSpec,
  normalizeSubpath
};

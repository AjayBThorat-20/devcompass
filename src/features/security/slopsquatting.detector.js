// src/features/security/slopsquatting.detector.js
//
// Detects AI/LLM hallucinated package names (slopsquatting), delimiter/token-swap
// typosquats, fake scoped names, internal dependency confusion candidates, and
// correlated multi-signal malicious release risk (compound-risk).

const fs = require('fs');
const path = require('path');

const popularData = JSON.parse(
  fs.readFileSync(path.join(__dirname, '../../../data/popular-packages.json'), 'utf8')
);

const DEFAULT_POPULAR = popularData.packages || [];
const DEFAULT_WHITELIST = new Set(popularData.whitelist || []);

const HALLUCINATION_SUFFIXES = [
  '-js', '-node', '-utils', '-util', '-helper', '-helpers', '-sdk',
  '-client', '-api', '-wrapper', '-core', '-lib', '-pkg', '-module', '-plugin'
];
const HALLUCINATION_PREFIXES = ['node-', 'js-', 'npm-'];
const INTERNAL_NAME_PATTERNS = [
  /^@(?:internal|private|corp|company)\//i,
  /^(?:internal|private|corp|enterprise)[-_]/i,
  /[-_](?:internal|private|corp)$/i
];

function detectSlopsquattingNamePattern(packageName, {
  popularPackages = DEFAULT_POPULAR,
  whitelist = DEFAULT_WHITELIST
} = {}) {
  if (!packageName || typeof packageName !== 'string') return null;
  if (whitelist.has(packageName)) return null;

  const popularSet = new Set(popularPackages);
  if (popularSet.has(packageName)) return null;

  // 1. Delimiter swap (`lodash_es` -> `lodash-es`, `lodashjs` -> `lodash-js`)
  if (packageName.includes('_')) {
    const dashed = packageName.replace(/_/g, '-');
    if (popularSet.has(dashed)) {
      return {
        package: packageName,
        similarTo: dashed,
        patternType: 'delimiter-swap',
        reason: `Uses underscore delimiter matching popular package "${dashed}"`
      };
    }
  }

  // 2. Scoped impersonation (`@lodash/utils` / `@express/router` -> unscoped popular base)
  if (packageName.startsWith('@')) {
    const [scopePart, rest] = packageName.slice(1).split('/');
    if (scopePart && popularSet.has(scopePart) && rest) {
      return {
        package: packageName,
        similarTo: scopePart,
        patternType: 'scope-confusion',
        reason: `Scoped under "@${scopePart}/..." imitating unscoped popular package "${scopePart}"`
      };
    }
    return null;
  }

  // 3. Common LLM hallucination affixes around a top package (`lodash-utils`, `node-axios`)
  for (const suffix of HALLUCINATION_SUFFIXES) {
    if (packageName.endsWith(suffix)) {
      const base = packageName.slice(0, -suffix.length);
      if (popularSet.has(base)) {
        return {
          package: packageName,
          similarTo: base,
          patternType: 'hallucination-affix',
          reason: `Appends "${suffix}" to popular package "${base}" — a common AI/LLM slopsquatting pattern`
        };
      }
    }
  }

  for (const prefix of HALLUCINATION_PREFIXES) {
    if (packageName.startsWith(prefix)) {
      const base = packageName.slice(prefix.length);
      if (popularSet.has(base)) {
        return {
          package: packageName,
          similarTo: base,
          patternType: 'hallucination-affix',
          reason: `Prepends "${prefix}" to popular package "${base}" — a common AI/LLM slopsquatting pattern`
        };
      }
    }
  }

  // 4. Token-order permutations (`parser-body` vs `body-parser`, `router-dom-react` vs `react-router-dom`)
  const tokens = packageName.split('-').filter(Boolean);
  if (tokens.length >= 2) {
    const sig = [...tokens].sort().join('\0');
    for (const pop of popularPackages) {
      if (pop.startsWith('@')) continue;
      const popTokens = pop.split('-').filter(Boolean);
      if (popTokens.length === tokens.length && pop !== packageName && [...popTokens].sort().join('\0') === sig) {
        return {
          package: packageName,
          similarTo: pop,
          patternType: 'token-reorder',
          reason: `Reorders tokens of popular package "${pop}"`
        };
      }
    }
  }

  return null;
}

function detectDependencyConfusionRisk(packageName, {
  existsOnRegistry = true,
  declaredRepoUrl = null,
  hasProvenance = false,
  localWorkspaceNames = []
} = {}) {
  if (!packageName || typeof packageName !== 'string') return null;

  const isLocalWorkspaceCollision = Array.isArray(localWorkspaceNames) && localWorkspaceNames.includes(packageName);
  const matchesInternalPattern = INTERNAL_NAME_PATTERNS.some(rx => rx.test(packageName));
  if (!isLocalWorkspaceCollision && !matchesInternalPattern) return null;

  if (!existsOnRegistry) {
    return {
      package: packageName,
      type: 'dependency-confusion',
      severity: 'high',
      reason: `Private/internal-looking package "${packageName}" is not claimed on public npm — vulnerable to dependency confusion registration`
    };
  }

  if (!declaredRepoUrl && !hasProvenance) {
    return {
      package: packageName,
      type: 'dependency-confusion',
      severity: 'high',
      reason: `Internal-looking package "${packageName}" resolves from public npm without repository metadata or provenance attestations`
    };
  }

  return null;
}

function evaluateCompoundPackageRisk({
  packageName,
  version = 'latest',
  createdAt = null,
  versionCount = null,
  hasRepository = false,
  hasProvenance = false,
  installScripts = [],
  hasLocalScriptTarget = false,
  sourceFindings = [],
  downloads = null,
  maintainerTransfer = false,
  sizeJumpRatio = null,
  nowMs = Date.now()
} = {}) {
  const signals = [];
  const createdMs = createdAt ? new Date(createdAt).getTime() : NaN;
  const ageDays = Number.isFinite(createdMs) && nowMs >= createdMs
    ? Math.floor((nowMs - createdMs) / (24 * 60 * 60 * 1000))
    : null;

  const veryNewPackage = ageDays !== null && (ageDays <= 14 || (ageDays <= 30 && (versionCount === null || versionCount <= 2)));
  const hasInstallHook = Array.isArray(installScripts) && installScripts.length > 0;
  const hasSourceFindings = Array.isArray(sourceFindings) && sourceFindings.length > 0;
  const lowOrZeroDownloads = typeof downloads === 'number' && downloads < 500;
  const sizeSpike = typeof sizeJumpRatio === 'number' && sizeJumpRatio >= 5;

  if (veryNewPackage) signals.push(`newly published (${ageDays}d old)`);
  if (!hasProvenance) signals.push('no provenance');
  if (!hasRepository) signals.push('no repository URL');
  if (hasInstallHook) signals.push(`install lifecycle hook (${installScripts.map(s => s.hook || s).join('/')})`);
  if (lowOrZeroDownloads) signals.push(`low downloads (${downloads}/mo)`);
  if (maintainerTransfer) signals.push('recent maintainer transfer');
  if (sizeSpike) signals.push(`${sizeJumpRatio}x size jump`);
  if (hasSourceFindings) signals.push('malicious source indicators');

  const hasCorroboratedLowRep = lowOrZeroDownloads || Boolean(hasLocalScriptTarget) || hasSourceFindings;
  const highRiskFreshDropper = veryNewPackage && !hasProvenance && !hasRepository && (hasInstallHook || hasSourceFindings) && hasCorroboratedLowRep;
  const highRiskTakeoverSpike = maintainerTransfer && sizeSpike && !hasProvenance && (Boolean(hasLocalScriptTarget) || hasSourceFindings || lowOrZeroDownloads);
  const highRiskObscureHook = (veryNewPackage || maintainerTransfer) && hasInstallHook && lowOrZeroDownloads && !hasProvenance;

  if (highRiskFreshDropper || highRiskTakeoverSpike || highRiskObscureHook) {
    return {
      package: packageName,
      version,
      ruleId: 'compound-risk',
      severity: 'HIGH',
      blocking: true,
      signals,
      message: `Correlated supply-chain risk in ${packageName}@${version}: ${signals.join(', ')}`
    };
  }

  return null;
}

module.exports = {
  detectSlopsquattingNamePattern,
  detectDependencyConfusionRisk,
  evaluateCompoundPackageRisk
};

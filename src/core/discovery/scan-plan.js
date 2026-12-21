// src/core/discovery/scan-plan.js
//
// Shared ScanPlan builder (`DX-18`–`DX-28`) unifying CLI default (`devcompass` /
// `devcompass scan`), explicit `devcompass analyze`, SDK `analyze()`, and MCP
// `devcompass_analyze`. Resolves discovery evidence, effective toggles, policy
// origins, and reasons for inclusion or omission without mutating project files.

const path = require('path');
const { discoverRepository } = require('./index');
const { loadProjectConfig } = require('../config/project-config');
const { resolveRequiredChecks } = require('../config/scan-options');
const { resolveEffectivePolicy } = require('../config/org-policy');

function safeResolveAdvisoryCapability(offline, overrideCapability = null) {
  if (overrideCapability && typeof overrideCapability === 'object') return overrideCapability;
  try {
    const provider = require('../../features/cve/github-advisory.provider');
    if (typeof provider.resolveAdvisoryCapability === 'function') {
      return provider.resolveAdvisoryCapability({ offline: Boolean(offline) });
    }
  } catch { /* advisory provider unavailable */ }
  return {
    mode: offline ? 'missing' : 'network-fallback',
    hasLocalSnapshot: false,
    stale: false,
    canScanOffline: false,
    generationId: null
  };
}

function resolveTriStateEngine({ rawValue, configValue, autoValue, hasEvidence, entrypoint, autoLabel, optInLabel = 'opt-in (--<flag> or devcompass scan)' }) {
  if (rawValue === false) {
    return { enabled: false, origin: entrypoint, reason: `explicitly disabled via ${entrypoint}` };
  }
  if (configValue === false) {
    return { enabled: false, origin: 'project-config', reason: 'explicitly disabled in devcompass.config.json' };
  }
  if (rawValue === true) {
    return { enabled: true, origin: entrypoint, reason: `explicitly requested via ${entrypoint}` };
  }
  if (configValue === true) {
    return { enabled: true, origin: 'project-config', reason: 'enabled in devcompass.config.json' };
  }
  if (autoValue) {
    return { enabled: true, origin: 'auto-discovery', reason: autoLabel };
  }
  return { enabled: false, origin: 'default', reason: hasEvidence ? optInLabel : 'not applicable (no matching files)' };
}

function buildScanPlan(targetPath = process.cwd(), rawOptions = {}, projectConfig = null) {
  const projectPath = path.resolve(targetPath || rawOptions.projectPath || process.cwd());
  const entrypoint = rawOptions._entrypoint || 'sdk';
  const zeroConfig = Boolean(rawOptions.zeroConfig || rawOptions.comprehensive);
  const discovery = discoverRepository(projectPath, {
    allowRootScan: Boolean(rawOptions.allowRootScan),
    langs: rawOptions.polyglotLangs || null,
    containerImage: rawOptions.containerImage || null,
    containerTarball: rawOptions.containerTarball || null,
    dockerfile: rawOptions.dockerfile || null
  });

  const cfg = projectConfig || loadProjectConfig(projectPath);
  const policy = resolveEffectivePolicy({
    projectPath,
    projectConfig: cfg,
    orgPolicy: rawOptions.orgPolicy || null,
    teamPolicy: rawOptions.teamPolicy || null,
    rawOptions,
    contextSource: entrypoint
  });

  const offline = Boolean(rawOptions.offline);
  const advisoryCapability = safeResolveAdvisoryCapability(offline, rawOptions.advisoryCapability);
  const hasJs = discovery.hasPackageJson;
  const hasContainerEvidence = discovery.containers.dockerfiles.length > 0
    || discovery.containers.composeFiles.length > 0
    || Boolean(rawOptions.containerImage || rawOptions.containerTarball || rawOptions.dockerfile);
  const hasPolyglotEvidence = discovery.ecosystems.nonJs.length > 0;

  const containerAuto = zeroConfig ? hasContainerEvidence : (!hasJs && hasContainerEvidence);
  const polyglotAuto = zeroConfig ? hasPolyglotEvidence : (!hasJs && !hasContainerEvidence && hasPolyglotEvidence);
  const unusedAuto = zeroConfig && hasJs;

  const containerExplicitTrue = (rawOptions.includeContainer === true || Boolean(rawOptions.containerImage || rawOptions.containerTarball || rawOptions.dockerfile))
    ? true
    : (rawOptions.includeContainer === false ? false : undefined);
  const polyglotExplicitTrue = (rawOptions.includePolyglot === true || Boolean(rawOptions.polyglotLangs))
    ? true
    : (rawOptions.includePolyglot === false ? false : undefined);
  const unusedExplicit = typeof rawOptions.includeUnusedCode === 'boolean' ? rawOptions.includeUnusedCode : undefined;
  const reachExplicit = typeof rawOptions.includeReachability === 'boolean' ? rawOptions.includeReachability : undefined;

  const containerState = resolveTriStateEngine({
    rawValue: containerExplicitTrue,
    configValue: cfg.checks?.container?.enabled,
    autoValue: containerAuto,
    hasEvidence: hasContainerEvidence,
    entrypoint,
    autoLabel: 'Dockerfile/Compose/image artifacts detected',
    optInLabel: 'opt-in (--container or devcompass scan)'
  });
  const polyglotState = resolveTriStateEngine({
    rawValue: polyglotExplicitTrue,
    configValue: cfg.checks?.polyglot?.enabled,
    autoValue: polyglotAuto,
    hasEvidence: hasPolyglotEvidence,
    entrypoint,
    autoLabel: 'non-JS ecosystem manifests/lockfiles detected',
    optInLabel: 'opt-in (--polyglot or devcompass scan)'
  });
  const unusedState = resolveTriStateEngine({
    rawValue: unusedExplicit,
    configValue: cfg.checks?.['unused-code']?.enabled,
    autoValue: unusedAuto,
    hasEvidence: hasJs,
    entrypoint,
    autoLabel: 'auto-enabled for comprehensive scan',
    optInLabel: 'opt-in (--unused-code or devcompass scan)'
  });
  const reachState = hasJs
    ? resolveTriStateEngine({
      rawValue: reachExplicit,
      configValue: cfg.checks?.reachability?.enabled,
      autoValue: true,
      hasEvidence: true,
      entrypoint,
      autoLabel: 'AST import and call-site reachability graph'
    })
    : { enabled: false, origin: 'auto-discovery', reason: 'no package.json in root' };

  const includeContainer = containerState.enabled;
  const includePolyglot = polyglotState.enabled;
  const includeUnusedCode = unusedState.enabled && hasJs;
  const includeReachability = reachState.enabled;

  const requiredSummary = resolveRequiredChecks({
    policyConfigured: policy.policyConfigured,
    hasPackageJson: hasJs,
    effectiveFailOn: policy.effectiveFailOn,
    ci: Boolean(rawOptions.ci),
    offline,
    offlineAdvisoryAvailable: Boolean(advisoryCapability.canScanOffline),
    mandatoryChecks: [...policy.requiredChecks],
    effectiveFailOnLicenses: [...policy.effectiveFailOnLicenses],
    effectiveFailOnUnknownLicense: policy.effectiveFailOnUnknownLicense,
    effectiveFailOnInvalidLicense: policy.effectiveFailOnInvalidLicense,
    effectiveReachableOnly: policy.effectiveReachableOnly,
    graph: null,
    includeContainer,
    effectiveIncludePolyglot: includePolyglot,
    includeReachability,
    checksConfig: cfg.checks || {}
  });

  const cveDisabled = cfg.checks?.cve?.enabled === false;
  const cveOfflineReady = Boolean(advisoryCapability.canScanOffline);
  const cveEnabled = hasJs && !cveDisabled && (!offline || cveOfflineReady);
  const cveReason = !hasJs
    ? 'no package.json'
    : (cveDisabled
      ? 'explicitly disabled in devcompass.config.json'
      : (offline
        ? (cveOfflineReady
          ? `local advisory snapshot (${advisoryCapability.generationId}${advisoryCapability.stale ? ', stale' : ''}); online enrichment skipped`
          : 'skipped in --offline mode (no local advisory snapshot)')
        : (cveOfflineReady
          ? `local advisory snapshot (${advisoryCapability.generationId}) / OSV + KEV/EPSS`
          : 'OSV + KEV/EPSS advisory check')));

  const engines = [
    {
      id: 'js-dependencies',
      enabled: hasJs,
      offlineSupported: true,
      origin: 'auto-discovery',
      reason: hasJs ? 'package.json detected' : 'no package.json in root'
    },
    {
      id: 'cve',
      enabled: cveEnabled,
      offlineSupported: cveOfflineReady,
      origin: cveDisabled ? 'project-config' : (offline && cveOfflineReady ? 'advisory-db' : (offline ? 'offline' : 'default')),
      reason: cveReason
    },
    {
      id: 'security-local',
      enabled: hasJs && cfg.checks?.['security-local']?.enabled !== false,
      offlineSupported: true,
      origin: cfg.checks?.['security-local']?.enabled === false ? 'project-config' : 'default',
      reason: hasJs ? 'install scripts, unpinned sources, local package source scan' : 'no package.json'
    },
    {
      id: 'reachability',
      enabled: includeReachability,
      offlineSupported: true,
      origin: reachState.origin,
      reason: reachState.reason
    },
    {
      id: 'unused-code',
      enabled: includeUnusedCode,
      offlineSupported: true,
      origin: unusedState.origin,
      reason: hasJs ? unusedState.reason : 'no package.json'
    },
    {
      id: 'container',
      enabled: includeContainer,
      offlineSupported: true,
      origin: containerState.origin,
      reason: containerState.reason
    },
    {
      id: 'polyglot',
      enabled: includePolyglot,
      offlineSupported: cveOfflineReady,
      origin: polyglotState.origin,
      reason: includePolyglot && offline && cveOfflineReady
        ? `${polyglotState.reason} (offline via local advisory DB)`
        : polyglotState.reason
    }
  ];

  return {
    schemaVersion: 1,
    projectPath,
    entrypoint,
    zeroConfig,
    offline,
    advisoryCapability,
    discovery,
    policy,
    effectiveOptions: {
      includeContainer,
      includePolyglot,
      includeUnusedCode,
      includeReachability
    },
    requiredChecks: requiredSummary.requiredChecks,
    disabledRequiredChecks: requiredSummary.disabledRequiredChecks,
    engines,
    conflicts: discovery.conflicts,
    limitations: discovery.limitations
  };
}

module.exports = {
  buildScanPlan
};

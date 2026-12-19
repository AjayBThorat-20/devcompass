// src/core/discovery/scan-plan.js
//
// Shared ScanPlan builder (`DX-18`–`DX-28`) unifying CLI default (`devcompass` /
// `devcompass scan`), explicit `devcompass analyze`, SDK `analyze()`, and MCP
// `devcompass_analyze`. Resolves discovery evidence, effective toggles, policy
// origins, and reasons for inclusion or omission without mutating project files.

const path = require('path');
const { discoverRepository } = require('./index');
const { loadProjectConfig } = require('../config/project-config');
const { resolveScanPolicyOptions, resolveRequiredChecks } = require('../config/scan-options');

function buildScanPlan(targetPath = process.cwd(), rawOptions = {}, projectConfig = null) {
  const projectPath = path.resolve(targetPath || rawOptions.projectPath || process.cwd());
  const zeroConfig = Boolean(rawOptions.zeroConfig || rawOptions.comprehensive);
  const discovery = discoverRepository(projectPath, {
    allowRootScan: Boolean(rawOptions.allowRootScan),
    langs: rawOptions.polyglotLangs || null,
    containerImage: rawOptions.containerImage || null,
    containerTarball: rawOptions.containerTarball || null,
    dockerfile: rawOptions.dockerfile || null
  });

  const cfg = projectConfig || loadProjectConfig(projectPath);
  const policy = resolveScanPolicyOptions(rawOptions, cfg, {
    contextSource: rawOptions._entrypoint || 'sdk'
  });

  const offline = Boolean(rawOptions.offline);
  const hasJs = discovery.hasPackageJson;
  const hasContainerEvidence = discovery.containers.dockerfiles.length > 0
    || discovery.containers.composeFiles.length > 0
    || Boolean(rawOptions.containerImage || rawOptions.containerTarball || rawOptions.dockerfile);
  const hasPolyglotEvidence = discovery.ecosystems.nonJs.length > 0;

  const containerDisabledExplicitly = rawOptions.includeContainer === false || cfg.checks?.container?.enabled === false;
  const polyglotDisabledExplicitly = rawOptions.includePolyglot === false || cfg.checks?.polyglot?.enabled === false;
  const unusedDisabledExplicitly = rawOptions.includeUnusedCode === false || cfg.checks?.['unused-code']?.enabled === false;
  const reachDisabledExplicitly = rawOptions.includeReachability === false || cfg.checks?.reachability?.enabled === false;

  const containerAuto = zeroConfig ? hasContainerEvidence : (!hasJs && hasContainerEvidence);
  const polyglotAuto = zeroConfig ? hasPolyglotEvidence : (!hasJs && !hasContainerEvidence && hasPolyglotEvidence);
  const unusedAuto = zeroConfig && hasJs;

  const includeContainer = !containerDisabledExplicitly && Boolean(
    rawOptions.includeContainer || rawOptions.containerImage || rawOptions.containerTarball || rawOptions.dockerfile || cfg.checks?.container?.enabled || containerAuto
  );
  const includePolyglot = !polyglotDisabledExplicitly && Boolean(
    rawOptions.includePolyglot || rawOptions.polyglotLangs || cfg.checks?.polyglot?.enabled || polyglotAuto
  );
  const includeUnusedCode = !unusedDisabledExplicitly && Boolean(
    rawOptions.includeUnusedCode || cfg.checks?.['unused-code']?.enabled || unusedAuto
  );
  const includeReachability = !reachDisabledExplicitly && hasJs;

  const requiredSummary = resolveRequiredChecks({
    policyConfigured: policy.policyConfigured,
    hasPackageJson: hasJs,
    effectiveFailOn: policy.effectiveFailOn,
    ci: Boolean(rawOptions.ci),
    offline,
    effectiveFailOnLicenses: policy.effectiveFailOnLicenses,
    effectiveFailOnUnknownLicense: policy.effectiveFailOnUnknownLicense,
    effectiveFailOnInvalidLicense: policy.effectiveFailOnInvalidLicense,
    effectiveReachableOnly: policy.effectiveReachableOnly,
    graph: null,
    includeContainer,
    effectiveIncludePolyglot: includePolyglot,
    includeReachability,
    checksConfig: cfg.checks || {}
  });

  const engines = [
    {
      id: 'js-dependencies',
      enabled: hasJs,
      offlineSupported: true,
      reason: hasJs ? 'package.json detected' : 'no package.json in root'
    },
    {
      id: 'cve',
      enabled: hasJs && !offline && cfg.checks?.cve?.enabled !== false,
      offlineSupported: false,
      reason: !hasJs ? 'no package.json' : (offline ? 'skipped in --offline mode' : 'OSV + KEV/EPSS advisory check')
    },
    {
      id: 'security-local',
      enabled: hasJs && cfg.checks?.['security-local']?.enabled !== false,
      offlineSupported: true,
      reason: hasJs ? 'install scripts, unpinned sources, local package source scan' : 'no package.json'
    },
    {
      id: 'reachability',
      enabled: includeReachability,
      offlineSupported: true,
      reason: includeReachability ? 'AST import and call-site reachability graph' : (hasJs ? 'disabled by option/config' : 'no package.json')
    },
    {
      id: 'unused-code',
      enabled: includeUnusedCode && hasJs,
      offlineSupported: true,
      reason: !hasJs ? 'no package.json' : (includeUnusedCode ? (unusedAuto ? 'auto-enabled for comprehensive scan' : 'explicitly enabled') : 'opt-in (--unused-code or devcompass scan)')
    },
    {
      id: 'container',
      enabled: includeContainer,
      offlineSupported: !offline,
      reason: includeContainer ? 'Dockerfile/Compose/image artifacts detected' : (hasContainerEvidence ? 'disabled by option/config' : 'no container manifests or images')
    },
    {
      id: 'polyglot',
      enabled: includePolyglot,
      offlineSupported: !offline,
      reason: includePolyglot ? 'non-JS ecosystem manifests/lockfiles detected' : (hasPolyglotEvidence ? 'disabled by option/config' : 'no Python/Go/Rust/Java manifests')
    }
  ];

  return {
    schemaVersion: 1,
    projectPath,
    zeroConfig,
    offline,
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

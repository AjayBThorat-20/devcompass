// src/features/analyze/index.js

const fs = require('fs');
const path = require('path');
const { createIssueCollector } = require('../../core/services/issue-collector');
const { HealthCalculator } = require('../../core/services/health-calculator');
const { saveSnapshot } = require('../../core/services/snapshot-manager');
const { saveAnalysisCache } = require('../../shared/utils/analysis-cache');
const { createAstProjectCache } = require('../../shared/utils/ast-cache');
const fileCache = require('../../shared/utils/file-cache');

const { resolveEnabledCollectors, runCollector, normalizeCollectorResult, COLLECTOR_STATUS } = require('./collectors');
const { collectCVEData } = require('./collectors/cve.collector');
const { resolveInstalledVersions } = require('../alerts/version-resolver.service');
const { loadDependencyGraph, listInstallScripts } = require('../../core/graph');
const { loadWorkspacePackages, mergeRootAndWorkspaceDeps } = require('../../core/graph/workspaces');
const { detectEcosystems } = require('../ecosystems/registry');
const { findContainerFiles } = require('../container/dockerfile.scanner');
const { loadProjectConfig, applyIgnores, matchesIgnoreEntry, isIgnoreExpired } = require('../../core/config/project-config');
const { resolveRequiredChecks } = require('../../core/config/scan-options');
const { resolveEffectivePolicy } = require('../../core/config/org-policy');
const { buildScanPlan } = require('../../core/discovery/scan-plan');
const { buildCanonicalCoverage } = require('../../core/services/coverage');
const githubAdvisoryProvider = require('../cve/github-advisory.provider');
const {
  DEFAULT_INCREMENTAL_TTL_SECONDS,
  STATIC_CACHE_TTL_MS,
  NON_REUSABLE_COLLECTORS,
  computeLockfileAndManifestSignature,
  computeSourceSignature,
  buildPackageMap,
  diffPackageMaps,
  dehydrateGraph,
  hydrateCachedGraph,
  loadIncrementalState,
  saveIncrementalState,
  isCollectorCacheValid
} = require('../../core/services/incremental-cache');
const { evaluatePolicy, validateFailOn, EXIT_CODES } = require('../../core/services/policy-gate');
const { loadBaseline, applyBaseline, BASELINE_FILENAME } = require('../../core/services/baseline');
const { enrichIssuesWithGraphContext } = require('../../core/services/issue-context');
const { enrichInstallScripts } = require('../security/script-scanner');
const logger = require('../../shared/utils/logger').default;

const { renderDefaultOutput } = require('./renderers/default.renderer');
const { renderDeepOutput } = require('./renderers/deep.renderer');
const { renderJSONOutput } = require('./renderers/json.renderer');
const { renderSarifOutput } = require('./renderers/sarif.renderer');
const { renderMarkdownOutput } = require('./renderers/markdown.renderer');
const { renderCycloneDxOutput } = require('./renderers/cyclonedx.renderer');
const { renderSpdxOutput } = require('./renderers/spdx.renderer');

async function runAnalyze(options = {}) {
  const {
    mode = 'default',
    projectPath = process.cwd(),
    json = false,
    format = null, // 'json' | 'sarif' | 'markdown' | 'cyclonedx' | 'sbom' | 'spdx' | null (console)
    saveHistory = true,
    noCache = false,
    ci = false,
    silent = false,
    ciThreshold = 7.0,
    // The ecosystem/predictive checks call GitHub's API (60 requests an hour
    // without a token) and are off unless asked for: --ecosystem, or
    // devcompass.config.json's checks.<id>.enabled.
    includeEcosystem = false,
    // Also check unused files, exports, functions, TypeScript types, unlisted
    // deps, and unresolved imports (tri-state: undefined = auto via ScanPlan,
    // true = requested, false = explicitly disabled).
    includeUnusedCode = undefined,
    // AST source-import & vulnerable-function reachability analysis (default on; disable via --no-reachability).
    includeReachability = undefined,
    // Skip every check that needs the network.
    offline = false,
    // Policy gates. A flag wins over devcompass.config.json's failOn, which
    // wins over no gate at all. Org/team policy floors cannot be weakened.
    failOn = null,
    failOnLicenses = null,
    failOnUnknownLicense = null,
    failOnInvalidLicense = null,
    reachableOnly = null,
    onlyDirect = false,
    failOnIncomplete = null,
    allowIncomplete = null,
    orgPolicy = null,
    teamPolicy = null,
    // Only findings missing from a previously-saved baseline can fail the
    // policy gate.
    baseline = false,
    incremental = null,
    cacheTtlSeconds = null,
    // Also check Dockerfiles, Compose manifests, image tarballs, and OS packages
    // (tri-state: undefined = auto via ScanPlan, true = requested, false = disabled).
    includeContainer = undefined,
    containerImage = null,
    containerTarball = null,
    dockerfile = null,
    // Also scan detected Python, Go, Rust, and Java ecosystems (tri-state).
    includePolyglot = undefined,
    polyglotLangs = null,
    summaryFile = null,
    jobPolicy = null,
    zeroConfig = false,
    comprehensive = false,
    allowRootScan = false,
    _entrypoint = 'sdk'
  } = options;

  const outputFormat = format || (json ? 'json' : 'console');
  const collector = createIssueCollector();

  try {
    const packageJsonPath = path.join(projectPath, 'package.json');
    let hasPackageJson = true;
    let packageJson = null;

    let hasContainerOnlyRepo = false;
    if (!fs.existsSync(packageJsonPath)) {
      const detectedPoly = fs.existsSync(projectPath)
        ? detectEcosystems(projectPath, { langs: polyglotLangs })
        : [];
      const detectedContainers = fs.existsSync(projectPath)
        ? findContainerFiles(projectPath)
        : { dockerfiles: [], composeFiles: [], dockerignores: [] };
      const hasContainers = Boolean(
        includeContainer
        || containerImage
        || containerTarball
        || dockerfile
        || detectedContainers.dockerfiles.length > 0
        || detectedContainers.composeFiles.length > 0
      );
      if (detectedPoly.length === 0 && !hasContainers) {
        throw new Error('No package.json found in project directory');
      }
      hasPackageJson = false;
      hasContainerOnlyRepo = detectedPoly.length === 0 && hasContainers;
      const firstParsed = detectedPoly.length > 0
        ? detectedPoly[0].adapter.parse(projectPath, detectedPoly[0].files)
        : null;
      packageJson = {
        name: firstParsed?.projectName || path.basename(projectPath),
        version: firstParsed?.projectVersion || '1.0.0',
        dependencies: {}
      };
    } else {
      packageJson = fileCache.readJSON(packageJsonPath);
      if (!packageJson || typeof packageJson !== 'object' || Array.isArray(packageJson)) {
        throw new Error('package.json must contain a JSON object');
      }
    }
    const quiet = silent || mode === 'silent';

    // Validated before any network call, so a typo fails fast instead of
    // after a full scan (or, worse, matching every finding).
    const projectConfig = loadProjectConfig(projectPath);
    const advisoryCapability = githubAdvisoryProvider.resolveAdvisoryCapability({ offline: Boolean(offline) });
    const resolvedPolicy = resolveEffectivePolicy({
      projectPath,
      projectConfig,
      orgPolicy,
      teamPolicy,
      rawOptions: {
        failOn,
        failOnLicenses,
        failOnUnknownLicense,
        failOnInvalidLicense,
        reachableOnly,
        failOnIncomplete,
        allowIncomplete,
        includeContainer,
        includePolyglot,
        includeUnusedCode,
        includeReachability,
        ci,
        jobPolicy
      },
      contextSource: _entrypoint
    });
    const {
      effectiveFailOn,
      effectiveFailOnLicenses,
      effectiveFailOnUnknownLicense,
      effectiveFailOnInvalidLicense,
      effectiveReachableOnly,
      effectiveFailOnIncomplete,
      effectiveAllowIncomplete,
      policyConfigured,
      origins: policyOrigins
    } = resolvedPolicy;
    const effectiveIncremental = !noCache && (
      incremental !== null ? Boolean(incremental) : Boolean(projectConfig.cache?.incremental)
    );
    const effectiveTtlSeconds = Number.isFinite(cacheTtlSeconds)
      ? Math.max(0, cacheTtlSeconds)
      : (Number.isFinite(projectConfig.cache?.ttlSeconds) ? projectConfig.cache.ttlSeconds : DEFAULT_INCREMENTAL_TTL_SECONDS);
    const ttlMs = effectiveTtlSeconds * 1000;
    const scanPlan = buildScanPlan(projectPath, {
      ...options,
      includeContainer,
      includePolyglot,
      includeUnusedCode,
      includeReachability,
      orgPolicy,
      teamPolicy,
      advisoryCapability,
      zeroConfig: Boolean(zeroConfig || comprehensive),
      allowRootScan: Boolean(allowRootScan),
      _entrypoint
    }, projectConfig);
    const isZeroConfig = Boolean(zeroConfig || comprehensive);
    const effectiveIncludeContainer = scanPlan.effectiveOptions.includeContainer || Boolean(hasContainerOnlyRepo && includeContainer !== false);
    const effectiveIncludeUnusedCode = scanPlan.effectiveOptions.includeUnusedCode;

    // Still skipped in silent runs (`fix`, `graph`), which only need the score.
    const wantsEcosystem = includeEcosystem && !quiet;

    // Every enabled collector runs generically — a new check is one
    // collector file plus one entry in collectors/index.js.
    // One dependency graph, read once from the lockfile, shared by the
    // collectors. It reports `incomplete` for pnpm/yarn/bun (and a missing or
    // lockfileVersion 1 lockfile); collectors then fall back to their
    // direct-dependency behavior instead of reporting nothing.
    const workspacePackages = hasPackageJson ? loadWorkspacePackages(projectPath, packageJson) : [];
    const collectorPackageJson = hasPackageJson ? mergeRootAndWorkspaceDeps(packageJson, workspacePackages) : packageJson;
    const hasNonJsPolyglot = !hasPackageJson && !hasContainerOnlyRepo;
    const effectiveIncludePolyglot = scanPlan.effectiveOptions.includePolyglot || Boolean(hasNonJsPolyglot && includePolyglot !== false);
    const effectiveIncludeReachability = scanPlan.effectiveOptions.includeReachability;

    const astCache = createAstProjectCache(projectPath, { useCache: !noCache });
    const prevInc = effectiveIncremental ? loadIncrementalState(projectPath) : null;
    const lockSig = effectiveIncremental
      ? computeLockfileAndManifestSignature(projectPath, collectorPackageJson, workspacePackages, {
        dockerfile,
        containerTarball,
        projectConfig,
        orgPolicy: options.orgPolicy || process.env.DEVCOMPASS_ORG_POLICY || null,
        teamPolicy: options.teamPolicy || process.env.DEVCOMPASS_TEAM_POLICY || null
      })
      : null;

    let graph = null;
    let graphReused = false;
    if (hasPackageJson) {
      try {
        if (
          effectiveIncremental
          && prevInc?.graph
          && prevInc.lockfileHash === lockSig.lockfileHash
          && prevInc.manifestHash === lockSig.manifestHash
        ) {
          graph = hydrateCachedGraph(prevInc.graph);
          if (graph) graphReused = true;
        }
        if (!graph) {
          graph = await loadDependencyGraph(projectPath);
        }
        if (graph.incomplete) logger.debug(`Dependency graph unavailable: ${graph.incompleteReason}`);
      } catch (error) {
        logger.debug('Dependency graph failed to build:', error.message);
      }
    }

    const polyOnlyFilter = list => (hasPackageJson ? list : list.filter(c => c.id === 'polyglot' || c.id === 'container'));
    const wantedCollectors = polyOnlyFilter(resolveEnabledCollectors({
      checksConfig: projectConfig.checks,
      includeEcosystem: wantsEcosystem,
      includeUnusedCode: effectiveIncludeUnusedCode,
      includeContainer: effectiveIncludeContainer,
      includePolyglot: effectiveIncludePolyglot
    }));
    const activeCollectors = polyOnlyFilter(resolveEnabledCollectors({
      checksConfig: projectConfig.checks,
      includeEcosystem: wantsEcosystem,
      includeUnusedCode: effectiveIncludeUnusedCode,
      includeContainer: effectiveIncludeContainer,
      includePolyglot: effectiveIncludePolyglot,
      offline,
      advisoryCapability
    }));
    const unusedDepsActive = activeCollectors.some(c => c.id === 'unused');
    const ctx = {
      projectPath,
      packageJson: collectorPackageJson,
      graph,
      offline,
      useCache: !noCache,
      unusedDepsActive,
      astCache,
      containerImage,
      containerTarball,
      dockerfile,
      polyglotLangs
    };
    const skippedOffline = wantedCollectors.filter(c => !activeCollectors.includes(c)).map(c => c.id);
    if (skippedOffline.length > 0 && !quiet) {
      console.error(`\nℹ️  Offline: skipped the ${skippedOffline.join(', ')} check${skippedOffline.length > 1 ? 's' : ''}${skippedOffline.includes('cve') ? ' — vulnerabilities were not checked' : ''}.\n`);
    }

    const runExecution = await executeCollectors({
      projectPath,
      collectorPackageJson,
      graph,
      activeCollectors,
      ctx,
      effectiveIncremental,
      effectiveTtlSeconds,
      ttlMs,
      offline,
      noCache,
      wantsEcosystem,
      includeUnusedCode: effectiveIncludeUnusedCode,
      includeContainer: effectiveIncludeContainer,
      containerImage,
      containerTarball,
      dockerfile,
      includePolyglot: effectiveIncludePolyglot,
      polyglotLangs,
      unusedDepsActive,
      prevInc,
      lockSig
    });
    const settledResults = runExecution.settledResults;

    const resolvedResults = settledResults;
    const resultById = {};
    resolvedResults.forEach((res, i) => {
      const collectorDef = activeCollectors[i];
      resultById[collectorDef.id] = res;
      collectorDef.addTo(collector, res.findings);
    });

    const containerRes = resultById.container;
    const containerOsPkgs = containerRes?.osPackages || [];
    const containerBundledPkgs = containerRes?.bundledNpmPackages || [];
    const containerPackages = Array.isArray(containerRes?.packages)
      ? containerRes.packages
      : [...containerOsPkgs, ...containerBundledPkgs];
    const containerSummary = containerRes?.summary || null;

    const polyglotRes = resultById.polyglot;
    const polyglotPackages = Array.isArray(polyglotRes?.packages)
      ? polyglotRes.packages
      : (Array.isArray(polyglotRes?.ecosystemPackages) ? polyglotRes.ecosystemPackages : []);
    const polyglotSummary = polyglotRes?.summary || null;
    const bomExtraPackages = [...containerPackages, ...polyglotPackages];

    const directDependencies = new Set([
      ...Object.keys({ ...collectorPackageJson.dependencies, ...collectorPackageJson.devDependencies, ...collectorPackageJson.optionalDependencies }),
      ...polyglotPackages.filter(p => p.direct).map(p => p.name)
    ]);
    const directPackageIds = (graph && !graph.incomplete) || polyglotPackages.length > 0
      ? new Set([
        ...(graph && !graph.incomplete ? Array.from(graph.nodes.values()).filter(node => node.direct).map(node => node.id) : []),
        ...polyglotPackages.filter(p => p.direct).map(p => p.id)
      ])
      : null;

    // Show the version that is actually installed, never an advisory's
    // vulnerable range, for findings whose collector didn't report one.
    // node_modules first, then the lockfile — CI often runs before `npm ci`.
    const installed = hasPackageJson
      ? await resolveInstalledVersions(projectPath, Object.fromEntries(collector.getPendingNames().map(n => [n, ''])))
      : {};
    collector.setInstalledVersions({
      ...graphFallbackVersions(graph),
      ...topLevelVersions(graph),
      ...Object.fromEntries(Object.values(installed).filter(v => v.version).map(v => [v.name, v.version]))
    });

    // An ignore is an accepted risk, so it's removed before scoring, not just
    // hidden from the printed list. An expired one puts its finding back, so
    // accepted risks get reviewed again instead of staying hidden forever.
    const { kept: allIssues, ignored: ignoredIssues, expired: expiredIgnores } = applyIgnores(collector.getAll(), projectConfig);
    enrichIssuesWithGraphContext(allIssues, { graph, packageJson: collectorPackageJson });
    let reachabilitySummary = { enabled: false };
    let reachabilityReused = false;
    const reachByIssueId = {};
    const securitySig = buildSecurityIssuesSignature(allIssues);
    if (effectiveIncludeReachability) {
      try {
        if (
          effectiveIncremental
          && !runExecution.depsChanged
          && !runExecution.sourceChanged
          && prevInc?.reachability?.enabled
          && !prevInc.reachability.summary?.incomplete
          && prevInc.reachability.summary?.coverageComplete !== false
          && prevInc.reachability.securitySignature === securitySig
        ) {
          reachabilityReused = true;
          for (const issue of allIssues) {
            if (!issue || issue.type !== 'security') continue;
            const cachedReach = prevInc.reachability.byIssueId?.[issue.id];
            if (cachedReach) {
              issue.metadata = { ...(issue.metadata || {}), reachability: cachedReach };
              reachByIssueId[issue.id] = cachedReach;
            }
          }
          reachabilitySummary = { ...prevInc.reachability.summary, cached: true };
        } else {
          const { enrichIssuesWithReachability } = require('../reachability/reachability.analyzer');
          const res = enrichIssuesWithReachability(allIssues, {
            projectPath,
            graph,
            packageJson: collectorPackageJson,
            useCache: !noCache,
            astCache
          });
          for (const issue of allIssues) {
            if (issue?.type === 'security' && issue.metadata?.reachability) {
              reachByIssueId[issue.id] = issue.metadata.reachability;
            }
          }
          reachabilitySummary = {
            enabled: true,
            incomplete: Boolean(res.incomplete),
            incompleteReason: res.incompleteReason || null,
            coverageComplete: res.coverageComplete !== false,
            filesScanned: res.filesScanned,
            entryFiles: res.entryFiles,
            sourceEdges: res.sourceEdges,
            dynamicImportFiles: res.dynamicImportFiles,
            parseErrorFiles: res.parseErrorFiles || 0,
            unresolvedLocalImports: res.unresolvedLocalImports || 0,
            missingEntryPoints: res.missingEntryPoints || 0,
            vulnerabilitiesAnalyzed: res.vulnerabilitiesAnalyzed,
            reachableCount: res.reachableCount,
            functionReachableCount: res.functionReachableCount,
            unreachableCount: res.unreachableCount,
            unknownCount: res.unknownCount
          };
        }
      } catch (error) {
        logger.debug('Reachability analysis failed:', error.message);
        reachabilitySummary = {
          enabled: false,
          incomplete: true,
          coverageComplete: false,
          incompleteReason: error.message,
          error: error.message
        };
      }
    }
    // P1-08: wire cross-language reachability evidence (positive/unknown only,
    // never negative suppression claims until P0-02 completeness is proven).
    const crossLangSummary = {};
    if (effectiveIncludeReachability && polyglotPackages.length > 0) {
      const pyIssues = allIssues.filter(i => i?.type === 'security' && i.metadata?.ecosystem === 'PyPI');
      const goIssues = allIssues.filter(i => i?.type === 'security' && i.metadata?.ecosystem === 'Go');
      const { analyzeCrossLangReachability } = require('../reachability/cross-lang.analyzer');
      for (const [langKey, langIssues] of [['python', pyIssues], ['go', goIssues]]) {
        if (langIssues.length === 0) continue;
        try {
          const xRes = analyzeCrossLangReachability(projectPath, {
            lang: langKey,
            targets: langIssues.map(i => ({ name: i.name, version: i.version, symbols: i.metadata?.vulnerableSymbols || [] }))
          });
          crossLangSummary[langKey] = {
            parserMode: xRes.parserMode,
            filesScanned: xRes.filesScanned || 0,
            coverageComplete: false,
            coverageReasons: xRes.coverageReasons || []
          };
          langIssues.forEach((issue, idx) => {
            const f = xRes.findings?.[idx];
            if (!f) return;
            // Only attach positive evidence or conservative unknown; never negative not-reachable!
            const safeReach = f.reachable === true
              ? { ...f, exploitable: false, coverageComplete: false }
              : {
                package: f.package,
                version: f.version,
                status: 'unknown',
                reachable: null,
                exploitable: false,
                coverageComplete: false,
                coverageReasons: f.coverageReasons || xRes.coverageReasons || [],
                evidence: f.evidence || [],
                reason: f.reason || 'Cross-language negative reachability is unverified'
              };
            issue.metadata = { ...(issue.metadata || {}), reachability: safeReach };
            reachByIssueId[issue.id] = safeReach;
          });
        } catch (err) {
          crossLangSummary[langKey] = { error: err.message, coverageComplete: false };
        }
      }
      if (Object.keys(crossLangSummary).length > 0) {
        reachabilitySummary = { ...reachabilitySummary, crossLanguage: crossLangSummary };
      }
    }
    astCache.flush();
    const astCacheStats = astCache.getStats();
    if (expiredIgnores.length > 0 && !quiet) {
      console.error(`\n⚠️  ${expiredIgnores.length} ignore(s) in devcompass.config.json have expired — their finding(s) are back in this report.\n`);
    }

    const expiringWindowMs = 14 * 24 * 60 * 60 * 1000;
    const nowMs = Date.now();
    const expiringIgnores = ignoredIssues.filter(({ entry }) => {
      if (!entry.expires) return false;
      const expMs = new Date(entry.expires).getTime();
      return Number.isFinite(expMs) && expMs >= nowMs && expMs - nowMs <= expiringWindowMs;
    });
    if (expiringIgnores.length > 0 && !quiet) {
      console.error(`\n⏳ ${expiringIgnores.length} ignore(s) in devcompass.config.json expire within 14 days.\n`);
    }

    const healthScore = HealthCalculator.calculate(allIssues);
    const jsDepCount = Object.keys({
      ...(collectorPackageJson.dependencies || {}),
      ...(collectorPackageJson.devDependencies || {})
    }).length;
    const totalDependencies = hasPackageJson ? (jsDepCount + polyglotPackages.length) : polyglotPackages.length;

    // One generic "scan incomplete" announcement per collector, driven by
    // its own incompleteMessage. Never treat a rejected/failed collector as complete.
    const incompleteById = {};
    const collectorStatus = {};
    skippedOffline.forEach(id => {
      collectorStatus[id] = { status: COLLECTOR_STATUS.SKIPPED, durationMs: 0, errors: [] };
    });
    activeCollectors.forEach(collectorDef => {
      const res = resultById[collectorDef.id];
      const isIncomplete = Boolean(res?.incomplete || res?.status === COLLECTOR_STATUS.FAILED || res?.status === COLLECTOR_STATUS.PARTIAL);
      incompleteById[collectorDef.id] = isIncomplete;
      collectorStatus[collectorDef.id] = {
        status: res?.status || COLLECTOR_STATUS.FAILED,
        durationMs: res?.durationMs ?? 0,
        errors: res?.errors || []
      };
      if (isIncomplete && !quiet) {
        const reason = res?.incompleteReason || res?.errors?.[0] || `${collectorDef.label} collector failed`;
        console.error(`\n⚠️  ${collectorDef.label} scan incomplete: ${reason}. ${collectorDef.incompleteMessage}\n`);
      }
    });

    if (reachabilitySummary.incomplete || reachabilitySummary.coverageComplete === false) {
      incompleteById.reachability = true;
      if (!quiet && reachabilitySummary.incompleteReason) {
        console.error(`\n⚠️  Reachability scan incomplete: ${reachabilitySummary.incompleteReason}.\n`);
      }
    }

    const cveRes = resultById.cve;
    const metadata = {
      projectName: packageJson.name || 'unknown',
      projectVersion: packageJson.version || '1.0.0',
      projectPath,
      projectInfo: `${packageJson.name || 'unknown'}@${packageJson.version || '1.0.0'}`,
      // Kept under their original names for existing --json consumers;
      // scanIncomplete has every collector.
      cveScanIncomplete: !!incompleteById.cve,
      predictiveScanIncomplete: !!incompleteById.predictive,
      securityScanIncomplete: !!(incompleteById.security || incompleteById['security-local']),
      ecosystemScanIncomplete: !!incompleteById.ecosystem,
      outdatedScanIncomplete: !!incompleteById.outdated,
      scanIncomplete: incompleteById,
      collectorStatus,
      healthScore,
      totalDependencies,
      // Informational only, never scored (see listInstallScripts + inspect script risks).
      installScripts: enrichInstallScripts(projectPath, listInstallScripts(graph), graph),
      reachability: reachabilitySummary,
      ...(cveRes?.provenance ? { cveProvenance: cveRes.provenance } : {}),
      ...(cveRes?.enrichmentStatus ? { enrichmentStatus: cveRes.enrichmentStatus } : {}),
      advisoryIndex: {
        mode: advisoryCapability.mode,
        available: advisoryCapability.hasLocalSnapshot,
        generationId: advisoryCapability.generationId,
        stale: advisoryCapability.stale,
        ageHours: advisoryCapability.ageHours,
        completenessStatus: advisoryCapability.completenessStatus,
        checksumSha256: advisoryCapability.checksumSha256
      },
      ...(astCacheStats.totalFiles > 0 ? { astCache: astCacheStats } : {}),
      ...(effectiveIncremental ? {
        incremental: buildIncrementalMetadata({
          runExecution,
          graphReused,
          reachabilityReused,
          astCacheStats,
          effectiveTtlSeconds
        })
      } : {}),
      ...(workspacePackages.length > 0 ? { workspaces: workspacePackages.map(w => w.name) } : {}),
      ignoredCount: ignoredIssues.length,
      ...(expiringIgnores.length > 0 ? { expiringIgnoresCount: expiringIgnores.length } : {}),
      ...(containerSummary ? { container: containerSummary } : {}),
      ...(polyglotSummary ? { polyglot: polyglotSummary } : {}),
      skippedChecks: skippedOffline
    };

    // Baseline mode never hides findings — the report (JSON/SARIF included)
    // still shows all of them — it only changes which ones can fail the
    // policy gate.
    const baselineData = baseline ? loadBaseline(projectPath) : null;
    const { known: knownIssues, new: newIssues } = applyBaseline(allIssues, baselineData);
    if (baseline && !baselineData && !quiet) {
      console.error(`\n⚠️  --baseline is set but there's no ${BASELINE_FILENAME} yet (run \`devcompass baseline save\`), so every finding counts as new.\n`);
    }
    metadata.baseline = baseline
      ? { savedAt: baselineData?.savedAt || null, knownCount: knownIssues.length, newCount: newIssues.length, newIds: newIssues.map(issue => issue.id) }
      : null;

    const SECURITY_COLLECTOR_IDS = new Set(['cve', 'security', 'security-local', 'container', 'polyglot']);
    const checksConfig = projectConfig.checks || {};
    const { requiredChecks, disabledRequiredChecks: baseDisabledRequired } = resolveRequiredChecks({
      policyConfigured,
      hasPackageJson,
      effectiveFailOn,
      ci,
      offline,
      offlineAdvisoryAvailable: Boolean(advisoryCapability.canScanOffline),
      mandatoryChecks: [...resolvedPolicy.requiredChecks],
      effectiveFailOnLicenses: [...effectiveFailOnLicenses],
      effectiveFailOnUnknownLicense,
      effectiveFailOnInvalidLicense,
      effectiveReachableOnly,
      graph,
      includeContainer: effectiveIncludeContainer,
      effectiveIncludePolyglot,
      includeReachability: effectiveIncludeReachability,
      checksConfig
    });
    const disabledRequiredChecks = Array.from(new Set([
      ...baseDisabledRequired,
      ...resolvedPolicy.disabledMandatoryChecks
    ]));
    for (const id of disabledRequiredChecks) {
      incompleteById[id] = true;
      collectorStatus[id] = { status: COLLECTOR_STATUS.SKIPPED, durationMs: 0, errors: [`Required check "${id}" disabled by project config or caller flag`] };
    }
    if (disabledRequiredChecks.length > 0 && !quiet) {
      console.error(`\n⚠️  Policy gate warning: required check(s) [${disabledRequiredChecks.join(', ')}] disabled.\n`);
    }
    if (disabledRequiredChecks.length > 0) metadata.disabledRequiredChecks = disabledRequiredChecks;

    const canonicalCoverage = buildCanonicalCoverage({
      requiredChecks,
      disabledRequiredChecks,
      collectorStatus,
      incompleteById,
      skippedOffline,
      graph,
      reachabilitySummary,
      advisoryCapability,
      scanPlanEngines: scanPlan.engines,
      activeCollectorIds: activeCollectors.map(c => c.id),
      securityCollectorIds: SECURITY_COLLECTOR_IDS,
      effectiveReachableOnly
    });
    const anyCollectorIncomplete = !canonicalCoverage.allChecksComplete;
    const securityCollectorIncomplete = !canonicalCoverage.complete;
    const coverageGaps = canonicalCoverage.gaps;

    metadata.coverage = canonicalCoverage;
    metadata.discovery = {
      packageManagers: scanPlan.discovery.packageManagers,
      frameworks: scanPlan.discovery.frameworks,
      typeScript: scanPlan.discovery.typeScript,
      nonJsEcosystems: scanPlan.discovery.ecosystems.nonJs.map(e => e.id),
      conflicts: scanPlan.conflicts,
      limitations: scanPlan.limitations
    };
    metadata.scanPlan = {
      zeroConfig: isZeroConfig,
      entrypoint: _entrypoint,
      engines: scanPlan.engines
    };

    // Evaluated before rendering so --json output carries the result.
    let policyResult = null;
    let policyInputs = null;
    if (policyConfigured) {
      const activeIgnores = projectConfig.ignore.filter(entry => !isIgnoreExpired(entry));
      // The license gate checks every installed package's license from the
      // lockfile (so it works offline and covers the whole tree), minus
      // anything an ignore entry covers.
      const packages = graph && !graph.incomplete
        ? Array.from(graph.nodes.values())
          .filter(node => !activeIgnores.some(entry => matchesIgnoreEntry(entry, { id: `license:${node.name}@${node.version}`, name: node.name, type: 'license', ruleId: 'license' })))
          .map(node => ({ name: node.name, version: node.version, license: node.license, direct: node.direct }))
        : null;
      const evalCandidates = baseline ? newIssues : allIssues;
      policyInputs = {
        packages,
        directDependencies: Array.from(directDependencies),
        directPackageIds: directPackageIds ? Array.from(directPackageIds) : null,
        onlyDirect,
        baselineApplied: Boolean(baseline),
        baselineSavedAt: baselineData?.savedAt || null,
        baselineNewIds: baseline ? newIssues.map(i => i.id) : null,
        baselineKnownIds: baseline ? knownIssues.map(i => i.id) : null
      };
      // With --baseline, only findings missing from the saved snapshot can
      // fail the gate — known ones are still shown, just not gating.
      policyResult = evaluatePolicy(evalCandidates, {
        failOn: effectiveFailOn,
        failOnLicenses: [...effectiveFailOnLicenses],
        failOnUnknownLicense: effectiveFailOnUnknownLicense,
        failOnInvalidLicense: effectiveFailOnInvalidLicense,
        reachableOnly: effectiveReachableOnly,
        onlyDirect,
        directDependencies,
        directPackageIds,
        packages,
        // A check that didn't run (offline) is as unknown as one that failed.
        incomplete: anyCollectorIncomplete,
        securityIncomplete: securityCollectorIncomplete,
        failOnIncomplete: effectiveFailOnIncomplete,
        allowIncomplete: effectiveAllowIncomplete
      });
      const hasHierarchyViolations = resolvedPolicy.waiverViolations.length > 0 || resolvedPolicy.policyViolations.length > 0;
      const finalPolicyExitCode = hasHierarchyViolations && policyResult.exitCode === EXIT_CODES.PASS
        ? EXIT_CODES.POLICY_VIOLATION
        : policyResult.exitCode;
      metadata.policy = {
        failOn: effectiveFailOn,
        failOnLicenses: [...effectiveFailOnLicenses],
        failOnUnknownLicense: effectiveFailOnUnknownLicense,
        failOnInvalidLicense: effectiveFailOnInvalidLicense,
        reachableOnly: effectiveReachableOnly,
        onlyDirect,
        requiresStrict: resolvedPolicy.requiresStrict,
        failOnIncomplete: effectiveFailOnIncomplete,
        allowIncomplete: effectiveAllowIncomplete,
        requiredChecks: [...resolvedPolicy.requiredChecks],
        waiverViolations: [...resolvedPolicy.waiverViolations],
        policyViolations: [...resolvedPolicy.policyViolations],
        origins: policyOrigins,
        gaps: coverageGaps,
        matched: policyResult.matched.map(describeMatch),
        exitCode: finalPolicyExitCode
      };
      policyResult = { ...policyResult, exitCode: finalPolicyExitCode };
    }

    let exitCode = 0;
    const ciMessages = [];
    if (ci) {
      const ciIncompleteCheck = effectiveFailOnIncomplete === true ? anyCollectorIncomplete : securityCollectorIncomplete;
      const ciFailIncomplete = !effectiveAllowIncomplete && effectiveFailOnIncomplete !== false && ciIncompleteCheck;
      const passed = healthScore >= ciThreshold;
      if (ciFailIncomplete && (passed || effectiveFailOnIncomplete === true)) {
        exitCode = EXIT_CODES.INCOMPLETE;
        ciMessages.push(`\n❌ CI Check Incomplete: Security scan did not complete${skippedOffline.length > 0 ? ` (skipped: ${skippedOffline.join(', ')})` : ''} (pass --allow-incomplete to ignore)\n`);
      } else {
        exitCode = passed ? 0 : 1;
        ciMessages.push(passed
          ? `\n✅ CI Check Passed: Health score ${healthScore.toFixed(1)} meets threshold ${ciThreshold}\n`
          : `\n❌ CI Check Failed: Health score ${healthScore.toFixed(1)} is below threshold ${ciThreshold}\n`);
      }
    }
    if (policyResult && policyResult.exitCode !== EXIT_CODES.PASS) {
      exitCode = policyResult.exitCode;
    }
    metadata.exitCode = exitCode;

    if (!noCache) {
      saveAnalysisCache({
        issues: allIssues,
        metadata,
        healthScore,
        dependencies: Object.keys({
          ...(collectorPackageJson.dependencies || {}),
          ...(collectorPackageJson.devDependencies || {})
        }).map(name => ({ name })),
        projectName: metadata.projectName,
        version: metadata.projectVersion
      }, projectPath);

      if (effectiveIncremental && lockSig) {
        persistIncrementalRun({
          projectPath,
          lockSig,
          runExecution,
          graph,
          activeCollectors,
          settledResults,
          prevInc,
          ttlMs,
          offline,
          reachabilitySummary,
          reachByIssueId,
          securitySig
        });
      }
    }

    if (!silent && mode !== 'silent') {
      if (outputFormat === 'json') {
        renderJSONOutput(allIssues, metadata);
      } else if (outputFormat === 'sarif') {
        renderSarifOutput(allIssues, metadata, { ignoredFindings: ignoredIssues });
      } else if (outputFormat === 'markdown') {
        renderMarkdownOutput(allIssues, metadata);
      } else if (outputFormat === 'cyclonedx' || outputFormat === 'sbom') {
        renderCycloneDxOutput(allIssues, metadata, { graph, packageJson: collectorPackageJson, ignoredFindings: ignoredIssues, extraPackages: bomExtraPackages });
      } else if (outputFormat === 'spdx') {
        renderSpdxOutput(allIssues, metadata, { graph, packageJson: collectorPackageJson, extraPackages: bomExtraPackages });
      } else if (mode === 'deep') {
        renderDeepOutput(allIssues, metadata);
      } else {
        renderDefaultOutput(allIssues, metadata);
        if (baselineData) console.log(`📌 Baseline (${baselineData.savedAt.slice(0, 10)}): ${knownIssues.length} known, ${newIssues.length} new\n`);
      }

      if (summaryFile) {
        try {
          const targetSummaryPath = path.resolve(summaryFile);
          fs.mkdirSync(path.dirname(targetSummaryPath), { recursive: true });
          const summaryMarkdown = renderMarkdownOutput(allIssues, metadata, { returnString: true });
          const tmpSummaryPath = `${targetSummaryPath}.${process.pid}.${Date.now()}.tmp`;
          fs.writeFileSync(tmpSummaryPath, `${summaryMarkdown}\n`, 'utf8');
          fs.renameSync(tmpSummaryPath, targetSummaryPath);
        } catch (summaryErr) {
          console.error(`⚠️  Failed to write summary file "${summaryFile}": ${summaryErr.message}`);
          metadata.summaryFileError = summaryErr.message;
        }
      }
    }

    if (saveHistory && !silent && mode !== 'silent') {
      try {
        await saveSnapshot({ issues: allIssues, metadata });
      } catch (error) {
        logger.debug('Snapshot save failed:', error.message);
      }
    }

    for (const msg of ciMessages) {
      if (!silent) console.error(msg);
    }

    if (policyResult) {
      if (!silent) printPolicyResult(policyResult, metadata.policy, skippedOffline);
    }

    const result = { issues: allIssues, metadata, healthScore, exitCode };
    Object.defineProperty(result, '_allIssuesBeforeIgnores', {
      value: collector.getAll(),
      enumerable: false
    });
    if (policyInputs) {
      Object.defineProperty(result, '_policyInputs', {
        value: policyInputs,
        enumerable: false
      });
    }
    return result;

  } catch (error) {
    logger.debug(error.stack);
    // The caller (the CLI's catch block, or `fix`) reports it and decides
    // how to react.
    throw error;
  }
}

// name -> version for each top-level (node_modules/<name>) lockfile entry.
function topLevelVersions(graph) {
  if (!graph || graph.incomplete) return {};
  const versions = {};
  for (const node of graph.nodes.values()) {
    if (node.paths.includes(`node_modules/${node.name}`)) versions[node.name] = node.version;
  }
  return versions;
}

// name -> version for transitive-only lockfile entries (used only as a fallback
// when a package has no top-level node_modules/<name> entry).
function graphFallbackVersions(graph) {
  if (!graph || graph.incomplete) return {};
  const versions = {};
  for (const node of graph.nodes.values()) {
    if (!versions[node.name]) versions[node.name] = node.version;
  }
  return versions;
}

function describeMatch(match) {
  let reason;
  if (match.matchedBy === 'license') {
    if (match.metadata?.policyReason === 'invalid license expression' || match.metadata?.policyReason === 'unknown license') {
      reason = `${match.metadata.policyReason} (${match.metadata?.license || 'Unknown'})`;
    } else {
      reason = `${match.metadata?.license || 'unknown'} license`;
    }
  } else {
    reason = `${match.severity} ${match.type}${match.metadata?.knownExploited ? ' (known exploited)' : ''}`;
  }
  return { id: match.id || null, package: match.name, version: match.version, reason };
}

function printPolicyResult(result, policy, skippedChecks) {
  const rules = [
    policy.failOn ? `--fail-on ${policy.failOn}` : null,
    policy.failOnLicenses.length > 0 ? `--fail-on-license ${policy.failOnLicenses.join(',')}` : null,
    policy.failOnUnknownLicense ? '--fail-on-unknown-license' : null,
    policy.failOnInvalidLicense ? '--fail-on-invalid-license' : null,
    policy.reachableOnly ? '--reachable-only' : null
  ].filter(Boolean).join(', ') || '--fail-on-incomplete';

  if (result.exitCode === EXIT_CODES.INCOMPLETE) {
    console.error(`\n❌ Policy check incomplete (${rules}): the scan didn't finish${skippedChecks.length > 0 ? ` (offline: ${skippedChecks.join(', ')} skipped)` : ''} (pass --allow-incomplete to allow incomplete scans)\n`);
    return;
  }
  if (result.exitCode === EXIT_CODES.PASS) {
    const caveat = skippedChecks.length > 0 ? ` — but ${skippedChecks.join(', ')} didn't run (offline)` : '';
    console.error(`\n✅ Policy check passed (${rules})${caveat}\n`);
    return;
  }
  console.error(`\n❌ Policy check failed (${rules}): ${policy.matched.length} finding(s)`);
  policy.matched.slice(0, 20).forEach(m => console.error(`   - ${m.package}@${m.version}: ${m.reason}`));
  if (policy.matched.length > 20) console.error(`   ... and ${policy.matched.length - 20} more (see --json)`);
  console.error('');
}

function buildSecurityIssuesSignature(issues) {
  return (issues || [])
    .filter(i => i && i.type === 'security')
    .map(i => `${i.id}:${(i.advisoryIds || []).join(',')}`)
    .sort()
    .join('|');
}

async function tryIncrementalCveDiff({
  projectPath,
  collectorPackageJson,
  graph,
  useCache,
  cachedEntry,
  packageMap,
  depDiff
}) {
  const changedTargetsMap = new Map();
  for (const item of [...depDiff.addedPackages, ...depDiff.updatedPackages]) {
    if (!item?.name || !item?.version) continue;
    changedTargetsMap.set(`${item.name}@${item.version}`, { name: item.name, version: item.version });
  }
  const changedTargets = Array.from(changedTargetsMap.values());
  const totalCount = Object.keys(packageMap).length;
  if (changedTargets.length >= totalCount && totalCount > 0) return null;

  const unchangedIds = new Set(depDiff.unchangedIds);
  const keptFindings = (cachedEntry.findings || []).filter(item =>
    item?.package && item?.version && unchangedIds.has(`${item.package}@${item.version}`)
  );

  if (changedTargets.length === 0) {
    return {
      findings: keptFindings,
      status: COLLECTOR_STATUS.COMPLETE,
      durationMs: 0,
      errors: [],
      incomplete: false,
      incompleteReason: null,
      reusedMode: 'diff-removed'
    };
  }

  const rawDiff = await collectCVEData(projectPath, collectorPackageJson, graph, {
    useCache,
    targetPackages: changedTargets
  });
  const normalized = normalizeCollectorResult(rawDiff, 'CVE');
  return {
    findings: [...keptFindings, ...normalized.findings],
    status: normalized.status,
    durationMs: normalized.durationMs,
    errors: normalized.errors,
    incomplete: normalized.incomplete,
    incompleteReason: normalized.incompleteReason,
    reusedMode: normalized.incomplete ? 'diff-partial' : 'diff'
  };
}

async function executeCollectors({
  projectPath,
  collectorPackageJson,
  graph,
  activeCollectors,
  ctx,
  effectiveIncremental,
  ttlMs,
  offline,
  noCache,
  wantsEcosystem,
  includeUnusedCode,
  includeContainer = false,
  containerImage = null,
  containerTarball = null,
  dockerfile = null,
  includePolyglot = false,
  polyglotLangs = null,
  unusedDepsActive,
  prevInc,
  lockSig
}) {
  if (!effectiveIncremental || !lockSig) {
    const settledResults = await Promise.all(activeCollectors.map(c => runCollector(c, ctx)));
    return {
      settledResults,
      depsChanged: true,
      sourceChanged: true,
      sourceSig: null,
      packageMap: null,
      depDiff: null,
      configKey: null,
      reusedCollectors: [],
      rerunCollectors: activeCollectors.map(c => c.id),
      cveDiffMode: null
    };
  }

  const nowMs = Date.now();
  const sourceSig = computeSourceSignature(projectPath);
  const packageMap = buildPackageMap(graph, collectorPackageJson);
  const advisoryCap = require('../cve/github-advisory.provider').resolveAdvisoryCapability({ offline });
  const configKey = JSON.stringify({
    offline: Boolean(offline),
    unusedDepsActive,
    includeEcosystem: wantsEcosystem,
    includeUnusedCode,
    includeContainer: Boolean(includeContainer),
    containerImage: containerImage || null,
    containerTarball: containerTarball || null,
    dockerfile: dockerfile || null,
    includePolyglot: Boolean(includePolyglot),
    polyglotLangs: polyglotLangs || null,
    policyHash: lockSig.policyHash,
    scannerVersion: lockSig.scannerVersion,
    advisoryGeneration: advisoryCap.generationId || null,
    advisoryChecksum: advisoryCap.checksumSha256 || null
  });

  const depsChanged = !prevInc || prevInc.depsHash !== lockSig.depsHash;
  const sourceChanged = !prevInc || prevInc.sourceHash !== sourceSig.sourceHash;
  const polyglotChanged = !prevInc || prevInc.polyglotHash !== lockSig.polyglotHash;
  const containerChanged = !prevInc || prevInc.containerHash !== lockSig.containerHash;
  const policyChanged = !prevInc || prevInc.policyHash !== lockSig.policyHash;
  const depDiff = depsChanged && prevInc?.packages ? diffPackageMaps(prevInc.packages, packageMap) : null;

  const reusedCollectors = [];
  const rerunCollectors = [];
  let cveDiffMode = null;

  const promises = activeCollectors.map(async (collectorDef) => {
    const cachedEntry = prevInc?.collectors?.[collectorDef.id];
    const skipIncReuse = collectorDef.id === 'container' && Boolean(containerImage);
    if (!skipIncReuse && isCollectorCacheValid(collectorDef.id, cachedEntry, {
      nowMs,
      ttlMs,
      needsNetwork: collectorDef.needsNetwork,
      offline,
      depsChanged,
      sourceChanged,
      polyglotChanged,
      containerChanged,
      policyChanged,
      configKey
    })) {
      reusedCollectors.push(collectorDef.id);
      return {
        findings: cachedEntry.findings,
        status: COLLECTOR_STATUS.COMPLETE,
        durationMs: 0,
        errors: [],
        incomplete: false,
        incompleteReason: null,
        ...(Array.isArray(cachedEntry.packages) ? { packages: cachedEntry.packages } : {}),
        ...(Array.isArray(cachedEntry.osPackages) ? { osPackages: cachedEntry.osPackages } : {}),
        ...(Array.isArray(cachedEntry.bundledNpmPackages) ? { bundledNpmPackages: cachedEntry.bundledNpmPackages } : {}),
        ...(Array.isArray(cachedEntry.ecosystemPackages) ? { ecosystemPackages: cachedEntry.ecosystemPackages } : {}),
        ...(Array.isArray(cachedEntry.ecosystems) ? { ecosystems: cachedEntry.ecosystems } : {}),
        ...(cachedEntry.summary !== undefined ? { summary: cachedEntry.summary } : {}),
        ...(Array.isArray(cachedEntry.inventories) ? { inventories: cachedEntry.inventories } : {}),
        _reusedFromCache: true
      };
    }

    const cachedFetchedAt = cachedEntry?.fetchedAt ?? cachedEntry?.savedAtMs;
    const cachedNotExpired = Number.isFinite(cachedFetchedAt)
      && (nowMs - cachedFetchedAt <= ttlMs)
      && (!Number.isFinite(cachedEntry?.expiresAt) || nowMs <= cachedEntry.expiresAt);
    if (
      collectorDef.id === 'cve'
      && depsChanged
      && !offline
      && depDiff
      && graph
      && !graph.incomplete
      && cachedEntry?.status === COLLECTOR_STATUS.COMPLETE
      && cachedEntry?.offline === false
      && cachedEntry?.configKey === configKey
      && cachedNotExpired
    ) {
      const diffResult = await tryIncrementalCveDiff({
        projectPath,
        collectorPackageJson,
        graph,
        useCache: !noCache,
        cachedEntry,
        packageMap,
        depDiff
      });
      if (diffResult) {
        cveDiffMode = diffResult.reusedMode;
        if (!diffResult.incomplete) reusedCollectors.push('cve(diff)');
        else rerunCollectors.push('cve(partial)');
        // Preserve original cache window whenever previous CVE findings are kept
        return {
          ...diffResult,
          _fetchedAt: cachedFetchedAt,
          _expiresAt: Number.isFinite(cachedEntry?.expiresAt) ? cachedEntry.expiresAt : cachedFetchedAt + ttlMs
        };
      }
    }

    rerunCollectors.push(collectorDef.id);
    return runCollector(collectorDef, ctx);
  });

  const settledResults = await Promise.all(promises);
  return {
    settledResults,
    depsChanged,
    sourceChanged,
    polyglotChanged,
    containerChanged,
    policyChanged,
    sourceSig,
    packageMap,
    depDiff,
    configKey,
    reusedCollectors,
    rerunCollectors,
    cveDiffMode
  };
}

function buildIncrementalMetadata({ runExecution, graphReused, reachabilityReused, astCacheStats, effectiveTtlSeconds }) {
  const { reusedCollectors, rerunCollectors, depsChanged, sourceChanged, depDiff, cveDiffMode } = runExecution;
  const cacheHit = rerunCollectors.length === 0 && (reusedCollectors.length > 0 || graphReused)
    ? true
    : ((reusedCollectors.length > 0 || graphReused || reachabilityReused) ? 'partial' : false);
  return {
    enabled: true,
    cacheHit,
    graphReused,
    reachabilityReused,
    depsChanged,
    sourceChanged,
    ttlSeconds: effectiveTtlSeconds,
    ...(cveDiffMode ? { cveDiffMode } : {}),
    diff: depDiff
      ? {
        added: depDiff.addedIds.length,
        updated: depDiff.updatedIds.length,
        removed: depDiff.removedIds.length,
        unchanged: depDiff.unchangedIds.length
      }
      : null,
    reusedCollectors,
    rerunCollectors,
    astCache: astCacheStats
  };
}

function persistIncrementalRun({
  projectPath,
  lockSig,
  runExecution,
  graph,
  activeCollectors,
  settledResults,
  prevInc,
  ttlMs,
  offline,
  reachabilitySummary,
  reachByIssueId,
  securitySig
}) {
  const saveNowMs = Date.now();
  const nextCollectors = {};
  for (const prevId of Object.keys(prevInc?.collectors || {})) {
    const prevEntry = prevInc.collectors[prevId];
    if (isCollectorCacheValid(prevId, prevEntry, {
      nowMs: saveNowMs,
      ttlMs,
      needsNetwork: true,
      offline,
      depsChanged: runExecution.depsChanged,
      sourceChanged: runExecution.sourceChanged,
      polyglotChanged: runExecution.polyglotChanged,
      containerChanged: runExecution.containerChanged,
      policyChanged: runExecution.policyChanged,
      configKey: runExecution.configKey
    })) {
      nextCollectors[prevId] = prevEntry;
    }
  }
  activeCollectors.forEach((collectorDef, i) => {
    if (NON_REUSABLE_COLLECTORS.has(collectorDef.id)) return;
    const res = settledResults[i];
    if (res?.status === COLLECTOR_STATUS.COMPLETE) {
      const prevEntry = prevInc?.collectors?.[collectorDef.id];
      const existingFetched = res._reusedFromCache
        ? (prevEntry?.fetchedAt ?? prevEntry?.savedAtMs)
        : res._fetchedAt;
      const fetchedAt = Number.isFinite(existingFetched) ? existingFetched : saveNowMs;
      const effectiveCollectorTtl = (collectorDef.needsNetwork || collectorDef.id === 'container' || collectorDef.id === 'polyglot')
        ? ttlMs
        : Math.max(ttlMs, STATIC_CACHE_TTL_MS);
      const existingExpires = res._reusedFromCache ? prevEntry?.expiresAt : res._expiresAt;
      const expiresAt = Number.isFinite(existingExpires) ? existingExpires : (fetchedAt + effectiveCollectorTtl);
      nextCollectors[collectorDef.id] = {
        status: COLLECTOR_STATUS.COMPLETE,
        fetchedAt,
        expiresAt,
        savedAtMs: fetchedAt,
        depsHash: lockSig.depsHash,
        polyglotHash: lockSig.polyglotHash,
        containerHash: lockSig.containerHash,
        policyHash: lockSig.policyHash,
        sourceHash: runExecution.sourceSig.sourceHash,
        configKey: runExecution.configKey,
        offline: Boolean(offline),
        findings: res.findings,
        ...(Array.isArray(res.packages) ? { packages: res.packages } : {}),
        ...(Array.isArray(res.osPackages) ? { osPackages: res.osPackages } : {}),
        ...(Array.isArray(res.bundledNpmPackages) ? { bundledNpmPackages: res.bundledNpmPackages } : {}),
        ...(Array.isArray(res.ecosystemPackages) ? { ecosystemPackages: res.ecosystemPackages } : {}),
        ...(Array.isArray(res.ecosystems) ? { ecosystems: res.ecosystems } : {}),
        ...(res.summary !== undefined ? { summary: res.summary } : {}),
        ...(Array.isArray(res.inventories) ? { inventories: res.inventories } : {})
      };
    }
  });

  saveIncrementalState(projectPath, {
    lockfileHash: lockSig.lockfileHash,
    manifestHash: lockSig.manifestHash,
    depsHash: lockSig.depsHash,
    polyglotHash: lockSig.polyglotHash,
    containerHash: lockSig.containerHash,
    policyHash: lockSig.policyHash,
    sourceHash: runExecution.sourceSig.sourceHash,
    packages: runExecution.packageMap,
    graph: dehydrateGraph(graph),
    collectors: nextCollectors,
    reachability: {
      enabled: Boolean(reachabilitySummary?.enabled),
      securitySignature: securitySig,
      summary: reachabilitySummary,
      byIssueId: reachByIssueId
    }
  });
}

module.exports = { runAnalyze };
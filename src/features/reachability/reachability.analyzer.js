// src/features/reachability/reachability.analyzer.js
//
// Core Vulnerability Reachability engine (v5.4.0):
// Combines AST source import graphs, cross-file entry-to-callsite chains,
// bounded node_modules intra-package hop inspection, lockfile `via` chains,
// and OSV / curated vulnerable-symbol rules.
//
// Security invariant: "unknown" is NEVER reported as unreachable. A finding is
// only marked unreachable (`not-imported` or `function-not-reached`) when
// complete static AST evidence proves no live path can reach the package or
// vulnerable symbols.

const fs = require('fs');
const path = require('path');
const { loadDependencyGraph } = require('../../core/graph');
const { findPaths } = require('../../core/graph/why');
const { resolveRelativeTarget, buildLineStarts } = require('../unused/ast-code.scanner');
const { buildSourceImportGraph, analyzeSourceFileAst } = require('./source-graph.builder');
const { resolveAdvisorySymbolSpec, normalizeSubpath } = require('./vulnerable-symbols');

const MAX_NODE_MODULES_HOPS = 4;
const MAX_FILES_PER_PACKAGE = 60;

const REACHABILITY_STATUS = Object.freeze({
  FUNCTION_REACHABLE: 'function-reachable',
  PACKAGE_REACHABLE: 'package-reachable',
  FUNCTION_NOT_REACHED: 'function-not-reached',
  NOT_IMPORTED: 'not-imported',
  UNKNOWN: 'unknown'
});

function pickExportTarget(expNode) {
  if (!expNode) return null;
  if (typeof expNode === 'string') return expNode;
  if (Array.isArray(expNode)) {
    for (const item of expNode) {
      const picked = pickExportTarget(item);
      if (picked) return picked;
    }
    return null;
  }
  if (typeof expNode === 'object') {
    for (const cond of ['require', 'import', 'node', 'default']) {
      if (expNode[cond]) {
        const picked = pickExportTarget(expNode[cond]);
        if (picked) return picked;
      }
    }
  }
  return null;
}

function resolvePackageEntry(pkgDir, pkgJson, subpath = null) {
  const tryRel = (candidate) => {
    if (!candidate || typeof candidate !== 'string') return null;
    const normalized = candidate.startsWith('.') ? candidate : `./${candidate}`;
    return resolveRelativeTarget(path.join(pkgDir, 'package.json'), normalized, pkgDir);
  };

  if (subpath) {
    const target = pickExportTarget(pkgJson?.exports?.[`./${subpath}`]);
    if (target) {
      const hit = tryRel(target);
      if (hit) return hit.fullPath;
    }
    const directHit = tryRel(`./${subpath}`);
    if (directHit) return directHit.fullPath;
  }

  const rootExp = pkgJson?.exports?.['.'] || (typeof pkgJson?.exports === 'string' ? pkgJson.exports : null);
  const rootExpTarget = pickExportTarget(rootExp);

  for (const cand of [rootExpTarget, pkgJson?.main, pkgJson?.module, './index.js', './index.mjs', './index.cjs']) {
    const hit = tryRel(cand);
    if (hit) return hit.fullPath;
  }
  return null;
}

function findInstalledPackageDir(projectPath, packageName, fromDir = null) {
  const rootsToCheck = [];
  if (fromDir) {
    let cursor = path.resolve(fromDir);
    const projectRoot = path.resolve(projectPath);
    while (cursor.startsWith(projectRoot)) {
      rootsToCheck.push(cursor);
      const next = path.dirname(cursor);
      if (next === cursor) break;
      cursor = next;
    }
  }
  const resolvedProjectRoot = path.resolve(projectPath);
  if (!rootsToCheck.includes(resolvedProjectRoot)) rootsToCheck.push(resolvedProjectRoot);

  for (const base of rootsToCheck) {
    const candidate = path.join(base, 'node_modules', packageName);
    try {
      if (fs.existsSync(path.join(candidate, 'package.json'))) {
        return fs.realpathSync(candidate);
      }
    } catch { /* ignore broken symlinks */ }
  }
  return null;
}

/**
 * Inspects a single installed package directory (starting from imported entry
 * or subpath) using bounded BFS over its internal local files to discover which
 * external packages and symbols it invokes.
 */
function inspectInstalledPackage(pkgDir, subpath = null, pkgCache = new Map()) {
  const cacheKey = `${pkgDir}::${subpath || ''}`;
  if (pkgCache.has(cacheKey)) return pkgCache.get(cacheKey);

  let pkgJson = {};
  try {
    pkgJson = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
  } catch { /* empty */ }

  const entryFile = resolvePackageEntry(pkgDir, pkgJson, subpath);
  if (!entryFile) {
    const res = { complete: false, hasDynamicImport: true, externalUsages: new Map(), hopsScanned: 0 };
    pkgCache.set(cacheKey, res);
    return res;
  }

  const visited = new Set();
  const queue = [entryFile];
  const externalUsages = new Map(); // depName -> [{ subpath, accessedSymbols, namedImports, wildcardAccess, file, calls }]
  let hasDynamicImport = false;
  let truncated = false;
  let hasParseError = false;
  const emptyWs = new Map();

  for (let head = 0; head < queue.length; head++) {
    if (visited.size >= MAX_FILES_PER_PACKAGE) {
      truncated = true;
      break;
    }
    const fileFull = queue[head];
    if (visited.has(fileFull)) continue;
    visited.add(fileFull);

    let content;
    try { content = fs.readFileSync(fileFull, 'utf8'); } catch { continue; }
    const analyzed = analyzeSourceFileAst(fileFull, content, pkgDir, emptyWs);
    if (!analyzed) continue;
    if (
      analyzed.failedParse ||
      analyzed.parserUnavailable ||
      !Array.isArray(analyzed.localImports)
    ) {
      hasParseError = true;
      continue;
    }
    if (analyzed.hasDynamicImport) hasDynamicImport = true;

    for (const local of analyzed.localImports) {
      const nextFull = path.resolve(pkgDir, local.relPath);
      if (!visited.has(nextFull)) queue.push(nextFull);
    }

    const relInsidePkg = path.relative(pkgDir, fileFull).replace(/\\/g, '/');
    const packageUsages = Array.isArray(analyzed.packageUsages) ? analyzed.packageUsages : [];
    for (const usage of packageUsages) {
      if (!externalUsages.has(usage.packageName)) externalUsages.set(usage.packageName, []);
      externalUsages.get(usage.packageName).push({
        file: relInsidePkg,
        ...usage
      });
    }
  }

  const res = {
    complete: !truncated && !hasDynamicImport && !hasParseError,
    hasDynamicImport,
    truncated,
    hasParseError,
    externalUsages,
    hopsScanned: visited.size
  };
  pkgCache.set(cacheKey, res);
  return res;
}

function matchesSymbolUsage(usage, spec) {
  const targets = new Set(spec.symbols || []);
  const targetSubpaths = new Set(spec.subpaths || []);
  const normSub = normalizeSubpath(usage.subpath, usage.packageName);

  const hitSymbols = [];
  if (normSub && (targetSubpaths.has(normSub) || targets.has(normSub.split('/').pop()))) {
    hitSymbols.push(normSub.split('/').pop());
  }
  for (const sym of usage.accessedSymbols || []) {
    if (targets.has(sym) || (sym === 'default' && targetSubpaths.has('index'))) {
      if (!hitSymbols.includes(sym)) hitSymbols.push(sym);
    }
  }
  return hitSymbols;
}

function evaluateUsagesAgainstSpec(usages, spec, callerChainPrefix = []) {
  const calledSymbols = new Set();
  const accessedAll = new Set();
  const importedIn = [];
  const callPaths = [];
  const evidence = [];
  let hasWildcardOrDefault = false;

  for (const u of usages) {
    importedIn.push({
      file: u.file,
      line: u.line,
      col: u.col,
      subpath: u.subpath || null,
      isTest: Boolean(u.isTest),
      reachableFromEntry: u.reachableFromEntry !== false
    });

    (u.accessedSymbols || []).forEach(s => accessedAll.add(s));
    if (u.accessedSymbols?.size === 0) {
      (u.namedImports || []).forEach(s => { if (!spec.symbols.includes(s)) accessedAll.add(s); });
    }
    if (u.wildcardAccess || (u.hasDefaultOrNamespace && !u.subpath && u.accessedSymbols?.size === 0)) {
      hasWildcardOrDefault = true;
    }

    const matchedSyms = spec.symbols.length > 0 ? matchesSymbolUsage(u, spec) : [];
    const baseEntryChain = Array.isArray(u.entryPath) && u.entryPath.length > 0
      ? u.entryPath
      : [...callerChainPrefix, u.file];

    if (matchedSyms.length > 0) {
      matchedSyms.forEach(sym => calledSymbols.add(sym));
      const matchingCalls = (u.calls || []).filter(c => matchedSyms.includes(c.symbol));
      const picked = matchingCalls.length > 0 ? matchingCalls[0] : { symbol: matchedSyms[0], line: u.line, col: u.col };
      const fullChain = [...baseEntryChain, `${u.packageName}.${picked.symbol}`];
      callPaths.push(fullChain);
      evidence.push({
        file: u.file,
        line: picked.line || u.line,
        col: picked.col || u.col,
        symbol: picked.symbol,
        subpath: u.subpath || null,
        chain: fullChain.join(' -> ')
      });
    } else if (!spec.exhaustivelyScoped || hasWildcardOrDefault || spec.symbols.length === 0) {
      const symLabel = u.subpath ? `${u.packageName}/${u.subpath}` : u.packageName;
      const fullChain = [...baseEntryChain, symLabel];
      callPaths.push(fullChain);
      evidence.push({
        file: u.file,
        line: u.line,
        col: u.col,
        symbol: u.calls?.[0]?.symbol || (u.subpath || null),
        subpath: u.subpath || null,
        chain: fullChain.join(' -> ')
      });
    }
  }

  return {
    calledSymbols: Array.from(calledSymbols),
    accessedAll: Array.from(accessedAll),
    importedIn,
    callPaths: deduplicatePaths(callPaths).slice(0, 5),
    evidence: evidence.slice(0, 8),
    hasWildcardOrDefault
  };
}

function deduplicatePaths(paths) {
  const seen = new Set();
  const out = [];
  for (const p of paths) {
    const key = p.join(' -> ');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

function stripNodeVersion(nodeId) {
  return String(nodeId || '').replace(/@[^@]+$/, '');
}

function traceThroughInstalledDependencies({
  projectPath,
  startUsages,
  startPkgName,
  targetPkgName,
  viaChainPkgNames,
  spec,
  pkgCache,
  inspectNodeModules
}) {
  if (!inspectNodeModules) {
    // Without node_modules inspection, an imported direct dependency that reaches
    // targetPkgName in the lockfile conservatively makes it package-reachable.
    const u = startUsages[0];
    const chain = [...(u.entryPath || [u.file]), ...viaChainPkgNames];
    return {
      reachable: true,
      definiteNotReached: false,
      status: REACHABILITY_STATUS.PACKAGE_REACHABLE,
      evidence: [{ file: u.file, line: u.line, col: u.col, symbol: null, chain: chain.join(' -> ') }],
      callPaths: [chain],
      calledSymbols: [],
      nodeModulesHops: 0,
      reason: `Imported parent package "${startPkgName}" depends on "${targetPkgName}" via lockfile`
    };
  }

  // BFS across installed packages up to MAX_NODE_MODULES_HOPS
  const queue = [];
  for (const u of startUsages) {
    const pkgDir = findInstalledPackageDir(projectPath, startPkgName, path.dirname(path.join(projectPath, u.file)));
    const entryChain = [...(u.entryPath || [u.file]), `${startPkgName}${u.subpath ? `/${u.subpath}` : ''}`];
    queue.push({
      pkgName: startPkgName,
      subpath: u.subpath || null,
      pkgDir,
      callerFile: u.file,
      callerLine: u.line,
      callerCol: u.col,
      chain: entryChain,
      depth: 1
    });
  }

  let sawMissingNodeModules = false;
  let sawDynamicInNodeModules = false;
  let totalHops = 0;
  const targetHits = [];
  const visitedState = new Set();

  for (let head = 0; head < queue.length; head++) {
    const step = queue[head];
    const stateKey = `${step.pkgName}::${step.subpath || ''}::${step.depth}`;
    if (visitedState.has(stateKey)) continue;
    visitedState.add(stateKey);

    if (!step.pkgDir) {
      sawMissingNodeModules = true;
      continue;
    }

    const pkgInspection = inspectInstalledPackage(step.pkgDir, step.subpath, pkgCache);
    totalHops += pkgInspection.hopsScanned;
    if (!pkgInspection.complete) sawDynamicInNodeModules = true;

    const directTargetHits = pkgInspection.externalUsages.get(targetPkgName);
    if (directTargetHits && directTargetHits.length > 0) {
      for (const hit of directTargetHits) {
        targetHits.push({
          ...hit,
          entryPath: [...step.chain, `${step.pkgName}/${hit.file}`],
          originFile: step.callerFile,
          originLine: step.callerLine,
          originCol: step.callerCol
        });
      }
      continue;
    }

    if (step.depth >= MAX_NODE_MODULES_HOPS) {
      sawDynamicInNodeModules = true;
      continue;
    }

    // Follow lockfile-known intermediate hop packages imported by this package
    const viaIdx = viaChainPkgNames.indexOf(step.pkgName);
    const candidates = viaIdx >= 0 && viaIdx + 1 < viaChainPkgNames.length
      ? [viaChainPkgNames[viaIdx + 1]]
      : Array.from(pkgInspection.externalUsages.keys());

    for (const nextPkg of candidates) {
      if (nextPkg === targetPkgName) continue;
      const nextUsages = pkgInspection.externalUsages.get(nextPkg);
      if (!nextUsages || nextUsages.length === 0) continue;
      for (const nu of nextUsages) {
        const nextDir = findInstalledPackageDir(projectPath, nextPkg, step.pkgDir);
        queue.push({
          pkgName: nextPkg,
          subpath: nu.subpath || null,
          pkgDir: nextDir,
          callerFile: step.callerFile,
          callerLine: step.callerLine,
          callerCol: step.callerCol,
          chain: [...step.chain, `${nextPkg}${nu.subpath ? `/${nu.subpath}` : ''}`],
          depth: step.depth + 1
        });
      }
    }
  }

  if (targetHits.length > 0) {
    const evalRes = evaluateUsagesAgainstSpec(targetHits, spec);
    if (spec.symbols.length > 0 && evalRes.calledSymbols.length > 0) {
      return {
        reachable: true,
        definiteNotReached: false,
        status: REACHABILITY_STATUS.FUNCTION_REACHABLE,
        evidence: evalRes.evidence,
        callPaths: evalRes.callPaths,
        calledSymbols: evalRes.calledSymbols,
        nodeModulesHops: totalHops,
        reason: `Transitively calls ${targetPkgName}.${evalRes.calledSymbols.join(', ')} through imported dependency "${startPkgName}"`
      };
    }
    if (spec.exhaustivelyScoped && spec.symbols.length > 0 && !evalRes.hasWildcardOrDefault && !sawDynamicInNodeModules && evalRes.accessedAll.length > 0) {
      return {
        reachable: false,
        definiteNotReached: true,
        status: REACHABILITY_STATUS.FUNCTION_NOT_REACHED,
        evidence: evalRes.evidence,
        callPaths: evalRes.callPaths,
        calledSymbols: [],
        accessedSymbols: evalRes.accessedAll,
        nodeModulesHops: totalHops,
        reason: `Transitive parent "${startPkgName}" imports only non-vulnerable symbol(s) [${evalRes.accessedAll.join(', ')}] from "${targetPkgName}"`
      };
    }
    return {
      reachable: true,
      definiteNotReached: false,
      status: REACHABILITY_STATUS.PACKAGE_REACHABLE,
      evidence: evalRes.evidence,
      callPaths: evalRes.callPaths,
      calledSymbols: evalRes.calledSymbols,
      nodeModulesHops: totalHops,
      reason: `Imported dependency "${startPkgName}" loads transitive package "${targetPkgName}"`
    };
  }

  if (sawMissingNodeModules || sawDynamicInNodeModules) {
    const u = startUsages[0];
    const chain = [...(u.entryPath || [u.file]), ...viaChainPkgNames];
    return {
      reachable: true,
      definiteNotReached: false,
      status: REACHABILITY_STATUS.PACKAGE_REACHABLE,
      evidence: [{ file: u.file, line: u.line, col: u.col, symbol: null, chain: chain.join(' -> ') }],
      callPaths: [chain],
      calledSymbols: [],
      nodeModulesHops: totalHops,
      reason: sawMissingNodeModules
        ? `Imported dependency "${startPkgName}" pulls in "${targetPkgName}" via lockfile (node_modules unavailable to exclude call paths)`
        : `Imported dependency "${startPkgName}" uses dynamic or truncated imports before "${targetPkgName}"`
    };
  }

  return {
    reachable: false,
    definiteNotReached: true,
    status: REACHABILITY_STATUS.NOT_IMPORTED,
    evidence: [],
    callPaths: [],
    calledSymbols: [],
    nodeModulesHops: totalHops,
    reason: `Imported entry paths of "${startPkgName}" do not load transitive package "${targetPkgName}"`
  };
}

function analyzeTargetReachability({
  packageName,
  version = null,
  advisoryIds = [],
  vulnerableSymbols = [],
  vulnerablePaths = [],
  explicitSymbols = null,
  sourceGraph,
  graph = null,
  production = false,
  inspectNodeModules = true,
  pkgCache = new Map()
}) {
  const spec = resolveAdvisorySymbolSpec({
    packageName,
    advisoryIds,
    vulnerableSymbols,
    vulnerablePaths,
    explicitSymbols
  });

  if (!sourceGraph || sourceGraph.stats.filesScanned === 0) {
    return {
      status: REACHABILITY_STATUS.UNKNOWN,
      reachable: null,
      confidence: 'low',
      scope: 'unknown',
      reason: 'No JS/TS source files found to construct an import graph',
      vulnerableSymbols: spec.symbols,
      calledSymbols: [],
      importedIn: [],
      callPaths: [],
      evidence: [],
      nodeModulesHops: 0
    };
  }

  const allDirectUsages = sourceGraph.usagesByPackage.get(packageName) || [];
  const runtimeUsages = allDirectUsages.filter(u => u.reachableFromEntry && (!production || !u.isTest));
  const testOnlyUsages = allDirectUsages.filter(u => u.isTest && !runtimeUsages.includes(u));
  const deadCodeUsages = allDirectUsages.filter(u => !u.reachableFromEntry && !u.isTest);

  const covComplete = Boolean(sourceGraph.coverageComplete !== false && !sourceGraph.incomplete && !sourceGraph.parserUnavailable && (!graph || !graph.incomplete));

  // Use entry-reachable usages when available; fall back cleanly if only test/all usages exist
  const activeDirectUsages = runtimeUsages.length > 0
    ? runtimeUsages
    : (!production && testOnlyUsages.length > 0 ? testOnlyUsages : []);

  if (activeDirectUsages.length > 0) {
    const scope = runtimeUsages.length > 0 ? (runtimeUsages.some(u => !u.isTest) ? 'runtime' : 'test-only') : 'test-only';
    const evalRes = evaluateUsagesAgainstSpec(activeDirectUsages, spec);

    if (spec.symbols.length > 0 && evalRes.calledSymbols.length > 0) {
      return {
        status: REACHABILITY_STATUS.FUNCTION_REACHABLE,
        reachable: true,
        confidence: 'high',
        scope,
        coverageComplete: covComplete,
        reason: `Vulnerable symbol(s) [${evalRes.calledSymbols.join(', ')}] referenced from ${scope === 'test-only' ? 'test source' : 'live entrypoints'}`,
        vulnerableSymbols: spec.symbols,
        calledSymbols: evalRes.calledSymbols,
        importedIn: evalRes.importedIn,
        callPaths: evalRes.callPaths,
        evidence: evalRes.evidence,
        nodeModulesHops: 0
      };
    }

    const canProveFunctionSafe = spec.exhaustivelyScoped
      && spec.symbols.length > 0
      && !evalRes.hasWildcardOrDefault
      && evalRes.accessedAll.length > 0;

    if (canProveFunctionSafe) {
      const safeNonVuln = evalRes.accessedAll.filter(s => !spec.symbols.includes(s));
      return {
        status: REACHABILITY_STATUS.FUNCTION_NOT_REACHED,
        reachable: false,
        confidence: covComplete ? 'high' : 'low',
        scope,
        coverageComplete: covComplete,
        reason: safeNonVuln.length > 0
          ? `Only non-vulnerable export(s) [${safeNonVuln.join(', ')}] referenced; vulnerable [${spec.symbols.join(', ')}] never invoked`
          : `Vulnerable export(s) [${spec.symbols.join(', ')}] never invoked in reachable code`,
        vulnerableSymbols: spec.symbols,
        calledSymbols: [],
        accessedSymbols: evalRes.accessedAll,
        importedIn: evalRes.importedIn,
        callPaths: [],
        evidence: evalRes.evidence,
        nodeModulesHops: 0
      };
    }

    return {
      status: REACHABILITY_STATUS.PACKAGE_REACHABLE,
      reachable: true,
      confidence: spec.symbols.length > 0 ? 'medium' : 'high',
      scope,
      coverageComplete: covComplete,
      reason: spec.symbols.length > 0 && !spec.exhaustivelyScoped
        ? `Package "${packageName}" is imported and advisory symbol scope is non-exhaustive`
        : `Package "${packageName}" is imported from ${scope === 'test-only' ? 'test files' : 'live application entrypoints'}`,
      vulnerableSymbols: spec.symbols,
      calledSymbols: evalRes.calledSymbols,
      importedIn: evalRes.importedIn,
      callPaths: evalRes.callPaths,
      evidence: evalRes.evidence,
      nodeModulesHops: 0
    };
  }

  // Check transitive lockfile paths if graph is complete
  const usableGraph = !!(graph && !graph.incomplete && graph.nodes instanceof Map);
  if (usableGraph) {
    const matchedNodes = [];
    if (version && version !== 'unknown') {
      const exact = graph.nodes.get(`${packageName}@${version}`);
      if (exact) matchedNodes.push(exact);
    }
    if (matchedNodes.length === 0) {
      for (const node of graph.nodes.values()) {
        if (node.name === packageName) matchedNodes.push(node);
      }
    }

    const candidateRoots = [];
    for (const node of matchedNodes) {
      const paths = findPaths(graph.edges || [], node.id);
      for (const p of paths) {
        const cleanChain = p.slice(1).map(stripNodeVersion);
        if (cleanChain.length < 2) continue;
        const firstHop = cleanChain[0];
        const parentUsages = (sourceGraph.usagesByPackage.get(firstHop) || [])
          .filter(u => u.reachableFromEntry && (!production || !u.isTest));
        if (parentUsages.length > 0) {
          candidateRoots.push({ firstHop, parentUsages, cleanChain });
        }
      }
    }

    if (candidateRoots.length > 0) {
      let bestOutcome = null;
      let totalHops = 0;

      for (const cand of candidateRoots) {
        const outcome = traceThroughInstalledDependencies({
          projectPath: sourceGraph.projectPath,
          startUsages: cand.parentUsages,
          startPkgName: cand.firstHop,
          targetPkgName: packageName,
          viaChainPkgNames: cand.cleanChain,
          spec,
          pkgCache,
          inspectNodeModules
        });
        totalHops += outcome.nodeModulesHops || 0;
        if (outcome.status === REACHABILITY_STATUS.FUNCTION_REACHABLE) {
          bestOutcome = outcome;
          break;
        }
        if (!bestOutcome || (outcome.reachable === true && bestOutcome.reachable !== true)) {
          bestOutcome = outcome;
        }
      }

      if (bestOutcome) {
        return {
          status: bestOutcome.status,
          reachable: bestOutcome.reachable,
          confidence: bestOutcome.status === REACHABILITY_STATUS.FUNCTION_REACHABLE ? 'high' : 'medium',
          scope: 'runtime',
          coverageComplete: covComplete,
          reason: bestOutcome.reason,
          vulnerableSymbols: spec.symbols,
          calledSymbols: bestOutcome.calledSymbols || [],
          ...(bestOutcome.accessedSymbols ? { accessedSymbols: bestOutcome.accessedSymbols } : {}),
          importedIn: [],
          callPaths: bestOutcome.callPaths || [],
          evidence: bestOutcome.evidence || [],
          nodeModulesHops: totalHops
        };
      }
    }
  }

  // If dynamic imports exist anywhere in live code, or source/lockfile graph coverage
  // is incomplete (parse errors, unresolved local imports, missing entry points, parser unavailable),
  // stay conservative instead of claiming guaranteed non-reachability.
  const liveDynamic = sourceGraph.dynamicImportFiles.filter(f => sourceGraph.files.get(f)?.reachableFromEntry);
  if (liveDynamic.length > 0 || (graph && graph.incomplete) || sourceGraph.incomplete || sourceGraph.parserUnavailable) {
    return {
      status: REACHABILITY_STATUS.UNKNOWN,
      reachable: null,
      confidence: 'low',
      scope: 'unknown',
      coverageComplete: false,
      reason: sourceGraph.incompleteReason || (liveDynamic.length > 0
        ? `Dynamic require()/import() in ${liveDynamic[0]} prevents static exclusion of "${packageName}"`
        : 'Incomplete lockfile graph prevents ruling out transitive import paths'),
      vulnerableSymbols: spec.symbols,
      calledSymbols: [],
      importedIn: [],
      callPaths: [],
      evidence: [],
      nodeModulesHops: 0
    };
  }

  const scopeNote = production && testOnlyUsages.length > 0
    ? 'test-only'
    : (deadCodeUsages.length > 0 ? 'dead-code' : 'none');

  const reason = scopeNote === 'test-only'
    ? `Only referenced in test files (${testOnlyUsages[0].file}); never reached from production entrypoints`
    : (scopeNote === 'dead-code'
      ? `Only imported in unreachable dead file (${deadCodeUsages[0].file}); never reached from entrypoints`
      : `Package "${packageName}" is never imported or loaded along any live source or lockfile path`);

  return {
    status: REACHABILITY_STATUS.NOT_IMPORTED,
    reachable: false,
    confidence: 'high',
    scope: scopeNote,
    coverageComplete: Boolean(sourceGraph.coverageComplete !== false && (!graph || !graph.incomplete)),
    reason,
    vulnerableSymbols: spec.symbols,
    calledSymbols: [],
    importedIn: [],
    callPaths: [],
    evidence: [],
    nodeModulesHops: 0
  };
}

/**
 * Enriches security/all issues with `issue.metadata.reachability` and returns
 * a compact summary object for metadata/reporting.
 */
function enrichIssuesWithReachability(issues, {
  projectPath,
  graph = null,
  packageJson = {},
  production = false,
  inspectNodeModules = true,
  useCache = true,
  astCache = null,
  sourceGraph = null
} = {}) {
  const sg = sourceGraph || buildSourceImportGraph(projectPath, { packageJson, production, useCache, astCache });
  const pkgCache = new Map();

  let vulnerabilitiesAnalyzed = 0;
  let reachableCount = 0;
  let functionReachableCount = 0;
  let unreachableCount = 0;
  let unknownCount = 0;

  if (Array.isArray(issues)) {
    for (const issue of issues) {
      if (!issue || issue.type !== 'security') continue;
      if (issue.metadata?.kind === 'container' || issue.metadata?.kind === 'ecosystem') continue;
      // Malicious preinstall / registry metadata rules without code import dependency
      const skipCodeReachability = new Set(['typosquat', 'suspicious-script', 'hallucinated-package', 'dependency-confusion', 'unpinned-source', 'provenance-downgrade', 'provenance-mismatch']);
      if (skipCodeReachability.has(issue.ruleId)) continue;

      vulnerabilitiesAnalyzed++;
      const reach = analyzeTargetReachability({
        packageName: issue.name,
        version: issue.version,
        advisoryIds: issue.advisoryIds || (issue.metadata?.cve ? [issue.metadata.cve] : []),
        vulnerableSymbols: issue.metadata?.vulnerableSymbols || [],
        vulnerablePaths: issue.metadata?.vulnerablePaths || [],
        sourceGraph: sg,
        graph,
        production,
        inspectNodeModules,
        pkgCache
      });

      issue.metadata = {
        ...(issue.metadata || {}),
        reachability: reach
      };

      if (reach.status === REACHABILITY_STATUS.FUNCTION_REACHABLE) functionReachableCount++;
      if (reach.reachable === true) reachableCount++;
      else if (reach.reachable === false) unreachableCount++;
      else unknownCount++;
    }
  }

  const sgIncomplete = Boolean(sg.incomplete || sg.parserUnavailable || (graph && graph.incomplete));
  const sgIncompleteReason = sg.incompleteReason || (graph?.incomplete ? graph.incompleteReason : null);
  return {
    enabled: true,
    incomplete: sgIncomplete,
    incompleteReason: sgIncompleteReason,
    coverageComplete: !sgIncomplete && sg.coverageComplete !== false,
    filesScanned: sg.stats.filesScanned,
    entryFiles: sg.stats.entryFiles,
    sourceEdges: sg.stats.sourceEdges,
    dynamicImportFiles: sg.stats.dynamicImportFiles,
    parseErrorFiles: sg.stats.parseErrorFiles || 0,
    unresolvedLocalImports: sg.stats.unresolvedLocalImports || 0,
    missingEntryPoints: sg.stats.missingEntryPoints || 0,
    vulnerabilitiesAnalyzed,
    reachableCount,
    functionReachableCount,
    unreachableCount,
    unknownCount,
    astCache: sg.astCache || sg.stats?.astCache || null,
    sourceGraph: sg
  };
}

/**
 * Standalone reachability analysis API (`devcompass reachability`, MCP tool, SDK).
 */
async function analyzeReachability(projectPath = process.cwd(), options = {}) {
  const startMs = Date.now();
  const root = path.resolve(projectPath);
  const {
    targetPackage = null,
    symbols = null,
    offline = false,
    production = false,
    inspectNodeModules = true,
    failOnReachable = false,
    failOnIncomplete = false,
    useCache = true,
    packageJson: providedPkg = null,
    graph: providedGraph = null
  } = options;

  let pkg = providedPkg;
  if (!pkg) {
    const pkgPath = path.join(root, 'package.json');
    if (!fs.existsSync(pkgPath)) {
      throw new Error(`No package.json found in ${root}`);
    }
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  }

  const graph = providedGraph || await loadDependencyGraph(root).catch(() => null);
  const sourceGraph = buildSourceImportGraph(root, { packageJson: pkg, production, useCache });
  const pkgCache = new Map();
  const explicitSymbols = Array.isArray(symbols)
    ? symbols
    : (typeof symbols === 'string' && symbols.trim() ? symbols.split(',').map(s => s.trim()).filter(Boolean) : null);

  let incomplete = Boolean(graph?.incomplete || sourceGraph?.incomplete || sourceGraph?.parserUnavailable);
  let incompleteReason = sourceGraph?.incompleteReason || (graph?.incomplete ? graph.incompleteReason : null);
  const findings = [];

  if (targetPackage) {
    const result = analyzeTargetReachability({
      packageName: targetPackage,
      explicitSymbols,
      sourceGraph,
      graph,
      production,
      inspectNodeModules,
      pkgCache
    });
    findings.push({
      package: targetPackage,
      version: findPrimaryVersion(graph, pkg, targetPackage),
      advisoryIds: [],
      ...result
    });
  } else if (!offline) {
    const vulnerabilityChecker = require('../cve/vulnerability-checker');
    const cveRes = await vulnerabilityChecker.checkProject(root, pkg, { graph, useCache });
    if (cveRes.incomplete) {
      incomplete = true;
      incompleteReason = incompleteReason || cveRes.error || 'OSV vulnerability lookup incomplete';
    }
    const grouped = new Map();
    for (const v of cveRes.vulnerabilities || []) {
      const name = v.package || v.name;
      const ver = v.packageVersion || v.version || 'unknown';
      const key = `${name}@${ver}`;
      if (!grouped.has(key)) {
        grouped.set(key, {
          package: name,
          version: ver,
          advisoryIds: new Set(),
          vulnerableSymbols: new Set(),
          vulnerablePaths: new Set(),
          severity: v.severity || 'MEDIUM',
          summary: v.summary || 'Known vulnerability'
        });
      }
      const g = grouped.get(key);
      if (v.id) g.advisoryIds.add(v.id);
      (v.vulnerableImports?.symbols || []).forEach(s => g.vulnerableSymbols.add(s));
      (v.vulnerableImports?.paths || []).forEach(p => g.vulnerablePaths.add(p));
    }

    for (const item of grouped.values()) {
      const reach = analyzeTargetReachability({
        packageName: item.package,
        version: item.version,
        advisoryIds: Array.from(item.advisoryIds),
        vulnerableSymbols: Array.from(item.vulnerableSymbols),
        vulnerablePaths: Array.from(item.vulnerablePaths),
        explicitSymbols,
        sourceGraph,
        graph,
        production,
        inspectNodeModules,
        pkgCache
      });
      findings.push({
        package: item.package,
        version: item.version,
        severity: item.severity,
        summary: item.summary,
        advisoryIds: Array.from(item.advisoryIds),
        ...reach
      });
    }
  } else {
    // Offline whole-project reachability summary across declared + lockfile deps
    const candidates = new Map();
    if (graph && !graph.incomplete && graph.nodes instanceof Map) {
      for (const node of graph.nodes.values()) {
        if (!candidates.has(node.name)) candidates.set(node.name, node.version);
      }
    } else {
      Object.entries({ ...(pkg.dependencies || {}), ...(production ? {} : (pkg.devDependencies || {})) })
        .forEach(([name, ver]) => candidates.set(name, String(ver)));
    }
    for (const [name, version] of candidates.entries()) {
      const reach = analyzeTargetReachability({
        packageName: name,
        version,
        explicitSymbols,
        sourceGraph,
        graph,
        production,
        inspectNodeModules,
        pkgCache
      });
      findings.push({ package: name, version, advisoryIds: [], ...reach });
    }
  }

  const summary = {
    total: findings.length,
    functionReachable: findings.filter(f => f.status === REACHABILITY_STATUS.FUNCTION_REACHABLE).length,
    packageReachable: findings.filter(f => f.status === REACHABILITY_STATUS.PACKAGE_REACHABLE).length,
    reachable: findings.filter(f => f.reachable === true).length,
    functionNotReached: findings.filter(f => f.status === REACHABILITY_STATUS.FUNCTION_NOT_REACHED).length,
    notImported: findings.filter(f => f.status === REACHABILITY_STATUS.NOT_IMPORTED).length,
    unknown: findings.filter(f => f.reachable === null).length
  };

  let exitCode = 0;
  if (failOnReachable && summary.reachable > 0) exitCode = 1;
  else if (failOnIncomplete && incomplete) exitCode = 2;

  return {
    projectPath: root,
    projectName: pkg.name || path.basename(root),
    projectVersion: pkg.version || '1.0.0',
    mode: targetPackage ? 'target-package' : (offline ? 'offline-dependencies' : 'cve-reachability'),
    incomplete,
    incompleteReason,
    durationMs: Date.now() - startMs,
    stats: sourceGraph.stats,
    summary,
    findings,
    exitCode
  };
}

function findPrimaryVersion(graph, pkg, name) {
  if (graph && !graph.incomplete && graph.nodes instanceof Map) {
    for (const node of graph.nodes.values()) {
      if (node.name === name) return node.version;
    }
  }
  return pkg?.dependencies?.[name] || pkg?.devDependencies?.[name] || pkg?.optionalDependencies?.[name] || 'unknown';
}

module.exports = {
  REACHABILITY_STATUS,
  inspectInstalledPackage,
  findInstalledPackageDir,
  analyzeTargetReachability,
  enrichIssuesWithReachability,
  analyzeReachability
};

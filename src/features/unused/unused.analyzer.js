// src/features/unused/unused.analyzer.js
//
// Orchestrates Complete Unused Code Analysis (v5.3.0) across JS/TS/JSX/TSX
// projects and workspaces using Knip (cross-module reachability for files,
// exports, TypeScript types, enum members, duplicate exports, unlisted deps,
// unresolved imports, unused dependencies) combined with `oxc-parser` AST
// analysis (unexported dead helper functions/classes + zero-subprocess fallback).

const fs = require('fs');
const path = require('path');
const { loadWorkspacePackages, mergeRootAndWorkspaceDeps } = require('../../core/graph/workspaces');
const { createIssue } = require('../../core/models/issue.model');
const { fallbackUnusedCheck } = require('../analyze/collectors/unused-deps.collector');
const { loadKnipConfigData, shouldSkipPackage, runKnipAnalysis } = require('./knip.runner');
const { TEST_FILE_RE, scanAstUnusedCode } = require('./ast-code.scanner');
const logger = require('../../shared/utils/logger').default;

const ALL_UNUSED_CATEGORIES = [
  'files',
  'exports',
  'functions',
  'types',
  'dependencies',
  'unlisted',
  'unresolved',
  'enumMembers',
  'duplicates'
];

const CATEGORY_ALIASES = {
  file: 'files',
  export: 'exports',
  fn: 'functions',
  function: 'functions',
  type: 'types',
  dep: 'dependencies',
  deps: 'dependencies',
  dependency: 'dependencies',
  unlisted: 'unlisted',
  unresolved: 'unresolved',
  enum: 'enumMembers',
  enummember: 'enumMembers',
  enummembers: 'enumMembers',
  dup: 'duplicates',
  duplicate: 'duplicates'
};

function parseSelectedTypes(typeOpt) {
  if (!typeOpt || typeOpt === 'all') return new Set(ALL_UNUSED_CATEGORIES);
  const rawList = Array.isArray(typeOpt)
    ? typeOpt
    : String(typeOpt).split(',').map(s => s.trim()).filter(Boolean);
  if (rawList.length === 0 || rawList.includes('all')) return new Set(ALL_UNUSED_CATEGORIES);

  const selected = new Set();
  for (const item of rawList) {
    const key = CATEGORY_ALIASES[item.toLowerCase()] || item;
    if (!ALL_UNUSED_CATEGORIES.includes(key)) {
      throw new Error(`Invalid --type value "${item}" (valid: all, ${ALL_UNUSED_CATEGORIES.join(', ')})`);
    }
    selected.add(key);
  }
  return selected;
}

function buildLocationId(ruleId, file, symbol) {
  const cleanFile = (file || 'unknown').replace(/\\/g, '/');
  return symbol ? `${ruleId}:${cleanFile}#${symbol}` : `${ruleId}:${cleanFile}`;
}

function toUnusedIssues(report) {
  const issues = [];
  const isFallback = report.engine === 'oxc-fallback';

  for (const item of report.files || []) {
    issues.push(createIssue({
      id: buildLocationId('unused-file', item.file),
      ruleId: 'unused-file',
      name: item.file,
      version: 'local',
      type: 'unused',
      severity: 'LOW',
      confidence: isFallback ? 'low' : 'medium',
      score: 2,
      message: `Unused file (${item.file}) is not imported from any project entrypoint`,
      risk: 'Dead source file adds maintenance and audit surface',
      fix: `Remove ${item.file} or export/import it from an active entrypoint`,
      safeFix: false,
      source: 'UnusedCode',
      metadata: {
        signalType: 'unused-file',
        kind: 'file',
        file: item.file,
        line: 1,
        col: 1,
        heuristic: true,
        ...(isFallback ? { fallbackHeuristic: true } : {})
      }
    }));
  }

  for (const item of report.exports || []) {
    const location = item.line ? `${item.file}:${item.line}` : item.file;
    issues.push(createIssue({
      id: buildLocationId('unused-export', item.file, item.name),
      ruleId: 'unused-export',
      name: `${item.file}#${item.name}`,
      version: 'local',
      type: 'unused',
      severity: 'LOW',
      confidence: isFallback ? 'low' : 'medium',
      score: 2,
      message: `Unused export "${item.name}" at ${location}`,
      risk: 'Dead export increases bundle size and obscures public API surface',
      fix: `Remove export keyword or delete unused symbol "${item.name}" in ${item.file}`,
      safeFix: false,
      source: 'UnusedCode',
      metadata: {
        signalType: 'unused-export',
        kind: 'export',
        symbol: item.name,
        file: item.file,
        line: item.line || 1,
        col: item.col || 1,
        heuristic: true,
        ...(isFallback ? { fallbackHeuristic: true } : {})
      }
    }));
  }

  for (const item of report.functions || []) {
    const location = item.line ? `${item.file}:${item.line}` : item.file;
    issues.push(createIssue({
      id: buildLocationId('unused-function', item.file, item.name),
      ruleId: 'unused-function',
      name: `${item.file}#${item.name}`,
      version: 'local',
      type: 'unused',
      severity: 'LOW',
      confidence: 'medium',
      score: 2,
      message: `Unused unexported ${item.kind || 'function'} "${item.name}" at ${location}`,
      risk: 'Unreferenced private helper adds dead code complexity',
      fix: `Remove dead ${item.kind || 'function'} "${item.name}" or invoke/export it in ${item.file}`,
      safeFix: false,
      source: 'UnusedCode',
      metadata: {
        signalType: 'unused-function',
        kind: item.kind || 'function',
        symbol: item.name,
        file: item.file,
        line: item.line || 1,
        col: item.col || 1,
        heuristic: true
      }
    }));
  }

  for (const item of report.types || []) {
    const location = item.line ? `${item.file}:${item.line}` : item.file;
    issues.push(createIssue({
      id: buildLocationId('unused-type', item.file, item.name),
      ruleId: 'unused-type',
      name: `${item.file}#${item.name}`,
      version: 'local',
      type: 'unused',
      severity: 'LOW',
      confidence: isFallback ? 'low' : 'medium',
      score: 1,
      message: `Unused exported TypeScript ${item.kind || 'type'} "${item.name}" at ${location}`,
      risk: 'Dead type definition clutters module signatures',
      fix: `Remove or unexport TypeScript type "${item.name}" in ${item.file}`,
      safeFix: false,
      source: 'UnusedCode',
      metadata: {
        signalType: 'unused-type',
        kind: item.kind || 'type',
        symbol: item.name,
        file: item.file,
        line: item.line || 1,
        col: item.col || 1,
        heuristic: true,
        ...(isFallback ? { fallbackHeuristic: true } : {})
      }
    }));
  }

  for (const item of report.dependencies || []) {
    issues.push(createIssue({
      id: `unused:${item.name}@unknown`,
      ruleId: 'unused',
      name: item.name,
      version: null,
      type: 'unused',
      severity: 'LOW',
      confidence: 'low',
      score: 2,
      message: isFallback ? 'Unused dependency (heuristic fallback scan)' : 'Unused dependency',
      risk: 'Package is declared in package.json but not imported',
      fix: isFallback ? 'Verify framework or dynamic imports before removing' : 'Remove package',
      safeFix: false,
      source: 'Unused',
      metadata: {
        kind: 'dependency',
        dev: Boolean(item.dev),
        file: item.file || 'package.json',
        line: item.line || null,
        col: item.col || null,
        heuristic: true,
        ...(isFallback ? { fallbackHeuristic: true } : {})
      }
    }));
  }

  for (const item of report.unlisted || []) {
    const location = item.line ? `${item.file}:${item.line}` : item.file;
    issues.push(createIssue({
      id: buildLocationId('unlisted-dependency', item.file, item.name),
      ruleId: 'unlisted-dependency',
      name: item.name,
      version: 'unknown',
      type: 'unused',
      severity: 'MEDIUM',
      confidence: 'high',
      score: 5,
      message: `Unlisted dependency "${item.name}" imported in ${location} but omitted from package.json`,
      risk: 'Relies on accidental transitive/hoisted resolution and fails in strict installs (pnpm/Yarn Berry)',
      fix: `Add "${item.name}" to dependencies or devDependencies in package.json`,
      safeFix: false,
      source: 'UnusedCode',
      metadata: {
        signalType: 'unlisted-dependency',
        kind: 'unlisted',
        dependency: item.name,
        file: item.file,
        line: item.line || 1,
        col: item.col || 1
      }
    }));
  }

  for (const item of report.unresolved || []) {
    const location = item.line ? `${item.file}:${item.line}` : item.file;
    issues.push(createIssue({
      id: buildLocationId('unresolved-import', item.file, item.specifier),
      ruleId: 'unresolved-import',
      name: item.specifier,
      version: 'local',
      type: 'unused',
      severity: 'MEDIUM',
      confidence: 'high',
      score: 5,
      message: `Unresolved import "${item.specifier}" at ${location}`,
      risk: 'Broken import path causes runtime module-not-found errors or build failures',
      fix: `Fix import path "${item.specifier}" or restore the target module`,
      safeFix: false,
      source: 'UnusedCode',
      metadata: {
        signalType: 'unresolved-import',
        kind: 'unresolved',
        specifier: item.specifier,
        file: item.file,
        line: item.line || 1,
        col: item.col || 1
      }
    }));
  }

  for (const item of report.enumMembers || []) {
    const location = item.line ? `${item.file}:${item.line}` : item.file;
    issues.push(createIssue({
      id: buildLocationId('unused-enum-member', item.file, item.name),
      ruleId: 'unused-enum-member',
      name: `${item.file}#${item.name}`,
      version: 'local',
      type: 'unused',
      severity: 'LOW',
      confidence: 'medium',
      score: 1,
      message: `Unused enum member "${item.name}" at ${location}`,
      risk: 'Dead enum member in exported TypeScript enum',
      fix: `Remove unused enum member "${item.name}" in ${item.file}`,
      safeFix: false,
      source: 'UnusedCode',
      metadata: {
        signalType: 'unused-enum-member',
        kind: 'enumMember',
        symbol: item.name,
        file: item.file,
        line: item.line || 1,
        col: item.col || 1,
        heuristic: true
      }
    }));
  }

  for (const item of report.duplicates || []) {
    const location = item.line ? `${item.file}:${item.line}` : item.file;
    issues.push(createIssue({
      id: buildLocationId('duplicate-export', item.file, item.name),
      ruleId: 'duplicate-export',
      name: `${item.file}#${item.name}`,
      version: 'local',
      type: 'unused',
      severity: 'LOW',
      confidence: 'medium',
      score: 1,
      message: `Duplicate export "${item.name}" at ${location}`,
      risk: 'Redundant alias exports the same underlying binding multiple times',
      fix: `Consolidate duplicate exports (${item.name}) in ${item.file}`,
      safeFix: false,
      source: 'UnusedCode',
      metadata: {
        signalType: 'duplicate-export',
        kind: 'duplicate',
        symbol: item.name,
        file: item.file,
        line: item.line || 1,
        col: item.col || 1,
        heuristic: true
      }
    }));
  }

  return issues;
}

async function analyzeUnusedCode(projectPath = process.cwd(), options = {}) {
  const start = Date.now();
  const root = path.resolve(projectPath);
  const {
    types = 'all',
    production = false,
    includeEntryExports = false,
    ignoreTests = false,
    noGitignore = false,
    workspace = null,
    useKnip = true,
    includeAst = true,
    failOnUnused = false,
    maxUnused = null,
    strict = false,
    failOnIncomplete = false,
    useCache = true,
    astCache = null,
    runKnip = runKnipAnalysis
  } = options;

  const selectedTypes = parseSelectedTypes(types);

  const packageJsonPath = path.join(root, 'package.json');
  if (!fs.existsSync(packageJsonPath)) {
    throw new Error('No package.json found in project directory');
  }

  const rootPackageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
  const workspacePackages = loadWorkspacePackages(root, rootPackageJson);
  const effectivePackageJson = mergeRootAndWorkspaceDeps(rootPackageJson, workspacePackages);

  const declaredDeps = {
    ...(effectivePackageJson.dependencies || {}),
    ...(effectivePackageJson.devDependencies || {})
  };
  const defaults = loadKnipConfigData();
  const skipPackages = defaults.skipPackages || [];

  let knipResults = null;
  let incomplete = false;
  let incompleteReason = null;
  let engine = 'knip';

  if (useKnip) {
    try {
      knipResults = await runKnip(root, {
        packageJson: effectivePackageJson,
        production,
        includeEntryExports,
        noGitignore,
        workspace
      });
    } catch (error) {
      logger.debug('Knip full unused analysis failed, falling back to oxc AST scanner:', error.message);
      knipResults = null;
      incomplete = true;
      incompleteReason = `Knip engine unavailable (${error.message}); used oxc-parser AST fallback`;
    }
  }

  let astResults = null;
  if (!knipResults || includeAst) {
    try {
      astResults = scanAstUnusedCode(root, {
        packageJson: effectivePackageJson,
        production,
        includeEntryExports,
        ignoreTests,
        includeFunctions: includeAst,
        functionsOnly: Boolean(knipResults),
        useCache,
        astCache
      });
      if (astResults?.incomplete || astResults?.parserUnavailable) {
        incomplete = true;
        incompleteReason = incompleteReason || astResults.incompleteReason || 'AST unused code scan incomplete';
      }
    } catch (error) {
      logger.debug('AST unused code scan failed:', error.message);
      incomplete = true;
      incompleteReason = incompleteReason || error.message || 'AST unused code scan failed';
    }
  }

  if (knipResults) {
    engine = includeAst ? 'knip+oxc' : 'knip';
  } else {
    engine = 'oxc-fallback';
    if (!incomplete && !useKnip && !astResults?.parserUnavailable) incomplete = false;
  }

  let merged = {
    files: [],
    dependencies: [],
    unlisted: [],
    unresolved: [],
    exports: [],
    types: [],
    enumMembers: [],
    duplicates: [],
    functions: []
  };

  if (knipResults) {
    merged = {
      ...knipResults,
      functions: astResults?.functions || []
    };
  } else {
    let fallbackDeps = [];
    try {
      const names = await fallbackUnusedCheck(root, declaredDeps);
      fallbackDeps = names
        .filter(name => !shouldSkipPackage(name, skipPackages))
        .map(name => ({
          name,
          file: 'package.json',
          line: null,
          col: null,
          dev: Boolean((effectivePackageJson.devDependencies || {})[name] && !(effectivePackageJson.dependencies || {})[name])
        }));
    } catch (error) {
      incomplete = true;
      incompleteReason = incompleteReason || error.message;
    }

    merged = {
      files: astResults?.files || [],
      exports: astResults?.exports || [],
      types: astResults?.types || [],
      functions: astResults?.functions || [],
      unlisted: astResults?.unlisted || [],
      unresolved: astResults?.unresolved || [],
      enumMembers: [],
      duplicates: [],
      dependencies: fallbackDeps
    };
  }

  // Deduplicate: an exported function should never appear twice in exports & functions
  const exportKeys = new Set((merged.exports || []).map(e => `${e.file}:${e.name}`));
  merged.functions = (merged.functions || []).filter(fn => !exportKeys.has(`${fn.file}:${fn.name}`));

  // Optional test-file filter when scanning full repo with tests kept as entrypoints
  if (ignoreTests) {
    const keepNonTest = item => !item.file || !TEST_FILE_RE.test(item.file);
    merged.files = merged.files.filter(keepNonTest);
    merged.exports = merged.exports.filter(keepNonTest);
    merged.types = merged.types.filter(keepNonTest);
    merged.functions = merged.functions.filter(keepNonTest);
    merged.unlisted = merged.unlisted.filter(keepNonTest);
    merged.unresolved = merged.unresolved.filter(keepNonTest);
    merged.enumMembers = merged.enumMembers.filter(keepNonTest);
    merged.duplicates = merged.duplicates.filter(keepNonTest);
  }

  // Apply `--type` category filter cleanly
  const reportData = {
    files: selectedTypes.has('files') ? merged.files : [],
    exports: selectedTypes.has('exports') ? merged.exports : [],
    functions: selectedTypes.has('functions') ? merged.functions : [],
    types: selectedTypes.has('types') ? merged.types : [],
    dependencies: selectedTypes.has('dependencies') ? merged.dependencies : [],
    unlisted: selectedTypes.has('unlisted') ? merged.unlisted : [],
    unresolved: selectedTypes.has('unresolved') ? merged.unresolved : [],
    enumMembers: selectedTypes.has('enumMembers') ? merged.enumMembers : [],
    duplicates: selectedTypes.has('duplicates') ? merged.duplicates : []
  };

  const summary = {
    files: reportData.files.length,
    exports: reportData.exports.length,
    functions: reportData.functions.length,
    types: reportData.types.length,
    dependencies: reportData.dependencies.length,
    unlisted: reportData.unlisted.length,
    unresolved: reportData.unresolved.length,
    enumMembers: reportData.enumMembers.length,
    duplicates: reportData.duplicates.length
  };
  summary.total = Object.values(summary).reduce((acc, n) => acc + n, 0);

  const report = {
    projectPath: root,
    projectName: rootPackageJson.name || path.basename(root),
    projectVersion: rootPackageJson.version || '1.0.0',
    engine,
    incomplete,
    incompleteReason,
    durationMs: Date.now() - start,
    selectedTypes: Array.from(selectedTypes),
    ...(astResults?.astCache ? { astCache: astResults.astCache } : {}),
    summary,
    ...reportData
  };

  report.issues = toUnusedIssues(report);

  let exitCode = 0;
  if (incomplete && failOnIncomplete) {
    exitCode = 2;
  } else if (failOnUnused && summary.total > 0) {
    exitCode = 1;
  } else if (strict && summary.total > 0) {
    exitCode = 1;
  } else if (Number.isFinite(maxUnused) && summary.total > maxUnused) {
    exitCode = 1;
  }
  report.exitCode = exitCode;

  return report;
}

module.exports = {
  ALL_UNUSED_CATEGORIES,
  parseSelectedTypes,
  toUnusedIssues,
  analyzeUnusedCode
};

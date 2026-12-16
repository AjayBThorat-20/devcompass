// src/features/reachability/source-graph.builder.js
//
// Builds an AST-backed source import & call-site graph for a JS/TS/JSX/TSX
// project (including workspaces) using `oxc-parser` and the shared file/path
// utilities from `features/unused/ast-code.scanner.js`.

const fs = require('fs');
const path = require('path');
const { createAstProjectCache } = require('../../shared/utils/ast-cache');
const {
  TEST_FILE_RE,
  buildLineStarts,
  offsetToLineCol,
  collectPatternBindingNames,
  collectStatementBindingNames,
  getOxcParser,
  parseCodeAst,
  collectSourceFiles,
  resolveRelativeTarget,
  loadTsPathResolver,
  hasServerDirective,
  packageNameFromSpecifier,
  discoverAstEntries
} = require('../unused/ast-code.scanner');
const { loadWorkspacePackages } = require('../../core/graph/workspaces');

const EXTRA_ENTRY_RE = /^(?:src\/)?(?:routes|api|pages|app|controllers|handlers|workers|jobs)\/[^/]+$/i;

function splitPackageSpecifier(specifier) {
  const pkgName = packageNameFromSpecifier(specifier);
  if (!pkgName) return null;
  const rest = specifier.slice(pkgName.length);
  const subpath = rest.startsWith('/')
    ? rest.slice(1).replace(/\.(?:js|mjs|cjs|ts|tsx)$/i, '')
    : null;
  return { packageName: pkgName, subpath: subpath || null };
}

function collectDestructuredNames(idNode) {
  const bindings = [];
  if (!idNode || typeof idNode !== 'object') return bindings;
  if (idNode.type === 'Identifier' && idNode.name) {
    bindings.push({ imported: 'default', local: idNode.name, namespace: true });
    return bindings;
  }
  if (idNode.type === 'ObjectPattern') {
    for (const prop of idNode.properties || []) {
      if (prop.type === 'RestElement') {
        bindings.push({ imported: '*', local: prop.argument?.name || null, namespace: true });
      } else {
        const imported = prop.key?.name || prop.key?.value;
        const local = prop.value?.type === 'Identifier'
          ? prop.value.name
          : (prop.value?.type === 'AssignmentPattern' && prop.value.left?.type === 'Identifier' ? prop.value.left.name : null);
        if (imported) {
          bindings.push({ imported: String(imported), local: local || String(imported), namespace: false });
        }
      }
    }
  }
  return bindings;
}

/**
 * Extracts package/local imports, symbol bindings, and member/call references
 * from a single parsed AST without executing any project code.
 */
function analyzeSourceFileAst(fullPath, content, rootDir, workspaceByName, tsResolver = null, declaredDeps = null) {
  const parsed = parseCodeAst(fullPath, content);
  if (parsed?.parserUnavailable) {
    return { parserUnavailable: true, error: parsed.errors?.[0]?.message || 'oxc-parser unavailable' };
  }
  const hasParseErrors = !parsed || !parsed.program || (Array.isArray(parsed.errors) && parsed.errors.length > 0);
  if (hasParseErrors) {
    return {
      failedParse: true,
      errors: parsed?.errors?.map(e => e.message).filter(Boolean) || ['AST parse failed']
    };
  }

  const lineStarts = buildLineStarts(content);
  const localImports = [];
  const unresolvedLocalImports = [];
  const packageUsages = new Map(); // `${packageName}::${subpath || ''}` -> record
  let hasDynamicImport = false;
  const hasUseServer = hasServerDirective(parsed);

  // Map local identifier -> binding metadata
  // { key, imported, namespace, subpath }
  const localBindings = new Map();
  const secondaryAliases = new Map(); // alias -> { parentLocal, memberName, namespace }

  const ensurePackageUsage = (packageName, subpath, line, col, kind) => {
    const key = `${packageName}::${subpath || ''}`;
    if (!packageUsages.has(key)) {
      packageUsages.set(key, {
        packageName,
        subpath: subpath || null,
        kind,
        line,
        col,
        namedImports: new Set(),
        hasDefaultOrNamespace: false,
        wildcardAccess: false,
        accessedSymbols: new Set(),
        calls: []
      });
    }
    return packageUsages.get(key);
  };

  const registerExternalSpecifier = (specifier, line, col, kind, bindings = []) => {
    const split = splitPackageSpecifier(specifier);
    if (!split) return false;

    // Workspace internal package (root entry or subpath)? Treat as local graph edge
    if (workspaceByName.has(split.packageName)) {
      const ws = workspaceByName.get(split.packageName);
      let targetRel = ws.entryRelPath;
      if (split.subpath && ws.dir) {
        const subResolved = resolveRelativeTarget(path.join(ws.dir, 'package.json'), `./${split.subpath}`, rootDir);
        if (subResolved) targetRel = subResolved.relPath;
      }
      if (targetRel) {
        localImports.push({ relPath: targetRel, specifier, line, col });
        return true;
      }
    }

    const usage = ensurePackageUsage(split.packageName, split.subpath, line, col, kind);
    if (split.subpath) {
      // Subpath import like `lodash/template` targets leaf module symbol directly
      const leaf = split.subpath.split('/').pop();
      if (leaf && leaf !== 'index') usage.accessedSymbols.add(leaf);
    }

    if (!bindings || bindings.length === 0) {
      usage.wildcardAccess = true;
      usage.hasDefaultOrNamespace = true;
      return true;
    }

    for (const b of bindings) {
      if (b.namespace || b.imported === '*') {
        usage.hasDefaultOrNamespace = true;
        if (b.local) {
          localBindings.set(b.local, { key: `${split.packageName}::${split.subpath || ''}`, imported: b.imported || '*', namespace: true, subpath: split.subpath });
        }
      } else {
        usage.namedImports.add(b.imported);
        if (b.local) {
          localBindings.set(b.local, { key: `${split.packageName}::${split.subpath || ''}`, imported: b.imported, namespace: false, subpath: split.subpath });
        }
      }
    }
    return true;
  };

  const registerSpecifierOnly = (specifier, offset, kind, bindings = []) => {
    const { line, col } = offsetToLineCol(lineStarts, offset);
    if (specifier.startsWith('.')) {
      const resolved = resolveRelativeTarget(fullPath, specifier, rootDir);
      if (resolved) localImports.push({ relPath: resolved.relPath, specifier, line, col });
      else unresolvedLocalImports.push({ specifier, line, col });
      return;
    }
    const aliasResolved = tsResolver?.resolve ? tsResolver.resolve(specifier, declaredDeps) : null;
    if (aliasResolved) {
      localImports.push({ relPath: aliasResolved.relPath, specifier, line, col });
      return;
    }
    if (tsResolver?.matchesAliasPattern && tsResolver.matchesAliasPattern(specifier)) {
      unresolvedLocalImports.push({ specifier, line, col });
      return;
    }
    registerExternalSpecifier(specifier, line, col, kind, bindings);
  };

  // Pass 1: Extract top-level ESM static imports & re-exports cleanly
  for (const stmt of parsed.program.body || []) {
    if (stmt.type === 'ImportDeclaration' && typeof stmt.source?.value === 'string') {
      const bindings = (stmt.specifiers || []).map(spec => {
        if (spec.type === 'ImportNamespaceSpecifier') {
          return { imported: '*', local: spec.local?.name || null, namespace: true };
        }
        if (spec.type === 'ImportDefaultSpecifier') {
          return { imported: 'default', local: spec.local?.name || null, namespace: true };
        }
        return {
          imported: spec.imported?.name || spec.imported?.value || 'default',
          local: spec.local?.name || null,
          namespace: false
        };
      });
      // `import 'pkg'` side-effect import -> wildcard access
      registerSpecifierOnly(stmt.source.value, stmt.source.start, 'esm', bindings);
    } else if (stmt.type === 'ExportNamedDeclaration' && typeof stmt.source?.value === 'string') {
      const specs = (stmt.specifiers || []).map(s => ({
        imported: s.local?.name || 'default',
        local: null,
        namespace: s.local?.name === '*' || s.local?.name === 'default'
      }));
      registerSpecifierOnly(stmt.source.value, stmt.source.start, 'esm-reexport', specs);
      // Re-exporting exposes the symbol externally so record it as accessed
      const split = splitPackageSpecifier(stmt.source.value);
      if (split) {
        const usage = packageUsages.get(`${split.packageName}::${split.subpath || ''}`);
        const { line, col } = offsetToLineCol(lineStarts, stmt.start);
        if (usage) {
          for (const s of stmt.specifiers || []) {
            const sym = s.local?.name;
            if (sym) {
              usage.accessedSymbols.add(sym);
              usage.calls.push({ symbol: sym, line, col, kind: 'reexport' });
            }
          }
        }
      }
    } else if (stmt.type === 'ExportAllDeclaration' && typeof stmt.source?.value === 'string') {
      registerSpecifierOnly(stmt.source.value, stmt.source.start, 'esm-reexport', []);
    }
  }

  // Pass 2: Walk AST for CJS require(), dynamic import(), destructuring, calls & value refs
  // with block/function parameter shadowing so local `const template = ...` doesn't collide
  // with an imported binding of the same name.
  const FUNCTION_NODES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
  const FOR_LOOPS = new Set(['ForStatement', 'ForInStatement', 'ForOfStatement']);

  const recordSymbolUse = (key, symbol, offset, kind = 'call') => {
    const usage = packageUsages.get(key);
    if (!usage) return;
    const { line, col } = offsetToLineCol(lineStarts, offset);
    if (symbol) usage.accessedSymbols.add(symbol);
    usage.calls.push({ symbol: symbol || 'default', line, col, kind });
  };

  const visit = (node, parent = null, shadowed = new Set()) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const child of node) visit(child, parent, shadowed);
      return;
    }
    if (!node.type) return;

    let nextShadowed = shadowed;
    if (FUNCTION_NODES.has(node.type)) {
      nextShadowed = new Set(shadowed);
      for (const param of node.params || []) collectPatternBindingNames(param, nextShadowed);
      if (node.body?.type === 'BlockStatement') {
        collectStatementBindingNames(node.body.body, { includeVarOnly: false }, nextShadowed);
      }
    } else if (node.type === 'BlockStatement') {
      nextShadowed = new Set(shadowed);
      collectStatementBindingNames(node.body, { includeVarOnly: false }, nextShadowed);
    } else if (FOR_LOOPS.has(node.type)) {
      const loopBinding = node.init || node.left;
      if (loopBinding?.type === 'VariableDeclaration') {
        nextShadowed = new Set(shadowed);
        for (const d of loopBinding.declarations || []) collectPatternBindingNames(d.id, nextShadowed);
      }
    } else if (node.type === 'CatchClause' && node.param) {
      nextShadowed = new Set(shadowed);
      collectPatternBindingNames(node.param, nextShadowed);
    }

    // CJS: const _ = require('lodash') / const { template } = require('lodash')
    if (
      node.type === 'VariableDeclarator'
      && node.init?.type === 'CallExpression'
      && node.init.callee?.type === 'Identifier'
      && node.init.callee.name === 'require'
      && node.init.arguments?.length === 1
      && (node.init.arguments[0]?.type === 'Literal' || node.init.arguments[0]?.type === 'StringLiteral')
      && typeof node.init.arguments[0].value === 'string'
    ) {
      const bindings = collectDestructuredNames(node.id);
      registerSpecifierOnly(node.init.arguments[0].value, node.init.arguments[0].start, 'cjs', bindings);
      return;
    }

    // Bare require('pkg') or require('./mod') (including chained require('pkg').fn)
    if (
      node.type === 'CallExpression'
      && node.callee?.type === 'Identifier'
      && node.callee.name === 'require'
    ) {
      const arg = node.arguments?.[0];
      if (node.arguments?.length === 1 && (arg?.type === 'Literal' || arg?.type === 'StringLiteral') && typeof arg.value === 'string') {
        const isChainedMember = parent?.type === 'MemberExpression' && parent.object === node && !parent.computed && parent.property?.name;
        const bindings = isChainedMember ? [{ imported: parent.property.name, local: null, namespace: false }] : [];
        registerSpecifierOnly(arg.value, arg.start, 'cjs', bindings);
        if (isChainedMember) {
          const split = splitPackageSpecifier(arg.value);
          if (split) {
            recordSymbolUse(`${split.packageName}::${split.subpath || ''}`, parent.property.name, parent.property.start, 'chained-require');
          }
        }
      } else {
        hasDynamicImport = true;
      }
      return;
    }

    // Dynamic import('pkg') vs import(expr)
    if (node.type === 'ImportExpression') {
      const src = node.source;
      if ((src?.type === 'Literal' || src?.type === 'StringLiteral') && typeof src.value === 'string') {
        registerSpecifierOnly(src.value, src.start, 'dynamic', []);
      } else {
        hasDynamicImport = true;
      }
      return;
    }

    // Single-hop aliasing from an imported namespace: `const fn = _.template` or `const { merge } = _`
    if (node.type === 'VariableDeclarator' && node.init) {
      if (node.init.type === 'Identifier' && !nextShadowed.has(node.init.name) && localBindings.has(node.init.name) && node.id?.type === 'ObjectPattern') {
        const base = localBindings.get(node.init.name);
        if (base.namespace) {
          for (const d of collectDestructuredNames(node.id)) {
            if (d.local && d.imported && d.imported !== '*') {
              secondaryAliases.set(d.local, { key: base.key, symbol: d.imported });
              const usage = packageUsages.get(base.key);
              if (usage) usage.namedImports.add(d.imported);
            }
          }
          return;
        }
      }
      if (
        node.init.type === 'MemberExpression'
        && !node.init.computed
        && node.init.object?.type === 'Identifier'
        && !nextShadowed.has(node.init.object.name)
        && localBindings.has(node.init.object.name)
        && node.init.property?.name
        && node.id?.type === 'Identifier'
      ) {
        const base = localBindings.get(node.init.object.name);
        if (base.namespace) {
          secondaryAliases.set(node.id.name, { key: base.key, symbol: node.init.property.name });
          recordSymbolUse(base.key, node.init.property.name, node.init.property.start, 'alias');
          return;
        }
      }
    }

    // Member expression on namespace alias: `_.template(...)` or `_[dynamicKey]`
    if (node.type === 'MemberExpression' && node.object?.type === 'Identifier' && !nextShadowed.has(node.object.name) && localBindings.has(node.object.name)) {
      const binding = localBindings.get(node.object.name);
      if (binding.namespace) {
        if (!node.computed && node.property?.type === 'Identifier') {
          const propName = node.property.name;
          const sym = propName === 'default' && binding.subpath ? binding.subpath.split('/').pop() : propName;
          recordSymbolUse(binding.key, sym, node.property.start, 'member');
          return;
        }
        const usage = packageUsages.get(binding.key);
        if (usage) usage.wildcardAccess = true;
        return;
      }
    }

    // Direct call / reference to an imported binding or secondary alias
    if (node.type === 'Identifier' && parent && !nextShadowed.has(node.name)) {
      const isDeclarationId = (
        (parent.type === 'VariableDeclarator' && parent.id === node)
        || (parent.type === 'FunctionDeclaration' && parent.id === node)
        || (parent.type === 'ClassDeclaration' && parent.id === node)
        || (parent.type === 'Property' && parent.key === node && !parent.computed && !parent.shorthand)
        || (parent.type === 'MemberExpression' && parent.property === node && !parent.computed)
        || parent.type === 'ImportSpecifier'
        || parent.type === 'ImportDefaultSpecifier'
        || parent.type === 'ImportNamespaceSpecifier'
      );
      if (!isDeclarationId) {
        if (localBindings.has(node.name)) {
          const binding = localBindings.get(node.name);
          if (binding.namespace && !binding.subpath) {
            if (parent.type === 'CallExpression' && parent.callee === node) {
              recordSymbolUse(binding.key, 'default', node.start, 'default-call');
            } else {
              const usage = packageUsages.get(binding.key);
              if (usage) {
                usage.wildcardAccess = true;
                recordSymbolUse(binding.key, 'default', node.start, 'namespace-escape');
              }
            }
          } else {
            const leafSubpath = binding.subpath ? binding.subpath.split('/').pop() : null;
            const sym = leafSubpath && leafSubpath !== 'index' && binding.imported === 'default'
              ? leafSubpath
              : binding.imported;
            const kind = parent.type === 'CallExpression' && parent.callee === node ? 'call' : 'reference';
            recordSymbolUse(binding.key, sym, node.start, kind);
          }
          return;
        }
        if (secondaryAliases.has(node.name)) {
          const alias = secondaryAliases.get(node.name);
          const kind = parent.type === 'CallExpression' && parent.callee === node ? 'call' : 'reference';
          recordSymbolUse(alias.key, alias.symbol, node.start, kind);
          return;
        }
      }
    }

    const visitorKeys = getOxcParser().parser?.visitorKeys || {};
    const keys = visitorKeys[node.type];
    if (!keys) return;
    for (const key of keys) {
      visit(node[key], node, nextShadowed);
    }
  };

  visit(parsed.program, null, new Set());

  return {
    localImports,
    unresolvedLocalImports,
    packageUsages: Array.from(packageUsages.values()),
    hasDynamicImport,
    hasUseServer
  };
}

function dehydrateAstAnalysis(rec) {
  if (rec?.failedParse) return { failedParse: true, errors: rec.errors || [] };
  if (rec?.parserUnavailable) return { parserUnavailable: true, error: rec.error || null };
  return {
    localImports: rec.localImports,
    unresolvedLocalImports: rec.unresolvedLocalImports || [],
    packageUsages: (rec.packageUsages || []).map(u => ({
      ...u,
      namedImports: Array.from(u.namedImports || []),
      accessedSymbols: Array.from(u.accessedSymbols || [])
    })),
    hasDynamicImport: Boolean(rec.hasDynamicImport),
    hasUseServer: Boolean(rec.hasUseServer)
  };
}

function hydrateAstAnalysis(raw) {
  if (raw?.failedParse) return { failedParse: true, errors: raw.errors || [] };
  if (raw?.parserUnavailable) return { parserUnavailable: true, error: raw.error || null };
  return {
    localImports: raw.localImports || [],
    unresolvedLocalImports: raw.unresolvedLocalImports || [],
    packageUsages: (raw.packageUsages || []).map(u => ({
      ...u,
      namedImports: new Set(u.namedImports || []),
      accessedSymbols: new Set(u.accessedSymbols || [])
    })),
    hasDynamicImport: Boolean(raw.hasDynamicImport),
    hasUseServer: Boolean(raw.hasUseServer)
  };
}

function findMissingEntryPoints(root, pkg) {
  const missing = [];
  const checkCand = (rawSpec) => {
    if (typeof rawSpec !== 'string' || !rawSpec.trim() || rawSpec.includes('*')) return;
    if (/\.d\.(?:ts|mts|cts)$/i.test(rawSpec)) return;
    const normalized = rawSpec.replace(/^\.\//, '');
    const full = path.isAbsolute(rawSpec) ? rawSpec : path.resolve(root, normalized);
    const pkgPath = path.join(root, 'package.json');
    const rel = path.relative(root, full).split(path.sep).join('/');
    if (resolveRelativeTarget(pkgPath, `./${rel}`, root)) return;
    const buildMapped = normalized.replace(/^(?:dist|build|out|lib)\//i, 'src/');
    if (buildMapped !== normalized && resolveRelativeTarget(pkgPath, `./${buildMapped}`, root)) return;
    missing.push(rawSpec);
  };
  for (const field of ['main', 'module', 'browser']) {
    if (pkg?.[field]) checkCand(pkg[field]);
  }
  if (typeof pkg?.bin === 'string') checkCand(pkg.bin);
  else if (pkg?.bin && typeof pkg.bin === 'object') Object.values(pkg.bin).forEach(checkCand);
  const visitExports = (node) => {
    if (typeof node === 'string') checkCand(node);
    else if (Array.isArray(node)) node.forEach(visitExports);
    else if (node && typeof node === 'object') Object.values(node).forEach(visitExports);
  };
  visitExports(pkg?.exports);
  return missing;
}

/**
 * Builds the project source import graph, tracking live entry-reachable files,
 * shortest entrypoint-to-file paths, external package imports, and call sites.
 */
function buildSourceImportGraph(projectPath, {
  packageJson = null,
  production = false,
  ignoreTests = false,
  useCache = true,
  astCache = null
} = {}) {
  const root = path.resolve(projectPath);
  let pkg = packageJson;
  if (!pkg) {
    const pkgPath = path.join(root, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try { pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')); } catch { pkg = {}; }
    } else {
      pkg = {};
    }
  }

  const sourceFiles = collectSourceFiles(root, { production, ignoreTests });
  const workspacePackages = loadWorkspacePackages(root, pkg);
  const workspaceByName = new Map();
  for (const ws of workspacePackages) {
    const wsDir = ws?.dir || ws?.path;
    if (!ws?.name || !wsDir) continue;
    const wsMain = ws.packageJson?.main || ws.packageJson?.module || 'src/index.js';
    const resolved = resolveRelativeTarget(path.join(wsDir, 'package.json'), `./${wsMain.replace(/^\.\//, '')}`, root)
      || resolveRelativeTarget(path.join(wsDir, 'package.json'), './index.js', root);
    workspaceByName.set(ws.name, { ...ws, dir: wsDir, entryRelPath: resolved ? resolved.relPath : null });
  }

  const tsResolver = loadTsPathResolver(root);
  const declaredDeps = new Set([
    ...Object.keys(pkg.dependencies || {}),
    ...Object.keys(pkg.devDependencies || {}),
    ...Object.keys(pkg.peerDependencies || {}),
    ...Object.keys(pkg.optionalDependencies || {})
  ]);
  const workspaceExtraKey = `${Array.from(workspaceByName.entries())
    .map(([k, v]) => `${k}=${v.entryRelPath || ''}`)
    .sort()
    .join(';')}|${tsResolver.cacheKey}`;
  const ownCache = !astCache;
  const cacheSession = astCache || createAstProjectCache(root, { useCache });

  const oxcState = getOxcParser();
  if (!oxcState.available) {
    const astCacheStats = cacheSession.getStats();
    const reason = `Native AST parser (oxc-parser) unavailable: ${oxcState.error?.message || 'module load failed'}`;
    return {
      projectPath: root,
      files: new Map(),
      entries: [],
      dynamicImportFiles: [],
      usagesByPackage: new Map(),
      parseErrorFiles: [],
      unresolvedLocalImports: [],
      missingEntryPoints: [],
      parserUnavailable: true,
      incomplete: true,
      incompleteReason: reason,
      incompleteReasons: [reason],
      coverageComplete: false,
      astCache: astCacheStats,
      stats: {
        filesScanned: 0,
        entryFiles: 0,
        sourceEdges: 0,
        dynamicImportFiles: 0,
        parseErrorFiles: 0,
        unresolvedLocalImports: 0,
        missingEntryPoints: 0,
        coverageComplete: false,
        astCache: astCacheStats
      }
    };
  }

  const files = new Map();
  const dynamicImportFiles = [];
  const useServerEntries = [];
  const parseErrorFiles = [];
  const unresolvedLocalImports = [];

  for (const file of sourceFiles) {
    const { value: analyzed } = cacheSession.getOrCompute(
      'reachability',
      file.relPath,
      file.fullPath,
      (content) => analyzeSourceFileAst(file.fullPath, content, root, workspaceByName, tsResolver, declaredDeps),
      {
        dehydrate: dehydrateAstAnalysis,
        hydrate: hydrateAstAnalysis,
        extraKey: workspaceExtraKey
      }
    );
    if (!analyzed) {
      parseErrorFiles.push(file.relPath);
      continue;
    }
    if (analyzed.failedParse) {
      parseErrorFiles.push(file.relPath);
      continue;
    }
    if (Array.isArray(analyzed.unresolvedLocalImports) && analyzed.unresolvedLocalImports.length > 0) {
      for (const unres of analyzed.unresolvedLocalImports) {
        unresolvedLocalImports.push({ file: file.relPath, ...unres });
      }
    }
    if (analyzed.hasDynamicImport) dynamicImportFiles.push(file.relPath);
    if (analyzed.hasUseServer && !(production && TEST_FILE_RE.test(file.relPath))) {
      useServerEntries.push(file.relPath);
    }
    files.set(file.relPath, {
      relPath: file.relPath,
      fullPath: file.fullPath,
      isTest: TEST_FILE_RE.test(file.relPath),
      localImports: analyzed.localImports,
      packageUsages: analyzed.packageUsages,
      hasDynamicImport: analyzed.hasDynamicImport,
      reachableFromEntry: false,
      entryPath: null
    });
  }
  if (ownCache) cacheSession.flush();

  const entries = discoverAstEntries(root, pkg, sourceFiles, { production });
  for (const sEntry of useServerEntries) entries.add(sEntry);
  for (const ws of workspaceByName.values()) {
    if (ws.entryRelPath) entries.add(ws.entryRelPath);
  }
  for (const f of sourceFiles) {
    if (EXTRA_ENTRY_RE.test(f.relPath) && !TEST_FILE_RE.test(f.relPath)) {
      entries.add(f.relPath);
    }
  }

  // BFS from entry files so each reachable file knows its shortest import path
  const queue = [];
  for (const entry of entries) {
    if (files.has(entry)) {
      const rec = files.get(entry);
      rec.reachableFromEntry = true;
      rec.entryPath = [entry];
      queue.push(entry);
    }
  }

  for (let head = 0; head < queue.length; head++) {
    const current = queue[head];
    const rec = files.get(current);
    if (!rec) continue;
    for (const edge of rec.localImports) {
      const target = files.get(edge.relPath);
      if (!target || target.reachableFromEntry) continue;
      target.reachableFromEntry = true;
      target.entryPath = [...rec.entryPath, edge.relPath];
      queue.push(edge.relPath);
    }
  }

  // Build reverse index: packageName -> list of file usage records
  const usagesByPackage = new Map();
  let sourceEdges = 0;
  for (const rec of files.values()) {
    sourceEdges += rec.localImports.length;
    for (const usage of rec.packageUsages) {
      if (!usagesByPackage.has(usage.packageName)) usagesByPackage.set(usage.packageName, []);
      usagesByPackage.get(usage.packageName).push({
        file: rec.relPath,
        isTest: rec.isTest,
        reachableFromEntry: rec.reachableFromEntry,
        entryPath: rec.entryPath,
        ...usage
      });
    }
  }

  const astCacheStats = cacheSession.getStats();
  const missingEntryPoints = findMissingEntryPoints(root, pkg);
  if (sourceFiles.length > 0 && entries.size > 0 && queue.length === 0) {
    for (const entry of entries) {
      if (!missingEntryPoints.includes(entry)) missingEntryPoints.push(entry);
    }
  }
  const incompleteReasons = [];
  if (parseErrorFiles.length > 0) {
    incompleteReasons.push(`${parseErrorFiles.length} source file(s) failed AST parsing (${parseErrorFiles.slice(0, 3).join(', ')})`);
  }
  if (unresolvedLocalImports.length > 0) {
    incompleteReasons.push(`${unresolvedLocalImports.length} local/alias import(s) could not be resolved (${unresolvedLocalImports[0].file}: ${unresolvedLocalImports[0].specifier})`);
  }
  if (missingEntryPoints.length > 0) {
    incompleteReasons.push(`Configured entry point(s) missing: ${missingEntryPoints.slice(0, 3).join(', ')}`);
  }
  const incomplete = incompleteReasons.length > 0;
  const coverageComplete = !incomplete;

  return {
    projectPath: root,
    files,
    entries: Array.from(entries),
    dynamicImportFiles,
    usagesByPackage,
    parseErrorFiles,
    unresolvedLocalImports,
    missingEntryPoints,
    parserUnavailable: false,
    incomplete,
    incompleteReason: incompleteReasons[0] || null,
    incompleteReasons,
    coverageComplete,
    astCache: astCacheStats,
    stats: {
      filesScanned: files.size,
      entryFiles: entries.size,
      sourceEdges,
      dynamicImportFiles: dynamicImportFiles.length,
      parseErrorFiles: parseErrorFiles.length,
      unresolvedLocalImports: unresolvedLocalImports.length,
      missingEntryPoints: missingEntryPoints.length,
      coverageComplete,
      astCache: astCacheStats
    }
  };
}

module.exports = {
  analyzeSourceFileAst,
  buildSourceImportGraph,
  splitPackageSpecifier
};

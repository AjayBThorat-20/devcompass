// src/features/unused/ast-code.scanner.js
//
// Pure-AST unused code scanner powered by `oxc-parser`:
// 1. Detects dead unexported top-level functions, arrow helpers, and classes
//    inside JS/TS/JSX/TSX/ESM/CJS files (including self-recursive dead code
//    and scope-aware shadow exclusion — something Knip does not analyze).
// 2. Serves as a zero-subprocess AST fallback for unused files, unused
//    exports, unused TypeScript types/interfaces/enums, unlisted dependencies,
//    and unresolved relative imports when Knip is unavailable or disabled.

const fs = require('fs');
const path = require('path');
const { builtinModules } = require('module');
const { createAstProjectCache } = require('../../shared/utils/ast-cache');
const { stripJsonCommentsAndTrailingCommas } = require('../../core/graph/lockfiles');

let cachedOxcState = null;

function getOxcParser() {
  if (cachedOxcState) return cachedOxcState;
  try {
    const parser = require('oxc-parser');
    cachedOxcState = { available: true, parser, error: null };
  } catch (error) {
    cachedOxcState = { available: false, parser: null, error };
  }
  return cachedOxcState;
}

function _resetOxcParserCache() {
  cachedOxcState = null;
}

const CODE_FILE_RE = /\.(?:js|jsx|mjs|cjs|ts|tsx|mts|cts)$/i;
const DECLARATION_FILE_RE = /\.d\.(?:ts|mts|cts)$/i;
const TEST_FILE_RE = /(?:^|\/)(?:test|tests|__tests__|__mocks__)\/|(?:\.(?:test|spec))\.(?:js|jsx|mjs|cjs|ts|tsx|mts|cts)$/i;
const IGNORED_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', '.next', '.nuxt', 'out',
  'coverage', '.cache', '.turbo', 'vendor', '.devcompass', '.devcompass-backups'
]);

const RESOLVE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json'];
const BUILTIN_SET = new Set([
  ...builtinModules,
  ...builtinModules.map(m => (m.startsWith('node:') ? m : `node:${m}`))
]);

function toPosix(relPath) {
  return String(relPath || '').replace(/\\/g, '/');
}

function buildLineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToLineCol(lineStarts, offset) {
  const target = Math.max(0, Number.isFinite(offset) ? offset : 0);
  let low = 0;
  let high = lineStarts.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (lineStarts[mid] <= target) low = mid + 1;
    else high = mid - 1;
  }
  const idx = Math.max(0, high);
  return { line: idx + 1, col: (target - lineStarts[idx]) + 1 };
}

function parseCodeAst(filePath, content) {
  const { available, parser, error } = getOxcParser();
  if (!available || !parser) {
    return {
      program: null,
      errors: [{ message: error?.message || 'oxc-parser unavailable' }],
      parserUnavailable: true
    };
  }
  try {
    let parsed = parser.parseSync(filePath, content);
    // `.js` files using JSX syntax (common in React/Next CJS/ESM codebases)
    if (parsed.errors && parsed.errors.length > 0 && /\.js$/i.test(filePath) && content.includes('<')) {
      const jsxTry = parser.parseSync(filePath.replace(/\.js$/i, '.jsx'), content);
      if (!jsxTry.errors || jsxTry.errors.length < parsed.errors.length) parsed = jsxTry;
    }
    return parsed;
  } catch {
    return null;
  }
}

function isIgnoredSegment(name) {
  return IGNORED_DIRS.has(name);
}

function collectSourceFiles(projectPath, { production = false, ignoreTests = false } = {}) {
  const root = path.resolve(projectPath);
  const files = [];

  const walkDir = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (isIgnoredSegment(entry.name)) continue;
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walkDir(fullPath);
      } else if (entry.isFile()) {
        if (DECLARATION_FILE_RE.test(entry.name) || /\.min\.js$/i.test(entry.name)) continue;
        if (!CODE_FILE_RE.test(entry.name)) continue;
        const rel = toPosix(path.relative(root, fullPath));
        if ((production || ignoreTests) && TEST_FILE_RE.test(rel)) continue;
        files.push({ fullPath, relPath: rel });
      }
    }
  };

  walkDir(root);
  files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return files;
}

function collectPatternBindingNames(pattern, outSet) {
  if (!pattern || typeof pattern !== 'object') return;
  switch (pattern.type) {
    case 'Identifier':
      if (pattern.name) outSet.add(pattern.name);
      break;
    case 'AssignmentPattern':
      collectPatternBindingNames(pattern.left, outSet);
      break;
    case 'RestElement':
      collectPatternBindingNames(pattern.argument, outSet);
      break;
    case 'ArrayPattern':
      for (const el of pattern.elements || []) collectPatternBindingNames(el, outSet);
      break;
    case 'ObjectPattern':
      for (const prop of pattern.properties || []) {
        if (prop.type === 'RestElement') collectPatternBindingNames(prop.argument, outSet);
        else collectPatternBindingNames(prop.value, outSet);
      }
      break;
    case 'TSParameterProperty':
      collectPatternBindingNames(pattern.parameter, outSet);
      break;
    default:
      break;
  }
}

function collectStatementBindingNames(stmts, { includeVarOnly = false } = {}, outSet = new Set()) {
  if (!Array.isArray(stmts)) return outSet;
  for (const stmt of stmts) {
    if (!stmt || typeof stmt !== 'object') continue;
    if (stmt.type === 'VariableDeclaration') {
      if (includeVarOnly && stmt.kind !== 'var') continue;
      for (const decl of stmt.declarations || []) {
        collectPatternBindingNames(decl.id, outSet);
      }
    } else if (!includeVarOnly && (stmt.type === 'FunctionDeclaration' || stmt.type === 'ClassDeclaration') && stmt.id?.name) {
      outSet.add(stmt.id.name);
    } else if (includeVarOnly && stmt.type === 'FunctionDeclaration' && stmt.id?.name) {
      outSet.add(stmt.id.name);
    }
  }
  return outSet;
}

function isFunctionLikeInit(init) {
  return Boolean(
    init && (
      init.type === 'ArrowFunctionExpression'
      || init.type === 'FunctionExpression'
      || init.type === 'ClassExpression'
    )
  );
}

function collectExportedLocalNames(program) {
  const exported = new Set();
  for (const stmt of program.body || []) {
    if (stmt.type === 'ExportNamedDeclaration') {
      if (stmt.declaration) {
        if (stmt.declaration.id?.name) exported.add(stmt.declaration.id.name);
        if (stmt.declaration.type === 'VariableDeclaration') {
          for (const d of stmt.declaration.declarations || []) collectPatternBindingNames(d.id, exported);
        }
      }
      for (const spec of stmt.specifiers || []) {
        if (spec.local?.name && !stmt.source) exported.add(spec.local.name);
      }
    } else if (stmt.type === 'ExportDefaultDeclaration') {
      if (stmt.declaration?.type === 'Identifier' && stmt.declaration.name) {
        exported.add(stmt.declaration.name);
      } else if (stmt.declaration?.id?.name) {
        exported.add(stmt.declaration.id.name);
      }
    }
  }
  return exported;
}

function collectIdentifierReferences(program) {
  const refs = [];
  const skipBindingNodes = new Set();

  const markBindings = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'Identifier') skipBindingNodes.add(node);
    else if (node.type === 'AssignmentPattern') markBindings(node.left);
    else if (node.type === 'RestElement') markBindings(node.argument);
    else if (node.type === 'ArrayPattern') (node.elements || []).forEach(markBindings);
    else if (node.type === 'ObjectPattern') {
      (node.properties || []).forEach(p => markBindings(p.type === 'RestElement' ? p.argument : p.value));
    } else if (node.type === 'TSParameterProperty') {
      markBindings(node.parameter);
    }
  };

  const FUNCTION_NODE_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
  const FOR_LOOP_TYPES = new Set(['ForStatement', 'ForInStatement', 'ForOfStatement']);

  const visit = (node, shadowed) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, shadowed);
      return;
    }
    if (!node.type) return;

    if (node.type === 'Identifier' || node.type === 'JSXIdentifier') {
      if (!skipBindingNodes.has(node) && node.name && !shadowed.has(node.name)) {
        refs.push({ name: node.name, start: node.start, end: node.end });
      }
      return;
    }

    // Track scope shadowing cleanly on function, loop, & block boundaries
    let nextShadowed = shadowed;
    if (FUNCTION_NODE_TYPES.has(node.type)) {
      nextShadowed = new Set(shadowed);
      for (const param of node.params || []) {
        collectPatternBindingNames(param, nextShadowed);
        markBindings(param);
      }
      if (node.id?.type === 'Identifier') {
        skipBindingNodes.add(node.id);
        if (node.type === 'FunctionExpression' && node.id.name) nextShadowed.add(node.id.name);
      }
      if (node.body?.type === 'BlockStatement') {
        collectStatementBindingNames(node.body.body, { includeVarOnly: false }, nextShadowed);
      }
    } else if (node.type === 'BlockStatement') {
      nextShadowed = new Set(shadowed);
      collectStatementBindingNames(node.body, { includeVarOnly: false }, nextShadowed);
    } else if (FOR_LOOP_TYPES.has(node.type)) {
      const loopBinding = node.init || node.left;
      if (loopBinding?.type === 'VariableDeclaration') {
        nextShadowed = new Set(shadowed);
        for (const d of loopBinding.declarations || []) collectPatternBindingNames(d.id, nextShadowed);
      }
    } else if (node.type === 'CatchClause' && node.param) {
      nextShadowed = new Set(shadowed);
      collectPatternBindingNames(node.param, nextShadowed);
      markBindings(node.param);
    } else if (node.type === 'VariableDeclarator') {
      markBindings(node.id);
    } else if (node.type === 'ClassDeclaration' && node.id) {
      skipBindingNodes.add(node.id);
    } else if (node.type === 'ImportSpecifier' || node.type === 'ImportDefaultSpecifier' || node.type === 'ImportNamespaceSpecifier') {
      if (node.local) skipBindingNodes.add(node.local);
      if (node.imported) skipBindingNodes.add(node.imported);
    }

    // Skip non-reference property/JSX attribute keys while traversing values/computed keys
    if (node.type === 'MemberExpression' && !node.computed && node.property?.type === 'Identifier') {
      skipBindingNodes.add(node.property);
    } else if (node.type === 'JSXMemberExpression' && node.property?.type === 'JSXIdentifier') {
      skipBindingNodes.add(node.property);
    } else if (node.type === 'JSXAttribute' && node.name?.type === 'JSXIdentifier') {
      skipBindingNodes.add(node.name);
    } else if ((node.type === 'Property' || node.type === 'ObjectProperty') && !node.computed && !node.shorthand && node.key?.type === 'Identifier') {
      skipBindingNodes.add(node.key);
    } else if ((node.type === 'Property' || node.type === 'ObjectProperty') && node.shorthand && node.key?.type === 'Identifier') {
      // Shorthand `{ helper }` keeps `value` reachable and skips double-counting `key`
      skipBindingNodes.add(node.key);
    } else if ((node.type === 'MethodDefinition' || node.type === 'PropertyDefinition' || node.type === 'TSPropertySignature' || node.type === 'TSMethodSignature') && !node.computed && node.key?.type === 'Identifier') {
      skipBindingNodes.add(node.key);
    } else if (node.type === 'TSQualifiedName' && node.right?.type === 'Identifier') {
      skipBindingNodes.add(node.right);
    } else if (node.type === 'LabeledStatement' || node.type === 'BreakStatement' || node.type === 'ContinueStatement') {
      if (node.label?.type === 'Identifier') skipBindingNodes.add(node.label);
    } else if (node.type === 'ExportSpecifier') {
      // `export { foo as bar }` uses `local`, never bare `exported` alias
      if (node.exported && node.exported !== node.local && node.exported.type === 'Identifier') {
        skipBindingNodes.add(node.exported);
      }
    }

    const visitorKeys = getOxcParser().parser?.visitorKeys || {};
    const keys = visitorKeys[node.type];
    if (!keys) return;
    for (const key of keys) {
      visit(node[key], nextShadowed);
    }
  };

  visit(program, new Set());
  return refs;
}

/**
 * Finds unexported top-level functions, arrow/function expressions, and helper
 * classes that are never referenced anywhere in the file outside their own body.
 */
function findUnusedFunctionsInFile(filePath, content, { includeUnderscore = false, relPath = null, parsedAst = null } = {}) {
  if (!content || DECLARATION_FILE_RE.test(filePath)) return [];
  const parsed = parsedAst || parseCodeAst(filePath, content);
  if (!parsed || !parsed.program || !Array.isArray(parsed.program.body)) return [];

  const lineStarts = buildLineStarts(content);
  const exportedNames = collectExportedLocalNames(parsed.program);
  const candidates = [];

  for (const stmt of parsed.program.body) {
    if (stmt.type === 'FunctionDeclaration' && stmt.id?.name && !stmt.declare) {
      candidates.push({
        name: stmt.id.name,
        kind: 'function',
        idStart: stmt.id.start,
        start: stmt.start,
        end: stmt.end
      });
    } else if (stmt.type === 'ClassDeclaration' && stmt.id?.name && !stmt.declare) {
      candidates.push({
        name: stmt.id.name,
        kind: 'class',
        idStart: stmt.id.start,
        start: stmt.start,
        end: stmt.end
      });
    } else if (stmt.type === 'VariableDeclaration' && !stmt.declare) {
      for (const decl of stmt.declarations || []) {
        if (decl.id?.type === 'Identifier' && decl.id.name && isFunctionLikeInit(decl.init)) {
          candidates.push({
            name: decl.id.name,
            kind: decl.init.type === 'ClassExpression' ? 'class' : 'function',
            idStart: decl.id.start,
            start: decl.start,
            end: decl.end
          });
        }
      }
    }
  }

  const filteredCandidates = candidates.filter(c => {
    if (!includeUnderscore && c.name.startsWith('_')) return false;
    if (exportedNames.has(c.name)) return false;
    return true;
  });

  if (filteredCandidates.length === 0) return [];

  const refs = collectIdentifierReferences(parsed.program);
  const results = [];
  const reportFile = relPath || toPosix(filePath);

  for (const cand of filteredCandidates) {
    const usedOutsideOwnBody = refs.some(ref =>
      ref.name === cand.name
      && (ref.end <= cand.start || ref.start >= cand.end)
    );
    if (!usedOutsideOwnBody) {
      const { line, col } = offsetToLineCol(lineStarts, cand.idStart);
      results.push({
        name: cand.name,
        kind: cand.kind,
        file: reportFile,
        line,
        col
      });
    }
  }

  return results;
}

function resolveFileCandidate(baseAbs, rootDir, specifierHint = '') {
  const candidates = [baseAbs];
  for (const ext of RESOLVE_EXTENSIONS) {
    candidates.push(`${baseAbs}${ext}`);
    candidates.push(path.join(baseAbs, `index${ext}`));
  }
  // TypeScript projects frequently import `.js` while authoring `.ts` sources
  if (/\.m?jsx?$/i.test(specifierHint)) {
    const stem = baseAbs.replace(/\.(mjs|cjs|jsx|js)$/i, '');
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`);
  }

  const rootResolved = path.resolve(rootDir);
  for (const cand of candidates) {
    try {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        const rel = toPosix(path.relative(rootResolved, cand));
        if (!rel.startsWith('..') && rel !== 'node_modules' && !rel.startsWith('node_modules/')) {
          return { fullPath: cand, relPath: rel };
        }
      }
    } catch { /* ignore */ }
  }
  return null;
}

function resolveRelativeTarget(fromFullPath, specifier, rootDir) {
  const base = path.resolve(path.dirname(fromFullPath), specifier);
  return resolveFileCandidate(base, rootDir, specifier);
}

function readJsoncConfigFile(configPath, depth = 0, seen = new Set()) {
  if (depth > 3 || seen.has(configPath) || !fs.existsSync(configPath)) return null;
  seen.add(configPath);
  try {
    const raw = fs.readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(stripJsonCommentsAndTrailingCommas(raw));
    if (!parsed || typeof parsed !== 'object') return null;

    let baseOpts = {};
    let baseOriginDir = path.dirname(configPath);
    if (typeof parsed.extends === 'string' && parsed.extends.startsWith('.')) {
      const extBase = path.resolve(path.dirname(configPath), parsed.extends);
      const extFile = fs.existsSync(extBase) && fs.statSync(extBase).isFile()
        ? extBase
        : (fs.existsSync(`${extBase}.json`) ? `${extBase}.json` : null);
      if (extFile) {
        const parentCfg = readJsoncConfigFile(extFile, depth + 1, seen);
        if (parentCfg) {
          baseOpts = parentCfg.compilerOptions || {};
          baseOriginDir = parentCfg.originDir || path.dirname(extFile);
        }
      }
    }

    const ownOpts = parsed.compilerOptions && typeof parsed.compilerOptions === 'object' ? parsed.compilerOptions : {};
    const mergedPaths = { ...(baseOpts.paths || {}), ...(ownOpts.paths || {}) };
    const ownHasBaseOrPaths = ownOpts.baseUrl !== undefined || ownOpts.paths !== undefined;
    return {
      originDir: ownHasBaseOrPaths ? path.dirname(configPath) : baseOriginDir,
      compilerOptions: {
        ...baseOpts,
        ...ownOpts,
        paths: mergedPaths
      }
    };
  } catch {
    return null;
  }
}

/**
 * Loads TypeScript/JavaScript `compilerOptions.paths` (e.g. `@/* -> ./src/*`)
 * and `baseUrl` from tsconfig/jsconfig so AST dead-code & reachability scans
 * trace alias imports like `@/app/actions/...` identically to Next.js/tsc.
 */
function loadTsPathResolver(rootDir) {
  const rootResolved = path.resolve(rootDir);
  const configNames = ['tsconfig.json', 'tsconfig.app.json', 'tsconfig.base.json', 'jsconfig.json'];
  let loaded = null;
  let configName = null;
  for (const name of configNames) {
    const full = path.join(rootResolved, name);
    if (fs.existsSync(full)) {
      loaded = readJsoncConfigFile(full);
      configName = name;
      if (loaded) break;
    }
  }

  if (!loaded) {
    return {
      cacheKey: 'ts:none',
      matchesAliasPattern: () => false,
      resolve: () => null
    };
  }

  const opts = loaded.compilerOptions || {};
  const originDir = loaded.originDir || rootResolved;
  const hasExplicitBaseUrl = typeof opts.baseUrl === 'string' && opts.baseUrl.trim().length > 0;
  const baseDir = hasExplicitBaseUrl ? path.resolve(originDir, opts.baseUrl) : originDir;

  const rules = [];
  if (opts.paths && typeof opts.paths === 'object') {
    for (const [pattern, rawTargets] of Object.entries(opts.paths)) {
      if (!pattern || !Array.isArray(rawTargets) || rawTargets.length === 0) continue;
      const starIdx = pattern.indexOf('*');
      const hasWildcard = starIdx !== -1;
      const prefix = hasWildcard ? pattern.slice(0, starIdx) : pattern;
      const suffix = hasWildcard ? pattern.slice(starIdx + 1) : '';
      const targets = rawTargets.filter(t => typeof t === 'string' && t.trim());
      if (targets.length > 0) {
        rules.push({ pattern, prefix, suffix, hasWildcard, specificity: prefix.length + suffix.length, targets });
      }
    }
    rules.sort((a, b) => b.specificity - a.specificity || a.pattern.localeCompare(b.pattern));
  }

  const cacheKey = `ts:${configName || ''}:${hasExplicitBaseUrl ? toPosix(path.relative(rootResolved, baseDir)) : ''}:${rules.map(r => `${r.pattern}=${r.targets.join(',')}`).join(';')}`;

  const matchesRule = (rule, specifier) => {
    if (!rule.hasWildcard) return specifier === rule.pattern;
    return specifier.length >= rule.specificity
      && specifier.startsWith(rule.prefix)
      && (rule.suffix === '' || specifier.endsWith(rule.suffix));
  };

  const matchesAliasPattern = (specifier) => {
    if (!specifier || typeof specifier !== 'string') return false;
    return rules.some(rule => matchesRule(rule, specifier));
  };

  const resolve = (specifier, declaredDeps = null) => {
    if (!specifier || typeof specifier !== 'string') return null;
    if (specifier.startsWith('.') || specifier.startsWith('/') || /^(node:|data:|https?:|file:)/i.test(specifier)) {
      return null;
    }

    for (const rule of rules) {
      if (!matchesRule(rule, specifier)) continue;
      const wildcardMatch = rule.hasWildcard
        ? specifier.slice(rule.prefix.length, specifier.length - rule.suffix.length)
        : '';
      for (const target of rule.targets) {
        const substituted = rule.hasWildcard ? target.replace('*', wildcardMatch) : target;
        const candAbs = path.resolve(baseDir, substituted);
        const resolved = resolveFileCandidate(candAbs, rootResolved, specifier);
        if (resolved) return resolved;
      }
      return null;
    }

    if (hasExplicitBaseUrl) {
      const pkgName = packageNameFromSpecifier(specifier);
      const isDeclared = declaredDeps && pkgName && declaredDeps.has(pkgName);
      const isInstalled = pkgName && fs.existsSync(path.join(rootResolved, 'node_modules', pkgName));
      if (!isDeclared && !isInstalled) {
        const resolved = resolveFileCandidate(path.resolve(baseDir, specifier), rootResolved, specifier);
        if (resolved) return resolved;
      }
    }

    return null;
  };

  return { cacheKey, matchesAliasPattern, resolve };
}

function packageNameFromSpecifier(specifier) {
  if (!specifier || typeof specifier !== 'string') return null;
  if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('#')) return null;
  if (/^(node:|data:|https?:|file:)/i.test(specifier) || BUILTIN_SET.has(specifier)) return null;
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  return specifier.split('/')[0];
}

function extractCjsMetadata(parsed, content) {
  const requires = [];
  const cjsExports = [];
  const importBindings = new Map();
  if (!parsed?.program) return { requires, cjsExports, importBindings };

  const lineStarts = buildLineStarts(content);

  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (!node.type) return;

    // Static require('literal')
    if (
      node.type === 'CallExpression'
      && node.callee?.type === 'Identifier'
      && node.callee.name === 'require'
      && node.arguments?.length === 1
      && (node.arguments[0].type === 'Literal' || node.arguments[0].type === 'StringLiteral')
      && typeof node.arguments[0].value === 'string'
    ) {
      const { line, col } = offsetToLineCol(lineStarts, node.arguments[0].start);
      requires.push({ specifier: node.arguments[0].value, line, col });
    }

    // Track destructured require(`const { a, b } = require('./x')`) or namespace `const m = require('./x')`
    if (
      node.type === 'VariableDeclarator'
      && node.init?.type === 'CallExpression'
      && node.init.callee?.type === 'Identifier'
      && node.init.callee.name === 'require'
      && node.init.arguments?.length === 1
      && typeof node.init.arguments[0]?.value === 'string'
    ) {
      const spec = node.init.arguments[0].value;
      const names = importBindings.get(spec) || new Set();
      if (node.id?.type === 'ObjectPattern') {
        for (const prop of node.id.properties || []) {
          if (prop.type === 'RestElement') names.add('*');
          else if (prop.key?.name) names.add(prop.key.name);
        }
      } else {
        names.add('*');
      }
      importBindings.set(spec, names);
    }

    // `module.exports = ...` or `exports.foo = ...`
    if (node.type === 'AssignmentExpression' && node.left?.type === 'MemberExpression') {
      const obj = node.left.object;
      const prop = node.left.property;
      if (obj?.type === 'Identifier' && obj.name === 'module' && prop?.name === 'exports') {
        if (node.right?.type === 'ObjectExpression') {
          for (const p of node.right.properties || []) {
            if (p.key?.name) {
              const { line, col } = offsetToLineCol(lineStarts, p.key.start);
              cjsExports.push({ name: p.key.name, line, col });
            }
          }
        } else {
          const { line, col } = offsetToLineCol(lineStarts, node.left.start);
          cjsExports.push({ name: 'default', line, col });
        }
      } else if (
        obj?.type === 'Identifier' && obj.name === 'exports' && prop?.name
      ) {
        const { line, col } = offsetToLineCol(lineStarts, prop.start);
        cjsExports.push({ name: prop.name, line, col });
      } else if (
        obj?.type === 'MemberExpression'
        && obj.object?.type === 'Identifier' && obj.object.name === 'module'
        && obj.property?.name === 'exports'
        && prop?.name
      ) {
        const { line, col } = offsetToLineCol(lineStarts, prop.start);
        cjsExports.push({ name: prop.name, line, col });
      }
    }

    const visitorKeys = getOxcParser().parser?.visitorKeys || {};
    const keys = visitorKeys[node.type];
    if (keys) keys.forEach(k => visit(node[k]));
  };

  visit(parsed.program);
  return { requires, cjsExports, importBindings };
}

function extractEsmMetadata(parsed, content) {
  const lineStarts = buildLineStarts(content);
  const exports = [];
  const types = [];
  const imports = [];

  const mod = parsed?.module;
  if (!mod) return { exports, types, imports };

  const typeKindMap = new Map();
  for (const stmt of parsed.program?.body || []) {
    if (stmt.type === 'ExportNamedDeclaration' && stmt.declaration?.id?.name) {
      if (stmt.declaration.type === 'TSEnumDeclaration') typeKindMap.set(stmt.declaration.id.name, 'enum');
      else if (stmt.declaration.type === 'TSInterfaceDeclaration') typeKindMap.set(stmt.declaration.id.name, 'interface');
      else if (stmt.declaration.type === 'TSTypeAliasDeclaration') typeKindMap.set(stmt.declaration.id.name, 'type');
    }
  }

  for (const imp of mod.staticImports || []) {
    const spec = imp.moduleRequest?.value;
    if (!spec) continue;
    const { line, col } = offsetToLineCol(lineStarts, imp.moduleRequest.start);
    const names = new Set();
    for (const entry of imp.entries || []) {
      const kind = entry.importName?.kind;
      if (kind === 'NamespaceObject') names.add('*');
      else if (kind === 'Default') names.add('default');
      else if (entry.importName?.name) names.add(entry.importName.name);
      else names.add('*');
    }
    if (names.size === 0) names.add('*');
    imports.push({ specifier: spec, names, line, col });
  }

  for (const dyn of mod.dynamicImports || []) {
    const snippet = content.slice(dyn.moduleRequest?.start || 0, dyn.moduleRequest?.end || 0).replace(/^['"`]|['"`]$/g, '');
    if (snippet && !snippet.includes('$')) {
      const { line, col } = offsetToLineCol(lineStarts, dyn.start);
      imports.push({ specifier: snippet, names: new Set(['*']), line, col });
    }
  }

  for (const block of mod.staticExports || []) {
    for (const entry of block.entries || []) {
      const name = entry.exportName?.name || (entry.exportName?.kind === 'Default' ? 'default' : null);
      if (!name) continue;
      if (entry.exportName?.kind === 'All' || entry.exportName?.kind === 'AllButDefault') continue;
      const offset = entry.exportName?.start ?? entry.start ?? block.start;
      const { line, col } = offsetToLineCol(lineStarts, offset);
      if (entry.isType || typeKindMap.has(name)) {
        types.push({ name, line, col, kind: typeKindMap.get(name) || 'type' });
      } else {
        exports.push({ name, line, col });
      }
    }
  }

  return { exports, types, imports };
}

function discoverAstEntries(projectPath, packageJson, sourceFiles, { production = false } = {}) {
  const entries = new Set();
  const root = path.resolve(projectPath);

  const addCandidate = (relOrAbs) => {
    if (typeof relOrAbs !== 'string' || !relOrAbs.trim() || relOrAbs.includes('*')) return;
    const full = path.isAbsolute(relOrAbs) ? relOrAbs : path.resolve(root, relOrAbs.replace(/^\.\//, ''));
    const resolved = resolveRelativeTarget(path.join(root, 'package.json'), `./${toPosix(path.relative(root, full))}`, root);
    if (resolved) entries.add(resolved.relPath);
  };

  for (const field of ['main', 'module', 'browser', 'types', 'typings']) {
    if (packageJson?.[field]) addCandidate(packageJson[field]);
  }
  if (typeof packageJson?.bin === 'string') {
    addCandidate(packageJson.bin);
  } else if (packageJson?.bin && typeof packageJson.bin === 'object') {
    Object.values(packageJson.bin).forEach(addCandidate);
  }
  const visitExports = (node) => {
    if (typeof node === 'string') addCandidate(node);
    else if (Array.isArray(node)) node.forEach(visitExports);
    else if (node && typeof node === 'object') Object.values(node).forEach(visitExports);
  };
  visitExports(packageJson?.exports);

  const standardEntries = [
    /^src\/(?:index|main|app|server|cli)\.[^/]+$/i,
    /^(?:index|main|app|server|cli)\.[^/]+$/i,
    /^bin\/[^/]+\.[^/]+$/i,
    // Next.js App Router, Pages Router, instrumentation & middleware entries
    /^(?:src\/)?app\/(?:.+\/)?(?:page|layout|template|route|loading|error|global-error|not-found|forbidden|unauthorized|default|sitemap|manifest|robots|opengraph-image|twitter-image|icon|apple-icon)\.[^/]+$/i,
    /^(?:src\/)?pages\/.+\.[^/]+$/i,
    /^(?:src\/)?(?:instrumentation|instrumentation-client|middleware|proxy)\.[^/]+$/i,
    /^(?:next|postcss|tailwind|jest|vitest|eslint|babel)\.config\.[^/]+$/i
  ];
  for (const f of sourceFiles) {
    if (standardEntries.some(re => re.test(f.relPath)) || (!production && TEST_FILE_RE.test(f.relPath))) {
      entries.add(f.relPath);
    }
  }
  if (entries.size === 0 && sourceFiles.length > 0) {
    entries.add(sourceFiles[0].relPath);
  }
  return entries;
}

function hasServerDirective(parsed) {
  if (!parsed?.program) return false;
  if (Array.isArray(parsed.program.directives) && parsed.program.directives.some(d => d?.value?.value === 'use server')) {
    return true;
  }
  for (const stmt of parsed.program.body || []) {
    if (stmt.type === 'ExpressionStatement' && (stmt.directive === 'use server' || stmt.expression?.value === 'use server')) {
      return true;
    }
    if (stmt.type !== 'ExpressionStatement') break;
  }
  return false;
}

function extractUnusedFileRecord(filePath, relPath, content, { includeFunctions = true } = {}) {
  const parsed = parseCodeAst(filePath, content);
  if (!parsed || !parsed.program) return null;

  const deadFns = includeFunctions
    ? findUnusedFunctionsInFile(filePath, content, { relPath, parsedAst: parsed })
    : [];

  const esm = extractEsmMetadata(parsed, content);
  const cjs = extractCjsMetadata(parsed, content);
  const allExports = [...esm.exports];
  const exportNamesSeen = new Set(allExports.map(e => e.name));
  for (const ce of cjs.cjsExports) {
    if (!exportNamesSeen.has(ce.name)) {
      exportNamesSeen.add(ce.name);
      allExports.push(ce);
    }
  }

  const importSpecs = esm.imports.map(imp => ({
    specifier: imp.specifier,
    names: Array.from(imp.names || []),
    line: imp.line,
    col: imp.col
  }));
  for (const req of cjs.requires) {
    const boundNames = cjs.importBindings.get(req.specifier) || new Set(['*']);
    importSpecs.push({
      specifier: req.specifier,
      names: Array.from(boundNames),
      line: req.line,
      col: req.col
    });
  }

  return {
    deadFns,
    exports: allExports,
    types: esm.types,
    importSpecs,
    hasUseServer: hasServerDirective(parsed)
  };
}

/**
 * Full pure-AST dead-code scan powered by `oxc-parser` (used as fallback when
 * Knip fails or is disabled, and merged for unexported dead functions).
 */
function scanAstUnusedCode(projectPath, {
  packageJson = null,
  production = false,
  includeEntryExports = false,
  ignoreTests = false,
  includeFunctions = true,
  functionsOnly = false,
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

  const sourceFiles = collectSourceFiles(root, { production, ignoreTests: functionsOnly ? ignoreTests : false });
  const ownCache = !astCache;
  const cacheSession = astCache || createAstProjectCache(root, { useCache });
  const functions = [];

  const oxcState = getOxcParser();
  if (!oxcState.available) {
    return {
      files: [],
      exports: [],
      types: [],
      functions: [],
      unlisted: [],
      unresolved: [],
      enumMembers: [],
      duplicates: [],
      incomplete: true,
      parserUnavailable: true,
      incompleteReason: `Native AST parser (oxc-parser) unavailable: ${oxcState.error?.message || 'module load failed'}`,
      astCache: cacheSession.getStats()
    };
  }

  if (functionsOnly) {
    for (const file of sourceFiles) {
      if (ignoreTests && TEST_FILE_RE.test(file.relPath)) continue;
      const { value: deadFns } = cacheSession.getOrCompute(
        'unused-fn',
        file.relPath,
        file.fullPath,
        (content) => findUnusedFunctionsInFile(file.fullPath, content, { relPath: file.relPath })
      );
      if (Array.isArray(deadFns)) functions.push(...deadFns);
    }
    if (ownCache) cacheSession.flush();
    return { functions, astCache: cacheSession.getStats() };
  }

  const fileRecords = new Map();
  const declaredDeps = new Set([
    ...Object.keys(pkg.dependencies || {}),
    ...Object.keys(pkg.devDependencies || {}),
    ...Object.keys(pkg.peerDependencies || {}),
    ...Object.keys(pkg.optionalDependencies || {})
  ]);

  const importedSymbolsByTarget = new Map();
  const unlisted = [];
  const unresolved = [];
  const seenUnlisted = new Set();
  const seenUnresolved = new Set();
  const fnFlagKey = includeFunctions ? 'fn:1' : 'fn:0';
  const tsResolver = loadTsPathResolver(root);
  const useServerEntries = [];

  for (const file of sourceFiles) {
    const { value: extracted } = cacheSession.getOrCompute(
      'unused-full',
      file.relPath,
      file.fullPath,
      (content) => extractUnusedFileRecord(file.fullPath, file.relPath, content, { includeFunctions }),
      { extraKey: fnFlagKey }
    );
    if (!extracted) continue;
    if (extracted.hasUseServer && !(production && TEST_FILE_RE.test(file.relPath))) {
      useServerEntries.push(file.relPath);
    }

    if (includeFunctions && !(ignoreTests && TEST_FILE_RE.test(file.relPath))) {
      functions.push(...(extracted.deadFns || []));
    }

    const localDeps = [];
    for (const imp of extracted.importSpecs || []) {
      if (imp.specifier.startsWith('.')) {
        const resolved = resolveRelativeTarget(file.fullPath, imp.specifier, root);
        if (!resolved) {
          const key = `${file.relPath}:${imp.specifier}`;
          if (!seenUnresolved.has(key)) {
            seenUnresolved.add(key);
            unresolved.push({ specifier: imp.specifier, file: file.relPath, line: imp.line, col: imp.col });
          }
          continue;
        }
        localDeps.push(resolved.relPath);
        const targetSet = importedSymbolsByTarget.get(resolved.relPath) || new Set();
        for (const sym of (imp.names || [])) targetSet.add(sym);
        importedSymbolsByTarget.set(resolved.relPath, targetSet);
      } else {
        const aliasResolved = tsResolver.resolve(imp.specifier, declaredDeps);
        if (aliasResolved) {
          localDeps.push(aliasResolved.relPath);
          const targetSet = importedSymbolsByTarget.get(aliasResolved.relPath) || new Set();
          for (const sym of (imp.names || [])) targetSet.add(sym);
          importedSymbolsByTarget.set(aliasResolved.relPath, targetSet);
          continue;
        }
        if (tsResolver.matchesAliasPattern(imp.specifier)) {
          const key = `${file.relPath}:${imp.specifier}`;
          if (!seenUnresolved.has(key)) {
            seenUnresolved.add(key);
            unresolved.push({ specifier: imp.specifier, file: file.relPath, line: imp.line, col: imp.col });
          }
          continue;
        }
        const pkgName = packageNameFromSpecifier(imp.specifier);
        if (pkgName && !declaredDeps.has(pkgName) && pkgName !== pkg.name) {
          const key = `${file.relPath}:${pkgName}`;
          if (!seenUnlisted.has(key)) {
            seenUnlisted.add(key);
            unlisted.push({ name: pkgName, file: file.relPath, line: imp.line, col: imp.col });
          }
        }
      }
    }

    fileRecords.set(file.relPath, {
      relPath: file.relPath,
      exports: extracted.exports || [],
      types: extracted.types || [],
      localDeps
    });
  }
  if (ownCache) cacheSession.flush();

  const entries = discoverAstEntries(root, pkg, sourceFiles, { production });
  for (const sEntry of useServerEntries) entries.add(sEntry);
  const visited = new Set();
  const queue = Array.from(entries);
  while (queue.length > 0) {
    const current = queue.shift();
    if (visited.has(current)) continue;
    visited.add(current);
    const rec = fileRecords.get(current);
    if (!rec) continue;
    for (const dep of rec.localDeps) {
      if (!visited.has(dep)) queue.push(dep);
    }
  }

  const unusedFiles = [];
  const unusedExports = [];
  const unusedTypes = [];

  for (const file of sourceFiles) {
    if (ignoreTests && TEST_FILE_RE.test(file.relPath)) continue;
    if (!visited.has(file.relPath)) {
      unusedFiles.push({ file: file.relPath });
      continue;
    }
    const isEntry = entries.has(file.relPath);
    if (isEntry && !includeEntryExports) continue;

    const rec = fileRecords.get(file.relPath);
    if (!rec) continue;
    const usedSymbols = importedSymbolsByTarget.get(file.relPath) || new Set();
    if (usedSymbols.has('*')) continue;

    for (const exp of rec.exports) {
      if (!usedSymbols.has(exp.name)) {
        unusedExports.push({ name: exp.name, file: file.relPath, line: exp.line, col: exp.col });
      }
    }
    for (const typ of rec.types) {
      if (!usedSymbols.has(typ.name)) {
        unusedTypes.push({ name: typ.name, kind: typ.kind || 'type', file: file.relPath, line: typ.line, col: typ.col });
      }
    }
  }

  return {
    files: unusedFiles,
    exports: unusedExports,
    types: unusedTypes,
    functions,
    unlisted,
    unresolved,
    enumMembers: [],
    duplicates: [],
    astCache: cacheSession.getStats()
  };
}

module.exports = {
  CODE_FILE_RE,
  TEST_FILE_RE,
  DECLARATION_FILE_RE,
  buildLineStarts,
  offsetToLineCol,
  collectPatternBindingNames,
  collectStatementBindingNames,
  getOxcParser,
  _resetOxcParserCache,
  parseCodeAst,
  collectSourceFiles,
  resolveFileCandidate,
  resolveRelativeTarget,
  loadTsPathResolver,
  hasServerDirective,
  packageNameFromSpecifier,
  discoverAstEntries,
  findUnusedFunctionsInFile,
  scanAstUnusedCode
};

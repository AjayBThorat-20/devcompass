// src/features/reachability/cross-lang.analyzer.js
//
// v6.5 Cross-Language Reachability IR (`RCH-01`–`RCH-05`):
// Extends reachability evidence beyond JS/TS to Python and Go (with explicit
// uncertainty bounds whenever dynamic imports or reflection obscure call paths).

const fs = require('fs');
const path = require('path');

const SKIP_DIRS = new Set(['node_modules', '.git', '.venv', 'venv', '__pycache__', 'dist', 'build', 'target', 'vendor']);

function collectFilesByExtension(rootDir, exts, maxFiles = 1500) {
  const results = [];
  function walk(dir) {
    if (results.length >= maxFiles) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (results.length >= maxFiles) return;
      if (SKIP_DIRS.has(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile() && exts.includes(path.extname(entry.name).toLowerCase())) {
        results.push(abs);
      }
    }
  }
  walk(rootDir);
  return results;
}

function normalizePythonImportName(raw) {
  return String(raw || '').trim().toLowerCase().replace(/[-_.]+/g, '-');
}

function scanPythonFile(content) {
  const imports = []; // { pkgNorm, alias, symbol }
  const calls = new Set();
  let hasDynamicImport = false;
  const lines = String(content || '').split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;

    if (/\b(?:importlib\.import_module|__import__|exec|eval)\s*\(/.test(line)) {
      hasDynamicImport = true;
    }

    const fromMatch = line.match(/^from\s+([a-zA-Z0-9_.]+)\s+import\s+(.+)$/);
    if (fromMatch) {
      const rootMod = fromMatch[1].split('.')[0];
      const modNorm = normalizePythonImportName(rootMod);
      const specs = fromMatch[2].split(',').map(s => s.trim()).filter(Boolean);
      for (const spec of specs) {
        if (spec === '*') {
          hasDynamicImport = true;
          imports.push({ pkgNorm: modNorm, alias: null, symbol: '*', line: i + 1 });
          continue;
        }
        const asMatch = spec.match(/^([a-zA-Z0-9_]+)(?:\s+as\s+([a-zA-Z0-9_]+))?$/);
        if (asMatch) {
          imports.push({ pkgNorm: modNorm, alias: asMatch[2] || asMatch[1], symbol: asMatch[1], line: i + 1 });
        }
      }
      continue;
    }

    const impMatch = line.match(/^import\s+(.+)$/);
    if (impMatch) {
      const specs = impMatch[1].split(',').map(s => s.trim()).filter(Boolean);
      for (const spec of specs) {
        const asMatch = spec.match(/^([a-zA-Z0-9_.]+)(?:\s+as\s+([a-zA-Z0-9_]+))?$/);
        if (asMatch) {
          const rootMod = asMatch[1].split('.')[0];
          imports.push({ pkgNorm: normalizePythonImportName(rootMod), alias: asMatch[2] || rootMod, symbol: null, line: i + 1 });
        }
      }
      continue;
    }

    const attrCalls = line.matchAll(/\b([a-zA-Z_][a-zA-Z0-9_]*)\.([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/g);
    for (const m of attrCalls) calls.add(`${m[1]}.${m[2]}`);

    const directCalls = line.matchAll(/\b([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/g);
    for (const m of directCalls) calls.add(m[1]);
  }

  return { imports, calls: Array.from(calls), hasDynamicImport };
}

function resolveGoDefaultAlias(pkgPath) {
  const parts = String(pkgPath || '').split('/').filter(Boolean);
  if (parts.length === 0) return '';
  let last = parts[parts.length - 1];
  if (/^v\d+$/.test(last) && parts.length >= 2) {
    last = parts[parts.length - 2];
  }
  return last.replace(/\.v\d+$/i, '');
}

function scanGoFile(content) {
  const imports = []; // { pkgPath, alias, isMain }
  const calls = [];
  let hasReflection = false;
  const text = String(content || '');
  const isMain = /^\s*package\s+main\b/m.test(text);

  if (/\breflect\.(?:ValueOf|TypeOf|MethodByName)\b/.test(text)) {
    hasReflection = true;
  }

  const singleMatch = text.matchAll(/^\s*import\s+(?:([a-zA-Z_][a-zA-Z0-9_]*|\.)\s+)?"([^"]+)"/gm);
  for (const m of singleMatch) {
    const pkgPath = m[2];
    const defaultAlias = resolveGoDefaultAlias(pkgPath);
    imports.push({ pkgPath, alias: m[1] || defaultAlias });
  }

  const blockMatch = text.matchAll(/import\s*\(([\s\S]*?)\)/gm);
  for (const bm of blockMatch) {
    const blockLines = bm[1].split(/\r?\n/);
    for (const bl of blockLines) {
      const m = bl.trim().match(/^(?:([a-zA-Z_][a-zA-Z0-9_]*|\.)\s+)?"([^"]+)"/);
      if (m) {
        const pkgPath = m[2];
        const defaultAlias = resolveGoDefaultAlias(pkgPath);
        imports.push({ pkgPath, alias: m[1] || defaultAlias });
      }
    }
  }

  for (const m of text.matchAll(/\b([a-zA-Z_][a-zA-Z0-9_]*)\.([A-Z][a-zA-Z0-9_]*)\s*\(/g)) {
    calls.push(`${m[1]}.${m[2]}`);
  }

  return { isMain, imports, calls, hasReflection };
}

function analyzeCrossLangReachability(projectPath, options = {}) {
  const resolved = path.resolve(projectPath || process.cwd());
  const ecosystem = String(options.ecosystem || options.lang || 'python').toLowerCase();
  const targets = Array.isArray(options.targets) ? options.targets : [];

  if (ecosystem === 'python' || ecosystem === 'pypi') {
    const files = collectFilesByExtension(resolved, ['.py']);
    if (files.length === 0) {
      return {
        ecosystem: 'PyPI',
        coverageComplete: false,
        reason: 'No Python (.py) source files found to trace reachability',
        findings: targets.map(t => ({
          package: t.name,
          version: t.version || null,
          status: 'unknown',
          reachable: null,
          coverageComplete: false,
          evidence: [],
          reason: 'No Python source files found'
        }))
      };
    }

    const perFile = files.map(abs => ({
      file: path.relative(resolved, abs),
      ...scanPythonFile(fs.readFileSync(abs, 'utf8'))
    }));
    const anyDynamic = perFile.some(f => f.hasDynamicImport);

    const findings = targets.map(t => {
      const targetNorm = normalizePythonImportName(t.name);
      const targetSyms = Array.isArray(t.symbols) ? t.symbols : [];
      const evidence = [];
      let pkgImported = false;
      let symReached = false;

      for (const f of perFile) {
        const matchedImports = f.imports.filter(im => im.pkgNorm === targetNorm || im.pkgNorm === targetNorm.replace(/^python-/, ''));
        if (matchedImports.length > 0) {
          pkgImported = true;
          for (const im of matchedImports) {
            if (targetSyms.length > 0) {
              for (const sym of targetSyms) {
                if (im.symbol === sym && f.calls.includes(im.alias || sym)) symReached = true;
                if (!im.symbol && im.alias && f.calls.includes(`${im.alias}.${sym}`)) symReached = true;
              }
            }
            evidence.push({ file: f.file, line: im.line, chain: `${f.file} -> ${t.name}${im.symbol ? `.${im.symbol}` : ''}` });
          }
        }
      }

      if (!pkgImported && anyDynamic) {
        return {
          package: t.name,
          version: t.version || null,
          status: 'unknown',
          reachable: null,
          coverageComplete: false,
          evidence,
          reason: `Dynamic Python import pattern detected; cannot prove ${t.name} is unreachable`
        };
      }
      if (!pkgImported) {
        return {
          package: t.name,
          version: t.version || null,
          status: 'not-imported',
          reachable: false,
          coverageComplete: true,
          evidence: [],
          reason: `Package "${t.name}" is never imported in ${files.length} Python file(s)`
        };
      }
      if (targetSyms.length > 0) {
        return {
          package: t.name,
          version: t.version || null,
          status: symReached ? 'function-reachable' : (anyDynamic ? 'unknown' : 'function-not-reached'),
          reachable: symReached ? true : (anyDynamic ? null : false),
          coverageComplete: !anyDynamic || symReached,
          evidence,
          reason: symReached
            ? `Called vulnerable Python symbol(s): ${targetSyms.join(', ')}`
            : `Imported ${t.name} without direct call to vulnerable symbol(s): ${targetSyms.join(', ')}`
        };
      }
      return {
        package: t.name,
        version: t.version || null,
        status: 'package-reachable',
        reachable: true,
        coverageComplete: true,
        evidence,
        reason: `Imported directly in ${evidence[0].file}`
      };
    });

    return {
      ecosystem: 'PyPI',
      filesScanned: files.length,
      coverageComplete: !anyDynamic,
      findings
    };
  }

  if (ecosystem === 'go' || ecosystem === 'golang') {
    const files = collectFilesByExtension(resolved, ['.go']);
    if (files.length === 0) {
      return {
        ecosystem: 'Go',
        coverageComplete: false,
        reason: 'No Go (.go) source files found to trace reachability',
        findings: targets.map(t => ({
          package: t.name,
          version: t.version || null,
          status: 'unknown',
          reachable: null,
          coverageComplete: false,
          evidence: [],
          reason: 'No Go source files found'
        }))
      };
    }

    const perFile = files.map(abs => ({
      file: path.relative(resolved, abs),
      ...scanGoFile(fs.readFileSync(abs, 'utf8'))
    }));
    const anyReflect = perFile.some(f => f.hasReflection);

    const findings = targets.map(t => {
      const targetSyms = Array.isArray(t.symbols) ? t.symbols : [];
      const evidence = [];
      let pkgImported = false;
      let symReached = false;

      for (const f of perFile) {
        const matched = f.imports.filter(im => im.pkgPath === t.name || im.pkgPath.startsWith(`${t.name}/`));
        if (matched.length > 0) {
          pkgImported = true;
          for (const im of matched) {
            if (targetSyms.length > 0) {
              for (const sym of targetSyms) {
                if (f.calls.includes(`${im.alias}.${sym}`)) symReached = true;
              }
            }
            evidence.push({ file: f.file, line: 1, chain: `${f.file} -> ${im.pkgPath}` });
          }
        }
      }

      if (!pkgImported && anyReflect) {
        return {
          package: t.name,
          version: t.version || null,
          status: 'unknown',
          reachable: null,
          coverageComplete: false,
          evidence,
          reason: 'Reflection detected in Go source; reachability unconfirmed'
        };
      }
      if (!pkgImported) {
        return {
          package: t.name,
          version: t.version || null,
          status: 'not-imported',
          reachable: false,
          coverageComplete: true,
          evidence: [],
          reason: `Module "${t.name}" is never imported across ${files.length} Go file(s)`
        };
      }
      if (targetSyms.length > 0) {
        return {
          package: t.name,
          version: t.version || null,
          status: symReached ? 'function-reachable' : (anyReflect ? 'unknown' : 'function-not-reached'),
          reachable: symReached ? true : (anyReflect ? null : false),
          coverageComplete: !anyReflect || symReached,
          evidence,
          reason: symReached
            ? `Called Go symbol(s): ${targetSyms.join(', ')}`
            : `Imported Go module without calling vulnerable symbol(s): ${targetSyms.join(', ')}`
        };
      }
      return {
        package: t.name,
        version: t.version || null,
        status: 'package-reachable',
        reachable: true,
        coverageComplete: true,
        evidence,
        reason: `Imported directly in ${evidence[0].file}`
      };
    });

    return {
      ecosystem: 'Go',
      filesScanned: files.length,
      coverageComplete: !anyReflect,
      findings
    };
  }

  return {
    ecosystem,
    coverageComplete: false,
    reason: `Cross-language AST reachability is not supported for "${ecosystem}" yet; marking findings unknown`,
    findings: targets.map(t => ({
      package: t.name,
      version: t.version || null,
      status: 'unknown',
      reachable: null,
      coverageComplete: false,
      evidence: [],
      reason: `Unsupported reachability language: ${ecosystem}`
    }))
  };
}

module.exports = {
  analyzeCrossLangReachability,
  scanPythonFile,
  scanGoFile,
  normalizePythonImportName
};

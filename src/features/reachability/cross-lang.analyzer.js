// src/features/reachability/cross-lang.analyzer.js
//
// v6.5 / v7.0.1 Cross-Language Reachability IR (`RCH-01`–`RCH-05`, `P0-02`, `P1-08`):
// Extends reachability evidence beyond JS/TS to Python and Go with:
// - Distribution-to-module mapping (e.g. `PyYAML` -> `yaml`, `Pillow` -> `PIL`)
// - Python multiline parenthesized/backslash imports, aliases, re-exports, and
//   optional `python3 -B` AST parsing (never executing project code)
// - Go lexer-aware single/grouped/aliased/blank/dot imports and build constraints
// - Explicit tracking of file-count caps, read errors, parse errors, dynamic
//   imports/reflection, and unverified dependency internals
// - Conservative failure semantics: negative results default to `unknown`
//   (`coverageComplete: false`) whenever completeness is unproven. Positive
//   findings are evidence only (`exploitable: false`).

const fs = require('fs');
const path = require('path');
const spawn = require('cross-spawn');

const SKIP_DIRS = new Set(['node_modules', '.git', '.venv', 'venv', '__pycache__', 'dist', 'build', 'target', 'vendor']);

const PY_DIST_TO_MODULES = Object.freeze({
  pyyaml: ['yaml', '_yaml'],
  pillow: ['pil'],
  'scikit-learn': ['sklearn'],
  'scikit-image': ['skimage'],
  beautifulsoup4: ['bs4'],
  'python-dateutil': ['dateutil'],
  'opencv-python': ['cv2'],
  'opencv-python-headless': ['cv2'],
  'opencv-contrib-python': ['cv2'],
  'psycopg2-binary': ['psycopg2'],
  attrs: ['attr', 'attrs'],
  protobuf: ['google', 'google-protobuf'],
  'typing-extensions': ['typing-extensions'],
  pycryptodome: ['crypto'],
  pycryptodomex: ['cryptodome'],
  pyjwt: ['jwt'],
  pyopenssl: ['openssl'],
  pymongo: ['pymongo', 'bson', 'gridfs'],
  'python-dotenv': ['dotenv'],
  'python-jose': ['jose'],
  'python-multipart': ['multipart'],
  'python-magic': ['magic'],
  dnspython: ['dns'],
  'ruamel-yaml': ['ruamel'],
  'websocket-client': ['websocket'],
  gitpython: ['git'],
  wxpython: ['wx'],
  biopython: ['bio'],
  'discord-py': ['discord'],
  pygments: ['pygments'],
  markupsafe: ['markupsafe'],
  werkzeug: ['werkzeug'],
  pyasn1: ['pyasn1'],
  msgpack: ['msgpack'],
  urllib3: ['urllib3'],
  certifi: ['certifi'],
  cryptography: ['cryptography'],
  jinja2: ['jinja2'],
  flask: ['flask'],
  django: ['django'],
  fastapi: ['fastapi'],
  requests: ['requests'],
  httpx: ['httpx'],
  aiohttp: ['aiohttp'],
  sqlalchemy: ['sqlalchemy'],
  pydantic: ['pydantic'],
  numpy: ['numpy'],
  pandas: ['pandas']
});

const PYTHON_AST_HELPER = `
import ast, json, sys
payload = json.load(sys.stdin)
out = []
DYNAMIC_NAMES = {"__import__", "exec", "eval", "getattr", "globals", "locals"}
for item in payload:
    src = item["source"]
    imports = []
    calls = []
    has_dynamic = False
    dynamic_reasons = []
    parse_error = None
    try:
        tree = ast.parse(src, filename=item["file"])
    except SyntaxError as e:
        out.append({"file": item["file"], "imports": [], "calls": [], "hasDynamicImport": True, "dynamicReasons": [], "parseError": f"{e.msg} (line {e.lineno})"})
        continue
    except Exception as e:
        out.append({"file": item["file"], "imports": [], "calls": [], "hasDynamicImport": True, "dynamicReasons": [], "parseError": str(e)})
        continue
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                imports.append({"module": alias.name, "alias": alias.asname or alias.name.split(".")[0], "symbol": None, "level": 0, "line": getattr(node, "lineno", 1)})
        elif isinstance(node, ast.ImportFrom):
            mod = node.module or ""
            level = getattr(node, "level", 0) or 0
            for alias in node.names:
                if alias.name == "*":
                    has_dynamic = True
                    dynamic_reasons.append(f"wildcard-import:{mod or '.'}")
                imports.append({"module": mod, "alias": None if alias.name == "*" else (alias.asname or alias.name), "symbol": alias.name, "level": level, "line": getattr(node, "lineno", 1)})
        elif isinstance(node, ast.Call):
            fn = node.func
            if isinstance(fn, ast.Name):
                calls.append(fn.id)
                if fn.id in DYNAMIC_NAMES:
                    has_dynamic = True
                    dynamic_reasons.append(f"dynamic-call:{fn.id}")
            elif isinstance(fn, ast.Attribute):
                parts = []
                cur = fn
                while isinstance(cur, ast.Attribute):
                    parts.append(cur.attr)
                    cur = cur.value
                if isinstance(cur, ast.Name):
                    parts.append(cur.id)
                    dotted = ".".join(reversed(parts))
                    calls.append(dotted)
                    calls.append(f"{parts[-1]}.{parts[0]}") if len(parts) >= 2 else None
                    if dotted.endswith("import_module") or dotted.startswith("importlib.") or dotted == "sys.modules.get":
                        has_dynamic = True
                        dynamic_reasons.append(f"dynamic-call:{dotted}")
        elif isinstance(node, ast.Attribute):
            if isinstance(node.value, ast.Name) and node.value.id == "sys" and node.attr == "modules":
                has_dynamic = True
                dynamic_reasons.append("sys.modules")
    out.append({
        "file": item["file"],
        "imports": imports,
        "calls": sorted(set(calls)),
        "hasDynamicImport": has_dynamic,
        "dynamicReasons": sorted(set(dynamic_reasons)),
        "parseError": parse_error
    })
print(json.dumps(out))
`;

let _pythonAvailable = null;

function isPythonAvailable() {
  if (_pythonAvailable !== null) return _pythonAvailable;
  try {
    const res = spawn.sync('python3', ['-B', '-c', 'import ast,json'], { timeout: 3000, encoding: 'utf8', windowsHide: true });
    _pythonAvailable = !res.error && res.status === 0;
  } catch {
    _pythonAvailable = false;
  }
  return _pythonAvailable;
}

function normalizePythonImportName(raw) {
  return String(raw || '').trim().toLowerCase().replace(/[-_.]+/g, '-');
}

function getCandidatePythonModules(distName) {
  const norm = normalizePythonImportName(distName);
  const candidates = new Set([norm]);
  let mappingKnown = false;
  if (PY_DIST_TO_MODULES[norm]) {
    mappingKnown = true;
    for (const m of PY_DIST_TO_MODULES[norm]) {
      candidates.add(normalizePythonImportName(m));
    }
  }
  if (norm.startsWith('python-')) {
    candidates.add(norm.slice('python-'.length));
  }
  if (norm.startsWith('py') && norm.length > 3) {
    candidates.add(norm.slice(2));
  }
  return { candidates, mappingKnown };
}

function collectFilesByExtension(rootDir, exts, maxFiles = 1500) {
  const results = [];
  const readErrors = [];
  let truncated = false;

  function walk(dir) {
    if (results.length >= maxFiles) {
      truncated = true;
      return;
    }
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      readErrors.push({ path: path.relative(rootDir, dir) || '.', error: err.message });
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (results.length >= maxFiles) {
          truncated = true;
          return;
        }
        walk(abs);
      } else if (entry.isFile() && exts.includes(path.extname(entry.name).toLowerCase())) {
        if (results.length >= maxFiles) {
          truncated = true;
          return;
        }
        results.push(abs);
      }
    }
  }

  walk(rootDir);
  return { files: results, readErrors, truncated };
}

/**
 * Strips Python comments and string contents while keeping newlines and
 * statement delimiters so the JS fallback tokenizer handles triple-quoted
 * strings, comments containing `import`, and multiline continuations cleanly.
 */
function stripPythonStringsAndComments(content) {
  const src = String(content || '');
  let out = '';
  let i = 0;
  let parseError = null;

  while (i < src.length) {
    const ch = src[i];
    if (ch === '#') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const triple = src.slice(i, i + 3) === ch.repeat(3);
      const delim = triple ? ch.repeat(3) : ch;
      i += delim.length;
      let closed = false;
      while (i < src.length) {
        if (src[i] === '\\' && i + 1 < src.length) {
          if (src[i + 1] === '\n') out += '\n';
          i += 2;
          continue;
        }
        if (src.slice(i, i + delim.length) === delim) {
          i += delim.length;
          closed = true;
          break;
        }
        if (src[i] === '\n') out += '\n';
        i++;
      }
      if (!closed) parseError = 'Unterminated Python string literal';
      out += '""';
      continue;
    }
    out += ch;
    i++;
  }
  return { code: out, parseError };
}

function joinPythonLogicalLines(code) {
  const logical = [];
  let current = '';
  let startLine = 1;
  let parenDepth = 0;
  let lineNum = 1;

  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    if (ch === '\\' && code[i + 1] === '\n') {
      current += ' ';
      i++;
      lineNum++;
      continue;
    }
    if (ch === '\\' && code[i + 1] === '\r' && code[i + 2] === '\n') {
      current += ' ';
      i += 2;
      lineNum++;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') parenDepth++;
    else if (ch === ')' || ch === ']' || ch === '}') parenDepth = Math.max(0, parenDepth - 1);

    if (ch === '\n' && parenDepth === 0) {
      if (current.trim()) logical.push({ line: startLine, text: current.trim() });
      current = '';
      lineNum++;
      startLine = lineNum;
      continue;
    }
    if (ch === '\n') {
      current += ' ';
      lineNum++;
      continue;
    }
    if (ch === ';' && parenDepth === 0) {
      if (current.trim()) logical.push({ line: startLine, text: current.trim() });
      current = '';
      continue;
    }
    if (ch !== '\r') current += ch;
  }
  if (current.trim()) logical.push({ line: startLine, text: current.trim() });
  return { logical, unbalancedParens: parenDepth !== 0 };
}

function scanPythonFile(content) {
  const imports = []; // { pkgNorm, module, alias, symbol, level, line }
  const calls = new Set();
  const dynamicReasons = [];
  const { code, parseError: strErr } = stripPythonStringsAndComments(content);
  const { logical, unbalancedParens } = joinPythonLogicalLines(code);
  const parseError = strErr || (unbalancedParens ? 'Unbalanced brackets/parentheses in Python source' : null);

  for (const stmt of logical) {
    const line = stmt.text;
    if (!line) continue;

    if (/\b(?:importlib\.import_module|__import__|exec|eval|getattr|globals|locals)\s*\(/.test(line)) {
      dynamicReasons.push('dynamic-call');
    }
    if (/\bsys\.modules\b/.test(line)) {
      dynamicReasons.push('sys.modules');
    }

    const fromMatch = line.match(/^from\s+(\.*)([a-zA-Z0-9_.]*)\s+import\s+(.+)$/);
    if (fromMatch) {
      const level = fromMatch[1].length;
      const module = fromMatch[2] || '';
      const rootMod = module ? module.split('.')[0] : '';
      const modNorm = normalizePythonImportName(rootMod);
      let importBody = fromMatch[3].trim();
      if (importBody.startsWith('(') && importBody.endsWith(')')) {
        importBody = importBody.slice(1, -1);
      }
      const specs = importBody.split(',').map(s => s.trim()).filter(Boolean);
      for (const spec of specs) {
        if (spec === '*') {
          dynamicReasons.push(`wildcard-import:${module || '.'}`);
          imports.push({ pkgNorm: modNorm, module, alias: null, symbol: '*', level, line: stmt.line });
          continue;
        }
        const asMatch = spec.match(/^([a-zA-Z0-9_]+)(?:\s+as\s+([a-zA-Z0-9_]+))?$/);
        if (asMatch) {
          imports.push({
            pkgNorm: modNorm,
            module,
            alias: asMatch[2] || asMatch[1],
            symbol: asMatch[1],
            level,
            line: stmt.line
          });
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
          imports.push({
            pkgNorm: normalizePythonImportName(rootMod),
            module: asMatch[1],
            alias: asMatch[2] || rootMod,
            symbol: null,
            level: 0,
            line: stmt.line
          });
        }
      }
      continue;
    }

    const attrCalls = line.matchAll(/\b([a-zA-Z_][a-zA-Z0-9_.]*)\.([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/g);
    for (const m of attrCalls) {
      const root = m[1].split('.')[0];
      calls.add(`${m[1]}.${m[2]}`);
      calls.add(`${root}.${m[2]}`);
    }
    const directCalls = line.matchAll(/\b([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/g);
    for (const m of directCalls) calls.add(m[1]);
  }

  return {
    imports,
    calls: Array.from(calls),
    hasDynamicImport: dynamicReasons.length > 0 || Boolean(parseError),
    dynamicReasons: Array.from(new Set(dynamicReasons)),
    parseError
  };
}

function parsePythonFilesWithAst(fileItems) {
  if (!fileItems || fileItems.length === 0) return null;
  try {
    const res = spawn.sync('python3', ['-B', '-c', PYTHON_AST_HELPER], {
      input: JSON.stringify(fileItems),
      encoding: 'utf8',
      timeout: 10000,
      maxBuffer: 20 * 1024 * 1024,
      windowsHide: true
    });
    if (res.error || res.status !== 0 || !res.stdout) return null;
    const parsed = JSON.parse(res.stdout);
    if (!Array.isArray(parsed)) return null;
    return parsed.map(entry => ({
      file: entry.file,
      imports: (entry.imports || []).map(im => ({
        ...im,
        pkgNorm: normalizePythonImportName((im.module || '').split('.')[0])
      })),
      calls: entry.calls || [],
      hasDynamicImport: Boolean(entry.hasDynamicImport || entry.parseError),
      dynamicReasons: entry.dynamicReasons || [],
      parseError: entry.parseError || null
    }));
  } catch {
    return null;
  }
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

/**
 * Lexer-aware Go comment/string stripper that tracks brace/paren balance and
 * extracts `//go:build` / `// +build` / `//go:linkname` directives.
 */
function stripGoCommentsAndCollectDirectives(content) {
  const src = String(content || '');
  let out = '';
  let i = 0;
  let hasBuildConstraints = false;
  let hasLinkname = false;
  let braceDepth = 0;
  let parenDepth = 0;
  let parseError = null;

  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];

    if (ch === '/' && next === '/') {
      const start = i;
      while (i < src.length && src[i] !== '\n') i++;
      const comment = src.slice(start, i);
      if (/^\/\/\s*(?:go:build|\+build)\b/.test(comment)) hasBuildConstraints = true;
      if (/^\/\/\s*go:linkname\b/.test(comment)) hasLinkname = true;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      let closed = false;
      while (i < src.length) {
        if (src[i] === '*' && src[i + 1] === '/') {
          i += 2;
          closed = true;
          break;
        }
        if (src[i] === '\n') out += '\n';
        i++;
      }
      if (!closed) parseError = 'Unterminated Go block comment';
      out += ' ';
      continue;
    }
    if (ch === '"') {
      out += ch;
      i++;
      let closed = false;
      while (i < src.length) {
        if (src[i] === '\\' && i + 1 < src.length) {
          out += src[i] + src[i + 1];
          i += 2;
          continue;
        }
        out += src[i];
        if (src[i] === '"') {
          i++;
          closed = true;
          break;
        }
        if (src[i] === '\n') break;
        i++;
      }
      if (!closed) parseError = 'Unterminated Go string literal';
      continue;
    }
    if (ch === '`') {
      out += '"';
      i++;
      let closed = false;
      while (i < src.length) {
        if (src[i] === '`') {
          i++;
          closed = true;
          break;
        }
        out += src[i] === '\n' ? '\n' : ' ';
        i++;
      }
      out += '"';
      if (!closed) parseError = 'Unterminated Go raw string literal';
      continue;
    }
    if (ch === "'") {
      i++;
      while (i < src.length) {
        if (src[i] === '\\' && i + 1 < src.length) {
          i += 2;
          continue;
        }
        if (src[i] === "'") {
          i++;
          break;
        }
        if (src[i] === '\n') break;
        i++;
      }
      out += "''";
      continue;
    }
    if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth--;
    else if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth--;
    if (braceDepth < 0 || parenDepth < 0) parseError = 'Unbalanced Go braces or parentheses';
    out += ch;
    i++;
  }
  if (braceDepth !== 0 || parenDepth !== 0) parseError = parseError || 'Unbalanced Go braces or parentheses';

  return { code: out, hasBuildConstraints, hasLinkname, parseError };
}

function scanGoFile(content) {
  const imports = []; // { pkgPath, alias, isDot, isBlank }
  const calls = [];
  const unqualifiedCalls = [];
  const { code, hasBuildConstraints, hasLinkname, parseError } = stripGoCommentsAndCollectDirectives(content);
  const isMain = /^\s*package\s+main\b/m.test(code);
  const hasReflection = /\breflect\.(?:ValueOf|TypeOf|MethodByName|Call|Select)\b/.test(code);
  const hasUnsafe = /\bunsafe\.(?:Pointer|Slice|String|Add)\b/.test(code);

  const singleMatch = code.matchAll(/^\s*import\s+(?:([a-zA-Z_][a-zA-Z0-9_]*|\.)\s+)?"([^"]+)"/gm);
  for (const m of singleMatch) {
    const pkgPath = m[2];
    const explicitAlias = m[1] || null;
    const defaultAlias = resolveGoDefaultAlias(pkgPath);
    imports.push({
      pkgPath,
      alias: explicitAlias || defaultAlias,
      isDot: explicitAlias === '.',
      isBlank: explicitAlias === '_'
    });
  }

  const blockMatch = code.matchAll(/\bimport\s*\(([\s\S]*?)\)/gm);
  for (const bm of blockMatch) {
    const blockLines = bm[1].split(/\r?\n/);
    for (const bl of blockLines) {
      const m = bl.trim().match(/^(?:([a-zA-Z_][a-zA-Z0-9_]*|\.)\s+)?"([^"]+)"/);
      if (m) {
        const pkgPath = m[2];
        const explicitAlias = m[1] || null;
        const defaultAlias = resolveGoDefaultAlias(pkgPath);
        imports.push({
          pkgPath,
          alias: explicitAlias || defaultAlias,
          isDot: explicitAlias === '.',
          isBlank: explicitAlias === '_'
        });
      }
    }
  }

  // Strip quoted strings before scanning call sites so string literals don't create false calls
  const codeNoStrings = code.replace(/"(?:\\.|[^"\\])*"/g, '""');

  for (const m of codeNoStrings.matchAll(/\b([a-zA-Z_][a-zA-Z0-9_]*)\.([A-Za-z_][a-zA-Z0-9_]*)\s*\(/g)) {
    calls.push(`${m[1]}.${m[2]}`);
  }
  const KEYWORDS = new Set(['if', 'for', 'switch', 'select', 'func', 'return', 'defer', 'go', 'make', 'new', 'len', 'cap', 'append', 'copy', 'delete', 'close', 'panic', 'recover', 'print', 'println', 'complex', 'real', 'imag', 'clear', 'min', 'max']);
  for (const m of codeNoStrings.matchAll(/(?<![.\w])([A-Z][a-zA-Z0-9_]*)\s*\(/g)) {
    if (!KEYWORDS.has(m[1])) unqualifiedCalls.push(m[1]);
  }
  // Ignore func declarations when counting unqualified calls
  const declaredFuncs = new Set();
  for (const m of codeNoStrings.matchAll(/\bfunc\s+([A-Z][a-zA-Z0-9_]*)\s*\(/g)) {
    declaredFuncs.add(m[1]);
  }
  const filteredUnqualified = unqualifiedCalls.filter(c => !declaredFuncs.has(c));

  const hasBlankImports = imports.some(im => im.isBlank);
  const hasDotImports = imports.some(im => im.isDot);

  return {
    isMain,
    imports,
    calls: Array.from(new Set(calls)),
    unqualifiedCalls: Array.from(new Set(filteredUnqualified)),
    hasReflection,
    hasUnsafe,
    hasLinkname,
    hasBuildConstraints,
    hasBlankImports,
    hasDotImports,
    parseError
  };
}

function readGoModulePath(projectPath) {
  try {
    const goModPath = path.join(projectPath, 'go.mod');
    if (!fs.existsSync(goModPath)) return null;
    const text = fs.readFileSync(goModPath, 'utf8');
    const m = text.match(/^\s*module\s+(\S+)/m);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

function buildUnknownFinding(target, reason, coverageReasons = [], evidence = []) {
  return {
    package: target.name,
    version: target.version || null,
    status: 'unknown',
    reachable: null,
    exploitable: false,
    coverageComplete: false,
    coverageReasons: Array.from(new Set(coverageReasons.filter(Boolean))),
    evidence,
    reason
  };
}

function analyzePythonReachability(resolved, targets, options = {}) {
  const maxFiles = Number.isInteger(options.maxFiles) ? options.maxFiles : 1500;
  const { files, readErrors, truncated } = collectFilesByExtension(resolved, ['.py'], maxFiles);
  const globalGaps = [];

  if (truncated) globalGaps.push(`file-cap-reached:${maxFiles}`);
  if (readErrors.length > 0) globalGaps.push(`read-errors:${readErrors.length}`);

  if (Array.isArray(options.entrypoints) && options.entrypoints.length > 0) {
    const missing = options.entrypoints.filter(ep => !fs.existsSync(path.resolve(resolved, ep)));
    if (missing.length > 0) globalGaps.push(`missing-entrypoints:${missing.join(',')}`);
  }

  if (files.length === 0) {
    globalGaps.push('no-source-files');
    return {
      ecosystem: 'PyPI',
      parserMode: 'none',
      filesScanned: 0,
      coverageComplete: false,
      coverageReasons: globalGaps,
      reason: 'No Python (.py) source files found to trace reachability',
      findings: targets.map(t => buildUnknownFinding(t, 'No Python source files found', globalGaps))
    };
  }

  const rawItems = [];
  for (const abs of files) {
    try {
      rawItems.push({ file: path.relative(resolved, abs), source: fs.readFileSync(abs, 'utf8') });
    } catch (err) {
      readErrors.push({ path: path.relative(resolved, abs), error: err.message });
    }
  }
  if (readErrors.length > 0 && !globalGaps.some(g => g.startsWith('read-errors:'))) {
    globalGaps.push(`read-errors:${readErrors.length}`);
  }

  const useAst = options.useNativeParser !== false && isPythonAvailable();
  const astResults = useAst ? parsePythonFilesWithAst(rawItems) : null;
  const parserMode = astResults ? 'python-ast' : 'js-heuristic';
  if (!astResults) globalGaps.push('js-heuristic-parser');

  const perFile = astResults || rawItems.map(item => ({
    file: item.file,
    ...scanPythonFile(item.source)
  }));

  const parseErrorFiles = perFile.filter(f => f.parseError);
  if (parseErrorFiles.length > 0) globalGaps.push(`parse-errors:${parseErrorFiles.length}`);
  const anyDynamic = perFile.some(f => f.hasDynamicImport);
  if (anyDynamic) globalGaps.push('dynamic-import-or-dispatch');
  if (options.assumeClosedWorld !== true) {
    globalGaps.push('dependency-internals-unverified');
  }

  // Build local module map for 1-hop/transitive re-export tracing
  const localModMap = new Map();
  for (const f of perFile) {
    const modKey = normalizePythonImportName(
      f.file.replace(/\\/g, '/').replace(/\.py$/, '').replace(/\/__init__$/, '').replace(/\//g, '.')
    );
    localModMap.set(modKey, f);
    const baseKey = normalizePythonImportName(path.basename(f.file, '.py'));
    if (!localModMap.has(baseKey)) localModMap.set(baseKey, f);
  }

  const findings = targets.map(t => {
    const { candidates: targetMods, mappingKnown } = getCandidatePythonModules(t.name);
    const targetSyms = Array.isArray(t.symbols) ? t.symbols : [];
    const evidence = [];
    const reexportedSymbols = new Map(); // localFileKey -> Set<sym>
    let pkgImported = false;
    let symReached = false;

    const matchesTarget = (im) => {
      const rootNorm = normalizePythonImportName((im.module || im.pkgNorm || '').split('.')[0]);
      if (rootNorm && targetMods.has(rootNorm)) return true;
      const fullNorm = normalizePythonImportName(im.module || '');
      if (fullNorm && targetMods.has(fullNorm)) return true;
      return false;
    };

    for (const f of perFile) {
      const matchedImports = f.imports.filter(matchesTarget);
      if (matchedImports.length > 0) {
        pkgImported = true;
        for (const im of matchedImports) {
          const symLabel = im.symbol && im.symbol !== '*' ? `.${im.symbol}` : '';
          evidence.push({ file: f.file, line: im.line || 1, chain: `${f.file} -> ${t.name}${symLabel}` });
          if (im.symbol && im.symbol !== '*') {
            const modKey = normalizePythonImportName(path.basename(f.file, '.py'));
            if (!reexportedSymbols.has(modKey)) reexportedSymbols.set(modKey, new Map());
            reexportedSymbols.get(modKey).set(im.alias || im.symbol, im.symbol);
          }
          if (targetSyms.length > 0) {
            for (const sym of targetSyms) {
              if (im.symbol === sym && (f.calls.includes(im.alias || sym) || f.calls.includes(sym))) {
                symReached = true;
              }
              if (im.symbol === '*' && f.calls.includes(sym)) {
                symReached = true;
              }
              if (!im.symbol && im.alias && (f.calls.includes(`${im.alias}.${sym}`) || f.calls.includes(`${im.module}.${sym}`))) {
                symReached = true;
              }
            }
          }
        }
      }
    }

    // Re-export propagation: if `app.py` does `from helpers import load; load(...)`
    // (including aliased re-exports like `from yaml import load as safe_wrapper`)
    // and `helpers.py` imported `load` from target package
    if (pkgImported && targetSyms.length > 0 && !symReached) {
      for (const f of perFile) {
        for (const im of f.imports) {
          if (!im.module) continue;
          const srcKey = normalizePythonImportName(im.module.split('.').pop());
          const exported = reexportedSymbols.get(srcKey);
          const origSym = exported ? exported.get(im.symbol) : null;
          if (origSym && targetSyms.includes(origSym)) {
            if (f.calls.includes(im.alias || im.symbol)) {
              symReached = true;
              evidence.push({ file: f.file, line: im.line || 1, chain: `${f.file} -> ${im.module}.${im.symbol} -> ${t.name}.${origSym}` });
            }
          }
        }
      }
    }

    // Positive findings are evidence only (never prove exploitability)
    if (pkgImported && (targetSyms.length === 0 || symReached)) {
      return {
        package: t.name,
        version: t.version || null,
        status: targetSyms.length > 0 ? 'function-reachable' : 'package-reachable',
        reachable: true,
        exploitable: false,
        coverageComplete: globalGaps.length === 0,
        coverageReasons: [...globalGaps],
        evidence,
        reason: targetSyms.length > 0
          ? `Called vulnerable Python symbol(s): ${targetSyms.join(', ')} (evidence only; exploitability not proven)`
          : `Imported directly in ${evidence[0].file}`
      };
    }

    // Negative results fail conservatively to `unknown` whenever any gap exists
    const findingGaps = [...globalGaps];
    if (!pkgImported && !mappingKnown) {
      findingGaps.push('unknown-distribution-mapping');
    }
    if (findingGaps.length > 0) {
      const reason = pkgImported
        ? `Imported ${t.name} without direct call to [${targetSyms.join(', ')}], but negative reachability is unproven (${findingGaps.join(', ')})`
        : `Package "${t.name}" not directly imported, but absence is unproven (${findingGaps.join(', ')})`;
      return buildUnknownFinding(t, reason, findingGaps, evidence);
    }

    if (!pkgImported) {
      return {
        package: t.name,
        version: t.version || null,
        status: 'not-imported',
        reachable: false,
        exploitable: false,
        coverageComplete: true,
        coverageReasons: [],
        evidence: [],
        reason: `Package "${t.name}" is never imported in ${files.length} Python file(s)`
      };
    }

    return {
      package: t.name,
      version: t.version || null,
      status: 'function-not-reached',
      reachable: false,
      exploitable: false,
      coverageComplete: true,
      coverageReasons: [],
      evidence,
      reason: `Imported ${t.name} without calling vulnerable symbol(s): ${targetSyms.join(', ')}`
    };
  });

  return {
    ecosystem: 'PyPI',
    parserMode,
    filesScanned: files.length,
    coverageComplete: globalGaps.length === 0,
    coverageReasons: globalGaps,
    findings
  };
}

function analyzeGoReachability(resolved, targets, options = {}) {
  const maxFiles = Number.isInteger(options.maxFiles) ? options.maxFiles : 1500;
  const { files, readErrors, truncated } = collectFilesByExtension(resolved, ['.go'], maxFiles);
  const globalGaps = ['go-type-resolution-unavailable'];
  const modulePath = readGoModulePath(resolved);

  if (truncated) globalGaps.push(`file-cap-reached:${maxFiles}`);
  if (readErrors.length > 0) globalGaps.push(`read-errors:${readErrors.length}`);
  if (Array.isArray(options.entrypoints) && options.entrypoints.length > 0) {
    const missing = options.entrypoints.filter(ep => !fs.existsSync(path.resolve(resolved, ep)));
    if (missing.length > 0) globalGaps.push(`missing-entrypoints:${missing.join(',')}`);
  }
  if (options.assumeClosedWorld !== true) {
    globalGaps.push('dependency-internals-unverified');
  }

  if (files.length === 0) {
    globalGaps.push('no-source-files');
    return {
      ecosystem: 'Go',
      parserMode: 'none',
      modulePath,
      filesScanned: 0,
      coverageComplete: false,
      coverageReasons: globalGaps,
      reason: 'No Go (.go) source files found to trace reachability',
      findings: targets.map(t => buildUnknownFinding(t, 'No Go source files found', globalGaps))
    };
  }

  const perFile = [];
  for (const abs of files) {
    try {
      perFile.push({
        file: path.relative(resolved, abs),
        ...scanGoFile(fs.readFileSync(abs, 'utf8'))
      });
    } catch (err) {
      readErrors.push({ path: path.relative(resolved, abs), error: err.message });
    }
  }
  if (readErrors.length > 0 && !globalGaps.some(g => g.startsWith('read-errors:'))) {
    globalGaps.push(`read-errors:${readErrors.length}`);
  }

  if (perFile.some(f => f.parseError)) globalGaps.push('parse-errors');
  if (perFile.some(f => f.hasReflection)) globalGaps.push('reflection-detected');
  if (perFile.some(f => f.hasUnsafe || f.hasLinkname)) globalGaps.push('unsafe-or-linkname');
  if (perFile.some(f => f.hasBuildConstraints)) globalGaps.push('build-constraints-present');
  if (perFile.some(f => f.hasBlankImports)) globalGaps.push('blank-import-init-side-effects');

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
          if (im.isBlank) {
            evidence.push({ file: f.file, line: 1, chain: `${f.file} -> _ "${im.pkgPath}" (init side effects)` });
            continue;
          }
          if (targetSyms.length > 0) {
            for (const sym of targetSyms) {
              if (im.isDot && f.unqualifiedCalls.includes(sym)) symReached = true;
              else if (!im.isDot && f.calls.includes(`${im.alias}.${sym}`)) symReached = true;
            }
          }
          const via = im.isDot ? `. "${im.pkgPath}"` : `"${im.pkgPath}"`;
          evidence.push({ file: f.file, line: 1, chain: `${f.file} -> ${via}` });
        }
      }
    }

    if (pkgImported && (targetSyms.length === 0 || symReached)) {
      return {
        package: t.name,
        version: t.version || null,
        status: targetSyms.length > 0 ? 'function-reachable' : 'package-reachable',
        reachable: true,
        exploitable: false,
        coverageComplete: false,
        coverageReasons: [...globalGaps],
        evidence,
        reason: targetSyms.length > 0
          ? `Called Go symbol(s): ${targetSyms.join(', ')} (evidence only; exploitability not proven)`
          : `Imported directly in ${evidence[0].file}`
      };
    }

    // Conservative P0-02 rule: Go lexer without full type/SSA analysis never
    // certifies a negative claim as complete.
    const reason = pkgImported
      ? `Imported Go module ${t.name} without direct matched call to [${targetSyms.join(', ')}], but negative reachability is unproven (${globalGaps.join(', ')})`
      : `Go module "${t.name}" not directly imported, but absence is unproven (${globalGaps.join(', ')})`;
    return buildUnknownFinding(t, reason, globalGaps, evidence);
  });

  return {
    ecosystem: 'Go',
    parserMode: 'go-lexer',
    modulePath,
    filesScanned: files.length,
    coverageComplete: false,
    coverageReasons: globalGaps,
    findings
  };
}

function analyzeCrossLangReachability(projectPath, options = {}) {
  const resolved = path.resolve(projectPath || process.cwd());
  const ecosystem = String(options.ecosystem || options.lang || 'python').toLowerCase();
  const targets = Array.isArray(options.targets) ? options.targets : [];

  if (ecosystem === 'python' || ecosystem === 'pypi') {
    return analyzePythonReachability(resolved, targets, options);
  }
  if (ecosystem === 'go' || ecosystem === 'golang') {
    return analyzeGoReachability(resolved, targets, options);
  }

  return {
    ecosystem,
    parserMode: 'unsupported',
    coverageComplete: false,
    coverageReasons: ['unsupported-language'],
    reason: `Cross-language AST reachability is not supported for "${ecosystem}" yet; marking findings unknown`,
    findings: targets.map(t => buildUnknownFinding(t, `Unsupported reachability language: ${ecosystem}`, ['unsupported-language']))
  };
}

module.exports = {
  PY_DIST_TO_MODULES,
  analyzeCrossLangReachability,
  scanPythonFile,
  scanGoFile,
  getCandidatePythonModules,
  normalizePythonImportName
};

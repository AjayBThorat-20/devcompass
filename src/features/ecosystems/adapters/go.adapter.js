// src/features/ecosystems/adapters/go.adapter.js
//
// Zero-dependency Go module & workspace parser (`go.mod`, `go.sum`, `go.work`):
// - Extracts module identity, Go version, direct vs `// indirect` dependencies
// - Applies `replace` directives (redirecting upstream coordinates or skipping local ./path modules)
// - Enriches transitive modules from `go.sum` when absent from `go.mod`

const fs = require('fs');
const path = require('path');

function toGoPurl(modPath, version) {
  const encodedPath = String(modPath || '')
    .split('/')
    .map(seg => encodeURIComponent(seg))
    .join('/');
  const safeVer = version && version !== 'unknown' ? `@${encodeURIComponent(version)}` : '';
  return `pkg:golang/${encodedPath}${safeVer}`;
}

function parseGoModContent(content, relFile = 'go.mod') {
  const lines = String(content || '').split(/\r?\n/);
  let moduleName = null;
  let goVersion = null;
  const requires = []; // { name, version, indirect, line }
  const replacements = new Map(); // oldName[@oldVer] -> { newName, newVer, isLocal }
  let blockMode = null;

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    const raw = lines[i];
    const hashIdx = raw.indexOf('//');
    const codePart = (hashIdx >= 0 ? raw.slice(0, hashIdx) : raw).trim();
    const commentPart = hashIdx >= 0 ? raw.slice(hashIdx + 2).trim().toLowerCase() : '';
    if (!codePart) continue;

    if (blockMode && codePart === ')') {
      blockMode = null;
      continue;
    }

    if (!blockMode) {
      const modMatch = codePart.match(/^module\s+(\S+)/);
      if (modMatch) {
        moduleName = modMatch[1].replace(/^["']|["']$/g, '');
        continue;
      }
      const goMatch = codePart.match(/^go\s+([0-9.]+)/);
      if (goMatch) {
        goVersion = goMatch[1];
        continue;
      }
      if (/^(require|replace|exclude|retract)\s*\($/.test(codePart)) {
        blockMode = codePart.split(/\s+/)[0];
        continue;
      }
    }

    const activeLine = blockMode
      ? codePart
      : (codePart.replace(/^(require|replace|exclude)\s+/, '').trim());
    const activeKind = blockMode || (codePart.startsWith('require ') ? 'require' : (codePart.startsWith('replace ') ? 'replace' : null));

    if (activeKind === 'require') {
      const m = activeLine.match(/^(\S+)\s+(v[0-9A-Za-z.+-]+)/);
      if (m) {
        requires.push({
          name: m[1],
          version: m[2],
          indirect: commentPart.includes('indirect'),
          line: lineNum,
          sourceFile: relFile
        });
      }
    } else if (activeKind === 'replace') {
      const arrowIdx = activeLine.indexOf('=>');
      if (arrowIdx > 0) {
        const leftTokens = activeLine.slice(0, arrowIdx).trim().split(/\s+/);
        const rightTokens = activeLine.slice(arrowIdx + 2).trim().split(/\s+/);
        const oldName = leftTokens[0];
        const newTarget = rightTokens[0] || '';
        const newVer = rightTokens[1] || null;
        const isLocal = newTarget.startsWith('./') || newTarget.startsWith('../') || newTarget.startsWith('/');
        replacements.set(oldName, { newName: newTarget, newVer, isLocal });
      }
    }
  }

  return { moduleName, goVersion, requires, replacements };
}

function parseGoSum(content) {
  const seen = new Map();
  for (const rawLine of String(content || '').split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 3) continue;
    const mod = parts[0];
    let ver = parts[1];
    if (ver.endsWith('/go.mod')) ver = ver.slice(0, -'/go.mod'.length);
    if (!ver.startsWith('v')) continue;
    const id = `${mod}@${ver}`;
    if (!seen.has(id)) seen.set(id, { name: mod, version: ver });
  }
  return Array.from(seen.values());
}

function resolveGoWorkDirs(projectPath) {
  const workPath = path.join(projectPath, 'go.work');
  if (!fs.existsSync(workPath)) return [projectPath];
  const dirs = [];
  const lines = fs.readFileSync(workPath, 'utf8').split(/\r?\n/);
  let inUse = false;
  for (const raw of lines) {
    const line = raw.replace(/\/\/.*$/, '').trim();
    if (!line) continue;
    if (line === 'use (') {
      inUse = true;
      continue;
    }
    if (inUse && line === ')') {
      inUse = false;
      continue;
    }
    if (inUse) {
      const target = path.resolve(projectPath, line.replace(/^["']|["']$/g, ''));
      if (fs.existsSync(path.join(target, 'go.mod'))) dirs.push(target);
    } else if (line.startsWith('use ')) {
      const target = path.resolve(projectPath, line.slice(4).trim().replace(/^["']|["']$/g, ''));
      if (fs.existsSync(path.join(target, 'go.mod'))) dirs.push(target);
    }
  }
  return dirs.length > 0 ? dirs : [projectPath];
}

function detectGo(projectPath) {
  const files = [];
  if (!projectPath || !fs.existsSync(projectPath)) return files;
  for (const f of ['go.mod', 'go.sum', 'go.work']) {
    const abs = path.join(projectPath, f);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) files.push(f);
  }
  return files;
}

function parseGo(projectPath) {
  const modDirs = resolveGoWorkDirs(projectPath);
  const pkgMap = new Map();
  const edges = [];
  let rootName = null;
  let rootVersion = null;
  let hasGoMod = false;

  for (const modDir of modDirs) {
    const modPath = path.join(modDir, 'go.mod');
    if (!fs.existsSync(modPath)) continue;
    hasGoMod = true;
    const relMod = path.relative(projectPath, modPath).replace(/\\/g, '/') || 'go.mod';
    const modParsed = parseGoModContent(fs.readFileSync(modPath, 'utf8'), relMod);
    if (!rootName && modParsed.moduleName) rootName = modParsed.moduleName;
    if (!rootVersion && modParsed.goVersion) rootVersion = `go${modParsed.goVersion}`;

    const modNames = new Set();
    for (const req of modParsed.requires) {
      const rep = modParsed.replacements.get(req.name);
      if (rep?.isLocal) continue;
      const finalName = rep?.newName || req.name;
      const finalVer = rep?.newVer || req.version;
      const id = `${finalName}@${finalVer}`;
      modNames.add(finalName);
      if (!pkgMap.has(id)) {
        pkgMap.set(id, {
          id,
          name: finalName,
          rawName: req.name,
          version: finalVer,
          ecosystem: 'Go',
          lang: 'go',
          purl: toGoPurl(finalName, finalVer),
          direct: !req.indirect,
          dev: false,
          optional: false,
          resolvedExact: true,
          sourceFile: req.sourceFile,
          line: req.line,
          license: null
        });
      }
      edges.push(['root', id]);
    }

    const sumPath = path.join(modDir, 'go.sum');
    if (fs.existsSync(sumPath)) {
      const relSum = path.relative(projectPath, sumPath).replace(/\\/g, '/') || 'go.sum';
      for (const s of parseGoSum(fs.readFileSync(sumPath, 'utf8'))) {
        if (modNames.has(s.name)) continue;
        const rep = modParsed.replacements.get(s.name);
        if (rep?.isLocal) continue;
        const id = `${s.name}@${s.version}`;
        if (!pkgMap.has(id)) {
          pkgMap.set(id, {
            id,
            name: s.name,
            rawName: s.name,
            version: s.version,
            ecosystem: 'Go',
            lang: 'go',
            purl: toGoPurl(s.name, s.version),
            direct: false,
            dev: false,
            optional: false,
            resolvedExact: true,
            sourceFile: relSum,
            line: 1,
            license: null
          });
          edges.push(['root', id]);
        }
      }
    }
  }

  return {
    id: 'go',
    lang: 'go',
    ecosystem: 'Go',
    projectName: rootName || path.basename(projectPath),
    projectVersion: rootVersion || '1.0.0',
    packages: Array.from(pkgMap.values()),
    edges,
    incomplete: !hasGoMod,
    incompleteReason: hasGoMod ? null : 'go.mod missing in Go module directory'
  };
}

module.exports = {
  id: 'go',
  lang: 'go',
  label: 'Go',
  osvEcosystem: 'Go',
  detect: detectGo,
  parse: parseGo,
  toGoPurl,
  parseGoModContent,
  parseGoSum
};

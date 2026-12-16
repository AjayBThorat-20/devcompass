// src/features/ecosystems/adapters/python.adapter.js
//
// Zero-dependency parser for Python dependency manifests & lockfiles:
// - poetry.lock (full transitive graph + dependencies edges)
// - uv.lock (full transitive graph + dependencies edges)
// - Pipfile.lock (JSON default + develop pinned packages)
// - requirements*.txt (including nested -r includes & line tracking)
// - pyproject.toml (PEP 621 [project] + [tool.poetry])

const fs = require('fs');
const path = require('path');

function normalizePyName(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[-_.]+/g, '-');
}

function toPyPurl(name, version) {
  const safeName = encodeURIComponent(normalizePyName(name));
  const safeVer = version && version !== 'unknown' ? `@${encodeURIComponent(version)}` : '';
  return `pkg:pypi/${safeName}${safeVer}`;
}

function unquote(val) {
  const t = String(val || '').trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

function parsePep508Spec(spec) {
  const withoutComment = String(spec || '').replace(/\s+#.*$/, '').trim();
  if (!withoutComment || withoutComment.startsWith('-')) return null;

  // Strip environment markers `; python_version < ...`
  const markerSplit = withoutComment.split(';')[0].trim();
  if (!markerSplit) return null;

  // PEP 508 direct URL `pkg @ https://...`
  const directUrl = markerSplit.match(/^([A-Za-z0-9._-]+)(?:\[[^\]]+\])?\s*@\s*(\S+)/);
  if (directUrl) {
    return { name: normalizePyName(directUrl[1]), rawName: directUrl[1], version: null, exact: false };
  }

  const m = markerSplit.match(/^([A-Za-z0-9._-]+)(?:\[[^\]]+\])?\s*(.*)$/);
  if (!m) return null;
  const rawName = m[1];
  const rest = (m[2] || '').trim();
  if (!rest) return { name: normalizePyName(rawName), rawName, version: null, exact: false };

  const eq = rest.match(/^(?:===|==)\s*([0-9A-Za-z.+!_-]+)/);
  if (eq && !eq[1].includes('*')) {
    return { name: normalizePyName(rawName), rawName, version: eq[1], exact: true };
  }

  const rangeMatch = rest.match(/(?:>=|~=|>|<=|<)\s*([0-9]+(?:\.[0-9A-Za-z]+)*)/);
  return {
    name: normalizePyName(rawName),
    rawName,
    version: rangeMatch ? rangeMatch[1] : null,
    exact: false
  };
}

function parsePyprojectToml(content) {
  const text = String(content || '');
  const project = { name: null, version: null, directDeps: new Map(), devDeps: new Set() };

  let section = '';
  let inMultilineDeps = false;
  let multilineKind = 'direct';

  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (inMultilineDeps) {
      if (trimmed.startsWith(']')) {
        inMultilineDeps = false;
        continue;
      }
      const items = trimmed.match(/["']([^"']+)["']/g) || [];
      for (const item of items) {
        const parsed = parsePep508Spec(unquote(item));
        if (parsed) {
          project.directDeps.set(parsed.name, parsed);
          if (multilineKind === 'dev') project.devDeps.add(parsed.name);
        }
      }
      continue;
    }

    const secMatch = trimmed.match(/^\[([^\]]+)\]$/);
    if (secMatch) {
      section = secMatch[1].trim();
      continue;
    }

    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();

    if ((section === 'project' || section === 'tool.poetry') && key === 'name' && !project.name) {
      project.name = unquote(val);
    } else if ((section === 'project' || section === 'tool.poetry') && key === 'version' && !project.version) {
      project.version = unquote(val);
    } else if (section === 'project' && key === 'dependencies') {
      if (val.startsWith('[') && !val.endsWith(']')) {
        inMultilineDeps = true;
        multilineKind = 'direct';
      } else {
        const items = val.match(/["']([^"']+)["']/g) || [];
        for (const item of items) {
          const parsed = parsePep508Spec(unquote(item));
          if (parsed) project.directDeps.set(parsed.name, parsed);
        }
      }
    } else if (section === 'tool.poetry.dependencies' || section.startsWith('tool.poetry.group.') || section === 'tool.poetry.dev-dependencies') {
      const norm = normalizePyName(key);
      if (norm === 'python') continue;
      const verMatch = val.match(/version\s*=\s*["']([^"']+)["']/) || val.match(/^["']([^"']+)["']/);
      const rawVer = verMatch ? verMatch[1] : '';
      const exactMatch = rawVer.match(/^==?\s*([0-9A-Za-z.+!_-]+)$/);
      const numMatch = rawVer.match(/([0-9]+(?:\.[0-9A-Za-z]+)*)/);
      const isDev = section.includes('.dev') || section.includes('test');
      project.directDeps.set(norm, {
        name: norm,
        rawName: key,
        version: exactMatch ? exactMatch[1] : (numMatch ? numMatch[1] : null),
        exact: Boolean(exactMatch)
      });
      if (isDev) project.devDeps.add(norm);
    }
  }

  return project;
}

function parsePoetryLock(content, relFile, projectMeta = {}) {
  const packages = [];
  const edges = [];
  const blocks = String(content || '').split(/\r?\n(?=\[\[package\]\])/);

  const directNames = new Set(projectMeta.directDeps ? projectMeta.directDeps.keys() : []);
  const devNames = new Set(projectMeta.devDeps || []);
  const parsedEntries = [];

  for (const block of blocks) {
    if (!block.trim().startsWith('[[package]]')) continue;
    let name = null;
    let version = null;
    let category = '';
    const deps = [];
    let subSection = '';

    for (const rawLine of block.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith('#') || trimmed === '[[package]]') continue;
      const sub = trimmed.match(/^\[([^\]]+)\]$/);
      if (sub) {
        subSection = sub[1].trim();
        continue;
      }
      if (subSection === 'package.dependencies') {
        const eq = trimmed.indexOf('=');
        if (eq > 0) deps.push(normalizePyName(trimmed.slice(0, eq).trim().replace(/^["']|["']$/g, '')));
        continue;
      }
      if (subSection) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const k = trimmed.slice(0, eq).trim();
      const v = unquote(trimmed.slice(eq + 1).trim());
      if (k === 'name') name = v;
      else if (k === 'version') version = v;
      else if (k === 'category' || k === 'groups') category = v.toLowerCase();
    }

    if (name && version) {
      const norm = normalizePyName(name);
      const isDirect = directNames.size === 0 ? true : directNames.has(norm);
      const isDev = devNames.has(norm) || category === 'dev' || category.includes('"dev"');
      parsedEntries.push({ norm, rawName: name, version, direct: isDirect, dev: isDev, deps });
    }
  }

  const idByName = new Map();
  for (const entry of parsedEntries) {
    const id = `${entry.norm}@${entry.version}`;
    idByName.set(entry.norm, id);
    packages.push({
      id,
      name: entry.norm,
      rawName: entry.rawName,
      version: entry.version,
      ecosystem: 'PyPI',
      lang: 'python',
      purl: toPyPurl(entry.norm, entry.version),
      direct: entry.direct,
      dev: entry.dev,
      optional: false,
      resolvedExact: true,
      sourceFile: relFile,
      line: 1,
      license: null
    });
  }

  for (const entry of parsedEntries) {
    const fromId = `${entry.norm}@${entry.version}`;
    if (entry.direct) edges.push(['root', fromId]);
    for (const d of entry.deps) {
      const toId = idByName.get(d);
      if (toId && toId !== fromId) edges.push([fromId, toId]);
    }
  }

  return { packages, edges, incomplete: false };
}

function parseUvLock(content, relFile, projectMeta = {}) {
  const packages = [];
  const edges = [];
  const blocks = String(content || '').split(/\r?\n(?=\[\[package\]\])/);
  const directNames = new Set(projectMeta.directDeps ? projectMeta.directDeps.keys() : []);
  const devNames = new Set(projectMeta.devDeps || []);
  const parsedEntries = [];

  for (const block of blocks) {
    if (!block.trim().startsWith('[[package]]')) continue;
    let name = null;
    let version = null;
    let isVirtualRoot = false;
    let inDeps = false;
    const deps = [];

    for (const rawLine of block.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith('#') || trimmed === '[[package]]') continue;
      if (inDeps) {
        if (trimmed === ']') {
          inDeps = false;
          continue;
        }
        const depName = trimmed.match(/name\s*=\s*["']([^"']+)["']/);
        if (depName) deps.push(normalizePyName(depName[1]));
        continue;
      }
      if (/^\[[^\]]+\]$/.test(trimmed)) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const k = trimmed.slice(0, eq).trim();
      const rawV = trimmed.slice(eq + 1).trim();
      if (k === 'name') name = unquote(rawV);
      else if (k === 'version') version = unquote(rawV);
      else if (k === 'source' && rawV.includes('virtual')) isVirtualRoot = true;
      else if (k === 'dependencies') {
        if (rawV.startsWith('[') && !rawV.endsWith(']')) {
          inDeps = true;
        } else {
          for (const m of rawV.matchAll(/name\s*=\s*["']([^"']+)["']/g)) {
            deps.push(normalizePyName(m[1]));
          }
        }
      }
    }

    if (name && version) {
      const norm = normalizePyName(name);
      parsedEntries.push({
        norm,
        rawName: name,
        version,
        isVirtualRoot: isVirtualRoot || (projectMeta.name && normalizePyName(projectMeta.name) === norm),
        deps
      });
    }
  }

  const rootEntry = parsedEntries.find(e => e.isVirtualRoot);
  if (rootEntry && directNames.size === 0) {
    for (const d of rootEntry.deps) directNames.add(d);
  }

  const idByName = new Map();
  for (const entry of parsedEntries) {
    if (entry.isVirtualRoot) continue;
    const id = `${entry.norm}@${entry.version}`;
    idByName.set(entry.norm, id);
    packages.push({
      id,
      name: entry.norm,
      rawName: entry.rawName,
      version: entry.version,
      ecosystem: 'PyPI',
      lang: 'python',
      purl: toPyPurl(entry.norm, entry.version),
      direct: directNames.size === 0 ? true : directNames.has(entry.norm),
      dev: devNames.has(entry.norm),
      optional: false,
      resolvedExact: true,
      sourceFile: relFile,
      line: 1,
      license: null
    });
  }

  for (const entry of parsedEntries) {
    if (entry.isVirtualRoot) continue;
    const fromId = `${entry.norm}@${entry.version}`;
    if (directNames.has(entry.norm) || directNames.size === 0) edges.push(['root', fromId]);
    for (const d of entry.deps) {
      const toId = idByName.get(d);
      if (toId && toId !== fromId) edges.push([fromId, toId]);
    }
  }

  return { packages, edges, incomplete: false };
}

function parseRequirementsFile(filePath, rootDir, visited = new Set(), inStack = new Set()) {
  const abs = path.resolve(filePath);
  const relFile = path.relative(rootDir, abs).replace(/\\/g, '/') || path.basename(abs);
  if (inStack.has(abs)) {
    const reason = `Circular Python include detected: ${relFile}`;
    return { packages: [], edges: [], incomplete: true, incompleteReason: reason, incompleteReasons: [reason] };
  }
  if (visited.has(abs)) return { packages: [], edges: [], incomplete: false, incompleteReason: null, incompleteReasons: [] };
  if (!fs.existsSync(abs)) {
    const reason = `Missing Python requirements/constraints file: ${relFile}`;
    return { packages: [], edges: [], incomplete: true, incompleteReason: reason, incompleteReasons: [reason] };
  }

  inStack.add(abs);
  const packages = [];
  const edges = [];
  const incompleteReasons = [];
  let hasUnpinned = false;
  let incomplete = false;
  const isDevFile = /dev|test/i.test(path.basename(abs));

  try {
    const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
    let joined = '';
    let startLine = 0;
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i];
      const lineNum = i + 1;
      if (!joined) startLine = lineNum;
      const withoutComment = raw.replace(/\s+#.*$/, '').trimEnd();
      if (withoutComment.endsWith('\\')) {
        joined += `${withoutComment.slice(0, -1).trim()} `;
        continue;
      }
      const line = `${joined}${withoutComment}`.trim();
      joined = '';
      if (!line || line.startsWith('#')) continue;

      const reqInclude = line.match(/^(?:-r|--requirement|-c|--constraint)(?:\s+|=)["']?([^"'\s]+)["']?/);
      if (reqInclude) {
        const nested = parseRequirementsFile(path.resolve(path.dirname(abs), reqInclude[1]), rootDir, visited, inStack);
        packages.push(...nested.packages);
        edges.push(...nested.edges);
        if (nested.incomplete) {
          incomplete = true;
          if (Array.isArray(nested.incompleteReasons) && nested.incompleteReasons.length > 0) {
            incompleteReasons.push(...nested.incompleteReasons);
          } else if (nested.incompleteReason) {
            incompleteReasons.push(nested.incompleteReason);
          }
        }
        continue;
      }

      const parsed = parsePep508Spec(line);
      if (!parsed) continue;
      if (!parsed.exact || !parsed.version) hasUnpinned = true;
      const ver = parsed.version || 'unknown';
      const id = `${parsed.name}@${ver}`;
      packages.push({
        id,
        name: parsed.name,
        rawName: parsed.rawName,
        version: ver,
        ecosystem: 'PyPI',
        lang: 'python',
        purl: toPyPurl(parsed.name, parsed.version),
        direct: true,
        dev: isDevFile,
        optional: false,
        resolvedExact: parsed.exact,
        sourceFile: relFile,
        line: startLine,
        license: null
      });
      edges.push(['root', id]);
    }
  } finally {
    inStack.delete(abs);
    visited.add(abs);
  }

  if (hasUnpinned) {
    incomplete = true;
    incompleteReasons.push('requirements.txt contains unpinned or ranged Python specifiers without a lockfile');
  }
  const uniqueReasons = Array.from(new Set(incompleteReasons));
  return {
    packages,
    edges,
    incomplete,
    incompleteReason: uniqueReasons.join('; ') || null,
    incompleteReasons: uniqueReasons
  };
}

function readLocalVenvLicenses(projectPath) {
  const map = new Map();
  for (const venvName of ['.venv', 'venv', 'env']) {
    const venvDir = path.join(projectPath, venvName);
    if (!fs.existsSync(venvDir)) continue;
    const candidates = [path.join(venvDir, 'Lib', 'site-packages')];
    const libDir = path.join(venvDir, 'lib');
    if (fs.existsSync(libDir)) {
      try {
        for (const sub of fs.readdirSync(libDir)) {
          if (sub.startsWith('python')) candidates.push(path.join(libDir, sub, 'site-packages'));
        }
      } catch { /* ignore unreadable */ }
    }
    for (const sp of candidates) {
      if (!fs.existsSync(sp)) continue;
      try {
        for (const entry of fs.readdirSync(sp, { withFileTypes: true })) {
          if (!entry.isDirectory() || !entry.name.endsWith('.dist-info')) continue;
          const metaPath = path.join(sp, entry.name, 'METADATA');
          if (!fs.existsSync(metaPath)) continue;
          const text = fs.readFileSync(metaPath, 'utf8');
          const nameMatch = text.match(/^Name:\s*(.+)$/m);
          const licMatch = text.match(/^License:\s*(.+)$/m);
          if (nameMatch && licMatch) {
            const lic = licMatch[1].trim();
            if (lic && lic.toUpperCase() !== 'UNKNOWN') {
              map.set(normalizePyName(nameMatch[1]), lic);
            }
          }
        }
      } catch { /* ignore unreadable venv */ }
    }
  }
  return map;
}

function detectPython(projectPath) {
  const files = [];
  if (!projectPath || !fs.existsSync(projectPath)) return files;
  for (const candidate of ['uv.lock', 'poetry.lock', 'Pipfile.lock', 'pyproject.toml', 'requirements.txt', 'requirements-dev.txt', 'requirements-prod.txt']) {
    const p = path.join(projectPath, candidate);
    if (fs.existsSync(p) && fs.statSync(p).isFile()) files.push(candidate);
  }
  return files;
}

function parsePython(projectPath) {
  const pyprojectPath = path.join(projectPath, 'pyproject.toml');
  const projectMeta = fs.existsSync(pyprojectPath)
    ? parsePyprojectToml(fs.readFileSync(pyprojectPath, 'utf8'))
    : { name: null, version: null, directDeps: new Map(), devDeps: new Set() };

  const projectName = projectMeta.name || path.basename(projectPath);
  const projectVersion = projectMeta.version || '1.0.0';
  const licenseByPkg = readLocalVenvLicenses(projectPath);

  let parsed = null;
  const uvLock = path.join(projectPath, 'uv.lock');
  const poetryLock = path.join(projectPath, 'poetry.lock');
  const pipfileLock = path.join(projectPath, 'Pipfile.lock');

  if (fs.existsSync(uvLock)) {
    parsed = parseUvLock(fs.readFileSync(uvLock, 'utf8'), 'uv.lock', projectMeta);
  } else if (fs.existsSync(poetryLock)) {
    parsed = parsePoetryLock(fs.readFileSync(poetryLock, 'utf8'), 'poetry.lock', projectMeta);
  } else if (fs.existsSync(pipfileLock)) {
    try {
      const json = JSON.parse(fs.readFileSync(pipfileLock, 'utf8'));
      const pkgs = [];
      const edges = [];
      for (const [secName, secObj] of [['default', json.default], ['develop', json.develop]]) {
        for (const [rawName, info] of Object.entries(secObj || {})) {
          const norm = normalizePyName(rawName);
          const ver = String(info?.version || '').replace(/^===?/, '').trim() || 'unknown';
          const id = `${norm}@${ver}`;
          pkgs.push({
            id,
            name: norm,
            rawName,
            version: ver,
            ecosystem: 'PyPI',
            lang: 'python',
            purl: toPyPurl(norm, ver),
            direct: true,
            dev: secName === 'develop',
            optional: false,
            resolvedExact: ver !== 'unknown',
            sourceFile: 'Pipfile.lock',
            line: 1,
            license: null
          });
          edges.push(['root', id]);
        }
      }
      parsed = { packages: pkgs, edges, incomplete: false };
    } catch {
      parsed = { packages: [], edges: [], incomplete: true, incompleteReason: 'Invalid Pipfile.lock JSON' };
    }
  } else {
    const reqCandidates = detectPython(projectPath).filter(f => f.startsWith('requirements'));
    if (reqCandidates.length > 0) {
      const mergedPkgs = [];
      const mergedEdges = [];
      let incomplete = false;
      const reasons = [];
      const visited = new Set();
      for (const reqFile of reqCandidates) {
        const r = parseRequirementsFile(path.join(projectPath, reqFile), projectPath, visited);
        mergedPkgs.push(...r.packages);
        mergedEdges.push(...r.edges);
        if (r.incomplete) {
          incomplete = true;
          if (Array.isArray(r.incompleteReasons) && r.incompleteReasons.length > 0) reasons.push(...r.incompleteReasons);
          else if (r.incompleteReason) reasons.push(r.incompleteReason);
        }
      }
      parsed = { packages: mergedPkgs, edges: mergedEdges, incomplete, incompleteReason: Array.from(new Set(reasons)).join('; ') || null };
    } else if (projectMeta.directDeps.size > 0) {
      const pkgs = [];
      const edges = [];
      let incomplete = false;
      for (const dep of projectMeta.directDeps.values()) {
        const ver = dep.version || 'unknown';
        if (!dep.exact) incomplete = true;
        const id = `${dep.name}@${ver}`;
        pkgs.push({
          id,
          name: dep.name,
          rawName: dep.rawName,
          version: ver,
          ecosystem: 'PyPI',
          lang: 'python',
          purl: toPyPurl(dep.name, dep.version),
          direct: true,
          dev: projectMeta.devDeps.has(dep.name),
          optional: false,
          resolvedExact: dep.exact,
          sourceFile: 'pyproject.toml',
          line: 1,
          license: null
        });
        edges.push(['root', id]);
      }
      parsed = {
        packages: pkgs,
        edges,
        incomplete,
        incompleteReason: incomplete ? 'pyproject.toml parsed without a lockfile; transitive dependencies and exact pins unavailable' : null
      };
    } else {
      parsed = { packages: [], edges: [], incomplete: false };
    }
  }

  const deduped = new Map();
  for (const pkg of parsed.packages) {
    if (!pkg.license && licenseByPkg.has(pkg.name)) pkg.license = licenseByPkg.get(pkg.name);
    if (!deduped.has(pkg.id)) deduped.set(pkg.id, pkg);
  }

  return {
    id: 'pypi',
    lang: 'python',
    ecosystem: 'PyPI',
    projectName,
    projectVersion,
    packages: Array.from(deduped.values()),
    edges: parsed.edges,
    incomplete: Boolean(parsed.incomplete),
    incompleteReason: parsed.incompleteReason || null
  };
}

module.exports = {
  id: 'pypi',
  lang: 'python',
  label: 'Python (PyPI)',
  osvEcosystem: 'PyPI',
  detect: detectPython,
  parse: parsePython,
  normalizePyName,
  toPyPurl,
  parsePep508Spec,
  parsePoetryLock,
  parseUvLock,
  parseRequirementsFile
};

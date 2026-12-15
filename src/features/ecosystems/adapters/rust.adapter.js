// src/features/ecosystems/adapters/rust.adapter.js
//
// Zero-dependency Rust Cargo parser (`Cargo.lock` + `Cargo.toml` + workspaces):
// - Builds full transitive crate dependency graphs from `Cargo.lock` v1-v4
// - Resolves workspace members, `[dependencies]`, `[dev-dependencies]`, and `workspace = true`
// - Falls back to `Cargo.toml` with explicit `incomplete: true` when `Cargo.lock` is absent

const fs = require('fs');
const path = require('path');

function toCargoPurl(name, version) {
  const safeName = encodeURIComponent(String(name || ''));
  const safeVer = version && version !== 'unknown' ? `@${encodeURIComponent(version)}` : '';
  return `pkg:cargo/${safeName}${safeVer}`;
}

function unquote(val) {
  const t = String(val || '').trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

function parseCargoToml(content) {
  const lines = String(content || '').split(/\r?\n/);
  const result = {
    name: null,
    version: null,
    license: null,
    directDeps: new Map(), // crateName -> { name, version, dev }
    workspaceMembers: [],
    workspaceDeps: new Map()
  };

  let section = '';
  let inMembersArray = false;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].replace(/\s+#.*$/, '').trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (inMembersArray) {
      if (trimmed.includes(']')) inMembersArray = false;
      for (const m of trimmed.matchAll(/["']([^"']+)["']/g)) result.workspaceMembers.push(m[1]);
      continue;
    }

    const sec = trimmed.match(/^\[([^\]]+)\]$/);
    if (sec) {
      section = sec[1].trim();
      continue;
    }

    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim().replace(/^["']|["']$/g, '');
    const val = trimmed.slice(eq + 1).trim();

    if (section === 'package') {
      if (key === 'name' && !result.name) result.name = unquote(val);
      else if (key === 'version' && !result.version) result.version = unquote(val);
      else if (key === 'license' && !result.license) result.license = unquote(val);
    } else if (section === 'workspace' && key === 'members') {
      if (val.startsWith('[') && !val.endsWith(']')) inMembersArray = true;
      for (const m of val.matchAll(/["']([^"']+)["']/g)) result.workspaceMembers.push(m[1]);
    } else if (
      section === 'dependencies'
      || section === 'dev-dependencies'
      || section === 'build-dependencies'
      || section === 'workspace.dependencies'
    ) {
      const pkgAttr = val.match(/package\s*=\s*["']([^"']+)["']/);
      const crateName = pkgAttr ? pkgAttr[1] : key;
      const verMatch = val.match(/version\s*=\s*["']([^"']+)["']/) || val.match(/^["']([^"']+)["']/);
      const rawVer = verMatch ? verMatch[1] : '';
      const isWorkspaceRef = /workspace\s*=\s*true/.test(val);
      const cleanVer = rawVer.match(/^=?([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)$/)?.[1]
        || rawVer.match(/([0-9]+(?:\.[0-9]+)*)/)?.[1]
        || null;
      const entry = {
        name: crateName,
        rawVer,
        version: cleanVer,
        exact: /^=/.test(rawVer),
        dev: section === 'dev-dependencies',
        isWorkspaceRef,
        line: i + 1
      };
      if (section === 'workspace.dependencies') result.workspaceDeps.set(crateName, entry);
      else result.directDeps.set(crateName, entry);
    }
  }

  for (const dep of result.directDeps.values()) {
    if (dep.isWorkspaceRef && !dep.version && result.workspaceDeps.has(dep.name)) {
      const ws = result.workspaceDeps.get(dep.name);
      dep.version = ws.version;
      dep.exact = ws.exact;
    }
  }

  return result;
}

function parseCargoLock(content, relFile = 'Cargo.lock', rootNames = new Set(), devNames = new Set()) {
  const packages = [];
  const edges = [];
  const blocks = String(content || '').split(/\r?\n(?=\[\[package\]\])/);
  const parsedCrates = [];

  for (const block of blocks) {
    if (!block.trim().startsWith('[[package]]')) continue;
    let name = null;
    let version = null;
    let source = null;
    const deps = [];
    let inDeps = false;

    for (const rawLine of block.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith('#') || trimmed === '[[package]]') continue;
      if (inDeps) {
        if (trimmed === ']') {
          inDeps = false;
          continue;
        }
        const depStr = unquote(trimmed.replace(/,\s*$/, ''));
        if (depStr) {
          const [depName, depVer] = depStr.split(/\s+/);
          deps.push({ name: depName, version: depVer || null });
        }
        continue;
      }
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const k = trimmed.slice(0, eq).trim();
      const v = trimmed.slice(eq + 1).trim();
      if (k === 'name') name = unquote(v);
      else if (k === 'version') version = unquote(v);
      else if (k === 'source') source = unquote(v);
      else if (k === 'dependencies') {
        if (v.startsWith('[') && !v.endsWith(']')) {
          inDeps = true;
        } else {
          for (const m of v.matchAll(/["']([^"']+)["']/g)) {
            const [dn, dv] = m[1].split(/\s+/);
            deps.push({ name: dn, version: dv || null });
          }
        }
      }
    }
    if (name && version) parsedCrates.push({ name, version, source, deps });
  }

  const rootCrates = parsedCrates.filter(c => !c.source && (rootNames.size === 0 || rootNames.has(c.name)));
  const directDepSet = new Set();
  for (const rc of rootCrates) {
    for (const d of rc.deps) directDepSet.add(d.name);
  }
  for (const rn of rootNames) directDepSet.add(rn);

  const byName = new Map();
  for (const c of parsedCrates) {
    if (rootCrates.includes(c)) continue;
    if (!byName.has(c.name)) byName.set(c.name, []);
    byName.get(c.name).push(c);
  }

  for (const c of parsedCrates) {
    if (rootCrates.includes(c)) continue;
    const id = `${c.name}@${c.version}`;
    packages.push({
      id,
      name: c.name,
      rawName: c.name,
      version: c.version,
      ecosystem: 'crates.io',
      lang: 'rust',
      purl: toCargoPurl(c.name, c.version),
      direct: directDepSet.has(c.name),
      dev: devNames.has(c.name),
      optional: false,
      resolvedExact: true,
      sourceFile: relFile,
      line: 1,
      license: null
    });
  }

  const resolveDepId = ({ name, version }) => {
    const candidates = byName.get(name) || [];
    if (version) {
      const exact = candidates.find(c => c.version === version);
      if (exact) return `${exact.name}@${exact.version}`;
    }
    return candidates[0] ? `${candidates[0].name}@${candidates[0].version}` : null;
  };

  for (const rc of rootCrates) {
    for (const d of rc.deps) {
      const toId = resolveDepId(d);
      if (toId) edges.push(['root', toId]);
    }
  }
  for (const c of parsedCrates) {
    if (rootCrates.includes(c)) continue;
    const fromId = `${c.name}@${c.version}`;
    for (const d of c.deps) {
      const toId = resolveDepId(d);
      if (toId && toId !== fromId) edges.push([fromId, toId]);
    }
  }

  return { packages, edges, incomplete: false };
}

function detectRust(projectPath) {
  const files = [];
  if (!projectPath || !fs.existsSync(projectPath)) return files;
  for (const f of ['Cargo.lock', 'Cargo.toml']) {
    const abs = path.join(projectPath, f);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) files.push(f);
  }
  return files;
}

function parseRust(projectPath) {
  const rootTomlPath = path.join(projectPath, 'Cargo.toml');
  const rootMeta = fs.existsSync(rootTomlPath)
    ? parseCargoToml(fs.readFileSync(rootTomlPath, 'utf8'))
    : { name: null, version: null, directDeps: new Map(), workspaceMembers: [], workspaceDeps: new Map() };

  const rootCrateNames = new Set();
  const devNames = new Set();
  const combinedDirect = new Map(rootMeta.directDeps);
  if (rootMeta.name) rootCrateNames.add(rootMeta.name);
  for (const dep of rootMeta.directDeps.values()) {
    if (dep.dev) devNames.add(dep.name);
  }

  for (const memberPattern of rootMeta.workspaceMembers) {
    const base = path.resolve(projectPath, memberPattern.replace(/\/\*$/, ''));
    const candidateDirs = memberPattern.endsWith('/*') && fs.existsSync(base)
      ? fs.readdirSync(base, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => path.join(base, d.name))
      : [base];
    for (const dir of candidateDirs) {
      const mToml = path.join(dir, 'Cargo.toml');
      if (!fs.existsSync(mToml)) continue;
      const mMeta = parseCargoToml(fs.readFileSync(mToml, 'utf8'));
      if (mMeta.name) rootCrateNames.add(mMeta.name);
      for (const dep of mMeta.directDeps.values()) {
        if (!combinedDirect.has(dep.name)) combinedDirect.set(dep.name, dep);
        if (dep.dev) devNames.add(dep.name);
      }
    }
  }

  const lockPath = path.join(projectPath, 'Cargo.lock');
  if (fs.existsSync(lockPath)) {
    const res = parseCargoLock(fs.readFileSync(lockPath, 'utf8'), 'Cargo.lock', rootCrateNames, devNames);
    return {
      id: 'cargo',
      lang: 'rust',
      ecosystem: 'crates.io',
      projectName: rootMeta.name || path.basename(projectPath),
      projectVersion: rootMeta.version || '0.1.0',
      packages: res.packages,
      edges: res.edges,
      incomplete: false,
      incompleteReason: null
    };
  }

  const packages = [];
  const edges = [];
  for (const dep of combinedDirect.values()) {
    const ver = dep.version || 'unknown';
    const id = `${dep.name}@${ver}`;
    packages.push({
      id,
      name: dep.name,
      rawName: dep.name,
      version: ver,
      ecosystem: 'crates.io',
      lang: 'rust',
      purl: toCargoPurl(dep.name, dep.version),
      direct: true,
      dev: dep.dev,
      optional: false,
      resolvedExact: dep.exact,
      sourceFile: 'Cargo.toml',
      line: dep.line,
      license: null
    });
    edges.push(['root', id]);
  }

  return {
    id: 'cargo',
    lang: 'rust',
    ecosystem: 'crates.io',
    projectName: rootMeta.name || path.basename(projectPath),
    projectVersion: rootMeta.version || '0.1.0',
    packages,
    edges,
    incomplete: packages.length > 0,
    incompleteReason: packages.length > 0 ? 'Cargo.lock missing; scanned Cargo.toml direct crates only' : null
  };
}

module.exports = {
  id: 'cargo',
  lang: 'rust',
  label: 'Rust (Cargo)',
  osvEcosystem: 'crates.io',
  detect: detectRust,
  parse: parseRust,
  toCargoPurl,
  parseCargoToml,
  parseCargoLock
};

// src/core/graph/index.js
//
// AR-01: one dependency graph, built from the lockfile, that every collector
// can read from instead of each re-deriving its own partial view (the OSV
// check only covering direct dependencies, the dashboard's graph only
// looking up top-level node_modules/<name> and getting nested versions
// wrong, "unknown" versions when a collector didn't resolve one itself).
//
// Deliberately dependency-free: @npmcli/arborist (npm's own resolver, the
// obvious library choice) pulls in ~115 packages / 24 MB. Edges are resolved
// from package-lock.json alone — its install paths already encode the
// node_modules layout — so the graph is complete even before `npm install`
// / `npm ci` has run, and never reads the disk beyond the lockfile.
//
// npm only for now — pnpm/yarn/bun need their own lockfile parsers (not
// implemented; see incomplete/incompleteReason below).

const fs = require('fs');
const path = require('path');
const { parseYarnLock, parsePnpmLock, parseBunLock } = require('./lockfiles');

/**
 * @typedef {object} PackageNode
 * @property {string} id                 "name@version"
 * @property {string} name
 * @property {string} version
 * @property {string[]} paths            lockfile install paths, e.g. ["node_modules/express/node_modules/qs"]
 * @property {boolean} direct            declared in the root package.json
 * @property {boolean} dev
 * @property {boolean} optional
 * @property {boolean} hasInstallScript
 * @property {string|null} license
 */

function detectPackageManager(projectPath) {
  if (fs.existsSync(path.join(projectPath, 'package-lock.json')) || fs.existsSync(path.join(projectPath, 'npm-shrinkwrap.json'))) return 'npm';
  if (fs.existsSync(path.join(projectPath, 'pnpm-lock.yaml'))) return 'pnpm';
  if (fs.existsSync(path.join(projectPath, 'yarn.lock'))) return 'yarn';
  if (fs.existsSync(path.join(projectPath, 'bun.lock')) || fs.existsSync(path.join(projectPath, 'bun.lockb'))) return 'bun';
  return null;
}

function packageNameFromPath(pkgPath) {
  const idx = pkgPath.lastIndexOf('node_modules/');
  return idx === -1 ? pkgPath : pkgPath.slice(idx + 'node_modules/'.length);
}

// Which lockfile entry `depName` resolves to when required from the package
// installed at `fromKey` ('' for the project root): Node's own lookup —
// nearest node_modules wins, walking up — applied to the lockfile's install
// paths. A package that isn't installed on this platform (an optional,
// OS-specific binary) still resolves to its own nested copy, where walking
// the real node_modules would have climbed to an unrelated top-level one.
function resolveInLockfile(packages, fromKey, depName) {
  let base = fromKey;
  while (true) {
    const candidate = base ? `${base}/node_modules/${depName}` : `node_modules/${depName}`;
    if (packages[candidate]) return candidate;
    if (!base) return null;
    const idx = base.lastIndexOf('/node_modules/');
    base = idx === -1 ? '' : base.slice(0, idx);
  }
}

function loadNpmGraph(lock) {
  const packages = lock.packages || {};
  const nodes = new Map(); // id ("name@version") -> PackageNode
  const pathKeyToNodeId = new Map(); // lockfile path key -> node id, for edge resolution
  const roots = [];

  const rootEntry = packages[''] || {};
  const rootDirect = new Set(Object.keys({
    ...(rootEntry.dependencies || {}),
    ...(rootEntry.devDependencies || {}),
    ...(rootEntry.optionalDependencies || {})
  }));
  const workspaceKeys = [];

  for (const [key, entry] of Object.entries(packages)) {
    if (key === '' || !entry) continue;
    if (!key.includes('node_modules/')) {
      if (!entry.link) workspaceKeys.push(key);
      continue;
    }
    if (entry.link) continue;
    const name = packageNameFromPath(key);
    if (!name || !entry.version) continue;

    const id = `${name}@${entry.version}`;
    // A direct dependency's node_modules entry sits right at the top level
    // (node_modules/<name>), never nested under another package.
    const isTopLevel = key === `node_modules/${name}`;

    if (!nodes.has(id)) {
      nodes.set(id, {
        id,
        name,
        version: entry.version,
        paths: [],
        direct: isTopLevel && rootDirect.has(name),
        dev: !!entry.dev,
        optional: !!entry.optional,
        hasInstallScript: !!entry.hasInstallScript,
        license: entry.license || null
      });
    }
    const node = nodes.get(id);
    node.paths.push(key);
    if (isTopLevel && rootDirect.has(name)) node.direct = true;
    // dev/optional are per-install-location in npm's own model; a package
    // is only dev-only/optional-only overall if every location it appears
    // at agrees (a prod dep that's *also* pulled in by a devDependency is
    // still a prod dep).
    if (!entry.dev) node.dev = false;
    if (!entry.optional) node.optional = false;

    pathKeyToNodeId.set(key, id);
    if (isTopLevel && rootDirect.has(name)) roots.push(id);
  }

  // Nodes are deduplicated by name@version, but a node can have several
  // physical install locations (paths.length > 1) — without deduping here
  // too, each of those locations would independently produce the same
  // logical (fromId -> toId) edge, and a path search downstream (why.js)
  // would then "discover" the identical path once per redundant edge.
  const edgeKeys = new Set();
  const edges = [];
  function addEdge(fromId, toId) {
    if (!toId || toId === fromId) return;
    const key = `${fromId}->${toId}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push([fromId, toId]);
  }

  for (const [key, entry] of Object.entries(packages)) {
    if (key === '' || !entry) continue;
    const fromId = pathKeyToNodeId.get(key);
    if (!fromId) continue;

    const declaredDeps = {
      ...(entry.dependencies || {}),
      ...(entry.optionalDependencies || {})
    };
    for (const depName of Object.keys(declaredDeps)) {
      const resolvedKey = resolveInLockfile(packages, key, depName);
      if (resolvedKey) addEdge(fromId, pathKeyToNodeId.get(resolvedKey));
    }
  }

  // The root package.json's own declared deps -> edges from a synthetic "root" id.
  for (const depName of rootDirect) {
    const resolvedKey = resolveInLockfile(packages, '', depName);
    if (resolvedKey) addEdge('root', pathKeyToNodeId.get(resolvedKey));
  }

  // npm workspace members (e.g. "packages/api") declare their own deps
  // outside root node_modules; include them as workspace-direct edges too.
  for (const wsKey of workspaceKeys) {
    const wsEntry = packages[wsKey];
    if (!wsEntry) continue;
    const wsProdDeps = new Set(Object.keys({
      ...(wsEntry.dependencies || {}),
      ...(wsEntry.optionalDependencies || {})
    }));
    const wsAllDeps = Object.keys({
      ...(wsEntry.dependencies || {}),
      ...(wsEntry.optionalDependencies || {}),
      ...(wsEntry.devDependencies || {})
    });
    for (const depName of wsAllDeps) {
      const resolvedKey = resolveInLockfile(packages, wsKey, depName);
      if (!resolvedKey) continue;
      const toId = pathKeyToNodeId.get(resolvedKey);
      if (!toId) continue;
      const targetNode = nodes.get(toId);
      if (targetNode) {
        targetNode.direct = true;
        if (wsProdDeps.has(depName)) targetNode.dev = false;
      }
      if (!roots.includes(toId)) roots.push(toId);
      addEdge('root', toId);
    }
  }

  return { packageManager: 'npm', nodes, edges, roots };
}

// Every installed package that runs code during `npm install` (lockfile
// v2+ records hasInstallScript per package). Information, not a finding:
// esbuild, sharp and plenty of other legitimate packages have one, but it's
// exactly where a compromised release would run its payload.
function listInstallScripts(graph) {
  return Array.from(graph?.nodes?.values() || [])
    .filter(node => node.hasInstallScript)
    .map(node => ({ package: node.name, version: node.version, direct: node.direct, dev: node.dev }))
    .sort((a, b) => a.package.localeCompare(b.package) || a.version.localeCompare(b.version));
}

/**
 * @param {string} projectPath
 * @returns {Promise<{packageManager: string|null, nodes: Map<string, PackageNode>, edges: Array<[string,string]>, roots: string[], incomplete?: boolean, incompleteReason?: string}>}
 */
function readRootPackageJson(projectPath) {
  try {
    const pkgPath = path.join(projectPath, 'package.json');
    if (fs.existsSync(pkgPath)) return JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch { /* fall back to empty */ }
  return {};
}

async function loadDependencyGraph(projectPath) {
  const packageManager = detectPackageManager(projectPath);

  if (packageManager === null) {
    return { packageManager: null, nodes: new Map(), edges: [], roots: [], incomplete: true, incompleteReason: 'No lockfile found' };
  }

  if (packageManager === 'yarn') {
    try {
      const lockText = fs.readFileSync(path.join(projectPath, 'yarn.lock'), 'utf8');
      const parsed = parseYarnLock(lockText, readRootPackageJson(projectPath));
      if (parsed) return parsed;
    } catch (error) {
      return { packageManager, nodes: new Map(), edges: [], roots: [], incomplete: true, incompleteReason: `Could not parse yarn.lock: ${error.message}` };
    }
    return { packageManager, nodes: new Map(), edges: [], roots: [], incomplete: true, incompleteReason: 'yarn.lock is empty or contains no resolvable packages' };
  }

  if (packageManager === 'pnpm') {
    try {
      const lockText = fs.readFileSync(path.join(projectPath, 'pnpm-lock.yaml'), 'utf8');
      const parsed = parsePnpmLock(lockText, readRootPackageJson(projectPath));
      if (parsed) return parsed;
    } catch (error) {
      return { packageManager, nodes: new Map(), edges: [], roots: [], incomplete: true, incompleteReason: `Could not parse pnpm-lock.yaml: ${error.message}` };
    }
    return { packageManager, nodes: new Map(), edges: [], roots: [], incomplete: true, incompleteReason: 'pnpm-lock.yaml is empty or contains no resolvable packages' };
  }

  if (packageManager === 'bun') {
    const bunTextPath = path.join(projectPath, 'bun.lock');
    if (fs.existsSync(bunTextPath)) {
      try {
        const parsed = parseBunLock(fs.readFileSync(bunTextPath, 'utf8'), readRootPackageJson(projectPath));
        if (parsed) return parsed;
      } catch (error) {
        return { packageManager, nodes: new Map(), edges: [], roots: [], incomplete: true, incompleteReason: `Could not parse bun.lock: ${error.message}` };
      }
      return { packageManager, nodes: new Map(), edges: [], roots: [], incomplete: true, incompleteReason: 'bun.lock is empty or contains no resolvable packages' };
    }
    return {
      packageManager,
      nodes: new Map(),
      edges: [],
      roots: [],
      incomplete: true,
      incompleteReason: 'Binary bun.lockb is not supported — generate text bun.lock (`bun install --save-text-lockfile`)'
    };
  }

  const pkgLockPath = path.join(projectPath, 'package-lock.json');
  const shrinkwrapPath = path.join(projectPath, 'npm-shrinkwrap.json');
  const lockPath = fs.existsSync(pkgLockPath) ? pkgLockPath : shrinkwrapPath;
  const lockName = path.basename(lockPath);
  let lock;
  try {
    lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  } catch (error) {
    return { packageManager, nodes: new Map(), edges: [], roots: [], incomplete: true, incompleteReason: `Could not read ${lockName}: ${error.message}` };
  }

  if (!lock.packages) {
    // lockfileVersion 1 (npm <=6): a different, nested `dependencies` shape
    // this parser doesn't read yet.
    return {
      packageManager,
      nodes: new Map(),
      edges: [],
      roots: [],
      incomplete: true,
      incompleteReason: `${lockName} is lockfileVersion ${lock.lockfileVersion || 1}, which this parser doesn't support yet (needs lockfileVersion 2 or 3)`
    };
  }

  return loadNpmGraph(lock);
}

module.exports = { loadDependencyGraph, detectPackageManager, resolveInLockfile, listInstallScripts };

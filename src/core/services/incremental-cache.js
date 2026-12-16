// src/core/services/incremental-cache.js
//
// Incremental scanning & dependency-diff cache stored under
// ~/.devcompass/cache/incremental/<projectHash>.json (respecting DEVCOMPASS_HOME).
// Separately tracks dependency fingerprints (lockfile + manifests + local
// install-script headers), source tree fingerprints, cached lockfile graphs,
// complete per-collector results, and CVE dependency diffs so unchanged scopes
// reuse verified results safely without skipping policy gates or hiding errors.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { version } = require('../../../package.json');
const { getCacheDir } = require('../../shared/utils/devcompass-home');
const { collectSourceFiles } = require('../../features/unused/ast-code.scanner');
const logger = require('../../shared/utils/logger').default;

const INCREMENTAL_CACHE_VERSION = 1;
const DEFAULT_INCREMENTAL_TTL_SECONDS = 3600; // 1 hour for network-backed collectors
const STATIC_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

const DEPS_SCOPED_COLLECTORS = new Set([
  'cve',
  'license',
  'quality',
  'security-local',
  'security',
  'outdated',
  'ecosystem',
  'predictive'
]);
const SOURCE_SCOPED_COLLECTORS = new Set(['unused', 'unused-code']);
const NON_REUSABLE_COLLECTORS = new Set(['container', 'polyglot']);

const LOCKFILE_CANDIDATES = [
  { file: 'package-lock.json', pm: 'npm' },
  { file: 'pnpm-lock.yaml', pm: 'pnpm' },
  { file: 'yarn.lock', pm: 'yarn' },
  { file: 'bun.lock', pm: 'bun' },
  { file: 'bun.lockb', pm: 'bun' }
];

function projectHash(projectPath) {
  return crypto.createHash('sha256').update(path.resolve(projectPath)).digest('hex').slice(0, 16);
}

function getIncrementalCacheDir() {
  return path.join(getCacheDir(), 'incremental');
}

function getIncrementalCachePath(projectPath = process.cwd()) {
  return path.join(getIncrementalCacheDir(), `${projectHash(projectPath)}.json`);
}

function writeAtomicJson(targetPath, payload) {
  const dir = path.dirname(targetPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tempPath = `${targetPath}.${process.pid}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(payload), 'utf8');
  try {
    fs.renameSync(tempPath, targetPath);
  } catch {
    if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
    fs.renameSync(tempPath, targetPath);
  }
}

function pickRelevantPkgFields(pkg) {
  if (!pkg || typeof pkg !== 'object') return {};
  return {
    name: pkg.name || null,
    version: pkg.version || null,
    license: pkg.license || null,
    dependencies: pkg.dependencies || null,
    devDependencies: pkg.devDependencies || null,
    optionalDependencies: pkg.optionalDependencies || null,
    peerDependencies: pkg.peerDependencies || null,
    overrides: pkg.overrides || null,
    resolutions: pkg.resolutions || null,
    pnpm: pkg.pnpm || null,
    workspaces: pkg.workspaces || null
  };
}

function sha256Text(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function hashFileIfExists(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const stats = fs.statSync(filePath);
    if (!stats.isFile()) return null;
    const buf = fs.readFileSync(filePath);
    return {
      size: stats.size,
      mtimeMs: Math.trunc(stats.mtimeMs),
      sha256: crypto.createHash('sha256').update(buf).digest('hex')
    };
  } catch {
    return null;
  }
}

function computeLockfileAndManifestSignature(projectPath, packageJson, workspacePackages = []) {
  let activeLockfile = null;
  let lockfileInfo = null;
  for (const cand of LOCKFILE_CANDIDATES) {
    const info = hashFileIfExists(path.join(projectPath, cand.file));
    if (info) {
      activeLockfile = cand.file;
      lockfileInfo = info;
      break;
    }
  }

  const rootDepsPayload = pickRelevantPkgFields(packageJson);
  const wsPayload = (workspacePackages || []).map(ws => ({
    name: ws?.name || null,
    dir: ws?.dir || ws?.path || null,
    pkg: pickRelevantPkgFields(ws?.packageJson)
  }));
  const configInfo = hashFileIfExists(path.join(projectPath, 'devcompass.config.json'));

  const manifestHash = sha256Text(JSON.stringify({
    rootDepsPayload,
    wsPayload,
    configHash: configInfo?.sha256 || null
  }));
  const lockfileHash = lockfileInfo?.sha256 || 'none';
  const nodeModulesPath = path.join(projectPath, 'node_modules');
  const hasNodeModules = fs.existsSync(nodeModulesPath);

  const pmStateHints = [];
  if (hasNodeModules) {
    for (const marker of ['.package-lock.json', '.pnpm/lock.yaml', '.yarn-state.yml']) {
      try {
        const markerPath = path.join(nodeModulesPath, marker);
        if (fs.existsSync(markerPath)) {
          const st = fs.statSync(markerPath);
          pmStateHints.push(`${marker}:${st.size}:${Math.trunc(st.mtimeMs)}`);
        }
      } catch { /* ignore */ }
    }
    const directNames = Object.keys({
      ...(packageJson?.dependencies || {}),
      ...(packageJson?.devDependencies || {}),
      ...(packageJson?.optionalDependencies || {})
    }).sort();
    for (const name of directNames.slice(0, 250)) {
      try {
        const modPkg = path.join(nodeModulesPath, name, 'package.json');
        if (fs.existsSync(modPkg)) {
          const st = fs.statSync(modPkg);
          pmStateHints.push(`${name}:${st.size}:${Math.trunc(st.mtimeMs)}`);
        }
      } catch { /* ignore */ }
    }
  }

  const depsHash = sha256Text(JSON.stringify({
    manifestHash,
    lockfileName: activeLockfile,
    lockfileHash,
    hasNodeModules,
    pmStateHints
  }));

  return {
    lockfileName: activeLockfile,
    lockfileHash,
    manifestHash,
    depsHash,
    hasNodeModules
  };
}

function computeSourceSignature(projectPath, { production = false, ignoreTests = false } = {}) {
  const root = path.resolve(projectPath);
  const sourceFiles = collectSourceFiles(root, { production, ignoreTests });
  const records = [];
  for (const file of sourceFiles) {
    try {
      const st = fs.statSync(file.fullPath);
      records.push(`${file.relPath}:${st.size}:${Math.trunc(st.mtimeMs)}`);
    } catch { /* ignore */ }
  }
  records.sort();

  const metaFiles = ['tsconfig.json', 'jsconfig.json', 'knip.json', '.gitignore'];
  const metaHashes = metaFiles.map(name => {
    const info = hashFileIfExists(path.join(root, name));
    return `${name}:${info ? info.sha256 : 'missing'}`;
  });

  return {
    sourceFileCount: records.length,
    sourceHash: sha256Text(JSON.stringify({ records, metaHashes }))
  };
}

function buildPackageMap(graph, packageJson = {}) {
  const pkgMap = {};
  if (graph && !graph.incomplete && graph.nodes instanceof Map) {
    const sortedNodes = Array.from(graph.nodes.values()).sort((a, b) => a.id.localeCompare(b.id));
    for (const node of sortedNodes) {
      pkgMap[node.id] = {
        name: node.name,
        version: node.version,
        direct: Boolean(node.direct),
        dev: Boolean(node.dev),
        optional: Boolean(node.optional),
        hasInstallScript: Boolean(node.hasInstallScript),
        license: node.license || null
      };
    }
    return pkgMap;
  }

  const declared = {
    ...(packageJson?.dependencies || {}),
    ...(packageJson?.devDependencies || {}),
    ...(packageJson?.optionalDependencies || {})
  };
  for (const name of Object.keys(declared).sort()) {
    const raw = String(declared[name] || '');
    const ver = raw.replace(/^[\^~>=<\s]+/, '') || raw || 'unknown';
    const id = `${name}@${ver}`;
    pkgMap[id] = {
      name,
      version: ver,
      direct: true,
      dev: Boolean(packageJson?.devDependencies?.[name] && !packageJson?.dependencies?.[name]),
      optional: Boolean(packageJson?.optionalDependencies?.[name] && !packageJson?.dependencies?.[name]),
      hasInstallScript: false,
      license: null
    };
  }
  return pkgMap;
}

function diffPackageMaps(prevMap = {}, currMap = {}) {
  const prevByName = new Map();
  for (const info of Object.values(prevMap)) {
    if (!info?.name) continue;
    if (!prevByName.has(info.name)) prevByName.set(info.name, new Set());
    prevByName.get(info.name).add(info.version);
  }

  const unchangedIds = [];
  const addedIds = [];
  const updatedIds = [];
  const addedPackages = [];
  const updatedPackages = [];
  const removedIds = [];

  for (const [id, info] of Object.entries(currMap)) {
    if (prevMap[id]) {
      unchangedIds.push(id);
    } else if (prevByName.has(info.name)) {
      updatedIds.push(id);
      updatedPackages.push({ id, name: info.name, version: info.version });
    } else {
      addedIds.push(id);
      addedPackages.push({ id, name: info.name, version: info.version });
    }
  }

  for (const id of Object.keys(prevMap)) {
    if (!currMap[id]) removedIds.push(id);
  }

  return {
    addedIds,
    updatedIds,
    removedIds,
    unchangedIds,
    addedPackages,
    updatedPackages
  };
}

function dehydrateGraph(graph) {
  if (!graph) return null;
  return {
    packageManager: graph.packageManager ?? null,
    incomplete: Boolean(graph.incomplete),
    incompleteReason: graph.incompleteReason || null,
    nodes: graph.nodes instanceof Map ? Array.from(graph.nodes.entries()) : [],
    edges: Array.isArray(graph.edges) ? graph.edges : [],
    roots: Array.isArray(graph.roots) ? graph.roots : []
  };
}

function hydrateCachedGraph(raw) {
  if (!raw || !Array.isArray(raw.nodes)) return null;
  const restored = {
    packageManager: raw.packageManager ?? null,
    nodes: new Map(raw.nodes),
    edges: Array.isArray(raw.edges) ? raw.edges : [],
    roots: Array.isArray(raw.roots) ? raw.roots : []
  };
  if (raw.incomplete) {
    restored.incomplete = true;
    restored.incompleteReason = raw.incompleteReason || null;
  }
  return restored;
}

function loadIncrementalState(projectPath = process.cwd()) {
  try {
    const cacheFile = getIncrementalCachePath(projectPath);
    if (!fs.existsSync(cacheFile)) return null;
    const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (!parsed || parsed.cacheVersion !== INCREMENTAL_CACHE_VERSION || parsed.toolVersion !== version) {
      return null;
    }
    return parsed;
  } catch (error) {
    logger.debug('Failed to load incremental cache:', error.message);
    return null;
  }
}

function saveIncrementalState(projectPath = process.cwd(), state) {
  try {
    const cacheFile = getIncrementalCachePath(projectPath);
    writeAtomicJson(cacheFile, {
      ...state,
      cacheVersion: INCREMENTAL_CACHE_VERSION,
      toolVersion: version,
      savedAt: new Date().toISOString()
    });
  } catch (error) {
    logger.debug('Failed to save incremental cache:', error.message);
  }
}

function isCollectorCacheValid(id, entry, {
  nowMs = Date.now(),
  ttlMs = DEFAULT_INCREMENTAL_TTL_SECONDS * 1000,
  needsNetwork = true,
  offline = false,
  depsChanged = true,
  sourceChanged = true,
  configKey = ''
} = {}) {
  if (NON_REUSABLE_COLLECTORS.has(id)) return false;
  if (!entry || entry.status !== 'complete' || !Array.isArray(entry.findings)) return false;
  if (entry.configKey !== configKey) return false;
  const fetchedAt = Number.isFinite(entry.fetchedAt) ? entry.fetchedAt : entry.savedAtMs;
  if (!Number.isFinite(fetchedAt)) return false;
  if (Number.isFinite(entry.expiresAt) && nowMs > entry.expiresAt) return false;

  if (needsNetwork) {
    if (!offline && entry.offline) return false;
    if (nowMs - fetchedAt > ttlMs) return false;
  } else if (nowMs - fetchedAt > Math.max(ttlMs, STATIC_CACHE_TTL_MS)) {
    return false;
  }

  if (DEPS_SCOPED_COLLECTORS.has(id)) return !depsChanged;
  if (SOURCE_SCOPED_COLLECTORS.has(id)) return !sourceChanged && !depsChanged;
  return !depsChanged && !sourceChanged;
}

function clearIncrementalCaches() {
  try {
    const dir = getIncrementalCacheDir();
    if (!fs.existsSync(dir)) return 0;
    let count = 0;
    for (const file of fs.readdirSync(dir)) {
      if (file.endsWith('.json') || file.endsWith('.tmp')) {
        try { fs.unlinkSync(path.join(dir, file)); count++; } catch { /* ignore */ }
      }
    }
    return count;
  } catch {
    return 0;
  }
}

module.exports = {
  INCREMENTAL_CACHE_VERSION,
  DEFAULT_INCREMENTAL_TTL_SECONDS,
  STATIC_CACHE_TTL_MS,
  DEPS_SCOPED_COLLECTORS,
  SOURCE_SCOPED_COLLECTORS,
  NON_REUSABLE_COLLECTORS,
  getIncrementalCacheDir,
  getIncrementalCachePath,
  computeLockfileAndManifestSignature,
  computeSourceSignature,
  buildPackageMap,
  diffPackageMaps,
  dehydrateGraph,
  hydrateCachedGraph,
  loadIncrementalState,
  saveIncrementalState,
  isCollectorCacheValid,
  clearIncrementalCaches
};

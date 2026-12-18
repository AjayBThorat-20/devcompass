// src/features/preinstall/tree-resolver.js
//
// Full-tree pre-install resolution & lockfile integrity guard (`P0-02b`).
// Resolves the complete transitive dependency tree in an isolated temp directory
// via `npm install --package-lock-only --ignore-scripts` (zero lifecycle hook
// execution), screens every node, and verifies post-install lockfile integrity
// with manifest/lockfile rollback on mismatch.

const fs = require('fs');
const os = require('os');
const path = require('path');
const spawn = require('cross-spawn');
const { DEFAULT_REGISTRY_URL, resolveRegistryConfig } = require('../../shared/services/registry-client');
const { parsePackageSpec } = require('./package-spec');

const LOCKFILE_NAMES = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'];

function extractPkgNameFromLockPath(pkgPath) {
  if (!pkgPath) return null;
  const parts = String(pkgPath).split('node_modules/');
  const tail = parts[parts.length - 1];
  return tail || null;
}

function collectV1Dependencies(depsObj, outMap, direct = true) {
  if (!depsObj || typeof depsObj !== 'object') return;
  for (const [name, info] of Object.entries(depsObj)) {
    if (!info || typeof info !== 'object' || !info.version) continue;
    const id = `${name}@${info.version}`;
    if (!outMap.has(id)) {
      outMap.set(id, {
        id,
        name,
        version: info.version,
        integrity: info.integrity || null,
        resolved: info.resolved || null,
        direct,
        dev: Boolean(info.dev),
        optional: Boolean(info.optional)
      });
    }
    if (info.dependencies) {
      collectV1Dependencies(info.dependencies, outMap, false);
    }
  }
}

function parseLockfileNodes(lockObj) {
  const nodes = new Map();
  if (!lockObj || typeof lockObj !== 'object') return nodes;

  if (lockObj.packages && typeof lockObj.packages === 'object') {
    const rootEntry = lockObj.packages[''] || {};
    const directNames = new Set([
      ...Object.keys(rootEntry.dependencies || {}),
      ...Object.keys(rootEntry.devDependencies || {}),
      ...Object.keys(rootEntry.optionalDependencies || {})
    ]);

    for (const [pkgPath, entry] of Object.entries(lockObj.packages)) {
      if (!pkgPath || !entry || typeof entry !== 'object' || !entry.version) continue;
      if (entry.link) continue;
      const name = entry.name || extractPkgNameFromLockPath(pkgPath);
      if (!name) continue;
      const id = `${name}@${entry.version}`;
      const isTopLevel = !pkgPath.slice(pkgPath.indexOf('node_modules/') + 'node_modules/'.length).includes('node_modules/');
      if (!nodes.has(id)) {
        nodes.set(id, {
          id,
          name,
          version: entry.version,
          integrity: entry.integrity || null,
          resolved: entry.resolved || null,
          direct: Boolean(isTopLevel && directNames.has(name)),
          dev: Boolean(entry.dev),
          optional: Boolean(entry.optional)
        });
      }
    }
  } else if (lockObj.dependencies && typeof lockObj.dependencies === 'object') {
    collectV1Dependencies(lockObj.dependencies, nodes, true);
  }

  return nodes;
}

function readLockfileNodes(projectPath) {
  const lockPath = path.join(projectPath, 'package-lock.json');
  if (!fs.existsSync(lockPath)) return { exists: false, nodes: new Map(), raw: null };
  try {
    const raw = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    return { exists: true, nodes: parseLockfileNodes(raw), raw };
  } catch (err) {
    return { exists: true, nodes: new Map(), raw: null, error: err.message };
  }
}

function defaultLockfileResolver({ tempDir, specs, registryUrl, timeout = 60000 }) {
  const args = [
    'install',
    '--package-lock-only',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    '--no-progress'
  ];
  if (registryUrl && registryUrl !== DEFAULT_REGISTRY_URL) {
    args.push(`--registry=${registryUrl}`);
  }
  args.push(...specs);

  const result = spawn.sync('npm', args, {
    cwd: tempDir,
    encoding: 'utf8',
    timeout,
    maxBuffer: 20 * 1024 * 1024,
    windowsHide: true
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim().split('\n')[0];
    throw new Error(`npm --package-lock-only exited with code ${result.status}${detail ? `: ${detail}` : ''}`);
  }
}

async function resolveDependencyTree(rawSpecs, options = {}) {
  const {
    projectPath = process.cwd(),
    env = process.env,
    timeout = 60000,
    lockfileResolver = null
  } = options;

  const registrySpecs = [];
  for (const spec of rawSpecs || []) {
    try {
      const parsed = parsePackageSpec(spec);
      if (!parsed.isRemoteUrl) registrySpecs.push(parsed.raw);
    } catch { /* ignore invalid spec here; direct checker reports it */ }
  }

  if (registrySpecs.length === 0) {
    return { ok: true, skipped: true, nodes: [], expectedIntegrities: new Map(), registryUrl: DEFAULT_REGISTRY_URL };
  }

  const registryCfg = resolveRegistryConfig({ projectPath, env });
  const registryUrl = registryCfg.registry || DEFAULT_REGISTRY_URL;

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-tree-'));
  try {
    let basePkg = { name: 'devcompass-preinstall-tree', version: '1.0.0', private: true };
    const projectPkgPath = projectPath ? path.join(projectPath, 'package.json') : null;
    if (projectPkgPath && fs.existsSync(projectPkgPath)) {
      try {
        const rootPkg = JSON.parse(fs.readFileSync(projectPkgPath, 'utf8'));
        basePkg = {
          name: rootPkg.name || 'devcompass-preinstall-tree',
          version: rootPkg.version || '1.0.0',
          private: true,
          ...(rootPkg.dependencies ? { dependencies: rootPkg.dependencies } : {}),
          ...(rootPkg.devDependencies ? { devDependencies: rootPkg.devDependencies } : {}),
          ...(rootPkg.optionalDependencies ? { optionalDependencies: rootPkg.optionalDependencies } : {}),
          ...(rootPkg.overrides ? { overrides: rootPkg.overrides } : {})
        };
      } catch { /* use minimal empty manifest */ }
    }
    fs.writeFileSync(path.join(tempDir, 'package.json'), JSON.stringify(basePkg, null, 2) + '\n', 'utf8');

    const rootNpmrc = projectPath ? path.join(projectPath, '.npmrc') : null;
    if (rootNpmrc && fs.existsSync(rootNpmrc)) {
      fs.copyFileSync(rootNpmrc, path.join(tempDir, '.npmrc'));
    }

    const resolverFn = lockfileResolver || defaultLockfileResolver;
    await resolverFn({ tempDir, specs: registrySpecs, registryUrl, timeout, projectPath });

    const resolvedLock = readLockfileNodes(tempDir);
    if (!resolvedLock.exists || resolvedLock.error) {
      return {
        ok: false,
        error: resolvedLock.error || 'Pre-install resolution did not produce package-lock.json',
        nodes: [],
        expectedIntegrities: new Map(),
        registryUrl
      };
    }

    const nodes = Array.from(resolvedLock.nodes.values());
    const expectedIntegrities = new Map();
    for (const node of nodes) {
      if (node.integrity) expectedIntegrities.set(node.id, node.integrity);
    }

    return {
      ok: true,
      nodes,
      expectedIntegrities,
      registryUrl,
      lockfile: resolvedLock.raw
    };
  } catch (error) {
    return {
      ok: false,
      error: error.message || 'Full-tree resolution failed',
      nodes: [],
      expectedIntegrities: new Map(),
      registryUrl
    };
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch { /* best-effort cleanup */ }
  }
}

function verifyInstalledLockfileIntegrities({
  projectPath,
  expectedIntegrities = new Map(),
  screenedIds = new Set(),
  preExistingNodes = new Map()
} = {}) {
  const after = readLockfileNodes(projectPath);
  if (!after.exists) {
    return { ok: true, checked: false, mismatches: [] };
  }
  if (after.error) {
    return {
      ok: false,
      checked: true,
      mismatches: [{ id: 'package-lock.json', reason: 'unreadable-lockfile', detail: after.error }]
    };
  }

  const mismatches = [];
  for (const [id, node] of after.nodes.entries()) {
    const expected = expectedIntegrities instanceof Map ? expectedIntegrities.get(id) : expectedIntegrities?.[id];
    if (expected && node.integrity && node.integrity !== expected) {
      mismatches.push({
        id,
        reason: 'integrity-mismatch',
        expected,
        actual: node.integrity
      });
      continue;
    }
    if (expected && !node.integrity) {
      mismatches.push({
        id,
        reason: 'missing-integrity',
        expected,
        actual: null
      });
      continue;
    }

    if (screenedIds instanceof Set && screenedIds.size > 0) {
      const wasPreExisting = preExistingNodes instanceof Map && preExistingNodes.has(id);
      if (!screenedIds.has(id) && !wasPreExisting) {
        mismatches.push({
          id,
          reason: 'unscreened-package-added',
          actual: node.integrity || null
        });
      }
    }
  }

  return { ok: mismatches.length === 0, checked: true, mismatches };
}

function snapshotInstallFiles(projectPath) {
  const files = new Map();
  const existed = new Set();
  for (const rel of ['package.json', ...LOCKFILE_NAMES]) {
    const abs = path.join(projectPath, rel);
    if (fs.existsSync(abs)) {
      existed.add(rel);
      files.set(rel, fs.readFileSync(abs));
    }
  }
  const preExistingLock = readLockfileNodes(projectPath);
  return {
    files,
    existed,
    preExistingNodes: preExistingLock.nodes
  };
}

async function restoreInstallFiles(projectPath, snapshot, { packageManager = 'npm', rollbackRunner = null } = {}) {
  let manifestRestored = false;
  try {
    for (const rel of ['package.json', ...LOCKFILE_NAMES]) {
      const abs = path.join(projectPath, rel);
      if (snapshot.existed.has(rel) && snapshot.files.has(rel)) {
        fs.writeFileSync(abs, snapshot.files.get(rel));
      } else if (!snapshot.existed.has(rel) && fs.existsSync(abs)) {
        fs.rmSync(abs, { force: true });
      }
    }
    manifestRestored = true;
  } catch {
    manifestRestored = false;
  }

  if (typeof rollbackRunner === 'function') {
    await rollbackRunner(packageManager, ['install', '--ignore-scripts'], projectPath);
  }
  return { manifestRestored };
}

module.exports = {
  LOCKFILE_NAMES,
  parseLockfileNodes,
  readLockfileNodes,
  resolveDependencyTree,
  verifyInstalledLockfileIntegrities,
  snapshotInstallFiles,
  restoreInstallFiles
};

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
const { parseYarnLock, parsePnpmLock, parseBunLock, stripJsonCommentsAndTrailingCommas } = require('../../core/graph/lockfiles');
const { loadWorkspacePackages } = require('../../core/graph/workspaces');

const LOCKFILE_NAMES = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'];

const PM_LOCKFILES = {
  npm: ['package-lock.json', 'npm-shrinkwrap.json'],
  pnpm: ['pnpm-lock.yaml'],
  yarn: ['yarn.lock'],
  bun: ['bun.lock', 'bun.lockb']
};

function extractPkgNameFromLockPath(pkgPath) {
  if (!pkgPath) return null;
  const parts = String(pkgPath).split('node_modules/');
  const tail = parts[parts.length - 1];
  return tail || null;
}

function recordOccurrence(occurrences, occ) {
  if (!occurrences.has(occ.id)) occurrences.set(occ.id, []);
  occurrences.get(occ.id).push(occ);
}

function collectV1Dependencies(depsObj, outMap, direct = true, occurrences = new Map(), parentPath = '') {
  if (!depsObj || typeof depsObj !== 'object') return;
  for (const [name, info] of Object.entries(depsObj)) {
    if (!info || typeof info !== 'object' || !info.version) continue;
    const id = `${name}@${info.version}`;
    const pkgPath = parentPath ? `${parentPath}/node_modules/${name}` : `node_modules/${name}`;
    const occ = {
      id,
      name,
      version: info.version,
      path: pkgPath,
      integrity: info.integrity || null,
      resolved: info.resolved || null,
      direct,
      dev: Boolean(info.dev),
      optional: Boolean(info.optional)
    };
    recordOccurrence(occurrences, occ);
    if (!outMap.has(id)) {
      outMap.set(id, {
        ...occ,
        occurrences: occurrences.get(id)
      });
    } else {
      const existing = outMap.get(id);
      if (direct) existing.direct = true;
      if (!info.dev) existing.dev = false;
      if (!info.optional) existing.optional = false;
      if (!existing.integrity && info.integrity) existing.integrity = info.integrity;
    }
    if (info.dependencies) {
      collectV1Dependencies(info.dependencies, outMap, false, occurrences, pkgPath);
    }
  }
}

function parseLockfileNodesWithOccurrences(lockObj) {
  const nodes = new Map();
  const occurrences = new Map();
  if (!lockObj || typeof lockObj !== 'object') return { nodes, occurrences };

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
      const direct = Boolean(isTopLevel && directNames.has(name));
      const occ = {
        id,
        name,
        version: entry.version,
        path: pkgPath,
        integrity: entry.integrity || null,
        resolved: entry.resolved || null,
        direct,
        dev: Boolean(entry.dev),
        optional: Boolean(entry.optional)
      };
      recordOccurrence(occurrences, occ);
      if (!nodes.has(id)) {
        nodes.set(id, {
          ...occ,
          occurrences: occurrences.get(id)
        });
      } else {
        const existing = nodes.get(id);
        if (direct) existing.direct = true;
        if (!entry.dev) existing.dev = false;
        if (!entry.optional) existing.optional = false;
        if (!existing.integrity && entry.integrity) existing.integrity = entry.integrity;
      }
    }
  } else if (lockObj.dependencies && typeof lockObj.dependencies === 'object') {
    collectV1Dependencies(lockObj.dependencies, nodes, true, occurrences, '');
  }

  return { nodes, occurrences };
}

function parseLockfileNodes(lockObj) {
  return parseLockfileNodesWithOccurrences(lockObj).nodes;
}

function buildOccurrencesFromGraphNodes(graphNodes) {
  const occurrences = new Map();
  for (const [id, node] of graphNodes.entries()) {
    const paths = Array.isArray(node.paths) && node.paths.length > 0 ? node.paths : [`node_modules/${node.name}`];
    const list = [];
    for (const p of paths) {
      list.push({
        id,
        name: node.name,
        version: node.version,
        path: p,
        integrity: node.integrity || null,
        resolved: null,
        direct: Boolean(node.direct),
        dev: Boolean(node.dev),
        optional: Boolean(node.optional)
      });
    }
    occurrences.set(id, list);
    node.occurrences = list;
  }
  return occurrences;
}

function readRootManifest(projectPath) {
  try {
    const pkgPath = path.join(projectPath, 'package.json');
    if (fs.existsSync(pkgPath)) {
      return JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    }
  } catch { /* ignore invalid root package.json here */ }
  return {};
}

function readLockfileNodes(projectPath, packageManager = null) {
  const normalizedPm = packageManager && PM_LOCKFILES[packageManager] ? packageManager : null;
  const candidates = normalizedPm ? PM_LOCKFILES[normalizedPm] : LOCKFILE_NAMES;
  let foundFile = null;
  for (const name of candidates) {
    if (fs.existsSync(path.join(projectPath, name))) {
      foundFile = name;
      break;
    }
  }

  if (!foundFile) {
    return {
      exists: false,
      file: candidates[0],
      packageManager: normalizedPm,
      nodes: new Map(),
      occurrences: new Map(),
      raw: null
    };
  }

  const lockPath = path.join(projectPath, foundFile);

  if (foundFile === 'package-lock.json' || foundFile === 'npm-shrinkwrap.json') {
    try {
      const raw = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      const { nodes, occurrences } = parseLockfileNodesWithOccurrences(raw);
      return { exists: true, file: foundFile, packageManager: 'npm', nodes, occurrences, raw };
    } catch (err) {
      return { exists: true, file: foundFile, packageManager: 'npm', nodes: new Map(), occurrences: new Map(), raw: null, error: err.message };
    }
  }

  if (foundFile === 'bun.lockb') {
    return {
      exists: true,
      file: foundFile,
      packageManager: 'bun',
      nodes: new Map(),
      occurrences: new Map(),
      raw: null,
      error: 'Binary bun.lockb cannot be statically inspected without text bun.lock'
    };
  }

  try {
    const content = fs.readFileSync(lockPath, 'utf8');
    const rootPkg = readRootManifest(projectPath);

    if (foundFile === 'pnpm-lock.yaml') {
      const parsed = parsePnpmLock(content, rootPkg);
      if (!parsed) {
        if (/^\s*lockfileVersion\s*:/m.test(content)) {
          return { exists: true, file: foundFile, packageManager: 'pnpm', nodes: new Map(), occurrences: new Map(), raw: content };
        }
        return { exists: true, file: foundFile, packageManager: 'pnpm', nodes: new Map(), occurrences: new Map(), raw: null, error: 'Invalid or unparseable pnpm-lock.yaml' };
      }
      const occurrences = buildOccurrencesFromGraphNodes(parsed.nodes);
      return { exists: true, file: foundFile, packageManager: 'pnpm', nodes: parsed.nodes, occurrences, raw: content };
    }

    if (foundFile === 'yarn.lock') {
      const parsed = parseYarnLock(content, rootPkg);
      if (!parsed) {
        if (/#\s*yarn lockfile|__metadata\s*:|lockfileVersion/i.test(content) || !content.trim()) {
          return { exists: true, file: foundFile, packageManager: 'yarn', nodes: new Map(), occurrences: new Map(), raw: content };
        }
        return { exists: true, file: foundFile, packageManager: 'yarn', nodes: new Map(), occurrences: new Map(), raw: null, error: 'Invalid or unparseable yarn.lock' };
      }
      const occurrences = buildOccurrencesFromGraphNodes(parsed.nodes);
      return { exists: true, file: foundFile, packageManager: 'yarn', nodes: parsed.nodes, occurrences, raw: content };
    }

    if (foundFile === 'bun.lock') {
      const rawJson = JSON.parse(stripJsonCommentsAndTrailingCommas(content));
      const parsed = parseBunLock(content, rootPkg);
      if (!parsed) {
        if (rawJson && typeof rawJson === 'object' && (!rawJson.packages || Object.keys(rawJson.packages).length === 0)) {
          return { exists: true, file: foundFile, packageManager: 'bun', nodes: new Map(), occurrences: new Map(), raw: rawJson };
        }
        return { exists: true, file: foundFile, packageManager: 'bun', nodes: new Map(), occurrences: new Map(), raw: null, error: 'Invalid or unparseable bun.lock' };
      }
      const occurrences = buildOccurrencesFromGraphNodes(parsed.nodes);
      return { exists: true, file: foundFile, packageManager: 'bun', nodes: parsed.nodes, occurrences, raw: rawJson };
    }

    return { exists: true, file: foundFile, packageManager: normalizedPm, nodes: new Map(), occurrences: new Map(), raw: null, error: `Unsupported lockfile: ${foundFile}` };
  } catch (err) {
    return { exists: true, file: foundFile, packageManager: normalizedPm, nodes: new Map(), occurrences: new Map(), raw: null, error: err.message };
  }
}

function defaultLockfileResolver({ tempDir, specs, registryUrl, packageManager = 'npm', passthroughFlags = [], env = process.env, timeout = 60000 }) {
  const pm = ['npm', 'pnpm', 'yarn', 'bun'].includes(packageManager) ? packageManager : 'npm';
  if (pm === 'pnpm') {
    const hasExplicitRegistry = (passthroughFlags || []).some(f => f === '--registry' || String(f).startsWith('--registry='));
    const safePnpmFlags = (passthroughFlags || []).filter(f => f !== '--no-audit' && f !== '--no-fund' && f !== '--no-progress');
    const args = specs.length > 0
      ? ['add', '--lockfile-only', '--ignore-scripts', '--config.auto-install-peers=false']
      : ['install', '--lockfile-only', '--ignore-scripts', '--config.auto-install-peers=false'];
    if (!hasExplicitRegistry && registryUrl && registryUrl !== DEFAULT_REGISTRY_URL) {
      args.push(`--registry=${registryUrl}`);
    }
    if (safePnpmFlags.length > 0) args.push(...safePnpmFlags);
    if (specs.length > 0) args.push(...specs);

    const result = spawn.sync('pnpm', args, {
      cwd: tempDir,
      encoding: 'utf8',
      timeout,
      maxBuffer: 20 * 1024 * 1024,
      windowsHide: true,
      env: { ...env, npm_config_manage_package_manager_versions: 'false', CI: 'true' }
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      const detail = (result.stderr || result.stdout || '').trim().split('\n')[0];
      throw new Error(`pnpm --lockfile-only exited with code ${result.status}${detail ? `: ${detail}` : ''}`);
    }
    return;
  }
  if (pm !== 'npm') {
    throw new Error(`Isolated lockfile-only preflight resolution is not yet implemented for "${pm}"; refusing to substitute npm resolution`);
  }
  const args = [
    'install',
    '--package-lock-only',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    '--no-progress'
  ];
  const hasExplicitRegistry = (passthroughFlags || []).some(f => f === '--registry' || String(f).startsWith('--registry='));
  if (!hasExplicitRegistry && registryUrl && registryUrl !== DEFAULT_REGISTRY_URL) {
    args.push(`--registry=${registryUrl}`);
  }
  if (Array.isArray(passthroughFlags) && passthroughFlags.length > 0) {
    args.push(...passthroughFlags);
  }
  args.push(...specs);

  const result = spawn.sync('npm', args, {
    cwd: tempDir,
    encoding: 'utf8',
    timeout,
    maxBuffer: 20 * 1024 * 1024,
    windowsHide: true,
    env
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
    packageManager = 'npm',
    passthroughFlags = [],
    registryUrl: explicitRegistryUrl = null,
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
  const registryUrl = explicitRegistryUrl || registryCfg.registry || DEFAULT_REGISTRY_URL;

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
          ...(rootPkg.overrides ? { overrides: rootPkg.overrides } : {}),
          ...(rootPkg.workspaces ? { workspaces: rootPkg.workspaces } : {})
        };
      } catch { /* use minimal empty manifest */ }
    }
    fs.writeFileSync(path.join(tempDir, 'package.json'), JSON.stringify(basePkg, null, 2) + '\n', 'utf8');

    const rootNpmrc = projectPath ? path.join(projectPath, '.npmrc') : null;
    if (rootNpmrc && fs.existsSync(rootNpmrc)) {
      fs.copyFileSync(rootNpmrc, path.join(tempDir, '.npmrc'));
    }

    // Copy workspace configuration and contained workspace member manifests so
    // isolated preflight resolution sees the real workspace structure (Rev02 P0-01).
    if (projectPath && fs.existsSync(projectPath)) {
      const pnpmWsYaml = path.join(projectPath, 'pnpm-workspace.yaml');
      if (fs.existsSync(pnpmWsYaml)) {
        fs.copyFileSync(pnpmWsYaml, path.join(tempDir, 'pnpm-workspace.yaml'));
      }
      const realRoot = fs.realpathSync(projectPath);
      const wsMembers = loadWorkspacePackages(projectPath, basePkg);
      for (const ws of wsMembers) {
        try {
          const realWsDir = fs.realpathSync(ws.dir);
          if (realWsDir !== realRoot && !realWsDir.startsWith(realRoot + path.sep)) continue;
          const relDir = path.relative(realRoot, realWsDir);
          const destDir = path.join(tempDir, relDir);
          fs.mkdirSync(destDir, { recursive: true });
          const wsPkgPath = path.join(ws.dir, 'package.json');
          if (fs.existsSync(wsPkgPath)) fs.copyFileSync(wsPkgPath, path.join(destDir, 'package.json'));
        } catch { /* skip unreadable member */ }
      }
    }

    const resolverFn = lockfileResolver || defaultLockfileResolver;
    await resolverFn({ tempDir, specs: registrySpecs, registryUrl, packageManager, passthroughFlags, env, timeout, projectPath });

    const resolvedLock = readLockfileNodes(tempDir, packageManager === 'npm' ? 'npm' : packageManager);
    if (!resolvedLock.exists || resolvedLock.error) {
      return {
        ok: false,
        error: resolvedLock.error || 'Pre-install resolution did not produce package-lock.json',
        nodes: [],
        occurrences: new Map(),
        expectedIntegrities: new Map(),
        registryUrl
      };
    }

    const nodes = Array.from(resolvedLock.nodes.values());
    const expectedIntegrities = new Map();
    for (const [id, occList] of resolvedLock.occurrences.entries()) {
      for (const occ of occList) {
        if (occ.integrity && !expectedIntegrities.has(id)) {
          expectedIntegrities.set(id, occ.integrity);
        }
      }
    }

    return {
      ok: true,
      nodes,
      occurrences: resolvedLock.occurrences,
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
  packageManager = null,
  expectedIntegrities = new Map(),
  screenedIds = new Set(),
  expectedOccurrences = new Map(),
  preExistingNodes = new Map(),
  preExistingOccurrences = new Map()
} = {}) {
  const after = readLockfileNodes(projectPath, packageManager);
  if (!after.exists) {
    const lockName = after.file || 'lockfile';
    return {
      ok: false,
      checked: true,
      reason: 'missing-lockfile',
      mismatches: [{
        id: lockName,
        reason: 'missing-lockfile',
        detail: `Expected ${lockName} was not found after install`
      }]
    };
  }
  if (after.error) {
    return {
      ok: false,
      checked: true,
      reason: 'unreadable-lockfile',
      mismatches: [{ id: after.file || 'lockfile', reason: 'unreadable-lockfile', detail: after.error }]
    };
  }

  const mismatches = [];
  for (const [id, node] of after.nodes.entries()) {
    const expected = expectedIntegrities instanceof Map ? expectedIntegrities.get(id) : expectedIntegrities?.[id];
    const occList = (after.occurrences instanceof Map ? after.occurrences.get(id) : null) || [node];
    const preOccList = (preExistingOccurrences instanceof Map ? preExistingOccurrences.get(id) : null) || [];
    const prePaths = new Map(preOccList.filter(o => o?.path).map(o => [o.path, o]));
    const wasPreExisting = preExistingNodes instanceof Map && preExistingNodes.has(id);

    for (const occ of occList) {
      if (expected && occ.integrity && occ.integrity !== expected) {
        mismatches.push({
          id,
          ...(occ.path ? { path: occ.path } : {}),
          reason: 'integrity-mismatch',
          expected,
          actual: occ.integrity
        });
        continue;
      }
      if (expected && !occ.integrity) {
        mismatches.push({
          id,
          ...(occ.path ? { path: occ.path } : {}),
          reason: 'missing-integrity',
          expected,
          actual: null
        });
        continue;
      }

      if (screenedIds instanceof Set && screenedIds.size > 0) {
        if (!screenedIds.has(id) && !wasPreExisting) {
          mismatches.push({
            id,
            ...(occ.path ? { path: occ.path } : {}),
            reason: 'unscreened-package-added',
            actual: occ.integrity || null
          });
          continue;
        }
        if (wasPreExisting && !screenedIds.has(id)) {
          const priorOcc = occ.path ? prePaths.get(occ.path) : preExistingNodes.get(id);
          const priorIntegrity = priorOcc?.integrity || preExistingNodes.get(id)?.integrity || null;
          if (priorIntegrity && occ.integrity && occ.integrity !== priorIntegrity) {
            mismatches.push({
              id,
              ...(occ.path ? { path: occ.path } : {}),
              reason: 'preexisting-integrity-changed',
              expected: priorIntegrity,
              actual: occ.integrity
            });
          }
        }
      }
    }
  }

  // Symmetric check: every screened package and expected occurrence must exist in the resulting lockfile
  if (screenedIds instanceof Set) {
    for (const id of screenedIds) {
      if (!after.nodes.has(id)) {
        mismatches.push({
          id,
          reason: 'missing-screened-package',
          detail: `Screened package ${id} missing from post-install ${after.file || 'lockfile'}`
        });
      }
    }
  }

  if (expectedOccurrences instanceof Map) {
    for (const [id, expectedItems] of expectedOccurrences.entries()) {
      const expectedList = Array.isArray(expectedItems) ? expectedItems : [];
      if (expectedList.length === 0) continue;
      const actualList = (after.occurrences instanceof Map ? after.occurrences.get(id) : null) || [];
      if (actualList.length === 0 && !after.nodes.has(id)) {
        if (!(screenedIds instanceof Set && screenedIds.has(id))) {
          mismatches.push({
            id,
            reason: 'missing-expected-package',
            detail: `Expected package ${id} missing from post-install ${after.file || 'lockfile'}`
          });
        }
        continue;
      }
      if (actualList.length < expectedList.length) {
        mismatches.push({
          id,
          reason: 'occurrence-count-mismatch',
          expected: expectedList.length,
          actual: actualList.length,
          detail: `Expected ${expectedList.length} occurrence(s) of ${id}, found ${actualList.length} in post-install ${after.file || 'lockfile'}`
        });
      }
      for (const expOcc of expectedList) {
        const match = expOcc?.path
          ? actualList.find(a => a.path === expOcc.path)
          : null;
        if (expOcc?.path && !match) {
          mismatches.push({
            id,
            path: expOcc.path,
            reason: 'missing-expected-occurrence',
            detail: `Expected occurrence ${id} at "${expOcc.path}" missing from post-install ${after.file || 'lockfile'}`
          });
          continue;
        }
        if (expOcc?.integrity && match && match.integrity && match.integrity !== expOcc.integrity && !(expectedIntegrities instanceof Map && expectedIntegrities.has(id))) {
          mismatches.push({
            id,
            path: expOcc.path,
            reason: 'integrity-mismatch',
            expected: expOcc.integrity,
            actual: match.integrity
          });
        }
      }
    }
  }

  return { ok: mismatches.length === 0, checked: true, mismatches };
}

function snapshotInstallFiles(projectPath, packageManager = null) {
  const files = new Map();
  const existed = new Set();
  for (const rel of ['package.json', ...LOCKFILE_NAMES]) {
    const abs = path.join(projectPath, rel);
    if (fs.existsSync(abs)) {
      existed.add(rel);
      files.set(rel, fs.readFileSync(abs));
    }
  }
  const preExistingLock = readLockfileNodes(projectPath, packageManager);
  return {
    files,
    existed,
    preExistingNodes: preExistingLock.nodes,
    preExistingOccurrences: preExistingLock.occurrences,
    packageManager: packageManager || preExistingLock.packageManager || null
  };
}

function getFrozenRollbackArgs(packageManager, snapshot) {
  if (packageManager === 'pnpm' && snapshot?.existed?.has('pnpm-lock.yaml')) {
    return ['install', '--frozen-lockfile', '--ignore-scripts'];
  }
  if (packageManager === 'yarn' && snapshot?.existed?.has('yarn.lock')) {
    return ['install', '--frozen-lockfile', '--ignore-scripts'];
  }
  if (packageManager === 'bun' && (snapshot?.existed?.has('bun.lock') || snapshot?.existed?.has('bun.lockb'))) {
    return ['install', '--frozen-lockfile', '--ignore-scripts'];
  }
  if (packageManager === 'npm' && (snapshot?.existed?.has('package-lock.json') || snapshot?.existed?.has('npm-shrinkwrap.json'))) {
    return ['ci', '--ignore-scripts'];
  }
  return ['install', '--ignore-scripts'];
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

  let dependencyRollbackExact = null;
  let error = null;
  if (typeof rollbackRunner === 'function') {
    try {
      const args = getFrozenRollbackArgs(packageManager, snapshot);
      await rollbackRunner(packageManager, args, projectPath);
      dependencyRollbackExact = args.includes('ci') || args.includes('--frozen-lockfile');
    } catch (rbErr) {
      dependencyRollbackExact = false;
      error = rbErr.message || 'Rollback package manager command failed';
    }
  }
  return { manifestRestored, dependencyRollbackExact, ...(error ? { error } : {}) };
}

module.exports = {
  LOCKFILE_NAMES,
  parseLockfileNodes,
  parseLockfileNodesWithOccurrences,
  readLockfileNodes,
  resolveDependencyTree,
  verifyInstalledLockfileIntegrities,
  snapshotInstallFiles,
  restoreInstallFiles
};

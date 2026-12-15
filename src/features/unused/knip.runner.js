// src/features/unused/knip.runner.js
//
// Shared Knip execution and configuration helpers used by both the legacy
// `unused-deps` collector and v5.3.0 complete unused-code analysis (`files`,
// `exports`, `types`, `dependencies`, `unlisted`, `unresolved`, `enumMembers`,
// `duplicates`).

const os = require('os');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const logger = require('../../shared/utils/logger').default;

const execFileAsync = promisify(execFile);

const KNIP_INCLUDE_ALL = [
  'files',
  'dependencies',
  'unlisted',
  'unresolved',
  'exports',
  'nsExports',
  'types',
  'nsTypes',
  'enumMembers',
  'namespaceMembers',
  'duplicates'
].join(',');

const PROJECT_KNIP_CONFIG_NAMES = [
  'knip.json',
  'knip.jsonc',
  '.knip.json',
  '.knip.jsonc',
  'knip.config.js',
  'knip.config.ts',
  'knip.js',
  'knip.ts'
];

let cachedDefaults = null;
function loadKnipConfigData() {
  if (cachedDefaults) return cachedDefaults;
  try {
    cachedDefaults = JSON.parse(
      fs.readFileSync(path.join(__dirname, '../../../data/knip-config.json'), 'utf8')
    );
  } catch (error) {
    logger.debug('Could not load knip-config.json:', error.message);
    cachedDefaults = { skipPackages: [] };
  }
  return cachedDefaults;
}

// Exact-match against the skip list (or its scoped subpaths), not substring —
// "eslint" must not also swallow "eslint-plugin-unicorn", nor "next" swallow "next-auth".
function shouldSkipPackage(pkg, skipPackages = []) {
  return skipPackages.some(skip => pkg === skip || pkg.startsWith(`${skip}/`));
}

// knip doesn't export its own package.json entry cleanly, so its CLI is
// resolved from its main entry point (knip/dist/index.js -> knip/bin/knip.js).
function resolveKnipBin() {
  return path.join(path.dirname(require.resolve('knip')), '..', 'bin', 'knip.js');
}

function findUserKnipConfig(projectPath, packageJson = null) {
  for (const name of PROJECT_KNIP_CONFIG_NAMES) {
    const candidate = path.join(projectPath, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  if (packageJson && packageJson.knip && typeof packageJson.knip === 'object') {
    return 'package.json#knip';
  }
  return null;
}

function buildEffectiveKnipConfig(projectPath, packageJson = null, baseConfig = loadKnipConfigData(), { production = false } = {}) {
  const { skipPackages, ...knipSchemaConfig } = baseConfig || {};
  const entries = new Set(Array.isArray(knipSchemaConfig.entry) ? knipSchemaConfig.entry : []);
  const projectGlobs = new Set(Array.isArray(knipSchemaConfig.project) ? knipSchemaConfig.project : []);
  const ignores = new Set(Array.isArray(knipSchemaConfig.ignore) ? knipSchemaConfig.ignore : []);

  // Ensure TS/JSX/MJS/CJS/MTS/CTS files are indexed alongside base `.js`/`.ts` globs
  for (const ext of ['js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts']) {
    projectGlobs.add(`**/*.${ext}`);
  }
  ignores.add('**/*.d.ts');
  ignores.add('.devcompass/**');
  ignores.add('.devcompass-backups/**');

  // Preserve standard entry conventions in addition to package manifest targets
  for (const base of ['index', 'main', 'app', 'server', 'cli']) {
    for (const ext of ['js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx']) {
      entries.add(`${base}.${ext}`);
      entries.add(`src/${base}.${ext}`);
    }
  }
  entries.add('bin/*.{js,mjs,cjs,ts}');

  const addManifestTarget = (target) => {
    if (typeof target !== 'string' || !target.trim() || target.includes('*')) return;
    entries.add(target.trim().replace(/^\.\//, ''));
  };

  if (packageJson && typeof packageJson === 'object') {
    for (const field of ['main', 'module', 'browser', 'types', 'typings']) {
      addManifestTarget(packageJson[field]);
    }
    if (typeof packageJson.bin === 'string') addManifestTarget(packageJson.bin);
    else if (packageJson.bin && typeof packageJson.bin === 'object') {
      Object.values(packageJson.bin).forEach(addManifestTarget);
    }
    const visitExports = (node) => {
      if (typeof node === 'string') addManifestTarget(node);
      else if (Array.isArray(node)) node.forEach(visitExports);
      else if (node && typeof node === 'object') Object.values(node).forEach(visitExports);
    };
    visitExports(packageJson.exports);
  }

  const entryList = Array.from(entries);
  const projectList = Array.from(projectGlobs);

  return {
    ...knipSchemaConfig,
    // Knip `--production` restricts analysis to entries/project globs ending with `!`
    entry: production ? entryList.map(p => (p.endsWith('!') ? p : `${p}!`)) : entryList,
    project: production ? projectList.map(p => (p.endsWith('!') ? p : `${p}!`)) : projectList,
    ignore: Array.from(ignores)
  };
}

function toRelPosix(projectPath, filePath) {
  if (!filePath || typeof filePath !== 'string') return '';
  const abs = path.isAbsolute(filePath) ? filePath : path.resolve(projectPath, filePath);
  const rel = path.relative(path.resolve(projectPath), abs);
  return (rel || filePath).replace(/\\/g, '/');
}

function normalizeSymbolList(items, mapper) {
  if (!items) return [];
  if (Array.isArray(items)) return items.map(item => mapper(item)).filter(Boolean);
  if (typeof items === 'object') {
    const flattened = [];
    for (const [parentName, children] of Object.entries(items)) {
      if (Array.isArray(children)) {
        for (const child of children) {
          const mapped = mapper(child, parentName);
          if (mapped) flattened.push(mapped);
        }
      }
    }
    return flattened;
  }
  return [];
}

function normalizeKnipReport(rawJson, projectPath, { declaredDeps = null, skipPackages = [] } = {}) {
  const out = {
    files: [],
    dependencies: [],
    unlisted: [],
    unresolved: [],
    exports: [],
    types: [],
    enumMembers: [],
    duplicates: []
  };

  const seenFiles = new Set();
  const addDeadFile = (filePath) => {
    const rel = toRelPosix(projectPath, filePath);
    if (!rel || seenFiles.has(rel)) return;
    seenFiles.add(rel);
    out.files.push({ file: rel });
  };

  if (Array.isArray(rawJson?.files)) {
    rawJson.files.forEach(f => addDeadFile(typeof f === 'string' ? f : f?.name));
  }

  const seenDeps = new Set();
  const seenUnlisted = new Set();
  const seenUnresolved = new Set();

  for (const fileIssue of rawJson?.issues || []) {
    const relFile = toRelPosix(projectPath, fileIssue?.file);

    for (const f of fileIssue?.files || []) {
      addDeadFile(typeof f === 'string' ? f : (f?.name || relFile));
    }

    const pushDepList = (list, isDev) => {
      for (const dep of list || []) {
        const name = typeof dep === 'string' ? dep : dep?.name;
        if (!name || shouldSkipPackage(name, skipPackages)) continue;
        if (declaredDeps && !(name in declaredDeps)) continue;
        const key = `${name}:${relFile}`;
        if (seenDeps.has(key)) continue;
        seenDeps.add(key);
        out.dependencies.push({
          name,
          file: relFile || 'package.json',
          line: Number.isFinite(dep?.line) ? dep.line : null,
          col: Number.isFinite(dep?.col) ? dep.col : null,
          dev: isDev
        });
      }
    };

    pushDepList(fileIssue?.dependencies, false);
    pushDepList(fileIssue?.devDependencies, true);

    for (const item of fileIssue?.unlisted || []) {
      const name = typeof item === 'string' ? item : item?.name;
      if (!name) continue;
      const key = `${relFile}:${name}`;
      if (seenUnlisted.has(key)) continue;
      seenUnlisted.add(key);
      out.unlisted.push({
        name,
        file: relFile,
        line: Number.isFinite(item?.line) ? item.line : null,
        col: Number.isFinite(item?.col) ? item.col : null
      });
    }

    for (const item of fileIssue?.unresolved || []) {
      const specifier = typeof item === 'string' ? item : item?.name;
      if (!specifier) continue;
      const key = `${relFile}:${specifier}`;
      if (seenUnresolved.has(key)) continue;
      seenUnresolved.add(key);
      out.unresolved.push({
        specifier,
        file: relFile,
        line: Number.isFinite(item?.line) ? item.line : null,
        col: Number.isFinite(item?.col) ? item.col : null
      });
    }

    for (const item of normalizeSymbolList(fileIssue?.exports, (exp, parent) => {
      const name = typeof exp === 'string' ? exp : exp?.name;
      if (!name) return null;
      return {
        name: parent ? `${parent}.${name}` : name,
        file: relFile,
        line: Number.isFinite(exp?.line) ? exp.line : null,
        col: Number.isFinite(exp?.col) ? exp.col : null
      };
    })) {
      out.exports.push(item);
    }

    for (const item of normalizeSymbolList(fileIssue?.types, (typ, parent) => {
      const name = typeof typ === 'string' ? typ : typ?.name;
      if (!name) return null;
      return {
        name: parent ? `${parent}.${name}` : name,
        kind: typ?.type || 'type',
        file: relFile,
        line: Number.isFinite(typ?.line) ? typ.line : null,
        col: Number.isFinite(typ?.col) ? typ.col : null
      };
    })) {
      out.types.push(item);
    }

    for (const item of normalizeSymbolList(fileIssue?.enumMembers, (mem, parent) => {
      const name = typeof mem === 'string' ? mem : mem?.name;
      if (!name) return null;
      return {
        name: parent ? `${parent}.${name}` : name,
        parent: parent || null,
        file: relFile,
        line: Number.isFinite(mem?.line) ? mem.line : null,
        col: Number.isFinite(mem?.col) ? mem.col : null
      };
    })) {
      out.enumMembers.push(item);
    }

    // Duplicate exports may be array of symbol groups `[{ name, symbols: [...] }]` or objects
    if (Array.isArray(fileIssue?.duplicates)) {
      for (const dup of fileIssue.duplicates) {
        if (Array.isArray(dup)) {
          const names = dup.map(d => d?.name).filter(Boolean);
          if (names.length > 0) {
            out.duplicates.push({
              name: names.join(', '),
              file: relFile,
              line: Number.isFinite(dup[0]?.line) ? dup[0].line : null,
              col: Number.isFinite(dup[0]?.col) ? dup[0].col : null
            });
          }
        } else {
          const name = typeof dup === 'string' ? dup : dup?.name;
          if (name) {
            out.duplicates.push({
              name,
              file: relFile,
              line: Number.isFinite(dup?.line) ? dup.line : null,
              col: Number.isFinite(dup?.col) ? dup.col : null
            });
          }
        }
      }
    }
  }

  return out;
}

async function runKnipAnalysis(projectPath, options = {}) {
  const {
    packageJson = null,
    production = false,
    includeEntryExports = false,
    noGitignore = false,
    workspace = null,
    include = KNIP_INCLUDE_ALL,
    timeout = 60000
  } = options;

  const defaults = loadKnipConfigData();
  const skipPackages = defaults.skipPackages || [];
  const declaredDeps = packageJson
    ? { ...(packageJson.dependencies || {}), ...(packageJson.devDependencies || {}) }
    : null;

  const userConfig = findUserKnipConfig(projectPath, packageJson);
  const knipTempDir = userConfig ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-knip-'));
  const args = [resolveKnipBin(), '--reporter', 'json', '--no-progress', '--no-config-hints', '--include', include];

  try {
    if (!userConfig) {
      const configPath = path.join(knipTempDir, 'knip.json');
      const effectiveCfg = buildEffectiveKnipConfig(projectPath, packageJson, defaults, { production });
      fs.writeFileSync(configPath, JSON.stringify(effectiveCfg, null, 2));
      args.push('--config', configPath);
    }

    if (production) args.push('--production');
    if (includeEntryExports) args.push('--include-entry-exports');
    if (noGitignore) args.push('--no-gitignore');

    const workspaces = Array.isArray(workspace) ? workspace : (workspace ? [workspace] : []);
    for (const ws of workspaces) {
      if (ws && typeof ws === 'string') args.push('--workspace', ws);
    }

    let knipOutput;
    try {
      ({ stdout: knipOutput } = await execFileAsync(process.execPath, args, {
        cwd: projectPath,
        encoding: 'utf-8',
        timeout,
        maxBuffer: 20 * 1024 * 1024
      }));
    } catch (execError) {
      // Knip exits non-zero whenever findings exist; only throw on true execution/parse errors
      if (typeof execError.stdout !== 'string' || !execError.stdout.trim()) throw execError;
      knipOutput = execError.stdout;
    }

    const parsed = JSON.parse(knipOutput);
    return normalizeKnipReport(parsed, projectPath, { declaredDeps, skipPackages });
  } finally {
    if (knipTempDir) {
      fs.rmSync(knipTempDir, { recursive: true, force: true });
    }
  }
}

module.exports = {
  KNIP_INCLUDE_ALL,
  loadKnipConfigData,
  shouldSkipPackage,
  resolveKnipBin,
  buildEffectiveKnipConfig,
  normalizeKnipReport,
  runKnipAnalysis
};

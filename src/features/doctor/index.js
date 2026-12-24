// src/features/doctor/index.js
//
// `devcompass doctor` diagnostics & optional safe local repairs (`DX-56`–`DX-59`).
// Strictly read-only by default; opt-in `--fix` only repairs safe local
// permissions/caches without ever weakening platform security controls.

const fs = require('fs');
const path = require('path');
const os = require('os');
const spawn = require('cross-spawn');
const Database = require('better-sqlite3');
const semver = require('semver');
const chalk = require('chalk');

const pkg = require('../../../package.json');
const { getDevCompassHome, getCacheDir, ensureSecureDir, secureFilePermissions } = require('../../shared/utils/devcompass-home');
const { discoverRepository } = require('../../core/discovery');
const { loadProjectConfig } = require('../../core/config/project-config');
const githubAdvisoryProvider = require('../cve/github-advisory.provider');
const httpClient = require('../../shared/utils/http-client');

function probeBinary(bin, args = ['--version']) {
  try {
    const res = spawn.sync(bin, args, { encoding: 'utf8', timeout: 5000, windowsHide: true });
    if (res.error || res.status !== 0) {
      return { available: false, version: null };
    }
    const line = String(res.stdout || res.stderr || '').trim().split('\n')[0] || null;
    return { available: true, version: line };
  } catch {
    return { available: false, version: null };
  }
}

function probeOptionalModule(name) {
  try {
    require.resolve(name);
    require(name);
    return { loaded: true, error: null };
  } catch (err) {
    return { loaded: false, error: err.message };
  }
}

function inspectStorageHealth(homeDir, { applyFix = false, fixesApplied = [] } = {}) {
  const exists = fs.existsSync(homeDir);
  if (!exists) {
    return {
      homeDir,
      exists: false,
      permissions: null,
      securePermissions: null,
      databases: [],
      issues: []
    };
  }

  let dirMode = null;
  let dirSecure = true;
  const issues = [];
  if (process.platform !== 'win32') {
    dirMode = fs.statSync(homeDir).mode & 0o777;
    if ((dirMode & 0o077) !== 0) {
      dirSecure = false;
      if (applyFix) {
        ensureSecureDir(homeDir);
        dirMode = fs.statSync(homeDir).mode & 0o777;
        dirSecure = (dirMode & 0o077) === 0;
        if (dirSecure) fixesApplied.push(`Tightened ${homeDir} directory permissions to 0700`);
      } else {
        issues.push(`Home directory ${homeDir} has group/other permissions (0${dirMode.toString(8)}); recommend 0700 (run with --fix)`);
      }
    }
  }

  const dbFiles = ['ai.db', 'config.db', 'cve.db', 'history.db', 'advisory-index.db', 'monitor.db', 'team.db'];
  const databases = [];
  for (const dbName of dbFiles) {
    const dbPath = path.join(homeDir, dbName);
    if (!fs.existsSync(dbPath)) continue;
    let fileMode = null;
    let fileSecure = true;
    if (process.platform !== 'win32') {
      fileMode = fs.statSync(dbPath).mode & 0o777;
      if ((fileMode & 0o077) !== 0) {
        fileSecure = false;
        if (applyFix) {
          secureFilePermissions(dbPath, 0o600);
          fileMode = fs.statSync(dbPath).mode & 0o777;
          fileSecure = (fileMode & 0o077) === 0;
          if (fileSecure) fixesApplied.push(`Tightened ${dbName} file permissions to 0600`);
        } else {
          issues.push(`${dbName} has mode 0${fileMode.toString(8)}; recommend 0600`);
        }
      }
    }

    let integrity = 'unchecked';
    try {
      const db = new Database(dbPath, { readonly: true, fileMustExist: true });
      try {
        integrity = db.pragma('integrity_check', { simple: true });
      } finally {
        db.close();
      }
    } catch (err) {
      integrity = `error: ${err.message}`;
      issues.push(`${dbName} integrity check failed (${err.message})`);
    }
    databases.push({ name: dbName, path: dbPath, mode: fileMode !== null ? `0${fileMode.toString(8)}` : null, secure: fileSecure, integrity });
  }

  const saltPath = path.join(homeDir, '.encryption-salt');
  let saltStatus = { exists: fs.existsSync(saltPath), mode: null, secure: true };
  if (saltStatus.exists && process.platform !== 'win32') {
    const mode = fs.statSync(saltPath).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      if (applyFix) {
        secureFilePermissions(saltPath, 0o600);
        saltStatus.mode = `0${(fs.statSync(saltPath).mode & 0o777).toString(8)}`;
        fixesApplied.push('Tightened .encryption-salt permissions to 0600');
      } else {
        saltStatus.secure = false;
        saltStatus.mode = `0${mode.toString(8)}`;
        issues.push('.encryption-salt should have 0600 permissions');
      }
    } else {
      saltStatus.mode = `0${mode.toString(8)}`;
    }
  }

  const cacheDir = getCacheDir();
  let cacheFiles = 0;
  let cacheWritable = null;
  if (fs.existsSync(cacheDir)) {
    try { cacheFiles = fs.readdirSync(cacheDir).length; } catch { /* ignore */ }
    try {
      fs.accessSync(cacheDir, fs.constants.R_OK | fs.constants.W_OK);
      cacheWritable = true;
    } catch {
      cacheWritable = false;
      issues.push(`Cache directory ${cacheDir} is not writable`);
    }
  }

  return {
    homeDir,
    exists: true,
    permissions: dirMode !== null ? `0${dirMode.toString(8)}` : null,
    securePermissions: dirSecure,
    salt: saltStatus,
    cacheDir,
    cacheWritable,
    cacheFiles,
    databases,
    issues
  };
}

async function probeConnectivity() {
  const targets = [
    { id: 'osv', url: 'https://api.osv.dev/v1/vulns/GHSA-c36v-f5hm-637f' },
    { id: 'npm', url: 'https://registry.npmjs.org/-/ping' },
    { id: 'github', url: 'https://api.github.com/rate_limit' }
  ];
  const results = {};
  for (const t of targets) {
    const start = Date.now();
    try {
      const resp = await httpClient.get(t.url, { timeout: 4000, validateStatus: s => s < 500 });
      results[t.id] = { reachable: resp.status < 400, status: resp.status, latencyMs: Date.now() - start };
    } catch (err) {
      results[t.id] = { reachable: false, error: err.message, latencyMs: Date.now() - start };
    }
  }
  return results;
}

async function runDoctor(options = {}) {
  const {
    projectPath = process.cwd(),
    checkNetwork = false,
    fix = false,
    json = false,
    silent = false
  } = options;

  const fixesApplied = [];
  const homeDir = getDevCompassHome();
  const nodeSupported = semver.satisfies(process.version, pkg.engines?.node || '>=20.19.0', { includePrerelease: true });

  const runtime = {
    devcompassVersion: pkg.version,
    nodeVersion: process.version,
    nodeSupported,
    requiredNodeEngine: pkg.engines?.node || null,
    platform: process.platform,
    arch: process.arch,
    execPath: process.execPath,
    packageManagers: {
      npm: probeBinary('npm'),
      pnpm: probeBinary('pnpm'),
      yarn: probeBinary('yarn'),
      bun: probeBinary('bun')
    }
  };

  const modules = {
    'better-sqlite3': { ...probeOptionalModule('better-sqlite3'), native: true, fallback: 'Required for local history, advisory index, monitor, and team DBs' },
    'oxc-parser': { ...probeOptionalModule('oxc-parser'), native: true, fallback: 'Optional native AST parser; reachability & AST unused checks degrade to incomplete if missing' },
    'knip': { ...probeOptionalModule('knip'), native: false, fallback: 'Optional unused-code analyzer' },
    '@sigstore/verify': { ...probeOptionalModule('@sigstore/verify'), native: false, fallback: 'Required for Sigstore TUF/Rekor provenance trust-chain verification' }
  };

  const storage = inspectStorageHealth(homeDir, { applyFix: fix, fixesApplied });

  let project = null;
  let configValid = true;
  let configError = null;
  const resolvedProject = path.resolve(projectPath || process.cwd());
  try {
    project = discoverRepository(resolvedProject, { allowRootScan: false });
  } catch (err) {
    project = { projectPath: resolvedProject, error: err.message };
  }
  try {
    loadProjectConfig(resolvedProject);
  } catch (err) {
    configValid = false;
    configError = err.message;
  }

  const credentials = {
    githubToken: {
      configured: Boolean(process.env.GITHUB_TOKEN || process.env.GH_TOKEN),
      source: process.env.GITHUB_TOKEN ? 'env:GITHUB_TOKEN' : (process.env.GH_TOKEN ? 'env:GH_TOKEN' : 'none')
    },
    aiProvidersEnv: {
      openai: Boolean(process.env.OPENAI_API_KEY),
      anthropic: Boolean(process.env.ANTHROPIC_API_KEY),
      google: Boolean(process.env.GEMINI_API_KEY)
    },
    proxyEnv: {
      httpProxy: Boolean(process.env.HTTP_PROXY || process.env.http_proxy),
      httpsProxy: Boolean(process.env.HTTPS_PROXY || process.env.https_proxy),
      noProxy: Boolean(process.env.NO_PROXY || process.env.no_proxy)
    }
  };

  const advisoryIndex = githubAdvisoryProvider.getStatus();
  const advisoryCap = githubAdvisoryProvider.resolveAdvisoryCapability({ offline: true });
  let setupSummary = null;
  try {
    const { inspectSetupStatus } = require('../setup');
    const st = inspectSetupStatus({ projectPath: project.projectPath });
    setupSummary = {
      mcpConfigured: ['cursor', 'claude', 'codex', 'vscode'].filter(t => st[t]?.configured),
      ciConfigured: Boolean(st.ci?.configured)
    };
  } catch { /* ignore setup inspection error */ }
  const network = checkNetwork ? await probeConnectivity() : null;

  const warnings = [];
  if (!nodeSupported) warnings.push(`Node ${process.version} is outside declared supported range (${pkg.engines?.node})`);
  if (!modules['better-sqlite3'].loaded) warnings.push(`Native module better-sqlite3 unavailable (${modules['better-sqlite3'].error}); local SQLite stores will not function`);
  if (!modules['oxc-parser'].loaded) warnings.push(`Optional AST parser oxc-parser unavailable (${modules['oxc-parser'].error}); reachability & AST unused checks degrade to incomplete`);
  if (!configValid) warnings.push(`Project config invalid: ${configError}`);
  if (advisoryIndex.available && advisoryCap.stale) {
    warnings.push(`Local advisory index is stale (${advisoryCap.ageHours ?? 'unknown'}h old); run \`devcompass cve sync\` to refresh`);
  }
  if (advisoryIndex.available && advisoryCap.isPartial) {
    warnings.push(`Local advisory index generation ${advisoryCap.generationId} is partial (${(advisoryCap.partialReasons || []).join(', ') || 'incomplete ingestion'})`);
  }
  warnings.push(...storage.issues);
  if (project?.conflicts?.length) warnings.push(...project.conflicts);

  const report = {
    schemaVersion: 1,
    ok: nodeSupported && configValid && modules['better-sqlite3'].loaded && storage.issues.length === 0,
    readOnly: !fix,
    runtime,
    modules,
    storage,
    advisoryIndex: {
      available: advisoryIndex.available,
      mode: advisoryCap.mode,
      stale: advisoryCap.stale,
      isPartial: Boolean(advisoryCap.isPartial),
      ageHours: advisoryCap.ageHours ?? null,
      generationId: advisoryIndex.generation?.id || null,
      advisoryCount: advisoryIndex.generation?.advisory_count || 0,
      completenessStatus: advisoryIndex.generation?.completeness_status || null,
      checksumSha256: advisoryIndex.generation?.checksum_sha256 || null,
      license: advisoryIndex.license
    },
    ...(setupSummary ? { setup: setupSummary } : {}),
    project: {
      path: project.projectPath,
      error: project.error || null,
      configValid,
      configError,
      packageManager: project.packageManagers || null,
      frameworks: project.frameworks || [],
      containers: project.containers ? {
        dockerfiles: project.containers.dockerfiles.length,
        composeFiles: project.containers.composeFiles.length
      } : null,
      nonJsEcosystems: project.ecosystems?.nonJs?.map(e => e.id) || [],
      tooling: project.tooling || null,
      conflicts: project.conflicts || [],
      limitations: project.limitations || []
    },
    credentials,
    network,
    fixesApplied,
    warnings,
    suggestions: [
      !advisoryIndex.available ? 'Run `devcompass cve sync` to enable fast local offline advisory lookups (GitHub Advisory DB, CC BY 4.0).' : null,
      storage.issues.length > 0 && !fix ? 'Run `devcompass doctor --fix` to apply safe local permission tightening (never lowers security).' : null
    ].filter(Boolean)
  };

  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else if (!silent) {
    console.log(chalk.bold.cyan(`\n🩺 DevCompass Doctor (v${pkg.version})\n`));
    console.log(`  Runtime:   Node ${runtime.nodeVersion} (${nodeSupported ? chalk.green('supported') : chalk.red('unsupported')}) · ${runtime.platform}/${runtime.arch}`);
    console.log(`  Modules:   better-sqlite3=${modules['better-sqlite3'].loaded ? 'ok' : 'missing'}, oxc-parser=${modules['oxc-parser'].loaded ? 'ok' : 'missing'}, @sigstore/verify=${modules['@sigstore/verify'].loaded ? 'ok' : 'missing'}`);
    console.log(`  Home Dir:  ${storage.homeDir} (${storage.exists ? `perms=${storage.permissions || 'n/a'}, dbs=${storage.databases.length}` : 'not initialized'})`);
    console.log(`  Adv Index: ${advisoryIndex.available ? `active (${advisoryIndex.generation?.advisory_count || 0} advisories)` : 'not synced'}`);
    if (fixesApplied.length > 0) {
      console.log(chalk.green('\n  Fixes applied:'));
      for (const f of fixesApplied) console.log(chalk.green(`    ✔ ${f}`));
    }
    if (warnings.length > 0) {
      console.log(chalk.yellow('\n  Diagnostics / Warnings:'));
      for (const w of warnings) console.log(chalk.yellow(`    ⚠ ${w}`));
    } else {
      console.log(chalk.green('\n  ✔ Environment and workspace checks passed cleanly.\n'));
    }
  }

  return report;
}

module.exports = {
  runDoctor,
  inspectStorageHealth
};

// src/features/protect/index.js
//
// v6.4 / v7.0.1 Package Install Guard & Redacted Audit Ledger (`INS-01`–`INS-05`, `P0-01`, `P1-07`):
// Intercepts `npm`/`pnpm`/`yarn`/`bun` package installation commands cleanly
// (including aliases, manifest-only, CI/frozen-lockfile, workspace, and flags
// with values), rejects ambiguous/unsupported commands instead of labeling them
// protected, preserves wrapper package manager and allowed flags through preflight
// and install execution, and redacts secrets from `~/.devcompass/install-audit.jsonl` (`0600`).

const fs = require('fs');
const path = require('path');
const { getDevCompassHome, ensureSecureDir, secureFilePermissions } = require('../../shared/utils/devcompass-home');
const { runCheck } = require('../preinstall');
const { readLockfileNodes } = require('../preinstall/tree-resolver');
const { extractWorkspacePatterns, loadWorkspacePackages, mergeRootAndWorkspaceDeps } = require('../../core/graph/workspaces');
const { runPackageManager } = require('../../shared/utils/run-npm');

const MAX_AUDIT_RECORDS = 1000;
const MAX_AUDIT_BYTES = 2 * 1024 * 1024;

const SUPPORTED_PMS = new Set(['npm', 'pnpm', 'yarn', 'bun']);

const INSTALL_VERBS_BY_PM = Object.freeze({
  npm: new Set(['install', 'i', 'in', 'ins', 'inst', 'insta', 'instal', 'isnt', 'isnta', 'isntal', 'add', 'ci', 'clean-install', 'ic', 'install-clean', 'install-test', 'it', 'install-ci-test', 'cit']),
  pnpm: new Set(['install', 'i', 'add', 'ci', 'install-test', 'it']),
  yarn: new Set(['install', 'i', 'add', 'ci']),
  bun: new Set(['install', 'i', 'add', 'ci'])
});

const FROZEN_VERBS = new Set(['ci', 'clean-install', 'ic', 'install-clean', 'install-ci-test', 'cit']);

const PASSTHROUGH_VERBS = new Set([
  'run', 'run-script', 'test', 't', 'tst', 'start', 'stop', 'restart', 'exec', 'x', 'dlx',
  'ls', 'list', 'll', 'la', 'view', 'info', 'show', 'whoami', 'ping', 'doctor', 'audit',
  'outdated', 'why', 'explain', 'help', 'version', 'pack', 'publish', 'login', 'logout',
  'config', 'cache', 'fund', 'docs', 'repo', 'bugs', 'build', 'dev', 'lint', 'typecheck',
  'init', 'create', 'diff', 'search', 'stars', 'prefix', 'root', 'bin'
]);

const FLAGS_WITH_VALUE = new Set([
  '--registry', '--tag', '--workspace', '-w', '--filter', '-F', '--prefix', '-C', '--cwd',
  '--cache', '--userconfig', '--globalconfig', '--otp', '--loglevel', '--os', '--cpu',
  '--libc', '--omit', '--include', '--store-dir', '--lockfile-dir', '--config',
  '--save-prefix', '--engine-strict', '--fetch-retries', '--fetch-timeout', '--token',
  '--auth', '--authToken', '--_authToken', '--password', '--secret', '--api-key', '--apikey',
  '--bearer', '--header', '-H'
]);

const SENSITIVE_VALUE_FLAGS = new Set([
  '--token', '--auth', '--authToken', '--_authToken', '--password', '--secret',
  '--otp', '--api-key', '--apikey', '--bearer', '--header', '-H'
]);

const SAFE_FORWARD_FLAGS_WITH_VALUE = new Set([
  '--registry', '--tag', '--workspace', '-w', '--filter', '-F', '--prefix', '-C', '--cwd',
  '--omit', '--include', '--os', '--cpu', '--libc', '--store-dir', '--lockfile-dir'
]);

const SAFE_FORWARD_BOOL_FLAGS = new Set([
  '--frozen-lockfile', '--immutable', '--prefer-offline', '--offline', '--no-audit',
  '--no-fund', '--no-progress', '--save-exact', '-E', '--exact', '--save-peer',
  '--save-optional', '-O', '--optional', '--peer', '--no-save', '--ignore-workspace-root-check',
  '--workspaces', '-ws', '--production', '--prod', '--legacy-peer-deps', '--strict-peer-deps'
]);

const DESTRUCTIVE_OR_UNSUPPORTED_FLAGS = new Set([
  '-g', '--global', '--eval', '-e'
]);

function redactSensitiveString(input) {
  let text = String(input ?? '');
  // Redact userinfo inside URLs: https://user:token@host/path -> https://[REDACTED]@host/path
  text = text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)([^@\s/]+)@/gi, '$1[REDACTED]@');
  // Redact common query-string and inline key=value secret parameters
  text = text.replace(/([?&](?:token|access_token|auth|api_key|apikey|password|secret|sig)=)([^&\s]+)/gi, '$1[REDACTED]');
  text = text.replace(/\b((?:token|access_token|auth_token|api_key|apikey|api-key|password|passwd|secret)=)([^\s&"';]+)/gi, '$1[REDACTED]');
  // Redact inline Bearer / Basic auth headers
  text = text.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, '$1[REDACTED]');
  text = text.replace(/(Basic\s+)[A-Za-z0-9+/=]{6,}/gi, '$1[REDACTED]');
  // Redact well-known provider/registry token prefixes (incl. GitHub, npm, AI, AWS)
  text = text.replace(/\b(?:npm_[A-Za-z0-9]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|glpat-[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9_-]{12,}|AKIA[0-9A-Z]{16})\b/g, '[REDACTED]');
  return text;
}

function redactArgs(rawArgs = []) {
  const args = Array.isArray(rawArgs) ? rawArgs : [];
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const token = String(args[i]);
    const eqIdx = token.indexOf('=');
    const flagName = eqIdx > 0 ? token.slice(0, eqIdx) : token;
    if (SENSITIVE_VALUE_FLAGS.has(flagName)) {
      if (eqIdx > 0) {
        out.push(`${flagName}=[REDACTED]`);
      } else {
        out.push(flagName);
        if (i + 1 < args.length) {
          out.push('[REDACTED]');
          i++;
        }
      }
      continue;
    }
    out.push(redactSensitiveString(token));
  }
  return out;
}

function getAuditLogPath() {
  return path.join(getDevCompassHome(), 'install-audit.jsonl');
}

function rotateAuditLogIfNeeded(logPath) {
  try {
    if (!fs.existsSync(logPath)) return;
    const stat = fs.statSync(logPath);
    if (stat.size <= MAX_AUDIT_BYTES) return;
    const lines = fs.readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean);
    const trimmed = lines.slice(-MAX_AUDIT_RECORDS);
    const tmpPath = `${logPath}.tmp-${process.pid}`;
    fs.writeFileSync(tmpPath, `${trimmed.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, logPath);
    secureFilePermissions(logPath, 0o600);
  } catch { /* best-effort rotation */ }
}

function redactDeep(value, depth = 0) {
  if (depth > 6 || value === null || value === undefined) return value;
  if (typeof value === 'string') return redactSensitiveString(value);
  if (Array.isArray(value)) return value.map(item => redactDeep(item, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactDeep(v, depth + 1);
    }
    return out;
  }
  return value;
}

function isPathContainedIn(baseDir, candidatePath) {
  const realBase = fs.existsSync(baseDir) ? fs.realpathSync(baseDir) : path.resolve(baseDir);
  const absCandidate = path.resolve(baseDir, candidatePath);
  let realCandidate = absCandidate;
  if (fs.existsSync(absCandidate)) {
    realCandidate = fs.realpathSync(absCandidate);
  } else {
    let cursor = absCandidate;
    const missing = [];
    while (cursor && !fs.existsSync(cursor)) {
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      missing.unshift(path.basename(cursor));
      cursor = parent;
    }
    const baseReal = fs.existsSync(cursor) ? fs.realpathSync(cursor) : path.resolve(cursor || '/');
    realCandidate = path.join(baseReal, ...missing);
  }
  return realCandidate === realBase || realCandidate.startsWith(realBase + path.sep);
}

const SCOPE_PATH_FLAGS = new Set(['--prefix', '-C', '--cwd', '--lockfile-dir']);

function appendAuditRecord(record) {
  const home = ensureSecureDir(getDevCompassHome());
  const logPath = path.join(home, 'install-audit.jsonl');
  const redacted = redactDeep(record);
  const safeRecord = {
    timestamp: new Date().toISOString(),
    ...redacted,
    ...(Array.isArray(record.rawArgs) ? { rawArgs: redactArgs(record.rawArgs) } : {})
  };
  fs.appendFileSync(logPath, `${JSON.stringify(safeRecord)}\n`, { encoding: 'utf8', mode: 0o600 });
  secureFilePermissions(logPath, 0o600);
  rotateAuditLogIfNeeded(logPath);
  return safeRecord;
}

function readAuditHistory(limit = 50) {
  const logPath = getAuditLogPath();
  if (!fs.existsSync(logPath)) return [];
  const lines = fs.readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean);
  return lines.slice(-limit).map(line => {
    try { return JSON.parse(line); } catch { return null; }
  }).filter(Boolean);
}

function extractSpecsFromPmArgs(pmOrArgs = [], maybeArgs = null) {
  const hasPm = typeof pmOrArgs === 'string' && Array.isArray(maybeArgs);
  const pm = hasPm ? pmOrArgs : 'npm';
  const args = hasPm ? maybeArgs : (Array.isArray(pmOrArgs) ? pmOrArgs : []);
  const installVerbs = INSTALL_VERBS_BY_PM[pm] || INSTALL_VERBS_BY_PM.npm;

  if (args.length === 0) {
    // Bare `yarn` / `pnpm` / `bun` means install manifest
    if (hasPm && (pm === 'yarn' || pm === 'pnpm' || pm === 'bun')) {
      return {
        mode: 'install-manifest',
        isInstall: true,
        isManifestInstall: true,
        frozenLockfile: false,
        verb: 'install',
        specs: [],
        saveDev: false,
        workspaceArgs: [],
        registryUrl: null,
        passthroughFlags: [],
        unsupportedReason: null
      };
    }
    return {
      mode: 'ambiguous',
      isInstall: false,
      isManifestInstall: false,
      frozenLockfile: false,
      verb: null,
      specs: [],
      saveDev: false,
      workspaceArgs: [],
      registryUrl: null,
      passthroughFlags: [],
      unsupportedReason: 'Empty package manager command'
    };
  }

  let verb = null;
  let saveDev = false;
  let frozenLockfile = false;
  let afterDoubleDash = false;
  let registryUrl = null;
  let registryCount = 0;
  let unsupportedReason = null;
  const specs = [];
  const workspaceArgs = [];
  const passthroughFlags = [];

  for (let i = 0; i < args.length; i++) {
    const token = String(args[i]);
    if (token === '--' && !afterDoubleDash) {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && (token === '-v' || token === '--version' || token === '-h' || token === '--help') && !verb) {
      return {
        mode: 'passthrough',
        isInstall: false,
        isManifestInstall: false,
        frozenLockfile: false,
        verb: token,
        specs: [],
        saveDev: false,
        workspaceArgs: [],
        registryUrl: null,
        passthroughFlags: [],
        unsupportedReason: null
      };
    }
    if (!afterDoubleDash && !verb && !token.startsWith('-')) {
      verb = token;
      continue;
    }
    if (!afterDoubleDash && (token === '-D' || token === '--save-dev' || token === '--dev')) {
      saveDev = true;
      continue;
    }
    if (!afterDoubleDash && token.startsWith('-')) {
      const eqIdx = token.indexOf('=');
      const flagName = eqIdx > 0 ? token.slice(0, eqIdx) : token;
      const inlineVal = eqIdx > 0 ? token.slice(eqIdx + 1) : null;

      if (DESTRUCTIVE_OR_UNSUPPORTED_FLAGS.has(flagName)) {
        unsupportedReason = `Unsupported or global install flag "${flagName}" cannot be verified safely by project guard`;
      }
      if (flagName === '--frozen-lockfile' || flagName === '--immutable') {
        frozenLockfile = true;
      }
      let flagVal = inlineVal;
      if (inlineVal === null && FLAGS_WITH_VALUE.has(flagName)) {
        if (i + 1 >= args.length) {
          unsupportedReason = `Flag "${flagName}" is missing its required value`;
        } else {
          flagVal = String(args[++i]);
        }
      }
      if (flagName === '--registry') {
        registryCount++;
        registryUrl = flagVal;
      }
      if (flagName === '--workspace' || flagName === '-w' || flagName === '--filter' || flagName === '-F') {
        if (flagVal !== null) workspaceArgs.push(flagName, flagVal);
      }
      if (SAFE_FORWARD_FLAGS_WITH_VALUE.has(flagName)) {
        if (inlineVal !== null) passthroughFlags.push(token);
        else {
          passthroughFlags.push(flagName);
          if (flagVal !== null) passthroughFlags.push(flagVal);
        }
      } else if (SAFE_FORWARD_BOOL_FLAGS.has(flagName)) {
        passthroughFlags.push(flagName);
      } else if (flagName === '--ignore-scripts') {
        // Always applied by guard; no need to duplicate
      } else if (!SENSITIVE_VALUE_FLAGS.has(flagName) && verb && installVerbs.has(verb)) {
        unsupportedReason = unsupportedReason || `Unsupported flag "${flagName}" in guarded install command`;
      }
      continue;
    }
    specs.push(token);
  }

  if (registryCount > 1) {
    unsupportedReason = 'Conflicting multiple --registry flags specified';
  }

  const isInstall = Boolean(verb && installVerbs.has(verb));
  if (isInstall && FROZEN_VERBS.has(verb)) {
    frozenLockfile = true;
  }

  let mode = 'ambiguous';
  if (isInstall) {
    if (unsupportedReason) mode = 'ambiguous';
    else if (specs.length > 0) mode = 'install-specs';
    else mode = 'install-manifest';
  } else if (verb && PASSTHROUGH_VERBS.has(verb)) {
    mode = 'passthrough';
  } else {
    unsupportedReason = unsupportedReason || `Unrecognized ${pm} command "${verb || args[0]}" — refusing to label as protected`;
  }

  return {
    mode,
    isInstall,
    isManifestInstall: isInstall && specs.length === 0,
    frozenLockfile,
    verb,
    specs,
    saveDev,
    workspaceArgs,
    registryUrl,
    passthroughFlags,
    unsupportedReason
  };
}

function validateScopeFlags(projectPath, passthroughFlags = [], workspaceArgs = []) {
  for (let i = 0; i < passthroughFlags.length; i++) {
    const token = String(passthroughFlags[i]);
    const eqIdx = token.indexOf('=');
    const flagName = eqIdx > 0 ? token.slice(0, eqIdx) : token;
    const val = eqIdx > 0 ? token.slice(eqIdx + 1) : (i + 1 < passthroughFlags.length ? String(passthroughFlags[i + 1]) : null);
    if (SCOPE_PATH_FLAGS.has(flagName) && val) {
      if (!isPathContainedIn(projectPath, val)) {
        return `Flag "${flagName}" target "${val}" escapes guarded project root "${projectPath}"`;
      }
    }
  }
  for (let i = 0; i < workspaceArgs.length; i += 2) {
    const flag = workspaceArgs[i];
    const val = workspaceArgs[i + 1];
    if ((flag === '--workspace' || flag === '-w') && val && (path.isAbsolute(val) || val.includes('..'))) {
      if (!isPathContainedIn(projectPath, val)) {
        return `Workspace selector "${val}" escapes guarded project root "${projectPath}"`;
      }
    }
    if ((flag === '--filter' || flag === '-F') && val) {
      const stripped = val.replace(/^!/, '').replace(/^\.\.\./, '').replace(/\.\.\.$/, '');
      const braceMatch = stripped.match(/^\{([^}]+)\}/);
      const candidate = braceMatch ? braceMatch[1] : stripped;
      const looksLikePath = path.isAbsolute(candidate) || candidate.startsWith('./') || candidate.startsWith('../') || candidate.includes('..');
      if (looksLikePath && !isPathContainedIn(projectPath, candidate)) {
        return `Filter selector "${val}" escapes guarded project root "${projectPath}"`;
      }
    }
  }
  return null;
}

function collectManifestSpecs(projectPath) {
  const pkgPath = path.join(projectPath, 'package.json');
  if (!fs.existsSync(pkgPath)) return { specs: [], workspaceCount: 0, error: 'No package.json found in project directory' };
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch (err) {
    return { specs: [], workspaceCount: 0, error: `Invalid package.json: ${err.message}` };
  }

  // Discover all workspace members so an empty root manifest with workspace
  // declarations is never treated as an empty no-op install (Rev02 P0-01).
  const patterns = extractWorkspacePatterns(projectPath, pkg);
  const workspacePackages = loadWorkspacePackages(projectPath, pkg);
  for (const ws of workspacePackages) {
    if (!isPathContainedIn(projectPath, ws.dir)) {
      return { specs: [], workspaceCount: workspacePackages.length, error: `Workspace member "${ws.name}" resolves outside project root` };
    }
  }
  if (patterns.length > 0 && workspacePackages.length === 0) {
    return {
      specs: [],
      workspaceCount: 0,
      workspaceDeclared: true,
      error: `Workspace patterns (${patterns.join(', ')}) declared but no readable workspace member manifests were resolved; refusing empty-tree allowance`
    };
  }

  const merged = mergeRootAndWorkspaceDeps(pkg, workspacePackages);
  const specs = [];
  const seen = new Set();
  for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    const map = merged?.[section];
    if (!map || typeof map !== 'object') continue;
    for (const [name, range] of Object.entries(map)) {
      if (typeof range === 'string' && range.trim()) {
        const spec = `${name}@${range.trim()}`;
        if (!seen.has(spec)) {
          seen.add(spec);
          specs.push(spec);
        }
      }
    }
  }
  return { specs, workspaceCount: workspacePackages.length, workspaceDeclared: patterns.length > 0, error: null };
}

async function runProtectedInstall(pm, pmArgs = [], options = {}) {
  const validPm = SUPPORTED_PMS.has(pm) ? pm : null;
  if (!validPm) {
    throw new Error(`Unsupported package manager "${pm}" (supported: npm, pnpm, yarn, bun)`);
  }
  const projectPath = path.resolve(options.projectPath || process.cwd());
  const parsed = extractSpecsFromPmArgs(validPm, pmArgs);

  // Explicit documented passthrough for recognized non-install commands only
  if (parsed.mode === 'passthrough') {
    const runner = options.pmRunner || ((bin, args, cwd) => runPackageManager(bin, args, { cwd }));
    await runner(validPm, pmArgs, projectPath);
    const rec = appendAuditRecord({
      pm: validPm,
      mode: 'passthrough',
      projectPath,
      rawArgs: pmArgs,
      specs: [],
      verdict: 'passthrough',
      exitCode: 0,
      executed: true
    });
    return { passthrough: true, mode: 'passthrough', executed: true, exitCode: 0, audit: rec };
  }

  // Reject ambiguous or unsupported install forms fail-closed without executing PM
  if (parsed.mode === 'ambiguous') {
    const reason = parsed.unsupportedReason || 'Ambiguous or unsupported command';
    const rec = appendAuditRecord({
      pm: validPm,
      mode: 'ambiguous',
      projectPath,
      rawArgs: pmArgs,
      specs: parsed.specs,
      verdict: 'block',
      exitCode: 3,
      executed: false,
      reason
    });
    return {
      verdict: 'block',
      mode: 'ambiguous',
      passthrough: false,
      executed: false,
      installed: false,
      incomplete: true,
      incompleteReason: reason,
      exitCode: 3,
      audit: rec
    };
  }

  // Enforce containment on --prefix / -C / --cwd / --lockfile-dir / --workspace flags
  const scopeError = validateScopeFlags(projectPath, parsed.passthroughFlags, parsed.workspaceArgs);
  if (scopeError) {
    const rec = appendAuditRecord({
      pm: validPm,
      mode: 'ambiguous',
      projectPath,
      rawArgs: pmArgs,
      specs: parsed.specs,
      verdict: 'block',
      exitCode: 3,
      executed: false,
      reason: scopeError
    });
    return {
      verdict: 'block',
      mode: 'ambiguous',
      passthrough: false,
      executed: false,
      installed: false,
      incomplete: true,
      incompleteReason: scopeError,
      exitCode: 3,
      audit: rec
    };
  }

  // Manifest-only / CI / frozen-lockfile installs MUST be screened before execution
  if (parsed.mode === 'install-manifest') {
    const lockInfo = readLockfileNodes(projectPath, validPm);
    const manifestInfo = collectManifestSpecs(projectPath);
    let specsToScreen = [];
    if (lockInfo.exists && !lockInfo.error && lockInfo.nodes.size > 0) {
      specsToScreen = Array.from(lockInfo.nodes.keys());
    } else if (!manifestInfo.error && manifestInfo.specs.length > 0) {
      specsToScreen = manifestInfo.specs;
    }

    if (manifestInfo.error || (lockInfo.exists && lockInfo.error)) {
      const reason = manifestInfo.error || `Unreadable lockfile ${lockInfo.file}: ${lockInfo.error}`;
      const rec = appendAuditRecord({
        pm: validPm,
        mode: 'install-manifest',
        projectPath,
        rawArgs: pmArgs,
        specs: [],
        verdict: 'block',
        exitCode: 2,
        executed: false,
        incomplete: true,
        reason
      });
      return {
        verdict: 'block',
        mode: 'install-manifest',
        passthrough: false,
        executed: false,
        installed: false,
        incomplete: true,
        incompleteReason: reason,
        exitCode: 2,
        audit: rec
      };
    }

    const manifestArgs = [
      parsed.verb,
      '--ignore-scripts',
      ...parsed.passthroughFlags.filter(f => f !== '--frozen-lockfile' || validPm !== 'npm')
    ];
    if (specsToScreen.length === 0) {
      // Empty manifest with zero dependencies: safe no-op install
      const checkResult = {
        verdict: 'allow',
        exitCode: 0,
        incomplete: false,
        installed: false,
        results: [],
        transitiveResults: [],
        summary: { total: 0, blocked: 0, warned: 0, allowed: 0, transitiveScanned: 0, transitiveBlocked: 0 }
      };
      const runner = options.installRunner || options.pmRunner || ((bin, args, cwd) => runPackageManager(bin, args, { cwd }));
      await runner(validPm, manifestArgs, projectPath);
      const rec = appendAuditRecord({
        pm: validPm,
        mode: 'install-manifest',
        projectPath,
        rawArgs: pmArgs,
        specs: [],
        registryUrl: parsed.registryUrl,
        verdict: 'allow',
        exitCode: 0,
        executed: true
      });
      return { ...checkResult, mode: 'install-manifest', passthrough: false, executed: true, installed: true, installCommand: `${validPm} ${manifestArgs.join(' ')}`, audit: rec };
    }

    const checkResult = await runCheck(specsToScreen, {
      projectPath,
      packageManager: validPm,
      manifestInstall: true,
      manifestInstallArgs: manifestArgs,
      passthroughFlags: parsed.passthroughFlags,
      workspaceArgs: parsed.workspaceArgs,
      registryUrl: parsed.registryUrl,
      frozenLockfile: parsed.frozenLockfile,
      install: true,
      saveDev: false,
      json: false,
      silent: Boolean(options.silent || options.json),
      strict: Boolean(options.strict),
      offline: Boolean(options.offline),
      allowRemote: Boolean(options.allowRemote),
      failOn: options.failOn || null,
      failOnIncomplete: true,
      orgPolicy: options.orgPolicy || null,
      teamPolicy: options.teamPolicy || null,
      fetchPackument: options.fetchPackument,
      queryOsv: options.queryOsv,
      annotateExploits: options.annotateExploits,
      checkTyposquat: options.checkTyposquat,
      installRunner: options.installRunner,
      rollbackRunner: options.rollbackRunner,
      resolveTree: options.resolveTree || (async () => ({
        ok: lockInfo.exists && !lockInfo.error,
        nodes: Array.from(lockInfo.nodes.values()),
        occurrences: lockInfo.occurrences,
        expectedIntegrities: new Map(
          Array.from(lockInfo.nodes.entries())
            .filter(([, n]) => Boolean(n.integrity))
            .map(([id, n]) => [id, n.integrity])
        ),
        error: lockInfo.error || 'No lockfile present for frozen verification'
      })),
      lockfileResolver: options.lockfileResolver
    });

    const rec = appendAuditRecord({
      pm: validPm,
      mode: 'install-manifest',
      projectPath,
      rawArgs: pmArgs,
      specs: specsToScreen,
      registryUrl: parsed.registryUrl,
      verdict: checkResult.verdict,
      exitCode: checkResult.exitCode,
      executed: Boolean(checkResult.installed),
      rolledBack: Boolean(checkResult.rolledBack),
      recovery: checkResult.recovery || null,
      incomplete: Boolean(checkResult.incomplete)
    });
    return {
      ...checkResult,
      mode: 'install-manifest',
      passthrough: false,
      executed: Boolean(checkResult.installed),
      audit: rec
    };
  }

  // Explicit package spec install mode: preserve wrapper PM & safe passthrough flags
  const checkResult = await runCheck(parsed.specs, {
    projectPath,
    packageManager: validPm,
    passthroughFlags: parsed.passthroughFlags,
    workspaceArgs: parsed.workspaceArgs,
    registryUrl: parsed.registryUrl,
    frozenLockfile: parsed.frozenLockfile,
    install: true,
    saveDev: parsed.saveDev,
    json: false,
    silent: Boolean(options.silent || options.json),
    strict: Boolean(options.strict),
    offline: Boolean(options.offline),
    allowRemote: Boolean(options.allowRemote),
    failOn: options.failOn || null,
    failOnIncomplete: Boolean(options.failOnIncomplete),
    orgPolicy: options.orgPolicy || null,
    teamPolicy: options.teamPolicy || null,
    fetchPackument: options.fetchPackument,
    queryOsv: options.queryOsv,
    annotateExploits: options.annotateExploits,
    checkTyposquat: options.checkTyposquat,
    installRunner: options.installRunner,
    rollbackRunner: options.rollbackRunner,
    resolveTree: options.resolveTree,
    lockfileResolver: options.lockfileResolver
  });

  const rec = appendAuditRecord({
    pm: validPm,
    mode: 'install-specs',
    projectPath,
    rawArgs: pmArgs,
    specs: parsed.specs,
    registryUrl: parsed.registryUrl,
    verdict: checkResult.verdict,
    exitCode: checkResult.exitCode,
    executed: Boolean(checkResult.installed),
    rolledBack: Boolean(checkResult.rolledBack),
    recovery: checkResult.recovery || null,
    incomplete: Boolean(checkResult.incomplete)
  });

  return {
    ...checkResult,
    mode: 'install-specs',
    passthrough: false,
    executed: Boolean(checkResult.installed),
    audit: rec
  };
}

function generateProtectShim({ packageManager = 'npm', shell = 'bash' } = {}) {
  const pm = SUPPORTED_PMS.has(packageManager) ? packageManager : 'npm';
  const verbs = Array.from(INSTALL_VERBS_BY_PM[pm] || INSTALL_VERBS_BY_PM.npm);
  if (shell === 'powershell' || shell === 'pwsh') {
    return [
      `# Opt-in DevCompass install guard for ${pm}`,
      `function ${pm} {`,
      `  param([Parameter(ValueFromRemainingArguments=$true)]$RemainingArgs)`,
      `  devcompass protect run ${pm} -- @RemainingArgs`,
      `}`
    ].join('\n');
  }
  const casePattern = verbs.join('|');
  const bareRoutesToGuard = pm === 'yarn' || pm === 'pnpm' || pm === 'bun';
  return [
    `# Opt-in DevCompass install guard for ${pm}`,
    `${pm}() {`,
    ...(bareRoutesToGuard ? [
      `  if [ "$#" -eq 0 ]; then`,
      `    devcompass protect run ${pm}`,
      `    return $?`,
      `  fi`
    ] : []),
    `  local _dc_verb=""`,
    `  local _dc_skip=0`,
    `  for _dc_arg in "$@"; do`,
    `    if [ "$_dc_skip" -eq 1 ]; then _dc_skip=0; continue; fi`,
    `    case "$_dc_arg" in`,
    `      --registry|--tag|--workspace|-w|--filter|-F|--prefix|-C|--cwd|--cache|--userconfig|--globalconfig|--otp|--loglevel|--os|--cpu|--libc|--omit|--include|--store-dir|--lockfile-dir|--config|--save-prefix|--engine-strict|--fetch-retries|--fetch-timeout|--token|--auth|--authToken|--_authToken|--password|--secret|--api-key|--apikey|--bearer|--header|-H) _dc_skip=1; continue ;;`,
    `      --*) continue ;;`,
    `      -*) continue ;;`,
    `      *) _dc_verb="$_dc_arg"; break ;;`,
    `    esac`,
    `  done`,
    ...(bareRoutesToGuard ? [
      `  if [ -z "$_dc_verb" ]; then`,
      `    case " $* " in`,
      `      *" --version "*|*" -v "*|*" --help "*|*" -h "*) command ${pm} "$@" ;;`,
      `      *) devcompass protect run ${pm} -- "$@" ;;`,
      `    esac`,
      `    return $?`,
      `  fi`
    ] : []),
    `  case "$_dc_verb" in`,
    `    ${casePattern}) devcompass protect run ${pm} -- "$@" ;;`,
    `    *) command ${pm} "$@" ;;`,
    `  esac`,
    `}`
  ].join('\n');
}

module.exports = {
  INSTALL_VERBS_BY_PM,
  PASSTHROUGH_VERBS,
  getAuditLogPath,
  readAuditHistory,
  redactSensitiveString,
  redactArgs,
  extractSpecsFromPmArgs,
  runProtectedInstall,
  generateProtectShim
};

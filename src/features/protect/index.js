// src/features/protect/index.js
//
// v6.4 Package Install Guard & Audit Ledger (`INS-01`–`INS-05`):
// Intercepts `npm`/`pnpm`/`yarn`/`bun` package installation commands cleanly,
// runs DevCompass's full pre-install + lockfile integrity gate before execution,
// and appends structured audit events to `~/.devcompass/install-audit.jsonl` (`0600`).

const fs = require('fs');
const path = require('path');
const { getDevCompassHome, ensureSecureDir, secureFilePermissions } = require('../../shared/utils/devcompass-home');
const { runCheck } = require('../preinstall');
const { runPackageManager } = require('../../shared/utils/run-npm');

const INSTALL_VERBS = new Set(['install', 'i', 'add', 'install-ci-test', 'it']);

function getAuditLogPath() {
  return path.join(getDevCompassHome(), 'install-audit.jsonl');
}

function appendAuditRecord(record) {
  const home = ensureSecureDir(getDevCompassHome());
  const logPath = path.join(home, 'install-audit.jsonl');
  const safeRecord = {
    timestamp: new Date().toISOString(),
    ...record
  };
  fs.appendFileSync(logPath, `${JSON.stringify(safeRecord)}\n`, { encoding: 'utf8', mode: 0o600 });
  secureFilePermissions(logPath, 0o600);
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

function extractSpecsFromPmArgs(pmArgs = []) {
  const args = Array.isArray(pmArgs) ? pmArgs : [];
  if (args.length === 0) return { isInstall: false, specs: [], saveDev: false, passthroughFlags: [] };

  let verb = null;
  let saveDev = false;
  const specs = [];
  const passthroughFlags = [];

  for (let i = 0; i < args.length; i++) {
    const token = String(args[i]);
    if (!verb && !token.startsWith('-')) {
      verb = token;
      continue;
    }
    if (token === '-D' || token === '--save-dev' || token === '--dev') {
      saveDev = true;
      continue;
    }
    if (token.startsWith('-')) {
      passthroughFlags.push(token);
      if ((token === '--registry' || token === '--tag' || token === '--workspace') && i + 1 < args.length && !String(args[i + 1]).startsWith('-')) {
        passthroughFlags.push(args[++i]);
      }
      continue;
    }
    specs.push(token);
  }

  const isInstall = Boolean(verb && INSTALL_VERBS.has(verb));
  return { isInstall, verb, specs, saveDev, passthroughFlags };
}

async function runProtectedInstall(pm, pmArgs = [], options = {}) {
  const validPm = ['npm', 'pnpm', 'yarn', 'bun'].includes(pm) ? pm : null;
  if (!validPm) {
    throw new Error(`Unsupported package manager "${pm}" (supported: npm, pnpm, yarn, bun)`);
  }
  const projectPath = path.resolve(options.projectPath || process.cwd());
  const parsed = extractSpecsFromPmArgs(pmArgs);

  // If no explicit specs are supplied (e.g., `npm install` or `npm test`), either pass through cleanly
  if (!parsed.isInstall || parsed.specs.length === 0) {
    const runner = options.pmRunner || ((bin, args, cwd) => runPackageManager(bin, args, { cwd }));
    await runner(validPm, pmArgs, projectPath);
    const rec = appendAuditRecord({
      pm: validPm,
      projectPath,
      rawArgs: pmArgs,
      specs: parsed.specs,
      verdict: 'passthrough',
      exitCode: 0,
      executed: true
    });
    return { passthrough: true, executed: true, exitCode: 0, audit: rec };
  }

  const checkResult = await runCheck(parsed.specs, {
    projectPath,
    install: true,
    saveDev: parsed.saveDev,
    json: false,
    silent: Boolean(options.silent || options.json),
    strict: Boolean(options.strict),
    offline: Boolean(options.offline),
    allowRemote: Boolean(options.allowRemote),
    failOn: options.failOn || null,
    failOnIncomplete: Boolean(options.failOnIncomplete),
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
    projectPath,
    rawArgs: pmArgs,
    specs: parsed.specs,
    verdict: checkResult.verdict,
    exitCode: checkResult.exitCode,
    executed: Boolean(checkResult.installed),
    rolledBack: Boolean(checkResult.rolledBack),
    incomplete: Boolean(checkResult.incomplete)
  });

  return {
    ...checkResult,
    passthrough: false,
    executed: Boolean(checkResult.installed),
    audit: rec
  };
}

function generateProtectShim({ packageManager = 'npm', shell = 'bash' } = {}) {
  const pm = ['npm', 'pnpm', 'yarn', 'bun'].includes(packageManager) ? packageManager : 'npm';
  if (shell === 'powershell' || shell === 'pwsh') {
    return [
      `function ${pm} {`,
      `  param([Parameter(ValueFromRemainingArguments=$true)]$RemainingArgs)`,
      `  devcompass protect run ${pm} -- @RemainingArgs`,
      `}`
    ].join('\n');
  }
  return [
    `# Opt-in DevCompass install guard for ${pm}`,
    `${pm}() {`,
    `  if [ "$1" = "install" ] || [ "$1" = "i" ] || [ "$1" = "add" ]; then`,
    `    devcompass protect run ${pm} -- "$@"`,
    `  else`,
    `    command ${pm} "$@"`,
    `  fi`,
    `}`
  ].join('\n');
}

module.exports = {
  getAuditLogPath,
  readAuditHistory,
  extractSpecsFromPmArgs,
  runProtectedInstall,
  generateProtectShim
};

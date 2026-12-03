// src/shared/utils/run-npm.js
//
// execFileSync('npm', [...]) without a shell fails on Windows: npm is
// actually npm.cmd there, and Node refuses to spawn a .cmd file without a
// shell. cross-spawn resolves the right executable (npm/pnpm/yarn/bun vs
// *.cmd) and escapes arguments correctly on both platforms without needing a
// shell — so callers keep the "no shell" safety property execFileSync gave on POSIX.

const spawn = require('cross-spawn');

const SUPPORTED_PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);

function runPackageManager(packageManager, args, { cwd, timeout = 120000, maxBuffer = 10 * 1024 * 1024 } = {}) {
  const binary = SUPPORTED_PACKAGE_MANAGERS.has(packageManager) ? packageManager : 'npm';
  const result = spawn.sync(binary, args, { cwd, encoding: 'utf8', timeout, maxBuffer, windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const error = new Error(`${binary} ${args[0]} exited with code ${result.status}`);
    error.stdout = result.stdout;
    error.stderr = result.stderr;
    error.code = result.status;
    throw error;
  }
  return result.stdout;
}

function runNpm(args, options = {}) {
  return runPackageManager('npm', args, options);
}

module.exports = { runNpm, runPackageManager, SUPPORTED_PACKAGE_MANAGERS };

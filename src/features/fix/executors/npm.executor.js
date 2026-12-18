// src/features/fix/executors/npm.executor.js

const fs = require('fs');
const path = require('path');
const { sanitizePackageName, sanitizeVersion } = require('../../../shared/utils/package-sanitizer');
const { runPackageManager } = require('../../../shared/utils/run-npm');
const { detectPackageManager } = require('../../../core/graph');

const PM_COMMANDS = {
  npm: {
    bin: 'npm',
    install: () => ['install'],
    update: (pkg, ver) => ['install', `${pkg}@${ver}`],
    remove: (pkg) => ['uninstall', pkg],
    overrideField: 'overrides'
  },
  pnpm: {
    bin: 'pnpm',
    install: () => ['install'],
    update: (pkg, ver) => ['add', `${pkg}@${ver}`],
    remove: (pkg) => ['remove', pkg],
    overrideField: 'pnpm.overrides'
  },
  yarn: {
    bin: 'yarn',
    install: () => ['install'],
    update: (pkg, ver) => ['add', `${pkg}@${ver}`],
    remove: (pkg) => ['remove', pkg],
    overrideField: 'resolutions'
  },
  bun: {
    bin: 'bun',
    install: () => ['install'],
    update: (pkg, ver) => ['add', `${pkg}@${ver}`],
    remove: (pkg) => ['remove', pkg],
    overrideField: 'overrides'
  }
};

function applyManifestOverride(pkg, overrideField, packageName, spec) {
  if (overrideField === 'pnpm.overrides') {
    pkg.pnpm = pkg.pnpm && typeof pkg.pnpm === 'object' ? { ...pkg.pnpm } : {};
    pkg.pnpm.overrides = pkg.pnpm.overrides && typeof pkg.pnpm.overrides === 'object' ? { ...pkg.pnpm.overrides } : {};
    pkg.pnpm.overrides[packageName] = spec;
    return;
  }
  pkg[overrideField] = pkg[overrideField] && typeof pkg[overrideField] === 'object' ? { ...pkg[overrideField] } : {};
  pkg[overrideField][packageName] = spec;
}

class NPMExecutor {
  constructor(projectPath, { packageManager = null, commandRunner = null, overrideRange = 'exact' } = {}) {
    this.projectPath = projectPath;
    this.packageManager = packageManager || detectPackageManager(projectPath) || 'npm';
    this.pmConfig = PM_COMMANDS[this.packageManager] || PM_COMMANDS.npm;
    this.overrideRange = overrideRange === 'caret' ? 'caret' : 'exact';
    this._run = commandRunner || ((args) => runPackageManager(this.pmConfig.bin, args, { cwd: this.projectPath, timeout: 180000 }));
  }

  executeUpdate(packageName, version) {
    try {
      const safePackageName = sanitizePackageName(packageName);
      const safeVersion = sanitizeVersion(version);
      // No shell involved (cross-spawn resolves pm binary directly), so
      // shell interpretation of the package spec is impossible by
      // construction, independent of the sanitizer above.
      this._run(this.pmConfig.update(safePackageName, safeVersion));
      return { success: true, package: packageName, version, packageManager: this.pmConfig.bin };
    } catch (error) {
      return { success: false, package: packageName, error: error.message };
    }
  }

  executeRemove(packageName) {
    try {
      const safePackageName = sanitizePackageName(packageName);
      this._run(this.pmConfig.remove(safePackageName));
      return { success: true, package: packageName, packageManager: this.pmConfig.bin };
    } catch (error) {
      return { success: false, package: packageName, error: error.message };
    }
  }

  executeReplace(oldPackage, newPackage, version = 'latest') {
    try {
      const oldVersion = this.getInstalledVersion(oldPackage);
      const removeResult = this.executeRemove(oldPackage);
      if (!removeResult.success) return removeResult;

      const installResult = this.executeUpdate(newPackage, version);
      if (!installResult.success) {
        const rollback = oldVersion ? this.executeUpdate(oldPackage, oldVersion) : { success: false };
        return {
          ...installResult,
          rolledBack: rollback.success,
          error: rollback.success
            ? `${installResult.error} (rolled back to ${oldPackage}@${oldVersion})`
            : `${installResult.error} (rollback failed: project now has neither ${oldPackage} nor ${newPackage})`
        };
      }
      return installResult;
    } catch (error) {
      return { success: false, package: oldPackage, replacement: newPackage, error: error.message };
    }
  }

  executeOverride(packageName, version, { rangeStyle = this.overrideRange } = {}) {
    let origPkgRaw = null;
    const pkgPath = path.join(this.projectPath, 'package.json');
    try {
      const safePackageName = sanitizePackageName(packageName);
      const cleanVer = String(version || '').replace(/^(?:>=|\^|=)\s*/, '');
      const safeVersion = sanitizeVersion(cleanVer);
      origPkgRaw = fs.readFileSync(pkgPath, 'utf8');
      const pkg = JSON.parse(origPkgRaw);
      const spec = rangeStyle === 'caret' ? `^${safeVersion}` : safeVersion;
      applyManifestOverride(pkg, this.pmConfig.overrideField, safePackageName, spec);
      fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
      this._run(this.pmConfig.install());
      return {
        success: true,
        package: packageName,
        version: spec,
        overrideField: this.pmConfig.overrideField,
        packageManager: this.pmConfig.bin
      };
    } catch (error) {
      if (origPkgRaw !== null) {
        try { fs.writeFileSync(pkgPath, origPkgRaw, 'utf8'); } catch { /* ignore restore errors */ }
      }
      return { success: false, package: packageName, error: error.message };
    }
  }

  getInstalledVersion(packageName) {
    // Uses Node's own module resolution (walks up node_modules the same way
    // require() does) instead of only checking the flat top-level path, so
    // hoisting differences / nested-only installs are still found.
    try {
      const resolvedPkgJsonPath = require.resolve(`${packageName}/package.json`, { paths: [this.projectPath] });
      const installed = JSON.parse(fs.readFileSync(resolvedPkgJsonPath, 'utf8'));
      if (installed.version) return installed.version;
    } catch (error) { /* fall through */ }
    return null;
  }
}

module.exports = { NPMExecutor, PM_COMMANDS, applyManifestOverride };

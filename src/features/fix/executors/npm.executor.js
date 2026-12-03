// src/features/fix/executors/npm.executor.js

const fs = require('fs');
const path = require('path');
const { sanitizePackageName, sanitizeVersion } = require('../../../shared/utils/package-sanitizer');
const { runNpm } = require('../../../shared/utils/run-npm');

class NPMExecutor {
  constructor(projectPath) {
    this.projectPath = projectPath;
  }

  executeUpdate(packageName, version) {
    try {
      const safePackageName = sanitizePackageName(packageName);
      const safeVersion = sanitizeVersion(version);
      // No shell involved (cross-spawn resolves npm/npm.cmd itself), so
      // shell interpretation of the package spec is impossible by
      // construction, independent of the sanitizer above.
      runNpm(['install', `${safePackageName}@${safeVersion}`], { cwd: this.projectPath, timeout: 60000 });
      return { success: true, package: packageName, version };
    } catch (error) {
      return { success: false, package: packageName, error: error.message };
    }
  }

  executeRemove(packageName) {
    try {
      const safePackageName = sanitizePackageName(packageName);
      runNpm(['uninstall', safePackageName], { cwd: this.projectPath, timeout: 60000 });
      return { success: true, package: packageName };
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

  executeOverride(packageName, version) {
    try {
      const safePackageName = sanitizePackageName(packageName);
      const cleanVer = String(version || '').replace(/^>=/, '');
      const safeVersion = sanitizeVersion(cleanVer);
      const pkgPath = path.join(this.projectPath, 'package.json');
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      pkg.overrides = pkg.overrides && typeof pkg.overrides === 'object' ? { ...pkg.overrides } : {};
      pkg.overrides[safePackageName] = `>=${safeVersion}`;
      fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
      runNpm(['install'], { cwd: this.projectPath, timeout: 60000 });
      return { success: true, package: packageName, version: `>=${safeVersion}` };
    } catch (error) {
      return { success: false, package: packageName, error: error.message };
    }
  }

  getInstalledVersion(packageName) {
    // Uses Node's own module resolution (walks up node_modules the same way
    // require() does) instead of only checking the flat top-level path, so
    // hoisting differences / nested-only installs are still found. A false
    // null here means executeReplace can't roll back a failed replacement,
    // leaving the project with neither the old nor the new package installed.
    try {
      const resolvedPkgJsonPath = require.resolve(`${packageName}/package.json`, { paths: [this.projectPath] });
      const installed = JSON.parse(fs.readFileSync(resolvedPkgJsonPath, 'utf8'));
      if (installed.version) return installed.version;
    } catch (error) { /* fall through */ }
    return null;
  }
}

module.exports = { NPMExecutor };
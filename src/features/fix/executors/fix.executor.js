// src/features/fix/executors/fix.executor.js

const { NPMExecutor } = require('./npm.executor');
const { checkPackageBeforeInstall } = require('../../preinstall/preinstall.checker');
const logger = require('../../../shared/utils/logger').default;

class FixExecutor {
  constructor(projectPath, options = {}) {
    this.projectPath = projectPath;
    this.npmExecutor = new NPMExecutor(projectPath, options);
    this.screenTarget = typeof options.screenTarget === 'function' ? options.screenTarget : checkPackageBeforeInstall;
    this.screenBeforeInstall = options.screenBeforeInstall !== undefined
      ? Boolean(options.screenBeforeInstall)
      : (typeof options.screenTarget === 'function' || !options.commandRunner);
    this.allowIncomplete = Boolean(options.allowIncomplete);
    this.orgPolicy = options.orgPolicy || null;
    this.teamPolicy = options.teamPolicy || null;
    this.overrideRange = options.overrideRange === 'caret' ? 'caret' : 'exact';
    this.results = { successful: [], failed: [], skipped: [] };
  }

  async verifyTargetBeforeInstall(packageName, targetVersion) {
    if (!this.screenBeforeInstall) return { ok: true };
    const cleanVer = targetVersion ? String(targetVersion).replace(/^(?:>=|\^|=)\s*/, '') : '';
    const spec = cleanVer ? `${packageName}@${cleanVer}` : packageName;
    try {
      const report = await this.screenTarget(spec, {
        projectPath: this.projectPath,
        ...(this.orgPolicy ? { orgPolicy: this.orgPolicy } : {}),
        ...(this.teamPolicy ? { teamPolicy: this.teamPolicy } : {})
      });
      if (!report) return { ok: true };
      if (report.verdict === 'block') {
        const findingMsg = (report.findings || [])
          .filter(f => f.blocking || f.severity === 'CRITICAL' || f.severity === 'HIGH')
          .map(f => f.message)
          .slice(0, 2)
          .join('; ');
        return {
          ok: false,
          blocked: true,
          spec,
          error: `Pre-install security check blocked ${spec}${findingMsg ? `: ${findingMsg}` : ''}`,
          preinstallReport: report
        };
      }
      if (report.incomplete && !this.allowIncomplete) {
        return {
          ok: false,
          blocked: true,
          incomplete: true,
          spec,
          error: `Pre-install security scan for ${spec} was incomplete${report.incompleteReason ? ` (${report.incompleteReason})` : ''}`,
          preinstallReport: report
        };
      }
      return { ok: true, preinstallReport: report };
    } catch (error) {
      if (this.allowIncomplete) return { ok: true };
      return {
        ok: false,
        blocked: true,
        spec,
        error: `Pre-install security screening failed for ${spec}: ${error.message}`
      };
    }
  }

  async executeActions(actions, onProgress) {
    if (!Array.isArray(actions)) return this.results;

    for (const action of actions) {
      const result = await this.executeAction(action);

      if (result.success) {
        this.results.successful.push(result);
      } else if (result.skipped) {
        this.results.skipped.push(result);
      } else {
        this.results.failed.push(result);
      }

      if (typeof onProgress === 'function') {
        try {
          onProgress(action, result.success, result);
        } catch (error) {
          logger.debug('Progress callback error:', error.message);
        }
      }
    }

    return this.results;
  }

  async executeAction(action) {
    if (!action || !action.action || !action.package) {
      return { success: false, action: action?.action || 'unknown', package: action?.package || 'unknown', error: 'Invalid action object' };
    }

    try {
      if (action.action === 'update') return await this.executeUpdate(action);
      if (action.action === 'override') return await this.executeOverride(action);
      if (action.action === 'remove') return await this.executeRemove(action);
      if (action.action === 'replace') return await this.executeReplace(action);
      return { success: false, skipped: true, action: action.action, package: action.package, error: 'Requires manual review' };
    } catch (error) {
      return { success: false, action: action.action, package: action.package, error: error.message };
    }
  }

  async executeUpdate(action) {
    const gate = await this.verifyTargetBeforeInstall(action.package, action.targetVersion);
    if (!gate.ok) {
      return {
        success: false,
        blockedByPreinstall: true,
        action: 'update',
        package: action.package,
        from: action.currentVersion,
        to: action.targetVersion,
        error: gate.error,
        preinstallReport: gate.preinstallReport
      };
    }
    const result = this.npmExecutor.executeUpdate(action.package, action.targetVersion);
    return { ...result, action: 'update', from: action.currentVersion, to: action.targetVersion };
  }

  async executeOverride(action) {
    const gate = await this.verifyTargetBeforeInstall(action.package, action.targetVersion);
    if (!gate.ok) {
      return {
        success: false,
        blockedByPreinstall: true,
        action: 'override',
        package: action.package,
        from: action.currentVersion,
        to: action.targetVersion,
        error: gate.error,
        preinstallReport: gate.preinstallReport
      };
    }
    const result = this.npmExecutor.executeOverride(action.package, action.targetVersion, { rangeStyle: this.overrideRange });
    const pinnedTo = result.version || (this.overrideRange === 'caret' ? `^${action.targetVersion}` : action.targetVersion);
    return { ...result, action: 'override', from: action.currentVersion, to: pinnedTo };
  }

  async executeRemove(action) {
    const result = this.npmExecutor.executeRemove(action.package);
    return { ...result, action: 'remove' };
  }

  async executeReplace(action) {
    const replacement = action.metadata?.alternative?.replacement || action.metadata?.alternative;
    if (!replacement) {
      return { success: false, action: 'replace', package: action.package, error: 'No replacement package specified' };
    }
    const gate = await this.verifyTargetBeforeInstall(replacement, 'latest');
    if (!gate.ok) {
      return {
        success: false,
        blockedByPreinstall: true,
        action: 'replace',
        package: action.package,
        from: action.package,
        to: replacement,
        error: gate.error,
        preinstallReport: gate.preinstallReport
      };
    }
    const result = this.npmExecutor.executeReplace(action.package, replacement, 'latest');
    return { ...result, action: 'replace', from: action.package, to: replacement };
  }

  getResults() {
    return this.results;
  }

  getSummary() {
    return {
      total: this.results.successful.length + this.results.failed.length + this.results.skipped.length,
      successful: this.results.successful.length,
      failed: this.results.failed.length,
      skipped: this.results.skipped.length
    };
  }
}

module.exports = { FixExecutor };
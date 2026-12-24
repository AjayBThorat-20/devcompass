// src/features/fix/index.js

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const chalk = require('chalk');
const spawn = require('cross-spawn');
const { runPackageManager } = require('../../shared/utils/run-npm');
const { createFixPlan, selectActions } = require('./planners/fix.planner');
const { BackupExecutor } = require('./executors/backup.executor');
const { FixExecutor } = require('./executors/fix.executor');
const { renderFixPreview, renderConfirmation } = require('./renderers/preview.renderer');
const { ProgressRenderer } = require('./renderers/progress.renderer');
const { renderFixResult } = require('./renderers/result.renderer');
const { renderMigrationSummary } = require('./renderers/migration.renderer');
const { migrateSyntax } = require('./services/syntax-migrator.service');
const { FixSessionManager, restoreLatestSession } = require('./services/fix-session.service');
const semver = require('semver');
const SemverValidator = require('../../shared/utils/semver-validator');
const { runAnalyze } = require('../analyze');
const { detectPackageManager, loadDependencyGraph } = require('../../core/graph');
const { resolveEffectivePolicy } = require('../../core/config/org-policy');
const processManager = require('../../shared/utils/process-manager');
const logger = require('../../shared/utils/logger').default;

const LOCKFILE_NAMES = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'];

function isSecurityScanIncomplete(analysisResult, targetedActions = []) {
  const meta = analysisResult?.metadata;
  if (!meta || !meta.collectorStatus || typeof meta.collectorStatus !== 'object') return true;
  const cveStatus = meta.collectorStatus?.cve?.status;
  const rawIssues = Array.isArray(analysisResult?._allIssuesBeforeIgnores)
    ? analysisResult._allIssuesBeforeIgnores
    : (Array.isArray(analysisResult?.issues) ? analysisResult.issues : []);
  const needsSecurity = targetedActions.some(a =>
    a?.source === 'NpmAudit' || a?.metadata?.source === 'NpmAudit' || a?.metadata?.source === 'security'
  ) || (targetedActions.length === 0 && rawIssues.some(i =>
    i?.source === 'NpmAudit' || i?.metadata?.source === 'NpmAudit' || i?.metadata?.source === 'security'
  ));
  const secStatus = meta.collectorStatus?.security?.status;
  const secIncomplete = needsSecurity && (
    Boolean(meta.scanIncomplete?.security)
    || secStatus !== 'complete'
  );
  return Boolean(
    meta.cveScanIncomplete
    || meta.scanIncomplete?.cve
    || cveStatus !== 'complete'
    || secIncomplete
  );
}

function verifyTargetedVulnerabilities(targetedActions, afterAnalysis) {
  if (!Array.isArray(targetedActions) || targetedActions.length === 0) {
    return {
      verified: false,
      checked: false,
      incomplete: false,
      targetedCount: 0,
      resolvedCount: 0,
      remainingCount: 0,
      unverifiedCount: 0,
      resolved: [],
      remaining: [],
      unverified: []
    };
  }
  const cveIncomplete = isSecurityScanIncomplete(afterAnalysis, targetedActions);
  const candidateIssues = Array.isArray(afterAnalysis?._allIssuesBeforeIgnores)
    ? afterAnalysis._allIssuesBeforeIgnores
    : (Array.isArray(afterAnalysis?.issues) ? afterAnalysis.issues : []);
  const postSecurity = candidateIssues.filter(issue => issue && issue.type === 'security');

  const resolved = [];
  const remaining = [];
  const unverified = [];
  for (const action of targetedActions) {
    const targetParsed = action.targetVersion ? SemverValidator.parsePreservingPrerelease(String(action.targetVersion)) : null;
    const actionAdvisories = new Set(Array.isArray(action.advisoryIds) ? action.advisoryIds : []);

    const stillVulnerable = postSecurity.find(issue => {
      if (issue.name !== action.package) return false;
      if (action.id && issue.id === action.id) return true;
      if (actionAdvisories.size > 0 && Array.isArray(issue.advisoryIds) && issue.advisoryIds.some(id => actionAdvisories.has(id))) {
        return true;
      }
      if (action.action === 'remove') return true;
      if (targetParsed && issue.version && issue.version !== 'unknown') {
        const currentParsed = SemverValidator.parsePreservingPrerelease(String(issue.version));
        if (currentParsed && semver.lt(currentParsed, targetParsed)) return true;
      }
      return false;
    });

    if (stillVulnerable) {
      remaining.push({
        package: action.package,
        id: stillVulnerable.id || action.id || null,
        version: stillVulnerable.version || action.currentVersion || 'unknown',
        targetVersion: action.targetVersion || null
      });
    } else if (cveIncomplete) {
      unverified.push({
        package: action.package,
        id: action.id || null,
        version: action.currentVersion || 'unknown',
        targetVersion: action.targetVersion || null,
        reason: 'Required CVE/security provider scan incomplete or missing'
      });
    } else {
      resolved.push({
        package: action.package,
        id: action.id || null,
        targetVersion: action.targetVersion || null
      });
    }
  }

  return {
    verified: !cveIncomplete && remaining.length === 0 && unverified.length === 0,
    checked: !cveIncomplete,
    incomplete: cveIncomplete,
    targetedCount: targetedActions.length,
    resolvedCount: resolved.length,
    remainingCount: remaining.length,
    unverifiedCount: unverified.length,
    resolved,
    remaining,
    unverified
  };
}

function runFrozenRollbackInstall(projectPath, packageManager, { pmRunner = runPackageManager } = {}) {
  const hasNpmLock = fs.existsSync(path.join(projectPath, 'package-lock.json'));
  const hasPnpmLock = fs.existsSync(path.join(projectPath, 'pnpm-lock.yaml'));
  const hasYarnLock = fs.existsSync(path.join(projectPath, 'yarn.lock'));
  const hasBunLock = fs.existsSync(path.join(projectPath, 'bun.lock')) || fs.existsSync(path.join(projectPath, 'bun.lockb'));

  if (packageManager === 'npm' && hasNpmLock) {
    pmRunner('npm', ['ci'], { cwd: projectPath, timeout: 180000 });
    return { exact: true };
  }
  if (packageManager === 'pnpm' && hasPnpmLock) {
    pmRunner('pnpm', ['install', '--frozen-lockfile'], { cwd: projectPath, timeout: 180000 });
    return { exact: true };
  }
  if (packageManager === 'yarn' && hasYarnLock) {
    try {
      pmRunner('yarn', ['install', '--frozen-lockfile'], { cwd: projectPath, timeout: 180000 });
      return { exact: true };
    } catch (frozenErr) {
      if (/Unknown option|Unrecognized|immutable/i.test(String(frozenErr?.message || ''))) {
        pmRunner('yarn', ['install', '--immutable'], { cwd: projectPath, timeout: 180000 });
        return { exact: true };
      }
      throw frozenErr;
    }
  }
  if (packageManager === 'bun' && hasBunLock) {
    pmRunner('bun', ['install', '--frozen-lockfile'], { cwd: projectPath, timeout: 180000 });
    return { exact: true };
  }

  // No pre-existing lockfile for the active PM — unlocked install cannot guarantee exact versions
  pmRunner(packageManager, ['install'], { cwd: projectPath, timeout: 180000 });
  return { exact: false };
}

async function performVerifyRollback({
  projectPath,
  fixSession,
  npmSucceeded,
  packageManager,
  rollbackInstallRunner,
  pmRollbackRunner = runPackageManager,
  preExistingLockfiles = null
}) {
  const { restoreSession } = require('./services/fix-session.service');
  const restoreResult = restoreSession(projectPath, fixSession.sessionId);
  if (preExistingLockfiles instanceof Set) {
    for (const lockName of LOCKFILE_NAMES) {
      if (!preExistingLockfiles.has(lockName)) {
        const createdLock = path.join(projectPath, lockName);
        if (fs.existsSync(createdLock)) {
          try { fs.rmSync(createdLock, { force: true }); } catch { /* ignore */ }
        }
      }
    }
  }
  let dependencyRollbackComplete = !npmSucceeded;
  let dependencyRollbackExact = !npmSucceeded;
  if (npmSucceeded) {
    try {
      if (rollbackInstallRunner) {
        await rollbackInstallRunner(projectPath);
        dependencyRollbackExact = true;
      } else {
        const frozen = runFrozenRollbackInstall(projectPath, packageManager, { pmRunner: pmRollbackRunner });
        dependencyRollbackExact = frozen.exact;
      }
      dependencyRollbackComplete = true;
    } catch (installErr) {
      dependencyRollbackComplete = false;
      dependencyRollbackExact = false;
      console.error(chalk.yellow(`⚠️  Restored manifest files, but \`${packageManager}\` dependency rollback failed: ${installErr.message}`));
    }
  }
  const manifestRolledBack = Boolean(restoreResult.success);
  const rolledBack = manifestRolledBack && dependencyRollbackComplete;
  return { restoreResult, manifestRolledBack, dependencyRollbackComplete, dependencyRollbackExact, rolledBack };
}

async function runFix(options = {}) {
  const {
    mode = 'safe',
    projectPath = process.cwd(),
    skipConfirm = false,
    dryRun = false,
    preview = false,
    // Removing a package is always an explicit choice, even with --all:
    // unused detection is a heuristic.
    removeUnused = false,
    includeOverrides = false,
    migrateSyntax: migrateSyntaxEnabled = false,
    allowExternalAI = false,
    allowIncomplete = false,
    orgPolicy = null,
    teamPolicy = null,
    overrideRange = 'exact',
    verify = false,
    testCmd = null,
    verifyVulnerabilities = null,
    // Optional dependency injection seams for tests
    executorOverride = null,
    analyzeOverride = null,
    verifyRunner = null,
    rollbackInstallRunner = null,
    screenTarget = null,
    screenBeforeInstall = undefined,
    getAIProviderOverride = null
  } = options;

  try {
    const packageManager = detectPackageManager(projectPath) || 'npm';
    const effectivePolicy = resolveEffectivePolicy({
      projectPath,
      orgPolicy,
      teamPolicy,
      rawOptions: { allowIncomplete: allowIncomplete ? true : null },
      contextSource: 'fix'
    });
    const effectiveAllowIncomplete = effectivePolicy.requiresStrict ? false : Boolean(allowIncomplete);

    const analyzeFn = analyzeOverride || runAnalyze;
    const analysisResult = await analyzeFn({
      projectPath,
      mode: 'silent',
      silent: true,
      json: false,
      saveHistory: false,
      orgPolicy,
      teamPolicy
    });
    const beforeScore = analysisResult.healthScore;
    const issues = analysisResult.issues;

    if (!issues || issues.length === 0) {
      if (isSecurityScanIncomplete(analysisResult)) {
        console.error(chalk.yellow('\n⚠️  CVE/security scan did not complete — cannot confirm there are no security issues to fix.\n'));
        process.exitCode = 2;
        return {
          status: 'scan_incomplete',
          verified: false,
          exitCode: 2,
          summary: { total: 0, succeeded: 0, failed: 0, skipped: 0 }
        };
      }
      console.log('\n✅ No issues to fix!\n');
      return;
    }

    // Only packages declared in package.json (at the exact installed direct
    // name@version when a lockfile graph is available) can be updated in place;
    // a vulnerable nested copy becomes a review/override item instead.
    const pkg = JSON.parse(fs.readFileSync(path.join(projectPath, 'package.json'), 'utf8'));
    const directDependencies = new Set(Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies }));
    let directPackageIds = null;
    try {
      const graph = await loadDependencyGraph(projectPath);
      if (graph && !graph.incomplete && graph.nodes instanceof Map && graph.nodes.size > 0) {
        directPackageIds = new Set(Array.from(graph.nodes.values()).filter(n => n.direct).map(n => n.id));
      }
    } catch { /* graph unavailable: fall back to metadata.direct / directDependencies */ }
    const plan = createFixPlan(issues, { directDependencies, directPackageIds, removeUnused, includeOverrides });
    renderFixPreview(plan, mode, projectPath, { removeUnused, includeOverrides });

    // Review items are listed in the preview but never executed.
    const actions = selectActions(plan, mode, { removeUnused, includeOverrides }).filter(action => action.action !== 'review');

    if (dryRun || preview) {
      console.log(chalk.yellow('⚠️  No changes were applied (dry run mode)\n'));
      return;
    }

    if (actions.length === 0) return;

    if (!skipConfirm) {
      renderConfirmation();
      const confirmed = await confirmFix();
      if (!confirmed) { console.log('\n❌ Fix cancelled\n'); return; }
    }

    const backupExecutor = new BackupExecutor(projectPath);
    console.log('\n💾 Creating backup...');
    const backupResult = await backupExecutor.createBackup({ mode, issueCount: issues.length });

    if (backupResult.success) {
      console.log(`✔ Backup saved: ${backupResult.path}\n`);
    } else {
      throw new Error(`Backup failed (${backupResult.error}); aborting fix to avoid unrecoverable package.json changes`);
    }

    // Always snapshot pre-fix package.json + lockfiles before running any
    // non-dry-run fix actions, so --verify rollback and `devcompass fix undo`
    // can restore manifests & lockfiles reliably even on partial/incomplete exits.
    const preExistingLockfiles = new Set();
    const fixSession = new FixSessionManager(projectPath);
    let fixSessionFinalized = false;
    fixSession.start({ mode, migrateSyntax: migrateSyntaxEnabled, verify });
    fixSession.snapshotFile(path.join(projectPath, 'package.json'));
    for (const lockName of LOCKFILE_NAMES) {
      const lockPath = path.join(projectPath, lockName);
      if (fs.existsSync(lockPath)) {
        preExistingLockfiles.add(lockName);
        fixSession.snapshotFile(lockPath);
      }
    }

    try {
      const executor = executorOverride || new FixExecutor(projectPath, {
        packageManager,
        overrideRange,
        allowIncomplete: effectiveAllowIncomplete,
        orgPolicy,
        teamPolicy,
        ...(typeof screenTarget === 'function' ? { screenTarget } : {}),
        ...(screenBeforeInstall !== undefined ? { screenBeforeInstall } : {})
      });
      const progress = new ProgressRenderer();
      progress.start(actions.length);

      await executor.executeActions(actions, (action, success) => {
        progress.updateAction(action, success);
      });

      progress.finish();
      progress.complete();
      await processManager.killAll();

      let migratedCount = 0;
      if (migrateSyntaxEnabled) {
        const successfulUpdates = new Set(
          executor.getResults().successful.filter(r => r.action === 'update').map(r => r.package)
        );
        const updatedActions = actions.filter(a => a.action === 'update' && successfulUpdates.has(a.package));

        if (updatedActions.length > 0) {
          console.log('\n🧬 Checking for breaking syntax changes...');
          const tokenManager = require('../ai/token.manager');
          let warnedExternalAIConsent = false;
          const migrationResult = await migrateSyntax(updatedActions, {
            projectPath,
            session: fixSession,
            getAIProvider: getAIProviderOverride || (() => tokenManager.getProvider()),
            confirmExternalAI: async ({ packageName, files }) => {
              if (allowExternalAI) return true;
              if (skipConfirm) {
                if (!warnedExternalAIConsent) {
                  warnedExternalAIConsent = true;
                  console.error(chalk.yellow('⚠️  `--yes` only confirms local remediation — pass `--allow-external-ai` to permit uploading source files to an external AI provider.'));
                }
                return false;
              }
              return confirmExternalAIConsent(packageName, files);
            }
          });

          migratedCount = migrationResult.migrated.length;
          if (migratedCount > 0) {
            fixSession.finalize();
            fixSessionFinalized = true;
            renderMigrationSummary(migrationResult, projectPath, fixSession.sessionId);
          } else {
            renderMigrationSummary(migrationResult, projectPath, null);
          }
        }
      }

      const execResults = executor.getResults() || {};
      const succeeded = execResults.successful || [];
      const failed = execResults.failed || [];
      const skipped = execResults.skipped || [];
      const succeededCount = succeeded.length;
      const failedCount = failed.length;
      const npmSucceeded = succeededCount > 0;
      const hasFailures = failedCount > 0;
      const summary = {
        total: actions.length,
        succeeded: succeededCount,
        failed: failedCount,
        skipped: skipped.length
      };

      const executedSecurityActions = actions.filter(action => (
        action.type === 'security'
        && succeeded.some(res => res.package === action.package && (!res.action || res.action === action.action))
      ));

      if (!npmSucceeded && migratedCount === 0) {
        if (fixSession && !fixSessionFinalized) cleanupTemporarySession(fixSession);
        if (hasFailures) process.exitCode = 1;
        const afterAnalysis = await analyzeFn({ projectPath, mode: 'silent', silent: true, json: false, noCache: true, saveHistory: false, orgPolicy, teamPolicy });
        renderFixResult(executor, beforeScore, afterAnalysis.healthScore);
        return {
          status: hasFailures ? 'execution_failed' : 'verification_skipped',
          verified: verify ? false : null,
          applicationVerified: verify ? false : null,
          securityVerified: verify ? false : null,
          exitCode: hasFailures ? 1 : 0,
          partialFailure: false,
          rolledBack: false,
          manifestRolledBack: null,
          dependencyRollbackComplete: null,
          remediationCheck: null,
          summary
        };
      }

      if (verify) {
        fixSession.finalize();
        fixSessionFinalized = true;
        const verifyLabel = testCmd || `${packageManager} test`;
        console.log(chalk.cyan(`\n🧪 Verifying fixes with \`${verifyLabel}\`...`));

        const verifyOutcome = verifyRunner
          ? await verifyRunner(projectPath, testCmd)
          : runVerificationCommand(projectPath, testCmd, packageManager);

        if (!verifyOutcome.passed) {
          console.error(chalk.red(`\n❌ Verification failed (exit ${verifyOutcome.code ?? 1}) — rolling back changes...`));
          const rb = await performVerifyRollback({ projectPath, fixSession, npmSucceeded, packageManager, rollbackInstallRunner, preExistingLockfiles });
          const status = rb.rolledBack ? 'rolled_back' : 'rollback_incomplete';
          process.exitCode = 1;
          return {
            status,
            verified: false,
            applicationVerified: false,
            securityVerified: null,
            exitCode: 1,
            partialFailure: hasFailures,
            rolledBack: rb.rolledBack,
            manifestRolledBack: rb.manifestRolledBack,
            dependencyRollbackComplete: rb.dependencyRollbackComplete,
            dependencyRollbackExact: rb.dependencyRollbackExact,
            remediationCheck: null,
            sessionId: fixSession.sessionId,
            restore: rb.restoreResult,
            summary
          };
        }
      }

      const afterAnalysis = await analyzeFn({ projectPath, mode: 'silent', silent: true, json: false, noCache: true, saveHistory: false, orgPolicy, teamPolicy });
      const remediationCheck = verifyTargetedVulnerabilities(executedSecurityActions, afterAnalysis);
      const shouldEnforceSecurityRescan = Boolean(
        executedSecurityActions.length > 0
        && verifyVulnerabilities !== false
      );

      let securityVerified = null;
      if (executedSecurityActions.length > 0) {
        securityVerified = remediationCheck.checked && remediationCheck.remaining.length === 0;
      }

      if (verify) {
        if (shouldEnforceSecurityRescan && remediationCheck.incomplete) {
          fixSession.finalize();
          fixSessionFinalized = true;
          console.error(chalk.yellow('\n⚠️  Application tests passed, but post-fix CVE rescan was incomplete — targeted vulnerabilities could not be confirmed fixed.'));
          console.error(chalk.gray('   Run `devcompass fix undo` to revert manifest changes if needed.\n'));
          process.exitCode = 2;
          renderFixResult(executor, beforeScore, afterAnalysis.healthScore);
          return {
            status: 'security_verification_incomplete',
            verified: false,
            applicationVerified: true,
            securityVerified: false,
            exitCode: 2,
            partialFailure: hasFailures,
            rolledBack: false,
            manifestRolledBack: null,
            dependencyRollbackComplete: null,
            remediationCheck,
            sessionId: fixSession.sessionId,
            summary
          };
        }
        if (shouldEnforceSecurityRescan && remediationCheck.remaining.length > 0) {
          const names = remediationCheck.remaining.map(r => `${r.package}@${r.version}`).join(', ');
          console.error(chalk.red(`\n❌ Targeted security vulnerability(s) still remain after remediation (${names}) — rolling back changes...`));
          const rb = await performVerifyRollback({ projectPath, fixSession, npmSucceeded, packageManager, rollbackInstallRunner, preExistingLockfiles });
          process.exitCode = 1;
          return {
            status: rb.rolledBack ? 'verification_failed' : 'rollback_incomplete',
            verified: false,
            applicationVerified: true,
            securityVerified: false,
            exitCode: 1,
            partialFailure: hasFailures,
            rolledBack: rb.rolledBack,
            manifestRolledBack: rb.manifestRolledBack,
            dependencyRollbackComplete: rb.dependencyRollbackComplete,
            dependencyRollbackExact: rb.dependencyRollbackExact,
            remediationCheck,
            sessionId: fixSession.sessionId,
            restore: rb.restoreResult,
            summary
          };
        }

        console.log(chalk.green('✔ Verification passed!\n'));
        if (!migrateSyntaxEnabled && !hasFailures) cleanupTemporarySession(fixSession);
        else { fixSession.finalize(); fixSessionFinalized = true; }
      } else {
        if (shouldEnforceSecurityRescan && remediationCheck.incomplete) {
          fixSession.finalize();
          fixSessionFinalized = true;
          console.error(chalk.yellow('\n⚠️  Post-fix CVE rescan was incomplete — targeted vulnerabilities could not be confirmed fixed.'));
          console.error(chalk.gray('   Run `devcompass fix undo` to revert manifest changes if needed.\n'));
          process.exitCode = 2;
          renderFixResult(executor, beforeScore, afterAnalysis.healthScore);
          return {
            status: 'security_verification_incomplete',
            verified: false,
            applicationVerified: null,
            securityVerified: false,
            exitCode: 2,
            partialFailure: hasFailures,
            rolledBack: false,
            manifestRolledBack: null,
            dependencyRollbackComplete: null,
            remediationCheck,
            sessionId: fixSession.sessionId,
            summary
          };
        }
        if (shouldEnforceSecurityRescan && remediationCheck.remaining.length > 0) {
          fixSession.finalize();
          fixSessionFinalized = true;
          const names = remediationCheck.remaining.map(r => `${r.package}@${r.version}`).join(', ');
          console.error(chalk.red(`\n❌ Targeted security vulnerability(s) still remain after remediation (${names}). Run \`devcompass fix undo\` to revert.\n`));
          process.exitCode = 2;
          renderFixResult(executor, beforeScore, afterAnalysis.healthScore);
          return {
            status: 'verification_failed',
            verified: false,
            applicationVerified: null,
            securityVerified: false,
            exitCode: 2,
            partialFailure: hasFailures,
            rolledBack: false,
            manifestRolledBack: null,
            dependencyRollbackComplete: null,
            remediationCheck,
            sessionId: fixSession.sessionId,
            summary
          };
        }
        if (fixSession && !migratedCount && !hasFailures) cleanupTemporarySession(fixSession);
        else if (fixSession && !fixSessionFinalized) { fixSession.finalize(); fixSessionFinalized = true; }
      }

      if (hasFailures) process.exitCode = 1;
      renderFixResult(executor, beforeScore, afterAnalysis.healthScore);
      const status = verify
        ? (hasFailures ? 'partial_verified' : 'verified')
        : (hasFailures ? 'partial_execution' : 'verification_skipped');
      return {
        status,
        verified: verify ? true : null,
        applicationVerified: verify ? true : null,
        securityVerified,
        exitCode: hasFailures ? 1 : 0,
        partialFailure: hasFailures,
        rolledBack: false,
        manifestRolledBack: null,
        dependencyRollbackComplete: null,
        remediationCheck: executedSecurityActions.length > 0 ? remediationCheck : null,
        summary
      };
    } catch (sessionError) {
      if (fixSession && !fixSessionFinalized) cleanupTemporarySession(fixSession);
      throw sessionError;
    }

  } catch (error) {
    logger.debug(error.stack);
    await processManager.killAll();
    throw error;
  }
}

async function runFixUndo(options = {}) {
  const { projectPath = process.cwd() } = options;

  const result = restoreLatestSession(projectPath);
  if (!result.success) {
    console.error(chalk.red(`\n❌ ${result.error}\n`));
    process.exitCode = 1;
    return;
  }

  console.log(chalk.bold.green(`\n✔ Reverted fix session ${result.sessionId}\n`));
  (result.restored || []).forEach(file => console.log(chalk.gray(`  ${file}`)));
  if ((result.failed || []).length > 0) {
    console.log(chalk.yellow(`\n⚠️  Could not restore ${result.failed.length} file(s):`));
    result.failed.forEach(f => console.log(chalk.gray(`  ${f.file}: ${f.error}`)));
  }
  const pm = detectPackageManager(projectPath) || 'npm';
  const lockfileByPm = {
    npm: 'package-lock.json',
    pnpm: 'pnpm-lock.yaml',
    yarn: 'yarn.lock',
    bun: !fs.existsSync(path.join(projectPath, 'bun.lock')) && fs.existsSync(path.join(projectPath, 'bun.lockb'))
      ? 'bun.lockb'
      : 'bun.lock'
  };
  const lockfile = lockfileByPm[pm] || 'package-lock.json';
  console.log(chalk.gray(`\nRun \`${pm} install\` if package.json/${lockfile} were reverted.\n`));
}

async function confirmFix() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question('> ', (answer) => {
      rl.close();
      const n = answer.toLowerCase().trim();
      resolve(n === 'y' || n === 'yes' || n === '');
    });
  });
}

async function confirmExternalAIConsent(packageName, files = []) {
  if (!process.stdin.isTTY) return false;
  const count = Array.isArray(files) ? files.length : 1;
  console.log(chalk.yellow(`\n⚠️  No built-in codemod for "${packageName}". Sending ${count} source file(s) to your configured external AI provider requires approval.`));
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question('Allow sending source file(s) to external AI? [y/N] > ', (answer) => {
      rl.close();
      const n = answer.toLowerCase().trim();
      resolve(n === 'y' || n === 'yes');
    });
  });
}

function cleanupTemporarySession(fixSession) {
  if (!fixSession?.sessionDir) return;
  fs.rmSync(fixSession.sessionDir, { recursive: true, force: true });
  const latestPath = path.join(fixSession.sessionsDir, 'latest.json');
  try {
    if (fs.existsSync(latestPath) && JSON.parse(fs.readFileSync(latestPath, 'utf8')).sessionId === fixSession.sessionId) {
      fs.rmSync(latestPath, { force: true });
    }
  } catch { /* ignore stale latest.json cleanup errors */ }
}

function runVerificationCommand(projectPath, testCmd, packageManager = 'npm') {
  if (!testCmd) {
    const bin = ['npm', 'pnpm', 'yarn', 'bun'].includes(packageManager) ? packageManager : 'npm';
    const res = spawn.sync(bin, ['test'], { cwd: projectPath, stdio: 'inherit', timeout: 120000, windowsHide: true });
    return { passed: res.status === 0, code: res.status };
  }
  const hasShellSyntax = /[&|;<>`]|\$\(/.test(testCmd);
  const tokens = testCmd.match(/(?:[^\s=]+=(?:"[^"]*"|'[^']*'))|"[^"]*"|'[^']*'|\S+/g) || [];
  if (hasShellSyntax || tokens.length === 0) {
    const res = spawn.sync(testCmd, [], { cwd: projectPath, stdio: 'inherit', shell: true, timeout: 120000 });
    return { passed: res.status === 0, code: res.status };
  }

  const envOverrides = {};
  const cmdTokens = [];
  let parsingEnv = true;
  for (const token of tokens) {
    if (parsingEnv) {
      const envMatch = token.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
      if (envMatch) {
        envOverrides[envMatch[1]] = envMatch[2].replace(/^["']|["']$/g, '');
        continue;
      }
      parsingEnv = false;
    }
    cmdTokens.push(token.replace(/^["']|["']$/g, ''));
  }

  if (cmdTokens.length === 0) {
    const res = spawn.sync(testCmd, [], { cwd: projectPath, stdio: 'inherit', shell: true, timeout: 120000 });
    return { passed: res.status === 0, code: res.status };
  }

  const [bin, ...args] = cmdTokens;
  const res = spawn.sync(bin, args, {
    cwd: projectPath,
    stdio: 'inherit',
    env: Object.keys(envOverrides).length > 0 ? { ...process.env, ...envOverrides } : process.env,
    timeout: 120000
  });
  return { passed: res.status === 0, code: res.status };
}

module.exports = { runFix, runFixUndo, runVerificationCommand, verifyTargetedVulnerabilities, isSecurityScanIncomplete, performVerifyRollback, runFrozenRollbackInstall };
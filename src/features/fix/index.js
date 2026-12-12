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
const { runAnalyze } = require('../analyze');
const { detectPackageManager } = require('../../core/graph');
const processManager = require('../../shared/utils/process-manager');
const logger = require('../../shared/utils/logger').default;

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
    verify = false,
    testCmd = null,
    // Optional dependency injection seams for tests
    executorOverride = null,
    analyzeOverride = null,
    verifyRunner = null,
    rollbackInstallRunner = null
  } = options;

  try {
    const packageManager = detectPackageManager(projectPath) || 'npm';

    const analyzeFn = analyzeOverride || runAnalyze;
    const analysisResult = await analyzeFn({ projectPath, mode: 'silent', silent: true, json: false, saveHistory: false });
    const beforeScore = analysisResult.healthScore;
    const issues = analysisResult.issues;

    if (!issues || issues.length === 0) {
      console.log('\n✅ No issues to fix!\n');
      return;
    }

    // Only packages declared in package.json can be updated in place; a
    // vulnerable transitive one becomes a review item instead.
    const pkg = JSON.parse(fs.readFileSync(path.join(projectPath, 'package.json'), 'utf8'));
    const directDependencies = new Set(Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies }));
    const plan = createFixPlan(issues, { directDependencies, removeUnused, includeOverrides });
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

    // Snapshotted *before* npm install/uninstall runs, so --verify or a
    // --migrate-syntax undo can restore package.json/package-lock.json to their
    // true pre-fix state, not the state after the version bump already landed.
    let fixSession = null;
    let fixSessionFinalized = false;
    if (migrateSyntaxEnabled || verify) {
      fixSession = new FixSessionManager(projectPath);
      fixSession.start({ mode, migrateSyntax: migrateSyntaxEnabled, verify });
      fixSession.snapshotFile(path.join(projectPath, 'package.json'));
      for (const lockName of ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb']) {
        const lockPath = path.join(projectPath, lockName);
        if (fs.existsSync(lockPath)) fixSession.snapshotFile(lockPath);
      }
    }

    try {
      const executor = executorOverride || new FixExecutor(projectPath, { packageManager });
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
          const migrationResult = await migrateSyntax(updatedActions, {
            projectPath,
            session: fixSession,
            getAIProvider: () => tokenManager.getProvider()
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

      const npmSucceeded = executor.getResults().successful.length > 0;
      if (verify && (npmSucceeded || migratedCount > 0)) {
        fixSession.finalize();
        fixSessionFinalized = true;
        const verifyLabel = testCmd || `${packageManager} test`;
        console.log(chalk.cyan(`\n🧪 Verifying fixes with \`${verifyLabel}\`...`));

        const verifyOutcome = verifyRunner
          ? await verifyRunner(projectPath, testCmd)
          : runVerificationCommand(projectPath, testCmd, packageManager);

        if (!verifyOutcome.passed) {
          console.error(chalk.red(`\n❌ Verification failed (exit ${verifyOutcome.code ?? 1}) — rolling back changes...`));
          const { restoreSession } = require('./services/fix-session.service');
          const restoreResult = restoreSession(projectPath, fixSession.sessionId);
          if (npmSucceeded) {
            try {
              if (rollbackInstallRunner) await rollbackInstallRunner(projectPath);
              else runPackageManager(packageManager, ['install'], { cwd: projectPath, timeout: 120000 });
            } catch (installErr) {
              console.error(chalk.yellow(`⚠️  Restored manifest files, but \`${packageManager} install\` rollback failed: ${installErr.message}`));
            }
          }
          process.exitCode = 1;
          return { verified: false, rolledBack: restoreResult.success, sessionId: fixSession.sessionId, restore: restoreResult };
        }

        console.log(chalk.green('✔ Verification passed!\n'));
        if (!migrateSyntaxEnabled) cleanupTemporarySession(fixSession);
      } else if (fixSession && !migratedCount) {
        cleanupTemporarySession(fixSession);
      }

      const afterAnalysis = await analyzeFn({ projectPath, mode: 'silent', silent: true, json: false, saveHistory: false });
      renderFixResult(executor, beforeScore, afterAnalysis.healthScore);
      return { verified: verify ? true : null, rolledBack: false };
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

module.exports = { runFix, runFixUndo, runVerificationCommand };
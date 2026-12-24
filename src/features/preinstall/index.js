// src/features/preinstall/index.js
//
// Pre-install package protection runner (`devcompass check <packages...>`).
// Renders human or JSON security reports and optionally executes the package
// manager ONLY when the pre-install security gate passes.

const chalk = require('chalk');
const { detectPackageManager } = require('../../core/graph');
const { runPackageManager } = require('../../shared/utils/run-npm');
const { checkPackageBeforeInstall, checkPackagesBeforeInstall } = require('./preinstall.checker');
const {
  snapshotInstallFiles,
  verifyInstalledLockfileIntegrities,
  restoreInstallFiles
} = require('./tree-resolver');

function formatVerdictBadge(verdict) {
  if (verdict === 'block') return chalk.red.bold('🛑 BLOCK');
  if (verdict === 'warn') return chalk.yellow.bold('⚠️  WARN');
  return chalk.green.bold('✅ ALLOW');
}

function renderCheckReport(report) {
  console.log('');
  for (const item of report.results) {
    const versionSuffix = item.version ? `@${item.version}` : '';
    const flags = [
      item.license ? `license: ${item.license}` : null,
      item.provenanceDetails?.complete === true
        ? 'provenance: verified (Sigstore TUF + Rekor)'
        : ((item.provenanceDetails?.signatureVerified === true || item.provenanceDetails?.signatureValid === true || item.provenanceVerified === true)
            ? 'provenance: signature valid, trust chain not checked'
            : (item.provenance ? 'provenance: declared' : null)),
      item.tarballScanned ? 'source: scanned' : null
    ].filter(Boolean).join(' · ');
    console.log(`${formatVerdictBadge(item.verdict)} ${chalk.bold(`${item.package}${versionSuffix}`)}${flags ? chalk.gray(` (${flags})`) : ''}`);

    if (item.incomplete && item.incompleteReason) {
      console.log(chalk.yellow(`   ⚠ Incomplete: ${item.incompleteReason}`));
    }
    if (item.findings.length === 0 && !item.incomplete) {
      console.log(chalk.gray('   No vulnerabilities, malicious scripts, typosquats, or license violations detected.'));
    }
    for (const f of item.findings) {
      const tag = f.severity === 'CRITICAL' || f.severity === 'HIGH' ? chalk.red(`[${f.severity}]`) : chalk.yellow(`[${f.severity}]`);
      console.log(`   ${tag} ${f.message}`);
      if (f.fix) console.log(chalk.gray(`      Fix: ${f.fix}`));
    }
    console.log('');
  }

  const flaggedTransitives = (report.transitiveResults || []).filter(t => t.verdict !== 'allow' || t.incomplete);
  if (flaggedTransitives.length > 0) {
    console.log(chalk.yellow.bold(`Transitive Dependencies Screened (${flaggedTransitives.length} flagged of ${report.summary?.transitiveScanned ?? flaggedTransitives.length}):`));
    for (const t of flaggedTransitives) {
      const verSuffix = t.version ? `@${t.version}` : '';
      console.log(`${formatVerdictBadge(t.verdict)} ${chalk.bold(`${t.package}${verSuffix}`)} ${chalk.gray('(transitive)')}`);
      for (const f of t.findings || []) {
        const tag = f.severity === 'CRITICAL' || f.severity === 'HIGH' ? chalk.red(`[${f.severity}]`) : chalk.yellow(`[${f.severity}]`);
        console.log(`   ${tag} ${f.message}`);
      }
    }
    console.log('');
  }

  if (report.incomplete && report.incompleteReason) {
    console.log(chalk.yellow(`⚠ Resolution incomplete: ${report.incompleteReason}\n`));
  }

  const s = report.summary;
  console.log(`Pre-install summary: ${s.blocked} blocked · ${s.warned} warning(s) · ${s.allowed} allowed (verdict: ${report.verdict.toUpperCase()})\n`);
}

function buildInstallArgs(packageManager, specs, saveDev = false, passthroughFlags = []) {
  const pm = ['npm', 'pnpm', 'yarn', 'bun'].includes(packageManager) ? packageManager : 'npm';
  const verb = pm === 'npm' ? 'install' : 'add';
  const devFlag = saveDev ? (pm === 'npm' ? ['--save-dev'] : ['-D']) : [];
  const extraFlags = Array.isArray(passthroughFlags) ? passthroughFlags.filter(Boolean) : [];
  return { pm, args: [verb, '--ignore-scripts', ...extraFlags, ...devFlag, ...specs] };
}

function resolvePinnedInstallSpecs(packages, results) {
  return (results || []).map((item, idx) => {
    if (item?.package && item?.version && item.version !== 'unknown' && !/^(https?:|git\+|git:|github:|gitlab:|bitbucket:|file:)/i.test(item.spec || '')) {
      return `${item.package}@${item.version}`;
    }
    return packages[idx] || item?.spec;
  }).filter(Boolean);
}

async function runCheck(packages, options = {}) {
  const {
    projectPath = process.cwd(),
    json = false,
    silent = false,
    install = false,
    allowRemote = false,
    saveDev = false,
    dryRun = false,
    packageManager = null,
    passthroughFlags = [],
    manifestInstall = false,
    manifestInstallArgs = null,
    installRunner = null,
    ...checkOpts
  } = options;

  const requestedPm = packageManager && ['npm', 'pnpm', 'yarn', 'bun'].includes(packageManager) ? packageManager : null;
  const report = await checkPackagesBeforeInstall(packages, {
    projectPath,
    install,
    allowRemote,
    packageManager: requestedPm,
    passthroughFlags,
    ...checkOpts
  });

  if (!json && !silent) {
    renderCheckReport(report);
  }

  let installed = false;
  let installCommand = null;

  if (install) {
    if (report.exitCode !== 0 || report.incomplete) {
      if (!json && !silent) {
        const why = report.incomplete ? 'pre-install scan was incomplete' : `pre-install check failed (verdict: ${report.verdict}, exit ${report.exitCode})`;
        console.error(chalk.red(`❌ Refusing install because ${why}.\n`));
      }
      const refusedResult = { ...report, installed: false, installCommand: null };
      if (json) console.log(JSON.stringify(refusedResult, null, 2));
      return refusedResult;
    }

    const pm = requestedPm || detectPackageManager(projectPath) || 'npm';
    const pinnedSpecs = resolvePinnedInstallSpecs(packages, report.results);
    const { pm: bin, args } = manifestInstall && Array.isArray(manifestInstallArgs)
      ? { pm, args: manifestInstallArgs }
      : buildInstallArgs(pm, pinnedSpecs, saveDev, passthroughFlags);
    installCommand = `${bin} ${args.join(' ')}`;

    if (dryRun) {
      if (!json && !silent) console.log(chalk.yellow(`⚠️  Dry run — would execute: ${installCommand}\n`));
      const dryResult = { ...report, installed: false, dryRun: true, installCommand };
      if (json) console.log(JSON.stringify(dryResult, null, 2));
      return dryResult;
    }

    const snapshot = snapshotInstallFiles(projectPath, bin);
    const rollbackRunnerFn = checkOpts.rollbackRunner || (installRunner ? null : (pmBin, rbArgs, rbCwd) => runPackageManager(pmBin, rbArgs, { cwd: rbCwd }));

    try {
      if (installRunner) await installRunner(bin, args, projectPath);
      else runPackageManager(bin, args, { cwd: projectPath });
    } catch (installErr) {
      const rollbackRes = await restoreInstallFiles(projectPath, snapshot, {
        packageManager: bin,
        rollbackRunner: rollbackRunnerFn
      });
      const recovery = {
        attempted: true,
        manifestRestored: Boolean(rollbackRes.manifestRestored),
        dependencyRollbackExact: rollbackRes.dependencyRollbackExact ?? null,
        dependencyStateRestored: rollbackRes.dependencyRollbackExact === true,
        ...(rollbackRes.error ? { error: rollbackRes.error } : {})
      };
      if (!json && !silent) {
        console.error(chalk.red(`❌ Package install failed (${installErr.message || 'install error'}) — ${recovery.manifestRestored ? 'restored snapshot manifests' : 'manifest rollback failed'}.\n`));
      }
      const failedResult = {
        ...report,
        installed: false,
        installFailed: true,
        installError: installErr.message || 'Package install failed',
        rolledBack: Boolean(recovery.manifestRestored),
        recovery,
        verdict: 'block',
        exitCode: 1,
        installCommand
      };
      if (json) console.log(JSON.stringify(failedResult, null, 2));
      return failedResult;
    }

    const integrityCheck = verifyInstalledLockfileIntegrities({
      projectPath,
      packageManager: bin,
      expectedIntegrities: report._internal?.expectedIntegrities,
      screenedIds: report._internal?.screenedIds,
      expectedOccurrences: report._internal?.expectedOccurrences,
      preExistingNodes: snapshot.preExistingNodes,
      preExistingOccurrences: snapshot.preExistingOccurrences
    });
    if (!integrityCheck.ok) {
      const rollbackRes = await restoreInstallFiles(projectPath, snapshot, {
        packageManager: bin,
        rollbackRunner: rollbackRunnerFn
      });
      const recovery = {
        attempted: true,
        manifestRestored: Boolean(rollbackRes.manifestRestored),
        dependencyRollbackExact: rollbackRes.dependencyRollbackExact ?? null,
        dependencyStateRestored: rollbackRes.dependencyRollbackExact === true,
        ...(rollbackRes.error ? { error: rollbackRes.error } : {})
      };
      if (!json && !silent) {
        console.error(chalk.red(`❌ Post-install lockfile integrity check failed (${integrityCheck.mismatches.map(m => `${m.id}: ${m.reason}`).join(', ')}) — ${recovery.manifestRestored ? 'rolled back install' : 'rollback failed'}.\n`));
      }
      const mismatchResult = {
        ...report,
        installed: false,
        rolledBack: Boolean(recovery.manifestRestored),
        recovery,
        integrityMismatch: true,
        mismatches: integrityCheck.mismatches,
        ...(integrityCheck.reason ? { reason: integrityCheck.reason } : {}),
        verdict: 'block',
        exitCode: 1,
        installCommand
      };
      if (json) console.log(JSON.stringify(mismatchResult, null, 2));
      return mismatchResult;
    }

    installed = true;
    if (!json && !silent) {
      const label = report.incomplete
        ? `⚠ Installed via \`${installCommand}\` (screening was incomplete)`
        : `✔ Installed via \`${installCommand}\` (pre-install screening passed)`;
      console.log(report.incomplete ? chalk.yellow(`${label}\n`) : chalk.green(`${label}\n`));
    }
  }

  const finalResult = { ...report, installed, installCommand };
  if (json) console.log(JSON.stringify(finalResult, null, 2));
  return finalResult;
}

module.exports = {
  checkPackage: checkPackageBeforeInstall,
  checkPackages: checkPackagesBeforeInstall,
  renderCheckReport,
  runCheck,
  buildInstallArgs
};

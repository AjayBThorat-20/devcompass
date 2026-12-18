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
        : (item.provenanceVerified === true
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

function buildInstallArgs(packageManager, specs, saveDev = false) {
  const pm = ['npm', 'pnpm', 'yarn', 'bun'].includes(packageManager) ? packageManager : 'npm';
  const verb = pm === 'npm' ? 'install' : 'add';
  const devFlag = saveDev ? (pm === 'npm' ? ['--save-dev'] : ['-D']) : [];
  return { pm, args: [verb, '--ignore-scripts', ...devFlag, ...specs] };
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
    installRunner = null,
    ...checkOpts
  } = options;

  const report = await checkPackagesBeforeInstall(packages, { projectPath, install, allowRemote, ...checkOpts });

  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else if (!silent) {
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
      return { ...report, installed: false, installCommand: null };
    }

    const pm = detectPackageManager(projectPath) || 'npm';
    const pinnedSpecs = resolvePinnedInstallSpecs(packages, report.results);
    const { pm: bin, args } = buildInstallArgs(pm, pinnedSpecs, saveDev);
    installCommand = `${bin} ${args.join(' ')}`;

    if (dryRun) {
      if (!json && !silent) console.log(chalk.yellow(`⚠️  Dry run — would execute: ${installCommand}\n`));
      return { ...report, installed: false, dryRun: true, installCommand };
    }

    const snapshot = snapshotInstallFiles(projectPath);
    if (installRunner) await installRunner(bin, args, projectPath);
    else runPackageManager(bin, args, { cwd: projectPath });

    const integrityCheck = verifyInstalledLockfileIntegrities({
      projectPath,
      expectedIntegrities: report._internal?.expectedIntegrities,
      screenedIds: report._internal?.screenedIds,
      preExistingNodes: snapshot.preExistingNodes
    });
    if (!integrityCheck.ok) {
      await restoreInstallFiles(projectPath, snapshot, {
        packageManager: bin,
        rollbackRunner: checkOpts.rollbackRunner || (installRunner ? null : (pmBin, rbArgs, rbCwd) => runPackageManager(pmBin, rbArgs, { cwd: rbCwd }))
      });
      if (!json && !silent) {
        console.error(chalk.red(`❌ Post-install lockfile integrity check failed (${integrityCheck.mismatches.map(m => `${m.id}: ${m.reason}`).join(', ')}) — rolled back install.\n`));
      }
      return {
        ...report,
        installed: false,
        rolledBack: true,
        integrityMismatch: true,
        mismatches: integrityCheck.mismatches,
        verdict: 'block',
        exitCode: 1,
        installCommand
      };
    }

    installed = true;
    if (!json && !silent) console.log(chalk.green(`✔ Installed safely via \`${installCommand}\`\n`));
  }

  return { ...report, installed, installCommand };
}

module.exports = {
  checkPackage: checkPackageBeforeInstall,
  checkPackages: checkPackagesBeforeInstall,
  renderCheckReport,
  runCheck,
  buildInstallArgs
};

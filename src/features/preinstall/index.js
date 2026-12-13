// src/features/preinstall/index.js
//
// Pre-install package protection runner (`devcompass check <packages...>`).
// Renders human or JSON security reports and optionally executes the package
// manager ONLY when the pre-install security gate passes.

const chalk = require('chalk');
const { detectPackageManager } = require('../../core/graph');
const { runPackageManager } = require('../../shared/utils/run-npm');
const { checkPackageBeforeInstall, checkPackagesBeforeInstall } = require('./preinstall.checker');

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
      item.provenanceVerified === true
        ? 'provenance: crypto-verified'
        : (item.provenance ? 'provenance: declared' : null),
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

  const s = report.summary;
  console.log(`Pre-install summary: ${s.blocked} blocked · ${s.warned} warning(s) · ${s.allowed} allowed (verdict: ${report.verdict.toUpperCase()})\n`);
}

function buildInstallArgs(packageManager, specs, saveDev = false) {
  const pm = ['npm', 'pnpm', 'yarn', 'bun'].includes(packageManager) ? packageManager : 'npm';
  const verb = pm === 'npm' ? 'install' : 'add';
  const devFlag = saveDev ? (pm === 'npm' ? ['--save-dev'] : ['-D']) : [];
  return { pm, args: [verb, ...devFlag, ...specs] };
}

async function runCheck(packages, options = {}) {
  const {
    projectPath = process.cwd(),
    json = false,
    silent = false,
    install = false,
    saveDev = false,
    dryRun = false,
    installRunner = null,
    ...checkOpts
  } = options;

  const report = await checkPackagesBeforeInstall(packages, { projectPath, ...checkOpts });

  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else if (!silent) {
    renderCheckReport(report);
  }

  let installed = false;
  let installCommand = null;

  if (install) {
    if (report.exitCode !== 0) {
      if (!json && !silent) {
        console.error(chalk.red(`❌ Refusing install because pre-install check failed (verdict: ${report.verdict}, exit ${report.exitCode}).\n`));
      }
      return { ...report, installed: false, installCommand: null };
    }

    const pm = detectPackageManager(projectPath) || 'npm';
    const { pm: bin, args } = buildInstallArgs(pm, packages, saveDev);
    installCommand = `${bin} ${args.join(' ')}`;

    if (dryRun) {
      if (!json && !silent) console.log(chalk.yellow(`⚠️  Dry run — would execute: ${installCommand}\n`));
      return { ...report, installed: false, dryRun: true, installCommand };
    }

    if (installRunner) await installRunner(bin, args, projectPath);
    else runPackageManager(bin, args, { cwd: projectPath });
    installed = true;
    if (!json && !silent) console.log(chalk.green(`✔ Installed safely via \`${installCommand}\`\n`));
  }

  return { ...report, installed, installCommand };
}

module.exports = {
  checkPackage: checkPackageBeforeInstall,
  checkPackages: checkPackagesBeforeInstall,
  runCheck,
  buildInstallArgs
};

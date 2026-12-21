// src/features/analyze/renderers/default.renderer.js

const chalk = require('chalk');
const { ConsoleFormatter } = require('../../../core/formatters/console-formatter');
const { getTopIssues } = require('../../../core/services/issue-ranker');
const { formatCoverageSummary } = require('../../../core/services/coverage');
const { version } = require('../../../../package.json');

function renderDefaultOutput(issues, metadata) {
  const topIssues = getTopIssues(issues, 3);

  ConsoleFormatter.header(`DevCompass v${version}`, metadata.projectInfo);

  if (metadata.healthScore !== undefined) ConsoleFormatter.healthScore(metadata.healthScore);

  if (topIssues.length > 0) {
    ConsoleFormatter.section('🔥 Top Issues', topIssues.length);
    ConsoleFormatter.issueList(topIssues);
  } else if (metadata.coverage && metadata.coverage.complete === false) {
    console.log('');
    ConsoleFormatter.box(
      `⚠️  No issues reported, but security scan coverage is incomplete (gaps: ${(metadata.coverage.gaps || []).join(', ') || 'unknown'}).\n\nDo not treat this as a confirmed clean scan.`,
      '⚠️  Incomplete Coverage'
    );
    console.log('');
  } else {
    console.log('');
    ConsoleFormatter.box('✅ No critical issues found!\n\nYour dependencies look healthy.', '🎉 Great News');
    console.log('');
  }

  ConsoleFormatter.section('📊 Summary');
  const stats = {
    total: issues.length,
    critical: issues.filter(i => i.severity === 'CRITICAL').length,
    high: issues.filter(i => i.severity === 'HIGH').length,
    medium: issues.filter(i => i.severity === 'MEDIUM').length,
    low: issues.filter(i => i.severity === 'LOW').length
  };
  ConsoleFormatter.summary(stats);

  if (metadata.coverage) {
    const covLines = formatCoverageSummary(metadata.coverage);
    if (covLines.length > 0) {
      ConsoleFormatter.section('🧭 Scan Coverage');
      console.log(covLines[0]);
      covLines.slice(1).forEach(line => console.log(chalk.yellow(line)));
    }
  }

  if (metadata.installScripts && metadata.installScripts.length > 0) {
    const scripts = metadata.installScripts;
    ConsoleFormatter.section('ℹ️  Packages that run code during install', scripts.length);
    scripts.slice(0, 5).forEach(s => {
      const warnTag = s.suspicious ? ' ' + chalk.bgRed.white(` SUSPICIOUS: ${(s.indicators || []).join(', ')} `) : '';
      console.log(`   ${s.package}@${s.version}${warnTag}`);
    });
    if (scripts.length > 5) console.log(`   ...and ${scripts.length - 5} more (see --deep)`);
    console.log(chalk.gray('   Not a vulnerability by itself — but where a compromised release would run its code.'));
  }

  if (issues.length > 0) {
    ConsoleFormatter.actions([
      { icon: '✔', label: 'Fix safe issues', command: 'devcompass fix' },
      { icon: '🔍', label: 'See full report', command: 'devcompass analyze --deep' },
      { icon: '📊', label: 'Open dashboard', command: 'devcompass graph' }
    ]);
  }
}

module.exports = { renderDefaultOutput };
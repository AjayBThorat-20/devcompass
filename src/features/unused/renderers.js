// src/features/unused/renderers.js
//
// Console, JSON, Markdown, and SARIF output renderers for `devcompass unused`.

const chalk = require('chalk');
const { ConsoleFormatter } = require('../../core/formatters/console-formatter');
const { renderSarifOutput } = require('../analyze/renderers/sarif.renderer');
const { version } = require('../../../package.json');

function formatLoc(item) {
  if (!item.file) return '';
  if (Number.isFinite(item.line)) {
    return Number.isFinite(item.col) ? `${item.file}:${item.line}:${item.col}` : `${item.file}:${item.line}`;
  }
  return item.file;
}

function printBucket(title, items, formatter, limit = 25) {
  if (!Array.isArray(items) || items.length === 0) return;
  ConsoleFormatter.section(title, items.length);
  items.slice(0, limit).forEach(item => {
    console.log(`  ${formatter(item)}`);
  });
  if (items.length > limit) {
    console.log(chalk.gray(`  ...and ${items.length - limit} more (use --json for complete list)`));
  }
}

function renderUnusedConsole(report) {
  const projectInfo = `${report.projectName}@${report.projectVersion}`;
  ConsoleFormatter.header(`DevCompass Unused Code v${version}`, `${projectInfo}  [${report.engine}]`);

  if (report.incomplete && report.incompleteReason) {
    console.log(chalk.yellow(`⚠️  Scan notice: ${report.incompleteReason}\n`));
  }

  const s = report.summary || {};
  ConsoleFormatter.section('📊 Unused Code Summary');
  console.log(`  Files:        ${s.files || 0}`);
  console.log(`  Exports:      ${s.exports || 0}`);
  console.log(`  Functions:    ${s.functions || 0}`);
  console.log(`  Types:        ${s.types || 0}`);
  console.log(`  Dependencies: ${s.dependencies || 0}`);
  if (s.unlisted > 0) console.log(`  Unlisted:     ${s.unlisted}`);
  if (s.unresolved > 0) console.log(`  Unresolved:   ${s.unresolved}`);
  if (s.enumMembers > 0) console.log(`  Enum Members: ${s.enumMembers}`);
  if (s.duplicates > 0) console.log(`  Duplicates:   ${s.duplicates}`);
  console.log(`  Total:        ${s.total || 0}\n`);

  if ((s.total || 0) === 0) {
    ConsoleFormatter.box('✅ No unused files, exports, functions, types, or dependencies found!', '🎉 Clean Codebase');
    console.log('');
    return;
  }

  printBucket('📄 Unused Files', report.files, item => chalk.yellow(item.file));
  printBucket('🔌 Unused Exports', report.exports, item => `${chalk.cyan(item.name)}  ${chalk.gray(formatLoc(item))}`);
  printBucket('🔧 Unused Unexported Functions', report.functions, item => `${chalk.magenta(item.name)} ${chalk.gray(`(${item.kind || 'function'})`)}  ${chalk.gray(formatLoc(item))}`);
  printBucket('📐 Unused TypeScript Types', report.types, item => `${chalk.blue(item.name)} ${chalk.gray(`(${item.kind || 'type'})`)}  ${chalk.gray(formatLoc(item))}`);
  printBucket('📦 Unused Dependencies', report.dependencies, item => `${chalk.yellow(item.name)} ${item.dev ? chalk.gray('[dev]') : ''}  ${chalk.gray(item.file || 'package.json')}`);
  printBucket('⚠️  Unlisted Dependencies', report.unlisted, item => `${chalk.red(item.name)}  ${chalk.gray(formatLoc(item))}`);
  printBucket('🔗 Unresolved Imports', report.unresolved, item => `${chalk.red(item.specifier)}  ${chalk.gray(formatLoc(item))}`);
  printBucket('🔢 Unused Enum Members', report.enumMembers, item => `${chalk.gray(item.name)}  ${chalk.gray(formatLoc(item))}`);
  printBucket('♊ Duplicate Exports', report.duplicates, item => `${chalk.gray(item.name)}  ${chalk.gray(formatLoc(item))}`);

  ConsoleFormatter.actions([
    { icon: '📦', label: 'Remove unused deps (review first)', command: 'devcompass fix --remove-unused --preview' },
    { icon: '📄', label: 'Export SARIF report', command: 'devcompass unused --format sarif > unused.sarif' },
    { icon: '🔒', label: 'Enforce in CI', command: 'devcompass unused --fail-on-unused' }
  ]);
}

function renderUnusedMarkdown(report, { returnString = false } = {}) {
  const s = report.summary || {};
  const lines = [
    `## DevCompass Unused Code Report for ${report.projectName}@${report.projectVersion}`,
    '',
    `**Engine:** \`${report.engine}\` · **Total Findings:** ${s.total || 0}`,
    '',
    `| Category | Count |`,
    `|---|---:|`,
    `| Files | ${s.files || 0} |`,
    `| Exports | ${s.exports || 0} |`,
    `| Functions | ${s.functions || 0} |`,
    `| Types | ${s.types || 0} |`,
    `| Dependencies | ${s.dependencies || 0} |`,
    `| Unlisted Dependencies | ${s.unlisted || 0} |`,
    `| Unresolved Imports | ${s.unresolved || 0} |`,
    ''
  ];

  if (report.issues && report.issues.length > 0) {
    lines.push('| Rule | Target | Location |');
    lines.push('|---|---|---|');
    report.issues.slice(0, 40).forEach(issue => {
      const target = issue.metadata?.symbol || issue.name || '';
      const loc = issue.metadata?.file ? `${issue.metadata.file}${issue.metadata.line ? `:${issue.metadata.line}` : ''}` : 'package.json';
      lines.push(`| \`${issue.ruleId}\` | \`${String(target).replace(/\|/g, '\\|')}\` | \`${loc}\` |`);
    });
    if (report.issues.length > 40) {
      lines.push('', `_...and ${report.issues.length - 40} more findings._`);
    }
  } else {
    lines.push('No dead code or unused dependencies found. ✅');
  }

  const md = lines.join('\n');
  if (returnString) return md;
  console.log(md);
  return md;
}

function renderUnusedReport(report, { format = 'console' } = {}) {
  if (format === 'json') {
    console.log(JSON.stringify(report, null, 2));
    return report;
  }
  if (format === 'markdown') {
    return renderUnusedMarkdown(report);
  }
  if (format === 'sarif') {
    const metadata = {
      projectName: report.projectName,
      projectVersion: report.projectVersion,
      projectPath: report.projectPath
    };
    return renderSarifOutput(report.issues || [], metadata);
  }
  renderUnusedConsole(report);
  return report;
}

module.exports = {
  renderUnusedConsole,
  renderUnusedMarkdown,
  renderUnusedReport
};

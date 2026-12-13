// src/features/reachability/renderers.js
//
// Console, Markdown, and SARIF 2.1.0 formatters for `devcompass reachability`.

const chalk = require('chalk');
const crypto = require('crypto');
const { version: toolVersion } = require('../../../package.json');
const { REACHABILITY_STATUS } = require('./reachability.analyzer');

function statusBadge(status) {
  switch (status) {
    case REACHABILITY_STATUS.FUNCTION_REACHABLE:
      return chalk.bgRed.white(' FUNCTION REACHABLE ');
    case REACHABILITY_STATUS.PACKAGE_REACHABLE:
      return chalk.red('PACKAGE REACHABLE');
    case REACHABILITY_STATUS.FUNCTION_NOT_REACHED:
      return chalk.green('FUNCTION NOT CALLED');
    case REACHABILITY_STATUS.NOT_IMPORTED:
      return chalk.gray('NOT IMPORTED');
    default:
      return chalk.yellow('UNKNOWN');
  }
}

function renderReachabilityConsole(report) {
  console.log('');
  console.log(chalk.bold.cyan(`🔍 DevCompass Vulnerability Reachability (${report.projectName}@${report.projectVersion})`));
  console.log(chalk.gray(`Files scanned: ${report.stats.filesScanned} · Entrypoints: ${report.stats.entryFiles} · Import edges: ${report.stats.sourceEdges} · Duration: ${report.durationMs}ms`));
  console.log('');

  if (report.incomplete && report.incompleteReason) {
    console.log(chalk.yellow(`⚠️  Scan incomplete: ${report.incompleteReason}\n`));
  }

  if (report.findings.length === 0) {
    console.log(chalk.green('✅ No vulnerable or target packages matched for reachability tracing.\n'));
    return;
  }

  for (const item of report.findings) {
    const verLabel = item.version && item.version !== 'unknown' ? `@${item.version}` : '';
    const advLabel = item.advisoryIds?.length > 0 ? chalk.gray(` [${item.advisoryIds.slice(0, 3).join(', ')}]`) : '';
    console.log(`${statusBadge(item.status)}  ${chalk.bold(`${item.package}${verLabel}`)}${advLabel}`);
    console.log(chalk.gray(`   → ${item.reason}`));
    if (Array.isArray(item.evidence) && item.evidence.length > 0) {
      for (const ev of item.evidence.slice(0, 3)) {
        const loc = ev.file ? `${ev.file}:${ev.line || 1}:${ev.col || 1}` : '';
        console.log(chalk.cyan(`   → Call site: ${loc}${ev.chain ? ` (${ev.chain})` : ''}`));
      }
    }
    console.log('');
  }

  const s = report.summary;
  console.log(chalk.bold(`Summary: ${s.total} analyzed — reachable: ${s.reachable} (${s.functionReachable} function-level), unreachable: ${s.functionNotReached + s.notImported}, unknown: ${s.unknown}\n`));
}

function renderReachabilityMarkdown(report) {
  const s = report.summary;
  const lines = [
    `## DevCompass Reachability Report — ${report.projectName}@${report.projectVersion}`,
    '',
    `- **Files scanned:** ${report.stats.filesScanned} (${report.stats.entryFiles} entrypoints, ${report.stats.sourceEdges} import edges)`,
    `- **Analyzed:** ${s.total} · **Reachable:** ${s.reachable} (${s.functionReachable} function-level) · **Unreachable:** ${s.functionNotReached + s.notImported} · **Unknown:** ${s.unknown}`,
    ''
  ];

  if (report.findings.length === 0) {
    lines.push('No vulnerabilities or targets found. ✅');
    return lines.join('\n');
  }

  lines.push('| Package | Status | Advisories | Evidence / Reason |');
  lines.push('|---|---|---|---|');
  for (const item of report.findings) {
    const pkg = `${item.package}${item.version && item.version !== 'unknown' ? `@${item.version}` : ''}`;
    const adv = (item.advisoryIds || []).slice(0, 3).join(', ') || '—';
    const topChain = item.evidence?.[0]?.chain ? `${item.evidence[0].chain} (${item.evidence[0].file}:${item.evidence[0].line || 1})` : item.reason;
    lines.push(`| \`${pkg}\` | \`${item.status}\` | ${adv} | ${String(topChain || '').replace(/\|/g, '\\|')} |`);
  }
  return lines.join('\n');
}

function renderReachabilitySarif(report) {
  const rules = [
    { id: REACHABILITY_STATUS.FUNCTION_REACHABLE, name: 'Function-level reachable vulnerability', shortDescription: { text: 'Application code directly or transitively calls a known vulnerable symbol.' }, defaultConfiguration: { level: 'error' } },
    { id: REACHABILITY_STATUS.PACKAGE_REACHABLE, name: 'Package-level reachable dependency', shortDescription: { text: 'Application code imports a vulnerable or target package.' }, defaultConfiguration: { level: 'warning' } },
    { id: REACHABILITY_STATUS.FUNCTION_NOT_REACHED, name: 'Unreachable vulnerable function', shortDescription: { text: 'Package is imported only via safe unrelated exports.' }, defaultConfiguration: { level: 'note' } },
    { id: REACHABILITY_STATUS.NOT_IMPORTED, name: 'Unimported dependency', shortDescription: { text: 'Package is not imported along live entrypoint paths.' }, defaultConfiguration: { level: 'note' } },
    { id: REACHABILITY_STATUS.UNKNOWN, name: 'Unknown reachability', shortDescription: { text: 'Dynamic imports or incomplete graph prevented reachability proof.' }, defaultConfiguration: { level: 'warning' } }
  ];

  const results = (report.findings || [])
    .filter(item => item.reachable !== false)
    .map(item => {
      const ev = item.evidence?.[0];
      const physicalLocation = ev?.file
        ? { artifactLocation: { uri: ev.file }, region: { startLine: Math.max(1, ev.line || 1), startColumn: Math.max(1, ev.col || 1) } }
        : { artifactLocation: { uri: 'package.json' }, region: { startLine: 1 } };
      const fp = crypto.createHash('sha256')
        .update(`${item.status}|${item.package}|${item.version || 'unknown'}|${physicalLocation.artifactLocation.uri}:${physicalLocation.region.startLine}`)
        .digest('hex')
        .slice(0, 32);

      return {
        ruleId: item.status,
        level: item.status === REACHABILITY_STATUS.FUNCTION_REACHABLE ? 'error' : 'warning',
        message: { text: `${item.package}@${item.version || 'unknown'}: ${item.reason}` },
        locations: [{ physicalLocation }],
        partialFingerprints: { 'primaryLocationLineHash/v1': fp },
        properties: {
          reachable: item.reachable,
          calledSymbols: item.calledSymbols || [],
          vulnerableSymbols: item.vulnerableSymbols || [],
          advisoryIds: item.advisoryIds || [],
          callPaths: (item.callPaths || []).map(p => p.join(' -> '))
        }
      };
    });

  return {
    version: '2.1.0',
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    runs: [{
      tool: {
        driver: {
          name: 'DevCompass',
          version: toolVersion,
          informationUri: 'https://devcompass.ajaythorat.com',
          rules
        }
      },
      results
    }]
  };
}

function renderReachabilityReport(report, format = 'console') {
  if (format === 'json') {
    console.log(JSON.stringify(report, null, 2));
    return report;
  }
  if (format === 'markdown') {
    const md = renderReachabilityMarkdown(report);
    console.log(md);
    return md;
  }
  if (format === 'sarif') {
    const sarif = renderReachabilitySarif(report);
    console.log(JSON.stringify(sarif, null, 2));
    return sarif;
  }
  renderReachabilityConsole(report);
  return report;
}

module.exports = {
  renderReachabilityConsole,
  renderReachabilityMarkdown,
  renderReachabilitySarif,
  renderReachabilityReport
};

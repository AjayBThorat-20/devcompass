// src/features/analyze/renderers/markdown.renderer.js
//
// FT-03: Markdown output for pull request comments and $GITHUB_STEP_SUMMARY.
// A short table of findings and the score, not the full --deep report.

const { formatCoverageSummary } = require('../../../core/services/coverage');

function formatPackageContext(issue) {
  const tags = [];
  if (issue.metadata?.scope) tags.push(issue.metadata.scope);
  if (typeof issue.metadata?.direct === 'boolean') {
    tags.push(issue.metadata.direct ? 'direct' : 'transitive');
  }
  if (issue.metadata?.reachability?.status && issue.metadata.reachability.status !== 'unknown') {
    tags.push(issue.metadata.reachability.status);
  }
  if (issue.metadata?.unused && issue.type !== 'unused') tags.push('unused');
  return tags.length > 0 ? ` (${tags.join(', ')})` : '';
}

function renderMarkdownOutput(issues, metadata, { returnString = false } = {}) {
  const lines = [];
  const score = typeof metadata.healthScore === 'number' ? metadata.healthScore.toFixed(1) : 'n/a';

  lines.push(`## DevCompass report for ${metadata.projectInfo || metadata.projectName || 'this project'}`);
  lines.push('');
  lines.push(`**Health score:** ${score} / 10`);
  lines.push('');

  const bySeverity = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 };
  issues.forEach(i => { if (bySeverity[i.severity] !== undefined) bySeverity[i.severity]++; });
  lines.push(`🔴 Critical: ${bySeverity.CRITICAL} · 🟠 High: ${bySeverity.HIGH} · 🟡 Medium: ${bySeverity.MEDIUM} · ⚪ Low: ${bySeverity.LOW}`);
  lines.push('');

  if (issues.length === 0) {
    if (metadata.coverage && metadata.coverage.complete === false) {
      lines.push(`No issues reported, but scan coverage is **incomplete** (gaps: ${(metadata.coverage.gaps || []).join(', ') || 'unknown'}). Do not treat as confirmed clean. ⚠️`);
    } else {
      lines.push('No issues found. ✅');
    }
  } else {
    const severityOrder = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };
    const sorted = [...issues].sort((a, b) => (severityOrder[a.severity] ?? 4) - (severityOrder[b.severity] ?? 4));
    const top = sorted.slice(0, 20);

    lines.push('| Severity | Package | Type | Message | Fix |');
    lines.push('|---|---|---|---|---|');
    top.forEach(issue => {
      const pkg = `${issue.name || 'unknown'}@${issue.version || 'unknown'}`;
      const context = formatPackageContext(issue);
      const message = (issue.message || '').replace(/\|/g, '\\|');
      const fix = (issue.fix || '').replace(/\|/g, '\\|');
      lines.push(`| ${issue.severity || ''} | \`${pkg}\`${context} | ${issue.type || ''} | ${message} | ${fix} |`);
    });
    if (issues.length > top.length) lines.push('');
    if (issues.length > top.length) lines.push(`_...and ${issues.length - top.length} more. Run \`devcompass analyze --deep\` for the full report._`);

    const withPaths = top.filter(i => Array.isArray(i.metadata?.via) && i.metadata.via.length > 0);
    const withCallSites = top.filter(i => i.metadata?.reachability?.evidence?.[0]?.file);
    const overrides = Object.assign({}, ...top.map(i => i.metadata?.overrideSuggestion).filter(Boolean));
    if (withPaths.length > 0 || Object.keys(overrides).length > 0) {
      lines.push('');
      lines.push('### Dependency paths & suggested overrides');
      withPaths.slice(0, 10).forEach(issue => {
        lines.push(`- \`${issue.name}@${issue.version}\`: ${issue.metadata.via.join(' | ')}`);
      });
      if (Object.keys(overrides).length > 0) {
        lines.push('');
        lines.push('```json');
        lines.push(JSON.stringify({ overrides }, null, 2));
        lines.push('```');
      }
    }
    if (withCallSites.length > 0) {
      lines.push('');
      lines.push('### Source reachability call paths');
      withCallSites.slice(0, 10).forEach(issue => {
        const ev = issue.metadata.reachability.evidence[0];
        lines.push(`- \`${issue.name}@${issue.version}\` (${issue.metadata.reachability.status}): \`${ev.file}:${ev.line || 1}:${ev.col || 1}\`${ev.chain ? ` — ${ev.chain}` : ''}`);
      });
    }
  }

  if (metadata.coverage) {
    const covLines = formatCoverageSummary(metadata.coverage);
    if (covLines.length > 0) {
      lines.push('');
      lines.push(`**${covLines[0]}**`);
      for (const l of covLines.slice(1)) lines.push(l);
    }
  }

  lines.push('');
  lines.push('Full reference: https://devcompass.ajaythorat.com');

  const markdown = lines.join('\n');
  if (returnString) return markdown;
  console.log(markdown);
  return markdown;
}

module.exports = { renderMarkdownOutput };

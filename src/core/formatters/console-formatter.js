// src/core/formatters/console-formatter.js

const chalk = require('chalk');
const { getSeverityIcon, getSeverityTerminalColor } = require('../utils/severity');
const { HealthCalculator } = require('../services/health-calculator');

class ConsoleFormatter {
  static header(title, subtitle = '') {
    console.log('');
    console.log(chalk.bold.cyan(`📊 ${title}`));
    if (subtitle) console.log(chalk.gray(subtitle));
    console.log('');
  }

  static section(title, count = null) {
    const line = '━'.repeat(60);
    const countStr = count !== null ? chalk.gray(` (${count})`) : '';
    console.log('');
    console.log(chalk.dim(line));
    console.log(chalk.bold(`${title}${countStr}`));
    console.log(chalk.dim(line));
    console.log('');
  }

  static issueList(issues, maxShow = null) {
    const toShow = maxShow ? issues.slice(0, maxShow) : issues;
    toShow.forEach((issue, index) => {
      const icon = this.getSeverityIcon(issue.severity);
      const color = this.getSeverityColor(issue.severity);
      // Confirmed exploited in the wild (CISA KEV) — worth calling out even
      // among other CRITICAL/HIGH findings that are only severe on paper.
      const kevTag = issue.metadata?.knownExploited ? ' ' + chalk.bgRed.white(' KNOWN EXPLOITED ') : '';
      const reachStatus = issue.metadata?.reachability?.status;
      const reachBadge = reachStatus === 'function-reachable'
        ? ' ' + chalk.bgMagenta.white(' FUNCTION REACHABLE ')
        : '';
      const scopeTags = [];
      if (issue.metadata?.scope) scopeTags.push(issue.metadata.scope);
      if (typeof issue.metadata?.direct === 'boolean') scopeTags.push(issue.metadata.direct ? 'direct' : 'transitive');
      if (reachStatus && reachStatus !== 'function-reachable' && reachStatus !== 'unknown') scopeTags.push(reachStatus);
      if (issue.metadata?.unused && issue.type !== 'unused') scopeTags.push('unused');
      const scopeLabel = scopeTags.length > 0 ? ' ' + chalk.dim(`[${scopeTags.join(' | ')}]`) : '';

      console.log(chalk[color](`${index + 1}. ${icon} ${issue.severity} — ${issue.name}@${issue.version}`) + kevTag + reachBadge + scopeLabel);
      console.log(chalk.gray(`   → ${issue.message}`));
      if (issue.risk) console.log(chalk.gray(`   → Risk: ${issue.risk}`));
      if (Array.isArray(issue.metadata?.via) && issue.metadata.via.length > 0) {
        console.log(chalk.gray(`   → Path: ${issue.metadata.via[0]}`));
      }
      const ev = issue.metadata?.reachability?.evidence?.[0];
      if (ev?.file) {
        console.log(chalk.cyan(`   → Call path: ${ev.file}:${ev.line || 1}:${ev.col || 1}${ev.chain ? ` (${ev.chain})` : ''}`));
      } else if (reachStatus && reachStatus !== 'unknown' && issue.metadata?.reachability?.reason) {
        console.log(chalk.gray(`   → Reachability: ${issue.metadata.reachability.reason}`));
      }
      if (issue.metadata?.overrideSuggestion) {
        console.log(chalk.gray(`   → Override: ${JSON.stringify(issue.metadata.overrideSuggestion)}`));
      }
      console.log(chalk.gray(`   → Fix: ${issue.fix}`));
      console.log('');
    });
    if (maxShow && issues.length > maxShow) console.log(chalk.gray(`   ... and ${issues.length - maxShow} more\n`));
  }

  static summary(stats) {
    const items = [
      { key: 'CRITICAL', label: 'Critical', value: stats.critical },
      { key: 'HIGH', label: 'High', value: stats.high },
      { key: 'MEDIUM', label: 'Medium', value: stats.medium },
      { key: 'LOW', label: 'Low', value: stats.low }
    ];
    items.forEach(item => {
      if (item.value > 0) console.log(chalk[getSeverityTerminalColor(item.key)](`${getSeverityIcon(item.key)} ${item.label}: ${item.value}`));
    });
    if (stats.total === 0) console.log(chalk.green('✅ No issues found'));
  }

  static actions(actions) {
    console.log(chalk.bold('\n⚡ Quick Actions\n'));
    actions.forEach(action => {
      console.log(chalk.cyan(`  ${action.icon} ${action.label}`));
      console.log(chalk.gray(`    ${action.command}`));
      console.log('');
    });
  }

  static healthScore(score) {
    const icon = this.getHealthIcon(score);
    const color = this.getHealthColor(score);
    const label = this.getHealthLabel(score);
    console.log(chalk[color](`\n${icon} Health Score: ${score.toFixed(1)} / 10  (${label})\n`));
  }

  static getHealthIcon(score) {
    if (score >= 9) return '🟢';
    if (score >= 8) return '✅';
    if (score >= 6) return '⚠️';
    if (score >= 4) return '🟠';
    return '🔴';
  }

  static getHealthColor(score) {
    return HealthCalculator.getHealthColor(score);
  }

  static getHealthLabel(score) {
    return HealthCalculator.getHealthLabel(score);
  }

  static box(content, title = '') {
    const width = 60;
    const top = '┌' + '─'.repeat(width - 2) + '┐';
    const bottom = '└' + '─'.repeat(width - 2) + '┘';
    console.log(chalk.cyan(top));
    if (title) { console.log(chalk.bold.cyan(`│ ${title}`.padEnd(width - 1)) + chalk.cyan('│')); console.log(chalk.cyan('├' + '─'.repeat(width - 2) + '┤')); }
    content.split('\n').forEach(line => console.log(chalk.white(`│ ${line}`.padEnd(width - 1)) + chalk.cyan('│')));
    console.log(chalk.cyan(bottom));
  }

  static getSeverityIcon(severity) {
    return getSeverityIcon(severity);
  }

  static getSeverityColor(severity) {
    return getSeverityTerminalColor(severity);
  }
}

module.exports = { ConsoleFormatter };

// test/unit/step9-fixes-and-cli-coverage.test.js
// Tests for Step 9: `fix --overrides` pipeline, cve/config CLI lifecycle,
// deep renderer, FixExecutor action dispatch, and predictive/alerts helpers.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { createFixPlan, selectActions } = require('../../src/features/fix/planners/fix.planner');
const { buildDiffEntries } = require('../../src/features/fix/utils/package-diff');
const { renderFixPreview } = require('../../src/features/fix/renderers/preview.renderer');
const { ProgressRenderer } = require('../../src/features/fix/renderers/progress.renderer');
const { FixExecutor } = require('../../src/features/fix/executors/fix.executor');
const { renderDeepOutput } = require('../../src/features/analyze/renderers/deep.renderer');
const { getAlertsSummary, fetchDynamicAlerts } = require('../../src/features/alerts');
const githubTracker = require('../../src/features/alerts/github-tracker.service');
const { getPredictiveStats } = require('../../src/features/alerts/predictive.service');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'devcompass.js');

function makeTempDir(prefix = 'devcompass-step9-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function captureStdout(fn) {
  const orig = console.log;
  let out = '';
  console.log = (...args) => { out += args.join(' ') + '\n'; };
  try { fn(); } finally { console.log = orig; }
  return out;
}

test('fix --overrides converts fixable transitive security issues into collapsed override actions and diffs', () => {
  const dir = makeTempDir('devcompass-overrides-');
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
      name: 'ov-app',
      version: '1.0.0',
      dependencies: { express: '^4.17.1' },
      overrides: { qs: '>=6.5.0' }
    }, null, 2));

    const issues = [
      { id: 'vuln:qs@6.4.0:GHSA-1', name: 'qs', version: '6.4.0', type: 'security', severity: 'HIGH', confidence: 'high', safeFix: true, fix: 'Update to 6.7.3', metadata: {} },
      { id: 'vuln:qs@6.4.0:GHSA-2', name: 'qs', version: '6.4.0', type: 'security', severity: 'CRITICAL', confidence: 'high', safeFix: true, fix: 'Update to 6.9.7', metadata: {} },
      { id: 'vuln:bad@1.0.0:GHSA-3', name: 'bad', version: '1.0.0', type: 'security', severity: 'HIGH', confidence: 'high', safeFix: false, fix: 'Run npm audit fix', metadata: {} }
    ];

    // Default without includeOverrides keeps them as 'review'
    const defaultPlan = createFixPlan(issues, { directDependencies: new Set(['express']), includeOverrides: false });
    assert.equal(selectActions(defaultPlan, 'all').some(a => a.action === 'override'), false);

    // With includeOverrides: selects highest override once for qs and keeps unversioned bad as review
    const ovPlan = createFixPlan(issues, { directDependencies: new Set(['express']), includeOverrides: true });
    const selected = selectActions(ovPlan, 'safe', { includeOverrides: true });
    const overrides = selected.filter(a => a.action === 'override');
    assert.equal(overrides.length, 1);
    assert.equal(overrides[0].targetVersion, '6.9.7');

    const { entries } = buildDiffEntries(overrides, dir);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].field, 'overrides');
    assert.equal(entries[0].removed, '"qs": ">=6.5.0"');
    assert.equal(entries[0].added, '"qs": "6.9.7"');

    const preview = captureStdout(() => renderFixPreview(ovPlan, 'safe', dir, { includeOverrides: true }));
    assert.match(preview, /Pin transitive override/);
    assert.match(preview, /"overrides"/);

    const prog = new ProgressRenderer();
    assert.equal(prog.formatActionMessage(overrides[0]), 'qs override pinned → 6.9.7');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('FixExecutor dispatches update, override, remove, replace, review, and invalid actions cleanly', async () => {
  const dir = makeTempDir('devcompass-exec-');
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'exec-test', version: '1.0.0' }));
    const executor = new FixExecutor(dir, { screenBeforeInstall: false });
    executor.npmExecutor = {
      executeUpdate: (p, v) => ({ success: true, package: p, version: v }),
      executeOverride: (p, v) => ({ success: true, package: p, version: `>=${v}` }),
      executeRemove: (p) => ({ success: true, package: p }),
      executeReplace: (o, n) => ({ success: true, package: o, replacement: n })
    };

    const actions = [
      { action: 'update', package: 'a', currentVersion: '1.0.0', targetVersion: '1.0.1' },
      { action: 'override', package: 'qs', currentVersion: '6.7.0', targetVersion: '6.7.3' },
      { action: 'remove', package: 'unused-pkg' },
      { action: 'replace', package: 'moment', metadata: { alternative: 'dayjs' } },
      { action: 'review', package: 'typosquat-pkg' },
      { action: null, package: null }
    ];

    let ticks = 0;
    await executor.executeActions(actions, () => { ticks++; });
    assert.equal(ticks, 6);
    const summary = executor.getSummary();
    assert.equal(summary.successful, 4);
    assert.equal(summary.skipped, 1);
    assert.equal(summary.failed, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI cve, config, and fix --help commands execute full workflows against isolated HOME', () => {
  const homeDir = makeTempDir('devcompass-cli-home-');
  const run = (args) => spawnSync(process.execPath, [BIN_PATH, ...args], {
    env: { ...process.env, HOME: homeDir, GITHUB_TOKEN: '', NVD_API_KEY: '', FORCE_COLOR: '0', NO_COLOR: '1' },
    encoding: 'utf8'
  });

  try {
    // fix --help shows --overrides
    const fixHelp = run(['fix', '--help']);
    assert.equal(fixHelp.status, 0);
    assert.match(fixHelp.stdout, /--overrides/);

    // config lifecycle
    assert.equal(run(['config', '--show']).status, 0);
    const badCfg = run(['config', '--github-token', 'invalid-token']);
    assert.equal(badCfg.status, 3);
    assert.match(badCfg.stdout, /Invalid GitHub token format/);
    assert.equal(run(['config', '--github-token', 'ghp_1234567890abcdef1234567890']).status, 0);
    const showCfg = run(['config', '--show']);
    assert.match(showCfg.stdout, /GitHub token configured/);
    assert.equal(run(['config', '--remove-github-token']).status, 0);

    // cve lifecycle
    assert.equal(run(['cve']).status, 0);
    assert.equal(run(['cve', 'key', '--set', '--api-key', 'test-nvd-key-12345678']).status, 0);
    const cveList = run(['cve', 'key', '--list']);
    assert.equal(cveList.status, 0);
    assert.match(cveList.stdout, /nvd/);
    const cveStatus = run(['cve', 'key']);
    assert.match(cveStatus.stdout, /Configured/);
    assert.equal(run(['cve', 'cache', '--stats']).status, 0);
    assert.equal(run(['cve', 'cache', '--clear']).status, 0);
    assert.equal(run(['cve', 'key', '--remove']).status, 0);
    const cveTestMissing = run(['cve', 'test']);
    assert.equal(cveTestMissing.status, 1);
    assert.match(cveTestMissing.stdout, /not found/i);
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('renderDeepOutput and alerts/predictive helpers render grouped issues and classify warnings accurately', async () => {
  const out = captureStdout(() => renderDeepOutput([
    { name: 'qs', version: '6.7.0', type: 'security', severity: 'CRITICAL', safeFix: false, message: 'Proto pollution', fix: 'Override', metadata: { scope: 'prod', direct: false, via: ['express@4.17.1 -> qs@6.7.0'], knownExploited: true } },
    { name: 'gpl-lib', version: '1.0.0', type: 'license', severity: 'HIGH', safeFix: false, message: 'GPL-3.0', fix: 'Replace' },
    { name: 'old-lib', version: '1.0.0', type: 'outdated', severity: 'LOW', safeFix: true, message: 'Outdated', fix: 'Update' },
    { name: 'dead-lib', version: '1.0.0', type: 'unused', severity: 'LOW', safeFix: false, message: 'Unused', fix: 'Remove' },
    { name: 'stale-lib', version: '1.0.0', type: 'quality', severity: 'MEDIUM', safeFix: false, message: 'Deprecated', fix: 'Replace' }
  ], {
    projectInfo: 'deep-demo@1.0.0',
    healthScore: 3.9,
    installScripts: [{ package: 'evil', version: '1.0.0', direct: false, suspicious: true, indicators: ['remote-shell-pipe'] }]
  }));

  assert.match(out, /DevCompass Deep Analysis/);
  assert.match(out, /Security Issues/);
  assert.match(out, /SUSPICIOUS: remote-shell-pipe/);

  const alertsSummary = getAlertsSummary([{ severity: 'critical' }, { severity: 'high' }, { severity: 'medium' }, { severity: 'low' }]);
  assert.deepEqual(alertsSummary, { critical: 1, high: 1, medium: 1, low: 1, total: 4 });

  const predStats = getPredictiveStats([{ package: 'a', severity: 'high' }, { package: 'b', severity: 'low' }]);
  assert.deepEqual(predStats, { total: 2, high: 1, medium: 0, low: 1, packages: ['a', 'b'] });

  const origTracker = githubTracker.checkGitHubIssues;
  const predPath = require.resolve('../../src/features/alerts/predictive.service');
  try {
    githubTracker.checkGitHubIssues = async () => ([
      { package: 'a', riskScore: 3, last7Days: 12, totalIssues: 50, criticalIssues: 2, trend: 'increasing', repoUrl: 'https://github.com/x/a' },
      { package: 'b', riskScore: 2, last7Days: 4, totalIssues: 10, criticalIssues: 0, trend: 'increasing', repoUrl: 'https://github.com/x/b' },
      { package: 'c', riskScore: 1, last7Days: 1, totalIssues: 2, criticalIssues: 0, trend: 'stable', repoUrl: 'https://github.com/x/c' },
      { package: 'd', failed: true }
    ]);
    delete require.cache[predPath];
    const { generatePredictiveWarnings } = require(predPath);
    const warnings = await generatePredictiveWarnings({ a: '1.0.0', b: '1.0.0', c: '1.0.0', d: '1.0.0' });
    assert.equal(warnings.length, 3);
    assert.equal(warnings.incomplete, true);
  } finally {
    githubTracker.checkGitHubIssues = origTracker;
    delete require.cache[predPath];
  }

  const dynEmpty = await fetchDynamicAlerts({});
  assert.ok(Array.isArray(dynEmpty));
});

// test/unit/step12-pm-supplychain-codemods.test.js
// Covers multi-package-manager fix execution (pnpm/yarn/bun/npm), registry
// supply-chain signals (provenance, maintainer transfer, tarball size jumps),
// chalk/node-fetch/express codemods, and build-only reachability context tagging.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { NPMExecutor } = require('../../src/features/fix/executors/npm.executor');
const { FixExecutor } = require('../../src/features/fix/executors/fix.executor');
const { buildDiffEntries } = require('../../src/features/fix/utils/package-diff');
const { runFix } = require('../../src/features/fix');
const { findBuiltInTransform } = require('../../src/features/fix/migrations/registry');
const { minimizePackageData } = require('../../src/shared/services/registry-client');
const { scanRegistrySignals } = require('../../src/features/security/script-scanner');
const { analyzeSupplyChain } = require('../../src/features/security/supply-chain.analyzer');
const dynamicSecurity = require('../../src/features/quality/dynamic-security.service');
const { createIssueCollector } = require('../../src/core/services/issue-collector');
const { enrichIssuesWithGraphContext } = require('../../src/core/services/issue-context');
const { renderSarifOutput } = require('../../src/features/analyze/renderers/sarif.renderer');

function makeTempProject(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-step12-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  }
  return dir;
}

test('NPMExecutor dispatches pnpm, yarn, and bun commands and override fields accurately', async () => {
  const pnpmDir = makeTempProject({
    'package.json': { name: 'pnpm-proj', version: '1.0.0', dependencies: { minimist: '^1.2.5' } },
    'pnpm-lock.yaml': 'lockfileVersion: 9.0\n'
  });
  const yarnDir = makeTempProject({
    'package.json': { name: 'yarn-proj', version: '1.0.0', dependencies: { qs: '^6.5.2' } },
    'yarn.lock': '# yarn lockfile v1\n'
  });
  const bunDir = makeTempProject({
    'package.json': { name: 'bun-proj', version: '1.0.0' },
    'bun.lock': '{ "lockfileVersion": 1, "packages": {} }\n'
  });

  try {
    const pnpmCmds = [];
    const pnpmExec = new FixExecutor(pnpmDir, { commandRunner: (args) => pnpmCmds.push(args) });
    await pnpmExec.executeAction({ action: 'update', package: 'minimist', currentVersion: '1.2.5', targetVersion: '1.2.8' });
    await pnpmExec.executeAction({ action: 'remove', package: 'unused-pkg' });
    await pnpmExec.executeAction({ action: 'override', package: 'ws', currentVersion: '7.0.0', targetVersion: '7.5.10' });
    assert.deepEqual(pnpmCmds, [['add', 'minimist@1.2.8'], ['remove', 'unused-pkg'], ['install']]);
    assert.equal(JSON.parse(fs.readFileSync(path.join(pnpmDir, 'package.json'), 'utf8')).pnpm.overrides.ws, '>=7.5.10');

    const diffPnpm = buildDiffEntries([{ action: 'override', package: 'got', targetVersion: '11.8.6' }], pnpmDir);
    assert.equal(diffPnpm.entries[0].field, 'pnpm.overrides');

    const yarnCmds = [];
    const yarnExec = new NPMExecutor(yarnDir, { commandRunner: (args) => yarnCmds.push(args) });
    const yarnOv = yarnExec.executeOverride('qs', '6.11.0');
    assert.equal(yarnOv.overrideField, 'resolutions');
    assert.deepEqual(yarnCmds, [['install']]);
    assert.equal(JSON.parse(fs.readFileSync(path.join(yarnDir, 'package.json'), 'utf8')).resolutions.qs, '>=6.11.0');

    const bunCmds = [];
    const bunExec = new NPMExecutor(bunDir, { commandRunner: (args) => bunCmds.push(args) });
    bunExec.executeUpdate('lodash', '4.17.21');
    bunExec.executeOverride('semver', '7.5.4');
    assert.deepEqual(bunCmds, [['add', 'lodash@4.17.21'], ['install']]);
    assert.equal(JSON.parse(fs.readFileSync(path.join(bunDir, 'package.json'), 'utf8')).overrides.semver, '>=7.5.4');
  } finally {
    fs.rmSync(pnpmDir, { recursive: true, force: true });
    fs.rmSync(yarnDir, { recursive: true, force: true });
    fs.rmSync(bunDir, { recursive: true, force: true });
  }
});

test('runFix on pnpm fixture snapshots pnpm-lock.yaml and rolls back cleanly on --verify failure', async () => {
  const dir = makeTempProject({
    'package.json': { name: 'pnpm-verify', version: '1.0.0', dependencies: { minimist: '^1.2.5' } },
    'pnpm-lock.yaml': 'lockfileVersion: 9.0\nimporters: {}\n'
  });
  let rolledBackWithLock = false;
  const fakeExecutor = {
    async executeActions(actions) {
      fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\nimporters: { modified: true }\n');
      this._results.successful = actions.map(a => ({ success: true, action: a.action, package: a.package }));
    },
    _results: { successful: [], failed: [], skipped: [] },
    getResults() { return this._results; }
  };

  try {
    const out = await runFix({
      projectPath: dir,
      skipConfirm: true,
      verify: true,
      executorOverride: fakeExecutor,
      analyzeOverride: async () => ({
        healthScore: 6.5,
        issues: [{ id: 'vuln:minimist', name: 'minimist', version: '1.2.5', type: 'security', severity: 'HIGH', confidence: 'high', safeFix: true, fix: 'Update to 1.2.8', metadata: {} }]
      }),
      verifyRunner: async () => ({ passed: false, code: 1 }),
      rollbackInstallRunner: async () => { rolledBackWithLock = true; }
    });
    assert.equal(out.verified, false);
    assert.equal(out.rolledBack, true);
    assert.equal(rolledBackWithLock, true);
    assert.equal(fs.readFileSync(path.join(dir, 'pnpm-lock.yaml'), 'utf8'), 'lockfileVersion: 9.0\nimporters: {}\n');
  } finally {
    process.exitCode = 0;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('registry supply-chain signals detect maintainer transfers, tarball size jumps, and provenance', async () => {
  const nowIso = new Date().toISOString();
  const prevIso = new Date(Date.now() - 400 * 24 * 60 * 60 * 1000).toISOString();
  const rawDoc = {
    name: 'shady-pkg',
    'dist-tags': { latest: '1.2.0' },
    time: { modified: nowIso, '1.0.0': prevIso, '1.2.0': nowIso },
    versions: {
      '1.0.0': { _npmUser: { name: 'original-author' }, dist: { unpackedSize: 20000 } },
      '1.2.0': { _npmUser: { name: 'new-maintainer' }, dist: { unpackedSize: 1200000 } }
    }
  };
  const minimized = minimizePackageData(rawDoc);
  assert.equal(minimized.supplyChain.maintainerTransfer, true);
  assert.equal(minimized.supplyChain.hasProvenance, false);
  assert.equal(minimized.supplyChain.sizeJumpRatio, 60);

  const verifiedDoc = minimizePackageData({
    name: 'proven-pkg',
    'dist-tags': { latest: '2.0.0' },
    time: { modified: nowIso, '1.0.0': prevIso, '2.0.0': nowIso },
    versions: {
      '1.0.0': { _npmUser: { name: 'alice' }, dist: { unpackedSize: 10000 } },
      '2.0.0': { _npmUser: { name: 'alice' }, dist: { unpackedSize: 12000, attestations: { provenance: {} } } }
    }
  });
  assert.equal(verifiedDoc.supplyChain.hasProvenance, true);

  const signals = scanRegistrySignals(new Map([
    ['shady-pkg', minimized],
    ['proven-pkg', verifiedDoc]
  ]));
  assert.equal(signals.length, 2);
  assert.deepEqual(signals.map(s => s.type).sort(), ['maintainer-transfer', 'tarball-size-jump']);

  const origTyposquat = dynamicSecurity.checkTyposquattingRisk;
  const origAudit = dynamicSecurity.runNpmAudit;
  dynamicSecurity.checkTyposquattingRisk = async () => null;
  dynamicSecurity.runNpmAudit = async () => ({ vulnerabilities: [], summary: { total: 0 } });
  try {
    const res = await analyzeSupplyChain('/tmp', { 'shady-pkg': '^1.2.0', 'proven-pkg': '^2.0.0' }, {
      registryData: new Map([['shady-pkg', minimized], ['proven-pkg', verifiedDoc]])
    });
    assert.equal(res.summary.maintainerTransfers, 1);
    assert.equal(res.summary.sizeJumps, 1);
    assert.equal(res.summary.provenanceVerified, 1);

    const collector = createIssueCollector();
    collector.addSecurityIssues(res.warnings);
    const issues = collector.getAll();
    const scIssues = issues.filter(i => i.source === 'SupplyChain');
    assert.equal(scIssues.length, 2);
    assert.deepEqual(scIssues.map(i => i.ruleId).sort(), ['maintainer-transfer', 'tarball-size-jump']);

    let sarifJson = '';
    const origLog = console.log;
    console.log = (s) => { sarifJson += s; };
    try {
      renderSarifOutput(issues, { projectPath: '/tmp' });
    } finally {
      console.log = origLog;
    }
    const sarif = JSON.parse(sarifJson);
    const ruleIds = sarif.runs[0].tool.driver.rules.map(r => r.id);
    assert.ok(ruleIds.includes('maintainer-transfer'));
    assert.ok(ruleIds.includes('tarball-size-jump'));
  } finally {
    dynamicSecurity.checkTyposquattingRisk = origTyposquat;
    dynamicSecurity.runNpmAudit = origAudit;
  }
});

test('built-in codemods cover chalk 4->5, node-fetch 2->3, and express 4->5', () => {
  const chalkTransform = findBuiltInTransform('chalk', '4.1.2', '5.3.0');
  assert.ok(chalkTransform);
  const chalkOut = chalkTransform.transform("const chalk = require('chalk');\nconsole.log(chalk.keyword('orange')('hi'));\n");
  assert.match(chalkOut, /^import chalk from 'chalk';/);
  assert.match(chalkOut, /chalk\.hex\('#FFA500'\)/);

  const fetchTransform = findBuiltInTransform('node-fetch', '2.7.0', '3.3.2');
  assert.ok(fetchTransform);
  const fetchOut = fetchTransform.transform("const fetch = require('node-fetch');\nconst nf = require('node-fetch');\nfetch('/api');\n");
  assert.equal(fetchOut.includes("require('node-fetch')"), false);
  assert.match(fetchOut, /const nf = globalThis\.fetch;/);

  const expressTransform = findBuiltInTransform('express', '4.19.2', '5.0.0');
  assert.ok(expressTransform);
  const expressOut = expressTransform.transform("app.del('/x', (req, res) => { res.redirect('back'); res.sendfile('a'); });");
  assert.match(expressOut, /app\.delete\('/);
  assert.match(expressOut, /res\.redirect\(req\.get\('Referrer'\) \|\| '\/'\)/);
  assert.match(expressOut, /res\.sendFile\('a'\)/);
});

test('enrichIssuesWithGraphContext tags build-tool devDependencies as build-only', () => {
  const graph = {
    incomplete: false,
    nodes: new Map([
      ['vite@5.4.0', { id: 'vite@5.4.0', name: 'vite', version: '5.4.0', direct: true, dev: true, optional: false }],
      ['rollup@4.0.0', { id: 'rollup@4.0.0', name: 'rollup', version: '4.0.0', direct: false, dev: true, optional: false }],
      ['jest@29.7.0', { id: 'jest@29.7.0', name: 'jest', version: '29.7.0', direct: true, dev: true, optional: false }],
      ['express@4.21.0', { id: 'express@4.21.0', name: 'express', version: '4.21.0', direct: true, dev: false, optional: false }]
    ]),
    edges: [
      ['root', 'vite@5.4.0'],
      ['vite@5.4.0', 'rollup@4.0.0'],
      ['root', 'express@4.21.0']
    ]
  };
  const issues = [
    { id: 'v1', name: 'rollup', version: '4.0.0', type: 'security', metadata: {} },
    { id: 'v2', name: 'vite', version: '5.4.0', type: 'outdated', metadata: {} },
    { id: 'v3', name: 'express', version: '4.21.0', type: 'outdated', metadata: {} }
  ];
  enrichIssuesWithGraphContext(issues, { graph, packageJson: { dependencies: { express: '^4.21.0' }, devDependencies: { vite: '^5.4.0' } } });
  assert.equal(issues[0].metadata.scope, 'build-only');
  assert.equal(issues[0].metadata.buildOnly, true);
  assert.equal(issues[0].metadata.devOnly, true);
  assert.equal(issues[1].metadata.scope, 'build-only');
  assert.equal(issues[2].metadata.scope, 'prod');
});

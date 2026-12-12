// test/unit/step14-edge-bugs-and-coverage.test.js
// Verifies SemverValidator prerelease/maxSatisfying fixes, DependencyClusterer
// Vite build categorization, CostTracker/snapshotManager zero/null guards, and
// expands test coverage across circuit-breaker, osv/nvd clients, dynamicQuality,
// migration.renderer, alerts, and CLI subcommands.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SemverValidator = require('../../src/shared/utils/semver-validator');
const DependencyClusterer = require('../../src/features/graph/graph.clustering');
const CircuitBreaker = require('../../src/shared/utils/circuit-breaker');
const { renderMigrationSummary } = require('../../src/features/fix/renderers/migration.renderer');
const snapshotManager = require('../../src/core/services/snapshot-manager');
const snapshotSaver = require('../../src/features/history/snapshot-saver');
const osvClient = require('../../src/features/cve/osv.client');
const nvdClient = require('../../src/features/cve/nvd.client');
const dynamicQuality = require('../../src/features/quality/dynamic-quality.service');
const registryClient = require('../../src/shared/services/registry-client');
const costTracker = require('../../src/features/ai/cost.tracker');
const aiDatabase = require('../../src/features/ai/ai.database');
const alerts = require('../../src/features/alerts');
const { getIssuesAnalyzer } = require('../../src/features/analyze/issues-analyzer.service');

const BIN = path.resolve(__dirname, '../../bin/devcompass.js');

function captureConsole(fn) {
  const logs = [];
  const orig = console.log;
  console.log = (...args) => logs.push(args.join(' '));
  try {
    fn();
  } finally {
    console.log = orig;
  }
  return logs.join('\n');
}

test('SemverValidator preserves prerelease tags in isPrerelease() and maxSatisfying()', () => {
  assert.equal(SemverValidator.isPrerelease('2.0.0-alpha.1'), true);
  assert.equal(SemverValidator.isPrerelease('1.2.3-beta.0'), true);
  assert.equal(SemverValidator.isPrerelease('1.2.3'), false);
  assert.equal(SemverValidator.isPrerelease(null), false);

  assert.equal(SemverValidator.isValid('>=1.2.3'), true);
  assert.equal(SemverValidator.clean('>=1.2.3'), '1.2.3');
  assert.equal(SemverValidator.clean(null), null);
  assert.equal(SemverValidator.compare('2.0.0', '1.0.0'), 1);
  assert.equal(SemverValidator.compare('invalid', '1.0.0'), 0);
  assert.equal(SemverValidator.satisfies('1.5.0', '^1.0.0'), true);
  assert.equal(SemverValidator.satisfies('bad', '[[invalid'), false);
  assert.equal(SemverValidator.satisfies('1.0.0', '[[invalid'), false);
  assert.equal(SemverValidator.getUpdateType('2.0.0', '1.0.0'), 'latest');
  assert.equal(SemverValidator.getUpdateType('0.21.1', '0.28.0'), 'major');
  assert.equal(SemverValidator.getUpdateType('1.0.0', '1.2.0'), 'minor');
  assert.equal(SemverValidator.getUpdateType('1.0.0', '1.0.1'), 'patch');
  assert.equal(SemverValidator.getUpdateType(null, '1.0.0'), 'unknown');

  assert.equal(
    SemverValidator.maxSatisfying(['1.0.0', '2.0.0-alpha.1', '2.0.0-alpha.3'], '>=2.0.0-alpha.0 <2.0.0')?.version,
    '2.0.0-alpha.3'
  );
  assert.equal(SemverValidator.maxSatisfying('not-array', '^1.0.0'), null);
  assert.equal(SemverValidator.maxSatisfying(['bad'], '^1.0.0'), null);
});

test('DependencyClusterer clusters ecosystem (with vite in build), health, depth, category, and links', () => {
  const nodes = [
    { id: 'react@18.3.1', x: 10, y: 20, isVulnerable: true },
    { id: 'vite@5.4.0', x: 30, y: 40, isOutdated: true },
    { id: 'lodash@4.17.21', x: 50, y: 60 },
    { id: 'my-cli-tool@1.0.0', x: 70, y: 80, isDeprecated: true },
    { id: 'custom-misc@1.0.0', x: 0, y: 0 }
  ];
  const links = [
    { source: 'react@18.3.1', target: 'vite@5.4.0' },
    { source: 'react@18.3.1', target: 'lodash@4.17.21' },
    { source: 'vite@5.4.0', target: 'my-cli-tool@1.0.0' }
  ];

  const clusterer = new DependencyClusterer(nodes, links);

  const eco = clusterer.clusterBy('ecosystem');
  const buildCluster = eco.find(c => c.id === 'build');
  const vueCluster = eco.find(c => c.id === 'vue');
  assert.ok(buildCluster?.nodes.some(n => n.id === 'vite@5.4.0'), 'vite must belong to Build & Bundle, not Vue');
  assert.equal(vueCluster, undefined);

  const health = clusterer.clusterBy('health');
  assert.equal(health.find(c => c.id === 'critical').nodes.length, 2);
  assert.equal(health.find(c => c.id === 'warning').nodes.length, 1);
  assert.equal(health.find(c => c.id === 'healthy').nodes.length, 2);

  const depth = clusterer.clusterBy('depth');
  assert.ok(depth.find(c => c.id === 'depth-0'));
  assert.ok(depth.find(c => c.id === 'depth-1'));
  assert.ok(depth.find(c => c.id === 'depth-2'));

  const category = clusterer.clusterBy('category');
  assert.ok(category.find(c => c.id === 'cli'));
  assert.ok(category.find(c => c.id === 'other'));

  const cNodes = clusterer.createClusterNodes(eco);
  const cLinks = clusterer.createClusterLinks(eco);
  assert.equal(cNodes.length, eco.length);
  assert.ok(cLinks.length >= 2);
  assert.deepEqual(clusterer.calculateCentroid([]), { x: 0, y: 0 });
  assert.ok(clusterer.clusterBy('unknown-fallback').length > 0);
});

test('CircuitBreaker handles CLOSED -> OPEN -> HALF_OPEN -> CLOSED transitions and reset()', () => {
  const origNow = Date.now;
  let fakeNow = 1000;
  Date.now = () => fakeNow;

  try {
    const cb = new CircuitBreaker(2, 500);
    assert.equal(cb.getState(), 'CLOSED');
    assert.equal(cb.isOpen(), false);

    cb.recordFailure();
    assert.equal(cb.getState(), 'CLOSED');
    cb.recordFailure();
    assert.equal(cb.getState(), 'OPEN');
    assert.equal(cb.isOpen(), true);

    fakeNow += 600;
    assert.equal(cb.getState(), 'HALF_OPEN');
    cb.state = 'OPEN';
    assert.equal(cb.isOpen(), false);
    assert.equal(cb.state, 'HALF_OPEN');

    cb.recordSuccess();
    assert.equal(cb.getState(), 'CLOSED');
    assert.equal(cb.consecutiveFailures, 0);

    cb.recordFailure();
    cb.recordFailure();
    cb.reset();
    assert.equal(cb.getState(), 'CLOSED');
  } finally {
    Date.now = origNow;
  }
});

test('renderMigrationSummary formats rewritten, skipped, and errored files and skips empty results', () => {
  const emptyOut = captureConsole(() => renderMigrationSummary({ migrated: [], skipped: [], errors: [] }, '/proj', 's1'));
  assert.equal(emptyOut, '');

  const out = captureConsole(() => renderMigrationSummary({
    migrated: [
      { file: '/proj/a.js', package: 'uuid', via: 'built-in' },
      { file: '/proj/b.js', package: 'got', via: 'ai' }
    ],
    skipped: [{ file: '/proj/c.js', package: 'chalk', reason: 'Manual check' }],
    errors: [{ file: '/proj/d.js', package: 'express', error: 'Syntax error' }]
  }, '/proj', 'sess-123'));

  assert.match(out, /Rewritten \(2\)/);
  assert.match(out, /built-in codemod/);
  assert.match(out, /AI provider/);
  assert.match(out, /Needs manual review \(1\)/);
  assert.match(out, /Errors \(1\)/);
  assert.match(out, /sess-123/);
});

test('snapshotManager.saveSnapshot handles empty input, preserves explicit healthScore 0, and catches DB errors', async () => {
  assert.deepEqual(await snapshotManager.saveSnapshot(null), { success: false, error: 'No data to save' });

  const origSave = snapshotSaver.saveSnapshot;
  let capturedAnalysis = null;
  snapshotSaver.saveSnapshot = (analysisData) => {
    capturedAnalysis = analysisData;
    return { snapshotId: 42, duration: '3ms' };
  };

  try {
    const res = await snapshotManager.saveSnapshot({
      healthScore: 0,
      issues: [{ id: 'v1', name: 'lodash', version: '4.17.15', type: 'security', severity: 'CRITICAL', score: 9.5, message: 'Prototype pollution' }],
      metadata: { projectName: 'demo', projectPath: '/tmp/demo' }
    });
    assert.deepEqual(res, { success: true, snapshotId: 42, duration: '3ms' });
    assert.equal(capturedAnalysis.healthScore, 0);

    snapshotSaver.saveSnapshot = () => { throw new Error('disk full'); };
    const errRes = await snapshotManager.saveSnapshot({ issues: [], metadata: {} });
    assert.equal(errRes.success, false);
    assert.equal(errRes.error, 'disk full');
  } finally {
    snapshotSaver.saveSnapshot = origSave;
  }
});

test('osvClient computes CVSS v3.1 Scope U and C vectors, skips CVSS v4, and handles chunk errors', async () => {
  const scoreU = osvClient.extractCVSSScore({
    severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H' }]
  });
  assert.equal(scoreU, 9.8);

  const scoreC = osvClient.extractCVSSScore({
    severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N' }]
  });
  assert.equal(scoreC, 6.1);

  assert.equal(osvClient.extractCVSSScore({ severity: [{ type: 'CVSS_V4', score: 'CVSS:4.0/AV:N' }] }), null);
  assert.equal(osvClient.extractCVSSScore({ severity: [{ type: 'CVSS_V3', score: '7.5' }] }), 7.5);

  const parsed = osvClient.parseVulnerability({
    id: 'GHSA-test',
    details: 'Line one summary\nLine two',
    affected: [{ database_specific: { severity: 'MODERATE' }, ranges: [{ events: [{ fixed: '1.2.3' }] }] }]
  });
  assert.equal(parsed.summary, 'Line one summary');
  assert.equal(parsed.severity, 'MEDIUM');
  assert.deepEqual(parsed.fixedVersions, ['1.2.3']);

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/querybatch')) throw new Error('batch down');
    return {
      ok: true,
      status: 200,
      headers: new Map(),
      text: async () => JSON.stringify({ vulns: [{ id: 'GHSA-1', summary: 'One' }] })
    };
  };
  try {
    const q = await osvClient.queryPackage('lodash', '4.17.15');
    assert.equal(q.vulnerabilities.length, 1);

    const emptyBatch = await osvClient.batchQuery([]);
    assert.deepEqual(emptyBatch, []);

    const errBatch = await osvClient.batchQuery([{ name: 'a', version: '1.0.0' }]);
    assert.equal(errBatch[0].error, 'batch down');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('nvdClient parses CVE metrics, retries on 429, and enriches CVEs while respecting circuit breaker', async () => {
  nvdClient.circuitBreaker.reset();
  nvdClient.clearKeyCache();
  const prevKey = process.env.NVD_API_KEY;
  process.env.NVD_API_KEY = 'test-nvd-key';

  const origFetch = globalThis.fetch;
  let attempts = 0;
  globalThis.fetch = async () => {
    attempts++;
    if (attempts === 1) {
      return { ok: false, status: 429, statusText: 'Rate limit', headers: new Map(), text: async () => '{}' };
    }
    return {
      ok: true,
      status: 200,
      headers: new Map(),
      text: async () => JSON.stringify({
        vulnerabilities: [{
          cve: {
            id: 'CVE-2024-0001',
            descriptions: [{ value: 'NVD detail' }],
            metrics: { cvssMetricV31: [{ cvssData: { baseScore: 8.8, vectorString: 'CVSS:3.1/...', baseSeverity: 'HIGH' } }] }
          }
        }]
      })
    };
  };

  try {
    const enriched = await nvdClient.enrichWithNVD([
      { id: 'CVE-2024-0001', cvssScore: null, severity: 'MEDIUM' },
      { id: 'GHSA-no-cve', severity: 'LOW' }
    ]);
    assert.equal(enriched[0].enrichedBy, 'NVD');
    assert.equal(enriched[0].cvssScore, 8.8);
    assert.equal(enriched[1].id, 'GHSA-no-cve');
    assert.ok(attempts >= 2);
  } finally {
    globalThis.fetch = origFetch;
    nvdClient.circuitBreaker.reset();
    if (prevKey === undefined) delete process.env.NVD_API_KEY;
    else process.env.NVD_API_KEY = prevKey;
  }
});

test('dynamicQuality classifies healthy/stale/abandoned/deprecated packages and handles analyzePackage', async () => {
  const now = Date.now();
  const staleIso = new Date(now - 26 * 30 * 24 * 60 * 60 * 1000).toISOString();
  const abandonedIso = new Date(now - 40 * 30 * 24 * 60 * 60 * 1000).toISOString();

  assert.equal(dynamicQuality.analyzePackageData({ name: 'ok', version: '1.0.0', time: { '1.0.0': new Date().toISOString() } }).status, 'healthy');
  assert.equal(dynamicQuality.analyzePackageData({ name: 'old', version: '1.0.0', time: { modified: staleIso } }).status, 'stale');
  assert.equal(dynamicQuality.analyzePackageData({ name: 'dead', version: '1.0.0', time: { modified: abandonedIso } }).status, 'abandoned');
  assert.equal(dynamicQuality.analyzePackageData({ name: 'dep', version: '1.0.0', deprecated: 'Use new-pkg', time: {} }).status, 'deprecated');
  assert.equal(dynamicQuality.getAlternative('definitely-not-in-alternatives-json'), null);

  const origFetchPkg = registryClient.fetchPackage;
  registryClient.fetchPackage = async () => ({ name: 'moment', version: '2.30.1', deprecated: 'Legacy', time: {} });
  try {
    const res = await dynamicQuality.analyzePackage('moment', '2.30.1');
    assert.equal(res.status, 'deprecated');
  } finally {
    registryClient.fetchPackage = origFetchPkg;
  }
});

test('costTracker tracks 3-arg and 5-arg usage and guards null total_cost in formatStats', () => {
  const origTrack = aiDatabase.trackUsage;
  const origStats = aiDatabase.getUsageStats;
  const recorded = [];
  aiDatabase.trackUsage = (id, tokens, cost) => recorded.push({ id, tokens, cost });
  aiDatabase.getUsageStats = () => [
    { provider_id: 1, request_count: 2, total_tokens: 300, total_cost: null },
    { provider_id: 2, request_count: 1, total_tokens: 100, total_cost: 0.25 }
  ];

  try {
    assert.equal(costTracker.trackUsage(1, 500, 0.12), 0.12);
    assert.equal(costTracker.trackUsage(2, 'conv', 100, 50, 0.03), 0.03);
    assert.equal(recorded[0].tokens, 500);
    assert.equal(recorded[1].tokens, 150);

    const formatted = costTracker.formatStats(costTracker.getCurrentMonthStats(), [{ id: 1, provider: 'openai', model: 'gpt-4o-mini' }]);
    assert.equal(formatted[0].cost, '0.0000');
    assert.equal(formatted[1].provider, 'Unknown');
    assert.equal(costTracker.getTotalCostThisMonth(), 0.25);
  } finally {
    aiDatabase.trackUsage = origTrack;
    aiDatabase.getUsageStats = origStats;
  }
});

test('alerts module categorizes issues, propagates incomplete failures, and summarizes counts', async () => {
  assert.deepEqual(alerts.getAlertsSummary(null), { critical: 0, high: 0, medium: 0, low: 0, total: 0 });

  const analyzer = getIssuesAnalyzer();
  const origBatch = analyzer.getBatchIssues;
  analyzer.getBatchIssues = async () => {
    const map = new Map([
      ['pkg-a', [
        { title: 'Package deprecated: old', severity: 'high', source: 'npm registry' },
        { title: 'Package may be unmaintained', severity: 'low', source: 'npm registry' },
        { title: 'Breaking release notes', severity: 'moderate', source: 'Release' },
        { title: 'Advisory', severity: 'critical', source: 'npm advisory 1' }
      ]]
    ]);
    map.failedPackages = ['pkg-fail'];
    return map;
  };

  try {
    const res = await alerts.fetchDynamicAlerts(new Map([['pkg-a', '1.0.0'], ['pkg-fail', '1.0.0']]), '/tmp');
    assert.equal(res.incomplete, true);
    assert.match(res.incompleteReason, /pkg-fail/);
    assert.deepEqual(res.map(a => a.type), ['deprecation', 'maintenance', 'breaking-change', 'vulnerability']);
    assert.deepEqual(alerts.getAlertsSummary(res), { critical: 1, high: 1, medium: 1, low: 1, total: 4 });
  } finally {
    analyzer.getBatchIssues = origBatch;
  }
});

test('CLI baseline show and invalid actions behave cleanly offline', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-baseline-cli-'));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-baseline-home-'));
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'bl-proj', version: '1.0.0' }));

    const noBaseline = spawnSync(process.execPath, [BIN, 'baseline', 'show', '-p', dir], {
      env: { ...process.env, HOME: homeDir, FORCE_COLOR: '0', NO_COLOR: '1' },
      encoding: 'utf8'
    });
    assert.equal(noBaseline.status, 0);
    assert.match(noBaseline.stdout, /No baseline yet/i);

    const invalid = spawnSync(process.execPath, [BIN, 'baseline', 'bogus', '-p', dir], {
      env: { ...process.env, HOME: homeDir, FORCE_COLOR: '0', NO_COLOR: '1' },
      encoding: 'utf8'
    });
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /Unknown baseline action/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

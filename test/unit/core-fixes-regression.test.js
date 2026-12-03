// test/unit/core-fixes-regression.test.js
// Regression tests for policy-gate edge cases, partial OSV chunk failures,
// multi-version CVE isolation, 0.x outdated classification, and SPDX license parsing.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { evaluatePolicy, EXIT_CODES } = require('../../src/core/services/policy-gate');
const { createIssueCollector } = require('../../src/core/services/issue-collector');
const { collectCVEData } = require('../../src/features/analyze/collectors/cve.collector');
const { collectLicenseData } = require('../../src/features/analyze/collectors/license.collector');
const dynamicLicense = require('../../src/features/quality/dynamic-license.service');
const registryClient = require('../../src/shared/services/registry-client');
const osvClient = require('../../src/features/cve/osv.client');
const cacheManager = require('../../src/features/cve/cache.manager');
const vulnerabilityChecker = require('../../src/features/cve/vulnerability-checker');
const { ConsoleFormatter } = require('../../src/core/formatters/console-formatter');
const { HealthCalculator } = require('../../src/core/services/health-calculator');

test('evaluatePolicy honors --fail-on-incomplete even without --fail-on or --fail-on-license', () => {
  const result = evaluatePolicy([], { incomplete: true, failOnIncomplete: true });
  assert.equal(result.exitCode, EXIT_CODES.INCOMPLETE);
});

test('evaluatePolicy --only-direct uses directPackageIds so nested copies of a direct dep name are excluded', () => {
  const issues = [
    { name: 'qs', version: '6.5.2', type: 'security', severity: 'CRITICAL', metadata: {} },
    { name: 'qs', version: '6.11.0', type: 'outdated', severity: 'LOW', metadata: {} }
  ];
  const result = evaluatePolicy(issues, {
    failOn: 'high',
    onlyDirect: true,
    directDependencies: new Set(['qs']),
    directPackageIds: new Set(['qs@6.11.0'])
  });
  assert.equal(result.exitCode, EXIT_CODES.PASS);
  assert.equal(result.matched.length, 0);
});

test('partial OSV chunk failure flags incomplete: true while keeping findings from healthy chunks', async () => {
  const original = osvClient.batchQuery;
  osvClient.batchQuery = async () => [
    {
      package: 'devcompass-partial-a',
      version: '1.0.0',
      vulnerabilities: [{ id: 'GHSA-1111-1111-1111', severity: 'high', summary: 'Found vuln' }]
    },
    {
      package: 'devcompass-partial-b',
      version: '1.0.0',
      vulnerabilities: [],
      error: 'ETIMEDOUT'
    }
  ];

  try {
    const result = await vulnerabilityChecker.checkProject('/fake', {
      dependencies: { 'devcompass-partial-a': '1.0.0', 'devcompass-partial-b': '1.0.0' }
    });
    assert.equal(result.incomplete, true);
    assert.equal(result.vulnerabilities.length, 1);
    assert.equal(result.vulnerabilities[0].package, 'devcompass-partial-a');
  } finally {
    osvClient.batchQuery = original;
    cacheManager.delete('devcompass-partial-a', '1.0.0');
  }
});

test('osvClient.batchQuery hydrates unique advisory IDs once across multiple chunks', async () => {
  const origFetch = globalThis.fetch;
  const hydratedIds = [];

  globalThis.fetch = async (url, init = {}) => {
    if (String(url).includes('/querybatch')) {
      const body = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          results: body.queries.map((_, idx) => (idx === 0 ? { vulns: [{ id: 'GHSA-shared-1111' }] } : {}))
        })
      };
    }
    const id = decodeURIComponent(String(url).split('/').pop());
    hydratedIds.push(id);
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ id, summary: 'Shared advisory', severity: [] })
    };
  };

  try {
    const packages = Array.from({ length: 250 }, (_, i) => ({ name: `chunk-pkg-${i}`, version: '1.0.0' }));
    await osvClient.batchQuery(packages);
    assert.deepEqual(hydratedIds, ['GHSA-shared-1111']);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('multi-version packages survive cve.collector and IssueCollector without collapsing into one version', async () => {
  const original = vulnerabilityChecker.checkProject;
  vulnerabilityChecker.checkProject = async () => ({
    vulnerabilities: [
      { package: 'qs', version: '6.5.2', id: 'GHSA-old', severity: 'critical', source: 'OSV' },
      { package: 'qs', version: '6.10.0', id: 'GHSA-new', severity: 'low', source: 'OSV' }
    ]
  });

  try {
    const cveData = await collectCVEData('/fake', { dependencies: { qs: '6.10.0' } });
    assert.equal(cveData.length, 2);

    const collector = createIssueCollector();
    collector.addCVEIssues(cveData);
    const qsIssues = collector.getAll().filter(i => i.name === 'qs').sort((a, b) => a.version.localeCompare(b.version));
    assert.equal(qsIssues.length, 2);
    assert.equal(qsIssues[0].version, '6.10.0');
    assert.equal(qsIssues[1].version, '6.5.2');
    assert.equal(qsIssues[1].severity, 'CRITICAL');
  } finally {
    vulnerabilityChecker.checkProject = original;
  }
});

test('IssueCollector classifies 0.x minor bump as MEDIUM major-equivalent outdated issue', () => {
  const collector = createIssueCollector();
  collector.addOutdatedIssues([{ name: 'axios', current: '0.21.1', latest: '0.28.0', updateType: 'major' }]);
  const [issue] = collector.getAll();
  assert.equal(issue.severity, 'MEDIUM');
  assert.match(issue.risk, /0\.21\.1.*0\.28\.0/);
});

test('dynamic-license accurately evaluates OR vs AND SPDX expressions and object licenses', () => {
  assert.equal(dynamicLicense.getLicenseRisk('(MIT OR GPL-3.0)'), 'low');
  assert.equal(dynamicLicense.getLicenseRisk('(MIT AND GPL-3.0)'), 'high');
  assert.equal(dynamicLicense.getLicenseRisk({ type: 'AGPL-3.0' }), 'critical');
  assert.equal(dynamicLicense.isCommercialCompatible('(MIT OR GPL-3.0)'), true);
  assert.equal(dynamicLicense.isCommercialCompatible('(MIT AND GPL-3.0)'), false);
});

test('license.collector uses local node_modules license without network and flags incomplete on registry failure', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-lic-local-'));
  const origFetchBatch = registryClient.fetchBatch;
  let fetched = [];
  registryClient.fetchBatch = async (names) => {
    fetched = names;
    return new Map();
  };

  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
      name: 'lic-test',
      dependencies: { 'local-gpl': '1.0.0', 'missing-pkg': '1.0.0' }
    }));
    fs.mkdirSync(path.join(dir, 'node_modules/local-gpl'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'node_modules/local-gpl/package.json'), JSON.stringify({
      name: 'local-gpl',
      version: '1.0.0',
      license: 'GPL-3.0'
    }));

    const issues = await collectLicenseData(dir);
    assert.deepEqual(fetched, ['missing-pkg']);
    assert.equal(issues.length, 1);
    assert.equal(issues[0].package, 'local-gpl');
    assert.equal(issues[0].license, 'GPL-3.0');
    assert.equal(issues.incomplete, true);
  } finally {
    registryClient.fetchBatch = origFetchBatch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ConsoleFormatter delegates health labels and colors to HealthCalculator', () => {
  for (const score of [9.5, 7.5, 5.5, 3.5, 1.5]) {
    assert.equal(ConsoleFormatter.getHealthLabel(score), HealthCalculator.getHealthLabel(score));
    assert.equal(ConsoleFormatter.getHealthColor(score), HealthCalculator.getHealthColor(score));
  }
});

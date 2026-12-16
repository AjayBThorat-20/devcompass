// test/unit/review-fixes-regression.test.js
// Regression tests verifying fixes across registry metadata, quality collector,
// GraphExporter & dashboard scripts, AI chat lifecycle, CVE/KEV/IssueCollector,
// SPDX/CycloneDX/SARIF renderers, supply-chain heuristics, CLI commands, and
// fix planner/migrations.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { PassThrough } = require('node:stream');
const { spawnSync } = require('node:child_process');

const testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-review-reg-home-'));
process.env.DEVCOMPASS_HOME = testHome;
process.env.HOME = testHome;
process.env.USERPROFILE = testHome;

const { test, after } = require('node:test');
const assert = require('node:assert/strict');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'devcompass.js');

const registryClient = require('../../src/shared/services/registry-client');
const dynamicQuality = require('../../src/features/quality/dynamic-quality.service');
const { collectQualityData } = require('../../src/features/analyze/collectors/quality.collector');
const GraphExporter = require('../../src/features/graph/graph.exporter');
const aiCommand = require('../../src/features/ai/ai.command');
const tokenManager = require('../../src/features/ai/token.manager');
const conversationManager = require('../../src/features/ai/conversation.manager');
const aiDatabase = require('../../src/features/ai/ai.database');
const osvClient = require('../../src/features/cve/osv.client');
const exploitRisk = require('../../src/features/cve/exploit-risk.service');
const vulnerabilityChecker = require('../../src/features/cve/vulnerability-checker');
const cveDatabase = require('../../src/features/cve/database');
const { createIssueCollector } = require('../../src/core/services/issue-collector');
const { buildSpdxBom } = require('../../src/features/analyze/renderers/spdx.renderer');
const { buildCycloneDxBom } = require('../../src/features/analyze/renderers/cyclonedx.renderer');
const { renderSarifOutput } = require('../../src/features/analyze/renderers/sarif.renderer');
const { scanRegistrySignals } = require('../../src/features/security/script-scanner');
const { parsePnpmLock, parseBunLock, parseYarnLock } = require('../../src/core/graph/lockfiles');
const historyDatabase = require('../../src/features/history/history.database');
const timelineCommand = require('../../src/features/history/timeline.command');
const { runVerificationCommand } = require('../../src/features/fix');
const { selectActions } = require('../../src/features/fix/planners/fix.planner');
const { findBuiltInTransform } = require('../../src/features/fix/migrations/registry');
const { buildUsageRegex } = require('../../src/features/fix/migrations/usage-scanner');
const { migrateSyntax } = require('../../src/features/fix/services/syntax-migrator.service');

after(() => {
  try { aiDatabase.close(); } catch { /* ignore */ }
  try { cveDatabase.close(); } catch { /* ignore */ }
  try { historyDatabase.close(); } catch { /* ignore */ }
  fs.rmSync(testHome, { recursive: true, force: true });
});

function captureConsole(fn) {
  const origLog = console.log;
  let out = '';
  console.log = (...args) => { out += args.join(' ') + '\n'; };
  try {
    fn();
  } finally {
    console.log = origLog;
  }
  return out;
}

test('minimizePackageData extracts versions[latest] fields, dynamicQuality prefers version timestamp, and clearCache preserves cisa-kev.json', async () => {
  const staleDate = new Date(Date.now() - 40 * 30 * 24 * 60 * 60 * 1000).toISOString();
  const recentModified = new Date().toISOString();
  const rawPackument = {
    name: 'legacy-pkg',
    'dist-tags': { latest: '1.0.0' },
    time: { modified: recentModified, '1.0.0': staleDate },
    versions: {
      '1.0.0': { license: 'MIT', deprecated: 'Use modern-pkg instead', _npmUser: { name: 'author' } }
    }
  };

  const min = registryClient.minimizePackageData(rawPackument);
  assert.equal(min.deprecated, 'Use modern-pkg instead');
  assert.equal(min.license, 'MIT');

  const withoutDeprecated = registryClient.minimizePackageData({
    name: 'old-quiet-pkg',
    'dist-tags': { latest: '1.0.0' },
    time: { modified: recentModified, '1.0.0': staleDate },
    versions: { '1.0.0': { license: 'MIT' } }
  });
  const q = dynamicQuality.analyzePackageData(withoutDeprecated, '1.0.0');
  assert.equal(q.status, 'abandoned');
  assert.ok(q.ageMonths >= 36);

  const cacheDir = path.join(testHome, 'cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(path.join(cacheDir, 'cisa-kev.json'), '["CVE-2021-44228"]');
  fs.writeFileSync(path.join(cacheDir, 'lodash.json'), '{"name":"lodash"}');
  const stats = registryClient.getCacheStats();
  assert.equal(stats.diskCount, 1);
  registryClient.clearCache();
  assert.equal(fs.existsSync(path.join(cacheDir, 'cisa-kev.json')), true, 'cisa-kev.json must survive registry cache clear');
  assert.equal(fs.existsSync(path.join(cacheDir, 'lodash.json')), false);

  const origBatch = registryClient.fetchBatch;
  registryClient.fetchBatch = async () => new Map();
  try {
    const partial = await collectQualityData('/tmp', { dependencies: { 'missing-pkg': '1.0.0' } });
    assert.equal(partial.incomplete, true);
  } finally {
    registryClient.fetchBatch = origBatch;
  }
});

test('GraphExporter preserves graph metadata and dashboard handles zero scores, root search, statsManager, empty depthCard, and pagination', () => {
  const exporter = new GraphExporter(
    { nodes: [{ id: 'root', name: 'my-app', version: '2.4.0', type: 'root', depth: 0 }], links: [], metadata: { projectName: 'my-app', version: '2.4.0' } },
    {}
  );
  assert.equal(exporter.options.projectName, 'my-app');
  assert.equal(exporter.options.projectVersion, '2.4.0');

  const elements = new Map();
  const makeEl = (id) => ({ id, textContent: '', innerHTML: '', style: {}, classList: { toggle() {}, add() {}, remove() {} }, clientWidth: 1200, clientHeight: 800, querySelector: () => makeEl(`${id}-child`) });
  const document = {
    body: { classList: { contains: () => true, remove() {}, add() {} } },
    readyState: 'complete',
    getElementById: (id) => { if (!elements.has(id)) elements.set(id, makeEl(id)); return elements.get(id); },
    querySelectorAll: () => [],
    addEventListener: () => {}
  };
  const d3Sel = () => ({
    selectAll: () => d3Sel(),
    data: () => d3Sel(),
    enter: () => d3Sel(),
    append: () => d3Sel(),
    attr: () => d3Sel(),
    style: () => d3Sel(),
    text: () => d3Sel(),
    on: () => d3Sel(),
    call: () => d3Sel(),
    classed: () => d3Sel(),
    remove: () => d3Sel(),
    node: () => ({ clientWidth: 1200, clientHeight: 800 })
  });
  const ctx = vm.createContext({
    window: null,
    document,
    console,
    d3: { select: () => d3Sel(), selectAll: () => d3Sel(), zoom: () => ({ scaleExtent: () => ({ on: () => () => {} }), transform: {} }), zoomIdentity: {}, tree: () => ({ size: () => ({ separation: () => () => {} }) }), hierarchy: (r) => ({ links: () => [], descendants: () => [], each: () => {} }), linkHorizontal: () => ({ x: () => ({ y: () => {} }) }) },
    requestAnimationFrame: (fn) => fn(),
    setTimeout,
    clearTimeout,
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} },
    Blob: class { constructor(parts) { this.parts = parts; } },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} }
  });
  ctx.window = ctx;

  for (const scriptName of ['utils.js', 'tooltip.js', 'stats.js', 'controls.js', 'layouts.js']) {
    const code = fs.readFileSync(path.join(REPO_ROOT, 'src/dashboard/scripts', scriptName), 'utf8');
    vm.runInContext(code, ctx, { filename: scriptName });
  }

  ctx.initStats();
  assert.ok(ctx.window.statsManager, 'initStats must set window.statsManager');

  const zeroNode = { id: 'bad@1.0.0', name: 'bad', version: '1.0.0', type: 'package', depth: 1, healthScore: 0 };
  const rootNode = { id: 'root', name: 'my-app', version: '2.4.0', type: 'root', depth: 0, healthScore: 10 };
  assert.equal(ctx.getHealthColor(zeroNode), 'var(--health-critical)');
  assert.equal(ctx.nodeMatchesFilters(zeroNode, { health: 'critical' }), true);
  assert.equal(ctx.nodeMatchesFilters(zeroNode, { health: 'good' }), false);
  assert.equal(ctx.nodeMatchesFilters(rootNode, { searchTerm: 'bad' }), true, 'root must stay visible when searching');
  assert.equal(ctx.calculateStats([rootNode, zeroNode]).healthy, 0);
  assert.deepEqual({ ...ctx.window.statsManager.getHealthDistribution([rootNode, zeroNode]) }, { excellent: 0, good: 0, caution: 0, warning: 0, critical: 1 });
  assert.equal(ctx.LayoutEngine.getHealthDist([zeroNode]).critical, 1);

  ctx.showTooltip({ pageX: 10, pageY: 10 }, { ...zeroNode, type: '<img src=x>' });
  assert.match(document.getElementById('tooltip').innerHTML, /0\/10/);
  assert.match(document.getElementById('tooltip').innerHTML, /&lt;img src=x&gt;/);

  const emptyDepthHtml = ctx.LayoutEngine.depthCard({});
  assert.equal(emptyDepthHtml.includes('Infinity'), false);

  let renderedCount = 0;
  ctx.LayoutEngine.tree = (_svg, nodes) => { renderedCount = nodes.length; };
  ctx.window.graphData = {
    nodes: [rootNode, ...Array.from({ length: 10 }, (_, i) => ({ id: `p${i}@1.0.0`, name: `p${i}`, depth: 1, healthScore: 8 }))],
    links: []
  };
  ctx.window.graphPagination = { currentPage: 2, pageSize: 5 };
  ctx.renderCurrentLayout();
  assert.equal(renderedCount, 5, 'renderCurrentLayout must slice nodes via window.graphPagination');
});

test('askQuestion avoids dangling user messages on error and startChat awaits loop until exit cleanly', async () => {
  const origGetProvider = tokenManager.getProvider;
  const origLog = console.log;
  const origErr = console.error;
  const origWrite = process.stdout.write;
  console.log = () => {};
  console.error = () => {};
  process.stdout.write = () => true;
  const convId = `conv-rollback-${Date.now()}`;

  try {
    tokenManager.getProvider = () => ({
      id: null,
      estimateCost: () => 0,
      sendPrompt: async () => { throw new Error('provider down'); }
    });
    await aiCommand.askQuestion('Failed turn?', REPO_ROOT, { conversationId: convId, stream: false, context: { project: { name: 'a', version: '1.0.0' }, analysis: {} } });
    assert.deepEqual(conversationManager.getMessages(convId), []);

    let seenMessages = null;
    tokenManager.getProvider = () => ({
      id: null,
      estimateCost: () => 0,
      sendPrompt: async (msgs) => {
        seenMessages = msgs;
        return { content: 'Answer 1', usage: { inputTokens: 1, outputTokens: 1 } };
      }
    });

    const input = new PassThrough();
    const output = new PassThrough();
    const chatPromise = aiCommand.startChat(REPO_ROOT, {
      input,
      output,
      stream: false,
      conversationId: convId,
      context: { project: { name: 'a', version: '1.0.0' }, analysis: {} }
    });

    await new Promise(r => setTimeout(r, 30));
    input.write('hello there\n');
    await new Promise(r => setTimeout(r, 30));
    input.write('exit\n');
    await chatPromise;

    assert.ok(seenMessages);
    assert.equal(conversationManager.getMessages(convId).length, 2);
  } finally {
    process.exitCode = undefined;
    tokenManager.getProvider = origGetProvider;
    console.log = origLog;
    console.error = origErr;
    process.stdout.write = origWrite;
  }
});

test('osvClient prefers CVSS_V3 over CVSS_V4, flags hydration truncation, preserves prereleases, and scopes KEV cache dynamically', async () => {
  const mixedScore = osvClient.computeCVSSFromVuln({
    severity: [
      { type: 'CVSS_V4', score: 'CVSS:4.0/AV:N/AC:L' },
      { type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H' }
    ]
  });
  assert.equal(mixedScore, 9.8);

  const origFetch = globalThis.fetch;
  const vulns = Array.from({ length: 305 }, (_, i) => ({ id: `GHSA-0000-${String(i).padStart(4, '0')}` }));
  globalThis.fetch = async (url) => {
    if (String(url).includes('/querybatch')) {
      return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify({ results: [{ vulns }] }) };
    }
    return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify({ id: 'GHSA', summary: 'x' }) };
  };
  try {
    const batchRes = await osvClient.batchQuery([{ name: 'huge', version: '1.0.0' }]);
    assert.equal(batchRes.hydrationTruncated, true);
    assert.equal(batchRes.totalAdvisories, 305);
    assert.equal(batchRes.hydratedAdvisories, 300);
  } finally {
    globalThis.fetch = origFetch;
  }

  const pkgList = await vulnerabilityChecker.resolvePackagesToCheck('/tmp', {}, {
    incomplete: false,
    nodes: new Map([['pre@1.0.0-beta.1', { id: 'pre@1.0.0-beta.1', name: 'pre', version: '1.0.0-beta.1' }]])
  });
  assert.equal(pkgList[0].version, '1.0.0-beta.1');

  const collector = createIssueCollector();
  collector.addQualityIssues([{ package: 'dep-zero', version: '1.0.0', status: 'deprecated', healthScore: 0 }]);
  assert.equal(collector.getAll().find(i => i.name === 'dep-zero').score, 10);
  assert.equal(collector.isSafeUpdate({ version: '1.0.0-beta.1', fixVersion: '1.0.0-beta.2' }), true);
  assert.equal(collector.isSafeUpdate({ version: '1.0.0', fixVersion: '2.0.0-alpha.1' }), false);

  collector.addSecurityIssues([{ package: 'alt-pkg', version: '1.0.0', type: 'vulnerability', severity: 'high', autoFixable: true }]);
  collector.pending.push({ name: 'alt-pkg', version: '1.0.0', type: 'security', severity: 'HIGH', fix: 'Replace with safe-alt@1.2.3', source: 'Other' });
  const mergedAlt = collector.getAll().find(i => i.name === 'alt-pkg');
  assert.equal(mergedAlt.safeFix, false);

  // KEV home switch + retry after failure + useCache: false
  const altHome = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-kev-alt-'));
  const prevDevHome = process.env.DEVCOMPASS_HOME;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    if (calls === 1) throw new Error('temporary network outage');
    return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify({ vulnerabilities: [{ cveID: 'CVE-2099-9999' }] }) };
  };
  try {
    process.env.DEVCOMPASS_HOME = altHome;
    exploitRisk.clearKevCache();
    const first = await exploitRisk.getKevSet();
    assert.equal(first.size, 0);
    const second = await exploitRisk.getKevSet();
    assert.equal(second.has('CVE-2099-9999'), true, 'failed KEV fetch must not permanently cache empty set');

    fs.rmSync(path.join(altHome, 'cache', 'cisa-kev.json'), { force: true });
    const uncached = await exploitRisk.getKevSet({ useCache: false });
    assert.equal(uncached.has('CVE-2099-9999'), true);
    assert.equal(fs.existsSync(path.join(altHome, 'cache', 'cisa-kev.json')), false);
  } finally {
    globalThis.fetch = origFetch;
    if (prevDevHome === undefined) delete process.env.DEVCOMPASS_HOME;
    else process.env.DEVCOMPASS_HOME = prevDevHome;
    fs.rmSync(altHome, { recursive: true, force: true });
  }
});

test('SPDX, CycloneDX, SARIF, SupplyChain, and Lockfile edge fixes', () => {
  const spdx = buildSpdxBom([], { projectName: 'spdx-uniq', projectVersion: '1.0.0' }, {
    graph: {
      incomplete: false,
      nodes: new Map([
        ['foo_bar@1.0.0', { id: 'foo_bar@1.0.0', name: 'foo_bar', version: '1.0.0', license: 'MIT' }],
        ['foo-bar@1.0.0', { id: 'foo-bar@1.0.0', name: 'foo-bar', version: '1.0.0', license: 'MIT' }]
      ]),
      edges: []
    }
  });
  const spdxIds = spdx.packages.map(p => p.SPDXID);
  assert.equal(new Set(spdxIds).size, spdxIds.length, 'SPDXID values must remain unique across punctuation variants');

  const bom = buildCycloneDxBom([
    { id: 'suspicious-script:evil@1.0.0', ruleId: 'suspicious-script', name: 'evil', version: '1.0.0', type: 'security', severity: 'HIGH', score: 9, source: 'ScriptScanner', message: 'script' },
    { id: 'vuln:minimist', ruleId: 'vuln', name: 'minimist', version: 'unknown', type: 'security', severity: 'HIGH', score: 7, source: 'NpmAudit', message: 'audit finding' }
  ], { projectName: 'cdx', projectVersion: '1.0.0' }, {
    packageJson: { dependencies: { minimist: '^1.2.5' } }
  });
  assert.equal(bom.vulnerabilities.length, 1);
  assert.equal(bom.vulnerabilities[0].affects[0].ref, 'pkg:npm/minimist@1.2.5');
  assert.equal(bom.vulnerabilities[0].ratings[0].method, undefined);

  const sarifDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-sarif-edge-'));
  try {
    fs.writeFileSync(path.join(sarifDir, 'package.json'), JSON.stringify({ name: 'sarif-edge', version: '1.0.0' }));
    fs.writeFileSync(path.join(sarifDir, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\npackages:\n  express-qs@6.5.2:\n    resolution: {}\n  qs@6.5.2:\n    resolution: {}\n");
    const sarif = JSON.parse(captureConsole(() => renderSarifOutput([
      { ruleId: 'vuln', name: 'qs', version: '6.5.2', type: 'security', severity: 'HIGH', message: 'bug', metadata: { direct: false } },
      { ruleId: 'vuln', name: 'qs', version: '6.7.0', type: 'security', severity: 'HIGH', message: 'bug', metadata: { direct: false } }
    ], { projectPath: sarifDir })));
    assert.equal(sarif.runs[0].results[0].locations[0].physicalLocation.region.startLine, 5);
    assert.notEqual(
      sarif.runs[0].results[0].partialFingerprints['primaryLocationLineHash/v1'],
      sarif.runs[0].results[1].partialFingerprints['primaryLocationLineHash/v1']
    );
  } finally {
    fs.rmSync(sarifDir, { recursive: true, force: true });
  }

  const invalidDateSignals = scanRegistrySignals(new Map([
    ['mystery', { version: '1.0.0', supplyChain: { maintainerTransfer: true, latestPublishedAt: 'not-a-date', latestPublisher: 'bob', hasProvenance: false } }]
  ]));
  assert.equal(invalidDateSignals.length, 0);

  const recentSignals = scanRegistrySignals(new Map([
    ['team-pkg', { version: '1.0.0', supplyChain: { maintainerTransfer: true, latestPublishedAt: new Date().toISOString(), latestPublisher: 'bob', hasProvenance: false } }]
  ]));
  assert.equal(recentSignals[0].severity, 'medium');

  const pnpmG = parsePnpmLock([
    "lockfileVersion: '9.0'",
    'importers:',
    '  .:',
    '    dependencies:',
    '      sharp: 0.33.0',
    'packages:',
    '  sharp@0.33.0:',
    '    requiresBuild: true'
  ].join('\n'));
  const sharpNode = pnpmG.nodes.get('sharp@0.33.0');
  assert.equal(sharpNode.hasInstallScript, true);
  assert.ok(sharpNode.paths.some(p => p.includes('.pnpm/sharp@0.33.0')));

  const bunG = parseBunLock(JSON.stringify({
    lockfileVersion: 1,
    packages: {
      esbuild: ['esbuild@0.20.0', '', {}]
    }
  }), { dependencies: { esbuild: '^0.20.0' } });
  assert.deepEqual(bunG.nodes.get('esbuild@0.20.0').paths, ['node_modules/esbuild']);

  const yarnG = parseYarnLock('"ms@^2.1.0":\n  version "2.1.3"\n', { dependencies: { ms: '^2.1.0' } });
  assert.deepEqual(yarnG.nodes.get('ms@2.1.3').paths, ['node_modules/ms']);
});

test('CLI --verbose fallback, timeline --output opt-in, 0-byte history.db init, fix planner/verification/codemod fixes', async () => {
  // 1. CLI --verbose alone runs default analyze
  const projDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-cli-verbose-'));
  try {
    fs.writeFileSync(path.join(projDir, 'package.json'), JSON.stringify({ name: 'verbose-proj', version: '1.0.0' }));
    const res = spawnSync(process.execPath, [BIN_PATH, '--verbose'], {
      cwd: projDir,
      env: { ...process.env, HOME: testHome, DEVCOMPASS_HOME: testHome },
      encoding: 'utf8'
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /verbose-proj/);
  } finally {
    fs.rmSync(projDir, { recursive: true, force: true });
  }

  // 2. timeline without --output/--open does not write devcompass-timeline.html
  const prevCwd = process.cwd();
  const tlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-tl-cwd-'));
  const prevExitCode = process.exitCode;
  try {
    process.chdir(tlDir);
    await timelineCommand({ days: 30, project: '__nonexistent__' });
    assert.equal(fs.existsSync(path.join(tlDir, 'devcompass-timeline.html')), false);
  } finally {
    process.exitCode = prevExitCode;
    process.chdir(prevCwd);
    fs.rmSync(tlDir, { recursive: true, force: true });
  }

  // 3. 0-byte history.db initializes schema cleanly
  const zeroDbHome = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-zero-db-'));
  const prevHome = process.env.DEVCOMPASS_HOME;
  try {
    historyDatabase.close();
    fs.writeFileSync(path.join(zeroDbHome, 'history.db'), '');
    process.env.DEVCOMPASS_HOME = zeroDbHome;
    const db = historyDatabase.connect();
    const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='snapshots'").get();
    assert.equal(row?.name, 'snapshots');
  } finally {
    historyDatabase.close();
    if (prevHome === undefined) delete process.env.DEVCOMPASS_HOME;
    else process.env.DEVCOMPASS_HOME = prevHome;
    fs.rmSync(zeroDbHome, { recursive: true, force: true });
  }

  // 4. collapseUpdates handles currVer === null
  const chosen = selectActions({
    safe: [
      { id: '1', action: 'update', package: 'foo', targetVersion: null, riskLevel: 'safe' },
      { id: '2', action: 'update', package: 'foo', targetVersion: '1.2.3', riskLevel: 'safe' }
    ],
    moderate: [],
    risky: []
  }, 'safe');
  assert.equal(chosen.length, 1);
  assert.equal(chosen[0].targetVersion, '1.2.3');

  // 5. runVerificationCommand handles env-var prefixes cleanly
  const verDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-ver-env-'));
  try {
    const out = runVerificationCommand(verDir, `FOO_VERIFY=ok ${JSON.stringify(process.execPath)} -e "process.exit(process.env.FOO_VERIFY === 'ok' ? 0 : 1)"`);
    assert.equal(out.passed, true);
  } finally {
    fs.rmSync(verDir, { recursive: true, force: true });
  }

  // 6. usage-scanner detects side-effect/dynamic imports and chalk codemod respects CommonJS projects
  assert.equal(buildUsageRegex('pkg').test("import 'pkg';"), true);
  assert.equal(buildUsageRegex('pkg').test("const m = await import('pkg');"), true);

  const chalkTransform = findBuiltInTransform('chalk', '4.1.2', '5.3.0');
  assert.equal(
    chalkTransform.transform("const chalk = require('chalk');\nchalk.red('x');\n", { filePath: '/proj/app.js', isEsmPackage: false }),
    null
  );

  const cjsProj = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-cjs-chalk-'));
  try {
    fs.writeFileSync(path.join(cjsProj, 'package.json'), JSON.stringify({ name: 'cjs-proj', version: '1.0.0' }));
    fs.writeFileSync(path.join(cjsProj, 'index.js'), "const chalk = require('chalk');\nconsole.log(chalk.red('hi'));\n");
    const mig = await migrateSyntax([{ action: 'update', package: 'chalk', currentVersion: '4.1.2', targetVersion: '5.3.0' }], {
      projectPath: cjsProj,
      session: { snapshotFile() {} },
      getAIProvider: () => null
    });
    assert.equal(mig.migrated.length, 0);
    assert.equal(mig.skipped.length, 1);
    assert.match(fs.readFileSync(path.join(cjsProj, 'index.js'), 'utf8'), /require\('chalk'\)/);
  } finally {
    fs.rmSync(cjsProj, { recursive: true, force: true });
  }
});

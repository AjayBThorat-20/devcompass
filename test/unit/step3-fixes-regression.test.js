// test/unit/step3-fixes-regression.test.js
// Regression tests for Step 3 fixes across graph, history, fix, and clean features.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const GraphGenerator = require('../../src/features/graph/graph.generator');
const GraphExporter = require('../../src/features/graph/graph.exporter');
const DateParser = require('../../src/shared/utils/date-parser');
const timelineGenerator = require('../../src/features/history/timeline-generator');
const timelineCommand = require('../../src/features/history/timeline.command');
const snapshotLoader = require('../../src/features/history/snapshot-loader');
const snapshotComparator = require('../../src/features/history/snapshot-comparator');
const { FixSessionManager, restoreSession } = require('../../src/features/fix/services/fix-session.service');
const { isMajorBump } = require('../../src/features/fix/services/syntax-migrator.service');
const { FixPlanner, selectActions } = require('../../src/features/fix/planners/fix.planner');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'devcompass.js');

function makeTempDir(prefix = 'devcompass-step3-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('GraphGenerator resolves nested lockfile copies as distinct versioned nodes and matches version-specific issues', async () => {
  const dir = makeTempDir('devcompass-graph-nested-');
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
      name: 'nested-app',
      version: '1.0.0',
      dependencies: { a: '1.0.0', helper: '2.0.0' }
    }));
    fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': { name: 'nested-app', version: '1.0.0', dependencies: { a: '1.0.0', helper: '2.0.0' } },
        'node_modules/a': { version: '1.0.0', dependencies: { helper: '1.0.0' } },
        'node_modules/a/node_modules/helper': { version: '1.0.0' },
        'node_modules/helper': { version: '2.0.0' }
      }
    }));

    const analysisResults = {
      issues: [
        { type: 'security', name: 'helper', version: '1.0.0', severity: 'high', message: 'CVE in helper 1.0.0' },
        { type: 'outdated', name: 'helper', version: '2.0.0', severity: 'low', message: 'Outdated helper 2.0.0', metadata: { current: '2.0.0', latest: '2.1.0' } }
      ]
    };

    const gen = new GraphGenerator(dir);
    gen.setAnalysisResults(analysisResults);
    const graph = await gen.generate();
    const helper1 = graph.nodes.find(n => n.id === 'helper@1.0.0');
    const helper2 = graph.nodes.find(n => n.id === 'helper@2.0.0');

    assert.ok(helper1, 'expected nested helper@1.0.0 node');
    assert.ok(helper2, 'expected hoisted helper@2.0.0 node');
    assert.equal(helper1.isVulnerable, true);
    assert.equal(helper1.issues.length, 1);
    assert.equal(helper1.issues[0].type, 'security');

    assert.equal(helper2.isVulnerable, false, 'helper@2.0.0 must not inherit helper@1.0.0 vulnerability');
    assert.equal(helper2.isOutdated, true);
    assert.equal(helper2.issues.length, 1);
    assert.equal(helper2.issues[0].type, 'outdated');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('GraphExporter escapes inline script breakout sequences, preserves $& strings, syncs dashboard version, and escapes fallback HTML tooltips', () => {
  const pkgVersion = require('../../package.json').version;
  const payload = {
    nodes: [{
      id: 'evil@1.0.0',
      name: '</script><img src=x onerror=alert(1)>',
      version: '1.0.0',
      type: 'dependency',
      healthScore: 4,
      issues: [{ type: 'quality', message: "Pattern $& $$ $' literal" }]
    }],
    links: [],
    metadata: {}
  };

  const exporter = new GraphExporter(payload, { projectName: 'xss</script>app' });
  const html = exporter.generateHTML();
  assert.ok(!html.includes('</script><img'), 'inline JSON must escape </script> tags');
  assert.ok(html.includes('\\u003c/script\\u003e'), 'expected escaped script close in JSON');
  assert.ok(html.includes("Pattern $\\u0026 $$ $' literal"), "function replacer must preserve $&/$$/$' sequences verbatim");
  assert.ok(html.includes(`DevCompass Dashboard v${pkgVersion}`), 'dashboard title version must sync with package.json');
  assert.ok(html.includes(`<span class="version-badge">v${pkgVersion}</span>`), 'dashboard badge version must sync with package.json');

  const fallbackHtml = exporter.generateFallbackHTML();
  assert.ok(fallbackHtml.includes('const esc = v =>'), 'fallback HTML must define tooltip esc helper');
  assert.ok(fallbackHtml.includes('\\u003c/script\\u003e'), 'fallback HTML graphData must escape script tags');
});

test('DateParser.parseSqliteDate parses SQLite CURRENT_TIMESTAMP as UTC and TimelineGenerator preserves UTC day', () => {
  const parsed = DateParser.parseSqliteDate('2026-06-15 23:30:00');
  assert.equal(parsed.toISOString(), '2026-06-15T23:30:00.000Z');

  const isoParsed = DateParser.parseSqliteDate('2026-06-15T23:30:00.000Z');
  assert.equal(isoParsed.toISOString(), '2026-06-15T23:30:00.000Z');

  const originalGetRange = snapshotLoader.getSnapshotsInRange;
  snapshotLoader.getSnapshotsInRange = () => ([
    { id: 1, timestamp: '2026-06-15 23:30:00', total_dependencies: 12, health_score: 8.5, node_count: 15 },
    { id: 2, timestamp: '2026-06-16 01:00:00', total_dependencies: 12, health_score: 9.0, node_count: 15 }
  ]);
  try {
    const tl = timelineGenerator.generateTimeline('demo', 30);
    assert.equal(tl.data.length, 2);
    assert.equal(tl.data[0].timestamp.toISOString(), '2026-06-15T23:30:00.000Z');
    assert.equal(tl.data[0].date, '2026-06-15');
  } finally {
    snapshotLoader.getSnapshotsInRange = originalGetRange;
  }
});

test('timelineCommand escapes script closing tags inside embedded timelineData JSON', async () => {
  const dir = makeTempDir('devcompass-timeline-');
  const outFile = path.join(dir, 'timeline.html');
  const originalGetRange = snapshotLoader.getSnapshotsInRange;
  const originalLog = console.log;
  snapshotLoader.getSnapshotsInRange = () => ([
    { id: 1, timestamp: '2026-06-15 10:00:00', total_dependencies: 5, health_score: 7.5, node_count: 8, note: '</script><script>alert(1)</script>' }
  ]);
  console.log = () => {};
  try {
    await timelineCommand({ days: 30, output: outFile });
    const html = fs.readFileSync(outFile, 'utf8');
    assert.ok(!html.includes('<script>alert(1)</script>'), 'timeline HTML must not contain unescaped inline script tags');
  } finally {
    snapshotLoader.getSnapshotsInRange = originalGetRange;
    console.log = originalLog;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('snapshotComparator merges duplicate package rows across versions instead of overwriting flags', () => {
  const snap1 = {
    snapshot: { id: 1, timestamp: '2026-06-01 00:00:00', health_score: 8.0 },
    packages: [
      { name: 'helper', version: '1.0.0', health_score: 9.0, isVulnerable: false, isDeprecated: false, isOutdated: false, isUnused: false }
    ]
  };
  const snap2 = {
    snapshot: { id: 2, timestamp: '2026-06-02 00:00:00', health_score: 5.0 },
    packages: [
      { name: 'helper', version: '1.0.0', health_score: 3.0, isVulnerable: true, isDeprecated: false, isOutdated: false, isUnused: false },
      { name: 'helper', version: '2.0.0', health_score: 9.0, isVulnerable: false, isDeprecated: false, isOutdated: false, isUnused: false }
    ]
  };

  const diff = snapshotComparator.compare(1, 2, snap1, snap2);
  const helperChange = diff.updated.find(u => u.name === 'helper');
  assert.ok(helperChange, 'expected helper change to be reported');
  assert.equal(helperChange.after.isVulnerable, true, 'later healthy copy must not mask earlier vulnerable copy');
  assert.equal(helperChange.after.health_score, 3.0, 'merged health_score must keep worst score');
});

test('FixSessionManager restoreSession blocks path traversal entries and restores safe files', () => {
  const dir = makeTempDir('devcompass-session-');
  const outsideFile = path.join(path.dirname(dir), `outside-${Date.now()}.txt`);
  try {
    fs.writeFileSync(path.join(dir, 'index.js'), 'const a = 1;\n');
    const session = new FixSessionManager(dir);
    session.start({ mode: 'safe', migrateSyntax: true });
    session.snapshotFile(path.join(dir, 'index.js'));
    session.finalize();

    // Tamper session metadata with a traversal entry
    const metaPath = path.join(session.sessionDir, 'session.json');
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    meta.files.push(`../${path.basename(outsideFile)}`);
    fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));

    // Modify local file, then restore
    fs.writeFileSync(path.join(dir, 'index.js'), 'const a = 2;\n');
    const result = restoreSession(dir, session.sessionId);

    assert.equal(fs.readFileSync(path.join(dir, 'index.js'), 'utf8'), 'const a = 1;\n');
    assert.equal(fs.existsSync(outsideFile), false);
    assert.equal(result.success, false);
    assert.ok(result.failed.some(f => f.file.includes('..') && f.error.includes('Refused unsafe path')));
  } finally {
    if (fs.existsSync(outsideFile)) fs.rmSync(outsideFile, { force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('isMajorBump flags 0.x minor bumps as major and FixPlanner preserves prerelease targets safely', () => {
  assert.equal(isMajorBump('0.1.0', '0.2.0'), true);
  assert.equal(isMajorBump('0.1.0', '0.1.1'), false);
  assert.equal(isMajorBump('1.0.0', '2.0.0'), true);
  assert.equal(isMajorBump('1.0.0', '1.2.0'), false);

  const planner = new FixPlanner([]);
  assert.equal(planner.extractTargetVersion('Update foo to 2.0.0-alpha.1'), '2.0.0-alpha.1');

  const plan = new FixPlanner([
    { type: 'security', name: 'foo', version: '1.0.0', severity: 'high', safeFix: true, confidence: 'high', fix: 'Update foo to 2.0.0-alpha.1' },
    { type: 'outdated', name: 'foo', version: '1.0.0', severity: 'low', safeFix: true, metadata: { updateType: 'patch' }, fix: 'Update foo to 2.0.0-beta.2' }
  ]).generatePlan();
  const selected = selectActions(plan, 'safe');
  assert.equal(selected.length, 1);
  assert.equal(selected[0].targetVersion, '2.0.0-beta.2');
});

test('devcompass fix accepts pnpm lockfile projects cleanly and graph --help accepts --dev/-H', () => {
  const dir = makeTempDir('devcompass-pnpm-fix-');
  const homeDir = makeTempDir('devcompass-home-fix-');
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'pnpm-proj', version: '1.0.0', dependencies: {} }));
    fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');

    const isolatedEnv = { ...process.env, HOME: homeDir, USERPROFILE: homeDir, DEVCOMPASS_HOME: path.join(homeDir, '.devcompass'), FORCE_COLOR: '0', NO_COLOR: '1' };
    const fixRes = spawnSync(process.execPath, [BIN_PATH, 'fix', '--path', dir, '--yes'], {
      env: isolatedEnv,
      encoding: 'utf8'
    });
    assert.equal(fixRes.status, 0);
    assert.match(fixRes.stdout, /No issues to fix/i);

    const helpRes = spawnSync(process.execPath, [BIN_PATH, 'graph', '--help'], {
      env: isolatedEnv,
      encoding: 'utf8'
    });
    assert.equal(helpRes.status, 0);
    assert.match(helpRes.stdout, /--dev/);
    assert.match(helpRes.stdout, /-H, --height/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('devcompass clean --cache --force clears CVE cache DB rows alongside registry/analysis caches', () => {
  const dir = makeTempDir('devcompass-clean-proj-');
  const homeDir = makeTempDir('devcompass-clean-home-');
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'clean-proj', version: '1.0.0' }));

    // Seed CVE cache inside isolated homeDir using child process so module singleton points cleanly at homeDir
    const isolatedEnv = { ...process.env, HOME: homeDir, USERPROFILE: homeDir, DEVCOMPASS_HOME: path.join(homeDir, '.devcompass') };
    const seedScript = `
      const cveCache = require(${JSON.stringify(path.join(REPO_ROOT, 'src/features/cve/cache.manager'))});
      cveCache.set('seeded-pkg', '1.0.0', [{ id: 'GHSA-1' }]);
    `;
    const seedRes = spawnSync(process.execPath, ['-e', seedScript], {
      env: isolatedEnv,
      encoding: 'utf8'
    });
    assert.equal(seedRes.status, 0, seedRes.stderr);

    const cleanRes = spawnSync(process.execPath, [BIN_PATH, 'clean', '--path', dir, '--cache', '--force'], {
      env: { ...isolatedEnv, FORCE_COLOR: '0', NO_COLOR: '1' },
      encoding: 'utf8'
    });
    assert.equal(cleanRes.status, 0, cleanRes.stderr);
    assert.match(cleanRes.stdout, /1 CVE DB cache row\(s\)/);

    const verifyScript = `
      const cveCache = require(${JSON.stringify(path.join(REPO_ROOT, 'src/features/cve/cache.manager'))});
      console.log(JSON.stringify(cveCache.get('seeded-pkg', '1.0.0')));
    `;
    const verifyRes = spawnSync(process.execPath, ['-e', verifyScript], {
      env: isolatedEnv,
      encoding: 'utf8'
    });
    assert.equal(verifyRes.status, 0, verifyRes.stderr);
    assert.equal(verifyRes.stdout.trim(), 'null');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

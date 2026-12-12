// test/unit/step6-edge-coverage.test.js
// Additional edge-case tests for Step 5 lockfile parsers, CycloneDX fallback,
// SARIF multi-lockfile location resolution, and `fix --verify` command handling.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { parseYarnLock, parsePnpmLock, parseBunLock, stripJsonCommentsAndTrailingCommas } = require('../../src/core/graph/lockfiles');
const { buildCycloneDxBom } = require('../../src/features/analyze/renderers/cyclonedx.renderer');
const { renderSarifOutput } = require('../../src/features/analyze/renderers/sarif.renderer');
const { findBuiltInTransform } = require('../../src/features/fix/migrations/registry');
const { runFix, runVerificationCommand } = require('../../src/features/fix');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'devcompass.js');

function captureStdout(fn) {
  const orig = console.log;
  let out = '';
  console.log = (...args) => { out += args.join(' ') + '\n'; };
  try { fn(); } finally { console.log = orig; }
  return out;
}

function makeTempDir(prefix = 'devcompass-step6-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('stripJsonCommentsAndTrailingCommas preserves comment-like URLs inside JSON string literals', () => {
  const raw = `{
    // real comment
    "url": "https://registry.npmjs.org/foo//bar",
    "note": "/* keep me */",
    "arr": [1, 2,],
  }`;
  const parsed = JSON.parse(stripJsonCommentsAndTrailingCommas(raw));
  assert.equal(parsed.url, 'https://registry.npmjs.org/foo//bar');
  assert.equal(parsed.note, '/* keep me */');
  assert.deepEqual(parsed.arr, [1, 2]);
});

test('parsePnpmLock handles v5 slash-separated keys and v6 root-level dependencies without importers block', () => {
  const v5Lock = [
    'lockfileVersion: 5.4',
    'dependencies:',
    '  express: 4.18.2',
    'packages:',
    '  /express/4.18.2:',
    '    dependencies:',
    '      ms: 2.1.3',
    '  /ms/2.1.3:',
    '    resolution: {integrity: sha}'
  ].join('\n');

  const g5 = parsePnpmLock(v5Lock, { dependencies: { express: '^4.18.0' } });
  assert.ok(g5);
  assert.ok(g5.nodes.has('express@4.18.2'));
  assert.ok(g5.nodes.has('ms@2.1.3'));
  assert.ok(g5.edges.some(([a, b]) => a === 'express@4.18.2' && b === 'ms@2.1.3'));

  const emptyBun = parseBunLock('{}');
  assert.equal(emptyBun, null);
});

test('parseYarnLock handles multi-specifier quoted headers and Berry optionalDependencies', () => {
  const yarn = [
    '"debug@^4.0.0", "debug@^4.3.0":',
    '  version "4.3.4"',
    '  optionalDependencies:',
    '    supports-color "7.2.1"',
    '',
    '"supports-color@npm:7.2.1":',
    '  version: 7.2.1'
  ].join('\n');

  const graph = parseYarnLock(yarn, { dependencies: { debug: '^4.3.0' } });
  assert.ok(graph);
  assert.equal(graph.nodes.get('debug@4.3.4').direct, true);
  assert.equal(graph.nodes.get('supports-color@7.2.1').optional, true);
  assert.ok(graph.edges.some(([a, b]) => a === 'debug@4.3.4' && b === 'supports-color@7.2.1'));
});

test('buildCycloneDxBom falls back to packageJson when graph is incomplete and excludes typosquat from vulnerabilities', () => {
  const issues = [
    { id: 'typosquat:lodahs@1.0.0', ruleId: 'typosquat', name: 'lodahs', version: '1.0.0', type: 'security', severity: 'HIGH', message: 'Possible typosquat' },
    { id: 'vuln:minimist@1.2.5:GHSA-vh95', ruleId: 'vuln', name: 'minimist', version: '1.2.5', type: 'security', severity: 'CRITICAL', advisoryIds: ['GHSA-vh95'], message: 'Prototype pollution' }
  ];
  const bom = buildCycloneDxBom(issues, { projectName: 'fallback-app', projectVersion: '1.0.0' }, {
    graph: { incomplete: true, nodes: new Map(), edges: [] },
    packageJson: { name: 'fallback-app', version: '1.0.0', dependencies: { minimist: '^1.2.5' }, devDependencies: { vitest: '^1.0.0' } }
  });

  assert.equal(bom.components.length, 2);
  assert.equal(bom.vulnerabilities.length, 1, 'typosquats should not be emitted as CVEs in vulnerabilities[]');
  assert.equal(bom.vulnerabilities[0].id, 'GHSA-vh95');
});

test('renderSarifOutput resolves locations inside pnpm-lock.yaml and assigns default security-severity', () => {
  const dir = makeTempDir('devcompass-sarif-pnpm-');
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'pnpm-sarif', version: '1.0.0' }));
    fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), [
      "lockfileVersion: '9.0'",
      'packages:',
      '  qs@6.7.0:',
      '    resolution: {integrity: sha}'
    ].join('\n'));

    const sarif = JSON.parse(captureStdout(() => renderSarifOutput([
      { ruleId: 'license', name: 'qs', version: '6.7.0', type: 'license', severity: 'LOW', message: 'License check' }
    ], { projectPath: dir })));

    assert.equal(sarif.runs[0].tool.driver.rules[0].properties['security-severity'], '2.0');
    assert.equal(sarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, 'pnpm-lock.yaml');
    assert.equal(sarif.runs[0].results[0].locations[0].physicalLocation.region.startLine, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('built-in codemod does not rewrite non-major bumps and runVerificationCommand executes test commands', () => {
  assert.equal(findBuiltInTransform('rimraf', '3.0.0', '3.0.2'), null);
  assert.equal(findBuiltInTransform('glob', '9.0.0', '10.0.0'), null);

  const dir = makeTempDir('devcompass-verify-cmd-');
  try {
    const ok = runVerificationCommand(dir, `${JSON.stringify(process.execPath)} -e "process.exit(0)"`);
    assert.equal(ok.passed, true);
    const bad = runVerificationCommand(dir, `${JSON.stringify(process.execPath)} -e "process.exit(2)"`);
    assert.equal(bad.passed, false);
    assert.equal(bad.code, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runFix --verify rollback gracefully warns when npm install rollback fails and preserves restored manifest', async () => {
  const dir = makeTempDir('devcompass-verify-rollback-err-');
  const origExitCode = process.exitCode;
  const origLog = console.log;
  const origErr = console.error;
  const errors = [];
  console.log = () => {};
  console.error = (...args) => { errors.push(args.join(' ')); };

  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'rb', version: '1.0.0', dependencies: { minimist: '1.2.5' } }));
    fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'rb', version: '1.0.0' } } }));

    const result = await runFix({
      projectPath: dir,
      skipConfirm: true,
      verify: true,
      analyzeOverride: async () => ({
        healthScore: 6.0,
        issues: [{ id: 'vuln:minimist@1.2.5:GHSA-1', ruleId: 'vuln', type: 'security', name: 'minimist', version: '1.2.5', severity: 'HIGH', confidence: 'high', safeFix: true, fix: 'Update minimist to 1.2.8' }]
      }),
      executorOverride: {
        results: { successful: [], failed: [], skipped: [] },
        async executeActions(actions) {
          fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'rb', version: '1.0.0', dependencies: { minimist: '1.2.8' } }));
          this.results = { successful: actions.map(a => ({ success: true, action: a.action, package: a.package })), failed: [], skipped: [] };
          return this.results;
        },
        getResults() { return this.results; },
        getSummary() { return { total: 1, successful: 1, failed: 0, skipped: 0 }; }
      },
      verifyRunner: async () => ({ passed: false, code: 1 }),
      rollbackInstallRunner: async () => { throw new Error('offline registry unreachable'); }
    });

    assert.equal(result.verified, false);
    assert.equal(result.rolledBack, false);
    assert.equal(result.manifestRolledBack, true);
    assert.equal(result.dependencyRollbackComplete, false);
    assert.equal(result.status, 'rollback_incomplete');
    assert.ok(errors.some(e => e.includes('offline registry unreachable')));
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).dependencies.minimist, '1.2.5');
  } finally {
    process.exitCode = origExitCode;
    console.log = origLog;
    console.error = origErr;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI devcompass why traces transitive dependencies across yarn.lock projects end-to-end', () => {
  const dir = makeTempDir('devcompass-yarn-cli-');
  const homeDir = makeTempDir('devcompass-yarn-home-');
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'yarn-cli', version: '1.0.0', dependencies: { express: '^4.18.0' } }));
    fs.writeFileSync(path.join(dir, 'yarn.lock'), [
      'express@^4.18.0:',
      '  version "4.18.2"',
      '  dependencies:',
      '    qs "6.11.0"',
      '',
      'qs@6.11.0:',
      '  version "6.11.0"'
    ].join('\n'));

    const res = spawnSync(process.execPath, [BIN_PATH, 'why', 'qs', '-p', dir], {
      env: { ...process.env, HOME: homeDir, FORCE_COLOR: '0', NO_COLOR: '1' },
      encoding: 'utf8'
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /qs@6\.11\.0/);
    assert.match(res.stdout, /express@4\.18\.2 → qs@6\.11\.0/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

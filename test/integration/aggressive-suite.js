// test/aggressive-suite.js
//
// DevCompass Aggressive Test Suite
// Exhaustively exercises edge cases, malformed inputs, policy boundaries,
// graph cycles, concurrency, and security attack vectors.

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, spawnSync } = require('child_process');
const assert = require('assert');
const Database = require('better-sqlite3');
const { version: PKG_VERSION } = require('../../package.json');

const CLI_PATH = path.resolve(__dirname, '../../bin/devcompass.js');
const TEST_HOME = path.join(os.tmpdir(), `devcompass-agg-home-${Date.now()}`);
fs.mkdirSync(TEST_HOME, { recursive: true });

function ensureSimpleProject(baseDir) {
  const existing = path.resolve(__dirname, '../project1-simple');
  if (fs.existsSync(path.join(existing, 'package.json'))) return existing;
  const dir = path.join(baseDir, 'fixture-simple');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 'fixture-simple',
    version: '1.0.0',
    dependencies: { express: '^4.18.2' }
  }, null, 2));
  fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({
    name: 'fixture-simple',
    lockfileVersion: 3,
    packages: {
      '': { name: 'fixture-simple', version: '1.0.0', dependencies: { express: '^4.18.2' } },
      'node_modules/express': { version: '4.18.2', dependencies: { ms: '2.0.0' } },
      'node_modules/ms': { version: '2.0.0', license: 'MIT' }
    }
  }, null, 2));
  return dir;
}

function ensureComplexProject(baseDir) {
  const existing = path.resolve(__dirname, '../project4-complex');
  if (fs.existsSync(path.join(existing, 'package.json'))) return existing;
  const dir = path.join(baseDir, 'fixture-complex');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 'fixture-complex',
    version: '1.0.0',
    dependencies: { express: '^4.18.2' }
  }, null, 2));
  fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({
    name: 'fixture-complex',
    lockfileVersion: 3,
    packages: {
      '': { name: 'fixture-complex', version: '1.0.0', dependencies: { express: '^4.18.2' } },
      'node_modules/express': { version: '4.18.2', dependencies: { debug: '2.6.9' } },
      'node_modules/debug': { version: '2.6.9', dependencies: { ms: '2.0.0' } },
      'node_modules/ms': { version: '2.0.0', license: 'MIT' }
    }
  }, null, 2));
  return dir;
}

function runCLI(args, { cwd = process.cwd(), env = {} } = {}) {
  const result = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    env: {
      ...process.env,
      HOME: TEST_HOME,
      DEBUG: undefined,
      ...env
    },
    encoding: 'utf8',
    timeout: 30000
  });
  return {
    code: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    error: result.error
  };
}

let passed = 0;
let failed = 0;
const failures = [];

function test(name, fn) {
  process.stdout.write(`  ⏳ ${name}... `);
  try {
    fn();
    console.log('\x1b[32m✔ PASS\x1b[0m');
    passed++;
  } catch (err) {
    console.log('\x1b[31m✖ FAIL\x1b[0m');
    console.error(`     Error: ${err.message}`);
    failures.push({ name, error: err });
    failed++;
  }
}

async function runAsyncTest(name, fn) {
  process.stdout.write(`  ⏳ ${name}... `);
  try {
    await fn();
    console.log('\x1b[32m✔ PASS\x1b[0m');
    passed++;
  } catch (err) {
    console.log('\x1b[31m✖ FAIL\x1b[0m');
    console.error(`     Error: ${err.message}`);
    failures.push({ name, error: err });
    failed++;
  }
}

async function main() {
  console.log('\n===============================================================');
  console.log('       DEVCOMPASS AGGRESSIVE TESTING & FUZZING SUITE           ');
  console.log('===============================================================\n');

  // --- SUITE 1: Fault Injection & Malformed Input Handling ---
  console.log('\x1b[34m[Suite 1] Fault Injection & Malformed Input Handling\x1b[0m');

  test('Fuzz: non-existent project directory exits with code 3', () => {
    const res = runCLI(['analyze', '-p', '/tmp/non-existent-dir-' + Date.now()]);
    assert.strictEqual(res.code, 3, `Expected exit 3, got ${res.code}`);
    assert.match(res.stderr, /No package\.json found/i);
  });

  test('Fuzz: project directory with completely empty package.json', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-empty-'));
    try {
      fs.writeFileSync(path.join(tmp, 'package.json'), '');
      const res = runCLI(['analyze', '-p', tmp]);
      assert.strictEqual(res.code, 3);
      assert.match(res.stderr, /JSON/i);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('Fuzz: package.json containing JSON array instead of object', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-array-'));
    try {
      fs.writeFileSync(path.join(tmp, 'package.json'), '["not", "an", "object"]');
      const res = runCLI(['analyze', '-p', tmp, '--offline']);
      // Should handle array package.json gracefully without crashing with unhandled exception
      assert(res.code === 0 || res.code === 3);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('Fuzz: corrupted package-lock.json falls back gracefully', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-corrupt-lock-'));
    try {
      fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'corrupt-lock', dependencies: { chalk: '4.1.2' } }));
      fs.writeFileSync(path.join(tmp, 'package-lock.json'), '{"packages": { "incomplete JSON');
      const res = runCLI(['analyze', '-p', tmp, '--offline']);
      assert.strictEqual(res.code, 0); // Scans direct dependencies when lockfile corrupted
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('Fuzz: invalid --fail-on level is rejected upfront before scanning', () => {
    const res = runCLI(['analyze', '--fail-on', 'ultra-critical']);
    assert.strictEqual(res.code, 3);
    assert.match(res.stderr, /--fail-on must be one of: critical, high, medium, low, kev/);
  });

  test('Fuzz: invalid --format is rejected upfront', () => {
    const res = runCLI(['analyze', '--format', 'xml']);
    assert.strictEqual(res.code, 3);
    assert.match(res.stderr, /--format must be one of: console, json, sarif, markdown, cyclonedx/);
  });

  // --- SUITE 2: Policy Gate & Baseline Strict Verification ---
  console.log('\n\x1b[34m[Suite 2] Policy Gate & Baseline Strict Verification\x1b[0m');

  test('Policy: --fail-on-incomplete with --fail-on high and --offline exits with code 2', () => {
    const p1 = ensureSimpleProject(TEST_HOME);
    const res = runCLI(['analyze', '-p', p1, '--offline', '--fail-on', 'high', '--fail-on-incomplete']);
    assert.strictEqual(res.code, 2, `Expected exit code 2, got ${res.code}`);
  });

  test('Policy: devcompass.config.json with unknown top-level key exits with code 3', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-cfg-'));
    try {
      fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'bad-cfg' }));
      fs.writeFileSync(path.join(tmp, 'devcompass.config.json'), JSON.stringify({ typoKey: true }));
      const res = runCLI(['analyze', '-p', tmp, '--offline']);
      assert.strictEqual(res.code, 3);
      assert.match(res.stderr, /unknown key "typoKey"/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('Policy: devcompass.config.json ignore entry without reason exits with code 3', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-no-reason-'));
    try {
      fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'no-reason' }));
      fs.writeFileSync(path.join(tmp, 'devcompass.config.json'), JSON.stringify({
        ignore: [{ package: 'lodash' }]
      }));
      const res = runCLI(['analyze', '-p', tmp, '--offline']);
      assert.strictEqual(res.code, 3);
      assert.match(res.stderr, /missing a required "reason"/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('Baseline: baseline save and baseline check on clean fixture round-trip', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-baseline-test-'));
    try {
      fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({
        name: 'baseline-test',
        dependencies: { minimist: '0.0.8' }
      }));
      fs.writeFileSync(path.join(tmp, 'package-lock.json'), JSON.stringify({
        name: 'baseline-test',
        lockfileVersion: 2,
        packages: {
          '': { dependencies: { minimist: '0.0.8' } },
          'node_modules/minimist': { version: '0.0.8', license: 'MIT' }
        }
      }));

      // 1. Save baseline (using --offline and --allow-incomplete for offline/sandboxed test environment)
      const saveRes = runCLI(['baseline', 'save', '-p', tmp, '--offline', '--allow-incomplete']);
      assert.strictEqual(saveRes.code, 0, `Save failed with: ${saveRes.stderr}`);
      assert(fs.existsSync(path.join(tmp, '.devcompass-baseline.json')));

      // 2. Show baseline
      const showRes = runCLI(['baseline', 'show', '-p', tmp]);
      assert.strictEqual(showRes.code, 0);

      // 3. Analyze with --baseline
      const checkRes = runCLI(['analyze', '-p', tmp, '--baseline', '--offline']);
      assert.strictEqual(checkRes.code, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  // --- SUITE 3: Output Formatting & Standards Compliance ---
  console.log('\n\x1b[34m[Suite 3] Output Formatting & Standards Compliance\x1b[0m');

  test('Format: SARIF output conforms to OASIS SARIF v2.1.0 schema', () => {
    const p1 = ensureSimpleProject(TEST_HOME);
    const res = runCLI(['analyze', '-p', p1, '--format', 'sarif', '--offline']);
    assert.strictEqual(res.code, 0);
    const parsed = JSON.parse(res.stdout);
    assert.strictEqual(parsed.version, '2.1.0');
    assert.strictEqual(parsed.$schema, 'https://json.schemastore.org/sarif-2.1.0.json');
    assert(Array.isArray(parsed.runs) && parsed.runs.length === 1);
    const run = parsed.runs[0];
    assert.strictEqual(run.tool.driver.name, 'DevCompass');
    assert(typeof run.tool.driver.version === 'string');
    assert(Array.isArray(run.tool.driver.rules));
    assert(Array.isArray(run.results));
  });

  test('Format: CycloneDX 1.5 SBOM output conforms to CycloneDX schema and includes PURLs', () => {
    const p1 = ensureSimpleProject(TEST_HOME);
    const res = runCLI(['analyze', '-p', p1, '--format', 'cyclonedx', '--offline', '--no-history']);
    assert.strictEqual(res.code, 0);
    const parsed = JSON.parse(res.stdout);
    assert.strictEqual(parsed.bomFormat, 'CycloneDX');
    assert.strictEqual(parsed.specVersion, '1.5');
    assert(typeof parsed.serialNumber === 'string' && parsed.serialNumber.startsWith('urn:uuid:'));
    assert(parsed.metadata && parsed.metadata.component && parsed.metadata.component.name);
    assert(typeof parsed.metadata.timestamp === 'string');
    assert(Array.isArray(parsed.dependencies));
    assert(Array.isArray(parsed.components) && parsed.components.length > 0);
    assert(parsed.components.every(c => c.name && c.type === 'library'));
    assert(parsed.components.some(c => String(c.purl).startsWith('pkg:npm/')));
    if (parsed.vulnerabilities !== undefined) assert(Array.isArray(parsed.vulnerabilities));
  });

  test('Format: SPDX 2.3 SBOM output and --no-cache behave cleanly', () => {
    const p1 = ensureSimpleProject(TEST_HOME);
    const spdxRes = runCLI(['analyze', '-p', p1, '--format', 'spdx', '--offline', '--no-history', '--no-cache']);
    assert.strictEqual(spdxRes.code, 0);
    const spdx = JSON.parse(spdxRes.stdout);
    assert.strictEqual(spdx.spdxVersion, 'SPDX-2.3');
    assert.strictEqual(spdx.dataLicense, 'CC0-1.0');
    assert.strictEqual(spdx.SPDXID, 'SPDXRef-DOCUMENT');
    assert(spdx.creationInfo && typeof spdx.creationInfo.created === 'string');
    assert(Array.isArray(spdx.packages) && spdx.packages.length > 0);
    assert(Array.isArray(spdx.relationships) && spdx.relationships.length > 0);
    assert(spdx.packages.some(p => p.externalRefs?.[0]?.referenceLocator?.startsWith('pkg:npm/')));
  });

  test('Format: Markdown output contains header, health score and table structure', () => {
    const p1 = ensureSimpleProject(TEST_HOME);
    const res = runCLI(['analyze', '-p', p1, '--format', 'markdown', '--offline']);
    assert.strictEqual(res.code, 0);
    assert.match(res.stdout, /## DevCompass report for/);
    assert.match(res.stdout, /\*\*Health score:\*\*/);
  });

  test('Format: JSON output validates against analysis-result-v1 schema with no console bleed', () => {
    const p1 = ensureSimpleProject(TEST_HOME);
    const res = runCLI(['analyze', '-p', p1, '--json', '--offline']);
    assert.strictEqual(res.code, 0);
    const parsed = JSON.parse(res.stdout);
    assert.strictEqual(parsed.schemaVersion, 1);
    assert.strictEqual(parsed.version, PKG_VERSION);
    assert(!Number.isNaN(Date.parse(parsed.timestamp)), 'timestamp must be valid ISO date-time');
    assert(parsed.project && typeof parsed.project.name === 'string');
    assert(typeof parsed.healthScore === 'number' && parsed.healthScore >= 0 && parsed.healthScore <= 10);
    assert(parsed.summary && typeof parsed.summary.total === 'number');
    assert(Array.isArray(parsed.issues));
    for (const issue of parsed.issues) {
      assert(issue.id && issue.ruleId && issue.name && issue.type && issue.severity && issue.confidence);
      assert(['security', 'license', 'quality', 'outdated', 'unused'].includes(issue.type));
      assert(['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'].includes(issue.severity));
      assert(['high', 'medium', 'low'].includes(issue.confidence));
    }
    assert(parsed.metadata && typeof parsed.metadata === 'object');
  });

  // --- SUITE 4: Graph Engine, Cycles & Pathfinding ---
  console.log('\n\x1b[34m[Suite 4] Graph Engine, Cycles & Pathfinding\x1b[0m');

  test('Graph: Cyclic dependencies terminate cleanly without infinite loop', () => {
    const { loadDependencyGraph } = require('../../src/core/graph');
    const { why } = require('../../src/core/graph/why');

    const cyclicGraph = {
      packageManager: 'npm',
      nodes: new Map([
        ['pkgA@1.0.0', { id: 'pkgA@1.0.0', name: 'pkgA', version: '1.0.0' }],
        ['pkgB@1.0.0', { id: 'pkgB@1.0.0', name: 'pkgB', version: '1.0.0' }]
      ]),
      edges: [
        ['root', 'pkgA@1.0.0'],
        ['pkgA@1.0.0', 'pkgB@1.0.0'],
        ['pkgB@1.0.0', 'pkgA@1.0.0'] // Cycle!
      ]
    };

    const start = Date.now();
    const result = why(cyclicGraph, 'pkgB');
    const duration = Date.now() - start;

    assert(duration < 200, `Path search took too long (${duration}ms), cycle guard might have failed`);
    assert.strictEqual(result.length, 1);
    assert.deepStrictEqual(result[0].paths[0], ['root', 'pkgA@1.0.0', 'pkgB@1.0.0']);
  });

  test('Graph CLI: devcompass why finds real dependency paths in complex fixture', () => {
    const p4 = ensureComplexProject(TEST_HOME);
    const res = runCLI(['why', 'ms', '-p', p4]);
    assert.strictEqual(res.code, 0);
    assert.match(res.stdout, /ms@/);
    assert.match(res.stdout, /→/);
  });

  test('Lockfile: pnpm-lock.yaml and yarn.lock fixtures trace transitive dependencies with devcompass why', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-pnpm-agg-'));
    try {
      fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'pnpm-agg', dependencies: { express: '^4.18.2' } }));
      fs.writeFileSync(path.join(tmp, 'pnpm-lock.yaml'), [
        "lockfileVersion: '9.0'",
        'importers:',
        "  '.':",
        '    dependencies:',
        '      express:',
        '        version: 4.18.2',
        'packages:',
        '  express@4.18.2: {}',
        '  qs@6.11.0: {}',
        'snapshots:',
        '  express@4.18.2:',
        '    dependencies:',
        '      qs: 6.11.0',
        '  qs@6.11.0: {}'
      ].join('\n'));
      const res = runCLI(['why', 'qs', '-p', tmp]);
      assert.strictEqual(res.code, 0);
      assert.match(res.stdout, /qs@6\.11\.0/);
      assert.match(res.stdout, /express@4\.18\.2 → qs@6\.11\.0/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('Graph CLI: devcompass why on non-installed package informs cleanly', () => {
    const p1 = ensureSimpleProject(TEST_HOME);
    const res = runCLI(['why', 'fake-nonexistent-package', '-p', p1]);
    assert.strictEqual(res.code, 0);
    assert.match(res.stdout, /isn't in the installed dependency tree/);
  });

  // --- SUITE 5: Backup Manager & Security Traversal Guards ---
  console.log('\n\x1b[34m[Suite 5] Backup Manager & Security Traversal Guards\x1b[0m');

  test('Security: Backup name with path traversal ../../ is rejected', () => {
    const BackupManager = require('../../src/shared/utils/backup-manager');
    const baseTmp = os.tmpdir();
    const mgr = new BackupManager(baseTmp);
    assert.strictEqual(mgr.resolveBackupPath('../../etc/passwd'), null);
    assert.strictEqual(mgr.resolveBackupPath('..'), null);
    assert.strictEqual(mgr.resolveBackupPath('.'), null);
    assert.strictEqual(mgr.resolveBackupPath('/absolute/path'), null);
    assert.strictEqual(mgr.resolveBackupPath(path.resolve(baseTmp, 'outside', 'file')), null);
    assert.strictEqual(mgr.resolveBackupPath('backup-safe.123_45'), path.join(baseTmp, '.devcompass-backups', 'backup-safe.123_45'));
  });

  test('Security: AI Provider custom base URL rejects file:// and non-http schemes', () => {
    const BaseProvider = require('../../src/features/ai/providers/base.provider');
    const provider = new BaseProvider();
    assert.throws(() => {
      provider.resolveBaseURL('file:///etc/passwd', 'https://api.openai.com/v1');
    }, /AI provider base URL must use http:\/\/ or https:\/\//);

    assert.throws(() => {
      provider.resolveBaseURL('javascript:alert(1)', 'https://api.openai.com/v1');
    }, /AI provider base URL must use http:\/\/ or https:\/\//);

    assert.strictEqual(
      provider.resolveBaseURL('https://my-proxy.company.com/v1', 'https://api.openai.com/v1'),
      'https://my-proxy.company.com/v1'
    );
  });

  // --- SUITE 6: High Concurrency & Parallel Execution Stress ---
  console.log('\n\x1b[34m[Suite 6] High Concurrency & Parallel Execution Stress\x1b[0m');

  await runAsyncTest('Concurrency: 20 genuinely parallel devcompass CLI processes do not lock or corrupt SQLite DB', async () => {
    const p1 = ensureSimpleProject(TEST_HOME);
    const spawnEnv = { ...process.env, HOME: TEST_HOME, DEVCOMPASS_HOME: path.join(TEST_HOME, '.devcompass'), DEBUG: undefined };
    const tasks = Array.from({ length: 20 }, (_, i) => {
      return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [CLI_PATH, 'analyze', '-p', p1, '--json', '--offline'], {
          env: spawnEnv,
          stdio: ['ignore', 'pipe', 'pipe']
        });
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error(`Process ${i} timed out`));
        }, 30000);
        child.stdout.on('data', d => { stdout += d.toString('utf8'); });
        child.stderr.on('data', d => { stderr += d.toString('utf8'); });
        child.on('error', err => {
          clearTimeout(timer);
          reject(err);
        });
        child.on('close', code => {
          clearTimeout(timer);
          if (code !== 0) {
            reject(new Error(`Process ${i} failed with exit code ${code}: ${stderr}`));
            return;
          }
          try {
            const doc = JSON.parse(stdout);
            assert.strictEqual(doc.schemaVersion, 1);
            resolve(doc);
          } catch (e) {
            reject(new Error(`Process ${i} output corrupt JSON: ${e.message}`));
          }
        });
      });
    });

    const docs = await Promise.all(tasks);
    assert.strictEqual(docs.length, 20);
    const historyDbPath = path.join(TEST_HOME, '.devcompass', 'history.db');
    if (fs.existsSync(historyDbPath)) {
      const db = new Database(historyDbPath, { readonly: true });
      try {
        const integrity = db.pragma('integrity_check', { simple: true });
        assert.strictEqual(integrity, 'ok', `SQLite integrity_check failed: ${integrity}`);
      } finally {
        db.close();
      }
    }
  });

  test('Container: Dockerfile secret assignment is redacted and enforces --fail-on critical exit 1 in SARIF', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-container-agg-'));
    try {
      fs.writeFileSync(path.join(tmp, 'Dockerfile'), 'FROM node:latest\nENV DB_PASSWORD="agg-secret-never-leak"\nCMD ["node", "app.js"]\n');
      const res = runCLI(['container', tmp, '--offline', '--fail-on', 'critical', '--format', 'sarif']);
      assert.strictEqual(res.code, 1);
      assert.ok(!res.stdout.includes('agg-secret-never-leak'));
      const sarif = JSON.parse(res.stdout);
      assert.strictEqual(sarif.version, '2.1.0');
      assert.ok(sarif.runs[0].results.some(r => r.ruleId === 'container-secret-env'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('Container: missing image tarball returns incomplete status with --fail-on-incomplete exit 2', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-container-miss-'));
    try {
      const res = runCLI(['container', tmp, '--tarball', path.join(tmp, 'does-not-exist.tar'), '--fail-on-incomplete', '--json']);
      assert.strictEqual(res.code, 2);
      const parsed = JSON.parse(res.stdout);
      assert.strictEqual(parsed.incomplete, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('Polyglot: devcompass polyglot outputs CycloneDX 1.5 with multi-language library PURLs', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-poly-agg-'));
    try {
      fs.writeFileSync(path.join(tmp, 'requirements.txt'), 'requests==2.31.0\n');
      fs.writeFileSync(path.join(tmp, 'go.mod'), 'module agg/mod\ngo 1.23\nrequire github.com/pkg/errors v0.9.1\n');
      const res = runCLI(['polyglot', tmp, '--offline', '--format', 'cyclonedx']);
      assert.strictEqual(res.code, 0, res.stderr);
      const cdx = JSON.parse(res.stdout);
      assert.strictEqual(cdx.bomFormat, 'CycloneDX');
      assert.ok(cdx.components.some(c => c.purl === 'pkg:pypi/requests@2.31.0' && c.type === 'library'));
      assert.ok(cdx.components.some(c => c.purl === 'pkg:golang/github.com/pkg/errors@v0.9.1' && c.type === 'library'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('Polyglot: unknown language filter rejects upfront with exit 3', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-poly-badlang-'));
    try {
      const res = runCLI(['polyglot', tmp, '--lang', 'cobol']);
      assert.strictEqual(res.code, 3);
      assert.match(res.stderr, /Unknown ecosystem\/language/i);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  // --- Summary ---
  console.log('\n===============================================================');
  console.log(`AGGRESSIVE TEST SUMMARY: ${passed} PASSED | ${failed} FAILED`);
  console.log('===============================================================\n');

  // Clean up
  try {
    fs.rmSync(TEST_HOME, { recursive: true, force: true });
  } catch (e) {}

  if (failed > 0) {
    process.exit(1);
  }
}

main().catch(err => {
  console.error('Fatal test harness failure:', err);
  process.exit(1);
});

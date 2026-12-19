// test/unit/step30-v601-roadmap-fixes.test.js
// Dedicated regression & contract suite for DevCompass v6.0.1 roadmap fixes:
// - P0-06: Fail-closed CI / policy gates + --allow-incomplete opt-out
// - P0-01a: Honest Sigstore trust-chain reporting (signature valid, trust chain not checked)
// - P0-02a: Preinstall --install pinned exact versions, --ignore-scripts, and remote URL block
// - P0-03: Incremental cache non-extending fetchedAt/expiresAt + container/polyglot exclusion
// - P0-04: Strict reachability coverage (parse errors, unresolved local imports, missing entry) + VEX suppression
// - P0-05 & P2-04: Fix pre/post scan completeness, plain-fix exit 2 + undo retention, lockfile cleanup, override restore
// - P1-01: Python -c/--constraint, missing include & circular include incomplete detection
// - P1-04: Container RPM / unsupported OS DB incomplete detection
// - P1-05: Lazy oxc-parser loading & graceful unavailable fallback
// - P1-08, P2-02, P2-03, P2-05, P2-10: Release gating, single signal owner, CLI exit 3, partial batch/audit incomplete, CI floors

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const BIN = path.join(ROOT, 'bin', 'devcompass.js');

function makeTempDir(prefix = 'devcompass-v601-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFiles(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  }
}

async function captureConsole(fn) {
  const logs = [];
  const errs = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...a) => logs.push(a.join(' '));
  console.error = (...a) => errs.push(a.join(' '));
  try {
    const value = await fn();
    return { value, stdout: logs.join('\n'), stderr: errs.join('\n') };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

describe('Step 30 (v6.0.1): Security fail-closed, verification, cache, reachability, container, python & CI hardening', () => {
  it('P0-06: gated policy & CI scans fail closed (exit 2) on incomplete security checks unless --allow-incomplete', () => {
    const { evaluatePolicy, EXIT_CODES } = require(path.join(ROOT, 'src/core/services/policy-gate'));
    const { loadProjectConfig } = require(path.join(ROOT, 'src/core/config/project-config'));

    const gatedDefault = evaluatePolicy([], { failOn: 'high', securityIncomplete: true });
    assert.equal(gatedDefault.exitCode, EXIT_CODES.INCOMPLETE);

    const allowedOptOut = evaluatePolicy([], { failOn: 'high', securityIncomplete: true, allowIncomplete: true });
    assert.equal(allowedOptOut.exitCode, EXIT_CODES.PASS);

    const violationBeatsIncomplete = evaluatePolicy(
      [{ type: 'security', severity: 'CRITICAL', name: 'bad-pkg', version: '1.0.0' }],
      { failOn: 'high', securityIncomplete: true }
    );
    assert.equal(violationBeatsIncomplete.exitCode, EXIT_CODES.POLICY_VIOLATION);

    const dir = makeTempDir('devcompass-p006-');
    const home = makeTempDir('devcompass-p006-home-');
    try {
      writeFiles(dir, {
        'package.json': { name: 'p006-app', version: '1.0.0', license: 'MIT', dependencies: { 'mit-pkg': '1.0.0' } },
        'package-lock.json': {
          name: 'p006-app',
          version: '1.0.0',
          lockfileVersion: 3,
          packages: {
            '': { name: 'p006-app', version: '1.0.0', dependencies: { 'mit-pkg': '1.0.0' } },
            'node_modules/mit-pkg': { version: '1.0.0', license: 'MIT' }
          }
        },
        'index.js': "require('mit-pkg');\n",
        'devcompass.config.json': { policy: { failOnIncomplete: false, allowIncomplete: true } }
      });

      const cfg = loadProjectConfig(dir);
      assert.equal(cfg.policy.failOnIncomplete, false);
      assert.equal(cfg.policy.allowIncomplete, true);

      // Remove config override to verify CLI default fail-closed vs --allow-incomplete
      fs.unlinkSync(path.join(dir, 'devcompass.config.json'));
      const env = { ...process.env, HOME: home, DEVCOMPASS_HOME: home, NO_COLOR: '1', FORCE_COLOR: '0' };

      const ciClosed = spawnSync(process.execPath, [BIN, 'analyze', '-p', dir, '--offline', '--ci', '--threshold', '0', '--no-history'], { encoding: 'utf8', env });
      assert.equal(ciClosed.status, 2, ciClosed.stderr);

      const ciOptOut = spawnSync(process.execPath, [BIN, 'analyze', '-p', dir, '--offline', '--ci', '--threshold', '0', '--allow-incomplete', '--no-history'], { encoding: 'utf8', env });
      assert.equal(ciOptOut.status, 0, ciOptOut.stderr);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('P0-01a: verifyAttestationBundle rejects missing subject version/digest and never claims trust-chain verification', async () => {
    const { verifyAttestationBundle } = require(path.join(ROOT, 'src/features/security/provenance.verifier'));
    const { renderCheckReport } = require(path.join(ROOT, 'src/features/preinstall'));
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' });

    const signStatement = (stmtObj) => {
      const payloadBuf = Buffer.from(JSON.stringify(stmtObj));
      const payloadType = 'application/vnd.in-toto+json';
      const pae = Buffer.from(`DSSEv1 ${payloadType.length} ${payloadType} ${payloadBuf.length} ${payloadBuf.toString('utf8')}`);
      const sig = crypto.sign(null, pae, privateKey);
      return {
        dsseEnvelope: {
          payloadType,
          payload: payloadBuf.toString('base64'),
          signatures: [{ keyid: 'k1', sig: sig.toString('base64') }]
        }
      };
    };

    const goodBundle = signStatement({
      subject: [{ name: 'pkg:npm/demo@1.0.0', digest: { sha512: 'deadbeef' } }],
      predicate: { buildDefinition: { externalParameters: { workflow: { repository: 'https://github.com/org/repo' } } } }
    });
    const goodRes = verifyAttestationBundle(
      { attestations: [{ bundle: goodBundle }] },
      {
        packageName: 'demo',
        version: '1.0.0',
        integrity: `sha512-${Buffer.from('deadbeef', 'hex').toString('base64')}`,
        fallbackPublicKey: pubPem
      }
    );
    assert.equal(goodRes.verified, false);
    assert.equal(goodRes.complete, false);
    assert.equal(goodRes.signatureValid, true);
    assert.equal(goodRes.signatureVerified, true);
    assert.equal(goodRes.chainTrusted, false);
    assert.equal(goodRes.trustChainChecked, false);
    assert.equal(goodRes.incomplete, false);

    // UI renderer must not claim trust-chain verification when trustChainChecked is false
    const rendered = await captureConsole(() => renderCheckReport({
      verdict: 'allow',
      exitCode: 0,
      incomplete: false,
      results: [{
        spec: 'demo@1.0.0',
        package: 'demo',
        version: '1.0.0',
        verdict: 'allow',
        exitCode: 0,
        incomplete: false,
        license: 'MIT',
        provenance: true,
        provenanceVerified: false,
        provenanceDetails: goodRes,
        installScripts: [],
        vulnerabilities: [],
        findings: []
      }],
      summary: { total: 1, blocked: 0, warned: 0, allowed: 1 }
    }));
    assert.match(rendered.stdout, /signature valid, trust chain not checked/);
    assert.doesNotMatch(rendered.stdout, /crypto-verified/);

    const missingVerBundle = signStatement({
      subject: [{ name: 'pkg:npm/demo', digest: { sha512: 'deadbeef' } }],
      predicate: {}
    });
    const missingVerRes = verifyAttestationBundle(
      { attestations: [{ bundle: missingVerBundle }] },
      {
        packageName: 'demo',
        version: '1.0.0',
        integrity: `sha512-${Buffer.from('deadbeef', 'hex').toString('base64')}`,
        fallbackPublicKey: pubPem
      }
    );
    assert.equal(missingVerRes.verified, false);
    assert.equal(missingVerRes.incomplete, true);
    assert.equal(missingVerRes.status, 'incomplete');
  });

  it('P0-02a: preinstall --install pins exact version, passes --ignore-scripts, and blocks remote/incomplete specs', async () => {
    const { runCheck } = require(path.join(ROOT, 'src/features/preinstall'));
    const dir = makeTempDir('devcompass-p002a-');
    try {
      writeFiles(dir, {
        'package.json': { name: 'p002a', version: '1.0.0' },
        'package-lock.json': { lockfileVersion: 3, packages: { '': { name: 'p002a', version: '1.0.0' } } }
      });

      const calls = [];
      const resRemote = await runCheck(['https://example.com/tarball.tgz'], {
        projectPath: dir,
        silent: true,
        install: true,
        installRunner: async (bin, args, cwd) => {
          calls.push({ bin, args });
          fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ name: 'p002a', version: '1.0.0', dependencies: { 'clean-lib': '2.4.1' } }));
          fs.writeFileSync(path.join(cwd, 'package-lock.json'), JSON.stringify({
            lockfileVersion: 3,
            packages: {
              '': { name: 'p002a', version: '1.0.0', dependencies: { 'clean-lib': '2.4.1' } },
              'node_modules/clean-lib': { version: '2.4.1' }
            }
          }));
        }
      });
      assert.equal(resRemote.installed, false);
      assert.equal(resRemote.verdict, 'block');
      assert.equal(calls.length, 0);

      const cleanPack = {
        name: 'clean-lib',
        'dist-tags': { latest: '2.4.1' },
        versions: { '2.4.1': { version: '2.4.1', license: 'MIT', dist: { tarball: 'https://registry.npmjs.org/clean-lib/-/clean-lib-2.4.1.tgz' } } },
        time: { created: '2020-01-01T00:00:00Z', '2.4.1': '2025-01-01T00:00:00Z' }
      };
      const resClean = await runCheck(['clean-lib@^2.0.0'], {
        projectPath: dir,
        silent: true,
        install: true,
        fetchPackument: async () => ({ found: true, packument: cleanPack, error: null }),
        queryOsv: async () => ({ vulnerabilities: [] }),
        annotateExploits: async v => v,
        checkTyposquat: async () => null,
        installRunner: async (bin, args, cwd) => {
          calls.push({ bin, args });
          fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ name: 'p002a', version: '1.0.0', dependencies: { 'clean-lib': '2.4.1' } }));
          fs.writeFileSync(path.join(cwd, 'package-lock.json'), JSON.stringify({
            lockfileVersion: 3,
            packages: {
              '': { name: 'p002a', version: '1.0.0', dependencies: { 'clean-lib': '2.4.1' } },
              'node_modules/clean-lib': { version: '2.4.1' }
            }
          }));
        }
      });
      assert.equal(resClean.installed, true);
      assert.deepEqual(calls[0], { bin: 'npm', args: ['install', '--ignore-scripts', 'clean-lib@2.4.1'] });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P0-03: incremental cache enforces expiresAt/fetchedAt without extending TTL and invalidates polyglot/container on manifest edits', () => {
    const { isCollectorCacheValid, POLYGLOT_SCOPED_COLLECTORS, CONTAINER_SCOPED_COLLECTORS } = require(path.join(ROOT, 'src/core/services/incremental-cache'));

    assert.equal(CONTAINER_SCOPED_COLLECTORS.has('container'), true);
    assert.equal(POLYGLOT_SCOPED_COLLECTORS.has('polyglot'), true);

    assert.equal(isCollectorCacheValid('polyglot', {
      status: 'complete',
      fetchedAt: 1000,
      savedAtMs: 1000,
      expiresAt: 5000,
      configKey: 'cfg',
      offline: false,
      findings: [],
      packages: []
    }, {
      nowMs: 4000,
      ttlMs: 10000,
      needsNetwork: false,
      polyglotChanged: true,
      configKey: 'cfg'
    }), false);

    const baseEntry = {
      status: 'complete',
      fetchedAt: 1000,
      savedAtMs: 1000,
      expiresAt: 5000,
      configKey: 'cfg',
      offline: false,
      findings: []
    };

    assert.equal(isCollectorCacheValid('cve', baseEntry, {
      nowMs: 4000,
      ttlMs: 10000,
      needsNetwork: true,
      depsChanged: false,
      sourceChanged: false,
      configKey: 'cfg'
    }), true);

    // Must expire once past expiresAt even if ttlMs is larger
    assert.equal(isCollectorCacheValid('cve', baseEntry, {
      nowMs: 6000,
      ttlMs: 60000,
      needsNetwork: true,
      depsChanged: false,
      sourceChanged: false,
      configKey: 'cfg'
    }), false);

    // container & polyglot must never be reused
    assert.equal(isCollectorCacheValid('container', baseEntry, {
      nowMs: 2000,
      ttlMs: 60000,
      needsNetwork: false,
      depsChanged: false,
      sourceChanged: false,
      configKey: 'cfg'
    }), false);
    assert.equal(isCollectorCacheValid('polyglot', baseEntry, {
      nowMs: 2000,
      ttlMs: 60000,
      needsNetwork: false,
      depsChanged: false,
      sourceChanged: false,
      configKey: 'cfg'
    }), false);
  });

  it('P0-04: incomplete source graph (parse errors, unresolved local import, missing entry) forces UNKNOWN and suppresses VEX not_affected', () => {
    const { REACHABILITY_STATUS, analyzeTargetReachability } = require(path.join(ROOT, 'src/features/reachability'));
    const { buildSourceImportGraph } = require(path.join(ROOT, 'src/features/reachability/source-graph.builder'));
    const { buildCycloneDxBom } = require(path.join(ROOT, 'src/features/analyze/renderers/cyclonedx.renderer'));

    const dir = makeTempDir('devcompass-p004-');
    try {
      writeFiles(dir, {
        'package.json': { name: 'broken-reach', version: '1.0.0', main: './src/missing-entry.js', dependencies: { lodash: '4.17.21' } },
        'src/index.js': "const missing = require('./does-not-exist');\nmodule.exports = missing;\n",
        'src/bad-syntax.js': "function broken( { return ; }\n"
      });

      const sg = buildSourceImportGraph(dir, { useCache: false });
      assert.equal(sg.incomplete, true);
      assert.equal(sg.coverageComplete, false);
      assert.ok(sg.parseErrorFiles.includes('src/bad-syntax.js'));
      assert.ok(sg.unresolvedLocalImports.some(u => u.specifier === './does-not-exist'));
      assert.ok(sg.missingEntryPoints.includes('./src/missing-entry.js'));

      const reach = analyzeTargetReachability({
        packageName: 'lodash',
        sourceGraph: sg,
        graph: { incomplete: false, nodes: new Map() }
      });
      assert.equal(reach.status, REACHABILITY_STATUS.UNKNOWN);
      assert.equal(reach.reachable, null);
      assert.equal(reach.scope, 'unknown');

      // CycloneDX must never emit not_affected/code_not_reachable when reachability coverage is incomplete
      const fakeIssue = {
        id: 'vuln:lodash@4.17.21:GHSA-1',
        name: 'lodash',
        version: '4.17.21',
        type: 'security',
        severity: 'HIGH',
        advisoryIds: ['GHSA-1'],
        metadata: { reachability: { status: 'not-imported', reachable: false, scope: 'none', coverageComplete: true } }
      };
      const bom = buildCycloneDxBom([fakeIssue], {
        projectName: 'broken-reach',
        projectVersion: '1.0.0',
        scanIncomplete: { reachability: true },
        reachability: { incomplete: true, coverageComplete: false }
      }, { packageJson: { dependencies: { lodash: '4.17.21' } } });
      assert.notEqual(bom.vulnerabilities[0].analysis?.state, 'not_affected');
      assert.equal(bom.vulnerabilities[0].analysis?.state, 'in_triage');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P0-05 & P2-04: runFix handles incomplete pre/post scans, plain-fix exit 2, lockfile rollback cleanup, and override restore', async () => {
    const { runFix } = require(path.join(ROOT, 'src/features/fix'));
    const { NPMExecutor } = require(path.join(ROOT, 'src/features/fix/executors/npm.executor'));
    const { restoreLatestSession } = require(path.join(ROOT, 'src/features/fix/services/fix-session.service'));

    const dir = makeTempDir('devcompass-p005-');
    const origExitCode = process.exitCode;
    try {
      // 1. Pre-fix empty issues with incomplete CVE status -> exit 2
      writeFiles(dir, { 'package.json': { name: 'fix-app', version: '1.0.0', dependencies: { minimist: '1.2.5' } } });
      const preIncomplete = await captureConsole(() => runFix({
        projectPath: dir,
        skipConfirm: true,
        analyzeOverride: async () => ({
          healthScore: 10,
          issues: [],
          metadata: { collectorStatus: { cve: { status: 'failed' } }, scanIncomplete: { cve: true } }
        })
      }));
      assert.equal(preIncomplete.value.exitCode, 2);
      assert.equal(preIncomplete.value.status, 'scan_incomplete');
      assert.equal(process.exitCode, 2);

      // 2. Plain fix (verify: false) with incomplete post-fix CVE rescan -> exit 2 and retains fix session for undo
      process.exitCode = origExitCode;
      const vulnIssue = {
        id: 'vuln:minimist@1.2.5:GHSA-1',
        ruleId: 'vuln',
        type: 'security',
        name: 'minimist',
        version: '1.2.5',
        severity: 'HIGH',
        confidence: 'high',
        advisoryIds: ['GHSA-1'],
        safeFix: true,
        fix: 'Update to 1.2.8'
      };
      let callA = 0;
      const plainIncomplete = await captureConsole(() => runFix({
        projectPath: dir,
        skipConfirm: true,
        verify: false,
        analyzeOverride: async () => (++callA === 1
          ? { healthScore: 5, issues: [vulnIssue], metadata: { collectorStatus: { cve: { status: 'complete' } }, scanIncomplete: { cve: false } } }
          : { healthScore: 9, issues: [], metadata: { collectorStatus: { cve: { status: 'skipped' } }, scanIncomplete: { cve: true } } }),
        executorOverride: {
          results: { successful: [{ success: true, action: 'update', package: 'minimist' }], failed: [], skipped: [] },
          async executeActions() {
            writeFiles(dir, { 'package.json': { name: 'fix-app', version: '1.0.0', dependencies: { minimist: '1.2.8' } } });
            return this.results;
          },
          getResults() { return this.results; },
          getSummary() { return { total: 1, successful: 1, failed: 0, skipped: 0 }; }
        }
      }));
      assert.equal(plainIncomplete.value.exitCode, 2);
      assert.equal(plainIncomplete.value.status, 'security_verification_incomplete');
      assert.ok(plainIncomplete.value.sessionId);
      const undone = restoreLatestSession(dir);
      assert.equal(undone.success, true);
      assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).dependencies.minimist, '1.2.5');

      // 3. Plain fix where _allIssuesBeforeIgnores still has the targeted CVE -> exit 2
      process.exitCode = origExitCode;
      let callB = 0;
      const postResWithHidden = { healthScore: 10, issues: [], metadata: { collectorStatus: { cve: { status: 'complete' } }, scanIncomplete: { cve: false } } };
      Object.defineProperty(postResWithHidden, '_allIssuesBeforeIgnores', { value: [vulnIssue], enumerable: false });
      const plainRemaining = await captureConsole(() => runFix({
        projectPath: dir,
        skipConfirm: true,
        verify: false,
        analyzeOverride: async () => (++callB === 1
          ? { healthScore: 5, issues: [vulnIssue], metadata: { collectorStatus: { cve: { status: 'complete' } }, scanIncomplete: { cve: false } } }
          : postResWithHidden),
        executorOverride: {
          results: { successful: [{ success: true, action: 'update', package: 'minimist' }], failed: [], skipped: [] },
          async executeActions() { return this.results; },
          getResults() { return this.results; },
          getSummary() { return { total: 1, successful: 1, failed: 0, skipped: 0 }; }
        }
      }));
      assert.equal(plainRemaining.value.exitCode, 2);
      assert.equal(plainRemaining.value.status, 'verification_failed');

      // 4. --verify rollback unlinks a lockfile that was newly created during fix
      process.exitCode = origExitCode;
      assert.equal(fs.existsSync(path.join(dir, 'package-lock.json')), false);
      const rbNewLock = await captureConsole(() => runFix({
        projectPath: dir,
        skipConfirm: true,
        verify: true,
        verifyVulnerabilities: false,
        analyzeOverride: async () => ({ healthScore: 5, issues: [vulnIssue] }),
        executorOverride: {
          results: { successful: [{ success: true, action: 'update', package: 'minimist' }], failed: [], skipped: [] },
          async executeActions() {
            writeFiles(dir, { 'package-lock.json': { lockfileVersion: 3, packages: {} } });
            return this.results;
          },
          getResults() { return this.results; },
          getSummary() { return { total: 1, successful: 1, failed: 0, skipped: 0 }; }
        },
        verifyRunner: async () => ({ passed: false, code: 1 }),
        rollbackInstallRunner: async () => {}
      }));
      assert.equal(rbNewLock.value.rolledBack, true);
      assert.equal(fs.existsSync(path.join(dir, 'package-lock.json')), false);

      // 5. executeOverride restores package.json when install fails
      const origPkgText = JSON.stringify({ name: 'fix-app', version: '1.0.0', dependencies: { minimist: '1.2.5' } }, null, 2);
      fs.writeFileSync(path.join(dir, 'package.json'), origPkgText, 'utf8');
      const exec = new NPMExecutor(dir, {
        packageManager: 'npm',
        commandRunner: () => { throw new Error('npm install failed'); }
      });
      const ovRes = exec.executeOverride('minimist', '1.2.8');
      assert.equal(ovRes.success, false);
      assert.equal(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'), origPkgText);
    } finally {
      process.exitCode = origExitCode;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P1-01: Python requirements parser supports -c constraints and flags missing & circular includes as incomplete', () => {
    const pythonAdapter = require(path.join(ROOT, 'src/features/ecosystems/adapters/python.adapter'));
    const dirMissing = makeTempDir('devcompass-py-miss-');
    const dirCycle = makeTempDir('devcompass-py-cycle-');
    try {
      writeFiles(dirMissing, {
        'requirements.txt': '-c constraints.txt\n-r missing.txt\nrequests==2.32.0\n',
        'constraints.txt': 'urllib3==2.2.2\n'
      });
      const missRes = pythonAdapter.parse(dirMissing);
      assert.equal(missRes.packages.some(p => p.name === 'urllib3' && p.version === '2.2.2'), true);
      assert.equal(missRes.incomplete, true);
      assert.match(missRes.incompleteReason, /Missing Python requirements\/constraints file: missing\.txt/);

      writeFiles(dirCycle, {
        'requirements.txt': '-r base.txt\nflask==3.0.0\n',
        'base.txt': '--requirement=requirements.txt\nclick==8.1.7\n'
      });
      const cycRes = pythonAdapter.parse(dirCycle);
      assert.equal(cycRes.incomplete, true);
      assert.match(cycRes.incompleteReason, /Circular Python include detected/);
    } finally {
      fs.rmSync(dirMissing, { recursive: true, force: true });
      fs.rmSync(dirCycle, { recursive: true, force: true });
    }
  });

  it('P1-04: container scanner flags incomplete when Linux distro (e.g. RHEL/RPM) lacks APK/DPKG DB', async () => {
    const { analyzeContainer } = require(path.join(ROOT, 'src/features/container'));
    const { inspectImageDirectory } = require(path.join(ROOT, 'src/features/container/image.tar'));
    const dir = makeTempDir('devcompass-p104-rpm-');
    try {
      writeFiles(dir, {
        'etc/os-release': 'ID="rhel"\nVERSION_ID="9.4"\nPRETTY_NAME="Red Hat Enterprise Linux 9.4"\n'
      });
      const inv = await inspectImageDirectory(dir);
      assert.equal(inv.distro.id, 'rhel');
      assert.equal(inv.hasSupportedPkgDb, false);

      const report = await analyzeContainer(dir, { offline: true, useCache: false });
      assert.equal(report.incomplete, true);
      assert.ok(report.incompleteReasons.some(r => /RPM packages|no supported OS package database/i.test(r)));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P1-05: oxc-parser loads lazily and unavailable native parser yields incomplete without crashing analyze', () => {
    const Module = require('module');
    const astScannerPath = path.join(ROOT, 'src/features/unused/ast-code.scanner');
    const sgBuilderPath = path.join(ROOT, 'src/features/reachability/source-graph.builder');
    const dir = makeTempDir('devcompass-p105-lazy-');
    const origLoad = Module._load;

    try {
      writeFiles(dir, {
        'package.json': { name: 'lazy-oxc', version: '1.0.0' },
        'src/index.js': 'export const ok = 1;\n'
      });

      const scanner = require(astScannerPath);
      const { buildSourceImportGraph } = require(sgBuilderPath);
      scanner._resetOxcParserCache();

      Module._load = function (request, parent, isMain) {
        if (request === 'oxc-parser') {
          const err = new Error('Simulated WDAC native block');
          err.code = 'ERR_DLOPEN_FAILED';
          throw err;
        }
        return origLoad.call(this, request, parent, isMain);
      };

      const sg = buildSourceImportGraph(dir, { useCache: false });
      assert.equal(sg.parserUnavailable, true);
      assert.equal(sg.incomplete, true);
      assert.equal(sg.coverageComplete, false);
      assert.match(sg.incompleteReason, /Simulated WDAC native block/);

      const astUnused = scanner.scanAstUnusedCode(dir, { useCache: false });
      assert.equal(astUnused.parserUnavailable, true);
      assert.equal(astUnused.incomplete, true);
    } finally {
      Module._load = origLoad;
      require(astScannerPath)._resetOxcParserCache();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P1-08, P2-02, P2-03, P2-05, P2-10: release gating, single signal owner, exit 3, partial batch/audit incomplete, CI matrix', async () => {
    const releaseYml = fs.readFileSync(path.join(ROOT, '.github/workflows/release.yml'), 'utf8');
    const ciYml = fs.readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8');
    const actionYml = fs.readFileSync(path.join(ROOT, 'action.yml'), 'utf8');

    assert.match(releaseYml, /npm@11\.11\.0/);
    assert.match(releaseYml, /check-runs/);
    assert.match(releaseYml, /npm run test:coverage && npm run test:aggressive/);
    assert.match(ciYml, /20\.19\.0/);
    assert.match(ciYml, /22\.12\.0/);
    const pkgVer = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
    assert.match(actionYml, new RegExp(`default:\\s*'${pkgVer.replace(/\./g, '\\.')}'`));
    assert.match(actionYml, /--allow-incomplete/);

    // P2-03: unknown CLI flag & failing ai ask command exit 3
    const home = makeTempDir('devcompass-p203-home-');
    try {
      const env = { ...process.env, HOME: home, DEVCOMPASS_HOME: home, NO_COLOR: '1', FORCE_COLOR: '0' };
      const badFlag = spawnSync(process.execPath, [BIN, 'analyze', '--nonexistent-flag'], { encoding: 'utf8', env });
      assert.equal(badFlag.status, 3);

      const proj = makeTempDir('devcompass-p203-proj-');
      try {
        writeFiles(proj, { 'package.json': { name: 'ai-err', version: '1.0.0' } });
        const aiErr = spawnSync(process.execPath, [BIN, 'ai', 'ask', 'hello', '-p', proj], { encoding: 'utf8', env });
        assert.equal(aiErr.status, 3);
      } finally {
        fs.rmSync(proj, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }

    // P2-05: partial fetchBatch and npm audit error mark analyzeSupplyChain incomplete
    const registryClient = require(path.join(ROOT, 'src/shared/services/registry-client'));
    const dynamicSecurity = require(path.join(ROOT, 'src/features/quality/dynamic-security.service'));
    const { analyzeSupplyChain } = require(path.join(ROOT, 'src/features/security/supply-chain.analyzer'));
    const origFetchBatch = registryClient.fetchBatch;
    const origCheckTypo = dynamicSecurity.checkTyposquattingRisk;
    const origRunAudit = dynamicSecurity.runNpmAudit;

    try {
      dynamicSecurity.checkTyposquattingRisk = async () => null;
      dynamicSecurity.runNpmAudit = async () => ({ vulnerabilities: [], summary: { total: 0 } });
      registryClient.fetchBatch = async () => new Map([['present-pkg', { name: 'present-pkg', time: {}, versions: {} }]]);

      const partialBatch = await analyzeSupplyChain('/tmp', { 'present-pkg': '1.0.0', 'missing-meta-pkg': '1.0.0' });
      assert.equal(partialBatch.incomplete, true);
      assert.match(partialBatch.incompleteReason, /1\/2 packages checked/);

      const parsedAuditErr = dynamicSecurity.parseAuditData({ error: { code: 'ENOTFOUND', summary: 'network unreachable' } });
      assert.equal(parsedAuditErr.incomplete, true);
      assert.match(parsedAuditErr.incompleteReason, /network unreachable/);
    } finally {
      registryClient.fetchBatch = origFetchBatch;
      dynamicSecurity.checkTyposquattingRisk = origCheckTypo;
      dynamicSecurity.runNpmAudit = origRunAudit;
    }
  });
});

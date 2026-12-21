// test/unit/step37-v701-audit-stabilization.test.js
// Comprehensive regression & adversarial test suite covering all v7.0.1 audit
// findings (P0-01..P0-06, P1-01..P1-10, P2-01..P2-04) and the acceptance matrix.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '../..');
const BIN = path.join(ROOT, 'bin', 'devcompass.js');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeUstarBlock(name, contentBuf) {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, Math.min(100, Buffer.byteLength(name)), 'utf8');
  header.write('0000644\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(`${contentBuf.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii');
  header.write('        ', 148, 8, 'ascii');
  header.write('0', 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i];
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  const pad = contentBuf.length % 512 === 0 ? 0 : 512 - (contentBuf.length % 512);
  return Buffer.concat([header, contentBuf, Buffer.alloc(pad, 0)]);
}

function withTempHome(fn) {
  const home = makeTempDir('devcompass-v701-home-');
  const prevHome = process.env.DEVCOMPASS_HOME;
  process.env.DEVCOMPASS_HOME = home;
  const cleanup = () => {
    for (const modPath of [
      'src/features/monitor',
      'src/features/team',
      'src/features/cve/snapshot-store',
      'src/features/cve/database'
    ]) {
      try { require(path.join(ROOT, modPath)).close(); } catch { /* ignore */ }
    }
    if (prevHome === undefined) delete process.env.DEVCOMPASS_HOME;
    else process.env.DEVCOMPASS_HOME = prevHome;
    fs.rmSync(home, { recursive: true, force: true });
  };
  return Promise.resolve()
    .then(() => fn(home))
    .finally(cleanup);
}

describe('Step 37 (v7.0.1 Audit Stabilization): P0-01..P0-06, P1-01..P1-10 & P2-01..P2-04', () => {
  it('P0-01 & P1-07: protect guard covers aliases/manifest/frozen/workspace, preserves PM+flags, handles rollback, and redacts audit secrets', async () => {
    await withTempHome(async (home) => {
      const proj = makeTempDir('devcompass-p001-proj-');
      const protect = require(path.join(ROOT, 'src/features/protect'));
      try {
        fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({
          name: 'guard-app',
          version: '1.0.0',
          dependencies: { 'safe-pkg': '1.0.0' }
        }));
        fs.writeFileSync(path.join(proj, 'package-lock.json'), JSON.stringify({
          name: 'guard-app',
          version: '1.0.0',
          lockfileVersion: 3,
          packages: {
            '': { name: 'guard-app', version: '1.0.0', dependencies: { 'safe-pkg': '1.0.0' } },
            'node_modules/safe-pkg': { version: '1.0.0', integrity: 'sha512-safeAAA=' }
          }
        }));

        // Arg classification coverage across PMs & modes
        assert.equal(protect.extractSpecsFromPmArgs('npm', ['ci']).mode, 'install-manifest');
        assert.equal(protect.extractSpecsFromPmArgs('npm', ['ci']).frozenLockfile, true);
        assert.equal(protect.extractSpecsFromPmArgs('npm', ['install']).mode, 'install-manifest');
        assert.equal(protect.extractSpecsFromPmArgs('npm', ['isnt', 'lodash']).mode, 'install-specs');
        assert.equal(protect.extractSpecsFromPmArgs('pnpm', ['install', '--frozen-lockfile']).mode, 'install-manifest');
        assert.equal(protect.extractSpecsFromPmArgs('yarn', ['install', '--immutable']).frozenLockfile, true);
        assert.equal(protect.extractSpecsFromPmArgs('bun', ['add', '--filter', 'web', 'zod']).mode, 'install-specs');
        assert.deepEqual(protect.extractSpecsFromPmArgs('bun', ['add', '--filter', 'web', 'zod']).specs, ['zod']);
        assert.equal(protect.extractSpecsFromPmArgs('npm', ['install', '-g', 'evil']).mode, 'ambiguous');
        assert.equal(protect.extractSpecsFromPmArgs('npm', ['totally-unknown-verb']).mode, 'ambiguous');
        assert.equal(protect.extractSpecsFromPmArgs('npm', ['install', '--registry', 'https://a.test', '--registry', 'https://b.test', 'x']).mode, 'ambiguous');
        assert.equal(protect.extractSpecsFromPmArgs('npm', ['run', 'test']).mode, 'passthrough');
        assert.equal(protect.extractSpecsFromPmArgs('npm', ['--version']).mode, 'passthrough');
        assert.deepEqual(protect.extractSpecsFromPmArgs('npm', ['install', '--workspace', 'app', '--', 'lodash']).specs, ['lodash']);

        // Ambiguous command must fail closed with zero installer invocations
        let called = false;
        const ambigRes = await protect.runProtectedInstall('npm', ['install', '-g', 'foo'], {
          projectPath: proj,
          pmRunner: async () => { called = true; },
          installRunner: async () => { called = true; }
        });
        assert.equal(called, false);
        assert.equal(ambigRes.executed, false);
        assert.equal(ambigRes.verdict, 'block');
        assert.equal(ambigRes.exitCode, 3);

        // Manifest-only install screens lockfile packages & refuses on blocked finding
        const mockPackument = (name) => async () => ({
          found: true,
          packument: {
            name,
            'dist-tags': { latest: '1.0.0' },
            time: { created: '2020-01-01T00:00:00.000Z', '1.0.0': '2020-01-01T00:00:00.000Z' },
            versions: {
              '1.0.0': {
                name,
                version: '1.0.0',
                license: 'MIT',
                dist: { integrity: 'sha512-safeAAA=' }
              }
            }
          }
        });
        let manifestRan = false;
        const blockedManifest = await protect.runProtectedInstall('npm', ['ci'], {
          projectPath: proj,
          silent: true,
          fetchPackument: mockPackument('safe-pkg'),
          queryOsv: async () => ({
            vulnerabilities: [{ id: 'GHSA-crit-1', severity: 'CRITICAL', summary: 'RCE in safe-pkg' }]
          }),
          annotateExploits: async v => v,
          checkTyposquat: async () => null,
          installRunner: async () => { manifestRan = true; }
        });
        assert.equal(manifestRan, false, 'npm ci must not execute when lockfile dependency fails screening');
        assert.equal(blockedManifest.verdict, 'block');
        assert.equal(blockedManifest.mode, 'install-manifest');

        // Wrapper PM (`pnpm`) and allowed passthrough flags (`--tag`, `--workspace`) preserved on execution
        const pnpmProj = makeTempDir('devcompass-p001-pnpm-');
        let executedBin = null;
        let executedArgs = null;
        try {
          fs.writeFileSync(path.join(pnpmProj, 'package.json'), JSON.stringify({ name: 'pnpm-app', version: '1.0.0' }));
          fs.writeFileSync(path.join(pnpmProj, 'package-lock.json'), JSON.stringify({ name: 'pnpm-app', version: '1.0.0', lockfileVersion: 3, packages: { '': { name: 'pnpm-app', version: '1.0.0' } } }));
          const goodInstall = await protect.runProtectedInstall('pnpm', ['add', '--workspace', 'web', '--tag', 'latest', 'good-pkg@1.0.0'], {
            projectPath: pnpmProj,
            silent: true,
            fetchPackument: mockPackument('good-pkg'),
            queryOsv: async () => ({ vulnerabilities: [] }),
            annotateExploits: async v => v,
            checkTyposquat: async () => null,
            resolveTree: async () => ({
              ok: true,
              nodes: [{ id: 'good-pkg@1.0.0', name: 'good-pkg', version: '1.0.0', integrity: 'sha512-safeAAA=' }],
              occurrences: new Map([['good-pkg@1.0.0', [{ id: 'good-pkg@1.0.0', name: 'good-pkg', version: '1.0.0', path: 'node_modules/good-pkg', integrity: 'sha512-safeAAA=' }]]]),
              expectedIntegrities: new Map([['good-pkg@1.0.0', 'sha512-safeAAA=']])
            }),
            installRunner: async (bin, args) => {
              executedBin = bin;
              executedArgs = args;
              fs.writeFileSync(path.join(pnpmProj, 'package.json'), JSON.stringify({ name: 'pnpm-app', version: '1.0.0', dependencies: { 'good-pkg': '1.0.0' } }));
              fs.writeFileSync(path.join(pnpmProj, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\npackages:\n  good-pkg@1.0.0:\n    resolution: {integrity: sha512-safeAAA=}\n");
            }
          });
          assert.equal(goodInstall.executed, true);
          assert.equal(executedBin, 'pnpm', 'wrapper PM must be preserved rather than overridden by npm lockfile');
          assert.ok(executedArgs.includes('--workspace') && executedArgs.includes('web'));
          assert.ok(executedArgs.includes('--tag') && executedArgs.includes('latest'));
          assert.ok(executedArgs.includes('--ignore-scripts'));
        } finally {
          fs.rmSync(pnpmProj, { recursive: true, force: true });
        }

        // Mid-install failure distinguishes manifestRestored vs dependencyRollbackExact
        const failRes = await protect.runProtectedInstall('npm', ['install', 'good-pkg@1.0.0'], {
          projectPath: proj,
          silent: true,
          fetchPackument: mockPackument('good-pkg'),
          queryOsv: async () => ({ vulnerabilities: [] }),
          annotateExploits: async v => v,
          checkTyposquat: async () => null,
          resolveTree: async () => ({
            ok: true,
            nodes: [{ id: 'good-pkg@1.0.0', name: 'good-pkg', version: '1.0.0', integrity: 'sha512-safeAAA=' }],
            occurrences: new Map(),
            expectedIntegrities: new Map([['good-pkg@1.0.0', 'sha512-safeAAA=']])
          }),
          installRunner: async () => {
            fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'corrupted' }));
            throw new Error('simulated mid-install crash');
          },
          rollbackRunner: async () => { throw new Error('simulated rollback failure'); }
        });
        assert.equal(failRes.recovery.manifestRestored, true);
        assert.equal(failRes.recovery.dependencyRollbackExact, false);
        assert.equal(failRes.recovery.dependencyStateRestored, false);
        assert.equal(JSON.parse(fs.readFileSync(path.join(proj, 'package.json'), 'utf8')).name, 'guard-app');

        // P1-07 secret redaction in audit ledger & 0600 permissions
        await protect.runProtectedInstall('npm', [
          'install',
          '--registry', 'https://alice:ghp_SuperSecretToken987654321@npm.internal.test',
          '--token', 'npm_SuperSecretNpmToken1234567890',
          '--_authToken=BearerVerySecretABC123',
          'http://bad.example/x.tgz'
        ], {
          projectPath: proj,
          silent: true,
          installRunner: async () => {}
        });
        const auditRaw = fs.readFileSync(protect.getAuditLogPath(), 'utf8');
        assert.ok(!auditRaw.includes('ghp_SuperSecretToken987654321'));
        assert.ok(!auditRaw.includes('npm_SuperSecretNpmToken1234567890'));
        assert.ok(!auditRaw.includes('BearerVerySecretABC123'));
        assert.ok(auditRaw.includes('[REDACTED]'));
        if (process.platform !== 'win32') {
          assert.equal(fs.statSync(protect.getAuditLogPath()).mode & 0o777, 0o600);
        }

        // Expanded bash/zsh shim intercepts ci, it, clean-install & leading flags
        const shim = protect.generateProtectShim({ packageManager: 'npm', shell: 'bash' });
        assert.match(shim, /\bci\b/);
        assert.match(shim, /\bclean-install\b/);
        assert.match(shim, /--workspace\|-w/);
      } finally {
        fs.rmSync(proj, { recursive: true, force: true });
      }
    });
  });

  it('P0-02 & P1-08: cross-lang reachability fixes all 3 reproduced false negatives, fails conservative on gaps, and never suppresses unknown in VEX/policy', () => {
    const { analyzeCrossLangReachability } = require(path.join(ROOT, 'src/features/reachability'));
    const { buildCycloneDxBom } = require(path.join(ROOT, 'src/features/analyze/renderers/cyclonedx.renderer'));
    const { evaluatePolicy } = require(path.join(ROOT, 'src/core/services/policy-gate'));
    const dir = makeTempDir('devcompass-p002-');
    try {
      // Probe 1: PyYAML distribution imported as `yaml`
      const p1 = path.join(dir, 'probe1');
      fs.mkdirSync(p1, { recursive: true });
      fs.writeFileSync(path.join(p1, 'app.py'), 'import yaml\nprint(yaml.load("a: 1"))\n');
      const r1 = analyzeCrossLangReachability(p1, { lang: 'python', targets: [{ name: 'PyYAML', symbols: ['load'] }] });
      assert.equal(r1.findings[0].status, 'function-reachable');
      assert.equal(r1.findings[0].reachable, true);
      assert.equal(r1.findings[0].exploitable, false);

      // Probe 2: Parenthesized multiline Python import
      const p2 = path.join(dir, 'probe2');
      fs.mkdirSync(p2, { recursive: true });
      fs.writeFileSync(path.join(p2, 'app.py'), 'from yaml import (\n  safe_load,\n  load as yload,\n)\nyload("a: 1")\n');
      const r2 = analyzeCrossLangReachability(p2, { lang: 'python', targets: [{ name: 'PyYAML', symbols: ['load'] }] });
      assert.equal(r2.findings[0].status, 'function-reachable');
      assert.equal(r2.findings[0].reachable, true);

      // Probe 3: Go dot import followed by unqualified function call
      const p3 = path.join(dir, 'probe3');
      fs.mkdirSync(p3, { recursive: true });
      fs.writeFileSync(path.join(p3, 'main.go'), 'package main\nimport . "gopkg.in/yaml.v3"\nfunc main() { Unmarshal(nil, nil) }\n');
      const r3 = analyzeCrossLangReachability(p3, { lang: 'go', targets: [{ name: 'gopkg.in/yaml.v3', symbols: ['Unmarshal'] }] });
      assert.equal(r3.findings[0].status, 'function-reachable');
      assert.equal(r3.findings[0].reachable, true);

      // Comments/strings never trigger false positives; JS fallback marks unknown
      const p4 = path.join(dir, 'probe4');
      fs.mkdirSync(p4, { recursive: true });
      fs.writeFileSync(path.join(p4, 'app.py'), '# import requests\ndoc = """\nfrom requests import get\nget("x")\n"""\n');
      const r4 = analyzeCrossLangReachability(p4, { lang: 'python', useNativeParser: false, targets: [{ name: 'requests', symbols: ['get'] }] });
      assert.equal(r4.parserMode, 'js-heuristic');
      assert.equal(r4.findings[0].status, 'unknown');
      assert.equal(r4.findings[0].reachable, null);
      assert.equal(r4.findings[0].coverageComplete, false);
      assert.ok(r4.findings[0].coverageReasons.includes('js-heuristic-parser'));

      // Re-export across local Python modules
      const p5 = path.join(dir, 'probe5');
      fs.mkdirSync(p5, { recursive: true });
      fs.writeFileSync(path.join(p5, 'helpers.py'), 'from yaml import load\n');
      fs.writeFileSync(path.join(p5, 'main.py'), 'from helpers import load\nload("x: 1")\n');
      const r5 = analyzeCrossLangReachability(p5, { lang: 'python', targets: [{ name: 'PyYAML', symbols: ['load'] }] });
      assert.equal(r5.findings[0].status, 'function-reachable');

      // Syntax error, file cap, missing entrypoint -> ALWAYS unknown with coverageComplete=false
      const p6 = path.join(dir, 'probe6');
      fs.mkdirSync(p6, { recursive: true });
      fs.writeFileSync(path.join(p6, 'bad.py'), 'def broken(:\n  pass\n');
      fs.writeFileSync(path.join(p6, 'ok.py'), 'x = 1\n');
      const rSyntax = analyzeCrossLangReachability(p6, { lang: 'python', assumeClosedWorld: true, targets: [{ name: 'requests' }] });
      assert.equal(rSyntax.findings[0].status, 'unknown');
      assert.equal(rSyntax.findings[0].coverageComplete, false);
      assert.ok(rSyntax.coverageReasons.some(c => c.startsWith('parse-errors')));

      const rCap = analyzeCrossLangReachability(p6, { lang: 'python', maxFiles: 1, assumeClosedWorld: true, targets: [{ name: 'requests' }] });
      assert.equal(rCap.findings[0].status, 'unknown');
      assert.ok(rCap.coverageReasons.some(c => c.startsWith('file-cap-reached')));

      const rEntry = analyzeCrossLangReachability(p5, { lang: 'python', entrypoints: ['missing.py'], assumeClosedWorld: true, targets: [{ name: 'requests' }] });
      assert.equal(rEntry.findings[0].status, 'unknown');
      assert.ok(rEntry.coverageReasons.some(c => c.startsWith('missing-entrypoints')));

      // Go build constraint, blank import, reflection, syntax error -> unknown
      const pGo = path.join(dir, 'probe-go');
      fs.mkdirSync(pGo, { recursive: true });
      fs.writeFileSync(path.join(pGo, 'bad.go'), '//go:build linux\npackage main\nimport _ "net/http/pprof"\nfunc main() { _ = "yaml.Unmarshal(" \n');
      const rGo = analyzeCrossLangReachability(pGo, { lang: 'go', targets: [{ name: 'gopkg.in/yaml.v3', symbols: ['Unmarshal'] }] });
      assert.equal(rGo.findings[0].status, 'unknown');
      assert.equal(rGo.findings[0].coverageComplete, false);
      assert.ok(rGo.coverageReasons.includes('build-constraints-present'));
      assert.ok(rGo.coverageReasons.includes('blank-import-init-side-effects'));
      assert.ok(rGo.coverageReasons.includes('parse-errors'));

      // Unknown reachability NEVER produces VEX `not_affected` and NEVER waives --reachable-only
      const issueUnknown = {
        id: 'polyglot-vuln:PyPI:requests@2.0.0',
        ruleId: 'polyglot-vuln',
        name: 'requests',
        version: '2.0.0',
        type: 'security',
        severity: 'HIGH',
        advisoryIds: ['GHSA-xxxx'],
        source: 'OSV',
        metadata: { ecosystem: 'PyPI', reachability: r4.findings[0] }
      };
      const bom = buildCycloneDxBom([issueUnknown], { projectName: 'py', projectVersion: '1.0.0', reachability: { coverageComplete: false, incomplete: true } }, {});
      assert.notEqual(bom.vulnerabilities[0].analysis?.state, 'not_affected');
      const pol = evaluatePolicy([issueUnknown], { failOn: 'high', reachableOnly: true });
      assert.equal(pol.exitCode, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P0-03 & P1-06: monitor reads canonical coverage, retains complete baseline on incomplete/scope-shrink, emits distinct events, deduplicates, and retries webhooks', async () => {
    await withTempHome(async () => {
      const proj = makeTempDir('devcompass-p003-proj-');
      const monitor = require(path.join(ROOT, 'src/features/monitor'));
      try {
        fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'mon-p003', version: '1.0.0' }));

        // Initial complete baseline with 1 finding across [cve, security, security-local]
        await monitor.watchProject(proj, {
          analyzeFn: async () => ({
            healthScore: 5,
            exitCode: 1,
            issues: [{ id: 'vuln:a@1.0.0:CVE-1', ruleId: 'vuln', name: 'a', version: '1.0.0', type: 'security', severity: 'HIGH', metadata: { knownExploited: false } }],
            metadata: {
              projectName: 'mon-p003',
              coverage: { schemaVersion: 1, status: 'complete', complete: true, allChecksComplete: true, completed: ['cve', 'security', 'security-local'], gaps: [] }
            }
          })
        });

        // Incomplete check (only metadata.coverage.complete=false; metadata.incomplete omitted!)
        let hookAttempts = 0;
        const incCheck = await monitor.checkWatch(proj, {
          idempotencyKey: 'run-inc-1',
          webhookUrl: 'https://hooks.example.com/dc',
          webhookBaseDelayMs: 0,
          sleepFn: async () => {},
          webhookPost: async () => {
            hookAttempts++;
            if (hookAttempts < 2) return { status: 503 };
            return { status: 200 };
          },
          analyzeFn: async () => ({
            healthScore: 10,
            exitCode: 2,
            issues: [], // looks clean because CVE collector failed!
            metadata: {
              projectName: 'mon-p003',
              coverage: { schemaVersion: 1, status: 'incomplete', complete: false, allChecksComplete: false, completed: ['security-local'], skipped: ['cve'], gaps: ['cve'] }
            }
          })
        });
        assert.equal(incCheck.incomplete, true);
        assert.equal(incCheck.baselineRetained, true);
        assert.equal(incCheck.drift.summary.resolvedFindings, 0, 'incomplete scan must never resolve findings');
        assert.equal(incCheck.exitCode, 2);
        assert.equal(hookAttempts, 2, 'webhook must retry transient 503');

        // Idempotent replay with same idempotencyKey does not double-emit events
        const dup = await monitor.checkWatch(proj, { idempotencyKey: 'run-inc-1', analyzeFn: async () => { throw new Error('must not run'); } });
        assert.equal(dup.duplicate, true);

        const stAfterInc = monitor.getWatchStatus(proj);
        assert.equal(stAfterInc.baseline.issues.length, 1, 'complete baseline must be preserved');
        assert.equal(stAfterInc.lastAttempt.incomplete, true);
        assert.equal(stAfterInc.scanSequence, 2);

        // Webhook permanent failure records delivery-failure event
        const dlvFail = await monitor.checkWatch(proj, {
          webhookUrl: 'https://hooks.example.com/dc',
          webhookRetries: 1,
          webhookBaseDelayMs: 0,
          sleepFn: async () => {},
          webhookPost: async () => { throw new Error('ECONNRESET'); },
          analyzeFn: async () => ({
            healthScore: 10,
            exitCode: 2,
            issues: [],
            metadata: { projectName: 'mon-p003', coverage: { complete: false, status: 'incomplete', gaps: ['cve'] } }
          })
        });
        assert.equal(dlvFail.webhook.ok, false);
        assert.ok(monitor.getDriftEvents(incCheck.watchId).some(e => e.drift_type === 'delivery-failure'));

        // Restoring complete coverage genuinely resolves finding & emits recovery
        const recCheck = await monitor.checkWatch(proj, {
          analyzeFn: async () => ({
            healthScore: 10,
            exitCode: 0,
            issues: [],
            metadata: {
              projectName: 'mon-p003',
              coverage: { schemaVersion: 1, status: 'complete', complete: true, allChecksComplete: true, completed: ['cve', 'security', 'security-local'], gaps: [] }
            }
          })
        });
        assert.equal(recCheck.incomplete, false);
        assert.equal(recCheck.baselineUpdated, true);
        assert.equal(recCheck.recoveredFromIncomplete, true);
        assert.equal(recCheck.drift.summary.resolvedFindings, 1);
        const evTypes = new Set(monitor.getDriftEvents(recCheck.watchId).map(e => e.drift_type));
        assert.ok(evTypes.has('incomplete'));
        assert.ok(evTypes.has('resolved'));
        assert.ok(evTypes.has('recovery'));

        // Opt-in scheduler starts and stops cleanly
        const sched = monitor.startMonitorScheduler(proj, { intervalMs: 60000 });
        sched.stop();
      } finally {
        fs.rmSync(proj, { recursive: true, force: true });
      }
    });
  });

  it('P0-04: EffectivePolicy validates schemas, enforces org+team floors/waivers/requiredChecks, freezes result, and distinguishes policy explain vs check', () => {
    const { validateOrgPolicy, resolveEffectivePolicy, evaluateHierarchicalPolicy } = require(path.join(ROOT, 'src/core/config/org-policy'));
    const dir = makeTempDir('devcompass-p004-');
    const home = makeTempDir('devcompass-p004-home-');
    const env = { ...process.env, HOME: home, DEVCOMPASS_HOME: home, NO_COLOR: '1' };
    try {
      // Schema rejection
      assert.throws(() => validateOrgPolicy({ bogusKey: true }), /unknown key/i);
      assert.throws(() => validateOrgPolicy({ minFailOn: 'extreme' }), /must be one of/i);
      assert.throws(() => validateOrgPolicy({ maxWaiverDays: -5 }), /non-negative integer/i);
      assert.throws(() => validateOrgPolicy({ requiresStrict: 'yes' }), /boolean/i);

      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'pol-app', version: '1.0.0', license: 'MIT', dependencies: { minimist: '1.2.8' } }));
      fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({
        name: 'pol-app',
        version: '1.0.0',
        lockfileVersion: 3,
        packages: { '': { name: 'pol-app', version: '1.0.0', license: 'MIT', dependencies: { minimist: '1.2.8' } }, 'node_modules/minimist': { version: '1.2.8', license: 'MIT' } }
      }));
      fs.writeFileSync(path.join(dir, 'devcompass.config.json'), JSON.stringify({
        failOn: { severity: 'critical' },
        checks: { reachability: { enabled: false } },
        ignore: [
          {
            id: 'vuln:minimist@1.2.8:GHSA-1',
            reason: 'temp',
            approvedBy: 'bob',
            scope: 'other-service',
            expires: new Date(Date.now() + 45 * 86400 * 1000).toISOString().slice(0, 10)
          }
        ]
      }));

      const orgPolicy = {
        minFailOn: 'high',
        requiresStrict: true,
        requiredChecks: ['reachability'],
        bannedLicenses: ['AGPL-3.0'],
        requireWaiverApprover: true,
        allowedApprovers: ['alice', 'sec-team'],
        maxWaiverDays: 60
      };
      const teamPolicy = {
        maxWaiverDays: 30, // stricter than org!
        unwaivablePackages: ['minimist']
      };

      assert.throws(() => resolveEffectivePolicy({
        projectPath: dir,
        orgPolicy,
        teamPolicy,
        cliOptions: { allowIncomplete: true }
      }), /prohibited/i);

      const eff = resolveEffectivePolicy({
        projectPath: dir,
        orgPolicy,
        teamPolicy,
        cliOptions: { failOn: 'critical', includeReachability: false }
      });
      assert.equal(Object.isFrozen(eff), true);
      assert.equal(eff.failOn, 'high');
      assert.equal(eff.requiresStrict, true);
      assert.equal(eff.allowIncomplete, false);
      assert.ok(eff.disabledMandatoryChecks.includes('reachability'));
      assert.ok(eff.waiverViolations.some(v => /prohibited/i.test(v)), 'team unwaivablePackages enforced');
      assert.ok(eff.waiverViolations.some(v => /allowed approvers/i.test(v)));
      assert.ok(eff.waiverViolations.some(v => /scope/i.test(v)));
      assert.ok(eff.waiverViolations.some(v => /30 day/i.test(v)), 'stricter team maxWaiverDays enforced');

      // Parity between evaluateHierarchicalPolicy(scanResult) and policy CLI
      const synthScan = {
        issues: [{ id: 'vuln:x@1:CVE-1', name: 'x', version: '1', type: 'security', severity: 'HIGH', metadata: {} }],
        metadata: { coverage: { complete: true, status: 'complete', allChecksComplete: true, gaps: [] } }
      };
      const evalRes = evaluateHierarchicalPolicy({ projectPath: dir, orgPolicy, scanResult: synthScan });
      assert.equal(evalRes.scanDecision.exitCode, 1);
      assert.equal(evalRes.compliant, false);

      // CLI `policy explain` vs `policy check --offline`
      const orgPath = path.join(dir, 'org.json');
      fs.writeFileSync(orgPath, JSON.stringify({ minFailOn: 'high', requiresStrict: true }));
      const explainCli = spawnSync(process.execPath, [BIN, 'policy', 'explain', dir, '--org-policy', orgPath, '--json'], { encoding: 'utf8', env });
      const explainJson = JSON.parse(explainCli.stdout);
      assert.equal(explainJson.mode, 'explain');
      assert.equal(explainJson.scanDecision, undefined);

      const checkCli = spawnSync(process.execPath, [BIN, 'policy', 'check', dir, '--org-policy', orgPath, '--offline', '--json'], { encoding: 'utf8', env });
      const checkJson = JSON.parse(checkCli.stdout);
      assert.equal(checkJson.mode, 'scan-check');
      assert.equal(checkJson.scanDecision.evaluated, true);
      assert.equal(checkCli.status, 2, 'offline incomplete strict scan must fail closed with exit 2');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('P0-05 & P1-10: release evidence bundle v2 separates integrity vs HMAC/Ed25519 auth, preserves CLI exitCode, and replays full inputs deterministically', async () => {
    await withTempHome(async (home) => {
      const proj = makeTempDir('devcompass-p005-proj-');
      const { createEvidenceBundle, verifyEvidenceBundle, replayEvidenceBundle } = require(path.join(ROOT, 'src/features/release'));
      const provider = require(path.join(ROOT, 'src/features/cve/github-advisory.provider'));
      const env = { ...process.env, HOME: home, DEVCOMPASS_HOME: home, NO_COLOR: '1' };
      try {
        fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'rel-app', version: '1.0.0', license: 'MIT', dependencies: { 'copyleft-lib': '1.0.0' } }));
        fs.writeFileSync(path.join(proj, 'package-lock.json'), JSON.stringify({
          name: 'rel-app',
          version: '1.0.0',
          lockfileVersion: 3,
          packages: {
            '': { name: 'rel-app', version: '1.0.0', license: 'MIT', dependencies: { 'copyleft-lib': '1.0.0' } },
            'node_modules/copyleft-lib': { version: '1.0.0', license: 'GPL-3.0-only' }
          }
        }));

        // Seed local snapshot so offline bundle captures generation + digest
        provider.ingestOsvRecords([{
          id: 'GHSA-rel-1',
          severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H' }],
          affected: [{ package: { ecosystem: 'npm', name: 'copyleft-lib' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '2.0.0' }] }] }]
        }], { generationId: 'gen-rel-1' });

        // Unsigned bundle: integrityValid=true, authenticated=false; requireSignature fails!
        const unsignedBundle = await createEvidenceBundle(proj, { offline: true, failOnLicenses: ['GPL-3.0'] });
        assert.equal(unsignedBundle.schemaVersion, 2);
        assert.equal(unsignedBundle.artifacts.analysis.exitCode, 1);
        assert.ok(unsignedBundle.artifacts.advisoryIndex.advisoryContentDigest);
        assert.ok(unsignedBundle.artifacts.policyInputs.packages.some(p => p.license === 'GPL-3.0-only'));

        const vUnsigned = verifyEvidenceBundle(unsignedBundle);
        assert.equal(vUnsigned.valid, true);
        assert.equal(vUnsigned.integrityValid, true);
        assert.equal(vUnsigned.signaturePresent, false);
        assert.equal(vUnsigned.authenticated, false);

        const vReqSig = verifyEvidenceBundle(unsignedBundle, { requireSignature: true });
        assert.equal(vReqSig.valid, false);
        assert.equal(vReqSig.integrityValid, true);

        // Deterministic replay matches original exitCode=1 from full package inventory license gate!
        const repLicense = replayEvidenceBundle(unsignedBundle);
        assert.equal(repLicense.valid, true);
        assert.equal(repLicense.originalExitCode, 1);
        assert.equal(repLicense.replayedExitCode, 1);
        assert.equal(repLicense.match, true);
        assert.equal(repLicense.deterministicMatch, true);

        // Policy override reported distinctly
        const repOverride = replayEvidenceBundle(unsignedBundle, { failOnLicenses: [] });
        assert.equal(repOverride.overrideApplied, true);
        assert.equal(repOverride.deterministicMatch, null);

        // Advisory generation mismatch surfaced
        const repGenMismatch = replayEvidenceBundle(unsignedBundle, null, { expectedAdvisoryGeneration: 'gen-other' });
        assert.equal(repGenMismatch.advisoryGenerationMismatch, true);

        // Ed25519 + HMAC-SHA256 + keyId verification
        const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
        const signed = await createEvidenceBundle(proj, {
          offline: true,
          failOn: 'high',
          hmacSecret: 'hmac-k1',
          ed25519PrivateKey: privateKey,
          keyId: 'release-key-2026'
        });
        const vSignedOk = verifyEvidenceBundle(signed, { hmacSecret: 'hmac-k1', ed25519PublicKey: publicKey, expectedKeyId: 'release-key-2026', requireSignature: true });
        assert.equal(vSignedOk.valid, true);
        assert.equal(vSignedOk.authenticated, true);
        assert.equal(verifyEvidenceBundle(signed, { hmacSecret: 'wrong', ed25519PublicKey: publicKey }).valid, false);
        assert.equal(verifyEvidenceBundle(signed, { hmacSecret: 'hmac-k1', ed25519PublicKey: publicKey, expectedKeyId: 'wrong-kid' }).valid, false);

        // Malformed / unknown schemaVersion rejected
        assert.equal(verifyEvidenceBundle({ schemaVersion: 99, manifest: {}, artifacts: {} }).valid, false);
        const missingArt = JSON.parse(JSON.stringify(unsignedBundle));
        delete missingArt.artifacts.policyInputs;
        assert.equal(verifyEvidenceBundle(missingArt).valid, false);

        // Bundle CLI preserves recorded exitCode=1 while writing the bundle file!
        const outFile = path.join(proj, 'evidence.json');
        const cliRes = spawnSync(process.execPath, [BIN, 'release', 'bundle', proj, '--offline', '--fail-on-license', 'GPL-3.0', '-o', outFile], { encoding: 'utf8', env });
        assert.equal(cliRes.status, 1, 'release bundle CLI must preserve recorded failing exitCode');
        assert.ok(fs.existsSync(outFile));
      } finally {
        fs.rmSync(proj, { recursive: true, force: true });
      }
    });
  });

  it('P0-06 & P1-09: offline advisory DB powers npm & polyglot scans without network, tracks ingestion rejections/checksums, and flags stale/partial/GIT ranges', async () => {
    await withTempHome(async () => {
      const proj = makeTempDir('devcompass-p006-proj-');
      const provider = require(path.join(ROOT, 'src/features/cve/github-advisory.provider'));
      const snapshotStore = require(path.join(ROOT, 'src/features/cve/snapshot-store'));
      const vulnChecker = require(path.join(ROOT, 'src/features/cve/vulnerability-checker'));
      const osvClient = require(path.join(ROOT, 'src/features/cve/osv.client'));
      const nvdClient = require(path.join(ROOT, 'src/features/cve/nvd.client'));
      const exploitRisk = require(path.join(ROOT, 'src/features/cve/exploit-risk.service'));
      const { resolveEnabledCollectors } = require(path.join(ROOT, 'src/features/analyze/collectors'));
      const { analyzeEcosystems } = require(path.join(ROOT, 'src/features/ecosystems'));

      const origOsvBatch = osvClient.batchQuery;
      const origNvd = nvdClient.queryCVE;
      const origExploit = exploitRisk.annotateExploitRisk;

      try {
        // Without snapshot, offline drops CVE collector and reports incomplete (never clean)
        const capMissing = provider.resolveAdvisoryCapability({ offline: true });
        assert.equal(capMissing.mode, 'missing');
        assert.equal(capMissing.canScanOffline, false);
        assert.equal(resolveEnabledCollectors({ offline: true, advisoryCapability: capMissing }).some(c => c.id === 'cve'), false);

        // Archive sync with 1 valid, 1 malformed JSON, 1 empty entry, 1 filtered non-reviewed entry, and maxRecords=1 cap
        const goodAdv = {
          id: 'GHSA-off-npm-1',
          aliases: ['CVE-2026-0001'],
          summary: 'Offline npm vuln',
          affected: [{ package: { ecosystem: 'npm', name: 'vuln-npm' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '2.0.0' }] }] }]
        };
        const extraAdv = {
          id: 'GHSA-off-npm-2',
          summary: 'Capped extra',
          affected: [{ package: { ecosystem: 'npm', name: 'other' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }] }] }]
        };
        const tarBuf = Buffer.concat([
          makeUstarBlock('adv/advisories/github-reviewed/2026/a.json', Buffer.from(JSON.stringify(goodAdv))),
          makeUstarBlock('adv/advisories/github-reviewed/2026/b.json', Buffer.from('{bad json')),
          makeUstarBlock('adv/advisories/github-reviewed/2026/c.json', Buffer.alloc(0)),
          makeUstarBlock('adv/advisories/unreviewed/2026/d.json', Buffer.from(JSON.stringify(extraAdv))),
          makeUstarBlock('adv/advisories/github-reviewed/2026/e.json', Buffer.from(JSON.stringify(extraAdv))),
          Buffer.alloc(1024, 0)
        ]);
        const gzBuf = zlib.gzipSync(tarBuf);
        const gzPath = path.join(proj, 'partial.tar.gz');
        fs.writeFileSync(gzPath, gzBuf);

        const partialGen = await provider.syncFromArchiveStream(fs.createReadStream(gzPath), { generationId: 'gen-partial', maxRecords: 1 });
        assert.equal(partialGen.completeness_status, 'partial');
        assert.equal(partialGen.accepted_count, 1);
        assert.ok(partialGen.rejected_count >= 3);
        assert.equal(partialGen.filtered_count, 1);
        assert.ok(partialGen.checksum_sha256);

        // Now ingest clean fresh multi-ecosystem snapshot including a GIT range entry
        provider.ingestOsvRecords([
          goodAdv,
          {
            id: 'GHSA-off-py-1',
            summary: 'Offline PyPI vuln',
            affected: [{ package: { ecosystem: 'PyPI', name: 'requests' }, ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed: '2.32.0' }] }] }]
          },
          {
            id: 'GHSA-off-git-1',
            summary: 'Unsupported GIT range',
            affected: [{ package: { ecosystem: 'npm', name: 'git-range-pkg' }, ranges: [{ type: 'GIT', events: [{ introduced: 'abc123' }] }] }]
          }
        ], { generationId: 'gen-fresh' });

        const capFresh = provider.resolveAdvisoryCapability({ offline: true });
        assert.equal(capFresh.mode, 'fresh-local');
        assert.equal(capFresh.canScanOffline, true);
        assert.equal(resolveEnabledCollectors({ offline: true, advisoryCapability: capFresh }).some(c => c.id === 'cve'), true);

        // Assert zero network calls during offline VulnerabilityChecker lookup!
        osvClient.batchQuery = async () => { throw new Error('NETWORK MUST NOT BE CALLED'); };
        nvdClient.queryCVE = async () => { throw new Error('NVD MUST NOT BE CALLED'); };
        exploitRisk.annotateExploitRisk = async () => { throw new Error('EXPLOIT ENRICHMENT MUST NOT BE CALLED'); };

        fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'off-app', version: '1.0.0', dependencies: { 'vuln-npm': '1.0.0', 'git-range-pkg': '1.0.0' } }));
        const offlineRes = await vulnChecker.checkProject(proj, null, { offline: true, useCache: false });
        assert.equal(offlineRes.enrichmentStatus, 'skipped-offline');
        assert.equal(offlineRes.provenance.generationId, 'gen-fresh');
        assert.ok(offlineRes.vulnerabilities.some(v => v.id === 'GHSA-off-npm-1'));
        assert.equal(offlineRes.incomplete, true, 'GIT unsupported range must mark scan incomplete');
        assert.ok(offlineRes.unsupportedRanges.includes('GIT'));

        // Stale snapshot marks incomplete while still reporting known findings
        const oldDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
        snapshotStore.getDb().prepare('UPDATE generation SET synced_at = ? WHERE id = ?').run(oldDate, 'gen-fresh');
        const staleRes = await vulnChecker.checkProject(proj, null, { offline: true, useCache: false, maxSnapshotAgeHours: 72 });
        assert.equal(staleRes.staleSnapshot, true);
        assert.equal(staleRes.incomplete, true);
        assert.ok(staleRes.vulnerabilities.some(v => v.id === 'GHSA-off-npm-1'));

        // Polyglot offline Python scan uses local snapshot with zero network access
        snapshotStore.getDb().prepare('UPDATE generation SET synced_at = ? WHERE id = ?').run(new Date().toISOString(), 'gen-fresh');
        fs.writeFileSync(path.join(proj, 'requirements.txt'), 'requests==2.31.0\n');
        const polyOff = await analyzeEcosystems(proj, { langs: 'python', offline: true, useCache: false, osvClient });
        assert.ok(polyOff.findings.some(f => f.name === 'requests'));
      } finally {
        osvClient.batchQuery = origOsvBatch;
        nvdClient.queryCVE = origNvd;
        exploitRisk.annotateExploitRisk = origExploit;
        fs.rmSync(proj, { recursive: true, force: true });
      }
    });
  });

  it('P1-01..P1-05 & P2-01..P2-04: team RBAC/identity/backup, setup managed CI/executable check, doctor diagnostics, and coverage UX', async () => {
    await withTempHome(async () => {
      const proj = makeTempDir('devcompass-p1-proj-');
      const team = require(path.join(ROOT, 'src/features/team'));
      const setup = require(path.join(ROOT, 'src/features/setup'));
      const { runDoctor } = require(path.join(ROOT, 'src/features/doctor'));
      const { formatCoverageSummary } = require(path.join(ROOT, 'src/core/services/coverage'));
      const { renderMarkdownOutput } = require(path.join(ROOT, 'src/features/analyze/renderers/markdown.renderer'));
      let srv = null;

      try {
        // P1-03: Non-loopback bind without auth must throw!
        assert.throws(() => team.createTeamServer({ host: '0.0.0.0', port: 0 }), /Refusing unauthenticated non-loopback bind/i);

        // P1-01 & P1-02: Canonical coverage + composite identity + equal-timestamp tie-break
        const r1 = team.ingestReport({
          orgId: 'org-a',
          repoId: 'repo-1',
          projectName: 'api',
          component: 'svc',
          branch: 'main',
          healthScore: 9,
          metadata: { coverage: { complete: false, status: 'incomplete', gaps: ['cve'] } }
        });
        assert.equal(r1.incomplete, true, 'must read canonical metadata.coverage.complete');
        team.ingestReport({ orgId: 'org-a', repoId: 'repo-2', projectName: 'api', component: 'svc', branch: 'main', healthScore: 8 });
        team.ingestReport({ orgId: 'org-b', repoId: 'repo-1', projectName: 'api', component: 'svc', branch: 'main', healthScore: 7 });
        assert.equal(team.listProjectPosture().length, 3, 'different org/repo with same projectName must not collide');
        team.getDb?.();

        // Force identical timestamps and ensure deterministic single winner (latest rowid)
        const fixedTs = '2026-12-21T00:00:00.000Z';
        team.ingestReport({ orgId: 'tie', repoId: 'r', projectName: 'p', branch: 'main', healthScore: 1 });
        team.ingestReport({ orgId: 'tie', repoId: 'r', projectName: 'p', branch: 'main', healthScore: 9 });
        const SqlDb = require('better-sqlite3');
        const tdb = new SqlDb(team.resolveDbPath());
        tdb.prepare('UPDATE team_reports SET recorded_at = ? WHERE org_id = ?').run(fixedTs, 'tie');
        tdb.close();
        const tieRows = team.listProjectPosture('tie');
        assert.equal(tieRows.length, 1);
        assert.equal(tieRows[0].healthScore, 9);

        // RBAC + tenant isolation + audit log + rate limit + backup + prune
        srv = team.createTeamServer({
          host: '127.0.0.1',
          port: 0,
          rateLimitPerMinute: 20,
          tokens: [
            { token: 'tok-read-a', role: 'read', orgs: ['org-a'] },
            { token: 'tok-write-a', role: 'write', orgs: ['org-a'] },
            { token: 'tok-admin', role: 'admin', orgs: ['*'] }
          ]
        });
        const addr = await srv.start();
        assert.equal((await fetch(`${addr.url}/api/v1/projects?org=org-b`, { headers: { Authorization: 'Bearer tok-read-a' } })).status, 403);
        assert.equal((await fetch(`${addr.url}/api/v1/reports`, { method: 'POST', headers: { Authorization: 'Bearer tok-read-a', 'Content-Type': 'application/json' }, body: JSON.stringify({ orgId: 'org-a', projectName: 'x' }) })).status, 403);
        assert.equal((await fetch(`${addr.url}/api/v1/reports`, { method: 'POST', headers: { Authorization: 'Bearer tok-write-a', 'Content-Type': 'application/json' }, body: JSON.stringify({ orgId: 'org-b', projectName: 'x' }) })).status, 403);
        assert.equal((await fetch(`${addr.url}/api/v1/audit`, { headers: { Authorization: 'Bearer tok-write-a' } })).status, 403);
        const auditRes = await (await fetch(`${addr.url}/api/v1/audit`, { headers: { Authorization: 'Bearer tok-admin' } })).json();
        assert.ok(auditRes.events.length >= 4);
        assert.ok(!JSON.stringify(auditRes).includes('tok-admin'));

        const backupFile = path.join(proj, 'team-backup.db');
        const bk = await team.backupDatabase(backupFile);
        assert.ok(fs.existsSync(bk.backupPath));
        const pruned = team.pruneOldReports({ maxPerIdentity: 1 });
        assert.equal(pruned.deleted, 1);

        // P1-04: MCP configured command validation + real live stdio handshake
        fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'setup-p1', version: '1.0.0' }));
        const badCmd = setup.validateConfiguredMcpCommand({ command: 'definitely-nonexistent-bin-xyz', args: ['mcp'] }, proj);
        assert.equal(badCmd.ok, false);
        assert.ok(badCmd.errors.some(e => /not found/i.test(e)));
        assert.ok(badCmd.errors.some(e => /not pinned/i.test(e)));
        assert.ok(badCmd.errors.some(e => /allowed-root/i.test(e)));

        const liveCheck = await setup.verifyMcpHandshake(proj, {
          entry: { command: process.execPath, args: [BIN, 'mcp', '--allowed-root', proj] },
          liveCommand: true
        });
        assert.equal(liveCheck.ok, true);
        assert.equal(liveCheck.liveHandshake.ok, true);

        // P1-05: CI workflow managed hash ownership prevents accidental delete of user/modified files
        await setup.runSetup('ci', { projectPath: proj, yes: true, silent: true });
        const wfPath = path.join(proj, '.github/workflows/devcompass.yml');
        assert.equal(setup.inspectManagedCiWorkflow(fs.readFileSync(wfPath, 'utf8')).unmodified, true);

        // Manually modify workflow -> uninstall and reinstall MUST refuse without --force
        fs.appendFileSync(wfPath, '# user customization\n');
        await assert.rejects(() => setup.runSetup('ci', { projectPath: proj, uninstall: true, yes: true, silent: true }), /manually modified/i);
        await assert.rejects(() => setup.runSetup('ci', { projectPath: proj, yes: true, silent: true }), /manually modified/i);

        // Unmanaged workflow mentioning devcompass -> refuse uninstall without --force
        fs.writeFileSync(wfPath, 'name: Custom\n# mentions devcompass\n');
        await assert.rejects(() => setup.runSetup('ci', { projectPath: proj, uninstall: true, yes: true, silent: true }), /not managed/i);

        // Managed unmodified workflow uninstalls cleanly
        await setup.runSetup('ci', { projectPath: proj, yes: true, force: true, silent: true });
        const rmOk = await setup.runSetup('ci', { projectPath: proj, uninstall: true, yes: true, silent: true });
        assert.equal(rmOk.applied, true);
        assert.equal(fs.existsSync(wfPath), false);

        // P2-01 & P2-04: Coverage summary & honest incomplete markdown output
        const covObj = {
          status: 'incomplete',
          complete: false,
          applicable: ['cve', 'security-local'],
          completed: ['security-local'],
          partial: [],
          skipped: ['cve'],
          failed: [],
          notApplicable: ['container'],
          gaps: ['cve'],
          engines: [{ id: 'cve', state: 'skipped', reason: 'offline', remediation: 'Run devcompass cve sync' }]
        };
        const lines = formatCoverageSummary(covObj);
        assert.match(lines[0], /applicable: 2.*completed: 1.*skipped: 1.*not applicable: 1/);
        const md = renderMarkdownOutput([], { projectInfo: 'demo@1', healthScore: 10, coverage: covObj }, { returnString: true });
        assert.match(md, /incomplete/i);
        assert.doesNotMatch(md, /No issues found\. ✅/);

        // P2-02: Doctor reports native modules, cacheWritable, and DB checks
        const doc = await runDoctor({ projectPath: proj, silent: true });
        assert.equal(doc.modules['better-sqlite3'].native, true);
        assert.equal(doc.modules['oxc-parser'].native, true);
      } finally {
        if (srv) await srv.stop();
        fs.rmSync(proj, { recursive: true, force: true });
      }
    });
  });
});

// test/unit/step38-v701-rev02-reaudit.test.js
// Focused regression tests closing every finding from DevCompass v7.0.1
// Stabilization Re-Audit Rev02 (21 Dec 2026).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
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
  const home = makeTempDir('devcompass-rev02-home-');
  const prevHome = process.env.DEVCOMPASS_HOME;
  process.env.DEVCOMPASS_HOME = home;
  return Promise.resolve()
    .then(() => fn(home))
    .finally(() => {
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
    });
}

function mockPackument(name, version = '1.0.0', extraVersion = {}) {
  return async () => ({
    found: true,
    packument: {
      name,
      'dist-tags': { latest: version },
      time: { created: '2020-01-01T00:00:00.000Z', [version]: '2020-01-01T00:00:00.000Z' },
      versions: {
        [version]: {
          name,
          version,
          license: 'MIT',
          dist: { integrity: 'sha512-rev02AAA=' },
          ...extraVersion
        }
      }
    }
  });
}

describe('Step 38 (v7.0.1 Rev02 Re-Audit Closures)', () => {
  it('P0-01: workspace-only empty root with no lockfile MUST screen member dependencies and refuse empty-workspace bypass', async () => {
    await withTempHome(async () => {
      const proj = makeTempDir('devcompass-rev02-ws-');
      const protect = require(path.join(ROOT, 'src/features/protect'));
      try {
        // Root manifest declares ONLY workspaces (zero root dependencies, zero lockfile)
        fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({
          name: 'mono-root',
          version: '1.0.0',
          private: true,
          workspaces: ['packages/*']
        }));
        fs.mkdirSync(path.join(proj, 'packages', 'web'), { recursive: true });
        fs.writeFileSync(path.join(proj, 'packages', 'web', 'package.json'), JSON.stringify({
          name: '@mono/web',
          version: '1.0.0',
          dependencies: { 'ws-member-pkg': '1.0.0' }
        }));

        let installerCalls = 0;
        let screenedPackages = [];
        const res = await protect.runProtectedInstall('npm', ['install'], {
          projectPath: proj,
          silent: true,
          fetchPackument: async (pkgName) => {
            screenedPackages.push(pkgName);
            return mockPackument(pkgName)();
          },
          queryOsv: async () => ({
            vulnerabilities: [{ id: 'GHSA-ws-crit', severity: 'CRITICAL', summary: 'Critical in workspace member' }]
          }),
          annotateExploits: async v => v,
          checkTyposquat: async () => null,
          installRunner: async () => { installerCalls++; }
        });

        assert.ok(screenedPackages.includes('ws-member-pkg'), 'must screen workspace member dependency');
        assert.equal(installerCalls, 0, 'installer must NOT run when workspace member fails screening');
        assert.equal(res.verdict, 'block');
        assert.equal(res.executed, false);

        // Unresolvable workspace declaration with zero matched members fails closed (never empty allow)
        const emptyWs = makeTempDir('devcompass-rev02-emptyws-');
        try {
          fs.writeFileSync(path.join(emptyWs, 'package.json'), JSON.stringify({
            name: 'broken-ws',
            version: '1.0.0',
            workspaces: ['missing-dir/*']
          }));
          let ran = false;
          const brokenRes = await protect.runProtectedInstall('npm', ['install'], {
            projectPath: emptyWs,
            silent: true,
            installRunner: async () => { ran = true; }
          });
          assert.equal(ran, false);
          assert.equal(brokenRes.verdict, 'block');
          assert.match(brokenRes.incompleteReason, /no readable workspace member/i);
        } finally {
          fs.rmSync(emptyWs, { recursive: true, force: true });
        }
      } finally {
        fs.rmSync(proj, { recursive: true, force: true });
      }
    });
  });

  it('P0-01: bare yarn/pnpm/bun shim routing, scope flag containment, workspace copy, and strict occurrence path checks', async () => {
    await withTempHome(async () => {
      const proj = makeTempDir('devcompass-rev02-scope-');
      const outside = makeTempDir('devcompass-rev02-out-');
      const protect = require(path.join(ROOT, 'src/features/protect'));
      const { resolveDependencyTree, verifyInstalledLockfileIntegrities } = require(path.join(ROOT, 'src/features/preinstall/tree-resolver'));

      try {
        fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({
          name: 'scope-app',
          version: '1.0.0',
          workspaces: ['packages/*']
        }));
        fs.mkdirSync(path.join(proj, 'packages', 'api'), { recursive: true });
        fs.writeFileSync(path.join(proj, 'packages', 'api', 'package.json'), JSON.stringify({ name: 'api', version: '1.0.0' }));
        fs.writeFileSync(path.join(proj, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");

        // Bare yarn/pnpm/bun shim routes empty args and flag-only invocations through guard
        for (const pm of ['yarn', 'pnpm', 'bun']) {
          const shim = protect.generateProtectShim({ packageManager: pm, shell: 'bash' });
          assert.match(shim, /if \[ "\$#" -eq 0 \]; then/);
          assert.match(shim, new RegExp(`devcompass protect run ${pm}`));
          assert.match(shim, /if \[ -z "\$_dc_verb" \]; then/);
        }

        // Scope-escaping flags rejected fail-closed without executing PM
        for (const badArgs of [
          ['install', '--prefix', outside, 'lodash'],
          ['install', '-C', '../outside-dir', 'lodash'],
          ['install', '--cwd', outside],
          ['install', '--lockfile-dir', '../escape', 'lodash'],
          ['install', '--workspace', '../escape', 'lodash']
        ]) {
          let ran = false;
          const r = await protect.runProtectedInstall('npm', badArgs, {
            projectPath: proj,
            silent: true,
            pmRunner: async () => { ran = true; },
            installRunner: async () => { ran = true; }
          });
          assert.equal(ran, false, `must block escaping args: ${badArgs.join(' ')}`);
          assert.equal(r.exitCode, 3);
          assert.match(r.incompleteReason, /escapes guarded project root/i);
        }

        // resolveDependencyTree copies pnpm-workspace.yaml & contained workspace member manifests into tempDir
        let sawWsYaml = false;
        let sawMemberPkg = false;
        await resolveDependencyTree(['lodash@4.17.21'], {
          projectPath: proj,
          lockfileResolver: async ({ tempDir }) => {
            sawWsYaml = fs.existsSync(path.join(tempDir, 'pnpm-workspace.yaml'));
            sawMemberPkg = fs.existsSync(path.join(tempDir, 'packages', 'api', 'package.json'));
            fs.writeFileSync(path.join(tempDir, 'package-lock.json'), JSON.stringify({
              name: 'scope-app',
              version: '1.0.0',
              lockfileVersion: 3,
              packages: {
                '': { name: 'scope-app', version: '1.0.0' },
                'node_modules/lodash': { version: '4.17.21', integrity: 'sha512-x=' }
              }
            }));
          }
        });
        assert.equal(sawWsYaml, true);
        assert.equal(sawMemberPkg, true);

        // Strict symmetric occurrence path & count validation
        fs.writeFileSync(path.join(proj, 'package-lock.json'), JSON.stringify({
          name: 'scope-app',
          version: '1.0.0',
          lockfileVersion: 3,
          packages: {
            '': { name: 'scope-app', version: '1.0.0' },
            'node_modules/nested/node_modules/dup': { version: '1.0.0', integrity: 'sha512-dup=' }
          }
        }));
        const occCheck = verifyInstalledLockfileIntegrities({
          projectPath: proj,
          packageManager: 'npm',
          screenedIds: new Set(['dup@1.0.0']),
          expectedIntegrities: new Map([['dup@1.0.0', 'sha512-dup=']]),
          expectedOccurrences: new Map([[
            'dup@1.0.0',
            [
              { id: 'dup@1.0.0', path: 'node_modules/dup', integrity: 'sha512-dup=' },
              { id: 'dup@1.0.0', path: 'node_modules/other/node_modules/dup', integrity: 'sha512-dup=' }
            ]
          ]])
        });
        assert.equal(occCheck.ok, false);
        assert.ok(occCheck.mismatches.some(m => m.reason === 'occurrence-count-mismatch'));
        assert.ok(occCheck.mismatches.some(m => m.reason === 'missing-expected-occurrence'));
      } finally {
        fs.rmSync(proj, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
      }
    });
  });

  it('P1-07: recursive audit redaction scrubs secrets nested in recovery errors and rotates oversized logs', async () => {
    await withTempHome(async () => {
      const proj = makeTempDir('devcompass-rev02-red-');
      const protect = require(path.join(ROOT, 'src/features/protect'));
      try {
        fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'red-app', version: '1.0.0' }));
        // Pre-seed oversized log (> 2 MiB) to trigger rotation
        const bigLine = `${JSON.stringify({ timestamp: '2026-01-01T00:00:00Z', pad: 'x'.repeat(2500) })}\n`;
        fs.writeFileSync(protect.getAuditLogPath(), bigLine.repeat(900), { mode: 0o600 });
        assert.ok(fs.statSync(protect.getAuditLogPath()).size > 2 * 1024 * 1024);

        await protect.runProtectedInstall('npm', ['install', 'secret-pkg@1.0.0'], {
          projectPath: proj,
          silent: true,
          fetchPackument: mockPackument('secret-pkg'),
          queryOsv: async () => ({ vulnerabilities: [] }),
          annotateExploits: async v => v,
          checkTyposquat: async () => null,
          resolveTree: async () => ({
            ok: true,
            nodes: [{ id: 'secret-pkg@1.0.0', name: 'secret-pkg', version: '1.0.0', integrity: 'sha512-rev02AAA=' }],
            occurrences: new Map(),
            expectedIntegrities: new Map([['secret-pkg@1.0.0', 'sha512-rev02AAA=']])
          }),
          installRunner: async () => {
            throw new Error('auth failed with https://ci:npm_SecretInstallErr99999999@reg.test and Bearer SuperBearerTok123');
          },
          rollbackRunner: async () => {
            throw new Error('rollback failed token ghp_SecretRollback999999999999');
          }
        });

        const raw = fs.readFileSync(protect.getAuditLogPath(), 'utf8');
        assert.ok(!raw.includes('npm_SecretInstallErr99999999'));
        assert.ok(!raw.includes('SuperBearerTok123'));
        assert.ok(!raw.includes('ghp_SecretRollback999999999999'));
        assert.ok(raw.includes('[REDACTED]'));
        assert.ok(raw.split(/\r?\n/).filter(Boolean).length <= 1000, 'audit log must rotate to max records');
      } finally {
        fs.rmSync(proj, { recursive: true, force: true });
      }
    });
  });

  it('P0-03: canonical coverage invariants fail closed on empty metadata, missing required scanPlan engine, and failed collectorStatus', () => {
    const { buildCanonicalCoverage, isCoverageComplete } = require(path.join(ROOT, 'src/core/services/coverage'));

    // Probe 1: Empty metadata object MUST fail closed
    assert.equal(isCoverageComplete({}), false);
    assert.equal(isCoverageComplete(null), false);

    // Probe 2: Required unused-code enabled in scanPlanEngines but absent from activeCollectorIds
    const covMissingReq = buildCanonicalCoverage({
      requiredChecks: ['unused-code'],
      collectorStatus: { 'security-local': { status: 'complete', errors: [] } },
      activeCollectorIds: ['security-local'],
      scanPlanEngines: [{ id: 'unused-code', enabled: true, reason: 'auto-enabled' }]
    });
    assert.equal(covMissingReq.complete, false);
    assert.ok(covMissingReq.skipped.includes('unused-code'));
    assert.ok(covMissingReq.gaps.includes('unused-code'));

    // Probe 3: CVE collectorStatus=failed with NO separate incompleteById flag
    const covFailedNoFlag = buildCanonicalCoverage({
      collectorStatus: { cve: { status: 'failed', errors: ['OSV down'] } },
      activeCollectorIds: ['cve'],
      incompleteById: {}
    });
    assert.equal(covFailedNoFlag.complete, false);
    assert.ok(covFailedNoFlag.failed.includes('cve'));
    assert.ok(covFailedNoFlag.gaps.includes('cve'));

    // Contradictory metadata.coverage with complete=true yet failed security engine fails closed
    assert.equal(isCoverageComplete({
      coverage: { complete: true, engines: [{ id: 'cve', state: 'failed' }] }
    }), false);
  });

  it('P0-03: monitor promotes first complete baseline after incomplete watch, replays failed idempotency outcome, and serializes concurrent checks', async () => {
    await withTempHome(async () => {
      const proj = makeTempDir('devcompass-rev02-mon-');
      const monitor = require(path.join(ROOT, 'src/features/monitor'));
      try {
        fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'mon-rev02', version: '1.0.0' }));

        // Initial watch scan is incomplete
        await monitor.watchProject(proj, {
          analyzeFn: async () => ({
            healthScore: 10,
            exitCode: 2,
            issues: [],
            metadata: { projectName: 'mon-rev02', coverage: { complete: false, status: 'incomplete', skipped: ['cve'], gaps: ['cve'] } }
          })
        });
        assert.equal(monitor.getWatchStatus(proj).baseline.incomplete, true);

        // First complete scan promotes baseline cleanly without bogus diffs
        const initProm = await monitor.checkWatch(proj, {
          analyzeFn: async () => ({
            healthScore: 6,
            exitCode: 1,
            issues: [{ id: 'vuln:x@1:CVE-1', ruleId: 'vuln', name: 'x', version: '1', type: 'security', severity: 'HIGH', metadata: {} }],
            metadata: { projectName: 'mon-rev02', coverage: { complete: true, status: 'complete', allChecksComplete: true, completed: ['cve', 'security'], gaps: [] } }
          })
        });
        assert.equal(initProm.baselineInitializedFromIncomplete, true);
        assert.equal(initProm.baselineUpdated, true);
        assert.equal(initProm.drift.summary.newFindings, 0);
        assert.ok(monitor.getDriftEvents(initProm.watchId).some(e => e.drift_type === 'baseline-initialized'));

        // Failed check with idempotencyKey persists and replays non-zero exitCode=1
        const failRun = await monitor.checkWatch(proj, {
          failOnDrift: true,
          idempotencyKey: 'idem-fail-1',
          analyzeFn: async () => ({
            healthScore: 3,
            exitCode: 1,
            issues: [
              { id: 'vuln:x@1:CVE-1', ruleId: 'vuln', name: 'x', version: '1', type: 'security', severity: 'HIGH', metadata: {} },
              { id: 'vuln:y@2:CVE-2', ruleId: 'vuln', name: 'y', version: '2', type: 'security', severity: 'CRITICAL', metadata: {} }
            ],
            metadata: { projectName: 'mon-rev02', coverage: { complete: true, status: 'complete', allChecksComplete: true, completed: ['cve', 'security'], gaps: [] } }
          })
        });
        assert.equal(failRun.exitCode, 1);

        const replayFail = await monitor.checkWatch(proj, {
          idempotencyKey: 'idem-fail-1',
          analyzeFn: async () => { throw new Error('must replay stored result'); }
        });
        assert.equal(replayFail.duplicate, true);
        assert.equal(replayFail.exitCode, 1, 'replayed failed idempotencyKey must preserve original exitCode=1');

        // Concurrent checkWatch calls serialize sequence numbers monotonically
        const [c1, c2] = await Promise.all([
          monitor.checkWatch(proj, {
            analyzeFn: async () => ({
              healthScore: 3,
              exitCode: 1,
              issues: [
                { id: 'vuln:x@1:CVE-1', ruleId: 'vuln', name: 'x', version: '1', type: 'security', severity: 'HIGH', metadata: {} },
                { id: 'vuln:y@2:CVE-2', ruleId: 'vuln', name: 'y', version: '2', type: 'security', severity: 'CRITICAL', metadata: {} }
              ],
              metadata: { projectName: 'mon-rev02', coverage: { complete: true, status: 'complete', allChecksComplete: true, completed: ['cve', 'security'], gaps: [] } }
            })
          }),
          monitor.checkWatch(proj, {
            analyzeFn: async () => ({
              healthScore: 3,
              exitCode: 1,
              issues: [
                { id: 'vuln:x@1:CVE-1', ruleId: 'vuln', name: 'x', version: '1', type: 'security', severity: 'HIGH', metadata: {} },
                { id: 'vuln:y@2:CVE-2', ruleId: 'vuln', name: 'y', version: '2', type: 'security', severity: 'CRITICAL', metadata: {} }
              ],
              metadata: { projectName: 'mon-rev02', coverage: { complete: true, status: 'complete', allChecksComplete: true, completed: ['cve', 'security'], gaps: [] } }
            })
          })
        ]);
        assert.notEqual(c1.scanSequence, c2.scanSequence);
      } finally {
        fs.rmSync(proj, { recursive: true, force: true });
      }
    });
  });

  it('P0-04: preinstall enforces central org/team policy floors, MCP confines/locks policy paths, and analyze CLI matches scan tri-state parity', async () => {
    await withTempHome(async (home) => {
      const proj = makeTempDir('devcompass-rev02-pol-');
      const outside = makeTempDir('devcompass-rev02-pol-out-');
      const { checkPackageBeforeInstall } = require(path.join(ROOT, 'src/features/preinstall/preinstall.checker'));
      const { callTool } = require(path.join(ROOT, 'src/features/mcp/tools'));
      const env = { ...process.env, HOME: home, DEVCOMPASS_HOME: home, NO_COLOR: '1', FORCE_COLOR: '0' };

      try {
        fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({
          name: 'mixed-cli-parity',
          version: '1.0.0',
          license: 'MIT',
          dependencies: { express: '4.18.2' }
        }));
        fs.writeFileSync(path.join(proj, 'package-lock.json'), JSON.stringify({
          name: 'mixed-cli-parity',
          version: '1.0.0',
          lockfileVersion: 3,
          packages: {
            '': { name: 'mixed-cli-parity', version: '1.0.0', license: 'MIT', dependencies: { express: '4.18.2' } },
            'node_modules/express': { version: '4.18.2', license: 'MIT' }
          }
        }));
        fs.writeFileSync(path.join(proj, 'devcompass.config.json'), JSON.stringify({ failOn: { severity: 'critical' } }));
        fs.writeFileSync(path.join(proj, 'Dockerfile'), 'FROM node:latest\nCMD ["node", "index.js"]\n');
        fs.writeFileSync(path.join(proj, 'requirements.txt'), 'flask==2.3.0\n');
        fs.writeFileSync(path.join(outside, 'evil-org.json'), JSON.stringify({ minFailOn: 'low' }));

        // Preinstall enforces orgPolicy minFailOn='medium' even when project config is 'critical'
        const preRes = await checkPackageBeforeInstall('med-pkg@1.0.0', {
          projectPath: proj,
          orgPolicy: { minFailOn: 'medium', bannedLicenses: ['AGPL-3.0'] },
          fetchPackument: mockPackument('med-pkg'),
          queryOsv: async () => ({ vulnerabilities: [{ id: 'GHSA-med', severity: 'MEDIUM', summary: 'Moderate vuln' }] }),
          annotateExploits: async v => v,
          checkTyposquat: async () => null
        });
        assert.equal(preRes.verdict, 'block', 'preinstall must enforce orgPolicy minFailOn floor');
        assert.equal(preRes.exitCode, 1);

        // MCP blocks orgPolicy path escaping allowedRoots
        await assert.rejects(
          () => callTool('devcompass_analyze', { projectPath: proj, orgPolicy: path.join(outside, 'evil-org.json'), offline: true }, { allowedRoots: [proj] }),
          (err) => err.code === -32602 && /outside allowed MCP workspace roots/i.test(err.message)
        );

        // MCP blocks caller attempting to replace server-bound trusted orgPolicy
        await assert.rejects(
          () => callTool('devcompass_analyze', { projectPath: proj, orgPolicy: path.join(proj, 'devcompass.config.json'), offline: true }, {
            allowedRoots: [proj],
            orgPolicy: { minFailOn: 'high', requiresStrict: true }
          }),
          (err) => err.code === -32602 && /cannot replace.*trusted organization policy/i.test(err.message)
        );

        // Explicit `devcompass analyze` CLI uses zero-config tri-state discovery parity with `scan`
        // (exits 2 fail-closed under --offline because devcompass.config.json sets failOn=critical)
        const analyzeCli = spawnSync(process.execPath, [BIN, 'analyze', '-p', proj, '--offline', '--json'], { encoding: 'utf8', env });
        assert.equal(analyzeCli.status, 2, analyzeCli.stderr);
        const analyzeJson = JSON.parse(analyzeCli.stdout);
        assert.ok(analyzeJson.metadata.container, 'explicit analyze must auto-discover Dockerfile like scan');
        assert.ok(analyzeJson.metadata.polyglot, 'explicit analyze must auto-discover Python like scan');

        // Explicit `--no-container --no-polyglot --no-unused-code` disables them cleanly
        const disabledCli = spawnSync(process.execPath, [BIN, 'analyze', '-p', proj, '--offline', '--allow-incomplete', '--no-container', '--no-polyglot', '--no-unused-code', '--json'], { encoding: 'utf8', env });
        assert.equal(disabledCli.status, 0, disabledCli.stderr);
        const disabledJson = JSON.parse(disabledCli.stdout);
        assert.equal(disabledJson.metadata.container, undefined);
        assert.equal(disabledJson.metadata.polyglot, undefined);
      } finally {
        fs.rmSync(proj, { recursive: true, force: true });
        fs.rmSync(outside, { recursive: true, force: true });
      }
    });
  });

  it('P0-05 & P1-10: release embeds checksummed full advisory snapshot and separates hypothetical override from policy enforcement', async () => {
    await withTempHome(async () => {
      const proj = makeTempDir('devcompass-rev02-rel-');
      const provider = require(path.join(ROOT, 'src/features/cve/github-advisory.provider'));
      const { createEvidenceBundle, verifyEvidenceBundle, replayEvidenceBundle } = require(path.join(ROOT, 'src/features/release'));
      try {
        fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'rel-rev02', version: '1.0.0', license: 'MIT', dependencies: { a: '1.0.0' } }));
        fs.writeFileSync(path.join(proj, 'package-lock.json'), JSON.stringify({
          name: 'rel-rev02',
          version: '1.0.0',
          lockfileVersion: 3,
          packages: { '': { name: 'rel-rev02', version: '1.0.0', license: 'MIT', dependencies: { a: '1.0.0' } }, 'node_modules/a': { version: '1.0.0', license: 'MIT' } }
        }));
        fs.writeFileSync(path.join(proj, 'devcompass.config.json'), JSON.stringify({
          ignore: [{ id: 'vuln:a@1.0.0:GHSA-1', reason: 'accepted' }]
        }));

        provider.ingestOsvRecords([{
          id: 'GHSA-snap-1',
          summary: 'Snapshot advisory',
          affected: [{ package: { ecosystem: 'npm', name: 'a' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '2.0.0' }] }] }]
        }], { generationId: 'gen-snap-full' });

        const bundle = await createEvidenceBundle(proj, {
          offline: true,
          allowIncomplete: true,
          failOn: 'high',
          orgPolicy: { requireWaiverApprover: true },
          embedAdvisorySnapshot: true,
          hmacSecret: 'k-rev02'
        });
        assert.ok(bundle.artifacts.advisorySnapshot);
        assert.equal(bundle.artifacts.advisorySnapshot.advisories.length, 1);

        // Tampering embedded advisorySnapshot fails integrity check
        const tamperedSnap = JSON.parse(JSON.stringify(bundle));
        tamperedSnap.artifacts.advisorySnapshot.advisories[0].summary = 'tampered';
        assert.equal(verifyEvidenceBundle(tamperedSnap, { hmacSecret: 'k-rev02' }).valid, false);

        // requireSignature without key fails even when signed
        assert.equal(verifyEvidenceBundle(bundle, { requireSignature: true }).valid, false);

        // Hypothetical override MUST preserve hierarchy violations and declare mode clearly
        const enforceRep = replayEvidenceBundle(bundle);
        assert.equal(enforceRep.mode, 'enforcement-replay');
        assert.equal(enforceRep.hierarchyViolationsPreserved, true);
        assert.equal(enforceRep.replayedExitCode, 1);

        const hypoRep = replayEvidenceBundle(bundle, { failOn: 'critical' });
        assert.equal(hypoRep.mode, 'hypothetical-override');
        assert.equal(hypoRep.hierarchyViolationsPreserved, true);
        assert.match(hypoRep.overrideNotice, /not original policy enforcement/i);
        assert.equal(hypoRep.replayedExitCode, 1, 'hierarchy waiver violation must not be erased by hypothetical override');
      } finally {
        fs.rmSync(proj, { recursive: true, force: true });
      }
    });
  });

  it('P0-06 & P1-09: two-generation offline advisory update bypasses unversioned per-package cache (npm & polyglot) and enforces archive bounds', async () => {
    await withTempHome(async () => {
      const proj = makeTempDir('devcompass-rev02-adv-');
      const provider = require(path.join(ROOT, 'src/features/cve/github-advisory.provider'));
      const snapshotStore = require(path.join(ROOT, 'src/features/cve/snapshot-store'));
      const cacheManager = require(path.join(ROOT, 'src/features/cve/cache.manager'));
      const vulnChecker = require(path.join(ROOT, 'src/features/cve/vulnerability-checker'));
      const { analyzeEcosystems } = require(path.join(ROOT, 'src/features/ecosystems'));

      try {
        // Seed unversioned per-package cache with stale clean result from "before"
        cacheManager.set('gen-target', '1.0.0', [], 'npm');
        cacheManager.set('py-target', '1.0.0', [], 'PyPI');

        // Publish gen-1 (clean)
        provider.ingestOsvRecords([{
          id: 'GHSA-unrelated',
          summary: 'Unrelated',
          affected: [{ package: { ecosystem: 'npm', name: 'other' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '1.0.1' }] }] }]
        }], { generationId: 'gen-1' });

        fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'gen-app', version: '1.0.0', dependencies: { 'gen-target': '1.0.0' } }));
        fs.writeFileSync(path.join(proj, 'requirements.txt'), 'py-target==1.0.0\n');

        const r1 = await vulnChecker.checkProject(proj, null, { offline: true, useCache: true });
        assert.equal(r1.vulnerabilities.length, 0);
        assert.equal(r1.provenance.generationId, 'gen-1');

        // Publish gen-2 (now vulnerable!) within cache TTL
        provider.ingestOsvRecords([
          {
            id: 'GHSA-gen2-npm',
            summary: 'New npm vuln in gen-2',
            affected: [{ package: { ecosystem: 'npm', name: 'gen-target' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '1.1.0' }] }] }]
          },
          {
            id: 'GHSA-gen2-py',
            summary: 'New PyPI vuln in gen-2',
            affected: [{ package: { ecosystem: 'PyPI', name: 'py-target' }, ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed: '1.2.0' }] }] }]
          }
        ], { generationId: 'gen-2' });

        const r2 = await vulnChecker.checkProject(proj, null, { offline: true, useCache: true });
        assert.equal(r2.provenance.generationId, 'gen-2');
        assert.ok(r2.vulnerabilities.some(v => v.id === 'GHSA-gen2-npm'), 'must detect gen-2 finding despite clean unversioned cache entry');

        const p2 = await analyzeEcosystems(proj, { langs: 'python', offline: true, useCache: true });
        assert.ok(p2.findings.some(f => f.name === 'py-target'), 'polyglot offline scan must detect gen-2 PyPI finding despite clean unversioned cache');

        // P1-09: strict archive sync rejects malformed JSON; maxEntryBytes rejects oversize entries
        const badTar = zlib.gzipSync(Buffer.concat([
          makeUstarBlock('adv/advisories/github-reviewed/bad.json', Buffer.from('{broken')),
          Buffer.alloc(1024, 0)
        ]));
        const badPath = path.join(proj, 'bad.tar.gz');
        fs.writeFileSync(badPath, badTar);
        await assert.rejects(() => provider.syncFromArchiveStream(fs.createReadStream(badPath), { strict: true }), /Malformed JSON/);

        const oversizeTar = zlib.gzipSync(Buffer.concat([
          makeUstarBlock('adv/advisories/github-reviewed/ok.json', Buffer.from(JSON.stringify({ id: 'GHSA-ok', affected: [] }))),
          makeUstarBlock('adv/advisories/github-reviewed/big.json', Buffer.from('x'.repeat(200))),
          Buffer.alloc(1024, 0)
        ]));
        const bigPath = path.join(proj, 'big.tar.gz');
        fs.writeFileSync(bigPath, oversizeTar);
        const partial = await provider.syncFromArchiveStream(fs.createReadStream(bigPath), { generationId: 'gen-big', maxEntryBytes: 100 });
        assert.equal(partial.completeness_status, 'partial');
        assert.ok(partial.partial_reasons.some(r => r.startsWith('oversize-entry')));

        // Malformed ranges_json flagged as unsupported instead of silently clean
        const db = snapshotStore.getDb();
        db.prepare(`
          INSERT INTO affected (generation_id, ghsa_id, ecosystem, package_name, normalized_name, ranges_json)
          VALUES ('gen-big', 'GHSA-ok', 'npm', 'bad-range-pkg', 'bad-range-pkg', '{not-json')
        `).run();
        const malRange = snapshotStore.queryPackageWithProvenance('npm', 'bad-range-pkg', '1.0.0', { useMatchCache: false });
        assert.ok(malRange.provenance.unsupportedRangeTypes.includes('malformed-ranges-json'));
      } finally {
        fs.rmSync(proj, { recursive: true, force: true });
      }
    });
  });
});

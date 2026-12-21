// test/unit/step32-v603-roadmap-fixes.test.js
// Covers Work Packages A, B, and C:
// - REV-01..06: Policy parity across CLI/API/MCP, coverage gap metadata, targeted
//   CVE verification buckets, conservative reachability gating, Docker-only analyze.
// - REV-08..12: Multi-PM lockfile parsing + fail-closed missing lockfile, symmetric
//   post-install diff, physical occurrence integrity checks, single final JSON
//   emission on rollback/install failure, and mid-install try/catch recovery.
// - P2-01, P2-07, P2-08, P2-09, P3-01, P3-02, P3-03, P3-06.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { PassThrough } = require('stream');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '../..');
const BIN = path.join(ROOT, 'bin', 'devcompass.js');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeCleanPack(name = 'clean-pkg', version = '1.0.0', integrity = 'sha512-clean==') {
  return {
    name,
    'dist-tags': { latest: version },
    versions: {
      [version]: {
        name,
        version,
        license: 'MIT',
        dist: {
          integrity,
          tarball: `https://registry.npmjs.org/${name}/-/${name}-${version}.tgz`,
          attestations: { provenance: { predicateType: 'https://slsa.dev/provenance/v1' } }
        }
      }
    },
    time: { created: '2022-01-01T00:00:00.000Z', [version]: '2025-01-01T00:00:00.000Z' }
  };
}

describe('Step 32 (v6.0.3): Work Packages A, B & C hardening', () => {
  it('REV-01/02/03/05/06: enforces policy parity across CLI/API/MCP, rejects conflicts, and auto-scans Docker-only repos', async () => {
    const { resolveScanPolicyOptions } = require(path.join(ROOT, 'src/core/config/scan-options'));
    const { evaluatePolicy } = require(path.join(ROOT, 'src/core/services/policy-gate'));
    const { runAnalyze } = require(path.join(ROOT, 'src/features/analyze'));
    const { callTool } = require(path.join(ROOT, 'src/features/mcp/tools'));

    assert.throws(() => resolveScanPolicyOptions({ failOnIncomplete: true, allowIncomplete: true }, {}, { contextSource: 'cli' }), /Conflicting incomplete-scan options/i);

    assert.throws(
      () => resolveScanPolicyOptions({ allowIncomplete: true, jobPolicy: { requiresStrict: true } }, {}, { contextSource: 'cli' }),
      /mandatory job\/organization policy/i
    );

    const orgPolicy = resolveScanPolicyOptions(
      { jobPolicy: { requiresStrict: true } },
      { policy: { allowIncomplete: true } },
      { contextSource: 'sdk' }
    );
    assert.equal(orgPolicy.effectiveFailOnIncomplete, true);
    assert.equal(orgPolicy.effectiveAllowIncomplete, false);
    assert.equal(orgPolicy.origins.incomplete, 'organization');

    const unconfirmedReachGate = evaluatePolicy([
      {
        id: 'vuln:pkg@1.0.0:GHSA-1',
        name: 'pkg',
        version: '1.0.0',
        type: 'security',
        severity: 'CRITICAL',
        metadata: { reachability: { reachable: false, coverageComplete: false } }
      }
    ], {
      failOn: 'high',
      reachableOnly: true,
      failOnIncomplete: true,
      incomplete: true
    });
    assert.equal(unconfirmedReachGate.matched.length, 1);
    assert.equal(unconfirmedReachGate.exitCode, 1);
    assert.equal(unconfirmedReachGate.incomplete, true);

    const proj = makeTempDir('devcompass-rev06-docker-');
    const home = makeTempDir('devcompass-rev06-home-');
    try {
      fs.writeFileSync(path.join(proj, 'Dockerfile'), 'FROM node:latest\nUSER root\nCMD ["node", "app.js"]\n');
      const apiRes = await runAnalyze({
        projectPath: proj,
        offline: true,
        silent: true,
        saveHistory: false,
        failOn: 'high'
      });
      assert.ok(apiRes.metadata.container, 'Docker-only repo must auto-trigger container engine');
      assert.ok(apiRes.issues.some(i => i.ruleId && i.ruleId.startsWith('container-')));
      assert.equal(apiRes.metadata.coverage.complete !== undefined, true);
      assert.equal(typeof apiRes.exitCode, 'number');

      const mcpRes = await callTool('devcompass_analyze', {
        projectPath: proj,
        offline: true,
        failOn: 'high'
      });
      assert.equal(mcpRes.structuredContent.exitCode, apiRes.exitCode);

      const cliRes = spawnSync(process.execPath, [BIN, 'analyze', '-p', proj, '--offline', '--fail-on', 'high', '--fail-on-incomplete', '--allow-incomplete'], {
        encoding: 'utf8',
        env: { ...process.env, HOME: home, DEVCOMPASS_HOME: home, NO_COLOR: '1' }
      });
      assert.equal(cliRes.status, 3);
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('REV-04: separates resolved, remaining, and unverified counts cleanly on targeted remediation rescan', async () => {
    const { verifyTargetedVulnerabilities } = require(path.join(ROOT, 'src/features/fix'));
    const targeted = [
      { package: 'a', advisoryIds: ['GHSA-AAA'] },
      { package: 'b', advisoryIds: ['GHSA-BBB'] }
    ];

    const incompleteScan = verifyTargetedVulnerabilities(targeted, {
      issues: [],
      metadata: { collectorStatus: { cve: { status: 'failed' }, security: { status: 'complete' } } }
    });
    assert.equal(incompleteScan.verified, false);
    assert.equal(incompleteScan.checked, false);
    assert.equal(incompleteScan.incomplete, true);
    assert.equal(incompleteScan.resolvedCount, 0);
    assert.equal(incompleteScan.unverifiedCount, 2);

    const partialRemain = verifyTargetedVulnerabilities(targeted, {
      issues: [{ type: 'security', ruleId: 'vuln', name: 'b', advisoryIds: ['GHSA-BBB'] }],
      metadata: { collectorStatus: { cve: { status: 'complete' }, security: { status: 'complete' } } }
    });
    assert.equal(partialRemain.verified, false);
    assert.equal(partialRemain.checked, true);
    assert.equal(partialRemain.resolvedCount, 1);
    assert.equal(partialRemain.remainingCount, 1);
    assert.equal(partialRemain.unverifiedCount, 0);

    const cleanRes = verifyTargetedVulnerabilities(targeted, {
      issues: [],
      metadata: { collectorStatus: { cve: { status: 'complete' }, security: { status: 'complete' } } }
    });
    assert.equal(cleanRes.verified, true);
    assert.equal(cleanRes.resolvedCount, 2);
  });

  it('REV-08/09/10/11/12: multi-PM & occurrence integrity checks, single final JSON, and mid-install rollback recovery', async () => {
    const { parseLockfileNodesWithOccurrences, verifyInstalledLockfileIntegrities } = require(path.join(ROOT, 'src/features/preinstall/tree-resolver'));
    const { runCheck } = require(path.join(ROOT, 'src/features/preinstall'));

    // REV-10: nested duplicate package@version must not hide a tampered integrity
    const nestedLock = {
      lockfileVersion: 3,
      packages: {
        '': { name: 'app', version: '1.0.0', dependencies: { clean: '1.0.0' } },
        'node_modules/clean': { version: '1.0.0', integrity: 'sha512-GOOD==' },
        'node_modules/other/node_modules/clean': { version: '1.0.0', integrity: 'sha512-TAMPERED==' }
      }
    };
    const parsedNested = parseLockfileNodesWithOccurrences(nestedLock);
    assert.equal(parsedNested.occurrences.get('clean@1.0.0').length, 2);

    const dir = makeTempDir('devcompass-rev08-');
    try {
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', dependencies: { clean: '1.0.0' } }));
      fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify(nestedLock));
      const nestedVerify = verifyInstalledLockfileIntegrities({
        projectPath: dir,
        packageManager: 'npm',
        expectedIntegrities: new Map([['clean@1.0.0', 'sha512-GOOD==']]),
        screenedIds: new Set(['clean@1.0.0'])
      });
      assert.equal(nestedVerify.ok, false);
      assert.ok(nestedVerify.mismatches.some(m => m.path === 'node_modules/other/node_modules/clean' && m.reason === 'integrity-mismatch'));

      // REV-08: missing lockfile after install fails closed
      fs.rmSync(path.join(dir, 'package-lock.json'));
      const missingVerify = verifyInstalledLockfileIntegrities({
        projectPath: dir,
        packageManager: 'npm',
        screenedIds: new Set(['clean@1.0.0'])
      });
      assert.equal(missingVerify.ok, false);
      assert.equal(missingVerify.reason, 'missing-lockfile');

      // REV-08/09: pnpm-lock.yaml missing screened package fails & captures SRI
      fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\nimporters:\n  '.':\n    dependencies:\n      clean:\n        specifier: ^1.0.0\n        version: 1.0.0\npackages:\n  clean@1.0.0:\n    resolution: {integrity: sha512-BAD==}\n");
      const pnpmMismatch = verifyInstalledLockfileIntegrities({
        projectPath: dir,
        packageManager: 'pnpm',
        expectedIntegrities: new Map([['clean@1.0.0', 'sha512-GOOD==']]),
        screenedIds: new Set(['clean@1.0.0', 'other-dep@2.0.0'])
      });
      assert.equal(pnpmMismatch.ok, false);
      assert.ok(pnpmMismatch.mismatches.some(m => m.id === 'clean@1.0.0' && m.reason === 'integrity-mismatch'));
      assert.ok(pnpmMismatch.mismatches.some(m => m.id === 'other-dep@2.0.0' && m.reason === 'missing-screened-package'));

      // REV-11 + REV-12: single JSON output after mid-install error + rollback recovery
      fs.rmSync(path.join(dir, 'pnpm-lock.yaml'));
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0' }));
      fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'app', version: '1.0.0' } } }));

      const logs = [];
      const origLog = console.log;
      console.log = (...a) => logs.push(a.join(' '));
      let midErrRes;
      try {
        midErrRes = await runCheck(['clean-pkg@1.0.0'], {
          projectPath: dir,
          json: true,
          install: true,
          fetchPackument: async () => ({ found: true, packument: makeCleanPack('clean-pkg', '1.0.0', 'sha512-clean=='), error: null }),
          queryOsv: async () => ({ vulnerabilities: [] }),
          annotateExploits: async v => v,
          checkTyposquat: async () => null,
          installRunner: async (_bin, _args, cwd) => {
            fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', dependencies: { poisoned: '1.0.0' } }));
            throw new Error('simulated ECONNRESET mid-install');
          }
        });
      } finally {
        console.log = origLog;
      }

      assert.equal(logs.length, 1, 'JSON mode must emit exactly one final document after install/rollback');
      const emitted = JSON.parse(logs[0]);
      assert.equal(emitted.verdict, 'block');
      assert.equal(emitted.exitCode, 1);
      assert.equal(emitted.installFailed, true);
      assert.equal(emitted.recovery.attempted, true);
      assert.equal(emitted.recovery.manifestRestored, true);
      assert.equal(midErrRes.rolledBack, true);
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).dependencies, undefined);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P2-01: enforces MCP Content-Length bounds, schema validation, canonical allowedRoots, timeouts, and concurrency caps', async () => {
    const { createMcpServer } = require(path.join(ROOT, 'src/features/mcp/server'));
    const wsRoot = makeTempDir('devcompass-mcp-ws-');
    const outsideDir = makeTempDir('devcompass-mcp-out-');

    try {
      const symlinkEscape = path.join(wsRoot, 'escape-link');
      fs.symlinkSync(outsideDir, symlinkEscape);

      const input = new PassThrough();
      const output = new PassThrough();
      const responses = [];
      let buf = '';
      output.on('data', d => {
        buf += d.toString('utf8');
        const lines = buf.split('\n');
        buf = lines.pop();
        for (const l of lines) if (l.trim()) responses.push(JSON.parse(l));
      });

      const server = createMcpServer({
        input,
        output,
        allowedRoots: [wsRoot],
        maxMessageBytes: 1024,
        toolTimeoutMs: 80,
        maxConcurrentCalls: 2,
        callToolFn: async (name, args, ctx) => {
          if (name === 'slow_tool') {
            await new Promise(r => setTimeout(r, 250));
            return { content: [{ type: 'text', text: 'late' }] };
          }
          const realTools = require(path.join(ROOT, 'src/features/mcp/tools'));
          return realTools.callTool(name, args, ctx);
        }
      });

      const running = server.start();

      // 1. Oversized Content-Length frame
      const huge = 'x'.repeat(2000);
      input.write(`Content-Length: ${huge.length}\r\n\r\n${huge}`);
      // 2. Symlink escape outside allowedRoots -> -32602
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'devcompass_check_config', arguments: { projectPath: symlinkEscape } } })}\n`);
      // 3. Unknown argument / invalid schema -> -32602
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'devcompass_check_config', arguments: { bogusFlag: true } } })}\n`);
      // 4. Missing required argument -> -32602
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'devcompass_why', arguments: { projectPath: wsRoot } } })}\n`);
      // 5. Tool timeout -> isError: true
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'slow_tool', arguments: {} } })}\n`);
      input.end();

      await running;
      const byId = new Map(responses.map(r => [r.id, r]));
      assert.equal(byId.get(null).error.code, -32600);
      assert.equal(byId.get(10).error.code, -32602);
      assert.equal(byId.get(11).error.code, -32602);
      assert.equal(byId.get(12).error.code, -32602);
      assert.equal(byId.get(13).result.isError, true);
      assert.match(byId.get(13).result.content[0].text, /timed out/i);
    } finally {
      fs.rmSync(wsRoot, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('P2-07 & P3-03: BackupRestorer restricts restored files to manifest/lockfile allowlist and preserves target backup on cleanOldBackups', async () => {
    const BackupManager = require(path.join(ROOT, 'src/shared/utils/backup-manager'));
    const BackupRestorer = require(path.join(ROOT, 'src/shared/utils/backup-restorer'));

    const proj = makeTempDir('devcompass-bk-');
    try {
      fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'bk', version: '1.0.0' }));
      fs.writeFileSync(path.join(proj, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3 }));
      const manager = new BackupManager(proj);
      const restorer = new BackupRestorer(proj);

      const firstPath = await manager.createBackup('oldest', { timestamp: '2026-01-01T00:00:00.000Z' });
      const firstName = path.basename(firstPath);
      // Inject an unsafe file into the backup directory; restore must ignore it
      fs.writeFileSync(path.join(firstPath, '.npmrc'), '//evil/:_authToken=leak');
      fs.writeFileSync(path.join(firstPath, 'pwn.js'), 'console.log("pwn")');

      for (let i = 0; i < 6; i++) {
        await manager.cleanOldBackups(6, { excludeName: firstName });
        assert.ok(fs.existsSync(firstPath), 'excludeName must prevent pruning the target backup');
      }

      const restoreRes = await restorer.restore(firstName);
      assert.equal(restoreRes.success, true);
      assert.ok(restoreRes.filesRestored.includes('package.json'));
      assert.equal(fs.existsSync(path.join(proj, '.npmrc')), false);
      assert.equal(fs.existsSync(path.join(proj, 'pwn.js')), false);
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });

  it('P2-08/09, P3-01, P3-02, P3-06: uncached AI context has null score, home dir uses 0700/0600, legacy keys upgrade, DB prefers stored key, stdin secrets work, async-executor gone', async () => {
    assert.equal(fs.existsSync(path.join(ROOT, 'src/shared/utils/async-executor.js')), false);

    const contextBuilder = require(path.join(ROOT, 'src/features/ai/context.builder'));
    const { buildAnalysisContext } = require(path.join(ROOT, 'src/features/ai/prompt.templates'));
    const emptyProj = makeTempDir('devcompass-ai-empty-');
    try {
      fs.writeFileSync(path.join(emptyProj, 'package.json'), JSON.stringify({ name: 'uncached-app', version: '2.0.0' }));
      const ctx = await contextBuilder.buildContext(emptyProj);
      assert.equal(ctx.analysis.hasAnalysis, false);
      assert.equal(ctx.analysis.healthScore, null);
      assert.equal(ctx.analysis.totalIssues, null);
      const rendered = buildAnalysisContext(ctx, 'status?');
      assert.doesNotMatch(rendered, /8\.0\/10|Health Score:\s*0\/10/);
      assert.match(rendered, /No cached analysis available/i);
    } finally {
      fs.rmSync(emptyProj, { recursive: true, force: true });
    }

    // Legacy key transparent re-encryption, DB priority over env, 0700/0600 modes, and CLI stdin secret loading
    const isoHome = makeTempDir('devcompass-p209-home-');
    const savedHome = process.env.DEVCOMPASS_HOME;
    const savedOpenAiEnv = process.env.OPENAI_API_KEY;
    process.env.DEVCOMPASS_HOME = isoHome;
    try {
      const encryption = require(path.join(ROOT, 'src/shared/utils/encryption'));
      const tokenManager = require(path.join(ROOT, 'src/features/ai/token.manager'));
      const aiDatabase = require(path.join(ROOT, 'src/features/ai/ai.database'));

      // Encrypt using legacy unsalted key manually and store directly in DB
      const legacyKey = crypto.createHash('sha256').update(`${os.hostname()}-${os.userInfo().username}`).digest();
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', legacyKey, iv);
      let enc = cipher.update('sk-stored-db-secret-123456', 'utf8', 'hex');
      enc += cipher.final('hex');
      const legacyCipher = iv.toString('hex') + cipher.getAuthTag().toString('hex') + enc;

      aiDatabase.addProvider('openai', legacyCipher, 'gpt-4o-mini', null);
      process.env.OPENAI_API_KEY = 'sk-env-should-not-override-db';
      const prov = tokenManager.getProvider('openai');
      assert.equal(prov.getApiKey(), 'sk-stored-db-secret-123456', 'P3-01: must prefer explicit DB key over env var');

      const upgradedRow = aiDatabase.getProvider('openai');
      assert.notEqual(upgradedRow.api_key, legacyCipher, 'P2-09: legacy key should transparently upgrade on read');
      assert.equal(encryption.decryptWithStatus(upgradedRow.api_key).usedLegacyKey, false);

      if (process.platform !== 'win32') {
        const dirMode = fs.statSync(isoHome).mode & 0o777;
        const dbMode = fs.statSync(path.join(isoHome, 'ai.db')).mode & 0o777;
        assert.equal(dirMode, 0o700);
        assert.equal(dbMode, 0o600);
      }

      // P3-02: config --github-token-stdin & argv deprecation warning
      const stdinRes = spawnSync(process.execPath, [BIN, 'config', '--github-token-stdin'], {
        input: 'ghp_stdinsecret1234567890\n',
        encoding: 'utf8',
        env: { ...process.env, HOME: isoHome, DEVCOMPASS_HOME: isoHome, NO_COLOR: '1' }
      });
      assert.equal(stdinRes.status, 0, stdinRes.stderr);

      const argvWarnRes = spawnSync(process.execPath, [BIN, 'cve', 'key', '--set', '--api-key', 'nvd-test-key-1234'], {
        encoding: 'utf8',
        env: { ...process.env, HOME: isoHome, DEVCOMPASS_HOME: isoHome, NO_COLOR: '1' }
      });
      assert.equal(argvWarnRes.status, 0, argvWarnRes.stderr);
      assert.match(argvWarnRes.stderr, /--api-key-stdin/i);
    } finally {
      try { require(path.join(ROOT, 'src/features/ai/ai.database')).close(); } catch { /* ignore */ }
      try { require(path.join(ROOT, 'src/features/config/config.database')).close(); } catch { /* ignore */ }
      try { require(path.join(ROOT, 'src/features/cve/database')).close(); } catch { /* ignore */ }
      if (savedHome === undefined) delete process.env.DEVCOMPASS_HOME;
      else process.env.DEVCOMPASS_HOME = savedHome;
      if (savedOpenAiEnv === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = savedOpenAiEnv;
      try {
        fs.rmSync(isoHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch (err) {
        if (err?.code !== 'EPERM' && err?.code !== 'EBUSY') throw err;
      }
    }
  });
});

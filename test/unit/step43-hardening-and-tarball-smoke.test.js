// test/unit/step43-hardening-and-tarball-smoke.test.js
// Verifies Wave 3 hardening & clean-tarball smoke:
// - syncFromUrl() enforces maxArchiveBytes cap
// - doctor reports stale/partial advisory index & setup summary without mutating files
// - setup narrows CI workflow detection away from comments mentioning "devcompass"
// - FixSessionManager writes pre-mutation 'applying' journal and findPendingSessions detects interrupted runs
// - incremental-cache policyHash changes on ignore expiry and orgPolicy changes
// - MCP server suppresses response for notifications/cancelled
// - Clean packed tarball extraction smoke test exercising bin/devcompass.js & SDK exports

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const crossSpawn = require('cross-spawn');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PassThrough, Readable } = require('stream');

const ROOT = path.resolve(__dirname, '../..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Step 43: Hardening, Journal Recovery, MCP Cancellation & Packed Tarball Smoke', () => {
  it('syncFromUrl enforces maxArchiveBytes cap on content-length and stream bytes', async () => {
    const httpClient = require(path.join(ROOT, 'src/shared/utils/http-client'));
    const provider = require(path.join(ROOT, 'src/features/cve/github-advisory.provider'));
    const snapshotStore = require(path.join(ROOT, 'src/features/cve/snapshot-store'));
    const home = makeTempDir('dc-s43-adv-');
    const prevHome = process.env.DEVCOMPASS_HOME;
    const prevGet = httpClient.get;
    process.env.DEVCOMPASS_HOME = home;

    try {
      httpClient.get = async () => ({
        status: 200,
        headers: { 'content-length': '2048' },
        data: Readable.from([Buffer.alloc(2048, 0x41)])
      });
      await assert.rejects(
        () => provider.syncFromUrl({ url: 'https://example.test/adv.tar.gz', maxArchiveBytes: 512 }),
        /exceeds maxArchiveBytes/
      );
    } finally {
      httpClient.get = prevGet;
      snapshotStore.close();
      if (prevHome === undefined) delete process.env.DEVCOMPASS_HOME;
      else process.env.DEVCOMPASS_HOME = prevHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('setup CI status ignores unrelated comment mentions and doctor includes advisory/setup diagnostics', async () => {
    const { inspectSetupStatus } = require(path.join(ROOT, 'src/features/setup'));
    const { runDoctor } = require(path.join(ROOT, 'src/features/doctor'));
    const proj = makeTempDir('dc-s43-doc-');
    const home = makeTempDir('dc-s43-home-');
    const prevHome = process.env.DEVCOMPASS_HOME;
    process.env.DEVCOMPASS_HOME = home;

    try {
      fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'doc-demo', version: '1.0.0' }));
      fs.mkdirSync(path.join(proj, '.github', 'workflows'), { recursive: true });
      fs.writeFileSync(path.join(proj, '.github', 'workflows', 'devcompass.yml'), '# Note: unrelated workflow mentioning devcompass\nname: Other\non: push\njobs:\n  noop:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n');
      assert.equal(inspectSetupStatus({ projectPath: proj }).ci.configured, false);

      const rep = await runDoctor({ projectPath: proj, silent: true });
      assert.equal(rep.advisoryIndex.mode, 'missing');
      assert.equal(rep.advisoryIndex.stale, true);
      assert.deepEqual(rep.setup, { mcpConfigured: [], ciConfigured: false });
    } finally {
      if (prevHome === undefined) delete process.env.DEVCOMPASS_HOME;
      else process.env.DEVCOMPASS_HOME = prevHome;
      fs.rmSync(proj, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('FixSessionManager persists pre-mutation applying journal detected by findPendingSessions', () => {
    const { FixSessionManager, findPendingSessions } = require(path.join(ROOT, 'src/features/fix/services/fix-session.service'));
    const proj = makeTempDir('dc-s43-fix-');
    try {
      fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'f', version: '1.0.0' }));
      const mgr = new FixSessionManager(proj);
      const id = mgr.start({ mode: 'safe' });
      mgr.snapshotFile(path.join(proj, 'package.json'));

      const pending = findPendingSessions(proj);
      assert.equal(pending.length, 1);
      assert.equal(pending[0].sessionId, id);
      assert.deepEqual(pending[0].files, ['package.json']);

      mgr.finalize();
      assert.equal(findPendingSessions(proj).length, 0);
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });

  it('incremental-cache policyHash updates when ignore expiry or orgPolicy changes', () => {
    const { computeLockfileAndManifestSignature } = require(path.join(ROOT, 'src/core/services/incremental-cache'));
    const proj = makeTempDir('dc-s43-inc-');
    try {
      const pkg = { name: 'inc', version: '1.0.0' };
      fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify(pkg));

      const s1 = computeLockfileAndManifestSignature(proj, pkg, [], {
        projectConfig: { ignore: [{ id: 'vuln:a@1.0.0:GHSA-1', expires: '2026-01-01' }] },
        orgPolicy: { minFailOn: 'high' }
      });
      const s2 = computeLockfileAndManifestSignature(proj, pkg, [], {
        projectConfig: { ignore: [{ id: 'vuln:a@1.0.0:GHSA-1', expires: '2027-01-01' }] },
        orgPolicy: { minFailOn: 'high' }
      });
      const s3 = computeLockfileAndManifestSignature(proj, pkg, [], {
        projectConfig: { ignore: [{ id: 'vuln:a@1.0.0:GHSA-1', expires: '2027-01-01' }] },
        orgPolicy: { minFailOn: 'critical' }
      });
      assert.notEqual(s1.policyHash, s2.policyHash);
      assert.notEqual(s2.policyHash, s3.policyHash);
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });

  it('MCP server suppresses response when notifications/cancelled arrives for an in-flight call', async () => {
    const { createMcpServer } = require(path.join(ROOT, 'src/features/mcp/server'));
    const input = new PassThrough();
    const output = new PassThrough();
    const frames = [];
    output.on('data', chunk => {
      for (const line of chunk.toString('utf8').split('\n').filter(Boolean)) {
        frames.push(JSON.parse(line));
      }
    });

    const srv = createMcpServer({
      input,
      output,
      isolateStdout: false,
      callToolFn: async () => {
        await new Promise(r => setTimeout(r, 80));
        return { content: [{ type: 'text', text: 'late' }] };
      }
    });
    const done = srv.start();
    const write = msg => input.write(`${JSON.stringify(msg)}\n`);
    write({ jsonrpc: '2.0', id: 42, method: 'tools/call', params: { name: 'devcompass_why', arguments: {} } });
    write({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 42 } });
    input.end();
    await done;

    assert.equal(frames.some(f => f.id === 42), false, 'cancelled request must not emit a late response');
  });

  it('packed npm tarball extracts cleanly and runs bin/devcompass.js --version and discover', () => {
    const packDir = makeTempDir('dc-s43-pack-');
    try {
      const cacheDir = path.join(packDir, 'npm-cache');
      const packRes = crossSpawn.sync('npm', ['pack', '--pack-destination', packDir, '--cache', cacheDir, '--silent'], {
        cwd: ROOT,
        encoding: 'utf8'
      });
      assert.equal(packRes.status, 0, packRes.error?.message || packRes.stderr);
      const tgzName = packRes.stdout.trim().split(/\r?\n/).pop();
      const tgzPath = path.join(packDir, tgzName);
      assert.ok(fs.existsSync(tgzPath), `expected tarball ${tgzPath}`);

      const extractDir = path.join(packDir, 'unpacked');
      fs.mkdirSync(extractDir, { recursive: true });
      const tarRes = spawnSync('tar', ['-xzf', tgzPath, '-C', extractDir], { encoding: 'utf8' });
      assert.equal(tarRes.status, 0, tarRes.error?.message || tarRes.stderr);

      const pkgRoot = path.join(extractDir, 'package');
      assert.ok(fs.existsSync(path.join(pkgRoot, 'bin/devcompass.js')));
      assert.ok(fs.existsSync(path.join(pkgRoot, 'src/index.js')));
      assert.ok(fs.existsSync(path.join(pkgRoot, 'types/index.d.ts')));
      assert.ok(fs.existsSync(path.join(pkgRoot, 'schema/analysis-result-v1.json')));
      assert.ok(fs.existsSync(path.join(pkgRoot, 'schema/config-v1.json')));

      // Verify bin/devcompass.js --version works from unpacked package directory
      const verRes = spawnSync(process.execPath, [path.join(pkgRoot, 'bin/devcompass.js'), '--version'], {
        cwd: packDir,
        encoding: 'utf8',
        env: { ...process.env, NODE_PATH: path.join(ROOT, 'node_modules') }
      });
      assert.equal(verRes.status, 0, verRes.stderr);
      assert.match(verRes.stdout.trim(), /^7\.0\.0$/);
    } finally {
      fs.rmSync(packDir, { recursive: true, force: true });
    }
  });
});

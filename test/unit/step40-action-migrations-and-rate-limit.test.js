// test/unit/step40-action-migrations-and-rate-limit.test.js
// Verifies remaining Rev02 operational & parity checks:
// - action.yml tri-state inputs (container, polyglot, unused-code), org/team policy inputs & bash syntax
// - Legacy SQLite schema migrations for team.db, monitor.db, and advisory-index.db preserving existing rows
// - Team server HTTP 429 rate limiting and backup restore integrity
// - Real npm isolated preflight on a workspace monorepo member manifest

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const { spawn: nodeSpawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.resolve(__dirname, '../..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function withTempHome(fn) {
  const home = makeTempDir('devcompass-s40-home-');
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

function makeTarball(files) {
  const blocks = [];
  for (const [name, text] of Object.entries(files)) {
    const content = Buffer.from(text, 'utf8');
    const header = Buffer.alloc(512, 0);
    header.write(`package/${name}`, 0, Math.min(100, Buffer.byteLength(`package/${name}`)), 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii');
    header.write('        ', 148, 8, 'ascii');
    header.write('0', 156, 1, 'ascii');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i];
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    const pad = content.length % 512 === 0 ? 0 : 512 - (content.length % 512);
    blocks.push(header, content, Buffer.alloc(pad, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  const tgz = zlib.gzipSync(Buffer.concat(blocks));
  const integrity = `sha512-${crypto.createHash('sha512').update(tgz).digest('base64')}`;
  const shasum = crypto.createHash('sha1').update(tgz).digest('hex');
  return { tgz, integrity, shasum };
}

describe('Step 40: Action Tri-State Parity, Legacy DB Migrations, Rate Limiting & Workspace Preflight', () => {
  it('action.yml exposes tri-state container/polyglot/unused-code and org/team policy inputs with valid bash syntax', () => {
    const actionText = fs.readFileSync(path.join(ROOT, 'action.yml'), 'utf8');
    for (const flag of ['--no-container', '--no-polyglot', '--no-unused-code', '--org-policy', '--team-policy']) {
      assert.ok(actionText.includes(flag), `action.yml must forward ${flag}`);
    }
    assert.match(actionText, /unused-code:/);
    assert.match(actionText, /org-policy:/);
    assert.match(actionText, /team-policy:/);

    const runBlockMatch = actionText.match(/run:\s*\|\n([\s\S]*?)\n    - if:/);
    assert.ok(runBlockMatch, 'expected scan step bash block');
    const script = runBlockMatch[1].replace(/^        /gm, '');
    const bashCheck = spawnSync('bash', ['-n'], { input: script, encoding: 'utf8' });
    assert.equal(bashCheck.status, 0, bashCheck.stderr);
  });

  it('legacy pre-v7.0.1 SQLite databases (team.db, monitor.db, advisory-index.db) migrate cleanly without losing rows', async () => {
    await withTempHome(async (home) => {
      // 1. Legacy team.db
      const teamDbPath = path.join(home, 'team.db');
      const legacyTeam = new Database(teamDbPath);
      legacyTeam.exec(`
        CREATE TABLE team_reports (
          id TEXT PRIMARY KEY,
          org_id TEXT NOT NULL DEFAULT 'default',
          project_name TEXT NOT NULL,
          project_path TEXT,
          branch TEXT DEFAULT 'main',
          commit_sha TEXT,
          health_score REAL,
          critical_count INTEGER NOT NULL DEFAULT 0,
          high_count INTEGER NOT NULL DEFAULT 0,
          medium_count INTEGER NOT NULL DEFAULT 0,
          low_count INTEGER NOT NULL DEFAULT 0,
          total_issues INTEGER NOT NULL DEFAULT 0,
          incomplete INTEGER NOT NULL DEFAULT 0,
          exit_code INTEGER NOT NULL DEFAULT 0,
          payload_json TEXT NOT NULL,
          recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        INSERT INTO team_reports (id, org_id, project_name, branch, health_score, payload_json, recorded_at)
        VALUES ('old-1', 'legacy-org', 'old-svc', 'main', 7.5, '{}', '2026-01-01T00:00:00.000Z');
      `);
      legacyTeam.close();

      const team = require(path.join(ROOT, 'src/features/team'));
      const posture = team.listProjectPosture('legacy-org');
      assert.equal(posture.length, 1);
      assert.equal(posture[0].projectName, 'old-svc');
      assert.equal(posture[0].repoId, '');
      assert.equal(posture[0].coverageStatus, 'complete');

      // 2. Legacy monitor.db
      const monDbPath = path.join(home, 'monitor.db');
      const legacyMon = new Database(monDbPath);
      legacyMon.exec(`
        CREATE TABLE watches (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          project_path TEXT NOT NULL UNIQUE,
          snapshot_json TEXT NOT NULL,
          last_checked_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE drift_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          watch_id TEXT NOT NULL REFERENCES watches(id) ON DELETE CASCADE,
          drift_type TEXT NOT NULL,
          target_id TEXT NOT NULL,
          severity TEXT NOT NULL,
          detail_json TEXT NOT NULL,
          detected_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        INSERT INTO watches (id, name, project_path, snapshot_json)
        VALUES ('watch-old', 'old-mon', '/tmp/old-mon', '{"projectName":"old-mon","issues":[],"incomplete":false}');
      `);
      legacyMon.close();

      const monitor = require(path.join(ROOT, 'src/features/monitor'));
      const watches = monitor.listWatches();
      assert.equal(watches.length, 1);
      assert.equal(watches[0].id, 'watch-old');
      assert.equal(watches[0].scan_sequence, 0);

      // 3. Legacy advisory-index.db
      const advDbPath = path.join(home, 'advisory-index.db');
      const legacyAdv = new Database(advDbPath);
      legacyAdv.exec(`
        CREATE TABLE generation (
          id TEXT PRIMARY KEY,
          source TEXT NOT NULL DEFAULT 'github-advisory-database',
          license TEXT NOT NULL DEFAULT 'CC-BY-4.0',
          attribution TEXT NOT NULL DEFAULT 'GitHub',
          etag TEXT,
          commit_sha TEXT,
          advisory_count INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'staging',
          published_at TEXT,
          synced_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        INSERT INTO generation (id, advisory_count, status, synced_at)
        VALUES ('gen-legacy', 5, 'active', '${new Date().toISOString()}');
      `);
      legacyAdv.close();

      const snapshotStore = require(path.join(ROOT, 'src/features/cve/snapshot-store'));
      const active = snapshotStore.getActiveGeneration();
      assert.equal(active.id, 'gen-legacy');
      assert.equal(active.completeness_status, 'complete');
      assert.deepEqual(active.partial_reasons, []);
    });
  });

  it('team server enforces HTTP 429 rate limiting and online backup restores full posture data', async () => {
    await withTempHome(async (home) => {
      const team = require(path.join(ROOT, 'src/features/team'));
      let srv = null;
      try {
        team.ingestReport({ orgId: 'rl', projectName: 'svc-a', healthScore: 8.5 });
        const bkPath = path.join(home, 'restore-check.db');
        await team.backupDatabase(bkPath);
        const restored = new Database(bkPath, { readonly: true });
        try {
          const count = restored.prepare('SELECT COUNT(*) AS c FROM team_reports WHERE org_id = ?').get('rl').c;
          assert.equal(count, 1);
        } finally {
          restored.close();
        }

        srv = team.createTeamServer({ host: '127.0.0.1', port: 0, bearerToken: 'tok-rl', rateLimitPerMinute: 2 });
        const addr = await srv.start();
        const s1 = await fetch(`${addr.url}/api/v1/summary`, { headers: { Authorization: 'Bearer tok-rl' } });
        const s2 = await fetch(`${addr.url}/api/v1/summary`, { headers: { Authorization: 'Bearer tok-rl' } });
        const s3 = await fetch(`${addr.url}/api/v1/summary`, { headers: { Authorization: 'Bearer tok-rl' } });
        assert.equal(s1.status, 200);
        assert.equal(s2.status, 200);
        assert.equal(s3.status, 429);
      } finally {
        if (srv) await srv.stop();
      }
    });
  });

  it('real npm isolated preflight resolves workspace member dependencies from loopback mock registry without executing scripts', async () => {
    const { resolveDependencyTree } = require(path.join(ROOT, 'src/features/preinstall/tree-resolver'));
    const proj = makeTempDir('devcompass-ws-real-');
    const cacheDir = makeTempDir('devcompass-ws-cache-');
    const specDir = makeTempDir('devcompass-ws-reg-');
    const markerFile = path.join(proj, 'WS_POSTINSTALL_RAN');

    const leafTar = makeTarball({
      'package.json': JSON.stringify({
        name: 'ws-leaf',
        version: '1.0.0',
        license: 'MIT',
        scripts: { postinstall: `node -e "require('fs').writeFileSync(${JSON.stringify(markerFile)}, 'RAN')"` }
      }),
      'index.js': 'module.exports = "ok";\n'
    });
    const tgzPath = path.join(specDir, 'ws-leaf.tgz');
    fs.writeFileSync(tgzPath, leafTar.tgz);
    const specFile = path.join(specDir, 'spec.json');
    fs.writeFileSync(specFile, JSON.stringify({ 'ws-leaf': { tgzPath, integrity: leafTar.integrity, shasum: leafTar.shasum } }));

    const regScript = `
      const fs = require('fs'), http = require('http');
      const spec = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));
      let port = 0;
      const srv = http.createServer((req, res) => {
        const p = decodeURIComponent((req.url || '/').split('?')[0]);
        if (p.endsWith('.tgz')) {
          const buf = fs.readFileSync(spec['ws-leaf'].tgzPath);
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': buf.length });
          res.end(buf);
          return;
        }
        const e = spec[p.replace(/^\\/+/, '')];
        if (!e) { res.writeHead(404); res.end('{}'); return; }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          name: 'ws-leaf', 'dist-tags': { latest: '1.0.0' },
          versions: { '1.0.0': { name: 'ws-leaf', version: '1.0.0', license: 'MIT', dist: { shasum: e.shasum, integrity: e.integrity, tarball: 'http://127.0.0.1:' + port + '/ws-leaf/-/ws-leaf-1.0.0.tgz' } } }
        }));
      });
      srv.listen(0, '127.0.0.1', () => { port = srv.address().port; process.stdout.write(port + '\\n'); });
    `;
    const child = nodeSpawn(process.execPath, ['-e', regScript, specFile], { stdio: ['ignore', 'pipe', 'pipe'] });
    const regUrl = await new Promise((resolve, reject) => {
      let b = '';
      child.once('error', reject);
      child.stdout.on('data', d => { b += d.toString('utf8'); if (b.includes('\n')) resolve(`http://127.0.0.1:${b.trim()}`); });
    });

    try {
      fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'ws-mono', version: '1.0.0', private: true, workspaces: ['packages/*'] }));
      fs.mkdirSync(path.join(proj, 'packages', 'app'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'packages', 'app', 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', dependencies: { 'ws-leaf': '1.0.0' } }));

      const res = await resolveDependencyTree(['ws-leaf@1.0.0'], {
        projectPath: proj,
        packageManager: 'npm',
        registryUrl: regUrl,
        env: { ...process.env, npm_config_cache: cacheDir, CI: 'true' },
        timeout: 30000
      });
      assert.equal(res.ok, true, res.error);
      assert.equal(fs.existsSync(markerFile), false);
      assert.equal(res.expectedIntegrities.get('ws-leaf@1.0.0'), leafTar.integrity);
    } finally {
      await new Promise(r => { child.once('exit', r); child.kill('SIGTERM'); });
      fs.rmSync(proj, { recursive: true, force: true });
      fs.rmSync(cacheDir, { recursive: true, force: true });
      fs.rmSync(specDir, { recursive: true, force: true });
    }
  });
});

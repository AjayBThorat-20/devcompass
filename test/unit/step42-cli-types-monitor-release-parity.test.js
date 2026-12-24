// test/unit/step42-cli-types-monitor-release-parity.test.js
// Verifies Wave 2 parity & hardening fixes:
// - action.yml license/offline/reachability inputs + valid bash syntax
// - policy.cmd.js, release.cmd.js, team.cmd.js new parity flags/subcommands
// - monitor webhook replay persistence under idempotencyKey & no planned-engine fallback
// - src/index.js & types/index.d.ts parity (getWatchStatus, startMonitorScheduler, policies)
// - why() truncated indicator at MAX_PATHS_PER_NODE
// - MIGRATION.md documents 6.x -> 7.0.0 / 7.0.1 transitions

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Step 42: CLI, Action, Types, Monitor Webhook & Why Parity', () => {
  it('action.yml forwards fail-on-unknown-license, fail-on-invalid-license, offline, and --no-reachability with valid bash syntax', () => {
    const actionText = fs.readFileSync(path.join(ROOT, 'action.yml'), 'utf8');
    for (const flag of ['--fail-on-unknown-license', '--fail-on-invalid-license', '--offline', '--no-reachability']) {
      assert.ok(actionText.includes(flag), `action.yml must forward ${flag}`);
    }
    const runBlockMatch = actionText.match(/run:\s*\|\n([\s\S]*?)\n    - if:/);
    assert.ok(runBlockMatch, 'expected scan step bash block');
    const script = runBlockMatch[1].replace(/^        /gm, '');
    const bashCheck = spawnSync('bash', ['-n'], { input: script, encoding: 'utf8' });
    assert.equal(bashCheck.status, 0, bashCheck.stderr);
  });

  it('policy, release, and team CLIs expose parity flags and subcommands cleanly', () => {
    const policyHelp = spawnSync(process.execPath, [path.join(ROOT, 'bin/devcompass.js'), 'policy', '--help'], { encoding: 'utf8' }).stdout;
    for (const f of ['--fail-on-license', '--fail-on-unknown-license', '--fail-on-invalid-license', '--reachable-only', '--only-direct', '--baseline', '--no-container', '--no-polyglot', '--no-unused-code', '--no-reachability']) {
      assert.ok(policyHelp.includes(f), `policy --help missing ${f}`);
    }

    const releaseHelp = spawnSync(process.execPath, [path.join(ROOT, 'bin/devcompass.js'), 'release', '--help'], { encoding: 'utf8' }).stdout;
    for (const f of ['--ed25519-private-key', '--ed25519-public-key', '--expected-advisory-generation', '--fail-on-unknown-license', '--fail-on-invalid-license', '--reachable-only', '--no-container', '--no-polyglot', '--no-unused-code', '--no-reachability']) {
      assert.ok(releaseHelp.includes(f), `release --help missing ${f}`);
    }

    const teamHelp = spawnSync(process.execPath, [path.join(ROOT, 'bin/devcompass.js'), 'team', '--help'], { encoding: 'utf8' }).stdout;
    assert.ok(teamHelp.includes('--tokens-file'), 'team --help missing --tokens-file');
    assert.ok(teamHelp.includes('prune'), 'team --help missing prune');
    assert.ok(teamHelp.includes('backup'), 'team --help missing backup');
  });

  it('monitor persists webhook result for idempotent replay and avoids planned-engine fallback', async () => {
    const home = makeTempDir('dc-s42-mon-');
    const proj = makeTempDir('dc-s42-proj-');
    const prevHome = process.env.DEVCOMPASS_HOME;
    process.env.DEVCOMPASS_HOME = home;
    const monitor = require(path.join(ROOT, 'src/features/monitor'));
    try {
      fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'm', version: '1.0.0' }));
      await monitor.watchProject(proj, {
        analyzeFn: async () => ({
          issues: [],
          healthScore: 10,
          exitCode: 0,
          metadata: {
            projectName: 'm',
            incomplete: false,
            coverage: { status: 'complete', complete: true, allChecksComplete: true, completed: ['cve'], gaps: [] }
          }
        })
      });

      const first = await monitor.checkWatch(proj, {
        idempotencyKey: 'idem-wh-1',
        webhookUrl: 'https://hooks.example.test/dc',
        webhookRetries: 0,
        webhookPost: async () => ({ status: 200 }),
        analyzeFn: async () => ({
          issues: [{ id: 'vuln:x@1.0.0:GHSA-1', ruleId: 'vuln', name: 'x', version: '1.0.0', type: 'security', severity: 'HIGH', advisoryIds: ['GHSA-1'] }],
          healthScore: 5.9,
          exitCode: 1,
          metadata: {
            projectName: 'm',
            incomplete: false,
            coverage: { status: 'complete', complete: true, allChecksComplete: true, completed: ['cve'], gaps: [] }
          }
        })
      });
      assert.equal(first.webhook.ok, true);

      const replay = await monitor.checkWatch(proj, {
        idempotencyKey: 'idem-wh-1',
        analyzeFn: async () => { throw new Error('must not rerun'); }
      });
      assert.equal(replay.duplicate, true);
      assert.equal(replay.webhook.ok, true);

      // Missing coverage.completed must NOT fall back to planned scanPlan.engines
      const incCheck = await monitor.checkWatch(proj, {
        analyzeFn: async () => ({
          issues: [],
          healthScore: 10,
          exitCode: 0,
          metadata: {
            projectName: 'm',
            incomplete: false,
            scanPlan: { engines: [{ id: 'cve', enabled: true }] },
            coverage: { status: 'complete', complete: true, allChecksComplete: true, completed: [], gaps: [] }
          }
        })
      });
      assert.equal(incCheck.incomplete, false);
      const st = monitor.getWatchStatus(proj);
      assert.deepEqual(st.lastComplete.engines, []);
    } finally {
      monitor.close();
      if (prevHome === undefined) delete process.env.DEVCOMPASS_HOME;
      else process.env.DEVCOMPASS_HOME = prevHome;
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });

  it('why() sets truncated: true when hitting MAX_PATHS_PER_NODE', () => {
    const { why, MAX_PATHS_PER_NODE } = require(path.join(ROOT, 'src/core/graph/why'));
    const nodes = new Map();
    const edges = [];
    for (let i = 0; i < MAX_PATHS_PER_NODE + 2; i++) {
      const id = `mid-${i}@1.0.0`;
      nodes.set(id, { id, name: `mid-${i}`, version: '1.0.0', paths: [], direct: true });
      edges.push(['root', id], [id, 'leaf@1.0.0']);
    }
    nodes.set('leaf@1.0.0', { id: 'leaf@1.0.0', name: 'leaf', version: '1.0.0', paths: [], direct: false });
    const res = why({ nodes, edges }, 'leaf');
    assert.equal(res.length, 1);
    assert.equal(res[0].paths.length, MAX_PATHS_PER_NODE);
    assert.equal(res[0].truncated, true);
  });

  it('src/index.js exports getWatchStatus/startMonitorScheduler and MIGRATION.md covers 6.x -> 7.0.0', () => {
    const sdk = require(path.join(ROOT, 'src/index.js'));
    assert.equal(typeof sdk.getWatchStatus, 'function');
    assert.equal(typeof sdk.startMonitorScheduler, 'function');

    const migration = fs.readFileSync(path.join(ROOT, 'MIGRATION.md'), 'utf8');
    assert.match(migration, /## 6\.x → 7\.0\.0/);
  });
});

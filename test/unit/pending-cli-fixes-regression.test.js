'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { FixSessionManager } = require('../../src/features/fix/services/fix-session.service');
const BackupManager = require('../../src/shared/utils/backup-manager');

const ROOT = path.resolve(__dirname, '..', '..');
const BIN = path.join(ROOT, 'bin', 'devcompass.js');

function runCli(args, { cwd = ROOT, home } = {}) {
  const env = { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' };
  if (home) {
    env.HOME = home;
    env.DEVCOMPASS_HOME = home;
  }
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    env,
    encoding: 'utf8'
  });
}

test('graph --help lists all supported filter values', () => {
  const res = runCli(['graph', '--help']);
  assert.equal(res.status, 0, res.stderr);
  for (const filter of ['all', 'vulnerable', 'outdated', 'deprecated', 'unused', 'conflict']) {
    assert.ok(res.stdout.includes(filter), `expected --help output to mention filter "${filter}"`);
  }
});

test('ai, cve, and llm CLI validation failures set non-zero exit codes', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-cli-exit-'));
  try {
    const aiAsk = runCli(['ai', 'ask'], { home });
    assert.equal(aiAsk.status, 3);
    assert.match(aiAsk.stdout + aiAsk.stderr, /Question required/i);

    const aiAlt = runCli(['ai', 'alternatives'], { home });
    assert.equal(aiAlt.status, 3);
    assert.match(aiAlt.stdout + aiAlt.stderr, /Package name required/i);

    const cveUnknown = runCli(['cve', 'unknown-subcommand'], { home });
    assert.equal(cveUnknown.status, 1);
    assert.match(cveUnknown.stdout + cveUnknown.stderr, /Unknown subcommand/i);

    const cveMissingKey = runCli(['cve', 'key', '--set'], { home });
    assert.equal(cveMissingKey.status, 1);
    assert.match(cveMissingKey.stdout + cveMissingKey.stderr, /API key is required/i);

    const llmNoProvider = runCli(['llm', 'add'], { home });
    assert.equal(llmNoProvider.status, 1);
    assert.match(llmNoProvider.stdout + llmNoProvider.stderr, /Provider name is required/i);

    const llmBadProvider = runCli(['llm', 'add', '--provider', 'bogus', '--token', 'x', '--model', 'm'], { home });
    assert.equal(llmBadProvider.status, 1);
    assert.match(llmBadProvider.stdout + llmBadProvider.stderr, /Invalid provider/i);

    const llmDefaultMissing = runCli(['llm', 'default'], { home });
    assert.equal(llmDefaultMissing.status, 1);

    const llmUpdateMissing = runCli(['llm', 'update', 'local'], { home });
    assert.equal(llmUpdateMissing.status, 1);

    const llmRemoveMissing = runCli(['llm', 'remove'], { home });
    assert.equal(llmRemoveMissing.status, 1);

    const llmTestMissing = runCli(['llm', 'test'], { home });
    assert.equal(llmTestMissing.status, 1);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('fix undo and backup restore show bun.lockb when project uses binary Bun lockfile', async () => {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-bun-lockb-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-bun-home-'));
  try {
    const pkgPath = path.join(projectDir, 'package.json');
    const lockbPath = path.join(projectDir, 'bun.lockb');
    fs.writeFileSync(pkgPath, JSON.stringify({ name: 'bun-demo', version: '1.0.0' }, null, 2));
    fs.writeFileSync(lockbPath, Buffer.from([0x01, 0x02, 0x03]));

    const session = new FixSessionManager(projectDir);
    session.start({ mode: 'safe' });
    session.snapshotFile(pkgPath);
    session.finalize();

    const undoRes = runCli(['fix', 'undo'], { cwd: projectDir, home });
    assert.equal(undoRes.status, 0, undoRes.stderr);
    assert.match(undoRes.stdout, /bun\.lockb/);
    assert.match(undoRes.stdout, /bun install/);

    const backupManager = new BackupManager(projectDir);
    const backupDir = await backupManager.createBackup('bun test');
    const backupName = path.basename(backupDir);
    const restoreRes = runCli(['backup', 'restore', '--name', backupName, '--force'], { cwd: projectDir, home });
    assert.equal(restoreRes.status, 0, restoreRes.stderr);
    assert.match(restoreRes.stdout, /bun\.lockb/);
    assert.match(restoreRes.stdout, /bun install/);
  } finally {
    fs.rmSync(projectDir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('graph --output with relative subdirectory path writes directly to that path without nesting under .devcompass/graphs', () => {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-graph-relpath-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-graph-home-'));
  try {
    fs.writeFileSync(path.join(projectDir, 'package.json'), JSON.stringify({
      name: 'rel-graph',
      version: '1.0.0',
      dependencies: { ms: '2.1.3' }
    }, null, 2));
    fs.writeFileSync(path.join(projectDir, 'package-lock.json'), JSON.stringify({
      name: 'rel-graph',
      version: '1.0.0',
      lockfileVersion: 3,
      packages: {
        '': { name: 'rel-graph', version: '1.0.0', dependencies: { ms: '2.1.3' } },
        'node_modules/ms': { version: '2.1.3' }
      }
    }, null, 2));

    const relOut = '.devcompass/graphs/integration-graph.json';
    const res = runCli(['graph', '--format', 'json', '--output', relOut], { cwd: projectDir, home });
    assert.equal(res.status, 0, res.stderr);
    assert.ok(fs.existsSync(path.join(projectDir, relOut)), 'expected file directly at relative output path');
    assert.ok(
      !fs.existsSync(path.join(projectDir, '.devcompass/graphs/.devcompass/graphs/integration-graph.json')),
      'must not double-nest under .devcompass/graphs'
    );
  } finally {
    fs.rmSync(projectDir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// test/unit/step8-commands-coverage.test.js
// Command & utility integration/unit coverage for backup, graph, history/snapshot/compare,
// llm management, ecosystem/predictive collectors, IssueRanker, and DateParser.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { createRanker } = require('../../src/core/services/issue-ranker');
const DateParser = require('../../src/shared/utils/date-parser');
const BackupManager = require('../../src/shared/utils/backup-manager');
const { collectEcosystemData } = require('../../src/features/analyze/collectors/ecosystem.collector');
const { collectPredictiveData } = require('../../src/features/analyze/collectors/predictive.collector');
const alerts = require('../../src/features/alerts');
const predictiveService = require('../../src/features/alerts/predictive.service');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'devcompass.js');

function makeTempDir(prefix = 'devcompass-step8-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('IssueRanker methods and DateParser date formats work accurately across edge inputs', () => {
  const issues = [
    { name: 'a', type: 'security', severity: 'CRITICAL', safeFix: false, score: 9, metadata: { knownExploited: true, epssScore: 0.9 } },
    { name: 'b', type: 'outdated', severity: 'LOW', safeFix: true, score: 2 },
    { name: 'c', type: 'license', severity: 'HIGH', safeFix: false, score: 8 }
  ];
  const ranker = createRanker(issues);
  assert.equal(ranker.getTop(1)[0].name, 'a');
  assert.equal(ranker.getCritical().length, 2);
  assert.equal(ranker.getSafeFixes().length, 1);
  assert.equal(ranker.getRiskyFixes().length, 2);
  assert.equal(ranker.groupByType().security.length, 1);
  assert.equal(ranker.groupBySeverity().HIGH.length, 1);
  const stats = ranker.getStats();
  assert.equal(stats.total, 3);
  assert.equal(stats.critical, 1);
  assert.equal(stats.high, 1);
  assert.equal(stats.low, 1);

  assert.equal(DateParser.parse('2026').type, 'year');
  assert.equal(DateParser.parse('06-2026').type, 'month');
  assert.equal(DateParser.parse('15-06-2026').type, 'date');
  assert.equal(DateParser.parse('2026-06').type, 'month');
  assert.equal(DateParser.parse('2026-06-15').type, 'date');
  assert.equal(DateParser.parse(null), null);
  assert.throws(() => DateParser.parse('not-a-date'), /Invalid date format/);
  assert.throws(() => DateParser.parse('31-02-2026'), /Invalid date/);
});

test('collectEcosystemData and collectPredictiveData handle empty, happy, and error paths gracefully', async () => {
  const emptyEco = await collectEcosystemData('/nonexistent', { name: 'empty' });
  assert.deepEqual(emptyEco, []);
  const emptyPred = await collectPredictiveData('/nonexistent', { name: 'empty' });
  assert.deepEqual(emptyPred, []);

  const ecoPath = require.resolve('../../src/features/analyze/collectors/ecosystem.collector');
  const predPath = require.resolve('../../src/features/analyze/collectors/predictive.collector');
  const origEco = alerts.checkEcosystemAlerts;
  const origPred = predictiveService.generatePredictiveWarnings;
  try {
    alerts.checkEcosystemAlerts = async () => [{ package: 'lodash', type: 'vulnerability', severity: 'high', title: 'Alert' }];
    predictiveService.generatePredictiveWarnings = async () => [{ package: 'moment', severity: 'medium', title: 'Stale' }];
    delete require.cache[ecoPath];
    delete require.cache[predPath];
    const { collectEcosystemData: freshEco } = require(ecoPath);
    const { collectPredictiveData: freshPred } = require(predPath);

    const eco = await freshEco('/fake', { dependencies: { lodash: '^4.17.0' } });
    assert.equal(eco.length, 1);
    const pred = await freshPred('/fake', { devDependencies: { moment: '^2.0.0' } });
    assert.equal(pred.length, 1);

    alerts.checkEcosystemAlerts = async () => { throw new Error('GitHub rate limit'); };
    predictiveService.generatePredictiveWarnings = async () => { throw new Error('GitHub offline'); };
    delete require.cache[ecoPath];
    delete require.cache[predPath];
    const { collectEcosystemData: errEco } = require(ecoPath);
    const { collectPredictiveData: errPred } = require(predPath);
    const ecoErr = await errEco('/fake', { dependencies: { lodash: '^4.17.0' } });
    assert.equal(ecoErr.incomplete, true);
    const predErr = await errPred('/fake', { dependencies: { moment: '^2.0.0' } });
    assert.equal(predErr.incomplete, true);
  } finally {
    alerts.checkEcosystemAlerts = origEco;
    predictiveService.generatePredictiveWarnings = origPred;
    delete require.cache[ecoPath];
    delete require.cache[predPath];
  }
});

test('CLI backup list, info, restore --force, clean --force, and invalid --keep guard work end-to-end', async () => {
  const dir = makeTempDir('devcompass-bak-cli-');
  const homeDir = makeTempDir('devcompass-bak-home-');
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'bak-app', version: '1.0.0' }, null, 2));
    fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {} }, null, 2));

    const mgr = new BackupManager(dir);
    const b1 = await mgr.createBackup('First');
    await new Promise(r => setTimeout(r, 15));
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'bak-app', version: '2.0.0' }, null, 2));
    await mgr.createBackup('Second');

    const b1Name = path.basename(b1);
    const run = (args) => spawnSync(process.execPath, [BIN_PATH, ...args], {
      env: { ...process.env, HOME: homeDir, FORCE_COLOR: '0', NO_COLOR: '1' },
      encoding: 'utf8'
    });

    const listRes = run(['backup', 'list', '-p', dir]);
    assert.equal(listRes.status, 0, listRes.stderr);
    assert.match(listRes.stdout, /Found 2 backup\(s\)/);

    const infoRes = run(['backup', 'info', '-p', dir, '--name', b1Name]);
    assert.equal(infoRes.status, 0, infoRes.stderr);
    assert.match(infoRes.stdout, /First/);

    const restoreRes = run(['backup', 'restore', '-p', dir, '--name', b1Name, '--force']);
    assert.equal(restoreRes.status, 0, restoreRes.stderr);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version, '1.0.0');

    // Invalid --keep must default to 5 rather than wiping all backups
    const cleanInvalidRes = run(['backup', 'clean', '-p', dir, '--keep', 'notanumber', '--force']);
    assert.equal(cleanInvalidRes.status, 0, cleanInvalidRes.stderr);
    assert.ok((await mgr.listBackups()).length >= 3);

    const cleanRes = run(['backup', 'clean', '-p', dir, '--keep', '1', '--force']);
    assert.equal(cleanRes.status, 0, cleanRes.stderr);
    assert.equal((await mgr.listBackups()).length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('CLI graph exports JSON and HTML files with --dev and analysis cache enrichment', () => {
  const dir = makeTempDir('devcompass-graph-cli-');
  const homeDir = makeTempDir('devcompass-graph-home-');
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
      name: 'g-app',
      version: '1.0.0',
      dependencies: { express: '4.18.2' },
      devDependencies: { jest: '29.7.0' }
    }));
    fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({
      lockfileVersion: 3,
      packages: {
        '': { name: 'g-app', version: '1.0.0', dependencies: { express: '4.18.2' }, devDependencies: { jest: '29.7.0' } },
        'node_modules/express': { version: '4.18.2' },
        'node_modules/jest': { version: '29.7.0', dev: true }
      }
    }));

    const outJson = path.join(dir, 'out.json');
    const outHtml = path.join(dir, 'out.html');

    const resJson = spawnSync(process.execPath, [BIN_PATH, 'graph', '-p', dir, '--dev', '--format', 'json', '-o', outJson], {
      env: { ...process.env, HOME: homeDir, FORCE_COLOR: '0', NO_COLOR: '1' },
      encoding: 'utf8'
    });
    assert.equal(resJson.status, 0, resJson.stderr);
    const graphObj = JSON.parse(fs.readFileSync(outJson, 'utf8'));
    assert.ok(graphObj.nodes.some(n => n.name === 'jest'));

    const resHtml = spawnSync(process.execPath, [BIN_PATH, 'graph', '-p', dir, '-o', outHtml], {
      env: { ...process.env, HOME: homeDir, FORCE_COLOR: '0', NO_COLOR: '1' },
      encoding: 'utf8'
    });
    assert.equal(resHtml.status, 0, resHtml.stderr);
    const html = fs.readFileSync(outHtml, 'utf8');
    assert.ok(html.includes('express@4.18.2'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('CLI history, snapshot, compare, and llm commands operate end-to-end against isolated HOME DBs', () => {
  const dir = makeTempDir('devcompass-hist-cli-');
  const homeDir = makeTempDir('devcompass-hist-home-');
  try {
    // Seed 2 snapshots via child node script inside homeDir
    const seedScript = `
      const saver = require(${JSON.stringify(path.join(REPO_ROOT, 'src/features/history/snapshot-saver'))});
      const r1 = saver.saveSnapshot(
        { healthScore: 7.5 },
        { nodes: [{ id: 'a@1.0.0', name: 'a', version: '1.0.0', depth: 1, healthScore: 7.5, isOutdated: true }], links: [], metadata: { projectName: 'h-proj', projectVersion: '1.0.0', projectPath: ${JSON.stringify(dir)}, totalDependencies: 1 } }
      );
      const r2 = saver.saveSnapshot(
        { healthScore: 9.5 },
        { nodes: [{ id: 'a@1.1.0', name: 'a', version: '1.1.0', depth: 1, healthScore: 9.5 }], links: [{ source: 'root', target: 'a@1.1.0' }], metadata: { projectName: 'h-proj', projectVersion: '1.0.0', projectPath: ${JSON.stringify(dir)}, totalDependencies: 1 } }
      );
      console.log(JSON.stringify({ id1: r1.snapshotId, id2: r2.snapshotId }));
    `;
    const seed = spawnSync(process.execPath, ['-e', seedScript], {
      env: { ...process.env, HOME: homeDir },
      encoding: 'utf8'
    });
    assert.equal(seed.status, 0, seed.stderr);
    const { id1, id2 } = JSON.parse(seed.stdout.trim());

    const run = (args) => spawnSync(process.execPath, [BIN_PATH, ...args], {
      env: { ...process.env, HOME: homeDir, FORCE_COLOR: '0', NO_COLOR: '1' },
      encoding: 'utf8'
    });

    assert.equal(run(['history', 'list']).status, 0);
    assert.equal(run(['history', 'show', String(id1)]).status, 0);
    assert.equal(run(['history', 'stats']).status, 0);
    assert.equal(run(['history', 'summary']).status, 0);

    assert.equal(run(['snapshot', 'list']).status, 0);
    assert.equal(run(['snapshot', 'view', String(id2)]).status, 0);

    const diffReport = path.join(dir, 'diff.md');
    const cmpRes = run(['compare', String(id1), String(id2), '--output', diffReport]);
    assert.equal(cmpRes.status, 0, cmpRes.stderr);
    assert.ok(fs.existsSync(diffReport));
    assert.match(fs.readFileSync(diffReport, 'utf8'), /Health Score/);

    assert.equal(run(['snapshot', 'delete', String(id1), '--yes']).status, 0);
    assert.equal(run(['history', 'cleanup', '--keep', '1']).status, 0);

    // LLM provider management CLI lifecycle
    assert.equal(run(['llm', 'add', '--provider', 'local', '--model', 'llama3.2', '--base-url', 'http://localhost:11434']).status, 0);
    const llmList = run(['llm', 'list']);
    assert.equal(llmList.status, 0);
    assert.match(llmList.stdout, /local/);
    assert.match(llmList.stdout, /Added:/);
    assert.equal(run(['llm', 'stats']).status, 0);
    assert.equal(run(['llm', 'remove', 'local']).status, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

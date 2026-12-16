// test/unit/step4-cleanup-regression.test.js
// Verification tests for Step 4 cleanup: native randomUUID, TypeScript definitions,
// cleaned data files, synced dashboard version, and hardened action.yml.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

test('conversationManager.startSession produces a valid UUID without uuid package dependency', () => {
  const pkg = require('../../package.json');
  assert.equal(pkg.dependencies.uuid, undefined, 'uuid package should not be listed in dependencies');

  const conversationManager = require('../../src/features/ai/conversation.manager');
  const sessionId = conversationManager.startSession();
  assert.match(sessionId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
});

test('types/index.d.ts declares every export exposed by src/index.js', () => {
  const pkg = require('../../package.json');
  assert.equal(pkg.types, './types/index.d.ts');
  assert.equal(pkg.exports['.'].types, './types/index.d.ts');
  assert.equal(pkg.exports['.'].default, './src/index.js');

  const api = require('../../src/index');
  const dts = fs.readFileSync(path.join(REPO_ROOT, 'types/index.d.ts'), 'utf8');
  for (const symbol of Object.keys(api)) {
    const pattern = new RegExp(`export (?:function|class) ${symbol}\\b`);
    assert.match(dts, pattern, `missing declaration for export ${symbol} in types/index.d.ts`);
  }
});

test('data/gpl-alternatives.json omits dummy placeholders and dashboard versions match package.json', () => {
  const pkg = require('../../package.json');
  const gplAlts = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'data/gpl-alternatives.json'), 'utf8'));
  assert.equal(gplAlts['gpl-package'], undefined);
  assert.equal(gplAlts['node-forge'], undefined);

  const html = fs.readFileSync(path.join(REPO_ROOT, 'src/dashboard/index.html'), 'utf8');
  assert.ok(html.includes(`DevCompass Dashboard v${pkg.version}`));
  assert.ok(html.includes(`<span class="version-badge">v${pkg.version}</span>`));

  const coreJs = fs.readFileSync(path.join(REPO_ROOT, 'src/dashboard/scripts/core.js'), 'utf8');
  const controlsJs = fs.readFileSync(path.join(REPO_ROOT, 'src/dashboard/scripts/controls.js'), 'utf8');
  assert.ok(coreJs.includes(`version: '${pkg.version}'`));
  assert.ok(controlsJs.includes(`version: '${pkg.version}'`));
});

test('action.yml guards empty SARIF uploads and documents kev gate', () => {
  const pkg = require('../../package.json');
  const actionYml = fs.readFileSync(path.join(REPO_ROOT, 'action.yml'), 'utf8');
  assert.ok(actionYml.includes('npm install') || actionYml.includes('npx --yes --quiet'));
  assert.ok(actionYml.includes('[ -s devcompass.sarif ]'));
  assert.ok(actionYml.includes('critical, high, medium, low, kev'));
  assert.match(actionYml, new RegExp(`default:\\s*'${pkg.version.replace(/\./g, '\\.')}'`));
});

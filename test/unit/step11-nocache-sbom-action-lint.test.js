// test/unit/step11-nocache-sbom-action-lint.test.js
// Covers --no-cache zero-disk-cache behavior, --format sbom alias and SPDX 2.3
// SBOM renderer, vulnerabilityChecker useCache:false bypass, action.yml sticky PR
// comment & upload-sarif@v4 config, and scripts/lint.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { runAnalyze } = require('../../src/features/analyze');
const { buildSpdxBom } = require('../../src/features/analyze/renderers/spdx.renderer');
const cacheManager = require('../../src/features/cve/cache.manager');
const osvClient = require('../../src/features/cve/osv.client');
const vulnerabilityChecker = require('../../src/features/cve/vulnerability-checker');
const registryClient = require('../../src/shared/services/registry-client');
const lint = require('../../scripts/lint');

const BIN = path.resolve(__dirname, '../../bin/devcompass.js');

function makeTempProject(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-step11-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  }
  return dir;
}

test('--no-cache --no-history --offline skips writing ~/.devcompass/cache', async () => {
  const proj = makeTempProject({
    'package.json': { name: 'no-cache-app', version: '1.0.0', dependencies: { lodash: '4.17.21' } }
  });
  const freshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-nocache-home-'));
  const origHome = process.env.HOME;
  const origUserProfile = process.env.USERPROFILE;
  process.env.HOME = freshHome;
  process.env.USERPROFILE = freshHome;

  try {
    await runAnalyze({
      projectPath: proj,
      offline: true,
      noCache: true,
      saveHistory: false,
      silent: true
    });
    assert.equal(fs.existsSync(path.join(freshHome, '.devcompass', 'cache')), false);
  } finally {
    process.env.HOME = origHome;
    process.env.USERPROFILE = origUserProfile;
    fs.rmSync(proj, { recursive: true, force: true });
    fs.rmSync(freshHome, { recursive: true, force: true });
  }
});

test('vulnerabilityChecker and registryClient respect useCache: false without reading or writing cache', async () => {
  const origGet = cacheManager.get;
  const origGetMany = cacheManager.getMany;
  const origSet = cacheManager.set;
  const origSetMany = cacheManager.setMany;
  const origBatch = osvClient.batchQuery;
  let cacheReads = 0;
  let cacheWrites = 0;
  cacheManager.get = () => { cacheReads++; return []; };
  cacheManager.getMany = () => { cacheReads++; return new Map(); };
  cacheManager.set = () => { cacheWrites++; };
  cacheManager.setMany = () => { cacheWrites++; };
  osvClient.batchQuery = async (pkgs) => pkgs.map(p => ({ package: p.name, version: p.version, vulnerabilities: [] }));

  const origFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls++;
    return {
      ok: true,
      status: 200,
      headers: new Map(),
      text: async () => JSON.stringify({ name: 'nocache-reg-pkg', 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': {} }, license: 'MIT', time: {} })
    };
  };

  try {
    await vulnerabilityChecker.checkProject('/fake', { dependencies: { 'nocache-pkg': '1.0.0' } }, { useCache: false });
    assert.equal(cacheReads, 0);
    assert.equal(cacheWrites, 0);

    await registryClient.fetchPackage('nocache-reg-pkg', false);
    await registryClient.fetchPackage('nocache-reg-pkg', false);
    assert.equal(fetchCalls, 2, 'useCache: false must bypass memory and disk caches');
  } finally {
    cacheManager.get = origGet;
    cacheManager.getMany = origGetMany;
    cacheManager.set = origSet;
    cacheManager.setMany = origSetMany;
    osvClient.batchQuery = origBatch;
    globalThis.fetch = origFetch;
  }
});

test('CLI supports --format sbom alias (CycloneDX 1.5) and --format spdx (SPDX 2.3)', () => {
  const proj = makeTempProject({
    'package.json': {
      name: 'sbom-demo',
      version: '2.1.0',
      license: 'MIT',
      dependencies: { lodash: '4.17.21' },
      devDependencies: { vitest: '1.0.0' },
      optionalDependencies: { fsevents: '2.3.3' }
    },
    'package-lock.json': {
      name: 'sbom-demo',
      version: '2.1.0',
      lockfileVersion: 3,
      packages: {
        '': { name: 'sbom-demo', version: '2.1.0', license: 'MIT', dependencies: { lodash: '^4.17.21' }, devDependencies: { vitest: '^1.0.0' }, optionalDependencies: { fsevents: '^2.3.3' } },
        'node_modules/lodash': { version: '4.17.21', license: 'MIT' },
        'node_modules/vitest': { version: '1.0.0', license: 'MIT', dev: true },
        'node_modules/fsevents': { version: '2.3.3', license: 'MIT', optional: true }
      }
    }
  });
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-sbom-home-'));
  try {
    const sbomOut = execFileSync(process.execPath, [BIN, 'analyze', '--path', proj, '--offline', '--no-cache', '--no-history', '--format', 'sbom'], {
      env: { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome },
      encoding: 'utf8'
    });
    const cdx = JSON.parse(sbomOut);
    assert.equal(cdx.bomFormat, 'CycloneDX');
    assert.equal(cdx.specVersion, '1.5');
    assert.ok(cdx.components.some(c => c.name === 'lodash' && c.version === '4.17.21'));

    const spdxOut = execFileSync(process.execPath, [BIN, 'analyze', '--path', proj, '--offline', '--no-cache', '--no-history', '--format', 'spdx'], {
      env: { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome },
      encoding: 'utf8'
    });
    const spdx = JSON.parse(spdxOut);
    assert.equal(spdx.spdxVersion, 'SPDX-2.3');
    assert.equal(spdx.dataLicense, 'CC0-1.0');
    assert.equal(spdx.SPDXID, 'SPDXRef-DOCUMENT');
    assert.ok(spdx.packages.some(p => p.name === 'lodash' && p.externalRefs?.[0]?.referenceLocator === 'pkg:npm/lodash@4.17.21'));
    assert.ok(spdx.relationships.some(r => r.relationshipType === 'DEV_DEPENDENCY_OF'));
    assert.ok(spdx.relationships.some(r => r.relationshipType === 'OPTIONAL_DEPENDENCY_OF'));

    // Fallback when no lockfile graph is available
    const fallbackSpdx = buildSpdxBom([], { projectName: 'mini', projectVersion: '1.0.0' }, {
      packageJson: { dependencies: { a: '^1.0.0' }, devDependencies: { b: '^2.0.0' }, optionalDependencies: { c: '^3.0.0' } }
    });
    assert.equal(fallbackSpdx.packages.length, 4);
  } finally {
    fs.rmSync(proj, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('action.yml pins upload-sarif & github-script by commit SHA, installs once, and supports sticky PR comments', () => {
  const yml = fs.readFileSync(path.resolve(__dirname, '../../action.yml'), 'utf8');
  assert.match(yml, /github\/codeql-action\/upload-sarif@[0-9a-f]{40}\s+#\s+v4/);
  assert.match(yml, /pr-comment:/);
  assert.match(yml, /<!-- devcompass-pr-comment -->/);
  assert.match(yml, /actions\/github-script@[0-9a-f]{40}\s+#\s+v9/);
  assert.match(yml, /npm install\b[^\n]*devcompass@\$\{INPUT_VERSION\}/);
  assert.match(yml, /INPUT_PR_COMMENT:\s*\$\{\{\s*inputs\.pr-comment\s*\}\}/);
});

test('ci.yml version-guard tolerates matching release commit tag and upgrades Node 20 actions', () => {
  const ci = fs.readFileSync(path.resolve(__dirname, '../../.github/workflows/ci.yml'), 'utf8');
  assert.match(ci, /TAG_COMMIT=.*git rev-parse[^\n]*refs\/tags\/v\$PACKAGE_VERSION/);
  assert.match(ci, /PUBLISHED_GIT_HEAD=.*gitHead/);
  assert.doesNotMatch(ci, /11d5960a326750d5838078e36cf38b85af677262|49933ea5288caeca8642d1e84afbd3f7d6820020/);
});

test('scripts/lint.js passes across the repository', () => {
  assert.doesNotThrow(() => lint.main());
});

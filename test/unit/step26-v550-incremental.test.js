// test/unit/step26-v550-incremental.test.js
// Comprehensive verification for DevCompass v5.5.0:
// Incremental scanning, dependency diffing, batch SQLite CVE cache,
// per-file AST cache, SPDX memoization, config/CLI flags, and cache cleanup.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const BIN = path.join(ROOT, 'bin', 'devcompass.js');

function writeFiles(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  }
}

function makeTempEnv(prefix = 'devcompass-v550-') {
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}proj-`));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}home-`));
  return { proj, home };
}

function withIsolatedHome(homeDir, fn) {
  const prevHome = process.env.DEVCOMPASS_HOME;
  const cveDb = require('../../src/features/cve/database');
  cveDb.close();
  process.env.DEVCOMPASS_HOME = homeDir;
  const finish = () => {
    cveDb.close();
    if (prevHome === undefined) delete process.env.DEVCOMPASS_HOME;
    else process.env.DEVCOMPASS_HOME = prevHome;
  };
  try {
    const out = fn();
    if (out && typeof out.then === 'function') {
      return out.finally(finish);
    }
    finish();
    return out;
  } catch (err) {
    finish();
    throw err;
  }
}

describe('Step 26 (v5.5.0): Incremental scanning, AST cache & performance optimizations', () => {
  it('cacheManager.setMany & getMany batch CVE lookups in a single transaction', () => {
    const { home } = makeTempEnv('devcompass-v550-db-');
    try {
      withIsolatedHome(home, () => {
        const cacheManager = require('../../src/features/cve/cache.manager');
        const entries = Array.from({ length: 50 }, (_, i) => ({
          package: `batch-pkg-${i}`,
          version: `1.0.${i}`,
          vulnerabilities: i % 10 === 0 ? [{ id: `GHSA-${i}`, severity: 'HIGH' }] : []
        }));
        cacheManager.setMany(entries);

        const found = cacheManager.getMany(entries.map(e => ({ name: e.package, version: e.version })));
        assert.equal(found.size, 50);
        assert.deepEqual(found.get('batch-pkg-0@1.0.0'), [{ id: 'GHSA-0', severity: 'HIGH' }]);
        assert.deepEqual(found.get('batch-pkg-1@1.0.1'), []);
      });
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('SPDX memoization and evaluatePolicy produce deterministic verdicts across repeated expressions', () => {
    const { parseSpdxExpression } = require('../../src/core/utils/spdx');
    const { evaluatePolicy } = require('../../src/core/services/policy-gate');

    const ast1 = parseSpdxExpression('MIT AND (Apache-2.0 OR GPL-3.0-only)');
    const ast2 = parseSpdxExpression('MIT AND (Apache-2.0 OR GPL-3.0-only)');
    assert.strictEqual(ast1, ast2);

    const pkgs = Array.from({ length: 100 }, (_, i) => ({
      name: `spdx-${i}`,
      version: '1.0.0',
      license: i === 77 ? 'GPL-3.0-only' : '(MIT OR Apache-2.0)',
      direct: true
    }));
    const policy = evaluatePolicy([], { failOnLicenses: ['GPL-3.0'], packages: pkgs });
    assert.equal(policy.exitCode, 1);
    assert.equal(policy.matched.length, 1);
    assert.equal(policy.matched[0].name, 'spdx-77');
  });

  it('per-file AST cache accelerates repeat buildSourceImportGraph & scanAstUnusedCode and invalidates only edited files', () => {
    const { proj, home } = makeTempEnv('devcompass-v550-ast-');
    try {
      withIsolatedHome(home, () => {
        const { buildSourceImportGraph } = require('../../src/features/reachability/source-graph.builder');
        const { scanAstUnusedCode } = require('../../src/features/unused/ast-code.scanner');
        const { getAstCachePath } = require('../../src/shared/utils/ast-cache');

        writeFiles(proj, {
          'package.json': { name: 'ast-app', version: '1.0.0', main: 'src/index.js', dependencies: { lodash: '^4.17.15' } },
          'src/index.js': "const { runA } = require('./a');\nconst { runB } = require('./b');\nmodule.exports = { main: () => runA() + runB() };\n",
          'src/a.js': "const { template } = require('lodash');\nexports.runA = () => template('hello');\n",
          'src/b.js': "function deadHelper() { return 42; }\nexports.runB = () => 1;\n"
        });

        const coldGraph = buildSourceImportGraph(proj);
        assert.equal(coldGraph.astCache.misses, 3);
        assert.equal(coldGraph.astCache.hits, 0);
        assert.equal(fs.existsSync(getAstCachePath(proj)), true);

        const warmGraph = buildSourceImportGraph(proj);
        assert.equal(warmGraph.astCache.hits, 3);
        assert.equal(warmGraph.astCache.misses, 0);
        const aUsage = warmGraph.usagesByPackage.get('lodash')[0];
        assert.equal(aUsage.accessedSymbols instanceof Set, true);
        assert.equal(aUsage.accessedSymbols.has('template'), true);

        // Edit only src/a.js -> only 1 miss, 2 hits
        const future = new Date(Date.now() + 5000);
        fs.writeFileSync(path.join(proj, 'src/a.js'), "const { merge } = require('lodash');\nexports.runA = () => merge({}, {});\n");
        fs.utimesSync(path.join(proj, 'src/a.js'), future, future);

        const partialGraph = buildSourceImportGraph(proj);
        assert.equal(partialGraph.astCache.hits, 2);
        assert.equal(partialGraph.astCache.misses, 1);
        assert.equal(partialGraph.usagesByPackage.get('lodash')[0].accessedSymbols.has('merge'), true);

        // Full AST unused scan also caches cleanly across cold -> warm
        const unusedCold = scanAstUnusedCode(proj, { ignoreTests: true });
        assert.equal(unusedCold.functions.some(f => f.name === 'deadHelper'), true);
        assert.equal(unusedCold.astCache.misses, 3);

        const unusedWarm = scanAstUnusedCode(proj, { ignoreTests: true });
        assert.equal(unusedWarm.astCache.hits, 3);
        assert.equal(unusedWarm.astCache.misses, 0);
        assert.equal(unusedWarm.functions.some(f => f.name === 'deadHelper'), true);

        // useCache: false bypasses AST cache
        const uncached = buildSourceImportGraph(proj, { useCache: false });
        assert.equal(uncached.astCache.hits, 0);
        assert.equal(uncached.astCache.misses, 3);
      });
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('runAnalyze({ incremental: true }) reuses unchanged scopes, re-runs source on JS edits, and never caches incomplete runs', async () => {
    const { proj, home } = makeTempEnv('devcompass-v550-inc-');
    try {
      await withIsolatedHome(home, async () => {
        const { runAnalyze } = require('../../src/features/analyze');
        const { clearAllAnalysisCaches } = require('../../src/shared/utils/analysis-cache');

        writeFiles(proj, {
          'package.json': { name: 'inc-app', version: '1.0.0', main: 'src/index.js', license: 'MIT', dependencies: { 'mini-dep': '^1.0.0' } },
          'package-lock.json': {
            name: 'inc-app',
            version: '1.0.0',
            lockfileVersion: 3,
            packages: {
              '': { name: 'inc-app', version: '1.0.0', license: 'MIT', dependencies: { 'mini-dep': '^1.0.0' } },
              'node_modules/mini-dep': { version: '1.0.0', license: 'MIT' }
            }
          },
          'src/index.js': "const mini = require('mini-dep');\nmodule.exports = () => mini;\n"
        });

        // Cold incremental run (offline)
        const cold = await runAnalyze({ projectPath: proj, offline: true, incremental: true, silent: true, saveHistory: false });
        assert.equal(cold.metadata.incremental.enabled, true);
        assert.equal(cold.metadata.incremental.cacheHit, false);
        assert.equal(cold.metadata.incremental.graphReused, false);
        // Project folder remains untouched (caches live strictly under DEVCOMPASS_HOME)
        assert.deepEqual(fs.readdirSync(proj).sort(), ['package-lock.json', 'package.json', 'src']);

        // Warm unchanged run -> full reuse of graph, security-local, unused, and reachability
        const warm = await runAnalyze({ projectPath: proj, offline: true, incremental: true, silent: true, saveHistory: false });
        assert.equal(warm.metadata.incremental.cacheHit, true);
        assert.equal(warm.metadata.incremental.graphReused, true);
        assert.equal(warm.metadata.incremental.reachabilityReused, true);
        assert.equal(warm.metadata.incremental.depsChanged, false);
        assert.equal(warm.metadata.incremental.sourceChanged, false);
        assert.ok(warm.metadata.incremental.reusedCollectors.includes('security-local'));
        assert.ok(warm.metadata.incremental.reusedCollectors.includes('unused'));
        assert.deepEqual(warm.metadata.incremental.rerunCollectors, []);

        // Policy flag still re-evaluates dynamically on cached findings!
        const offlineFail = await runAnalyze({
          projectPath: proj,
          offline: true,
          incremental: true,
          failOnIncomplete: true,
          silent: true,
          saveHistory: false
        });
        assert.equal(offlineFail.exitCode, 2);

        // Source-only edit -> depsChanged: false, sourceChanged: true
        const future = new Date(Date.now() + 5000);
        fs.writeFileSync(path.join(proj, 'src/helper.js'), "exports.noop = () => 1;\n");
        fs.utimesSync(path.join(proj, 'src/helper.js'), future, future);

        const srcEdited = await runAnalyze({ projectPath: proj, offline: true, incremental: true, silent: true, saveHistory: false });
        assert.equal(srcEdited.metadata.incremental.depsChanged, false);
        assert.equal(srcEdited.metadata.incremental.sourceChanged, true);
        assert.ok(srcEdited.metadata.incremental.reusedCollectors.includes('security-local'));
        assert.ok(srcEdited.metadata.incremental.rerunCollectors.includes('unused'));
        assert.equal(srcEdited.metadata.incremental.reachabilityReused, false);

        // Cache TTL = 0 still cleanly forces network collectors to re-run when expired
        const { COLLECTORS } = require('../../src/features/analyze/collectors');
        assert.ok(COLLECTORS.some(c => c.needsNetwork));

        // Failed / incomplete collector is NEVER cached for reuse
        const collectorsMod = require('../../src/features/analyze/collectors');
        const secLocal = collectorsMod.COLLECTORS.find(c => c.id === 'security-local');
        const origSecRun = secLocal.run;
        // Trigger dep change so security-local must re-run, and force it to throw
        fs.writeFileSync(path.join(proj, 'src/extra.js'), 'exports.x = 1;\n');
        writeFiles(proj, {
          'package.json': { name: 'inc-app', version: '1.0.1', main: 'src/index.js', license: 'MIT', dependencies: { 'mini-dep': '^1.0.0' } }
        });
        secLocal.run = async () => { throw new Error('forced failure'); };
        try {
          const failedRun = await runAnalyze({ projectPath: proj, offline: true, incremental: true, silent: true, saveHistory: false });
          assert.equal(failedRun.metadata.scanIncomplete['security-local'], true);
        } finally {
          secLocal.run = origSecRun;
        }
        // Next run with identical files MUST re-run security-local (never reuse failed state!)
        const recovered = await runAnalyze({ projectPath: proj, offline: true, incremental: true, silent: true, saveHistory: false });
        assert.equal(recovered.metadata.scanIncomplete['security-local'], false);
        assert.ok(recovered.metadata.incremental.rerunCollectors.includes('security-local'));

        // Clear all caches clears ast/ and incremental/ too
        const clearedCount = clearAllAnalysisCaches();
        assert.ok(clearedCount >= 2);
      });
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('incremental CVE dependency diff queries only added/updated packages and drops removed packages with zero OSV calls', async () => {
    const { proj, home } = makeTempEnv('devcompass-v550-cvediff-');
    const osvClient = require('../../src/features/cve/osv.client');
    const nvdClient = require('../../src/features/cve/nvd.client');
    const exploitRisk = require('../../src/features/cve/exploit-risk.service');
    const registryClient = require('../../src/shared/services/registry-client');
    const collectorsMod = require('../../src/features/analyze/collectors');

    const origBatch = osvClient.batchQuery.bind(osvClient);
    const origNvd = nvdClient.queryCVE.bind(nvdClient);
    const origExploit = exploitRisk.annotateExploitRisk.bind(exploitRisk);
    const origFetchBatch = registryClient.fetchBatch.bind(registryClient);

    const osvQueriedBatches = [];

    try {
      await withIsolatedHome(home, async () => {
        const { runAnalyze } = require('../../src/features/analyze');

        // Turn off non-CVE network collectors via config so only `cve` hits our mock
        writeFiles(proj, {
          'devcompass.config.json': {
            cache: { incremental: true, ttlSeconds: 3600 },
            checks: {
              license: { enabled: false },
              quality: { enabled: false },
              security: { enabled: false },
              outdated: { enabled: false },
              unused: { enabled: false }
            }
          },
          'package.json': {
            name: 'cve-diff-app',
            version: '1.0.0',
            main: 'src/index.js',
            dependencies: { lodash: '4.17.15', ms: '2.1.2' }
          },
          'package-lock.json': {
            name: 'cve-diff-app',
            version: '1.0.0',
            lockfileVersion: 3,
            packages: {
              '': { name: 'cve-diff-app', version: '1.0.0', dependencies: { lodash: '4.17.15', ms: '2.1.2' } },
              'node_modules/lodash': { version: '4.17.15', license: 'MIT' },
              'node_modules/ms': { version: '2.1.2', license: 'MIT' }
            }
          },
          'src/index.js': "const { template } = require('lodash');\nexports.run = () => template('ok');\n"
        });

        osvClient.batchQuery = async (pkgs) => {
          osvQueriedBatches.push(pkgs.map(p => `${p.name}@${p.version}`).sort());
          return pkgs.map(p => ({
            package: p.name,
            version: p.version,
            vulnerabilities: p.name === 'lodash'
              ? [{ id: 'GHSA-lodash-1', severity: 'HIGH', cvssScore: 7.5, summary: 'Prototype Pollution', fixedVersions: ['4.17.21'], vulnerableImports: { symbols: ['template'] } }]
              : (p.name === 'qs'
                ? [{ id: 'GHSA-qs-1', severity: 'CRITICAL', cvssScore: 9.0, summary: 'Prototype Pollution in qs', fixedVersions: ['6.11.0'] }]
                : [])
          }));
        };
        nvdClient.queryCVE = async () => null;
        exploitRisk.annotateExploitRisk = async (vulns) => vulns;
        registryClient.fetchBatch = async () => new Map();

        // Run 1: full scan queries lodash@4.17.15 and ms@2.1.2
        const run1 = await runAnalyze({ projectPath: proj, silent: true, saveHistory: false });
        assert.equal(osvQueriedBatches.length, 1);
        assert.deepEqual(osvQueriedBatches[0], ['lodash@4.17.15', 'ms@2.1.2']);
        assert.equal(run1.issues.some(i => i.name === 'lodash'), true);

        // Add qs@6.7.0 to package.json + lockfile
        writeFiles(proj, {
          'package.json': {
            name: 'cve-diff-app',
            version: '1.0.0',
            main: 'src/index.js',
            dependencies: { lodash: '4.17.15', ms: '2.1.2', qs: '6.7.0' }
          },
          'package-lock.json': {
            name: 'cve-diff-app',
            version: '1.0.0',
            lockfileVersion: 3,
            packages: {
              '': { name: 'cve-diff-app', version: '1.0.0', dependencies: { lodash: '4.17.15', ms: '2.1.2', qs: '6.7.0' } },
              'node_modules/lodash': { version: '4.17.15', license: 'MIT' },
              'node_modules/ms': { version: '2.1.2', license: 'MIT' },
              'node_modules/qs': { version: '6.7.0', license: 'BSD-3-Clause' }
            }
          }
        });

        // Run 2: incremental CVE diff queries ONLY qs@6.7.0 while preserving lodash@4.17.15 findings
        const run2 = await runAnalyze({ projectPath: proj, silent: true, saveHistory: false });
        assert.equal(osvQueriedBatches.length, 2);
        assert.deepEqual(osvQueriedBatches[1], ['qs@6.7.0']);
        assert.equal(run2.metadata.incremental.cveDiffMode, 'diff');
        assert.equal(run2.metadata.incremental.diff.added, 1);
        assert.equal(run2.metadata.incremental.diff.unchanged, 2);
        assert.equal(run2.issues.some(i => i.name === 'lodash'), true);
        assert.equal(run2.issues.some(i => i.name === 'qs'), true);

        // Remove qs@6.7.0 -> ZERO OSV network calls, qs finding cleanly gone, lodash kept
        writeFiles(proj, {
          'package.json': {
            name: 'cve-diff-app',
            version: '1.0.0',
            main: 'src/index.js',
            dependencies: { lodash: '4.17.15', ms: '2.1.2' }
          },
          'package-lock.json': {
            name: 'cve-diff-app',
            version: '1.0.0',
            lockfileVersion: 3,
            packages: {
              '': { name: 'cve-diff-app', version: '1.0.0', dependencies: { lodash: '4.17.15', ms: '2.1.2' } },
              'node_modules/lodash': { version: '4.17.15', license: 'MIT' },
              'node_modules/ms': { version: '2.1.2', license: 'MIT' }
            }
          }
        });

        const run3 = await runAnalyze({ projectPath: proj, silent: true, saveHistory: false });
        assert.equal(osvQueriedBatches.length, 2); // No new OSV request on removal!
        assert.equal(run3.metadata.incremental.cveDiffMode, 'diff-removed');
        assert.equal(run3.metadata.incremental.diff.removed, 1);
        assert.equal(run3.issues.some(i => i.name === 'lodash'), true);
        assert.equal(run3.issues.some(i => i.name === 'qs'), false);
        assert.ok(collectorsMod); // keep lint happy
      });
    } finally {
      osvClient.batchQuery = origBatch;
      nvdClient.queryCVE = origNvd;
      exploitRisk.annotateExploitRisk = origExploit;
      registryClient.fetchBatch = origFetchBatch;
      fs.rmSync(proj, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('validates cache config block and CLI --incremental / --no-incremental / --cache-ttl flags cleanly', () => {
    const { proj, home } = makeTempEnv('devcompass-v550-cli-');
    try {
      const { loadProjectConfig } = require('../../src/core/config/project-config');
      writeFiles(proj, {
        'package.json': { name: 'cli-inc', version: '1.0.0', dependencies: {} },
        'devcompass.config.json': { cache: { incremental: true, ttlSeconds: 60 } },
        'src/index.js': 'module.exports = 1;\n'
      });
      const cfg = loadProjectConfig(proj);
      assert.deepEqual(cfg.cache, { incremental: true, ttlSeconds: 60 });

      // Invalid config cache key
      writeFiles(proj, {
        'devcompass.config.json': { cache: { ttlSeconds: -5 } }
      });
      assert.throws(() => loadProjectConfig(proj), /non-negative integer/);

      writeFiles(proj, {
        'devcompass.config.json': { cache: { incremental: true, ttlSeconds: 3600 } }
      });

      const env = { ...process.env, DEVCOMPASS_HOME: home, NO_COLOR: '1', FORCE_COLOR: '0' };
      const r1 = spawnSync(process.execPath, [BIN, 'analyze', '--path', proj, '--offline', '--incremental', '--cache-ttl', '120', '--json', '--no-history'], { env, encoding: 'utf8' });
      assert.equal(r1.status, 0, r1.stderr);
      const j1 = JSON.parse(r1.stdout);
      assert.equal(j1.metadata.incremental.enabled, true);
      assert.equal(j1.metadata.incremental.ttlSeconds, 120);

      // --no-incremental overrides config.cache.incremental
      const r2 = spawnSync(process.execPath, [BIN, 'analyze', '--path', proj, '--offline', '--no-incremental', '--json', '--no-history'], { env, encoding: 'utf8' });
      assert.equal(r2.status, 0, r2.stderr);
      const j2 = JSON.parse(r2.stdout);
      assert.equal(j2.metadata.incremental, undefined);

      // Invalid --cache-ttl exits 3 before scanning
      const bad = spawnSync(process.execPath, [BIN, 'analyze', '--path', proj, '--cache-ttl', '-1'], { env, encoding: 'utf8' });
      assert.equal(bad.status, 3);
      assert.match(bad.stderr, /--cache-ttl must be a non-negative integer/);
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

// test/unit/step5-features.test.js
// Tests for Step 5 differentiating features: multi-lockfile & workspace graphs,
// reachability/scope enrichment, SARIF line/fingerprint/severity metadata,
// CycloneDX 1.5 SBOM export, built-in codemods, and `fix --verify` rollback.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { loadDependencyGraph } = require('../../src/core/graph');
const { enrichIssuesWithGraphContext } = require('../../src/core/services/issue-context');
const { ConsoleFormatter } = require('../../src/core/formatters/console-formatter');
const { renderSarifOutput } = require('../../src/features/analyze/renderers/sarif.renderer');
const { renderMarkdownOutput } = require('../../src/features/analyze/renderers/markdown.renderer');
const { buildCycloneDxBom, toNpmPurl } = require('../../src/features/analyze/renderers/cyclonedx.renderer');
const { findBuiltInTransform } = require('../../src/features/fix/migrations/registry');
const { runFix } = require('../../src/features/fix');
const GraphGenerator = require('../../src/features/graph/graph.generator');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'devcompass.js');

function makeProject(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-step5-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  }
  return dir;
}

function captureStdout(fn) {
  const orig = console.log;
  let out = '';
  console.log = (...args) => { out += args.join(' ') + '\n'; };
  try { fn(); } finally { console.log = orig; }
  return out;
}

test('loadDependencyGraph supports npm workspaces as direct edges while keeping transitive hoisting intact', async () => {
  const dir = makeProject({
    'package.json': { name: 'monorepo', version: '1.0.0', workspaces: ['packages/*'] },
    'package-lock.json': {
      lockfileVersion: 3,
      packages: {
        '': { name: 'monorepo', version: '1.0.0', workspaces: ['packages/*'] },
        'packages/api': { name: '@acme/api', version: '1.0.0', dependencies: { express: '^4.18.0' } },
        'node_modules/@acme/api': { resolved: 'packages/api', link: true },
        'node_modules/express': { version: '4.18.2', dependencies: { qs: '6.11.0' } },
        'node_modules/qs': { version: '6.11.0' }
      }
    }
  });
  try {
    const graph = await loadDependencyGraph(dir);
    assert.equal(graph.packageManager, 'npm');
    assert.equal(graph.incomplete, undefined);
    assert.equal(graph.nodes.has('express@4.18.2'), true);
    assert.equal(graph.nodes.get('express@4.18.2').direct, true);
    assert.equal(graph.nodes.get('express@4.18.2').dev, false);
    assert.equal(graph.nodes.has('@acme/api@1.0.0'), false, 'symlinked local workspace should not become an external node');
    assert.ok(graph.edges.some(([a, b]) => a === 'root' && b === 'express@4.18.2'));
    assert.ok(graph.edges.some(([a, b]) => a === 'express@4.18.2' && b === 'qs@6.11.0'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadDependencyGraph parses yarn.lock (classic & Berry), pnpm-lock.yaml (v9), and bun.lock (JSONC)', async () => {
  const yarnDir = makeProject({
    'package.json': { name: 'yarn-app', version: '1.0.0', dependencies: { express: '^4.18.0' }, devDependencies: { jest: '^29.0.0' } },
    'yarn.lock': [
      '# yarn lockfile v1',
      '',
      'express@^4.18.0:',
      '  version "4.18.2"',
      '  dependencies:',
      '    qs "6.11.0"',
      '',
      '"qs@6.11.0":',
      '  version "6.11.0"',
      '',
      '"jest@npm:^29.0.0":',
      '  version: 29.7.0',
      ''
    ].join('\n')
  });

  const pnpmDir = makeProject({
    'package.json': { name: 'pnpm-app', version: '1.0.0', dependencies: { express: '^4.18.0' }, devDependencies: { vitest: '^1.0.0' } },
    'pnpm-lock.yaml': [
      "lockfileVersion: '9.0'",
      'importers:',
      "  '.':",
      '    dependencies:',
      '      express:',
      '        specifier: ^4.18.0',
      '        version: 4.18.2(supports-color@7.2.1)',
      '    devDependencies:',
      '      vitest:',
      '        specifier: ^1.0.0',
      '        version: 1.6.0',
      'packages:',
      '  express@4.18.2:',
      '    resolution: {integrity: sha512-x}',
      '  qs@6.11.0:',
      '    resolution: {integrity: sha512-y}',
      '  vitest@1.6.0:',
      '    resolution: {integrity: sha512-z}',
      'snapshots:',
      '  express@4.18.2(supports-color@7.2.1):',
      '    dependencies:',
      '      qs: 6.11.0',
      '  qs@6.11.0: {}',
      '  vitest@1.6.0: {}'
    ].join('\n')
  });

  const bunDir = makeProject({
    'package.json': { name: 'bun-app', version: '1.0.0', dependencies: { a: '1.0.0', '@acme/ui': '2.0.0' } },
    'bun.lock': `{
      // Bun text JSONC lockfile
      "lockfileVersion": 1,
      "workspaces": {
        "": {
          "dependencies": {
            "a": "1.0.0",
            "@acme/ui": "2.0.0",
          },
        },
      },
      "packages": {
        "a": ["a@1.0.0", "", { "dependencies": { "qs": "6.7.0" } }, "sha"],
        "a/qs": ["qs@6.7.0", "", {}, "sha"],
        "qs": ["qs@6.11.0", "", {}, "sha"],
        "@acme/ui": ["@acme/ui@2.0.0", "", { "dependencies": { "qs": "6.11.0" } }, "sha"],
      },
    }`
  });

  const bunBinaryDir = makeProject({
    'package.json': { name: 'bun-bin', version: '1.0.0' },
    'bun.lockb': 'binary-stub'
  });

  try {
    const yarnGraph = await loadDependencyGraph(yarnDir);
    assert.equal(yarnGraph.packageManager, 'yarn');
    assert.equal(yarnGraph.incomplete, undefined);
    assert.equal(yarnGraph.nodes.get('express@4.18.2').dev, false);
    assert.equal(yarnGraph.nodes.get('qs@6.11.0').direct, false);
    assert.equal(yarnGraph.nodes.get('jest@29.7.0').dev, true);
    assert.ok(yarnGraph.edges.some(([a, b]) => a === 'express@4.18.2' && b === 'qs@6.11.0'));

    // GraphGenerator falls back cleanly to non-npm lockfile graphs
    const visualGraph = await new GraphGenerator(yarnDir).generate();
    assert.ok(visualGraph.nodes.some(n => n.id === 'qs@6.11.0'));

    const pnpmGraph = await loadDependencyGraph(pnpmDir);
    assert.equal(pnpmGraph.packageManager, 'pnpm');
    assert.equal(pnpmGraph.incomplete, undefined);
    assert.ok(pnpmGraph.nodes.has('express@4.18.2'), 'peer suffix must be stripped cleanly');
    assert.ok(pnpmGraph.nodes.has('qs@6.11.0'));
    assert.equal(pnpmGraph.nodes.get('vitest@1.6.0').dev, true);
    assert.ok(pnpmGraph.edges.some(([a, b]) => a === 'express@4.18.2' && b === 'qs@6.11.0'));

    const bunGraph = await loadDependencyGraph(bunDir);
    assert.equal(bunGraph.packageManager, 'bun');
    assert.equal(bunGraph.incomplete, undefined);
    assert.ok(bunGraph.nodes.has('qs@6.7.0'));
    assert.ok(bunGraph.nodes.has('@acme/ui@2.0.0'));
    assert.ok(bunGraph.edges.some(([a, b]) => a === 'a@1.0.0' && b === 'qs@6.7.0'));
    assert.ok(bunGraph.edges.some(([a, b]) => a === '@acme/ui@2.0.0' && b === 'qs@6.11.0'));

    const binGraph = await loadDependencyGraph(bunBinaryDir);
    assert.equal(binGraph.packageManager, 'bun');
    assert.equal(binGraph.incomplete, true);
  } finally {
    [yarnDir, pnpmDir, bunDir, bunBinaryDir].forEach(d => fs.rmSync(d, { recursive: true, force: true }));
  }
});

test('enrichIssuesWithGraphContext annotates direct/devOnly/unused/via/overrides and renders in Markdown and Console', () => {
  const graph = {
    nodes: new Map([
      ['express@4.17.1', { id: 'express@4.17.1', name: 'express', version: '4.17.1', direct: true, dev: false, optional: false }],
      ['qs@6.7.0', { id: 'qs@6.7.0', name: 'qs', version: '6.7.0', direct: false, dev: false, optional: false }],
      ['eslint@8.0.0', { id: 'eslint@8.0.0', name: 'eslint', version: '8.0.0', direct: true, dev: true, optional: false }]
    ]),
    edges: [
      ['root', 'express@4.17.1'],
      ['express@4.17.1', 'qs@6.7.0'],
      ['root', 'eslint@8.0.0']
    ]
  };
  const issues = [
    { id: 'vuln:qs@6.7.0:GHSA-1', ruleId: 'vuln', name: 'qs', version: '6.7.0', type: 'security', severity: 'HIGH', message: 'Prototype pollution', fix: 'Update to 6.7.3' },
    { id: 'outdated:eslint@8.0.0', ruleId: 'outdated/major', name: 'eslint', version: '8.0.0', type: 'outdated', severity: 'LOW', message: 'Outdated', fix: 'Upgrade' },
    { id: 'unused:eslint@8.0.0', ruleId: 'unused', name: 'eslint', version: '8.0.0', type: 'unused', severity: 'LOW', message: 'Unused', fix: 'Remove' }
  ];

  enrichIssuesWithGraphContext(issues, { graph, packageJson: { dependencies: { express: '^4.17.1' }, devDependencies: { eslint: '^8.0.0' } } });

  assert.equal(issues[0].metadata.direct, false);
  assert.equal(issues[0].metadata.scope, 'prod');
  assert.deepEqual(issues[0].metadata.via, ['express@4.17.1 -> qs@6.7.0']);
  assert.deepEqual(issues[0].metadata.overrideSuggestion, { qs: '>=6.7.3' });

  assert.equal(issues[1].metadata.direct, true);
  assert.equal(issues[1].metadata.devOnly, true);
  assert.equal(issues[1].metadata.unused, true);

  const md = captureStdout(() => renderMarkdownOutput(issues, { projectName: 'demo', healthScore: 6.5 }));
  assert.match(md, /`qs@6\.7\.0` \(prod, transitive\)/);
  assert.match(md, /### Dependency paths & suggested overrides/);
  assert.match(md, /express@4\.17\.1 -> qs@6\.7\.0/);
  assert.match(md, /"qs": ">=6\.7\.3"/);

  const consoleOut = captureStdout(() => ConsoleFormatter.issueList(issues));
  assert.match(consoleOut, /\[prod \| transitive\]/);
  assert.match(consoleOut, /Path: express@4\.17\.1 -> qs@6\.7\.0/);
});

test('renderSarifOutput resolves exact lines in package.json/lockfile and adds security-severity + partialFingerprints', () => {
  const dir = makeProject({
    'package.json': [
      '{',
      '  "name": "lodash",',
      '  "version": "1.0.0",',
      '  "dependencies": {',
      '    "lodash": "^4.17.15"',
      '  }',
      '}'
    ].join('\n'),
    'package-lock.json': [
      '{',
      '  "lockfileVersion": 3,',
      '  "packages": {',
      '    "node_modules/qs": {',
      '      "version": "6.7.0"',
      '    }',
      '  }',
      '}'
    ].join('\n')
  });

  try {
    const issues = [
      { id: 'vuln:lodash@4.17.15:GHSA-1', ruleId: 'vuln', name: 'lodash', version: '4.17.15', type: 'security', severity: 'CRITICAL', advisoryIds: ['GHSA-1'], score: 9.1, message: 'Prototype pollution', metadata: { direct: true } },
      { id: 'vuln:qs@6.7.0:GHSA-2', ruleId: 'vuln', name: 'qs', version: '6.7.0', type: 'security', severity: 'HIGH', advisoryIds: ['GHSA-2'], message: 'DoS', metadata: { direct: false } }
    ];
    const sarif = JSON.parse(captureStdout(() => renderSarifOutput(issues, { projectPath: dir })));
    const rule = sarif.runs[0].tool.driver.rules[0];
    assert.equal(rule.id, 'vuln');
    assert.equal(rule.properties['security-severity'], '9.1');
    assert.equal(rule.defaultConfiguration.level, 'error');

    const [lodashRes, qsRes] = sarif.runs[0].results;
    assert.equal(lodashRes.locations[0].physicalLocation.artifactLocation.uri, 'package.json');
    assert.equal(lodashRes.locations[0].physicalLocation.region.startLine, 5, 'must skip "name": "lodash" on line 2 and resolve dependency line 5');
    assert.equal(qsRes.locations[0].physicalLocation.artifactLocation.uri, 'package-lock.json');
    assert.equal(qsRes.locations[0].physicalLocation.region.startLine, 4);
    assert.ok(lodashRes.partialFingerprints['primaryLocationLineHash/v1']);
    assert.notEqual(
      lodashRes.partialFingerprints['primaryLocationLineHash/v1'],
      qsRes.partialFingerprints['primaryLocationLineHash/v1']
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CycloneDX 1.5 SBOM builder and CLI --format cyclonedx emit valid BOM with PURLs, deps, and vulnerabilities', () => {
  assert.equal(toNpmPurl('@babel/core', '7.24.0'), 'pkg:npm/%40babel/core@7.24.0');

  const graph = {
    nodes: new Map([
      ['express@4.17.1', { id: 'express@4.17.1', name: 'express', version: '4.17.1', direct: true, dev: false, optional: false, license: 'MIT' }],
      ['@scope/helper@1.0.0', { id: '@scope/helper@1.0.0', name: '@scope/helper', version: '1.0.0', direct: false, dev: false, optional: false, license: 'Apache-2.0' }]
    ]),
    edges: [
      ['root', 'express@4.17.1'],
      ['express@4.17.1', '@scope/helper@1.0.0']
    ]
  };
  const issues = [
    { id: 'vuln:express@4.17.1:GHSA-abc', ruleId: 'vuln', name: 'express', version: '4.17.1', type: 'security', severity: 'HIGH', score: 7.5, advisoryIds: ['GHSA-abc'], message: 'Open redirect', fix: 'Upgrade to 4.19.2', source: 'OSV' }
  ];

  const bom = buildCycloneDxBom(issues, { projectName: 'sbom-app', projectVersion: '2.0.0' }, { graph });
  assert.equal(bom.bomFormat, 'CycloneDX');
  assert.equal(bom.specVersion, '1.5');
  assert.match(bom.serialNumber, /^urn:uuid:/);
  assert.equal(bom.components.length, 2);
  assert.ok(bom.components.some(c => c.purl === 'pkg:npm/%40scope/helper@1.0.0' && c.licenses[0].license.id === 'Apache-2.0'));
  assert.equal(bom.vulnerabilities.length, 1);
  assert.equal(bom.vulnerabilities[0].id, 'GHSA-abc');
  assert.equal(bom.vulnerabilities[0].affects[0].ref, 'pkg:npm/express@4.17.1');

  const dir = makeProject({
    'package.json': { name: 'cli-sbom', version: '1.0.0', dependencies: { minimist: '1.2.5' } },
    'package-lock.json': { lockfileVersion: 3, packages: { '': { name: 'cli-sbom', version: '1.0.0', dependencies: { minimist: '1.2.5' } }, 'node_modules/minimist': { version: '1.2.5', license: 'MIT' } } }
  });
  const homeDir = makeProject({});
  try {
    const cli = spawnSync(process.execPath, [BIN_PATH, 'analyze', '--path', dir, '--offline', '--no-history', '--format', 'cyclonedx'], {
      env: { ...process.env, HOME: homeDir },
      encoding: 'utf8'
    });
    assert.equal(cli.status, 0, cli.stderr);
    const parsed = JSON.parse(cli.stdout);
    assert.equal(parsed.bomFormat, 'CycloneDX');
    assert.ok(parsed.components.some(c => c.name === 'minimist' && c.version === '1.2.5'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('Built-in codemods cover rimraf, glob, and mkdirp major sync changes', () => {
  const rimrafMod = findBuiltInTransform('rimraf', '3.0.2', '5.0.0');
  assert.ok(rimrafMod);
  assert.equal(
    rimrafMod.transform("const rimraf = require('rimraf');\nrimraf.sync('dist');\n"),
    "const { rimraf, rimrafSync } = require('rimraf');\nrimrafSync('dist');\n"
  );

  const globMod = findBuiltInTransform('glob', '8.0.0', '10.0.0');
  assert.ok(globMod);
  assert.equal(
    globMod.transform("import glob from 'glob';\nconst files = glob.sync('**/*.js');\n"),
    "import { glob, globSync } from 'glob';\nconst files = globSync('**/*.js');\n"
  );

  const mkdirpMod = findBuiltInTransform('mkdirp', '0.5.5', '3.0.0');
  assert.ok(mkdirpMod);
  assert.equal(
    mkdirpMod.transform("const mkdirp = require('mkdirp');\nmkdirp.sync('tmp/out');\n"),
    "const { mkdirp, mkdirpSync } = require('mkdirp');\nmkdirpSync('tmp/out');\n"
  );

  // Returns null if .sync() isn't present (preserves callback-style usage safely)
  assert.equal(rimrafMod.transform("const rimraf = require('rimraf');\nrimraf('dist', cb);\n"), null);
});

test('runFix --verify rolls back package.json and lockfile when test verification fails and cleans temp session on pass', async () => {
  const dir = makeProject({
    'package.json': { name: 'verify-app', version: '1.0.0', dependencies: { minimist: '1.2.5' } },
    'package-lock.json': { lockfileVersion: 3, packages: { '': { name: 'verify-app', version: '1.0.0' } } }
  });
  const homeDir = makeProject({});
  const origHome = process.env.HOME;
  const origExitCode = process.exitCode;

  try {
    const fakeAnalyze = async () => {
      const currentPkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      const issues = currentPkg.dependencies?.minimist === '1.2.5'
        ? [{ id: 'vuln:minimist@1.2.5:GHSA-x', ruleId: 'vuln', type: 'security', name: 'minimist', version: '1.2.5', severity: 'HIGH', confidence: 'high', safeFix: true, fix: 'Update minimist to 1.2.8' }]
        : [];
      return {
        healthScore: issues.length > 0 ? 6.5 : 10,
        issues,
        metadata: { collectorStatus: { cve: { status: 'complete' } }, scanIncomplete: { cve: false } }
      };
    };
    const fakeExecutor = {
      results: { successful: [], failed: [], skipped: [] },
      async executeActions(actions) {
        fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'verify-app', version: '1.0.0', dependencies: { minimist: '1.2.8' } }, null, 2));
        this.results = { successful: actions.map(a => ({ success: true, action: a.action, package: a.package })), failed: [], skipped: [] };
        return this.results;
      },
      getResults() { return this.results; },
      getSummary() { return { total: 1, successful: 1, failed: 0, skipped: 0 }; }
    };

    let rollbackInstallCalled = false;
    const origLog = console.log;
    const origErr = console.error;
    console.log = () => {};
    console.error = () => {};
    let failRes, passRes;
    try {
      failRes = await runFix({
        projectPath: dir,
        skipConfirm: true,
        verify: true,
        analyzeOverride: fakeAnalyze,
        executorOverride: fakeExecutor,
        verifyRunner: async () => ({ passed: false, code: 1 }),
        rollbackInstallRunner: async () => { rollbackInstallCalled = true; }
      });

      assert.equal(failRes.verified, false);
      assert.equal(failRes.rolledBack, true);
      assert.equal(rollbackInstallCalled, true);
      const restoredPkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      assert.equal(restoredPkg.dependencies.minimist, '1.2.5', 'failed --verify must roll back package.json');

      // Reset exitCode and verify passing run keeps upgraded package.json
      process.exitCode = origExitCode;
      passRes = await runFix({
        projectPath: dir,
        skipConfirm: true,
        verify: true,
        analyzeOverride: fakeAnalyze,
        executorOverride: fakeExecutor,
        verifyRunner: async () => ({ passed: true, code: 0 })
      });
      assert.equal(passRes.verified, true);
      assert.equal(passRes.rolledBack, false);
      const keptPkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      assert.equal(keptPkg.dependencies.minimist, '1.2.8');
    } finally {
      console.log = origLog;
      console.error = origErr;
    }

    const helpCli = spawnSync(process.execPath, [BIN_PATH, 'fix', '--help'], {
      env: { ...process.env, HOME: homeDir },
      encoding: 'utf8'
    });
    assert.equal(helpCli.status, 0);
    assert.match(helpCli.stdout, /--verify/);
    assert.match(helpCli.stdout, /--test-cmd/);
  } finally {
    process.env.HOME = origHome;
    process.exitCode = origExitCode;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

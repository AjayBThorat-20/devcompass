// test/unit/step24-v530-unused-code.test.js
// Tests for v5.3.0 Complete Unused Code Analysis:
// - `oxc-parser` AST dead unexported functions/classes (recursion, scope shadowing,
//   CJS shorthand exports, JSX tags vs props, TS object/member keys, UTF-16 line/col)
// - Full `knip+oxc` hybrid analysis across unused files, exports, functions,
//   TypeScript types/interfaces/enums, unused deps, unlisted deps, and unresolved imports
// - Pure `oxc-parser` AST fallback when Knip is disabled/unavailable
// - Category filtering (`--type`), `--ignore-tests`, `--production`, `--fail-on-unused`,
//   `--max-unused`, and `--fail-on-incomplete`
// - `devcompass unused` CLI + JSON/Markdown/SARIF output + `analyze --unused-code`
// - FixPlanner & IssueContext safety (never `npm uninstall` files/symbols)
// - `devcompass_unused_code` MCP tool & public API / TypeScript definitions

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '../..');
const BIN = path.join(ROOT, 'bin', 'devcompass.js');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createUnusedCodeFixture(rootDir) {
  fs.mkdirSync(path.join(rootDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(rootDir, 'test'), { recursive: true });

  fs.writeFileSync(path.join(rootDir, 'package.json'), JSON.stringify({
    name: 'unused-code-fixture',
    version: '1.0.0',
    main: 'src/index.ts',
    dependencies: {
      chalk: '^4.1.2',
      'unused-pkg': '^1.0.0'
    },
    devDependencies: {
      'unused-dev': '^1.0.0'
    }
  }, null, 2));

  fs.writeFileSync(path.join(rootDir, 'src', 'index.ts'), [
    "import chalk from 'chalk';",
    "import { usedHelper, type UsedConfig } from './utils';",
    "import phantomPkg from 'phantom-unlisted-pkg';",
    "import { broken } from './does-not-exist';",
    '',
    'const cfg: UsedConfig = { label: chalk.green("ok") };',
    'export function boot() {',
    '  return [usedHelper(cfg.label), phantomPkg, broken];',
    '}',
    'boot();'
  ].join('\n'));

  fs.writeFileSync(path.join(rootDir, 'src', 'utils.ts'), [
    '// 🔥 emoji comment verifies UTF-16 offset mapping',
    'export type UsedConfig = { label: string };',
    'export type DeadTypeAlias = { id: number };',
    'export interface DeadInterface { flag: boolean }',
    'export enum DeadEnum { First = 1, Second = 2 }',
    '',
    'function usedLocalFn(x: string) {',
    '  return x.trim();',
    '}',
    '',
    'function deadRecursiveHelper(n: number): number {',
    '  return n > 0 ? deadRecursiveHelper(n - 1) : 0;',
    '}',
    '',
    'const deadArrowHelper = () => 42;',
    '',
    'class DeadPrivateClass {',
    '  ping() { return 1; }',
    '}',
    '',
    '// Shadowed parameter & non-computed object key must NOT count as using deadRecursiveHelper',
    'export function usedHelper(deadRecursiveHelper: string) {',
    '  const marker = { deadArrowHelper: 1 };',
    '  return `${usedLocalFn(deadRecursiveHelper)}-${marker.deadArrowHelper}`;',
    '}',
    '',
    'export function deadExportedHelper() {',
    '  return 99;',
    '}'
  ].join('\n'));

  fs.writeFileSync(path.join(rootDir, 'src', 'orphan.ts'), [
    'export const orphanValue = 123;',
    'function orphanInternal() { return 456; }'
  ].join('\n'));

  fs.writeFileSync(path.join(rootDir, 'test', 'utils.test.ts'), [
    'function deadTestHelper() { return 1; }',
    "export const okTest = 'ok';"
  ].join('\n'));
}

describe('Step 24: v5.3.0 Complete Unused Code Analysis', () => {
  it('findUnusedFunctionsInFile handles recursion, shadowing, CJS shorthand, JSX tags, TS properties, and UTF-16 line/col', () => {
    const { findUnusedFunctionsInFile } = require(path.join(ROOT, 'src/features/unused/ast-code.scanner'));

    const tsxSource = [
      '// 🧪 header comment',
      'function usedCjs() { return 1; }',
      'function deadHelper() { return deadHelper(); }',
      'const deadArrow = () => 2;',
      'function shadowCaller(deadHelper: number, arr: number[]) {',
      '  for (const deadArrow of arr) {',
      '    if (deadHelper > 0 && deadArrow > 0) return deadArrow;',
      '  }',
      '  const obj = { deadHelper: 1 };',
      '  return obj.deadArrow || 0;',
      '}',
      'function UsedComponent() { return null; }',
      'function DeadComponent() { return null; }',
      'export function Render() {',
      '  return <UsedComponent deadArrow="prop" />;',
      '}',
      'export const _intentionallyIgnored = () => 0;',
      'function _underscoreHelper() { return 0; }',
      'module.exports = { usedCjs, shadowCaller };'
    ].join('\n');

    const dead = findUnusedFunctionsInFile('comp.tsx', tsxSource);
    assert.deepEqual(
      dead.map(d => ({ name: d.name, line: d.line, col: d.col })),
      [
        { name: 'deadHelper', line: 3, col: 10 },
        { name: 'deadArrow', line: 4, col: 7 },
        { name: 'DeadComponent', line: 13, col: 10 }
      ]
    );
  });

  it('analyzeUnusedCode (knip+oxc) detects unused files, exports, unexported functions, TS types, deps, unlisted deps, and unresolved paths', async () => {
    const { analyzeUnusedCode } = require(path.join(ROOT, 'src/features/unused'));
    const proj = makeTempDir('devcompass-v530-knip-');

    try {
      createUnusedCodeFixture(proj);

      const report = await analyzeUnusedCode(proj, { ignoreTests: true });
      assert.equal(report.engine, 'knip+oxc');
      assert.equal(report.incomplete, false);

      assert.ok(report.files.some(f => f.file === 'src/orphan.ts'));
      assert.ok(report.exports.some(e => e.file === 'src/utils.ts' && e.name === 'deadExportedHelper'));
      assert.ok(!report.exports.some(e => e.name === 'usedHelper'));

      assert.ok(report.functions.some(f => f.file === 'src/utils.ts' && f.name === 'deadRecursiveHelper' && f.line === 11));
      assert.ok(report.functions.some(f => f.file === 'src/utils.ts' && f.name === 'deadArrowHelper' && f.kind === 'function'));
      assert.ok(report.functions.some(f => f.file === 'src/utils.ts' && f.name === 'DeadPrivateClass' && f.kind === 'class'));
      assert.ok(!report.functions.some(f => f.name === 'usedLocalFn'));
      assert.ok(!report.functions.some(f => f.name === 'deadExportedHelper'), 'exported functions must not be duplicated under unusedFunctions');
      assert.ok(!report.functions.some(f => f.file === 'test/utils.test.ts'), 'ignoreTests should filter test findings');

      const deadTypeNames = report.types.map(t => t.name);
      assert.ok(deadTypeNames.includes('DeadTypeAlias'));
      assert.ok(deadTypeNames.includes('DeadInterface'));
      assert.ok(deadTypeNames.includes('DeadEnum'));
      assert.ok(!deadTypeNames.includes('UsedConfig'));

      const unusedDepNames = report.dependencies.map(d => d.name);
      assert.ok(unusedDepNames.includes('unused-pkg'));
      assert.ok(unusedDepNames.includes('unused-dev'));
      assert.ok(!unusedDepNames.includes('chalk'));

      assert.ok(report.unlisted.some(u => u.name === 'phantom-unlisted-pkg'));
      assert.ok(report.unresolved.some(u => u.specifier === './does-not-exist'));
      assert.ok(report.summary.total >= 11);
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });

  it('analyzeUnusedCode falls back cleanly to oxc-parser AST engine when Knip is disabled or unavailable', async () => {
    const { analyzeUnusedCode } = require(path.join(ROOT, 'src/features/unused'));
    const proj = makeTempDir('devcompass-v530-ast-');

    try {
      createUnusedCodeFixture(proj);

      const report = await analyzeUnusedCode(proj, { useKnip: false, ignoreTests: true });
      assert.equal(report.engine, 'oxc-fallback');
      assert.equal(report.incomplete, false);

      assert.ok(report.files.some(f => f.file === 'src/orphan.ts'));
      assert.ok(report.exports.some(e => e.file === 'src/utils.ts' && e.name === 'deadExportedHelper'));
      assert.ok(!report.exports.some(e => e.name === 'usedHelper'));
      assert.ok(report.types.some(t => t.name === 'DeadTypeAlias'));
      assert.ok(report.types.some(t => t.name === 'DeadInterface'));
      assert.ok(report.types.some(t => t.name === 'DeadEnum'));
      assert.ok(!report.types.some(t => t.name === 'UsedConfig'));
      assert.ok(report.functions.some(f => f.name === 'deadRecursiveHelper'));
      assert.ok(report.dependencies.some(d => d.name === 'unused-pkg'));
      assert.ok(report.unlisted.some(u => u.name === 'phantom-unlisted-pkg'));
      assert.ok(report.unresolved.some(u => u.specifier === './does-not-exist'));

      // Simulated Knip execution failure triggers incomplete + failOnIncomplete exitCode 2
      const brokenKnip = await analyzeUnusedCode(proj, {
        runKnip: async () => { throw new Error('knip crashed'); },
        failOnIncomplete: true,
        types: 'functions',
        maxUnused: 100
      });
      assert.equal(brokenKnip.engine, 'oxc-fallback');
      assert.equal(brokenKnip.incomplete, true);
      assert.match(brokenKnip.incompleteReason, /knip crashed/);
      assert.equal(brokenKnip.exitCode, 2);

      // normalizeKnipReport handles enumMembers, duplicates, and console renderer cleanly
      const { normalizeKnipReport, renderUnusedReport, toUnusedIssues } = require(path.join(ROOT, 'src/features/unused'));
      const norm = normalizeKnipReport({
        files: ['src/extra.ts'],
        issues: [{
          file: 'src/enums.ts',
          enumMembers: { Status: [{ name: 'Legacy', line: 4, col: 3 }] },
          duplicates: [[{ name: 'dupA', line: 9, col: 1 }, { name: 'dupB', line: 9, col: 7 }]]
        }]
      }, proj);
      assert.equal(norm.files[0].file, 'src/extra.ts');
      assert.equal(norm.enumMembers[0].name, 'Status.Legacy');
      assert.equal(norm.duplicates[0].name, 'dupA, dupB');

      const richIssues = toUnusedIssues({
        engine: 'knip+oxc',
        ...norm,
        dependencies: [{ name: 'old-dep', file: 'package.json', dev: true }]
      });
      assert.ok(richIssues.some(i => i.ruleId === 'unused-enum-member'));
      assert.ok(richIssues.some(i => i.ruleId === 'duplicate-export'));
      assert.ok(richIssues.some(i => i.ruleId === 'unused' && i.metadata?.dev === true));

      const origLog = console.log;
      let captured = '';
      console.log = (...args) => { captured += `${args.join(' ')}\n`; };
      try {
        renderUnusedReport({ ...report, enumMembers: norm.enumMembers, duplicates: norm.duplicates }, { format: 'console' });
        assert.match(captured, /Unused Code Summary/);
        assert.match(captured, /Unused Enum Members/);
        assert.match(captured, /Duplicate Exports/);

        captured = '';
        renderUnusedReport({
          projectName: 'clean-app',
          projectVersion: '1.0.0',
          engine: 'knip+oxc',
          summary: { total: 0, files: 0, exports: 0, functions: 0, types: 0, dependencies: 0, unlisted: 0, unresolved: 0, enumMembers: 0, duplicates: 0 },
          files: [], exports: [], functions: [], types: [], dependencies: [], unlisted: [], unresolved: [], enumMembers: [], duplicates: []
        }, { format: 'console' });
        assert.match(captured, /Clean Codebase/);
      } finally {
        console.log = origLog;
      }

      const byType = await analyzeUnusedCode(proj, {
        useKnip: false,
        types: 'fn,deps',
        failOnUnused: true
      });
      assert.equal(byType.files.length, 0);
      assert.equal(byType.exports.length, 0);
      assert.ok(byType.functions.length > 0);
      assert.ok(byType.dependencies.length > 0);
      assert.equal(byType.exitCode, 1);

      // Invalid `--type` throws clearly
      await assert.rejects(() => analyzeUnusedCode(proj, { types: 'nonexistent-cat' }), /Invalid --type value/);
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });

  it('`devcompass unused` CLI renders JSON/SARIF/Markdown and enforces CI exit codes 1 and 3', () => {
    const home = makeTempDir('devcompass-v530-cli-home-');
    const proj = makeTempDir('devcompass-v530-cli-proj-');

    try {
      createUnusedCodeFixture(proj);

      // 1. --json + --fail-on-unused -> valid JSON and exit 1
      const jsonRes = spawnSync(process.execPath, [BIN, 'unused', proj, '--json', '--fail-on-unused', '--ignore-tests'], {
        encoding: 'utf8',
        env: { ...process.env, DEVCOMPASS_HOME: home, NO_COLOR: '1', FORCE_COLOR: '0' }
      });
      assert.equal(jsonRes.status, 1, jsonRes.stderr);
      const parsed = JSON.parse(jsonRes.stdout);
      assert.equal(parsed.engine, 'knip+oxc');
      assert.ok(parsed.summary.functions >= 3);

      // 2. --format sarif -> SARIF v2.1.0 with file/line location on src/utils.ts
      const sarifRes = spawnSync(process.execPath, [BIN, 'unused', '--path', proj, '--format', 'sarif', '--no-knip'], {
        encoding: 'utf8',
        env: { ...process.env, DEVCOMPASS_HOME: home, NO_COLOR: '1', FORCE_COLOR: '0' }
      });
      assert.equal(sarifRes.status, 0, sarifRes.stderr);
      const sarif = JSON.parse(sarifRes.stdout);
      assert.equal(sarif.version, '2.1.0');
      const results = sarif.runs[0].results;
      const fnResult = results.find(r => r.ruleId === 'unused-function' && r.message.text.includes('deadRecursiveHelper'));
      assert.ok(fnResult, 'SARIF must emit unused-function result');
      assert.equal(fnResult.locations[0].physicalLocation.artifactLocation.uri, 'src/utils.ts');
      assert.equal(fnResult.locations[0].physicalLocation.region.startLine, 11);

      const mdRes = spawnSync(process.execPath, [BIN, 'unused', proj, '--format', 'markdown', '--no-knip', '--ignore-tests'], {
        encoding: 'utf8',
        env: { ...process.env, DEVCOMPASS_HOME: home, NO_COLOR: '1', FORCE_COLOR: '0' }
      });
      assert.equal(mdRes.status, 0);
      assert.match(mdRes.stdout, /## DevCompass Unused Code Report/);

      // 3. Invalid --format and negative --max-unused exit 3 upfront
      const badFmt = spawnSync(process.execPath, [BIN, 'unused', proj, '--format', 'xml'], {
        encoding: 'utf8',
        env: { ...process.env, DEVCOMPASS_HOME: home, NO_COLOR: '1', FORCE_COLOR: '0' }
      });
      assert.equal(badFmt.status, 3);

      const badMax = spawnSync(process.execPath, [BIN, 'unused', proj, '--max-unused', '-2'], {
        encoding: 'utf8',
        env: { ...process.env, DEVCOMPASS_HOME: home, NO_COLOR: '1', FORCE_COLOR: '0' }
      });
      assert.equal(badMax.status, 3);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });

  it('`analyze --unused-code`, FixPlanner, and MCP `devcompass_unused_code` integrate cleanly without false package removals', async () => {
    const home = makeTempDir('devcompass-v530-int-home-');
    const proj = makeTempDir('devcompass-v530-int-proj-');
    const prevHome = process.env.DEVCOMPASS_HOME;
    process.env.DEVCOMPASS_HOME = home;

    try {
      createUnusedCodeFixture(proj);

      // Run full analyze with includeUnusedCode enabled (offline, silent) without duplicating unused deps
      const { analyze, analyzeUnusedCode, createFixPlan } = require(path.join(ROOT, 'src/index'));
      assert.equal(typeof analyzeUnusedCode, 'function');

      const analysis = await analyze({
        projectPath: proj,
        offline: true,
        silent: true,
        noCache: true,
        saveHistory: false,
        includeUnusedCode: true
      });

      const unusedDeps = analysis.issues.filter(i => i.ruleId === 'unused' && i.name === 'unused-pkg');
      assert.equal(unusedDeps.length, 1, 'unused-pkg must appear once (not duplicated by unused-code collector)');
      assert.ok(analysis.issues.some(i => i.ruleId === 'unused-file' && i.metadata?.file === 'src/orphan.ts'));
      assert.ok(analysis.issues.some(i => i.ruleId === 'unused-function' && i.metadata?.symbol === 'deadRecursiveHelper'));
      assert.ok(analysis.issues.some(i => i.ruleId === 'unused-type' && i.metadata?.symbol === 'DeadTypeAlias'));

      // FixPlanner must NEVER schedule `remove` (npm uninstall) for dead files/exports/functions/types
      const plan = createFixPlan(analysis.issues, {
        directDependencies: new Set(['chalk', 'unused-pkg']),
        removeUnused: true,
        allowFallbackRemovals: true
      });
      const removeTargets = [...plan.safe, ...plan.moderate, ...plan.risky]
        .filter(a => a.action === 'remove')
        .map(a => a.package);
      assert.ok(removeTargets.includes('unused-pkg'));
      assert.ok(!removeTargets.some(t => t.includes('orphan.ts') || t.includes('deadRecursiveHelper') || t.includes('DeadTypeAlias')));
      const reviewActions = [...plan.safe, ...plan.moderate, ...plan.risky]
        .filter(a => a.action === 'review' && a.type === 'unused');
      assert.ok(reviewActions.length >= 3);

      // MCP tool call works cleanly without touching stdout
      const { callTool } = require(path.join(ROOT, 'src/features/mcp/tools'));
      const mcpRes = await callTool('devcompass_unused_code', {
        projectPath: proj,
        ignoreTests: true,
        failOnUnused: true
      });
      assert.equal(mcpRes.structuredContent.exitCode, 1);
      assert.ok(mcpRes.structuredContent.summary.files >= 1);
      assert.ok(mcpRes.structuredContent.summary.functions >= 3);
      assert.match(mcpRes.content[0].text, /Unused Code/);
    } finally {
      if (prevHome === undefined) delete process.env.DEVCOMPASS_HOME;
      else process.env.DEVCOMPASS_HOME = prevHome;
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });
});

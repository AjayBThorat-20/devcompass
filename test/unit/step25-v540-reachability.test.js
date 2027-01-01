// test/unit/step25-v540-reachability.test.js
// Tests for v5.4.0 Vulnerability Reachability:
// - OSV `ecosystem_specific.imports` & curated symbol specs (`data/vulnerable-symbols.json`)
// - AST source import graph + cross-file/workspace call-chain tracing (`oxc-parser`)
// - Direct named, subpath, CJS require, alias destructuring, namespace escape, dynamic import & shadowing
// - Transitive `node_modules` intra-package hop inspection (and missing-node_modules fallback)
// - `--reachable-only` policy gating (`analyze` + `devcompass.config.json` `policy.reachableOnly`)
// - SARIF `codeFlows`, CycloneDX 1.5 VEX (`exploitable` / `code_not_reachable`), Console & Markdown rendering
// - `devcompass reachability` (`reach`) CLI, `devcompass why --reach`, MCP `devcompass_reachability`, & public API

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '../..');
const BIN = path.join(ROOT, 'bin', 'devcompass.js');

function makeProject(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-v540-reach-'));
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

describe('Step 25: v5.4.0 Vulnerability Reachability', () => {
  it('OSV client extracts affected.ecosystem_specific imports/functions and resolves advisory symbol scopes', () => {
    const osvClient = require(path.join(ROOT, 'src/features/cve/osv.client'));
    const { resolveAdvisorySymbolSpec } = require(path.join(ROOT, 'src/features/reachability/vulnerable-symbols'));
    const { createIssueCollector } = require(path.join(ROOT, 'src/core/services/issue-collector'));

    const parsed = osvClient.parseVulnerability({
      id: 'GHSA-35jh-r3h4-6jhm',
      summary: 'Command injection in template',
      affected: [{
        package: { name: 'lodash', ecosystem: 'npm' },
        ecosystem_specific: {
          imports: [{ path: 'lodash/template', symbols: ['template'] }]
        }
      }]
    });
    assert.deepEqual(parsed.vulnerableImports, { symbols: ['template'], paths: ['lodash/template'] });

    const single = resolveAdvisorySymbolSpec({
      packageName: 'lodash',
      advisoryIds: ['GHSA-35jh-r3h4-6jhm']
    });
    assert.equal(single.exhaustivelyScoped, true);
    assert.ok(single.symbols.includes('template'));

    // If a package carries both a scoped advisory AND an unknown unscoped advisory,
    // we must NOT claim exhaustive symbol coverage.
    const mixed = resolveAdvisorySymbolSpec({
      packageName: 'lodash',
      advisoryIds: ['GHSA-35jh-r3h4-6jhm', 'GHSA-unknown-other']
    });
    assert.equal(mixed.exhaustivelyScoped, false);

    // IssueCollector preserves vulnerableSymbols across duplicate security merges
    const collector = createIssueCollector();
    collector.addCVEIssues([{
      package: 'lodash',
      version: '4.17.20',
      severity: 'HIGH',
      id: 'GHSA-35jh-r3h4-6jhm',
      vulnerableSymbols: ['template'],
      vulnerablePaths: ['lodash/template']
    }]);
    collector.addSecurityIssues([{
      type: 'vulnerability',
      package: 'lodash',
      version: '4.17.20',
      severity: 'HIGH',
      description: 'Command injection'
    }]);
    const merged = collector.getAll();
    assert.deepEqual(merged[0].metadata.vulnerableSymbols, ['template']);
    assert.deepEqual(merged[0].metadata.vulnerablePaths, ['lodash/template']);
  });

  it('distinguishes function-reachable, function-not-reached, not-imported, dead-code, test-only, and dynamic/shadow cases', () => {
    const {
      REACHABILITY_STATUS,
      buildSourceImportGraph,
      analyzeTargetReachability
    } = require(path.join(ROOT, 'src/features/reachability'));

    const dir = makeProject({
      'package.json': {
        name: 'reach-cases',
        version: '1.0.0',
        main: 'src/index.ts',
        dependencies: {
          lodash: '4.17.20',
          'js-yaml': '3.13.0',
          jsonwebtoken: '8.5.1',
          minimist: '1.2.5',
          'unused-dep': '1.0.0',
          'dead-file-dep': '1.0.0',
          'test-only-dep': '1.0.0'
        }
      },
      'src/index.ts': [
        "import { renderReport } from './report';",
        "import { safeYaml, shadowDemo, verifyAuth } from './helpers';",
        '',
        'export function main(input: string) {',
        '  return renderReport(input) + safeYaml({}) + shadowDemo("ok") + verifyAuth();',
        '}'
      ].join('\n'),
      'src/report.ts': [
        "import _ from 'lodash';",
        '',
        'export function renderReport(tpl: string) {',
        '  const fn = _.template;',
        '  return fn(tpl)({});',
        '}'
      ].join('\n'),
      'src/helpers.ts': [
        "import { dump } from 'js-yaml';",
        "import { decode, verify as _unusedVerify } from 'jsonwebtoken';",
        '',
        'export function safeYaml(obj: object) {',
        '  return dump(obj);',
        '}',
        '',
        'export function shadowDemo(template: string) {',
        '  return template.trim();',
        '}',
        '',
        'export function verifyAuth() {',
        '  return decode("abc.def.ghi");',
        '}'
      ].join('\n'),
      'src/dead-orphan.ts': [
        "const d = require('dead-file-dep');",
        'export const deadVal = d;'
      ].join('\n'),
      'test/unit.test.ts': [
        "import testPkg from 'test-only-dep';",
        'export const check = testPkg();'
      ].join('\n')
    });

    try {
      const sg = buildSourceImportGraph(dir);
      assert.ok(sg.stats.filesScanned >= 5);
      assert.equal(sg.files.get('src/dead-orphan.ts').reachableFromEntry, false);
      assert.equal(sg.files.get('src/report.ts').reachableFromEntry, true);

      // 1. Cross-file alias call `const fn = _.template; fn(tpl)` -> function-reachable
      const lodashRes = analyzeTargetReachability({
        packageName: 'lodash',
        advisoryIds: ['GHSA-35jh-r3h4-6jhm'],
        sourceGraph: sg
      });
      assert.equal(lodashRes.status, REACHABILITY_STATUS.FUNCTION_REACHABLE);
      assert.equal(lodashRes.reachable, true);
      assert.ok(lodashRes.calledSymbols.includes('template'));
      assert.equal(lodashRes.evidence[0].file, 'src/report.ts');
      assert.match(lodashRes.evidence[0].chain, /src\/index\.ts -> src\/report\.ts -> lodash\.template/);

      // 2. js-yaml CVE targets load/loadAll; code only calls dump() -> function-not-reached
      const yamlRes = analyzeTargetReachability({
        packageName: 'js-yaml',
        advisoryIds: ['GHSA-8j8c-7jfh-h6hx'],
        sourceGraph: sg
      });
      assert.equal(yamlRes.status, REACHABILITY_STATUS.FUNCTION_NOT_REACHED);
      assert.equal(yamlRes.reachable, false);
      assert.match(yamlRes.reason, /dump/);

      // 3. jsonwebtoken CVE targets verify; only decode() is called (verify imported as unused alias)
      const jwtRes = analyzeTargetReachability({
        packageName: 'jsonwebtoken',
        advisoryIds: ['GHSA-qwph-4952-7xr6'],
        sourceGraph: sg
      });
      assert.equal(jwtRes.status, REACHABILITY_STATUS.FUNCTION_NOT_REACHED);
      assert.equal(jwtRes.reachable, false);

      // 4. Completely unimported package -> not-imported
      const unusedRes = analyzeTargetReachability({
        packageName: 'unused-dep',
        advisoryIds: ['GHSA-xxxx-0001'],
        sourceGraph: sg
      });
      assert.equal(unusedRes.status, REACHABILITY_STATUS.NOT_IMPORTED);
      assert.equal(unusedRes.reachable, false);
      assert.equal(unusedRes.scope, 'none');

      // 5. Imported only inside unreachable orphan file -> not-imported (scope: dead-code)
      const deadRes = analyzeTargetReachability({
        packageName: 'dead-file-dep',
        advisoryIds: ['GHSA-xxxx-0002'],
        sourceGraph: sg
      });
      assert.equal(deadRes.status, REACHABILITY_STATUS.NOT_IMPORTED);
      assert.equal(deadRes.reachable, false);
      assert.equal(deadRes.scope, 'dead-code');

      // 6. Test-only import is reachable under default mode, unreachable under production mode
      const testDefault = analyzeTargetReachability({
        packageName: 'test-only-dep',
        sourceGraph: sg,
        production: false
      });
      assert.equal(testDefault.reachable, true);
      assert.equal(testDefault.scope, 'test-only');

      const testProd = analyzeTargetReachability({
        packageName: 'test-only-dep',
        sourceGraph: sg,
        production: true
      });
      assert.equal(testProd.reachable, false);
      assert.equal(testProd.scope, 'test-only');

      // 7. Dynamic require() prevents claiming not-imported cleanly -> unknown
      const dynDir = makeProject({
        'package.json': { name: 'dyn', version: '1.0.0', main: 'index.js', dependencies: { minimist: '1.2.5', underscore: '1.12.0' } },
        'index.js': [
          "const name = process.env.MOD || 'minimist';",
          'const mod = require(name);',
          "const { debounce } = require('underscore');",
          'module.exports = { mod, fn: () => debounce(() => {}, 10) };'
        ].join('\n')
      });
      try {
        const dynSg = buildSourceImportGraph(dynDir);
        const dynMinimist = analyzeTargetReachability({ packageName: 'minimist', sourceGraph: dynSg });
        assert.equal(dynMinimist.status, REACHABILITY_STATUS.UNKNOWN);
        assert.equal(dynMinimist.reachable, null);

        // Even with dynamic require elsewhere, statically proven safe named import of underscore still works cleanly
        const dynUnderscore = analyzeTargetReachability({
          packageName: 'underscore',
          advisoryIds: ['GHSA-cf4h-3jhx-xvhq'],
          sourceGraph: dynSg
        });
        assert.equal(dynUnderscore.status, REACHABILITY_STATUS.FUNCTION_NOT_REACHED);
        assert.equal(dynUnderscore.reachable, false);
      } finally {
        fs.rmSync(dynDir, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('traces transitive dependencies through installed node_modules subpaths and workspaces', async () => {
    const { REACHABILITY_STATUS, analyzeReachability } = require(path.join(ROOT, 'src/features/reachability'));

    // Multi-hop transitive node_modules: src/app.js imports wrapper-pkg/unsafe -> calls qs.parse (function-reachable)
    // while another target subpath wrapper-pkg/safe never loads qs (not-imported!)
    const hitDir = makeProject({
      'package.json': { name: 'trans-hit', version: '1.0.0', main: 'src/app.js', dependencies: { 'wrapper-pkg': '1.0.0' } },
      'package-lock.json': {
        lockfileVersion: 3,
        packages: {
          '': { name: 'trans-hit', version: '1.0.0', dependencies: { 'wrapper-pkg': '1.0.0' } },
          'node_modules/wrapper-pkg': { version: '1.0.0', dependencies: { qs: '6.5.2' } },
          'node_modules/qs': { version: '6.5.2' }
        }
      },
      'src/app.js': "const { parseQuery } = require('wrapper-pkg/unsafe');\nmodule.exports = (q) => parseQuery(q);\n",
      'node_modules/wrapper-pkg/package.json': { name: 'wrapper-pkg', version: '1.0.0', main: 'index.js' },
      'node_modules/wrapper-pkg/unsafe.js': "const qs = require('qs');\nexports.parseQuery = (q) => qs.parse(q);\n",
      'node_modules/wrapper-pkg/safe.js': 'exports.ok = () => 1;\n',
      'node_modules/qs/package.json': { name: 'qs', version: '6.5.2', main: 'index.js' },
      'node_modules/qs/index.js': 'exports.parse = (s) => ({ s });\n'
    });

    const safeSubDir = makeProject({
      'package.json': { name: 'trans-safe', version: '1.0.0', main: 'src/app.js', dependencies: { 'wrapper-pkg': '1.0.0' } },
      'package-lock.json': {
        lockfileVersion: 3,
        packages: {
          '': { name: 'trans-safe', version: '1.0.0', dependencies: { 'wrapper-pkg': '1.0.0' } },
          'node_modules/wrapper-pkg': { version: '1.0.0', dependencies: { qs: '6.5.2' } },
          'node_modules/qs': { version: '6.5.2' }
        }
      },
      'src/app.js': "const { ok } = require('wrapper-pkg/safe');\nmodule.exports = ok();\n",
      'node_modules/wrapper-pkg/package.json': { name: 'wrapper-pkg', version: '1.0.0', main: 'index.js' },
      'node_modules/wrapper-pkg/unsafe.js': "const qs = require('qs');\nexports.parseQuery = (q) => qs.parse(q);\n",
      'node_modules/wrapper-pkg/safe.js': 'exports.ok = () => 1;\n'
    });

    // Monorepo workspace subpath test: @mono/api imports @mono/shared/src/tpl which invokes lodash/template
    const monoDir = makeProject({
      'package.json': { name: 'mono', version: '1.0.0', workspaces: ['packages/*'] },
      'packages/api/package.json': { name: '@mono/api', version: '1.0.0', main: 'src/index.js', dependencies: { '@mono/shared': '1.0.0' } },
      'packages/api/src/index.js': "const { compileTpl } = require('@mono/shared/src/tpl');\ncompileTpl('<%= x %>');\n",
      'packages/shared/package.json': { name: '@mono/shared', version: '1.0.0', main: 'src/index.js', dependencies: { lodash: '4.17.20' } },
      'packages/shared/src/index.js': 'exports.ping = () => true;\n',
      'packages/shared/src/tpl.js': "const template = require('lodash/template');\nexports.compileTpl = (s) => template(s);\n"
    });

    try {
      const resHit = await analyzeReachability(hitDir, {
        targetPackage: 'qs',
        symbols: ['parse'],
        offline: true
      });
      assert.equal(resHit.findings[0].status, REACHABILITY_STATUS.FUNCTION_REACHABLE);
      assert.equal(resHit.findings[0].reachable, true);
      assert.ok(resHit.findings[0].calledSymbols.includes('parse'));
      assert.match(resHit.findings[0].evidence[0].chain, /src\/app\.js -> wrapper-pkg\/unsafe -> wrapper-pkg\/unsafe\.js -> qs\.parse/);

      const resSafe = await analyzeReachability(safeSubDir, {
        targetPackage: 'qs',
        symbols: ['parse'],
        offline: true
      });
      assert.equal(resSafe.findings[0].status, REACHABILITY_STATUS.NOT_IMPORTED);
      assert.equal(resSafe.findings[0].reachable, false);

      // Missing node_modules falls back conservatively to package-reachable via lockfile path
      fs.rmSync(path.join(safeSubDir, 'node_modules'), { recursive: true, force: true });
      const resNoNm = await analyzeReachability(safeSubDir, {
        targetPackage: 'qs',
        symbols: ['parse'],
        offline: true
      });
      assert.equal(resNoNm.findings[0].status, REACHABILITY_STATUS.PACKAGE_REACHABLE);
      assert.equal(resNoNm.findings[0].reachable, true);

      const monoRes = await analyzeReachability(monoDir, {
        targetPackage: 'lodash',
        symbols: ['template'],
        offline: true
      });
      assert.equal(monoRes.findings[0].status, REACHABILITY_STATUS.FUNCTION_REACHABLE);
      assert.equal(monoRes.findings[0].reachable, true);
      assert.match(monoRes.findings[0].evidence[0].chain, /packages\/api\/src\/index\.js -> packages\/shared\/src\/tpl\.js -> lodash\.template/);
    } finally {
      fs.rmSync(hitDir, { recursive: true, force: true });
      fs.rmSync(safeSubDir, { recursive: true, force: true });
      fs.rmSync(monoDir, { recursive: true, force: true });
    }
  });

  it('wires reachability into --reachable-only policy gates, SARIF codeFlows, CycloneDX VEX, and CLI/MCP surfaces', async () => {
    const { evaluatePolicy, EXIT_CODES } = require(path.join(ROOT, 'src/core/services/policy-gate'));
    const { enrichIssuesWithReachability } = require(path.join(ROOT, 'src/features/reachability'));
    const { renderSarifOutput } = require(path.join(ROOT, 'src/features/analyze/renderers/sarif.renderer'));
    const { buildCycloneDxBom } = require(path.join(ROOT, 'src/features/analyze/renderers/cyclonedx.renderer'));
    const { loadProjectConfig } = require(path.join(ROOT, 'src/core/config/project-config'));
    const { callTool } = require(path.join(ROOT, 'src/features/mcp/tools'));

    const dir = makeProject({
      'package.json': {
        name: 'reach-e2e',
        version: '1.0.0',
        main: 'src/index.js',
        dependencies: { lodash: '4.17.20', 'js-yaml': '3.13.0' }
      },
      'package-lock.json': {
        lockfileVersion: 3,
        packages: {
          '': { name: 'reach-e2e', version: '1.0.0', dependencies: { lodash: '4.17.20', 'js-yaml': '3.13.0' } },
          'node_modules/lodash': { version: '4.17.20', license: 'MIT' },
          'node_modules/js-yaml': { version: '3.13.0', license: 'MIT' }
        }
      },
      'devcompass.config.json': {
        failOn: { severity: 'high' },
        policy: { reachableOnly: true }
      },
      'src/index.js': [
        "const { dump } = require('js-yaml');",
        "const { template } = require('lodash');",
        'exports.run = (x) => dump({ html: template(x)({}) });'
      ].join('\n')
    });

    try {
      const cfg = loadProjectConfig(dir);
      assert.equal(cfg.policy.reachableOnly, true);

      const issues = [
        {
          id: 'vuln:lodash@4.17.20:GHSA-35jh-r3h4-6jhm',
          ruleId: 'vuln',
          name: 'lodash',
          version: '4.17.20',
          type: 'security',
          severity: 'HIGH',
          confidence: 'high',
          advisoryIds: ['GHSA-35jh-r3h4-6jhm'],
          score: 7.2,
          message: 'Command injection in template'
        },
        {
          id: 'vuln:js-yaml@3.13.0:GHSA-8j8c-7jfh-h6hx',
          ruleId: 'vuln',
          name: 'js-yaml',
          version: '3.13.0',
          type: 'security',
          severity: 'CRITICAL',
          confidence: 'high',
          advisoryIds: ['GHSA-8j8c-7jfh-h6hx'],
          score: 9.8,
          message: 'Code execution in load()'
        }
      ];

      const reachSummary = enrichIssuesWithReachability(issues, { projectPath: dir });
      assert.equal(reachSummary.reachableCount, 1);
      assert.equal(reachSummary.functionReachableCount, 1);
      assert.equal(reachSummary.unreachableCount, 1);
      assert.equal(issues[0].metadata.reachability.status, 'function-reachable');
      assert.equal(issues[1].metadata.reachability.status, 'function-not-reached');

      // Default gate catches both HIGH lodash + CRITICAL js-yaml
      const allGate = evaluatePolicy(issues, { failOn: 'high', reachableOnly: false });
      assert.equal(allGate.matched.length, 2);

      // reachableOnly drops statically unreachable js-yaml while retaining function-reachable lodash
      const reachOnlyGate = evaluatePolicy(issues, { failOn: 'high', reachableOnly: true });
      assert.deepEqual(reachOnlyGate.matched.map(m => m.name), ['lodash']);
      assert.equal(reachOnlyGate.exitCode, EXIT_CODES.POLICY_VIOLATION);

      // If only js-yaml exists and is unreachable, reachableOnly passes!
      const passGate = evaluatePolicy([issues[1]], { failOn: 'critical', reachableOnly: true });
      assert.equal(passGate.exitCode, EXIT_CODES.PASS);

      // SARIF emits codeFlows for lodash & reachability properties for both
      const sarif = JSON.parse(captureStdout(() => renderSarifOutput(issues, { projectPath: dir, projectName: 'reach-e2e' })));
      const lodashSarif = sarif.runs[0].results.find(r => r.properties.reachabilityStatus === 'function-reachable');
      assert.ok(lodashSarif.codeFlows?.[0]?.threadFlows?.[0]?.locations?.length >= 1);
      const lastStep = lodashSarif.codeFlows[0].threadFlows[0].locations.at(-1);
      assert.equal(lastStep.location.physicalLocation.artifactLocation.uri, 'src/index.js');
      assert.equal(lastStep.location.physicalLocation.region.startLine, 3);

      // CycloneDX emits VEX analysis states (in_triage for static reachability vs not_affected + code_not_reachable)
      const bom = buildCycloneDxBom(issues, { projectName: 'reach-e2e', projectVersion: '1.0.0' });
      const cdxLodash = bom.vulnerabilities.find(v => v.id === 'GHSA-35jh-r3h4-6jhm');
      const cdxYaml = bom.vulnerabilities.find(v => v.id === 'GHSA-8j8c-7jfh-h6hx');
      assert.equal(cdxLodash.analysis.state, 'in_triage');
      assert.match(cdxLodash.analysis.detail, /exploitability not proven/i);
      assert.equal(cdxYaml.analysis.state, 'not_affected');
      assert.equal(cdxYaml.analysis.justification, 'code_not_reachable');

      // CLI `devcompass reachability lodash --symbol template --offline --fail-on-reachable --json` -> exit 1
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-v540-home-'));
      try {
        const env = { ...process.env, DEVCOMPASS_HOME: home, NO_COLOR: '1', FORCE_COLOR: '0' };
        const cliHit = spawnSync(process.execPath, [BIN, 'reachability', 'lodash', '-p', dir, '--symbol', 'template', '--offline', '--fail-on-reachable', '--json'], { encoding: 'utf8', env });
        assert.equal(cliHit.status, 1, cliHit.stderr);
        const parsedHit = JSON.parse(cliHit.stdout);
        assert.equal(parsedHit.findings[0].status, 'function-reachable');

        const cliSafe = spawnSync(process.execPath, [BIN, 'reach', 'lodash', '-p', dir, '--symbol', 'debounce', '--offline', '--fail-on-reachable', '--format', 'sarif'], { encoding: 'utf8', env });
        assert.equal(cliSafe.status, 0, cliSafe.stderr);
        const sarifCli = JSON.parse(cliSafe.stdout);
        assert.equal(sarifCli.runs[0].results.length, 0);

        const cliBadFmt = spawnSync(process.execPath, [BIN, 'reachability', '-p', dir, '--offline', '--format', 'xml'], { encoding: 'utf8', env });
        assert.equal(cliBadFmt.status, 3);

        const whyReach = spawnSync(process.execPath, [BIN, 'why', 'lodash', '-p', dir, '--reach'], { encoding: 'utf8', env });
        assert.equal(whyReach.status, 0, whyReach.stderr);
        assert.match(whyReach.stdout, /Source Reachability:/);
        assert.match(whyReach.stdout, /src\/index\.js/);

        // MCP `devcompass_reachability` tool works cleanly
        const mcpRes = await callTool('devcompass_reachability', {
          projectPath: dir,
          packageName: 'lodash',
          symbols: ['template'],
          offline: true,
          failOnReachable: true
        });
        assert.equal(mcpRes.structuredContent.exitCode, 1);
        assert.equal(mcpRes.structuredContent.findings[0].status, 'function-reachable');

        // Exercise console + markdown renderers for reachability & whole-project offline scan
        const mdOut = captureStdout(() => require(path.join(ROOT, 'src/features/reachability')).renderReachabilityReport(mcpRes.structuredContent, 'markdown'));
        assert.match(mdOut, /DevCompass Reachability Report/);
        assert.match(mdOut, /function-reachable/);
        const consoleOut = captureStdout(() => require(path.join(ROOT, 'src/features/reachability')).renderReachabilityReport(mcpRes.structuredContent, 'console'));
        assert.match(consoleOut, /FUNCTION REACHABLE/);

        // Exercise ConsoleFormatter & MarkdownRenderer reachability display
        const { renderMarkdownOutput } = require(path.join(ROOT, 'src/features/analyze/renderers/markdown.renderer'));
        const { ConsoleFormatter } = require(path.join(ROOT, 'src/core/formatters/console-formatter'));
        const analyzeMd = renderMarkdownOutput(issues, { projectName: 'reach-e2e', healthScore: 4.5 }, { returnString: true });
        assert.match(analyzeMd, /### Source reachability call paths/);
        assert.match(analyzeMd, /src\/index\.js:3:/);
        const cfOut = captureStdout(() => ConsoleFormatter.issueList(issues));
        assert.match(cfOut, /FUNCTION REACHABLE/);
        assert.match(cfOut, /Call path:/);

        // Exercise whole-project cve-reachability mode cleanly via stubbed vulnerabilityChecker
        const vulnerabilityChecker = require(path.join(ROOT, 'src/features/cve/vulnerability-checker'));
        const origCheckProject = vulnerabilityChecker.checkProject;
        vulnerabilityChecker.checkProject = async () => ({
          vulnerabilities: [
            {
              id: 'GHSA-35jh-r3h4-6jhm',
              package: 'lodash',
              packageVersion: '4.17.20',
              severity: 'HIGH',
              summary: 'Command injection in template',
              vulnerableImports: { symbols: ['template'], paths: ['lodash/template'] }
            },
            {
              id: 'GHSA-8j8c-7jfh-h6hx',
              package: 'js-yaml',
              packageVersion: '3.13.0',
              severity: 'CRITICAL',
              summary: 'Unsafe load()'
            }
          ]
        });
        try {
          const { analyzeReachability } = require(path.join(ROOT, 'src/features/reachability'));
          const fullCveReach = await analyzeReachability(dir, { offline: false, failOnReachable: true });
          assert.equal(fullCveReach.mode, 'cve-reachability');
          assert.equal(fullCveReach.summary.functionReachable, 1);
          assert.equal(fullCveReach.summary.functionNotReached, 1);
          assert.equal(fullCveReach.exitCode, 1);

          const offlineAll = await analyzeReachability(dir, { offline: true });
          assert.equal(offlineAll.mode, 'offline-dependencies');
          assert.ok(offlineAll.findings.length >= 2);
        } finally {
          vulnerabilityChecker.checkProject = origCheckProject;
        }
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('inspectInstalledPackage marks hasParseError and complete:false on unparseable dependency files', () => {
    const { inspectInstalledPackage } = require(path.join(ROOT, 'src/features/reachability'));
    const dir = makeProject({
      'package.json': { name: 'broken-dep', version: '1.0.0', main: 'index.js' },
      'index.js': 'export function broken( { return ;;;\n'
    });
    try {
      const inspection = inspectInstalledPackage(dir);
      assert.equal(inspection.hasParseError, true);
      assert.equal(inspection.complete, false);
      assert.equal(inspection.externalUsages.size, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

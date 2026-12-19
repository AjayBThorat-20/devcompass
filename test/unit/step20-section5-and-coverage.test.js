const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');

function makeTempDir(prefix = 'devcompass-step20-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupTempDir(dir, ...dbModules) {
  for (const mod of dbModules) {
    try { mod?.close?.(); } catch { /* ignore close errors */ }
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch (err) {
    if (err?.code !== 'EPERM' && err?.code !== 'EBUSY') throw err;
  }
}

function captureConsole(fn) {
  const origLog = console.log;
  const origErr = console.error;
  const logs = [];
  const errors = [];
  console.log = (...args) => logs.push(args.join(' '));
  console.error = (...args) => errors.push(args.join(' '));
  return Promise.resolve()
    .then(() => fn())
    .then(
      val => {
        console.log = origLog;
        console.error = origErr;
        return { value: val, logs, errors };
      },
      err => {
        console.log = origLog;
        console.error = origErr;
        throw err;
      }
    );
}

describe('Step 20: Section 5 remediation, TypeScript AST, SPDX edges, benchmark & branch coverage', () => {
  it('P0: runFix verifies targeted CVEs are resolved, rolls back when CVEs remain, and handles incomplete rescan', async () => {
    const { runFix, verifyTargetedVulnerabilities } = require(path.join(ROOT, 'src/features/fix'));
    const dir = makeTempDir('devcompass-s5-cve-rescan-');
    const origExitCode = process.exitCode;

    try {
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
        name: 'rescan-app',
        version: '1.0.0',
        dependencies: { minimist: '1.2.5' }
      }, null, 2));
      fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({
        name: 'rescan-app',
        version: '1.0.0',
        lockfileVersion: 3,
        packages: { '': { name: 'rescan-app', version: '1.0.0', dependencies: { minimist: '1.2.5' } } }
      }));

      // Direct unit check on verifyTargetedVulnerabilities helper
      const emptyCheck = verifyTargetedVulnerabilities([], { issues: [] });
      assert.equal(emptyCheck.checked, false);
      assert.equal(emptyCheck.targetedCount, 0);

      const stillVulnCheck = verifyTargetedVulnerabilities(
        [{ package: 'minimist', action: 'update', targetVersion: '1.2.8', id: 'vuln:minimist@1.2.5:GHSA-x', advisoryIds: ['GHSA-x'] }],
        { metadata: { scanIncomplete: { cve: false } }, issues: [{ name: 'minimist', version: '1.2.5', type: 'security', advisoryIds: ['GHSA-y'] }] }
      );
      assert.equal(stillVulnCheck.remaining.length, 1);

      const cleanCheck = verifyTargetedVulnerabilities(
        [{ package: 'minimist', action: 'remove', targetVersion: null, id: 'vuln:minimist@1.2.5:GHSA-x' }],
        { metadata: { scanIncomplete: { cve: false } }, issues: [{ name: 'minimist', version: '1.2.8', type: 'security', id: 'vuln:minimist@1.2.5:GHSA-x' }] }
      );
      assert.equal(cleanCheck.remaining.length, 1);

      const makeExecutor = () => ({
        results: { successful: [], failed: [], skipped: [] },
        async executeActions(actions) {
          fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
            name: 'rescan-app',
            version: '1.0.0',
            dependencies: { minimist: '1.2.8' }
          }, null, 2));
          this.results = { successful: actions.map(a => ({ success: true, action: a.action, package: a.package })), failed: [], skipped: [] };
          return this.results;
        },
        getResults() { return this.results; },
        getSummary() { return { total: 1, successful: 1, failed: 0, skipped: 0 }; }
      });

      const vulnIssue = {
        id: 'vuln:minimist@1.2.5:GHSA-1',
        ruleId: 'vuln',
        advisoryIds: ['GHSA-1'],
        type: 'security',
        name: 'minimist',
        version: '1.2.5',
        severity: 'HIGH',
        confidence: 'high',
        safeFix: true,
        fix: 'Update to 1.2.8'
      };

      // 1. Targeted CVE still present on clean rescan -> rollback + verification_failed
      let call1 = 0;
      let rollbackInstalled = false;
      const failedRescan = await captureConsole(() => runFix({
        projectPath: dir,
        skipConfirm: true,
        verify: true,
        verifyVulnerabilities: true,
        analyzeOverride: async () => (++call1 === 1
          ? { healthScore: 5.0, issues: [vulnIssue], metadata: { collectorStatus: { cve: { status: 'complete' } }, scanIncomplete: { cve: false } } }
          : { healthScore: 5.5, issues: [vulnIssue], metadata: { collectorStatus: { cve: { status: 'complete' } }, scanIncomplete: { cve: false } } }),
        executorOverride: makeExecutor(),
        verifyRunner: async () => ({ passed: true, code: 0 }),
        rollbackInstallRunner: async () => { rollbackInstalled = true; }
      }));
      assert.equal(failedRescan.value.status, 'verification_failed');
      assert.equal(failedRescan.value.verified, false);
      assert.equal(failedRescan.value.securityVerified, false);
      assert.equal(failedRescan.value.rolledBack, true);
      assert.equal(rollbackInstalled, true);
      assert.equal(process.exitCode, 1);
      assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).dependencies.minimist, '1.2.5');

      // 2. Targeted CVE eliminated -> verified + securityVerified: true
      process.exitCode = origExitCode;
      let call2 = 0;
      const passedRescan = await captureConsole(() => runFix({
        projectPath: dir,
        skipConfirm: true,
        verify: true,
        verifyVulnerabilities: true,
        analyzeOverride: async () => (++call2 === 1
          ? { healthScore: 5.0, issues: [vulnIssue], metadata: { collectorStatus: { cve: { status: 'complete' } }, scanIncomplete: { cve: false } } }
          : { healthScore: 10.0, issues: [], metadata: { collectorStatus: { cve: { status: 'complete' } }, scanIncomplete: { cve: false } } }),
        executorOverride: makeExecutor(),
        verifyRunner: async () => ({ passed: true, code: 0 })
      }));
      assert.equal(passedRescan.value.status, 'verified');
      assert.equal(passedRescan.value.verified, true);
      assert.equal(passedRescan.value.securityVerified, true);
      assert.equal(passedRescan.value.remediationCheck.resolvedCount, 1);

      // 3. Rescan CVE check incomplete (e.g. offline) -> never claims securityVerified: true or verified: true
      process.exitCode = origExitCode;
      let call3 = 0;
      const incompleteRescan = await captureConsole(() => runFix({
        projectPath: dir,
        skipConfirm: true,
        verify: true,
        verifyVulnerabilities: true,
        analyzeOverride: async () => (++call3 === 1
          ? { healthScore: 5.0, issues: [vulnIssue], metadata: { scanIncomplete: { cve: false } } }
          : { healthScore: 9.0, issues: [], metadata: { cveScanIncomplete: true, scanIncomplete: { cve: true } } }),
        executorOverride: makeExecutor(),
        verifyRunner: async () => ({ passed: true, code: 0 })
      }));
      assert.equal(incompleteRescan.value.status, 'security_verification_incomplete');
      assert.equal(incompleteRescan.value.verified, false);
      assert.equal(incompleteRescan.value.applicationVerified, true);
      assert.equal(incompleteRescan.value.securityVerified, false);
      assert.equal(incompleteRescan.value.exitCode, 2);
      assert.equal(process.exitCode, 2);
      assert.equal(incompleteRescan.value.remediationCheck.incomplete, true);
    } finally {
      process.exitCode = origExitCode;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P0: runFix reports partial_verified and partial_execution with exitCode 1 on mixed fix results', async () => {
    const { runFix } = require(path.join(ROOT, 'src/features/fix'));
    const dir = makeTempDir('devcompass-s5-mixed-');
    const origExitCode = process.exitCode;

    try {
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
        name: 'mixed-fix',
        version: '1.0.0',
        dependencies: { minimist: '1.2.5', lodash: '4.17.15' }
      }));

      const issues = [
        { id: 'vuln:minimist@1.2.5:GHSA-1', ruleId: 'vuln', type: 'security', name: 'minimist', version: '1.2.5', severity: 'HIGH', confidence: 'high', safeFix: true, fix: 'Update to 1.2.8' },
        { id: 'vuln:lodash@4.17.15:GHSA-2', ruleId: 'vuln', type: 'security', name: 'lodash', version: '4.17.15', severity: 'HIGH', confidence: 'high', safeFix: true, fix: 'Update to 4.17.21' }
      ];

      const mixedExecutor = {
        results: {
          successful: [{ success: true, action: 'update', package: 'minimist' }],
          failed: [{ success: false, action: 'update', package: 'lodash', error: 'E404' }],
          skipped: []
        },
        async executeActions() { return this.results; },
        getResults() { return this.results; },
        getSummary() { return { total: 2, successful: 1, failed: 1, skipped: 0 }; }
      };

      const verifiedMixed = await captureConsole(() => runFix({
        projectPath: dir,
        skipConfirm: true,
        verify: true,
        verifyVulnerabilities: false,
        analyzeOverride: async () => ({ healthScore: 6.0, issues }),
        executorOverride: mixedExecutor,
        verifyRunner: async () => ({ passed: true, code: 0 })
      }));
      assert.equal(verifiedMixed.value.status, 'partial_verified');
      assert.equal(verifiedMixed.value.partialFailure, true);
      assert.equal(verifiedMixed.value.verified, true);
      assert.deepEqual(verifiedMixed.value.summary, { total: 2, succeeded: 1, failed: 1, skipped: 0 });
      assert.equal(process.exitCode, 1);

      process.exitCode = origExitCode;
      const unverifiedMixed = await captureConsole(() => runFix({
        projectPath: dir,
        skipConfirm: true,
        verify: false,
        verifyVulnerabilities: false,
        analyzeOverride: async () => ({ healthScore: 6.0, issues }),
        executorOverride: mixedExecutor
      }));
      assert.equal(unverifiedMixed.value.status, 'partial_execution');
      assert.equal(unverifiedMixed.value.partialFailure, true);
      assert.equal(unverifiedMixed.value.verified, null);
      assert.equal(process.exitCode, 1);
    } finally {
      process.exitCode = origExitCode;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P1: AI migrator validates TS/TSX/JSX syntax with oxc-parser, allows LocalProvider, and exercises edge branches', async () => {
    const {
      migrateWithAI,
      validateRewriteSyntax,
      isLocalAIProvider,
      detectSensitiveContent,
      hasPreservedScope,
      isPlausibleRewrite,
      MAX_AI_FILE_SIZE_BYTES
    } = require(path.join(ROOT, 'src/features/fix/migrations/ai-migrator'));

    assert.equal(validateRewriteSyntax('app.tsx', 'export const View = ({ name }: { name: string }) => <section>{name}</section>;'), true);
    assert.equal(validateRewriteSyntax('app.tsx', 'export const View = ({ name }: { name: string }) => <section>{name</section>;'), false);
    assert.equal(validateRewriteSyntax('types.ts', 'export type Box<T> = { value: T };\nexport const n: Box<number> = { value: 1 };'), true);
    assert.equal(validateRewriteSyntax('types.ts', 'export const n: Box<number> = ;'), false);
    assert.equal(validateRewriteSyntax('app.jsx', 'export const Btn = () => <button onClick={() => {}}>Go</button>;'), true);
    assert.equal(validateRewriteSyntax('a.mjs', 'import x from "pkg";\nexport default x;'), true);
    assert.equal(validateRewriteSyntax('a.cjs', 'const x = require("pkg");\nmodule.exports = x;'), true);
    assert.equal(validateRewriteSyntax('a.js', 'Here is the updated file:\nconst x = 1;'), false);
    assert.equal(validateRewriteSyntax('a.js', '```js\nconst x = 1;\n```'), false);

    assert.equal(isLocalAIProvider({ name: 'local' }), true);
    assert.equal(isLocalAIProvider({ requiresApiKey: false }), true);
    assert.equal(isLocalAIProvider(null), false);
    assert.equal(detectSensitiveContent(''), false);
    assert.equal(isPlausibleRewrite('abc', ''), false);
    assert.equal(hasPreservedScope('const got = require("got");\n', 'import got from "got";\n', 'got'), true);

    const largeRes = await migrateWithAI({
      provider: { name: 'local', sendPrompt: async () => ({ content: '' }) },
      packageName: 'got',
      fromVersion: '11.0.0',
      toVersion: '12.0.0',
      filePath: 'big.ts',
      content: 'a'.repeat(MAX_AI_FILE_SIZE_BYTES + 10)
    });
    assert.equal(largeRes.success, false);
    assert.match(largeRes.reason, /too large/i);

    const errRes = await migrateWithAI({
      provider: { name: 'local', sendPrompt: async () => { throw new Error('offline'); } },
      packageName: 'got',
      fromVersion: '11.0.0',
      toVersion: '12.0.0',
      filePath: 'ok.ts',
      content: 'const x = 1;\n'
    });
    assert.equal(errRes.success, false);
    assert.match(errRes.reason, /AI request failed/);

    const sameRes = await migrateWithAI({
      provider: { name: 'local', sendPrompt: async () => ({ content: '```ts\nconst x = 1;\n```' }) },
      packageName: 'got',
      fromVersion: '11.0.0',
      toVersion: '12.0.0',
      filePath: 'ok.ts',
      content: 'const x = 1;\n'
    });
    assert.equal(sameRes.success, false);
    assert.match(sameRes.reason, /No syntax change/);

    // External provider adding a secret must be rejected post-generation
    const injectedSecret = await migrateWithAI({
      provider: { requiresApiKey: true, sendPrompt: async () => ({ content: 'const got = require("got");\nconst s = "npm_1234567890abcdefghijklmnop";\n' }) },
      packageName: 'got',
      fromVersion: '11.0.0',
      toVersion: '12.0.0',
      filePath: 'ok.js',
      content: 'const got = require("got");\nconst s = "placeholder-secret-value-here-00";\n'
    });
    assert.equal(injectedSecret.success, false);
    assert.match(injectedSecret.reason, /secret pattern/);
  });

  it('P1: FixPlanner blocks auto-removal of low-confidence fallback unused heuristics without explicit opt-in', () => {
    const { createFixPlan, selectActions } = require(path.join(ROOT, 'src/features/fix/planners/fix.planner'));
    const fallbackUnused = {
      id: 'unused:lodash@4.17.15',
      name: 'lodash',
      version: '4.17.15',
      type: 'unused',
      severity: 'LOW',
      confidence: 'low',
      safeFix: false,
      fix: 'Verify usage before removing',
      metadata: { heuristic: true, fallbackHeuristic: true }
    };
    const secIssue = {
      id: 'vuln:lodash@4.17.15:GHSA-1',
      name: 'lodash',
      version: '4.17.15',
      type: 'security',
      severity: 'HIGH',
      confidence: 'high',
      safeFix: true,
      fix: 'Update to 4.17.21',
      metadata: { direct: true }
    };

    const plan = createFixPlan([fallbackUnused, secIssue], { removeUnused: true });
    const actions = selectActions(plan, 'all', { removeUnused: true });
    const unusedAction = actions.find(a => a.type === 'unused');
    const secAction = actions.find(a => a.type === 'security');
    assert.equal(unusedAction.action, 'review', 'low-confidence fallback heuristic must not become automatic removal');
    assert.equal(secAction.action, 'update', 'kept security update because fallback unused will not auto-remove');

    const forcedPlan = createFixPlan([fallbackUnused], { removeUnused: true, allowFallbackRemovals: true });
    assert.equal(forcedPlan.risky[0].action, 'remove');
  });

  it('P1: SPDX parser & policy gate safely handle malformed, empty, custom, and WITH expressions', () => {
    const { parseSpdxExpression, evaluateSpdxAst } = require(path.join(ROOT, 'src/core/utils/spdx'));
    const { isLicenseBlocked } = require(path.join(ROOT, 'src/core/services/policy-gate'));
    const dynamicLicense = require(path.join(ROOT, 'src/features/quality/dynamic-license.service'));

    for (const bad of ['(', '()', 'MIT AND', 'AND MIT', 'MIT OR (GPL-3.0-only', 'MIT WITH', 'MIT GPL-3.0', 'SEE LICENSE IN LICENSE.md']) {
      const ast = parseSpdxExpression(bad);
      assert.equal(ast.malformed, true, `expected malformed flag for "${bad}"`);
      assert.equal(isLicenseBlocked(bad, ['MIT']), false);
    }

    assert.equal(parseSpdxExpression('   '), null);
    assert.equal(parseSpdxExpression(null), null);
    assert.equal(evaluateSpdxAst(null, { onLicense: () => true, onAnd: () => true, onOr: () => true }), null);
    assert.equal(evaluateSpdxAst({ type: 'unknown' }, { onLicense: () => true, onAnd: () => true, onOr: () => true }), null);

    assert.equal(isLicenseBlocked('((MIT OR BSD-3-Clause))', ['BSD-3-Clause']), false);
    assert.equal(isLicenseBlocked('UNLICENSED', ['UNLICENSED']), true);
    assert.equal(dynamicLicense.getLicenseRisk('Apache-2.0 WITH LLVM-exception'), 'low');
    assert.equal(dynamicLicense.getLicenseRisk('SEE LICENSE IN LICENSE.md'), 'unknown');
    assert.equal(dynamicLicense.getLicenseRisk(null), 'unknown');
  });

  it('P1/P2: branches across collectors, context builder, NVD client, history commands & benchmark script', async () => {
    const { runBenchmark } = require(path.join(ROOT, 'scripts/benchmark'));
    const bench = await runBenchmark({ nodeCount: 80 });
    assert.equal(bench.nodeCount, 80);
    assert.equal(bench.benchmarks.length, 15);
    assert.ok(bench.benchmarks.every(b => typeof b.ms === 'number' && b.ms >= 0));

    // Collector catch / missing-manifest branches
    const { collectSecurityData } = require(path.join(ROOT, 'src/features/analyze/collectors/security.collector'));
    const { collectSecurityLocalData } = require(path.join(ROOT, 'src/features/analyze/collectors/security-local.collector'));
    const { collectQualityData } = require(path.join(ROOT, 'src/features/analyze/collectors/quality.collector'));
    const { collectEcosystemData } = require(path.join(ROOT, 'src/features/analyze/collectors/ecosystem.collector'));
    const { collectPredictiveData } = require(path.join(ROOT, 'src/features/analyze/collectors/predictive.collector'));

    const missingDir = makeTempDir('devcompass-missing-pkg-');
    try {
      assert.deepEqual(await collectSecurityData(missingDir), []);
      assert.deepEqual(await collectSecurityLocalData(missingDir), []);
      assert.deepEqual(await collectEcosystemData(missingDir), []);
      assert.deepEqual(await collectPredictiveData(missingDir), []);
      const qErr = await collectQualityData(missingDir);
      assert.equal(qErr.incomplete, true);

      // Corrupt package.json triggers incomplete on catch blocks
      fs.writeFileSync(path.join(missingDir, 'package.json'), '{bad json');
      assert.equal((await collectSecurityData(missingDir)).incomplete, true);
      assert.equal((await collectSecurityLocalData(missingDir)).incomplete, true);
      assert.equal((await collectEcosystemData(missingDir)).incomplete, true);
      assert.equal((await collectPredictiveData(missingDir)).incomplete, true);
    } finally {
      fs.rmSync(missingDir, { recursive: true, force: true });
    }

    // context.builder missing / malformed / populated package.json branches
    const { buildContext } = require(path.join(ROOT, 'src/features/ai/context.builder'));
    const aiDir = makeTempDir('devcompass-ai-ctx-');
    const origDevHome = process.env.DEVCOMPASS_HOME;
    process.env.DEVCOMPASS_HOME = makeTempDir('devcompass-ai-home-');
    try {
      const emptyCtx = await buildContext(aiDir);
      assert.equal(emptyCtx.project.name, 'unknown');
      fs.writeFileSync(path.join(aiDir, 'package.json'), JSON.stringify({ name: 'ctx-pkg', version: '2.0.0' }));
      const pkgCtx = await buildContext(aiDir);
      assert.equal(pkgCtx.project.name, 'ctx-pkg');
      fs.writeFileSync(path.join(aiDir, 'package.json'), '{bad');
      const errCtx = await buildContext(aiDir);
      assert.equal(errCtx.project.name, 'unknown');
    } finally {
      cleanupTempDir(aiDir);
      cleanupTempDir(process.env.DEVCOMPASS_HOME);
      if (origDevHome === undefined) delete process.env.DEVCOMPASS_HOME;
      else process.env.DEVCOMPASS_HOME = origDevHome;
    }

    // nvdClient singleton: circuit breaker, 403 key reset, parseCVE null edge, enrichWithNVD
    const httpClient = require(path.join(ROOT, 'src/shared/utils/http-client'));
    const nvd = require(path.join(ROOT, 'src/features/cve/nvd.client'));
    const origGet = httpClient.get;
    const origNvdEnv = process.env.NVD_API_KEY;
    process.env.NVD_API_KEY = 'test-nvd-key';
    try {
      nvd.circuitBreaker.reset();
      assert.equal(nvd.parseCVE(null), null);
      assert.deepEqual(await nvd.enrichWithNVD([]), []);

      httpClient.get = async () => {
        const err = new Error('Forbidden');
        err.response = { status: 403 };
        throw err;
      };
      assert.equal(await nvd.queryCVE('CVE-2024-0001', 0), null);

      httpClient.get = async () => ({
        data: { vulnerabilities: [{ cve: { id: 'CVE-2024-0002', descriptions: [{ value: 'desc' }], metrics: { cvssMetricV30: [{ cvssData: { baseScore: 8.1, vectorString: 'V3', baseSeverity: 'HIGH' } }] } } }] }
      });
      const parsed = await nvd.queryCVE('CVE-2024-0002', 0);
      assert.equal(parsed.cvssScore, 8.1);
      assert.equal(parsed.severity, 'HIGH');

      const enriched = await nvd.enrichWithNVD([
        { id: 'CVE-2024-0002', cvssScore: 5.0, severity: 'MEDIUM' },
        { id: 'GHSA-skip' }
      ]);
      assert.equal(enriched[0].enrichedBy, 'NVD');
      assert.equal(enriched[0].cvssScore, 8.1);
      assert.equal(enriched[1].id, 'GHSA-skip');

      nvd.circuitBreaker.recordFailure();
      nvd.circuitBreaker.recordFailure();
      nvd.circuitBreaker.recordFailure();
      nvd.circuitBreaker.recordFailure();
      nvd.circuitBreaker.recordFailure();
      assert.equal(await nvd.queryCVE('CVE-2024-0003', 0), null);
      assert.deepEqual(await nvd.enrichWithNVD([{ id: 'CVE-2024-0003' }]), [{ id: 'CVE-2024-0003' }]);
    } finally {
      nvd.circuitBreaker.reset();
      httpClient.get = origGet;
      if (origNvdEnv === undefined) delete process.env.NVD_API_KEY;
      else process.env.NVD_API_KEY = origNvdEnv;
    }

    // history compareCommand & snapshotCommand validation branches
    const compareCommand = require(path.join(ROOT, 'src/features/history/compare.command'));
    const { showHelp, saveSnapshot, listSnapshots, viewSnapshot, deleteSnapshot } = require(
      path.join(ROOT, 'src/features/history/snapshot.command')
    );
    const histHome = makeTempDir('devcompass-hist-home-');
    const prevDevHome = process.env.DEVCOMPASS_HOME;
    const prevExit = process.exitCode;
    process.env.DEVCOMPASS_HOME = histHome;
    try {
      await captureConsole(async () => {
        await compareCommand({ _: ['compare'] });
        assert.equal(process.exitCode, 1);
        process.exitCode = prevExit;

        await compareCommand({ _: ['compare', 'abc', 'def'] });
        assert.equal(process.exitCode, 1);
        process.exitCode = prevExit;

        showHelp();
        await saveSnapshot();
        await listSnapshots();
        await viewSnapshot(99999);
        assert.equal(process.exitCode, 1);
        process.exitCode = prevExit;

        await deleteSnapshot(99999, { yes: true });
        assert.equal(process.exitCode, 1);
      });
    } finally {
      process.exitCode = prevExit;
      const historyDb = require(path.join(ROOT, 'src/features/history/history.database'));
      cleanupTempDir(histHome, historyDb);
      if (prevDevHome === undefined) delete process.env.DEVCOMPASS_HOME;
      else process.env.DEVCOMPASS_HOME = prevDevHome;
    }
  });

  it('P1/P2: exercises CLI commands (why, baseline, ai), executors, and CVE boundary accuracy', async () => {
    const { Command } = require('commander');
    const registerWhy = require(path.join(ROOT, 'src/cli/commands/why.cmd'));
    const registerBaseline = require(path.join(ROOT, 'src/cli/commands/baseline.cmd'));
    const registerAi = require(path.join(ROOT, 'src/cli/commands/ai.cmd'));
    const aiCmdModule = require(path.join(ROOT, 'src/features/ai/ai.command'));
    const { NPMExecutor } = require(path.join(ROOT, 'src/features/fix/executors/npm.executor'));
    const { BackupExecutor } = require(path.join(ROOT, 'src/features/fix/executors/backup.executor'));
    const vulnerabilityChecker = require(path.join(ROOT, 'src/features/cve/vulnerability-checker'));
    const osvClient = require(path.join(ROOT, 'src/features/cve/osv.client'));

    const dir = makeTempDir('devcompass-s5-cli-exec-');
    const prevExit = process.exitCode;
    try {
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'cli-cov', version: '1.0.0', dependencies: { a: '1.0.0' } }));
      fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({
        name: 'cli-cov',
        version: '1.0.0',
        lockfileVersion: 3,
        packages: {
          '': { name: 'cli-cov', version: '1.0.0', dependencies: { a: '1.0.0' } },
          'node_modules/a': { version: '1.0.0', dependencies: { b: '1.0.0' } },
          'node_modules/b': { version: '1.0.0' }
        }
      }));

      // why command branches: direct, nested, missing package, incomplete lockfile
      const prog1 = new Command();
      registerWhy(prog1);
      await captureConsole(async () => {
        await prog1.parseAsync(['node', 'devcompass', 'why', 'a', '-p', dir]);
        await prog1.parseAsync(['node', 'devcompass', 'why', 'b', '-p', dir]);
        await prog1.parseAsync(['node', 'devcompass', 'why', 'missing-pkg', '-p', dir]);
        await prog1.parseAsync(['node', 'devcompass', 'why', 'a', '-p', path.join(dir, 'nonexistent')]);
        assert.equal(process.exitCode, 1);
      });
      process.exitCode = prevExit;

      // baseline show / unknown action
      const prog2 = new Command();
      registerBaseline(prog2);
      await captureConsole(async () => {
        await prog2.parseAsync(['node', 'devcompass', 'baseline', 'show', '-p', dir]);
        await prog2.parseAsync(['node', 'devcompass', 'baseline', 'invalid', '-p', dir]);
        assert.equal(process.exitCode, 1);
      });
      process.exitCode = prevExit;

      // ai.cmd dispatch coverage
      const origAsk = aiCmdModule.askQuestion;
      const origRec = aiCmdModule.getRecommendations;
      const origAlt = aiCmdModule.getAlternatives;
      const origChat = aiCmdModule.startChat;
      const seenAi = [];
      aiCmdModule.askQuestion = async q => seenAi.push(`ask:${q}`);
      aiCmdModule.getRecommendations = async () => seenAi.push('recommend');
      aiCmdModule.getAlternatives = async p => seenAi.push(`alt:${p}`);
      aiCmdModule.startChat = async () => seenAi.push('chat');
      try {
        const prog3 = new Command();
        registerAi(prog3);
        await captureConsole(async () => {
          await prog3.parseAsync(['node', 'devcompass', 'ai', 'ask', 'hello', 'world', '-p', dir]);
          await prog3.parseAsync(['node', 'devcompass', 'ai', 'recommend', '-p', dir]);
          await prog3.parseAsync(['node', 'devcompass', 'ai', 'alternatives', 'moment', '-p', dir]);
          await prog3.parseAsync(['node', 'devcompass', 'ai', 'chat', '-p', dir]);
          await prog3.parseAsync(['node', 'devcompass', 'ai', 'unknown', '-p', dir]);
        });
        assert.deepEqual(seenAi, ['ask:hello world', 'recommend', 'alt:moment', 'chat']);
      } finally {
        aiCmdModule.askQuestion = origAsk;
        aiCmdModule.getRecommendations = origRec;
        aiCmdModule.getAlternatives = origAlt;
        aiCmdModule.startChat = origChat;
      }

      // NPMExecutor replace rollback & override error branches + BackupExecutor error branch
      fs.mkdirSync(path.join(dir, 'node_modules/oldpkg'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'node_modules/oldpkg/package.json'), JSON.stringify({ name: 'oldpkg', version: '1.2.3' }));
      const cmds = [];
      const failingInstallExec = new NPMExecutor(dir, {
        packageManager: 'npm',
        commandRunner: args => {
          cmds.push(args);
          if (args[0] === 'install' && args[1]?.startsWith('newpkg@')) throw new Error('install newpkg failed');
        }
      });
      const repFailWithRollback = failingInstallExec.executeReplace('oldpkg', 'newpkg', '2.0.0');
      assert.equal(repFailWithRollback.success, false);
      assert.equal(repFailWithRollback.rolledBack, true);
      assert.ok(cmds.some(a => a[0] === 'install' && a[1] === 'oldpkg@1.2.3'));

      const badOverride = failingInstallExec.executeOverride('invalid pkg!', '1.0.0');
      assert.equal(badOverride.success, false);

      const backupExec = new BackupExecutor(path.join(dir, 'does-not-exist-project'));
      assert.equal((await backupExec.createBackup()).success, false);
      assert.equal((await backupExec.listBackups()).success, true);

      // Independent CVE accuracy check: installed prerelease vs fixed boundary
      const origBatch = osvClient.batchQuery;
      osvClient.batchQuery = async pkgs => pkgs.map(p => ({
        package: p.name,
        version: p.version,
        vulnerabilities: p.version === '4.17.15' || p.version === '2.0.0-rc.1'
          ? [{ id: 'GHSA-check-1', summary: 'Mock CVE', severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H' }], affected: [{ ranges: [{ events: [{ fixed: p.version === '4.17.15' ? '4.17.21' : '2.0.0-rc.2' }] }] }] }]
          : []
      }));
      const tmpHome = makeTempDir('devcompass-cve-acc-home-');
      const prevHome = process.env.DEVCOMPASS_HOME;
      process.env.DEVCOMPASS_HOME = tmpHome;
      try {
        const resVuln = await vulnerabilityChecker.checkProject(
          dir,
          { name: 'cve-acc', dependencies: { lodash: '4.17.15', safe: '4.17.21', pre: '2.0.0-rc.1' } },
          { useCache: false }
        );
        assert.equal(resVuln.vulnerabilities.some(v => v.package === 'lodash' && v.packageVersion === '4.17.15'), true);
        assert.equal(resVuln.vulnerabilities.some(v => v.package === 'safe'), false);
        assert.equal(resVuln.vulnerabilities.some(v => v.package === 'pre' && v.packageVersion === '2.0.0-rc.1'), true);
      } finally {
        osvClient.batchQuery = origBatch;
        const cveDb = require(path.join(ROOT, 'src/features/cve/database'));
        cleanupTempDir(tmpHome, cveDb);
        if (prevHome === undefined) delete process.env.DEVCOMPASS_HOME;
        else process.env.DEVCOMPASS_HOME = prevHome;
      }

      // backup(), snapshot.cmd.js, and real history compare/timeline round-trip
      const backupFeature = require(path.join(ROOT, 'src/features/backup'));
      const registerSnapshot = require(path.join(ROOT, 'src/cli/commands/snapshot.cmd'));
      const { saveSnapshot: persistSnapshot } = require(path.join(ROOT, 'src/core/services/snapshot-manager'));
      const timelineCommand = require(path.join(ROOT, 'src/features/history/timeline.command'));
      const compareCommand = require(path.join(ROOT, 'src/features/history/compare.command'));
      const snapshotCmdHandlers = require(path.join(ROOT, 'src/features/history/snapshot.command'));

      const backupDir = makeTempDir('devcompass-bkp-cov-');
      const histTempHome = makeTempDir('devcompass-hist-cov-');
      const savedDevHome = process.env.DEVCOMPASS_HOME;
      process.env.DEVCOMPASS_HOME = histTempHome;
      try {
        await captureConsole(async () => {
          await backupFeature('list', { path: path.join(backupDir, 'no-pkg') });
          assert.equal(process.exitCode, 1);
          process.exitCode = prevExit;

          fs.writeFileSync(path.join(backupDir, 'package.json'), JSON.stringify({ name: 'bkp-app', version: '1.0.0' }));
          await backupFeature('list', { path: backupDir });
          await backupFeature('restore', { path: backupDir });
          process.exitCode = prevExit;
          await backupFeature('restore', { path: backupDir, name: 'missing-backup' });
          process.exitCode = prevExit;
          await backupFeature('help', { path: backupDir });

          // Persist two snapshots & exercise snapshot view, compare --output, timeline, and delete
          const s1 = await persistSnapshot({
            issues: [{ id: 'i1', name: 'lodash', version: '4.17.15', type: 'security', severity: 'HIGH', message: 'vuln' }],
            metadata: { projectName: 'hist-proj', projectVersion: '1.0.0', healthScore: 5.0, totalDependencies: 2 }
          });
          const s2 = await persistSnapshot({
            issues: [{ id: 'i2', name: 'chalk', version: '4.1.2', type: 'outdated', severity: 'LOW', message: 'outdated' }],
            metadata: { projectName: 'hist-proj', projectVersion: '1.1.0', healthScore: 9.0, totalDependencies: 3 }
          });
          await snapshotCmdHandlers.listSnapshots();
          await snapshotCmdHandlers.viewSnapshot(s1.snapshotId);
          const cmpOut = path.join(backupDir, 'compare.txt');
          await compareCommand({ _: ['compare', String(s1.snapshotId), String(s2.snapshotId)], verbose: true, output: cmpOut });
          assert.equal(fs.existsSync(cmpOut), true);
          const tlOut = path.join(backupDir, 'timeline.html');
          await timelineCommand({ days: 30, output: tlOut });
          assert.equal(fs.existsSync(tlOut), true);
          await snapshotCmdHandlers.deleteSnapshot(s1.snapshotId, { yes: true });

          const progSnap = new Command();
          registerSnapshot(progSnap);
          await progSnap.parseAsync(['node', 'devcompass', 'snapshot', 'list']);
          await progSnap.parseAsync(['node', 'devcompass', 'snapshot', 'view']);
          process.exitCode = prevExit;
          await progSnap.parseAsync(['node', 'devcompass', 'snapshot', 'delete']);
          process.exitCode = prevExit;
          await progSnap.parseAsync(['node', 'devcompass', 'snapshot', 'unknown']);
        });
      } finally {
        const historyDb = require(path.join(ROOT, 'src/features/history/history.database'));
        cleanupTempDir(backupDir);
        cleanupTempDir(histTempHome, historyDb);
        if (savedDevHome === undefined) delete process.env.DEVCOMPASS_HOME;
        else process.env.DEVCOMPASS_HOME = savedDevHome;
      }
    } finally {
      process.exitCode = prevExit;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P2: covers graphCommand, historyCommand subcommands, and AI provider sendPrompt/error branches', async () => {
    const graphCommand = require(path.join(ROOT, 'src/features/graph'));
    const historyCommand = require(path.join(ROOT, 'src/features/history/history.command'));
    const { saveSnapshot: persistSnapshot } = require(path.join(ROOT, 'src/core/services/snapshot-manager'));
    const httpClient = require(path.join(ROOT, 'src/shared/utils/http-client'));
    const OpenAIProvider = require(path.join(ROOT, 'src/features/ai/providers/openai.provider'));
    const AnthropicProvider = require(path.join(ROOT, 'src/features/ai/providers/anthropic.provider'));
    const GoogleProvider = require(path.join(ROOT, 'src/features/ai/providers/google.provider'));
    const LocalProvider = require(path.join(ROOT, 'src/features/ai/providers/local.provider'));

    const gDir = makeTempDir('devcompass-graph-cov-');
    const hHome = makeTempDir('devcompass-histcmd-home-');
    const prevDevHome = process.env.DEVCOMPASS_HOME;
    const prevExit = process.exitCode;
    process.env.DEVCOMPASS_HOME = hHome;

    try {
      fs.writeFileSync(path.join(gDir, 'package.json'), JSON.stringify({ name: 'g-cov', version: '1.0.0', dependencies: { a: '1.0.0' } }));
      fs.writeFileSync(path.join(gDir, 'package-lock.json'), JSON.stringify({
        name: 'g-cov',
        version: '1.0.0',
        lockfileVersion: 3,
        packages: {
          '': { name: 'g-cov', version: '1.0.0', dependencies: { a: '1.0.0' } },
          'node_modules/a': { version: '1.0.0', dependencies: { b: '1.0.0' } },
          'node_modules/b': { version: '1.0.0' }
        }
      }));

      await captureConsole(async () => {
        await graphCommand({ path: gDir, layout: 'bogus' });
        assert.equal(process.exitCode, 1);
        process.exitCode = prevExit;

        await graphCommand({ path: gDir, filter: 'bogus' });
        process.exitCode = prevExit;

        await graphCommand({ path: gDir, width: 100 });
        process.exitCode = prevExit;

        await graphCommand({ path: gDir, depth: 99 });
        process.exitCode = prevExit;

        await graphCommand({ path: path.join(gDir, 'missing') });
        process.exitCode = prevExit;

        await graphCommand({ path: gDir, output: 'out/graph.json', format: 'json' });
        assert.equal(fs.existsSync(path.join(gDir, 'out/graph.json')), true);

        await graphCommand({ path: gDir, output: 'out/graph.html' });
        assert.equal(fs.existsSync(path.join(gDir, 'out/graph.html')), true);

        // History subcommands on isolated DB
        const snap = await persistSnapshot({
          issues: [{ id: 's1', name: 'a', version: '1.0.0', type: 'outdated', severity: 'LOW', message: 'outdated' }],
          metadata: { projectName: 'h-proj', projectVersion: '1.0.0', healthScore: 8.5, totalDependencies: 2 }
        });
        await historyCommand({ _: ['history', 'list'] });
        await historyCommand({ _: ['history', 'list'], year: String(new Date().getFullYear()) });
        await historyCommand({ _: ['history', 'list'], date: 'bad-date' });
        process.exitCode = prevExit;
        await historyCommand({ _: ['history', 'show', String(snap.snapshotId)] });
        await historyCommand({ _: ['history', 'stats'] });
        await historyCommand({ _: ['history', 'summary'] });
        await historyCommand({ _: ['history', 'save'] });
        await historyCommand({ _: ['history', 'cleanup'], yes: true });
        await historyCommand({ _: ['history', 'unknown'] });
      });

      // Provider sendPrompt & error branches
      const origPost = httpClient.post;
      try {
        const openai = new OpenAIProvider({ model: 'gpt-4o-mini' });
        openai._getDecryptedKey = () => 'test-key';
        httpClient.post = async () => ({ data: { choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 2, completion_tokens: 3 } } });
        assert.equal((await openai.sendPrompt([{ role: 'user', content: 'hi' }])).content, 'ok');
        httpClient.post = async () => ({ data: { choices: [] } });
        await assert.rejects(() => openai.sendPrompt([{ role: 'user', content: 'hi' }]), /no choices/);

        const anthropic = new AnthropicProvider({ model: 'claude-sonnet-4-20250514' });
        anthropic._getDecryptedKey = () => 'test-key';
        httpClient.post = async () => ({ data: { content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: 2, output_tokens: 4 } } });
        assert.equal((await anthropic.sendPrompt([{ role: 'user', content: 'hi' }])).content, 'hi');
        httpClient.post = async () => { throw new Error('network err'); };
        await assert.rejects(() => anthropic.sendPrompt([{ role: 'user', content: 'hi' }]));

        const google = new GoogleProvider({ model: 'gemini-2.5-flash' });
        google._getDecryptedKey = () => 'test-key';
        httpClient.post = async () => ({ data: { candidates: [{ content: { parts: [{ text: 'g' }] } }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 2 } } });
        assert.equal((await google.sendPrompt([{ role: 'user', content: 'hi' }])).content, 'g');
        httpClient.post = async () => { throw new Error('g err'); };
        await assert.rejects(() => google.sendPrompt([{ role: 'user', content: 'hi' }]));

        const local = new LocalProvider({ model: 'llama2' });
        httpClient.post = async () => ({ data: { response: 'local-ok' } });
        assert.equal((await local.sendPrompt([{ role: 'user', content: 'hi' }])).content, 'local-ok');
        assert.equal(local.estimateCost(100, 100), 0);
      } finally {
        httpClient.post = origPost;
      }
    } finally {
      process.exitCode = prevExit;
      const historyDb = require(path.join(ROOT, 'src/features/history/history.database'));
      cleanupTempDir(gDir);
      cleanupTempDir(hHome, historyDb);
      if (prevDevHome === undefined) delete process.env.DEVCOMPASS_HOME;
      else process.env.DEVCOMPASS_HOME = prevDevHome;
    }
  });
});

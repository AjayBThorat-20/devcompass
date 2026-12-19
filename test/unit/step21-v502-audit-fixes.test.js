// test/unit/step21-v502-audit-fixes.test.js
// Regressions and contract tests for third independent audit fixes (v5.0.2 target):
// - P0: Incomplete CVE rescan reports security_verification_incomplete (verified: false, exitCode: 2)
// - P1: FixPlanner preserves & merges advisoryIds/sourceIssueIds across consolidated actions
// - P1: Strict failOnInvalidLicense & failOnUnknownLicense policy + config + CLI flags
// - P1: Direct oxc-parser declaration & syntax check
// - P1: --allow-external-ai consent separated from --yes
// - P2: Isolated DEVCOMPASS_HOME helper for integration tests

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '../..');
const BIN = path.join(ROOT, 'bin', 'devcompass.js');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function captureConsole(fn) {
  const logs = [];
  const errs = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args) => logs.push(args.join(' '));
  console.error = (...args) => errs.push(args.join(' '));
  try {
    const value = await fn();
    return { value, stdout: logs.join('\n'), stderr: errs.join('\n') };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

function writeLockfileProject(dir, pkgLicenses) {
  const deps = {};
  const packages = {
    '': {
      name: 'license-policy-test',
      version: '1.0.0',
      license: 'MIT',
      dependencies: {}
    }
  };
  for (const [name, license] of Object.entries(pkgLicenses)) {
    deps[name] = '1.0.0';
    packages[''].dependencies[name] = '1.0.0';
    packages[`node_modules/${name}`] = {
      version: '1.0.0',
      license
    };
  }
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 'license-policy-test',
    version: '1.0.0',
    license: 'MIT',
    dependencies: deps
  }, null, 2));
  fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({
    name: 'license-policy-test',
    version: '1.0.0',
    lockfileVersion: 3,
    requires: true,
    packages
  }, null, 2));
}

describe('Step 21: Third audit fixes (verification, advisories, strict licenses, consent, packaging)', () => {
  it('P0: runFix distinguishes applicationVerified from security verification when CVE rescan is incomplete', async () => {
    const { runFix } = require(path.join(ROOT, 'src/features/fix'));
    const dir = makeTempDir('devcompass-s21-sec-incomplete-');
    const origExitCode = process.exitCode;

    try {
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
        name: 'sec-incomplete',
        version: '1.0.0',
        dependencies: { minimist: '1.2.5' }
      }));

      const vulnIssue = {
        id: 'vuln:minimist@1.2.5:GHSA-xvch-5gv4-984h',
        ruleId: 'vuln',
        type: 'security',
        name: 'minimist',
        version: '1.2.5',
        severity: 'CRITICAL',
        confidence: 'high',
        advisoryIds: ['GHSA-xvch-5gv4-984h'],
        safeFix: true,
        fix: 'Update to 1.2.8'
      };

      let callCount = 0;
      const result = await captureConsole(() => runFix({
        projectPath: dir,
        skipConfirm: true,
        verify: true,
        verifyVulnerabilities: true,
        analyzeOverride: async () => (++callCount === 1
          ? { healthScore: 3.9, issues: [vulnIssue], metadata: { scanIncomplete: { cve: false } } }
          : { healthScore: 9.0, issues: [], metadata: { cveScanIncomplete: true, scanIncomplete: { cve: true } } }),
        executorOverride: {
          results: {
            successful: [{ success: true, action: 'update', package: 'minimist' }],
            failed: [],
            skipped: []
          },
          async executeActions() { return this.results; },
          getResults() { return this.results; },
          getSummary() { return { total: 1, successful: 1, failed: 0, skipped: 0 }; }
        },
        verifyRunner: async () => ({ passed: true, code: 0 })
      }));

      assert.equal(result.value.status, 'security_verification_incomplete');
      assert.equal(result.value.verified, false);
      assert.equal(result.value.applicationVerified, true);
      assert.equal(result.value.securityVerified, false);
      assert.equal(result.value.exitCode, 2);
      assert.equal(process.exitCode, 2);
      assert.ok(result.stderr.includes('post-fix CVE rescan was incomplete'));
      assert.ok(!result.stdout.includes('Verification passed'), 'must not print Verification passed when CVE rescan was incomplete');
    } finally {
      process.exitCode = origExitCode;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P1: FixPlanner preserves and merges advisoryIds and sourceIssueIds across consolidated actions', async () => {
    const { createFixPlan, selectActions } = require(path.join(ROOT, 'src/features/fix/planners/fix.planner'));
    const { runFix } = require(path.join(ROOT, 'src/features/fix'));

    const issues = [
      {
        id: 'vuln:minimist@1.2.5:GHSA-1111',
        ruleId: 'vuln',
        name: 'minimist',
        version: '1.2.5',
        type: 'security',
        severity: 'HIGH',
        confidence: 'high',
        advisoryIds: ['GHSA-1111'],
        safeFix: true,
        fix: 'Update to 1.2.6'
      },
      {
        id: 'vuln:minimist@1.2.5:GHSA-2222',
        ruleId: 'vuln',
        name: 'minimist',
        version: '1.2.5',
        type: 'security',
        severity: 'CRITICAL',
        confidence: 'high',
        advisoryIds: ['GHSA-2222', 'CVE-2021-44906'],
        safeFix: true,
        fix: 'Update to 1.2.8'
      },
      {
        id: 'outdated:minimist@1.2.5',
        ruleId: 'outdated/minor',
        name: 'minimist',
        version: '1.2.5',
        type: 'outdated',
        severity: 'LOW',
        confidence: 'high',
        fix: 'Update to 1.2.9',
        metadata: { updateType: 'patch' }
      }
    ];

    const plan = createFixPlan(issues, { directDependencies: new Set(['minimist']) });
    assert.deepEqual(plan.safe[0].advisoryIds, ['GHSA-1111']);
    assert.deepEqual(plan.safe[1].advisoryIds, ['GHSA-2222', 'CVE-2021-44906']);

    const selected = selectActions(plan, 'safe');
    assert.equal(selected.length, 1);
    assert.equal(selected[0].targetVersion, '1.2.9');
    assert.equal(selected[0].type, 'security');
    assert.equal(selected[0].severity, 'CRITICAL');
    assert.deepEqual(selected[0].advisoryIds, ['GHSA-1111', 'GHSA-2222', 'CVE-2021-44906']);
    assert.deepEqual(selected[0].sourceIssueIds, [
      'vuln:minimist@1.2.5:GHSA-1111',
      'vuln:minimist@1.2.5:GHSA-2222',
      'outdated:minimist@1.2.5'
    ]);

    // End-to-end verification in runFix: even if outdated bumped target to 1.2.9,
    // lingering GHSA-1111 in post-fix rescan triggers verification_failed rollback.
    const dir = makeTempDir('devcompass-s21-merged-adv-');
    const origExitCode = process.exitCode;
    try {
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
        name: 'merged-adv',
        version: '1.0.0',
        dependencies: { minimist: '1.2.5' }
      }));

      let call = 0;
      const fixRes = await captureConsole(() => runFix({
        projectPath: dir,
        skipConfirm: true,
        verify: true,
        verifyVulnerabilities: true,
        analyzeOverride: async () => (++call === 1
          ? { healthScore: 3.9, issues, metadata: { collectorStatus: { cve: { status: 'complete' } }, scanIncomplete: { cve: false } } }
          : {
            healthScore: 4.5,
            issues: [{
              id: 'vuln:minimist@1.2.9:GHSA-1111',
              ruleId: 'vuln',
              name: 'minimist',
              version: '1.2.9',
              type: 'security',
              severity: 'HIGH',
              advisoryIds: ['GHSA-1111']
            }],
            metadata: { collectorStatus: { cve: { status: 'complete' } }, scanIncomplete: { cve: false } }
          }),
        executorOverride: {
          results: {
            successful: [{ success: true, action: 'update', package: 'minimist' }],
            failed: [],
            skipped: []
          },
          async executeActions() { return this.results; },
          getResults() { return this.results; },
          getSummary() { return { total: 1, successful: 1, failed: 0, skipped: 0 }; }
        },
        verifyRunner: async () => ({ passed: true, code: 0 }),
        rollbackInstallRunner: async () => {}
      }));

      assert.equal(fixRes.value.status, 'verification_failed');
      assert.equal(fixRes.value.securityVerified, false);
      assert.equal(fixRes.value.rolledBack, true);
    } finally {
      process.exitCode = origExitCode;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P1: strict failOnInvalidLicense & failOnUnknownLicense catch malformed, missing, UNLICENSED, and custom licenses', () => {
    const { isLicenseBlocked, classifyLicenseStatus, evaluatePolicy, EXIT_CODES } = require(path.join(ROOT, 'src/core/services/policy-gate'));
    const { loadProjectConfig } = require(path.join(ROOT, 'src/core/config/project-config'));
    const { parseSpdxExpression } = require(path.join(ROOT, 'src/core/utils/spdx'));

    // Lenient default stays backwards compatible, while strict flags catch malformed and unknown inputs
    assert.equal(isLicenseBlocked('MIT AND', ['MIT']), false);
    assert.equal(isLicenseBlocked('MIT AND', ['MIT'], { failOnInvalidLicense: true }), true);
    assert.equal(isLicenseBlocked('MIT/Apache-2.0', [], { failOnInvalidLicense: true }), true);
    assert.equal(parseSpdxExpression('MIT/Apache-2.0').malformed, true);

    assert.equal(classifyLicenseStatus('MIT AND').status, 'invalid');
    assert.equal(classifyLicenseStatus('PROPRIETARY-CUSTOM').status, 'unknown');
    assert.equal(classifyLicenseStatus('UNLICENSED').status, 'unknown');
    assert.equal(classifyLicenseStatus('MIT AND PROPRIETARY-CUSTOM').status, 'unknown');
    assert.equal(classifyLicenseStatus('MIT OR PROPRIETARY-CUSTOM').status, 'valid');
    assert.equal(classifyLicenseStatus(null).status, 'unknown');
    assert.equal(classifyLicenseStatus('MIT AND (Apache-2.0 OR GPL-3.0-only)').status, 'valid');

    assert.equal(isLicenseBlocked('PROPRIETARY-CUSTOM', [], { failOnUnknownLicense: true }), true);
    assert.equal(isLicenseBlocked('MIT', [], { failOnUnknownLicense: true, failOnInvalidLicense: true }), false);

    const invalidOnly = evaluatePolicy([], {
      failOnInvalidLicense: true,
      packages: [
        { name: 'ok-pkg', version: '1.0.0', license: 'MIT', direct: true },
        { name: 'bad-expr', version: '1.0.0', license: 'MIT AND', direct: false }
      ]
    });
    assert.equal(invalidOnly.exitCode, EXIT_CODES.POLICY_VIOLATION);
    assert.deepEqual(invalidOnly.matched.map(m => m.name), ['bad-expr']);

    const unknownOnly = evaluatePolicy([], {
      failOnUnknownLicense: true,
      packages: [
        { name: 'ok-pkg', version: '1.0.0', license: 'Apache-2.0', direct: true },
        { name: 'bad-expr', version: '1.0.0', license: 'MIT AND', direct: true },
        { name: 'prop-pkg', version: '1.0.0', license: 'PROPRIETARY-CUSTOM', direct: true },
        { name: 'missing-pkg', version: '1.0.0', license: null, direct: false }
      ]
    });
    assert.equal(unknownOnly.exitCode, EXIT_CODES.POLICY_VIOLATION);
    assert.deepEqual(unknownOnly.matched.map(m => m.name), ['prop-pkg', 'missing-pkg']);

    // Config validation rejects typos and unknown booleans
    const cfgDir = makeTempDir('devcompass-s21-cfg-');
    try {
      fs.writeFileSync(path.join(cfgDir, 'devcompass.config.json'), JSON.stringify({
        policy: { failOnUnknownLicense: true, failOnInvalidLicense: true }
      }));
      const loaded = loadProjectConfig(cfgDir);
      assert.deepEqual(loaded.policy, { failOnUnknownLicense: true, failOnInvalidLicense: true });

      fs.writeFileSync(path.join(cfgDir, 'devcompass.config.json'), JSON.stringify({
        policy: { failOnUnknown: true }
      }));
      assert.throws(() => loadProjectConfig(cfgDir), /unknown key "failOnUnknown"/);

      fs.writeFileSync(path.join(cfgDir, 'devcompass.config.json'), JSON.stringify({
        policy: { failOnInvalidLicense: 'yes' }
      }));
      assert.throws(() => loadProjectConfig(cfgDir), /policy\.failOnInvalidLicense must be true or false/);
    } finally {
      fs.rmSync(cfgDir, { recursive: true, force: true });
    }

    // End-to-end CLI with --fail-on-invalid-license and --fail-on-unknown-license
    const home = makeTempDir('devcompass-s21-home-');
    const proj = makeTempDir('devcompass-s21-cli-lic-');
    try {
      writeLockfileProject(proj, { 'bad-spdx': 'MIT AND', 'good-pkg': 'MIT' });
      const env = { ...process.env, DEVCOMPASS_HOME: home, NO_COLOR: '1', FORCE_COLOR: '0' };

      const invalidCli = spawnSync(process.execPath, [BIN, 'analyze', '-p', proj, '--offline', '--no-history', '--no-cache', '--json', '--fail-on-invalid-license'], { encoding: 'utf8', env });
      assert.equal(invalidCli.status, 1);
      const invalidParsed = JSON.parse(invalidCli.stdout);
      assert.equal(invalidParsed.metadata.policy.failOnInvalidLicense, true);
      assert.deepEqual(invalidParsed.metadata.policy.matched.map(m => m.package), ['bad-spdx']);

      const unknownFailClosedCli = spawnSync(process.execPath, [BIN, 'analyze', '-p', proj, '--offline', '--no-history', '--no-cache', '--json', '--fail-on-unknown-license'], { encoding: 'utf8', env });
      assert.equal(unknownFailClosedCli.status, 2);

      const unknownPassCli = spawnSync(process.execPath, [BIN, 'analyze', '-p', proj, '--offline', '--no-history', '--no-cache', '--json', '--fail-on-unknown-license', '--allow-incomplete'], { encoding: 'utf8', env });
      assert.equal(unknownPassCli.status, 0);

      // Now test config-driven enforcement with both unknown and invalid licenses
      writeLockfileProject(proj, { 'bad-spdx': 'MIT AND', 'custom-pkg': 'PROPRIETARY-1', 'good-pkg': 'MIT' });
      fs.writeFileSync(path.join(proj, 'devcompass.config.json'), JSON.stringify({
        policy: { failOnUnknownLicense: true, failOnInvalidLicense: true }
      }));
      const bothCli = spawnSync(process.execPath, [BIN, 'analyze', '-p', proj, '--offline', '--no-history', '--no-cache', '--json'], { encoding: 'utf8', env });
      assert.equal(bothCli.status, 1);
      const bothParsed = JSON.parse(bothCli.stdout);
      assert.deepEqual(bothParsed.metadata.policy.matched.map(m => m.package).sort(), ['bad-spdx', 'custom-pkg']);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });

  it('P1: oxc-parser is a direct dependency and validates TypeScript syntax directly', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.ok(pkg.dependencies['oxc-parser'], 'oxc-parser must be declared in package.json dependencies');
    const oxc = require('oxc-parser');
    assert.equal(typeof oxc.parseSync, 'function');

    const { validateRewriteSyntax } = require(path.join(ROOT, 'src/features/fix/migrations/ai-migrator'));
    assert.equal(validateRewriteSyntax('src/a.ts', 'const answer: number = 42;\nexport default answer;\n'), true);
    assert.equal(validateRewriteSyntax('src/a.ts', 'const answer: number = ;\n'), false);
  });

  it('P1: runFix separates external AI upload consent (--allow-external-ai) from --yes', async () => {
    const { runFix } = require(path.join(ROOT, 'src/features/fix'));
    const dir = makeTempDir('devcompass-s21-ai-consent-');
    const origSrc = "const got = require('got');\nexport const fn = () => got('https://example.com');\n";

    try {
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
        name: 'ai-consent-test',
        version: '1.0.0',
        dependencies: { got: '11.8.0' }
      }));
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'src', 'index.js'), origSrc);

      const gotIssue = {
        id: 'vuln:got@11.8.0:GHSA-got',
        ruleId: 'vuln',
        type: 'security',
        name: 'got',
        version: '11.8.0',
        severity: 'HIGH',
        confidence: 'high',
        safeFix: true,
        fix: 'Update to 12.0.0'
      };

      const makeExecutor = () => ({
        results: { successful: [{ success: true, action: 'update', package: 'got' }], failed: [], skipped: [] },
        async executeActions() { return this.results; },
        getResults() { return this.results; },
        getSummary() { return { total: 1, successful: 1, failed: 0, skipped: 0 }; }
      });

      let externalCalls = 0;
      const extProvider = {
        name: 'openai',
        requiresApiKey: true,
        async sendPrompt() {
          externalCalls++;
          return { content: "const got = require('got');\nexport const fn = async () => got('https://example.com');\n" };
        }
      };

      // 1. --yes without --allow-external-ai MUST NOT send code to external provider
      const denied = await captureConsole(() => runFix({
        projectPath: dir,
        skipConfirm: true,
        migrateSyntax: true,
        verifyVulnerabilities: false,
        analyzeOverride: async () => ({ healthScore: 6.0, issues: [gotIssue] }),
        executorOverride: makeExecutor(),
        getAIProviderOverride: () => extProvider
      }));
      assert.equal(externalCalls, 0);
      assert.equal(fs.readFileSync(path.join(dir, 'src', 'index.js'), 'utf8'), origSrc);
      assert.ok(denied.stderr.includes('--allow-external-ai'));

      // 2. --yes WITH --allow-external-ai permits external AI migration
      const allowed = await captureConsole(() => runFix({
        projectPath: dir,
        skipConfirm: true,
        migrateSyntax: true,
        allowExternalAI: true,
        verifyVulnerabilities: false,
        analyzeOverride: async () => ({ healthScore: 6.0, issues: [gotIssue] }),
        executorOverride: makeExecutor(),
        getAIProviderOverride: () => extProvider
      }));
      assert.equal(externalCalls, 1);
      assert.notEqual(fs.readFileSync(path.join(dir, 'src', 'index.js'), 'utf8'), origSrc);
      assert.equal(allowed.value.status, 'verification_skipped');

      // 3. Local AI provider still runs under --yes without --allow-external-ai
      fs.writeFileSync(path.join(dir, 'src', 'index.js'), origSrc);
      let localCalls = 0;
      await captureConsole(() => runFix({
        projectPath: dir,
        skipConfirm: true,
        migrateSyntax: true,
        allowExternalAI: false,
        verifyVulnerabilities: false,
        analyzeOverride: async () => ({ healthScore: 6.0, issues: [gotIssue] }),
        executorOverride: makeExecutor(),
        getAIProviderOverride: () => ({
          name: 'local',
          requiresApiKey: false,
          async sendPrompt() {
            localCalls++;
            return { content: "const got = require('got');\nexport const fn = () => got('https://example.com').json();\n" };
          }
        })
      }));
      assert.equal(localCalls, 1);

      const fixHelp = execFileSync(process.execPath, [BIN, 'fix', '--help'], { encoding: 'utf8' });
      assert.ok(fixHelp.includes('--allow-external-ai'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P2: integration test isolation helper creates and cleans temp DEVCOMPASS_HOME without touching HOME', () => {
    const helperPath = path.join(ROOT, 'test/integration/isolate-home.sh');
    assert.ok(fs.existsSync(helperPath));

    for (const rel of [
      'test/integration/test-complete-suite.sh',
      'test/integration/test-all-commands.sh',
      'test/integration/test-remaining-commands.sh',
      'test/integration/test-all-phases.sh',
      'test/integration/test-production-scenarios.sh',
      'test/integration/test-stress.sh'
    ]) {
      assert.ok(fs.readFileSync(path.join(ROOT, rel), 'utf8').includes('isolate-home.sh'), `${rel} must source isolate-home.sh`);
    }

    const fakeHome = makeTempDir('devcompass-s21-fakehome-');
    try {
      const env = { ...process.env, HOME: fakeHome };
      delete env.DEVCOMPASS_HOME;
      const out = execFileSync('bash', ['-c', `source "${helperPath}" && printf "%s" "$DEVCOMPASS_HOME"`], { encoding: 'utf8', env });
      assert.ok(out.length > 0 && out !== fakeHome && !out.startsWith(fakeHome));
      assert.equal(fs.existsSync(out), false, 'EXIT trap must clean up temporary DEVCOMPASS_HOME');
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});

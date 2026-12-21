// test/unit/step36-v63x-v700-platform.test.js
// Volume II Platform Capabilities (`v6.3`–`v7.0`):
// - v6.3 `monitor`: watch DB registration, drift detection (new finding, KEV escalation), HTTPS webhook validation
// - v6.4 `protect`: PM arg extraction, blocked install gate, passthrough non-install, JSONL audit ledger
// - v6.5 `cross-lang`: Python & Go Reachability IR + dynamic import unknown semantics
// - v6.6 `team`: SQLite posture DB, localhost HTTP server + Bearer auth + XSS escaping
// - v6.7 `org-policy`: Hierarchical policy floors (`minFailOn`, `requiresStrict`, `bannedLicenses`, waiver governance)
// - v7.0 `release`: SHA-256 + HMAC EvidenceBundle, tamper detection, and deterministic offline replay

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Step 36 (v6.3–v7.0): Monitor, Protect, Cross-Lang Reachability, Team, Org Policy & Release Replay', () => {
  it('v6.3 monitor tracks inventory drift, KEV promotions, and validates webhook URLs', async () => {
    const home = makeTempDir('devcompass-mon-home-');
    const proj = makeTempDir('devcompass-mon-proj-');
    const prevHome = process.env.DEVCOMPASS_HOME;
    process.env.DEVCOMPASS_HOME = home;

    const monitor = require(path.join(ROOT, 'src/features/monitor'));
    try {
      monitor.close();
      fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'mon-app', version: '1.0.0' }));

      await monitor.watchProject(proj, {
        analyzeFn: async () => ({
          healthScore: 10,
          exitCode: 0,
          issues: [{ id: 'vuln:a@1.0.0:CVE-1', ruleId: 'vuln', name: 'a', version: '1.0.0', type: 'security', severity: 'HIGH', metadata: { knownExploited: false } }],
          metadata: { projectName: 'mon-app', incomplete: false }
        })
      });

      assert.throws(() => monitor.validateWebhookUrl('http://evil.example.com/hook'), /must use https/i);

      let hookPayload = null;
      const checkRes = await monitor.checkWatch(proj, {
        failOnDrift: true,
        webhookUrl: 'https://hooks.example.com/devcompass',
        webhookPost: async (_url, payload) => { hookPayload = payload; return { status: 200 }; },
        analyzeFn: async () => ({
          healthScore: 4,
          exitCode: 1,
          issues: [
            { id: 'vuln:a@1.0.0:CVE-1', ruleId: 'vuln', name: 'a', version: '1.0.0', type: 'security', severity: 'HIGH', metadata: { knownExploited: true } },
            { id: 'vuln:b@2.0.0:CVE-2', ruleId: 'vuln', name: 'b', version: '2.0.0', type: 'security', severity: 'CRITICAL', metadata: { knownExploited: false } }
          ],
          metadata: { projectName: 'mon-app', incomplete: false }
        })
      });

      assert.equal(checkRes.drift.hasRegression, true);
      assert.equal(checkRes.drift.summary.kevPromotions, 1);
      assert.equal(checkRes.drift.summary.newFindings, 1);
      assert.equal(checkRes.exitCode, 1);
      assert.equal(hookPayload.event, 'devcompass.monitor.drift');
      assert.equal(monitor.listWatches().length, 1);
    } finally {
      monitor.close();
      if (prevHome === undefined) delete process.env.DEVCOMPASS_HOME;
      else process.env.DEVCOMPASS_HOME = prevHome;
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });

  it('v6.4 protect extracts PM specs, blocks unsafe installs, logs audit ledger, and generates shell shims', async () => {
    const home = makeTempDir('devcompass-prot-home-');
    const proj = makeTempDir('devcompass-prot-proj-');
    const prevHome = process.env.DEVCOMPASS_HOME;
    process.env.DEVCOMPASS_HOME = home;

    try {
      const protect = require(path.join(ROOT, 'src/features/protect'));
      fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'prot-app', version: '1.0.0' }));

      const extracted = protect.extractSpecsFromPmArgs(['install', '--save-dev', '--registry', 'https://registry.npmjs.org', 'lodash@^4.17.21']);
      assert.equal(extracted.isInstall, true);
      assert.equal(extracted.saveDev, true);
      assert.deepEqual(extracted.specs, ['lodash@^4.17.21']);

      let runnerCalled = false;
      const blocked = await protect.runProtectedInstall('npm', ['install', 'http://malicious.example/x.tgz'], {
        projectPath: proj,
        silent: true,
        installRunner: async () => { runnerCalled = true; }
      });
      assert.equal(blocked.verdict, 'block');
      assert.equal(runnerCalled, false);
      assert.equal(blocked.executed, false);

      const passArgs = await protect.runProtectedInstall('npm', ['run', 'build'], {
        projectPath: proj,
        pmRunner: async () => {}
      });
      assert.equal(passArgs.passthrough, true);

      const history = protect.readAuditHistory();
      assert.equal(history.length, 2);
      assert.match(protect.generateProtectShim({ packageManager: 'pnpm' }), /devcompass protect run pnpm/);
    } finally {
      if (prevHome === undefined) delete process.env.DEVCOMPASS_HOME;
      else process.env.DEVCOMPASS_HOME = prevHome;
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });

  it('v6.5 cross-lang reachability traces Python and Go imports/calls and falls back to unknown on dynamic reflection', () => {
    const { analyzeCrossLangReachability } = require(path.join(ROOT, 'src/features/reachability'));
    const dir = makeTempDir('devcompass-xreach-');
    try {
      const pyDir = path.join(dir, 'py');
      fs.mkdirSync(pyDir, { recursive: true });
      fs.writeFileSync(path.join(pyDir, 'app.py'), 'from pyyaml import load\ndata = load("a: 1")\n');
      const pyRes = analyzeCrossLangReachability(pyDir, {
        lang: 'python',
        targets: [
          { name: 'pyyaml', symbols: ['load'] },
          { name: 'requests', symbols: ['get'] }
        ]
      });
      assert.equal(pyRes.coverageComplete, false);
      assert.equal(pyRes.findings[0].status, 'function-reachable');
      assert.equal(pyRes.findings[0].reachable, true);
      assert.equal(pyRes.findings[0].exploitable, false);
      assert.equal(pyRes.findings[1].status, 'unknown');
      assert.equal(pyRes.findings[1].reachable, null);
      assert.equal(pyRes.findings[1].coverageComplete, false);

      // Dynamic Python import forces unknown for unimported targets
      fs.writeFileSync(path.join(pyDir, 'dyn.py'), 'import importlib\nm = importlib.import_module("requests")\n');
      const dynRes = analyzeCrossLangReachability(pyDir, {
        lang: 'python',
        targets: [{ name: 'requests', symbols: ['get'] }]
      });
      assert.equal(dynRes.coverageComplete, false);
      assert.equal(dynRes.findings[0].status, 'unknown');

      // Go reachability
      const goDir = path.join(dir, 'go');
      fs.mkdirSync(goDir, { recursive: true });
      fs.writeFileSync(path.join(goDir, 'main.go'), 'package main\nimport "gopkg.in/yaml.v3"\nfunc main() { yaml.Unmarshal(nil, nil) }\n');
      const goRes = analyzeCrossLangReachability(goDir, {
        lang: 'go',
        targets: [
          { name: 'gopkg.in/yaml.v3', symbols: ['Unmarshal'] },
          { name: 'github.com/gin-gonic/gin', symbols: ['Default'] }
        ]
      });
      assert.equal(goRes.findings[0].status, 'function-reachable');
      assert.equal(goRes.findings[0].reachable, true);
      assert.equal(goRes.findings[0].exploitable, false);
      assert.equal(goRes.findings[1].status, 'unknown');
      assert.equal(goRes.findings[1].coverageComplete, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('v6.6 team server stores snapshots, enforces Bearer auth, escapes HTML, and summarizes posture', async () => {
    const home = makeTempDir('devcompass-team-home-');
    const prevHome = process.env.DEVCOMPASS_HOME;
    process.env.DEVCOMPASS_HOME = home;
    const team = require(path.join(ROOT, 'src/features/team'));
    let srv = null;
    try {
      team.close();
      srv = team.createTeamServer({ host: '127.0.0.1', port: 0, bearerToken: 'secret-token-xyz' });
      const addr = await srv.start();

      // Unauthenticated request rejected
      const unauth = await fetch(`${addr.url}/api/v1/summary`);
      assert.equal(unauth.status, 401);

      // Submit report with potential XSS payload in projectName
      const post = await fetch(`${addr.url}/api/v1/reports`, {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer secret-token-xyz',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          orgId: 'acme',
          projectName: '<script>alert(1)</script>',
          branch: 'main',
          healthScore: 6.5,
          summary: { critical: 1, high: 2, medium: 0, low: 0, total: 3 },
          exitCode: 1
        })
      });
      assert.equal(post.status, 201);

      const summaryRes = await fetch(`${addr.url}/api/v1/summary?org=acme`, {
        headers: { Authorization: 'Bearer secret-token-xyz' }
      });
      const summary = await summaryRes.json();
      assert.equal(summary.projectCount, 1);
      assert.equal(summary.criticalTotal, 1);

      const htmlRes = await fetch(`${addr.url}/`, { headers: { Authorization: 'Bearer secret-token-xyz' } });
      const html = await htmlRes.text();
      assert.ok(!html.includes('<script>alert(1)</script>'), 'team HTML dashboard must escape script tags');
      assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    } finally {
      if (srv) await srv.stop();
      team.close();
      if (prevHome === undefined) delete process.env.DEVCOMPASS_HOME;
      else process.env.DEVCOMPASS_HOME = prevHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('v6.7 & v7.0: org policy enforces non-overridable floors + waiver governance, and release bundles detect tampering and replay deterministically', async () => {
    const { evaluateHierarchicalPolicy } = require(path.join(ROOT, 'src/core/config/org-policy'));
    const { createEvidenceBundle, verifyEvidenceBundle, replayEvidenceBundle } = require(path.join(ROOT, 'src/features/release'));
    const dir = makeTempDir('devcompass-pol-rel-');
    try {
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'gov-app', version: '1.0.0', license: 'MIT', dependencies: { minimist: '1.2.8' } }));
      fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({
        name: 'gov-app',
        version: '1.0.0',
        lockfileVersion: 3,
        packages: { '': { name: 'gov-app', version: '1.0.0', license: 'MIT', dependencies: { minimist: '1.2.8' } }, 'node_modules/minimist': { version: '1.2.8', license: 'MIT' } }
      }));
      fs.writeFileSync(path.join(dir, 'devcompass.config.json'), JSON.stringify({
        failOn: { severity: 'critical' },
        ignore: [{ id: 'vuln:minimist@1.2.8:GHSA-1', reason: 'dev only' }]
      }));

      // Org policy enforces minFailOn: 'high' and requireWaiverApprover: true
      const polRes = evaluateHierarchicalPolicy({
        projectPath: dir,
        orgPolicy: { minFailOn: 'high', requiresStrict: true, bannedLicenses: ['AGPL-3.0'], requireWaiverApprover: true, maxWaiverDays: 30 }
      });
      assert.equal(polRes.effectivePolicy.failOn, 'high');
      assert.equal(polRes.effectivePolicy.origins.failOn, 'organization');
      assert.equal(polRes.compliant, false);
      assert.ok(polRes.waiverViolations.some(v => /approvedBy/i.test(v)));

      // Evidence bundle creation, verification, tamper failure & replay
      const bundle = await createEvidenceBundle(dir, {
        offline: true,
        failOn: 'high',
        hmacSecret: 'release-key-01'
      });
      assert.equal(verifyEvidenceBundle(bundle, { hmacSecret: 'release-key-01' }).valid, true);

      const replay = replayEvidenceBundle(bundle);
      assert.equal(replay.valid, true);
      assert.equal(replay.deterministicMatch, true);

      const tampered = JSON.parse(JSON.stringify(bundle));
      tampered.artifacts.analysis.exitCode = 0;
      const tamperedCheck = verifyEvidenceBundle(tampered, { hmacSecret: 'release-key-01' });
      assert.equal(tamperedCheck.valid, false);
      assert.ok(tamperedCheck.errors.some(e => /Checksum mismatch/i.test(e)));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

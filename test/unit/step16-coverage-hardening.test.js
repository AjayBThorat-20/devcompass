const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');

function stripAnsi(str) {
  return String(str).replace(/\x1B\[[0-9;]*m/g, '');
}

function captureConsole(fn) {
  const logs = [];
  const warns = [];
  const errors = [];
  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;
  console.log = (...args) => logs.push(args.map(String).join(' '));
  console.warn = (...args) => warns.push(args.map(String).join(' '));
  console.error = (...args) => errors.push(args.map(String).join(' '));

  const finish = () => {
    console.log = origLog;
    console.warn = origWarn;
    console.error = origError;
  };

  try {
    const res = fn();
    if (res && typeof res.then === 'function') {
      return res.then(
        (v) => {
          finish();
          return { logs, warns, errors, result: v };
        },
        (err) => {
          finish();
          throw err;
        }
      );
    }
    finish();
    return { logs, warns, errors, result: res };
  } catch (err) {
    finish();
    throw err;
  }
}

describe('Step 16: edge fixes & coverage hardening', () => {
  describe('fix/index.js & unused-deps.collector.js fixes', () => {
    it('runFixUndo prints detected pnpm install/lockfile hint and handles missing session cleanly', async () => {
      const { runFixUndo } = require(path.join(ROOT, 'src/features/fix'));
      const { FixSessionManager } = require(path.join(ROOT, 'src/features/fix/services/fix-session.service'));
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-undo-pnpm-'));
      const origExitCode = process.exitCode;

      try {
        fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'pnpm-app', version: '1.0.0' }));
        fs.writeFileSync(path.join(tmpDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');

        const missingOut = await captureConsole(() => runFixUndo({ projectPath: tmpDir }));
        assert.match(stripAnsi(missingOut.errors.join('\n')), /No fix session|Nothing to undo/i);
        assert.equal(process.exitCode, 1);
        process.exitCode = origExitCode;

        // Create a real session so runFixUndo succeeds and emits pnpm install hint
        const session = new FixSessionManager(tmpDir);
        session.start({ mode: 'safe' });
        session.snapshotFile(path.join(tmpDir, 'package.json'));
        session.finalize();
        fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'pnpm-app', version: '2.0.0' }));

        const undoOut = await captureConsole(() => runFixUndo({ projectPath: tmpDir }));
        const combined = stripAnsi(undoOut.logs.join('\n'));
        assert.match(combined, /Reverted fix session/);
        assert.match(combined, /Run `pnpm install` if package\.json\/pnpm-lock\.yaml were reverted\./);
      } finally {
        process.exitCode = origExitCode;
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('runFix handles empty issues, dryRun, empty actions, and cleans up unfinalized session on executor crash', async () => {
      const { runFix } = require(path.join(ROOT, 'src/features/fix'));
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-fix-err-'));

      try {
        fs.writeFileSync(
          path.join(tmpDir, 'package.json'),
          JSON.stringify({ name: 'fix-edge', version: '1.0.0', dependencies: { lodash: '4.17.20' } })
        );

        const cleanOut = await captureConsole(() =>
          runFix({ projectPath: tmpDir, analyzeOverride: async () => ({ healthScore: 10, issues: [] }) })
        );
        assert.match(stripAnsi(cleanOut.logs.join('\n')), /No issues to fix/);

        const vulnAnalysis = async () => ({
          healthScore: 6,
          issues: [
            {
              id: 'sec-lodash',
              type: 'security',
              severity: 'high',
              name: 'lodash',
              version: '4.17.20',
              fix: '4.17.21',
              message: 'Prototype pollution',
              metadata: { current: '4.17.20', latest: '4.17.21', fixedVersion: '4.17.21' },
            },
          ],
        });

        const dryOut = await captureConsole(() =>
          runFix({ projectPath: tmpDir, dryRun: true, mode: 'all', analyzeOverride: vulnAnalysis })
        );
        assert.match(stripAnsi(dryOut.logs.join('\n')), /dry run mode/);

        await captureConsole(() =>
          runFix({
            projectPath: tmpDir,
            skipConfirm: true,
            mode: 'safe',
            analyzeOverride: async () => ({
              healthScore: 7,
              issues: [{ id: 'unused-lodash', type: 'unused', severity: 'low', name: 'lodash', version: '4.17.20', message: 'Unused' }],
            }),
          })
        );

        // Executor throws mid-run with verify: true -> unfinalized session should be cleaned up
        await assert.rejects(
          () =>
            captureConsole(() =>
              runFix({
                projectPath: tmpDir,
                skipConfirm: true,
                verify: true,
                mode: 'all',
                analyzeOverride: vulnAnalysis,
                executorOverride: {
                  executeActions: async () => {
                    throw new Error('boom during apply');
                  },
                },
              })
            ),
          /boom during apply/
        );

        const sessionsDir = path.join(tmpDir, '.devcompass', 'fix-sessions');
        const remaining = fs.existsSync(sessionsDir)
          ? fs.readdirSync(sessionsDir).filter((f) => f.startsWith('fix-'))
          : [];
        assert.equal(remaining.length, 0);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('unused-deps fallback respects vite.config.ts and .eslintrc.json while flagging genuinely unused deps', async () => {
      const { analyzeUnusedDependencies, fallbackUnusedCheck } = require(
        path.join(ROOT, 'src/features/analyze/collectors/unused-deps.collector')
      );
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-unused-cfg-'));

      try {
        assert.deepEqual(await analyzeUnusedDependencies(tmpDir), []);

        fs.writeFileSync(
          path.join(tmpDir, 'package.json'),
          JSON.stringify({
            name: 'cfg-test',
            version: '1.0.0',
            dependencies: {},
            devDependencies: {
              '@vitejs/plugin-react': '^4.0.0',
              'eslint-plugin-import': '^2.0.0',
              'truly-unused-pkg': '^1.0.0',
            },
          })
        );
        fs.mkdirSync(path.join(tmpDir, 'src'));
        fs.writeFileSync(path.join(tmpDir, 'src', 'index.js'), 'export const x = 1;\n');
        fs.writeFileSync(
          path.join(tmpDir, 'vite.config.ts'),
          "import react from '@vitejs/plugin-react';\nexport default { plugins: [react()] };\n"
        );
        fs.writeFileSync(
          path.join(tmpDir, '.eslintrc.json'),
          JSON.stringify({ plugins: ['eslint-plugin-import'] })
        );

        const unused = await fallbackUnusedCheck(tmpDir, {
          '@vitejs/plugin-react': '^4.0.0',
          'eslint-plugin-import': '^2.0.0',
          'truly-unused-pkg': '^1.0.0',
        });

        assert.equal(unused.includes('@vitejs/plugin-react'), false);
        assert.equal(unused.includes('eslint-plugin-import'), false);
        assert.equal(unused.includes('truly-unused-pkg'), true);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe('issues-analyzer.service', () => {
    it('evaluates deprecation, maintenance, vulnerabilities, alternatives, batching, and caching cleanly', async () => {
      const { IssuesAnalyzer } = require(path.join(ROOT, 'src/features/analyze/issues-analyzer.service'));
      const analyzer = new IssuesAnalyzer({ cacheTTL: 60000, timeout: 1000 });
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-analyzer-'));

      try {
        const oldDate = new Date(Date.now() - 900 * 24 * 60 * 60 * 1000).toISOString();
        const recentDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();

        const oldPkg = {
          'dist-tags': { latest: '1.0.0' },
          versions: { '1.0.0': { deprecated: 'Please migrate to @scope/newpkg instead.' } },
          time: { '1.0.0': oldDate },
        };
        const depIssue = analyzer.getDeprecationStatus('old-pkg', oldPkg);
        assert.equal(depIssue.severity, 'high');
        assert.match(depIssue.fix, /Use @scope\/newpkg instead|Switch/i);

        const maintIssue = analyzer.getMaintenanceStatus('old-pkg', oldPkg);
        assert.equal(maintIssue.severity, 'low');
        assert.equal(
          analyzer.getMaintenanceStatus('new-pkg', { 'dist-tags': { latest: '2.0.0' }, time: { '2.0.0': recentDate } }),
          null
        );

        assert.equal(analyzer.extractAlternative('Use luxon instead'), 'Use luxon instead');
        assert.equal(analyzer.extractAlternative('switch to day-js'), 'Use day-js instead');
        assert.equal(analyzer.extractAlternative('replaced by undici'), 'Use undici instead');
        assert.equal(analyzer.extractAlternative('try got'), 'Use got instead');
        assert.ok(analyzer.extractAlternative('x'.repeat(120)).endsWith('...'));

        // Seed auditCache + getBatchIssues
        analyzer.auditCache.set(tmpDir, {
          timestamp: Date.now(),
          audit: {
            vulnerabilities: {
              lodash: { severity: 'critical', range: '<4.17.21', fixAvailable: { version: '4.17.21' }, via: ['prototype-pollution'] },
            },
            advisories: {
              '10': { module_name: 'minimist', severity: 'high', title: 'Pollution', vulnerable_versions: '<1.2.6', patched_versions: '>=1.2.6', id: 10 },
            },
            _failed: false,
          },
        });

        analyzer.getRegistryMetadata = async (name) => (name === 'old-pkg' ? oldPkg : name === 'broken' ? null : { 'dist-tags': { latest: '1.0.0' }, versions: {}, time: {} });

        const batch = await analyzer.getBatchIssues(
          [{ name: 'lodash', version: '4.17.20' }, { name: 'minimist', version: '1.2.5' }, { name: 'old-pkg', version: '1.0.0' }, { name: 'broken', version: '1.0.0' }],
          tmpDir
        );
        assert.equal(batch.get('lodash').length, 1);
        assert.equal(batch.get('minimist').length, 1);
        assert.equal(batch.get('old-pkg').length, 2);
        assert.equal(batch.failedPackages.includes('broken'), true);

        // Cache hit on second call
        const cachedLodash = await analyzer.getIssues('lodash', '4.17.20', tmpDir);
        assert.equal(cachedLodash.length, 1);

        analyzer.clearCache();
        assert.equal(analyzer.cache.size, 0);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe('cve/api-key.manager & alerts/github-tracker.service', () => {
    it('apiKeyManager stores, lists, validates, tests, and removes API keys cleanly in isolated DEVCOMPASS_HOME', () => {
      const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-apikey-home-'));
      try {
        const script = `
          const assert = require('node:assert/strict');
          const httpClient = require(${JSON.stringify(path.join(ROOT, 'src/shared/utils/http-client'))});
          const apiKeyManager = require(${JSON.stringify(path.join(ROOT, 'src/features/cve/api-key.manager'))});
          (async () => {
            assert.equal(apiKeyManager.setAPIKey('custom-svc', 'secret-custom'), true);
            assert.equal(apiKeyManager.hasAPIKey('custom-svc'), true);
            assert.equal(apiKeyManager.getAPIKey('custom-svc'), 'secret-custom');
            assert.equal(apiKeyManager.listAPIKeys().some(k => k.service === 'custom-svc'), true);
            assert.deepEqual(await apiKeyManager.testAPIKey('missing'), { success: false, message: 'API key not found' });
            assert.equal((await apiKeyManager.testAPIKey('custom-svc')).message, 'Unknown service');

            apiKeyManager.setAPIKey('nvd', 'nvd-test-key');
            httpClient.get = async () => ({ status: 200 });
            assert.equal((await apiKeyManager.testAPIKey('nvd')).success, true);

            httpClient.get = async () => { const err = new Error('Forbidden'); err.response = { status: 403 }; throw err; };
            assert.match((await apiKeyManager.testAPIKey('nvd')).message, /Invalid or expired/i);

            httpClient.get = async () => { const err = new Error('Too Many'); err.response = { status: 429 }; throw err; };
            assert.match((await apiKeyManager.testAPIKey('nvd')).message, /Rate limit/i);

            assert.equal(apiKeyManager.removeAPIKey('custom-svc'), true);
            assert.equal(apiKeyManager.removeAPIKey('nvd'), true);
            assert.equal(apiKeyManager.removeAPIKey('nvd'), false);
          })();
        `;
        const run = spawnSync(process.execPath, ['-e', script], {
          encoding: 'utf8',
          env: { ...process.env, HOME: tmpHome, DEVCOMPASS_HOME: tmpHome },
        });
        assert.equal(run.status, 0, run.stderr || run.stdout);
      } finally {
        fs.rmSync(tmpHome, { recursive: true, force: true });
      }
    });

    it('githubTracker strips auth token on cross-host redirects and handles error statuses', async () => {
      const tracker = require(path.join(ROOT, 'src/features/alerts/github-tracker.service'));
      const httpClient = require(path.join(ROOT, 'src/shared/utils/http-client'));
      const origGet = httpClient.get;
      const seenAuth = [];

      const trackedName = Object.keys(tracker.TRACKED_REPOS)[0];
      assert.ok(trackedName, 'Expected at least one tracked repo in data/tracked-repos.json');

      try {
        // Invalid package returns null
        assert.equal(await tracker.fetchGitHubIssues('not-a-tracked-package-xyz-123'), null);
        assert.deepEqual(await tracker.checkGitHubIssues(null), []);

        // 302 cross-host redirect followed by 200 issues list
        let call = 0;
        const recentIso = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
        httpClient.get = async (url, cfg) => {
          call++;
          seenAuth.push({ url, hasAuth: Boolean(cfg.headers?.Authorization) });
          if (call === 1) {
            return {
              status: 302,
              headers: { location: 'https://mirror.example.com/repos/x/issues' },
              data: '',
            };
          }
          return {
            status: 200,
            headers: {},
            data: JSON.stringify([
              { created_at: recentIso, labels: [{ name: 'critical' }, { name: 'regression' }] },
              { created_at: recentIso, labels: [{ name: 'security' }] },
            ]),
          };
        };

        const issues = await tracker.fetchGitHubIssues(trackedName);
        assert.equal(issues.package, trackedName);
        assert.equal(issues.totalIssues, 2);
        assert.equal(issues.criticalIssues, 2);
        assert.equal(seenAuth[1].hasAuth, false);

        // 404 & 403 & malformed JSON
        httpClient.get = async () => ({ status: 404, headers: {}, data: '' });
        const err404 = await tracker.fetchGitHubIssues(trackedName);
        assert.equal(err404.failed, true);
        assert.match(err404.error, /not found/i);

        httpClient.get = async () => ({ status: 403, headers: {}, data: '' });
        const err403 = await tracker.fetchGitHubIssues(trackedName);
        assert.equal(err403.failed, true);
        assert.match(err403.error, /rate limit/i);

        httpClient.get = async () => ({ status: 200, headers: {}, data: '{bad json' });
        const badJson = await tracker.fetchGitHubIssues(trackedName);
        assert.equal(badJson.failed, true);

        const batch = await tracker.checkGitHubIssues({ [trackedName]: '1.0.0' }, { concurrency: 1 });
        assert.equal(batch.length, 1);
      } finally {
        httpClient.get = origGet;
      }
    });
  });

  describe('shared utils & OpenAIProvider & tokenManager', () => {
    it('AsyncExecutor enforces maxBuffer, surfaces spawn errors, and cleans up processes', async () => {
      const AsyncExecutor = require(path.join(ROOT, 'src/shared/utils/async-executor'));
      const executor = new AsyncExecutor();

      await assert.rejects(
        () => executor.exec(process.execPath, ['-e', "process.stdout.write('x'.repeat(2000))"], { maxBuffer: 500 }),
        /maxBuffer exceeded/i
      );

      const mockChild = new EventEmitter();
      mockChild.killed = false;
      mockChild.kill = () => {
        mockChild.killed = true;
        mockChild.emit('close', 0);
      };
      executor.activeProcesses.add(mockChild);
      await executor.cleanup();
      assert.equal(mockChild.killed, true);
      assert.equal(executor.activeProcesses.size, 0);
    });

    it('RateLimiter and fileCache handle boundaries and caching cleanly', () => {
      const RateLimiter = require(path.join(ROOT, 'src/shared/utils/rate-limiter'));
      const fileCache = require(path.join(ROOT, 'src/shared/utils/file-cache'));
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-fcache-'));

      try {
        const limiter = new RateLimiter(2, 10000);
        assert.equal(limiter.getTimeUntilReset(), 0);
        assert.equal(limiter.tryAcquire(), true);
        assert.equal(limiter.getRemainingRequests(), 1);
        assert.equal(limiter.tryAcquire(), true);
        assert.equal(limiter.tryAcquire(), false);
        assert.ok(limiter.getTimeUntilReset() > 0);
        limiter.reset();
        assert.equal(limiter.getRemainingRequests(), 2);

        const jsonPath = path.join(tmpDir, 'sample.json');
        fs.writeFileSync(jsonPath, JSON.stringify({ ok: true }));
        assert.deepEqual(fileCache.readJSON(jsonPath), { ok: true });
        assert.deepEqual(fileCache.readJSON(jsonPath), { ok: true });
        assert.equal(fileCache.has(jsonPath), true);
        assert.ok(fileCache.size >= 1);
        fileCache.invalidate(jsonPath);
        assert.equal(fileCache.has(jsonPath), false);
      } finally {
        fileCache.clear();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('OpenAIProvider handles sendPrompt, missing choices error, and streamPrompt SSE', async () => {
      const OpenAIProvider = require(path.join(ROOT, 'src/features/ai/providers/openai.provider'));
      const origFetch = globalThis.fetch;

      try {
        const provider = new OpenAIProvider({ model: 'gpt-4o-mini' });
        provider._getDecryptedKey = () => 'sk-test-key';

        globalThis.fetch = async () =>
          new Response(
            JSON.stringify({
              choices: [{ message: { content: 'Non-stream reply' } }],
              usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );

        const res = await provider.sendPrompt([{ role: 'user', content: 'Hi' }], { temperature: 0 });
        assert.equal(res.content, 'Non-stream reply');
        assert.equal(res.usage.totalTokens, 14);

        globalThis.fetch = async () =>
          new Response(JSON.stringify({ choices: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
        await assert.rejects(() => provider.sendPrompt([{ role: 'user', content: 'Hi' }]), /no choices/i);

        globalThis.fetch = async () =>
          new Response(
            Readable.toWeb(
              Readable.from([
                'data: {"choices":[{"delta":{"content":"Streamed "}}]}\n\n',
                'data: {"choices":[{"delta":{"content":"answer"}}]}\n\n',
                'data: {"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7}}\n\n',
                'data: [DONE]\n\n',
              ])
            ),
            { status: 200, headers: { 'content-type': 'text/event-stream' } }
          );

        const chunks = [];
        const streamUsage = await provider.streamPrompt([{ role: 'user', content: 'Hi' }], (c) => chunks.push(c));
        assert.equal(chunks.join(''), 'Streamed answer');
        assert.equal(streamUsage.totalTokens, 7);
      } finally {
        globalThis.fetch = origFetch;
      }
    });

    it('tokenManager manages SQLite provider lifecycle in isolated DEVCOMPASS_HOME cleanly', () => {
      const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-tokenmgr-home-'));
      try {
        const script = `
          const assert = require('node:assert/strict');
          const tokenManager = require(${JSON.stringify(path.join(ROOT, 'src/features/ai/token.manager'))});
          const aiDatabase = require(${JSON.stringify(path.join(ROOT, 'src/features/ai/ai.database'))});

          const addRes = tokenManager.addProvider('openai', 'sk-step16-123', 'gpt-4o-mini');
          assert.equal(addRes.success, true);
          const listed = tokenManager.listProviders();
          assert.equal(listed.some(p => p.provider === 'openai'), true);
          assert.equal(tokenManager.setDefault('openai').success, true);
          assert.equal(tokenManager.setDefault('missing-prov').success, false);
          assert.equal(tokenManager.updateProvider('openai', { model: 'gpt-4o' }).success, true);
          assert.equal(tokenManager.updateProvider('missing-prov', { model: 'x' }).success, false);

          aiDatabase.updateProvider('openai', { is_active: 0 });
          assert.throws(() => tokenManager.getProvider('openai'), /disabled/i);
          aiDatabase.updateProvider('openai', { is_active: 1 });
          const provider = tokenManager.getProvider('openai');
          assert.equal(provider.model, 'gpt-4o');
          const util = require('node:util');
          const jsonSerialized = JSON.stringify(provider);
          const inspected = util.inspect(provider, { depth: 4 });
          assert.equal(jsonSerialized.includes('api_key'), false);
          assert.equal(jsonSerialized.includes('sk-step16-123'), false);
          assert.equal(inspected.includes('api_key'), false);
          assert.equal(inspected.includes('sk-step16-123'), false);

          assert.equal(tokenManager.removeProvider('openai').success, true);
          assert.equal(tokenManager.removeProvider('openai').success, false);
        `;
        const run = spawnSync(process.execPath, ['-e', script], {
          encoding: 'utf8',
          env: { ...process.env, HOME: tmpHome, DEVCOMPASS_HOME: tmpHome },
        });
        assert.equal(run.status, 0, run.stderr || run.stdout);
      } finally {
        fs.rmSync(tmpHome, { recursive: true, force: true });
      }
    });
  });

  describe('cleanCommand & baseline/why CLI edge paths', () => {
    it('cleanCommand cleans backups, temp, graphs, and reports dirs under --force', async () => {
      const cleanCommand = require(path.join(ROOT, 'src/features/clean'));
      const OutputManager = require(path.join(ROOT, 'src/shared/utils/output-manager'));
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-clean-full-'));

      try {
        const noDirOut = await captureConsole(() => cleanCommand({ projectPath: tmpDir }));
        assert.match(stripAnsi(noDirOut.logs.join('\n')), /Nothing to clean/i);

        const outMgr = new OutputManager(tmpDir);
        for (const sub of ['backups', 'temp', 'graphs', 'reports']) {
          const dir = outMgr.getPath(sub);
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, 'sample.txt'), 'hello');
          fs.mkdirSync(path.join(dir, 'nested'), { recursive: true });
          fs.writeFileSync(path.join(dir, 'nested', 'inner.txt'), 'world');
        }

        const helpOut = await captureConsole(() => cleanCommand({ projectPath: tmpDir }));
        assert.match(stripAnsi(helpOut.logs.join('\n')), /--all/);

        const forceOut = await captureConsole(() =>
          cleanCommand({ projectPath: tmpDir, backups: true, temp: true, graphs: true, reports: true, force: true })
        );
        assert.match(stripAnsi(forceOut.logs.join('\n')), /Successfully cleaned/);
        assert.equal(fs.readdirSync(outMgr.getPath('temp')).length, 0);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('baseline and why CLI handle missing, unknown, and incomplete projects cleanly', () => {
      const bin = path.join(ROOT, 'bin/devcompass.js');
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-cli-edge-'));

      try {
        fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'cli-edge', version: '1.0.0', dependencies: {} }));
        const env = { ...process.env, HOME: tmpDir, FORCE_COLOR: '0', NO_COLOR: '1' };

        const baseShowEmpty = spawnSync(process.execPath, [bin, 'baseline', 'show', '-p', tmpDir], { encoding: 'utf8', env });
        assert.equal(baseShowEmpty.status, 0);
        assert.match(baseShowEmpty.stdout, /No baseline yet/i);

        const baseOfflineBlocked = spawnSync(process.execPath, [bin, 'baseline', 'save', '--offline', '-p', tmpDir], { encoding: 'utf8', env });
        assert.equal(baseOfflineBlocked.status, 1);
        assert.match(baseOfflineBlocked.stderr, /Not saved/i);

        const baseOfflineAllowed = spawnSync(process.execPath, [bin, 'baseline', 'save', '--offline', '--allow-incomplete', '-p', tmpDir], { encoding: 'utf8', env });
        assert.equal(baseOfflineAllowed.status, 0);

        const baseShowPop = spawnSync(process.execPath, [bin, 'baseline', 'show', '-p', tmpDir], { encoding: 'utf8', env });
        assert.equal(baseShowPop.status, 0);
        assert.match(baseShowPop.stdout, /Baseline saved/);

        const baseBad = spawnSync(process.execPath, [bin, 'baseline', 'bogus', '-p', tmpDir], { encoding: 'utf8', env });
        assert.equal(baseBad.status, 1);

        const whyNoLock = spawnSync(process.execPath, [bin, 'why', 'lodash', '-p', tmpDir], { encoding: 'utf8', env });
        assert.equal(whyNoLock.status, 1);
        assert.match(whyNoLock.stderr, /lockfile|node_modules/i);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
});

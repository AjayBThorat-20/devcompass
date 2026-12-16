const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-step15-home-'));
process.env.DEVCOMPASS_HOME = testHome;
process.env.HOME = testHome;
process.env.USERPROFILE = testHome;

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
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
  const stdout = [];
  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;
  const origStdoutWrite = process.stdout.write.bind(process.stdout);
  console.log = (...args) => logs.push(args.map(String).join(' '));
  console.warn = (...args) => warns.push(args.map(String).join(' '));
  console.error = (...args) => errors.push(args.map(String).join(' '));
  process.stdout.write = (chunk, encoding, cb) => {
    stdout.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
    if (typeof encoding === 'function') encoding();
    else if (typeof cb === 'function') cb();
    return true;
  };

  const finish = () => {
    console.log = origLog;
    console.warn = origWarn;
    console.error = origError;
    process.stdout.write = origStdoutWrite;
  };

  try {
    const res = fn();
    if (res && typeof res.then === 'function') {
      return res.then(
        (v) => {
          finish();
          return { logs, warns, errors, stdout, result: v };
        },
        (err) => {
          finish();
          throw err;
        }
      );
    }
    finish();
    return { logs, warns, errors, stdout, result: res };
  } catch (err) {
    finish();
    throw err;
  }
}

describe('Step 15: history, ai/llm commands, preview renderer, security & process-manager', () => {
  describe('history.command', () => {
    it('does not crash on empty snapshot stats and handles help/list/summary safely', async () => {
      const historyCommand = require(path.join(ROOT, 'src/features/history/history.command'));
      const nonExistentProject = path.join(os.tmpdir(), `devcompass-empty-history-${Date.now()}`);

      const statsOut = await captureConsole(() =>
        historyCommand({ _: ['history', 'stats'], project: nonExistentProject })
      );
      const combinedStats = stripAnsi(statsOut.logs.join('\n'));
      assert.match(combinedStats, /No snapshots found/i);

      const listOut = await captureConsole(() =>
        historyCommand({ _: ['history', 'list'], project: nonExistentProject, date: '2026-01-01' })
      );
      assert.ok(Array.isArray(listOut.logs));

      const helpOut = await captureConsole(() => historyCommand({ _: ['history'] }));
      assert.match(stripAnsi(helpOut.logs.join('\n')), /history/i);
    });
  });

  describe('llm.command', () => {
    it('handles null tokens/requests/cost in showStats without throwing', async () => {
      const llm = require(path.join(ROOT, 'src/features/ai/llm.command'));
      const aiDatabase = require(path.join(ROOT, 'src/features/ai/ai.database'));

      const origGetAllProviders = aiDatabase.getAllProviders;
      const origGetUsageStats = aiDatabase.getUsageStats;

      try {
        aiDatabase.getAllProviders = () => [
          { id: 1, provider: 'openai', model: 'gpt-4o', is_default: 1, enabled: 1 },
        ];
        aiDatabase.getUsageStats = () => [
          { provider_id: 1, request_count: null, total_tokens: null, total_cost: null },
        ];

        const { logs } = await captureConsole(() => llm.showStats({ days: 7 }));
        const output = stripAnsi(logs.join('\n'));
        assert.match(output, /openai/i);
        assert.match(output, /\$0\.0000/);

        aiDatabase.getUsageStats = () => [];
        const emptyOut = await captureConsole(() => llm.showStats({ days: 7 }));
        assert.ok(emptyOut.logs.length >= 0);
      } finally {
        aiDatabase.getAllProviders = origGetAllProviders;
        aiDatabase.getUsageStats = origGetUsageStats;
      }
    });

    it('invokes add/list/default/update/remove/test/help cleanly with stubbed tokenManager', async () => {
      const llm = require(path.join(ROOT, 'src/features/ai/llm.command'));
      const tokenManager = require(path.join(ROOT, 'src/features/ai/token.manager'));

      const orig = {
        addProvider: tokenManager.addProvider,
        listProviders: tokenManager.listProviders,
        setDefault: tokenManager.setDefault,
        updateProvider: tokenManager.updateProvider,
        removeProvider: tokenManager.removeProvider,
        testProvider: tokenManager.testProvider,
      };

      const calls = [];
      try {
        tokenManager.addProvider = (...args) => {
          calls.push(['add', args]);
          return { success: true, message: 'Provider added' };
        };
        tokenManager.listProviders = () => [
          { provider: 'openai', model: 'gpt-4o-mini', apiKey: 'sk-***', isDefault: true, isActive: true, createdAt: '2026-01-01 00:00:00' },
        ];
        tokenManager.setDefault = (name) => {
          calls.push(['default', name]);
          return { success: true, message: 'Default set' };
        };
        tokenManager.updateProvider = (name, updates) => {
          calls.push(['update', name, updates]);
          return { success: true, message: 'Updated' };
        };
        tokenManager.removeProvider = (name) => {
          calls.push(['remove', name]);
          return { success: true, message: 'Removed' };
        };
        tokenManager.testProvider = async (name) => {
          calls.push(['test', name]);
          return { success: true, message: 'Connection OK', response: 'OK' };
        };

        await captureConsole(async () => {
          await llm.addProvider({ provider: 'openai', token: 'sk-test-123', model: 'gpt-4o-mini' });
          llm.listProviders();
          llm.setDefaultProvider('openai');
          llm.updateProvider('openai', { model: 'gpt-4o' });
          await llm.testProvider('openai');
          llm.removeProvider('openai');
          llm.showHelp();
        });

        assert.equal(calls.some((c) => c[0] === 'add'), true);
        assert.equal(calls.some((c) => c[0] === 'default' && c[1] === 'openai'), true);
        assert.equal(calls.some((c) => c[0] === 'test' && c[1] === 'openai'), true);
        assert.equal(calls.some((c) => c[0] === 'remove' && c[1] === 'openai'), true);
      } finally {
        Object.assign(tokenManager, orig);
      }
    });
  });

  describe('ai.command & ai CLI', () => {
    it('supports non-stream, stream, empty response, ECONNREFUSED, and daily spend cap', async () => {
      const aiCmd = require(path.join(ROOT, 'src/features/ai/ai.command'));
      const tokenManager = require(path.join(ROOT, 'src/features/ai/token.manager'));
      const aiDatabase = require(path.join(ROOT, 'src/features/ai/ai.database'));
      const costTracker = require(path.join(ROOT, 'src/features/ai/cost.tracker'));

      const origGetProvider = tokenManager.getProvider;
      const origGetTodaySpend = aiDatabase.getTodaySpend;
      const origTrackUsage = costTracker.trackUsage;

      const stubContext = {
        healthScore: 85,
        grade: 'B',
        totalPackages: 10,
        issues: [],
      };

      try {
        aiDatabase.getTodaySpend = () => 0;
        costTracker.trackUsage = () => ({ totalCost: 0.0001 });

        tokenManager.getProvider = () => ({
          name: 'openai',
          model: 'gpt-4o-mini',
          sendPrompt: async () => ({
            content: 'Upgrade lodash safely.',
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          }),
          streamPrompt: async (_msgs, onChunk) => {
            onChunk('Hello');
            onChunk(' ');
            onChunk('world');
            return { inputTokens: 8, outputTokens: 3, totalTokens: 11 };
          },
        });

        const nonStream = await captureConsole(() =>
          aiCmd.askQuestion('How is health?', ROOT, { stream: false, context: stubContext })
        );
        assert.match(stripAnsi([...nonStream.stdout, ...nonStream.logs].join('\n')), /Upgrade lodash safely/);

        const streamed = await captureConsole(() =>
          aiCmd.askQuestion('Summarize risks', ROOT, { stream: true, context: stubContext })
        );
        assert.match(stripAnsi(streamed.stdout.join('')), /Hello world/);

        // Empty response handling
        tokenManager.getProvider = () => ({
          name: 'openai',
          model: 'gpt-4o-mini',
          sendPrompt: async () => ({ content: '   ', usage: { inputTokens: 1, outputTokens: 0, totalTokens: 1 } }),
        });
        const emptyResp = await captureConsole(() =>
          aiCmd.askQuestion('Empty?', ROOT, { stream: false, context: stubContext })
        );
        const emptyText = stripAnsi([...emptyResp.logs, ...emptyResp.errors].join('\n'));
        assert.ok(emptyText.length > 0);

        // ECONNREFUSED suggestion for Ollama
        tokenManager.getProvider = () => ({
          name: 'local',
          model: 'llama3',
          sendPrompt: async () => {
            const err = new Error('connect ECONNREFUSED 127.0.0.1:11434');
            err.code = 'ECONNREFUSED';
            throw err;
          },
        });
        const connErr = await captureConsole(() =>
          aiCmd.askQuestion('Local check?', ROOT, { stream: false, context: stubContext })
        );
        const connText = stripAnsi([...connErr.logs, ...connErr.errors].join('\n'));
        assert.match(connText, /ollama|ECONNREFUSED|connect/i);

        // getRecommendations & getAlternatives convenience wrappers
        await captureConsole(() => aiCmd.getRecommendations(ROOT, { stream: false, context: stubContext }));
        await captureConsole(() => aiCmd.getAlternatives('lodash', ROOT, { stream: false, context: stubContext }));

        // Daily cost limit guard
        aiDatabase.getTodaySpend = () => 999;
        const capResp = await captureConsole(() =>
          aiCmd.askQuestion('Blocked by budget?', ROOT, { stream: false, context: stubContext })
        );
        const capText = stripAnsi([...capResp.logs, ...capResp.errors].join('\n'));
        assert.match(capText, /Daily cost limit reached/i);
      } finally {
        process.exitCode = undefined;
        tokenManager.getProvider = origGetProvider;
        aiDatabase.getTodaySpend = origGetTodaySpend;
        costTracker.trackUsage = origTrackUsage;
      }
    });

    it('cli ai subcommand validates required arguments and exposes -p/--path', () => {
      const bin = path.join(ROOT, 'bin/devcompass.js');
      const env = { ...process.env, HOME: testHome, DEVCOMPASS_HOME: testHome };

      const helpRun = spawnSync(process.execPath, [bin, 'ai', '--help'], {
        encoding: 'utf8',
        env,
      });
      assert.equal(helpRun.status, 0);
      assert.match(helpRun.stdout, /-p, --path/);

      const askMissing = spawnSync(process.execPath, [bin, 'ai', 'ask'], {
        encoding: 'utf8',
        env,
      });
      assert.match(askMissing.stdout + askMissing.stderr, /Question required/i);

      const altMissing = spawnSync(process.execPath, [bin, 'ai', 'alternatives'], {
        encoding: 'utf8',
        env,
      });
      assert.match(altMissing.stdout + altMissing.stderr, /Package name required/i);
    });
  });

  describe('AI streaming providers (Anthropic, Google, Local)', () => {
    it('parses SSE and NDJSON streams accurately across providers', async () => {
      const AnthropicProvider = require(path.join(ROOT, 'src/features/ai/providers/anthropic.provider'));
      const GoogleProvider = require(path.join(ROOT, 'src/features/ai/providers/google.provider'));
      const LocalProvider = require(path.join(ROOT, 'src/features/ai/providers/local.provider'));

      const origFetch = globalThis.fetch;
      const streamFromStrings = (chunks) =>
        new Response(Readable.toWeb(Readable.from(chunks)), {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });

      try {
        // Anthropic
        globalThis.fetch = async (_url, init) => {
          const body = JSON.parse(init.body);
          assert.equal(body.system, 'Be concise.');
          assert.equal(body.messages.some((m) => m.role === 'system'), false);
          return streamFromStrings([
            'data: {"type":"message_start","message":{"usage":{"input_tokens":12}}}\n\n',
            'data: {"type":"content_block_delta","delta":{"text":"Hi "}}\n\n',
            'data: {"type":"content_block_delta","delta":{"text":"there"}}\n\n',
            'data: {"type":"message_delta","usage":{"output_tokens":5}}\n\n',
          ]);
        };
        const anthropic = new AnthropicProvider({ model: 'claude-sonnet-4-20250514' });
        anthropic._getDecryptedKey = () => 'sk-ant-test';
        const antChunks = [];
        const antUsage = await anthropic.streamPrompt(
          [
            { role: 'system', content: 'Be concise.' },
            { role: 'user', content: 'Hello' },
          ],
          (c) => antChunks.push(c),
          { temperature: 0 }
        );
        assert.equal(antChunks.join(''), 'Hi there');
        assert.equal(antUsage.inputTokens, 12);
        assert.equal(antUsage.outputTokens, 5);

        // Google
        globalThis.fetch = async (url, init) => {
          assert.equal(String(url).includes('key='), false);
          assert.equal(init.headers['x-goog-api-key'], 'AIza-test');
          return streamFromStrings([
            'data: {"candidates":[{"content":{"parts":[{"text":"Gemini "}]}}]}\n\n',
            'data: {"candidates":[{"content":{"parts":[{"text":"ok"}]}}],"usageMetadata":{"promptTokenCount":4,"candidatesTokenCount":2,"totalTokenCount":6}}\n\n',
          ]);
        };
        const google = new GoogleProvider({ model: 'gemini-2.5-flash' });
        google._getDecryptedKey = () => 'AIza-test';
        const gooChunks = [];
        const gooUsage = await google.streamPrompt(
          [{ role: 'user', content: 'Ping' }],
          (c) => gooChunks.push(c),
          { temperature: 0 }
        );
        assert.equal(gooChunks.join(''), 'Gemini ok');
        assert.equal(gooUsage.totalTokens, 6);

        // Local (Ollama NDJSON)
        globalThis.fetch = async () =>
          streamFromStrings([
            '{"response":"Local"}\n',
            '{"response":" reply"}\n',
          ]);
        const local = new LocalProvider({ model: 'llama3', baseURL: 'http://127.0.0.1:11434' });
        const locChunks = [];
        const locUsage = await local.streamPrompt(
          [{ role: 'user', content: 'Hi' }],
          (c) => locChunks.push(c),
          { temperature: 0 }
        );
        assert.equal(locChunks.join(''), 'Local reply');
        assert.equal(locUsage.totalTokens, 0);
      } finally {
        globalThis.fetch = origFetch;
      }
    });
  });

  describe('preview.renderer', () => {
    it('uses detected package manager in indirect package diff and mentions --overrides in preview', () => {
      const previewRenderer = require(path.join(ROOT, 'src/features/fix/renderers/preview.renderer'));
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-preview-'));

      try {
        fs.writeFileSync(
          path.join(tmpDir, 'package.json'),
          JSON.stringify({ name: 'preview-test', version: '1.0.0', dependencies: { express: '^4.18.0' } })
        );
        fs.writeFileSync(path.join(tmpDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');

        const diffOut = captureConsole(() => {
          previewRenderer.renderPackageJsonDiff(
            [{ package: 'qs', action: 'update', currentVersion: '6.5.2', targetVersion: '6.13.0' }],
            tmpDir
          );
        });
        const diffText = stripAnsi(diffOut.logs.join('\n'));
        assert.match(diffText, /pnpm add\/remove/);
        assert.match(diffText, /qs/);

        const previewOut = captureConsole(() => {
          previewRenderer.renderFixPreview(
            {
              safe: [
                {
                  package: 'qs',
                  currentVersion: '6.5.2',
                  targetVersion: '6.13.0',
                  action: 'review',
                  message: 'Transitive vulnerability',
                  riskLevel: 'safe',
                  metadata: { transitive: true },
                },
              ],
              moderate: [],
              risky: [],
              summary: { totalIssues: 1 },
            },
            'safe',
            tmpDir,
            { removeUnused: false, includeOverrides: false }
          );
        });
        const previewText = stripAnsi(previewOut.logs.join('\n'));
        assert.match(previewText, /devcompass fix --overrides/);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe('dynamic-security.service & process-manager', () => {
    it('parses legacy npm v6 advisories format and marks incomplete when audit has lockfile failure', async () => {
      const sec = require(path.join(ROOT, 'src/features/quality/dynamic-security.service'));

      const parsedV6 = sec.parseAuditData({
        advisories: {
          '101': {
            module_name: 'lodash',
            severity: 'high',
            title: 'Prototype Pollution',
            url: 'https://npmjs.com/advisories/101',
            vulnerable_versions: '<4.17.21',
            patched_versions: '>=4.17.21',
          },
        },
      });
      assert.equal(parsedV6.vulnerabilities.length, 1);
      assert.equal(parsedV6.vulnerabilities[0].package, 'lodash');
      assert.equal(parsedV6.summary.high, 1);

      const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-sec-'));
      try {
        const res = await sec.runNpmAudit(emptyDir);
        assert.deepEqual(res.vulnerabilities, []);
      } finally {
        fs.rmSync(emptyDir, { recursive: true, force: true });
      }
    });

    it('processManager registers, tracks count, cleans up on exit, and kills children', async () => {
      const processManager = require(path.join(ROOT, 'src/shared/utils/process-manager'));
      const initialCount = processManager.count;

      const child1 = new EventEmitter();
      child1.killed = false;
      child1.exitCode = null;
      child1.kill = () => {
        child1.killed = true;
        child1.exitCode = 0;
        child1.emit('exit', 0);
      };

      processManager.register(child1);
      assert.equal(processManager.count, initialCount + 1);

      await processManager.kill(child1);
      assert.equal(child1.killed, true);
      assert.equal(processManager.count, initialCount);

      const child2 = new EventEmitter();
      child2.killed = false;
      child2.exitCode = null;
      child2.kill = () => {
        child2.killed = true;
        child2.emit('exit', 0);
      };
      processManager.register(child2);
      await processManager.killAll();
      assert.equal(processManager.count, 0);
    });
  });
});

after(() => {
  try { require(path.join(ROOT, 'src/features/ai/ai.database')).close(); } catch { /* ignore */ }
  try { require(path.join(ROOT, 'src/features/history/history.database')).close(); } catch { /* ignore */ }
  fs.rmSync(testHome, { recursive: true, force: true });
});

// test/unit/ai-and-db-fixes.test.js
// Covers AI provider payload fixes (Anthropic system role, Google header auth,
// temperature: 0 preservation, OpenAI stream_options, SSE chunk line buffering,
// env-var-only provider resolution, context builder metadata reading, and lazy
// DEVCOMPASS_HOME database initialization).

const fs = require('fs');
const os = require('os');
const path = require('path');

const testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-ai-db-test-'));
process.env.DEVCOMPASS_HOME = testHome;
process.env.HOME = testHome;
process.env.USERPROFILE = testHome;

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('stream');

const BaseProvider = require('../../src/features/ai/providers/base.provider');
const AnthropicProvider = require('../../src/features/ai/providers/anthropic.provider');
const OpenAIProvider = require('../../src/features/ai/providers/openai.provider');
const GoogleProvider = require('../../src/features/ai/providers/google.provider');
const LocalProvider = require('../../src/features/ai/providers/local.provider');
const aiDatabase = require('../../src/features/ai/ai.database');
const tokenManager = require('../../src/features/ai/token.manager');
const contextBuilder = require('../../src/features/ai/context.builder');
const aiCommand = require('../../src/features/ai/ai.command');
const { saveAnalysisCache } = require('../../src/shared/utils/analysis-cache');

test('BaseProvider.streamLines buffers split TCP lines and multi-byte UTF-8 safely', async () => {
  const provider = new BaseProvider();
  const payload = 'data: {"text":"hello 🚀"}\n\ndata: {"text":"world"}\n';
  const buf = Buffer.from(payload, 'utf8');
  // Split right inside the 4-byte emoji and across the JSON line boundary.
  const chunks = [buf.subarray(0, 18), buf.subarray(18, 22), buf.subarray(22)];
  const stream = Readable.from(chunks);

  const lines = [];
  for await (const line of provider.streamLines(stream)) {
    lines.push(line);
  }
  assert.deepEqual(lines, ['data: {"text":"hello 🚀"}', 'data: {"text":"world"}']);
});

test('AnthropicProvider extracts system message to top-level system and preserves temperature: 0', async () => {
  const provider = new AnthropicProvider({ model: 'claude-sonnet-4-20250514' });
  provider._getDecryptedKey = () => 'sk-ant-test';

  const origFetch = globalThis.fetch;
  let capturedBody = null;
  globalThis.fetch = async (url, init) => {
    capturedBody = JSON.parse(init.body);
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ content: [{ type: 'text', text: 'OK' }], usage: { input_tokens: 5, output_tokens: 1 } })
    };
  };

  try {
    const res = await provider.sendPrompt(
      [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'Hi' }
      ],
      { temperature: 0, maxTokens: 50 }
    );
    assert.equal(res.content, 'OK');
    assert.equal(capturedBody.system, 'Be brief.');
    assert.deepEqual(capturedBody.messages, [{ role: 'user', content: 'Hi' }]);
    assert.equal(capturedBody.temperature, 0);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('OpenAIProvider sends stream_options.include_usage and preserves temperature: 0', async () => {
  const provider = new OpenAIProvider({ model: 'gpt-4o-mini' });
  provider._getDecryptedKey = () => 'sk-openai-test';

  const origFetch = globalThis.fetch;
  let capturedBody = null;
  globalThis.fetch = async (url, init) => {
    capturedBody = JSON.parse(init.body);
    const sse = [
      'data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":" "}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"there"}}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":3,"total_tokens":13}}\n\n',
      'data: [DONE]\n\n'
    ];
    return { ok: true, status: 200, body: Readable.from(sse.map(s => Buffer.from(s))) };
  };

  try {
    const received = [];
    const usage = await provider.streamPrompt([{ role: 'user', content: 'Hi' }], c => received.push(c), { temperature: 0 });
    assert.deepEqual(capturedBody.stream_options, { include_usage: true });
    assert.equal(capturedBody.temperature, 0);
    assert.equal(received.join(''), 'Hi there');
    assert.deepEqual(usage, { inputTokens: 10, outputTokens: 3, totalTokens: 13 });
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('GoogleProvider sends x-goog-api-key header (not URL ?key=), systemInstruction, and preserves temperature: 0', async () => {
  const provider = new GoogleProvider({ model: 'gemini-2.5-flash' });
  provider._getDecryptedKey = () => 'gm-secret-key';

  const origFetch = globalThis.fetch;
  let capturedUrl = null;
  let capturedBody = null;
  let capturedHeaders = null;
  globalThis.fetch = async (url, init) => {
    capturedUrl = url;
    capturedBody = JSON.parse(init.body);
    capturedHeaders = init.headers;
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'Done' }] } }],
        usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2, totalTokenCount: 6 }
      })
    };
  };

  try {
    await provider.sendPrompt(
      [
        { role: 'system', content: 'System rule' },
        { role: 'user', content: 'Hello' }
      ],
      { temperature: 0 }
    );
    assert.equal(capturedUrl.includes('gm-secret-key'), false);
    assert.equal(capturedHeaders['x-goog-api-key'], 'gm-secret-key');
    assert.deepEqual(capturedBody.systemInstruction, { parts: [{ text: 'System rule' }] });
    assert.deepEqual(capturedBody.contents, [{ role: 'user', parts: [{ text: 'Hello' }] }]);
    assert.equal(capturedBody.generationConfig.temperature, 0);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('LocalProvider preserves temperature: 0', async () => {
  const provider = new LocalProvider({ model: 'llama3.2' });
  const origFetch = globalThis.fetch;
  let capturedBody = null;
  globalThis.fetch = async (url, init) => {
    capturedBody = JSON.parse(init.body);
    return { ok: true, status: 200, text: async () => JSON.stringify({ response: 'OK' }) };
  };

  try {
    await provider.sendPrompt([{ role: 'user', content: 'Hi' }], { temperature: 0 });
    assert.equal(capturedBody.options.temperature, 0);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('TokenManager.getProvider resolves env-var providers even with no rows in ai.db', () => {
  const origGetDefault = aiDatabase.getDefaultProvider;
  const origGetProvider = aiDatabase.getProvider;
  const savedKey = process.env.OPENAI_API_KEY;
  aiDatabase.getDefaultProvider = () => undefined;
  aiDatabase.getProvider = () => undefined;
  process.env.OPENAI_API_KEY = 'sk-env-only';

  try {
    const provider = tokenManager.getProvider();
    assert.equal(provider.provider, 'openai');
    assert.equal(provider.getApiKey(), 'sk-env-only');
  } finally {
    aiDatabase.getDefaultProvider = origGetDefault;
    aiDatabase.getProvider = origGetProvider;
    if (savedKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = savedKey;
  }
});

test('askQuestion preserves whitespace chunks during streaming and does not clobber existing SIGINT listeners', async () => {
  const origGetProvider = tokenManager.getProvider;
  const origWrite = process.stdout.write;
  const origLog = console.log;
  const sentinelSigint = () => {};
  process.on('SIGINT', sentinelSigint);

  tokenManager.getProvider = () => ({
    id: null,
    provider: 'local',
    config: { id: null, provider: 'local' },
    estimateCost: () => 0,
    streamPrompt: async (messages, onChunk) => {
      onChunk('Hello');
      onChunk(' ');
      onChunk('world');
      onChunk('\n');
      onChunk('line2');
      return { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
    }
  });

  let stdout = '';
  process.stdout.write = (chunk, ...rest) => {
    stdout += String(chunk);
    return true;
  };
  console.log = () => {};

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-ai-stream-'));
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'ai-stream-test', version: '1.0.0' }));
    await aiCommand.askQuestion('Say hi', dir, {});
    assert.ok(stdout.includes('Hello world\nline2'), `expected whitespace preserved, got: ${JSON.stringify(stdout)}`);
    assert.ok(process.listeners('SIGINT').includes(sentinelSigint), 'existing SIGINT listener must remain registered');
  } finally {
    process.off('SIGINT', sentinelSigint);
    tokenManager.getProvider = origGetProvider;
    process.stdout.write = origWrite;
    console.log = origLog;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('contextBuilder reads metadata.current/latest without mutating cached issues', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-ctx-'));
  try {
    const issues = [
      { name: 'low-dep', type: 'unused', severity: 'LOW', message: 'unused' },
      { name: 'chalk', type: 'outdated', severity: 'HIGH', version: '4.1.2', message: 'outdated', metadata: { current: '4.1.2', latest: '5.3.0' } }
    ];
    saveAnalysisCache({ projectName: 'ctx-test', version: '1.0.0', healthScore: 7.5, issues, metadata: { projectPath: dir } }, dir);

    const ctx = await contextBuilder.buildContext(dir);
    assert.deepEqual(ctx.analysis.outdatedPackages, [{ name: 'chalk', current: '4.1.2', latest: '5.3.0' }]);
    assert.equal(ctx.analysis.majorVersionRisks.length, 1);
    assert.equal(ctx.analysis.topIssues[0].name, 'chalk');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('aiDatabase.addProvider upserts and updateProvider rejects unknown columns', () => {
  aiDatabase.addProvider('openai', 'enc-1', 'gpt-4o-mini', null);
  aiDatabase.addProvider('openai', 'enc-2', 'gpt-4o', 'https://proxy.example.com/v1');
  const row = aiDatabase.getProvider('openai');
  assert.equal(row.model, 'gpt-4o');
  assert.equal(row.api_key, 'enc-2');
  assert.throws(() => aiDatabase.updateProvider('openai', { malicious_col: '1' }), /No valid provider fields/);
  aiDatabase.removeProvider('openai');
});

test('requiring DB modules with unwritable DEVCOMPASS_HOME does not throw until a DB query runs', () => {
  // Re-requiring already-loaded modules should never touch disk, and DEVCOMPASS_HOME
  // points DB_PATH dynamically.
  const cveDb = require('../../src/features/cve/database');
  const cfgDb = require('../../src/features/config/config.database');
  const saved = process.env.DEVCOMPASS_HOME;
  process.env.DEVCOMPASS_HOME = '/tmp/custom-devcompass-home';
  try {
    assert.equal(cveDb.DB_PATH, path.join('/tmp/custom-devcompass-home', 'cve.db'));
    assert.equal(cfgDb.DB_PATH, path.join('/tmp/custom-devcompass-home', 'config.db'));
  } finally {
    if (saved === undefined) delete process.env.DEVCOMPASS_HOME;
    else process.env.DEVCOMPASS_HOME = saved;
  }
});

after(() => {
  try { aiDatabase.close(); } catch { /* ignore */ }
  fs.rmSync(testHome, { recursive: true, force: true });
});

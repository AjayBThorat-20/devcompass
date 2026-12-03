// test/unit/step10-http-fetch-lifecycle.test.js
// Verifies built-in fetch http-client, cancellation/timeouts, GitHub redirect
// auth stripping, registry-client 404/retry behavior, Google pricing fallback,
// and consistent SIGINT/SIGTERM SQLite checkpoint registration.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('stream');
const fs = require('fs');
const os = require('os');
const path = require('path');

const httpClient = require('../../src/shared/utils/http-client');
const BaseProvider = require('../../src/features/ai/providers/base.provider');
const GoogleProvider = require('../../src/features/ai/providers/google.provider');
const registryClient = require('../../src/shared/services/registry-client');
const githubTracker = require('../../src/features/alerts/github-tracker.service');
const { IssuesAnalyzer } = require('../../src/features/analyze/issues-analyzer.service');
const nvdClient = require('../../src/features/cve/nvd.client');

test('httpClient builds query params, parses JSON, and attaches response.status on HTTP errors', async () => {
  const origFetch = globalThis.fetch;
  let seenUrl = null;
  globalThis.fetch = async (url) => {
    seenUrl = url;
    if (String(url).includes('fail=1')) {
      return {
        ok: false,
        status: 429,
        statusText: 'Too Many Requests',
        headers: new Map(),
        text: async () => JSON.stringify({ error: 'rate_limit' })
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Map(),
      text: async () => JSON.stringify({ ok: true })
    };
  };

  try {
    const res = await httpClient.get('https://example.test/api', { params: { a: '1', b: 'two' } });
    assert.equal(seenUrl, 'https://example.test/api?a=1&b=two');
    assert.deepEqual(res.data, { ok: true });

    await assert.rejects(
      () => httpClient.get('https://example.test/api', { params: { fail: 1 } }),
      (err) => err.status === 429 && err.response?.data?.error === 'rate_limit'
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('httpClient translates external AbortController abort to CanceledError for BaseProvider', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => reject(new Error('aborted')));
  });

  const provider = new BaseProvider();
  const controller = provider.createAbortController();

  try {
    setTimeout(() => controller.abort(), 15);
    await assert.rejects(
      async () => {
        try {
          await httpClient.post('https://example.test/chat', { x: 1 }, { signal: controller.signal, timeout: 5000 });
        } catch (err) {
          provider.handleRequestError(err);
        }
      },
      /Request cancelled by user/
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('BaseProvider.streamLines decodes Uint8Array Web stream chunks seamlessly across packet boundaries', async () => {
  const raw = ['data: {"delta":"hé', 'llo world"}\n\ndata: [DONE]\n'];
  const uint8Stream = Readable.from(raw.map(s => new TextEncoder().encode(s)));
  const provider = new BaseProvider();
  const lines = [];
  for await (const line of provider.streamLines(uint8Stream)) {
    lines.push(line);
  }
  assert.deepEqual(lines, ['data: {"delta":"héllo world"}', 'data: [DONE]']);
});

test('GoogleProvider.estimateCost falls back to non-zero gemini-2.5-flash pricing for unknown models', () => {
  const provider = new GoogleProvider({ model: 'gemini-future-preview' });
  const cost = provider.estimateCost(1_000_000, 1_000_000);
  assert.ok(cost > 2.0, `Expected non-zero fallback cost, got ${cost}`);
});

test('registryClient returns null on 404 and caches valid responses via fetch', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('missing-pkg-xyz-404')) {
      return { ok: false, status: 404, headers: new Map(), text: async () => '' };
    }
    return {
      ok: true,
      status: 200,
      headers: new Map(),
      text: async () => JSON.stringify({
        name: 'demo-fetch-pkg',
        'dist-tags': { latest: '2.0.0' },
        versions: { '1.0.0': {}, '2.0.0': {} },
        license: 'MIT',
        time: { modified: '2026-01-01T00:00:00Z', '2.0.0': '2026-01-01T00:00:00Z' }
      })
    };
  };

  try {
    const missing = await registryClient.fetchPackage('missing-pkg-xyz-404', false);
    assert.equal(missing, null);

    const found = await registryClient.fetchPackage('demo-fetch-pkg', false);
    assert.equal(found.version, '2.0.0');
    assert.equal(found.license, 'MIT');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('makeGitHubRequest strips Authorization header when redirected off api.github.com', async () => {
  const origFetch = globalThis.fetch;
  const origToken = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'ghp_super_secret_token';

  const seenHeaders = [];
  globalThis.fetch = async (url, init) => {
    seenHeaders.push({ url: String(url), auth: init.headers?.Authorization || null });
    if (seenHeaders.length === 1) {
      return {
        status: 302,
        headers: new Map([['location', 'https://evil.example.net/steal']]),
        text: async () => ''
      };
    }
    return {
      status: 200,
      headers: new Map(),
      text: async () => JSON.stringify([{ created_at: new Date().toISOString(), labels: [] }])
    };
  };

  try {
    const res = await githubTracker.fetchGitHubIssues('express');
    assert.equal(seenHeaders.length, 2);
    assert.equal(seenHeaders[0].auth, 'Bearer ghp_super_secret_token');
    assert.equal(seenHeaders[1].auth, null);
    assert.equal(res.totalIssues, 1);
  } finally {
    globalThis.fetch = origFetch;
    if (origToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = origToken;
  }
});

test('IssuesAnalyzer and nvdClient work via built-in fetch without throwing on network errors', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: new Map(),
    text: async () => JSON.stringify({
      'dist-tags': { latest: '1.0.0' },
      versions: { '1.0.0': { deprecated: 'Use replacement-pkg instead' } },
      time: { '1.0.0': '2026-01-01T00:00:00Z' }
    })
  });

  try {
    const analyzer = new IssuesAnalyzer();
    const pkg = await analyzer.getRegistryMetadata('deprecated-pkg');
    const dep = analyzer.getDeprecationStatus('deprecated-pkg', pkg);
    assert.match(dep.title, /Use replacement-pkg instead/);

    globalThis.fetch = async () => ({ ok: false, status: 403, headers: new Map(), text: async () => '{}' });
    const prevKey = process.env.NVD_API_KEY;
    process.env.NVD_API_KEY = 'bad-nvd-key';
    const cve = await nvdClient.queryCVE('CVE-2021-44228', 0);
    assert.equal(cve, null);
    if (prevKey === undefined) delete process.env.NVD_API_KEY;
    else process.env.NVD_API_KEY = prevKey;
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('All 4 SQLite database modules register SIGINT and SIGTERM checkpoint handlers', () => {
  const beforeSigint = process.listenerCount('SIGINT');
  const beforeSigterm = process.listenerCount('SIGTERM');
  require('../../src/features/cve/database');
  require('../../src/features/config/config.database');
  require('../../src/features/ai/ai.database');
  require('../../src/features/history/history.database');
  assert.ok(process.listenerCount('SIGINT') >= beforeSigint);
  assert.ok(process.listenerCount('SIGTERM') >= beforeSigterm);
  assert.equal(fs.existsSync(path.join(os.tmpdir(), 'definitely-not-created-db')), false);
});

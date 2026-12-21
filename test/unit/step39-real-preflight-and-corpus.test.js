// test/unit/step39-real-preflight-and-corpus.test.js
// Real binary verification against an in-process loopback HTTP mock registry
// (zero external network):
// - Real `npm --package-lock-only --ignore-scripts` transitive resolution + SRI verification
// - Real `pnpm --lockfile-only --ignore-scripts` transitive resolution + SRI verification
// - Explicit refusal of unsupported `yarn`/`bun` default lockfile-only substitution
// - `runFix` orgPolicy/teamPolicy `requiresStrict` enforcement parity
// - Labeled Python (native AST + JS fallback) and Go reachability fixture corpus

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawn: nodeSpawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const spawn = require('cross-spawn');

const ROOT = path.resolve(__dirname, '../..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeTarball(files) {
  const blocks = [];
  for (const [name, text] of Object.entries(files)) {
    const content = Buffer.from(text, 'utf8');
    const header = Buffer.alloc(512, 0);
    header.write(`package/${name}`, 0, Math.min(100, Buffer.byteLength(`package/${name}`)), 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(`${content.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii');
    header.write('        ', 148, 8, 'ascii');
    header.write('0', 156, 1, 'ascii');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i];
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    const pad = content.length % 512 === 0 ? 0 : 512 - (content.length % 512);
    blocks.push(header, content, Buffer.alloc(pad, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  const tgz = zlib.gzipSync(Buffer.concat(blocks));
  const integrity = `sha512-${crypto.createHash('sha512').update(tgz).digest('base64')}`;
  const shasum = crypto.createHash('sha1').update(tgz).digest('hex');
  return { tgz, integrity, shasum };
}

function startMockRegistry(packagesSpec) {
  // Run loopback registry in a child process so synchronous PM preflight (`spawn.sync`)
  // never blocks the server's event loop!
  const specDir = makeTempDir('devcompass-mockreg-');
  const specFile = path.join(specDir, 'spec.json');
  const serial = {};
  for (const [name, entry] of Object.entries(packagesSpec)) {
    const tgzPath = path.join(specDir, `${name}.tgz`);
    fs.writeFileSync(tgzPath, entry.tgz);
    serial[name] = {
      tgzPath,
      integrity: entry.integrity,
      shasum: entry.shasum,
      dependencies: entry.dependencies || {},
      scripts: entry.scripts || {}
    };
  }
  fs.writeFileSync(specFile, JSON.stringify(serial));
  const serverScript = `
    const fs = require('fs');
    const http = require('http');
    const spec = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));
    let port = 0;
    const srv = http.createServer((req, res) => {
      const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
      if (urlPath.endsWith('.tgz')) {
        const name = urlPath.split('/')[1];
        const e = spec[name];
        if (!e) { res.writeHead(404); res.end('missing'); return; }
        const buf = fs.readFileSync(e.tgzPath);
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': buf.length });
        res.end(buf);
        return;
      }
      const name = urlPath.replace(/^\\/+/, '');
      const e = spec[name];
      if (!e) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{"error":"Not found"}'); return; }
      const base = 'http://127.0.0.1:' + port;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        name,
        'dist-tags': { latest: '1.0.0' },
        time: { created: '2024-01-01T00:00:00.000Z', '1.0.0': '2024-01-01T00:00:00.000Z' },
        versions: {
          '1.0.0': {
            name,
            version: '1.0.0',
            license: 'MIT',
            dependencies: e.dependencies,
            scripts: e.scripts,
            dist: { shasum: e.shasum, integrity: e.integrity, tarball: base + '/' + name + '/-/' + name + '-1.0.0.tgz' }
          }
        }
      }));
    });
    srv.listen(0, '127.0.0.1', () => { port = srv.address().port; process.stdout.write(String(port) + '\\n'); });
  `;

  const child = nodeSpawn(process.execPath, ['-e', serverScript, specFile], { stdio: ['ignore', 'pipe', 'pipe'] });
  return new Promise((resolve, reject) => {
    let buf = '';
    let errBuf = '';
    child.stderr.on('data', d => { errBuf += d.toString('utf8'); });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (!buf.trim()) reject(new Error(`Mock registry exited early (${code}): ${errBuf}`));
    });
    child.stdout.on('data', d => {
      buf += d.toString('utf8');
      if (buf.includes('\n')) {
        const port = Number(buf.trim());
        resolve({
          url: `http://127.0.0.1:${port}`,
          close: () => new Promise(r => {
            child.once('exit', () => {
              fs.rmSync(specDir, { recursive: true, force: true });
              r();
            });
            child.kill('SIGTERM');
          })
        });
      }
    });
  });
}

function hasBinary(bin) {
  const probe = spawn.sync(bin, ['--version'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
  return !probe.error && probe.status === 0;
}

describe('Step 39 (Real PM Preflight, Fix Policy Parity & Cross-Lang Corpus)', () => {
  it('P0-01: real npm and pnpm isolated lockfile-only preflight resolve transitives, match SRI integrity, and never execute postinstall', async () => {
    const { resolveDependencyTree } = require(path.join(ROOT, 'src/features/preinstall/tree-resolver'));
    const proj = makeTempDir('devcompass-realpm-proj-');
    const pmCacheDir = makeTempDir('devcompass-realpm-cache-');
    const markerFile = path.join(proj, 'POSTINSTALL_RAN');
    const isoEnv = {
      ...process.env,
      COREPACK_HOME: process.env.COREPACK_HOME || path.join(os.homedir(), '.cache', 'node', 'corepack'),
      COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
      COREPACK_ENABLE_NETWORK: '0',
      XDG_CACHE_HOME: path.join(pmCacheDir, 'xdg-cache'),
      XDG_DATA_HOME: path.join(pmCacheDir, 'xdg-data'),
      npm_config_cache: path.join(pmCacheDir, 'npm-cache'),
      npm_config_store_dir: path.join(pmCacheDir, 'pnpm-store'),
      pnpm_config_store_dir: path.join(pmCacheDir, 'pnpm-store'),
      npm_config_manage_package_manager_versions: 'false',
      CI: 'true'
    };

    const rootTar = makeTarball({
      'package.json': JSON.stringify({
        name: 'root-fixture',
        version: '1.0.0',
        license: 'MIT',
        dependencies: { 'dep-leaf': '1.0.0' },
        scripts: { postinstall: `node -e "require('fs').writeFileSync(${JSON.stringify(markerFile)}, 'RAN')"` }
      }),
      'index.js': 'module.exports = require("dep-leaf");\n'
    });
    const leafTar = makeTarball({
      'package.json': JSON.stringify({ name: 'dep-leaf', version: '1.0.0', license: 'MIT' }),
      'index.js': 'module.exports = 42;\n'
    });

    const reg = await startMockRegistry({
      'root-fixture': { ...rootTar, dependencies: { 'dep-leaf': '1.0.0' }, scripts: { postinstall: `node -e "require('fs').writeFileSync(${JSON.stringify(markerFile)}, 'RAN')"` } },
      'dep-leaf': { ...leafTar, dependencies: {} }
    });

    try {
      fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'consumer', version: '1.0.0', private: true }));

      // 1. Real npm isolated lockfile-only preflight
      const npmRes = await resolveDependencyTree(['root-fixture@1.0.0'], {
        projectPath: proj,
        packageManager: 'npm',
        registryUrl: reg.url,
        env: isoEnv,
        timeout: 30000
      });
      assert.equal(npmRes.ok, true, npmRes.error);
      assert.equal(fs.existsSync(markerFile), false, 'postinstall MUST NOT run during npm preflight');
      assert.equal(npmRes.expectedIntegrities.get('root-fixture@1.0.0'), rootTar.integrity);
      assert.equal(npmRes.expectedIntegrities.get('dep-leaf@1.0.0'), leafTar.integrity);
      assert.ok(npmRes.nodes.some(n => n.id === 'dep-leaf@1.0.0'));

      // 2. Real pnpm isolated lockfile-only preflight (when pnpm binary is available)
      if (hasBinary('pnpm')) {
        const pnpmRes = await resolveDependencyTree(['root-fixture@1.0.0'], {
          projectPath: proj,
          packageManager: 'pnpm',
          registryUrl: reg.url,
          env: isoEnv,
          timeout: 30000
        });
        assert.equal(pnpmRes.ok, true, pnpmRes.error);
        assert.equal(fs.existsSync(markerFile), false, 'postinstall MUST NOT run during pnpm preflight');
        assert.equal(pnpmRes.expectedIntegrities.get('root-fixture@1.0.0'), rootTar.integrity);
        assert.equal(pnpmRes.expectedIntegrities.get('dep-leaf@1.0.0'), leafTar.integrity);
        assert.ok(pnpmRes.nodes.some(n => n.id === 'dep-leaf@1.0.0'));
      }

      // 3. Unsupported PMs (yarn/bun) explicitly fail closed instead of substituting npm
      const yarnRes = await resolveDependencyTree(['root-fixture@1.0.0'], {
        projectPath: proj,
        packageManager: 'yarn',
        registryUrl: reg.url
      });
      assert.equal(yarnRes.ok, false);
      assert.match(yarnRes.error, /not yet implemented for "yarn"/i);

      const bunRes = await resolveDependencyTree(['root-fixture@1.0.0'], {
        projectPath: proj,
        packageManager: 'bun',
        registryUrl: reg.url
      });
      assert.equal(bunRes.ok, false);
      assert.match(bunRes.error, /not yet implemented for "bun"/i);
    } finally {
      await reg.close();
      fs.rmSync(proj, { recursive: true, force: true });
      fs.rmSync(pmCacheDir, { recursive: true, force: true });
    }
  });

  it('P0-04: runFix enforces mandatory orgPolicy requiresStrict against --allow-incomplete', async () => {
    const { runFix } = require(path.join(ROOT, 'src/features/fix'));
    const proj = makeTempDir('devcompass-fix-pol-');
    try {
      fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'fix-pol', version: '1.0.0' }));
      await assert.rejects(
        () => runFix({
          projectPath: proj,
          skipConfirm: true,
          allowIncomplete: true,
          orgPolicy: { requiresStrict: true },
          analyzeOverride: async () => ({ healthScore: 10, issues: [], metadata: {} })
        }),
        /waiver.*prohibited.*mandatory/i
      );
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });

  it('P0-02: labeled Python (native AST + JS fallback) and Go reachability corpus achieves zero false negatives on positive cases and conservative unknown on gaps', () => {
    const { analyzeCrossLangReachability } = require(path.join(ROOT, 'src/features/reachability'));
    const base = makeTempDir('devcompass-corpus-');
    try {
      const pyPositiveCases = [
        { name: 'pyyaml-alias', file: 'a.py', code: 'import yaml as y\ny.load("k: v")\n', target: { name: 'PyYAML', symbols: ['load'] }, expected: 'function-reachable' },
        { name: 'pillow-from', file: 'b.py', code: 'from PIL import Image\nImage.open("x.png")\n', target: { name: 'Pillow', symbols: ['Image'] }, expected: 'package-reachable' },
        { name: 'sklearn-nested', file: 'c.py', code: 'from sklearn.linear_model import LogisticRegression\nLogisticRegression()\n', target: { name: 'scikit-learn', symbols: ['LogisticRegression'] }, expected: 'function-reachable' },
        { name: 'bs4-multiline', file: 'd.py', code: 'from bs4 import (\n    BeautifulSoup as BS,\n)\nBS("<b></b>")\n', target: { name: 'beautifulsoup4', symbols: ['BeautifulSoup'] }, expected: 'function-reachable' },
        { name: 'dateutil-backslash', file: 'e.py', code: 'from dateutil import \\\n    parser\nparser.parse("2026-01-01")\n', target: { name: 'python-dateutil', symbols: ['parse'] }, expected: 'package-reachable' },
        { name: 'protobuf-dotted', file: 'f.py', code: 'from google.protobuf import json_format\njson_format.Parse("{}", None)\n', target: { name: 'protobuf', symbols: ['json_format'] }, expected: 'package-reachable' }
      ];

      for (const useNativeParser of [true, false]) {
        for (const tc of pyPositiveCases) {
          const dir = path.join(base, `${tc.name}-${useNativeParser ? 'ast' : 'js'}`);
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, tc.file), tc.code);
          const targetObj = tc.expected === 'package-reachable' ? { name: tc.target.name } : tc.target;
          const res = analyzeCrossLangReachability(dir, { lang: 'python', useNativeParser, targets: [targetObj] });
          assert.equal(res.findings[0].reachable, true, `${tc.name} (native=${useNativeParser}) must be reachable`);
          assert.equal(res.findings[0].status, tc.expected, `${tc.name} (native=${useNativeParser})`);
          assert.equal(res.findings[0].exploitable, false);
        }
      }

      const pyGapCases = [
        { name: 'importlib', code: 'import importlib\nimportlib.import_module("requests")\n' },
        { name: 'dunder-import', code: 'm = __import__("requests")\n' },
        { name: 'getattr', code: 'import os\nfn = getattr(os, "system")\n' },
        { name: 'exec', code: 'exec("import requests")\n' },
        { name: 'sys-modules', code: 'import sys\nm = sys.modules.get("requests")\n' },
        { name: 'wildcard', code: 'from os import *\n' },
        { name: 'syntax-error', code: 'def broken(:\n  pass\n' }
      ];
      for (const gc of pyGapCases) {
        const dir = path.join(base, `py-gap-${gc.name}`);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'app.py'), gc.code);
        const res = analyzeCrossLangReachability(dir, { lang: 'python', assumeClosedWorld: true, targets: [{ name: 'requests', symbols: ['get'] }] });
        assert.equal(res.findings[0].status, 'unknown', `py gap ${gc.name} must return unknown`);
        assert.equal(res.findings[0].coverageComplete, false);
      }

      // Unreadable Python file on POSIX non-root forces unknown
      if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
        const unrd = path.join(base, 'py-unreadable');
        fs.mkdirSync(unrd, { recursive: true });
        const secretPy = path.join(unrd, 'hidden.py');
        fs.writeFileSync(secretPy, 'import requests\n');
        fs.chmodSync(secretPy, 0o000);
        try {
          const res = analyzeCrossLangReachability(unrd, { lang: 'python', assumeClosedWorld: true, targets: [{ name: 'requests' }] });
          assert.equal(res.findings[0].status, 'unknown');
          assert.ok(res.coverageReasons.some(r => r.startsWith('read-errors:')));
        } finally {
          fs.chmodSync(secretPy, 0o600);
        }
      }

      // Go positive & gap corpus
      const goPos = path.join(base, 'go-pos');
      fs.mkdirSync(goPos, { recursive: true });
      fs.writeFileSync(path.join(goPos, 'main.go'), [
        'package main',
        'import (',
        '  y "gopkg.in/yaml.v3"',
        '  . "github.com/pkg/errors"',
        ')',
        '// fmt.Println("commented")',
        'func main() {',
        '  _ = `yaml.Unmarshal(a, b)`',
        '  y.Unmarshal(nil, nil)',
        '  _ = Wrap(nil, "msg")',
        '}'
      ].join('\n'));
      const goRes = analyzeCrossLangReachability(goPos, {
        lang: 'go',
        targets: [
          { name: 'gopkg.in/yaml.v3', symbols: ['Unmarshal'] },
          { name: 'github.com/pkg/errors', symbols: ['Wrap'] },
          { name: 'github.com/gin-gonic/gin', symbols: ['Default'] }
        ]
      });
      assert.equal(goRes.findings[0].status, 'function-reachable');
      assert.equal(goRes.findings[1].status, 'function-reachable');
      assert.equal(goRes.findings[2].status, 'unknown');
      assert.equal(goRes.findings[2].coverageComplete, false);

      const goGap = path.join(base, 'go-gap');
      fs.mkdirSync(goGap, { recursive: true });
      fs.writeFileSync(path.join(goGap, 'g.go'), [
        '//go:build linux',
        '//go:linkname foo bar',
        'package main',
        'import (',
        '  "reflect"',
        '  "unsafe"',
        '  _ "net/http/pprof"',
        ')',
        'func main() { _ = reflect.ValueOf(nil); _ = unsafe.Pointer(nil) }'
      ].join('\n'));
      const goGapRes = analyzeCrossLangReachability(goGap, { lang: 'go', targets: [{ name: 'gopkg.in/yaml.v3' }] });
      assert.equal(goGapRes.findings[0].status, 'unknown');
      for (const reason of ['build-constraints-present', 'unsafe-or-linkname', 'reflection-detected', 'blank-import-init-side-effects']) {
        assert.ok(goGapRes.coverageReasons.includes(reason), `expected Go gap reason "${reason}"`);
      }
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

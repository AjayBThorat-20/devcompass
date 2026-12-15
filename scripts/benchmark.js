#!/usr/bin/env node
// scripts/benchmark.js
//
// Reproducible offline benchmark suite for DevCompass core engines:
// 1. Dependency graph construction from a synthetic 2,000-node lockfile v3
// 2. Transitive `why` path queries across diamond + deep chains
// 3. Policy evaluation & recursive SPDX license evaluation over 2,000 packages
// 4. JSON, SARIF 2.1.0, CycloneDX 1.5, and SPDX 2.3 serialization throughput

const fs = require('fs');
const os = require('os');
const path = require('path');

const { loadDependencyGraph } = require('../src/core/graph');
const { why } = require('../src/core/graph/why');
const { evaluatePolicy } = require('../src/core/services/policy-gate');
const { createIssueCollector } = require('../src/core/services/issue-collector');
const { renderSarifOutput } = require('../src/features/analyze/renderers/sarif.renderer');
const { buildCycloneDxBom } = require('../src/features/analyze/renderers/cyclonedx.renderer');
const { buildSpdxBom } = require('../src/features/analyze/renderers/spdx.renderer');
const { buildSourceImportGraph } = require('../src/features/reachability/source-graph.builder');
const { scanContainerConfigs } = require('../src/features/container/dockerfile.scanner');
const { inspectImageTarball } = require('../src/features/container/image.tar');
const { detectEcosystems } = require('../src/features/ecosystems/registry');
const { runAnalyze } = require('../src/features/analyze');
const cacheManager = require('../src/features/cve/cache.manager');
const cveDb = require('../src/features/cve/database');

function measureMs(label, fn) {
  const start = process.hrtime.bigint();
  const result = fn();
  const ms = Number(process.hrtime.bigint() - start) / 1e6;
  return { label, ms: Number(ms.toFixed(2)), result };
}

async function measureAsyncMs(label, fn) {
  const start = process.hrtime.bigint();
  const result = await fn();
  const ms = Number(process.hrtime.bigint() - start) / 1e6;
  return { label, ms: Number(ms.toFixed(2)), result };
}

function buildSyntheticFixture(dir, nodeCount = 2000) {
  const directDeps = {};
  const packages = { '': { name: 'bench-app', version: '1.0.0', license: 'MIT', dependencies: directDeps } };
  const spdxPool = [
    'MIT',
    'Apache-2.0',
    'BSD-3-Clause',
    '(MIT OR GPL-3.0-only)',
    'MIT AND (Apache-2.0 OR ISC)',
    'Apache-2.0 WITH LLVM-exception'
  ];

  const topCount = Math.min(50, Math.floor(nodeCount / 10));
  for (let i = 0; i < nodeCount; i++) {
    const name = `pkg-${i}`;
    const version = `1.${i % 10}.${i % 5}`;
    const childA = i + topCount < nodeCount ? `pkg-${i + topCount}` : null;
    const childB = i + topCount + 1 < nodeCount ? `pkg-${i + topCount + 1}` : null;
    const deps = {};
    if (childA) deps[childA] = `^1.${(i + topCount) % 10}.0`;
    if (childB) deps[childB] = `^1.${(i + topCount + 1) % 10}.0`;
    if (i < topCount) directDeps[name] = `^${version}`;

    packages[`node_modules/${name}`] = {
      version,
      license: spdxPool[i % spdxPool.length],
      ...(Object.keys(deps).length > 0 ? { dependencies: deps } : {})
    };
  }

  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 'bench-app',
    version: '1.0.0',
    license: 'MIT',
    dependencies: directDeps
  }));
  fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({
    name: 'bench-app',
    version: '1.0.0',
    lockfileVersion: 3,
    packages
  }));

  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  const srcImports = [];
  for (let i = 0; i < 100; i++) {
    const depPkg = `pkg-${i % Math.max(1, topCount)}`;
    fs.writeFileSync(
      path.join(dir, 'src', `mod-${i}.js`),
      `const p = require('${depPkg}');\nexports.fn${i} = (x) => p ? x + ${i} : x;\n`
    );
    srcImports.push(`const m${i} = require('./mod-${i}');`);
  }
  fs.writeFileSync(
    path.join(dir, 'src', 'index.js'),
    `${srcImports.join('\n')}\nmodule.exports = { run: () => m0.fn0(1) };\n`
  );
  fs.writeFileSync(path.join(dir, 'Dockerfile'), 'FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nRUN npm install\nUSER 1000\nCMD ["node", "src/index.js"]\n');
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), 'services:\n  app:\n    build: .\n    ports:\n      - "8080:8080"\n');
  fs.writeFileSync(
    path.join(dir, 'requirements.txt'),
    Array.from({ length: 150 }, (_, i) => `py-pkg-${i}==1.${i % 10}.0`).join('\n')
  );
  fs.writeFileSync(
    path.join(dir, 'Cargo.lock'),
    Array.from({ length: 150 }, (_, i) => `[[package]]\nname = "crate-${i}"\nversion = "0.${i % 10}.1"\nsource = "registry"\n`).join('\n')
  );
  fs.writeFileSync(
    path.join(dir, 'go.mod'),
    `module bench/app\ngo 1.23\nrequire (\n${Array.from({ length: 100 }, (_, i) => `  example.com/mod${i} v1.${i % 10}.0`).join('\n')}\n)\n`
  );
}

async function runBenchmark({ nodeCount = 2000 } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-bench-'));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-bench-home-'));
  const prevHome = process.env.DEVCOMPASS_HOME;
  process.env.DEVCOMPASS_HOME = tmpHome;
  try {
    cveDb.close();
    buildSyntheticFixture(tmpDir, nodeCount);

    const graphStep = await measureAsyncMs(`loadDependencyGraph(${nodeCount} nodes)`, () => loadDependencyGraph(tmpDir));
    const graph = graphStep.result;

    const whyTargets = Array.from({ length: 100 }, (_, idx) => `pkg-${Math.min(nodeCount - 1, idx * 19 + 5)}`);
    const whyStep = measureMs('why(100 transitive queries)', () => whyTargets.map(t => why(graph, t)));

    const collector = createIssueCollector();
    collector.addCVEIssues(Array.from({ length: 50 }, (_, idx) => ({
      package: `pkg-${idx}`,
      version: `1.${idx % 10}.${idx % 5}`,
      severity: idx % 5 === 0 ? 'CRITICAL' : 'HIGH',
      cvssScore: 7.5,
      id: `GHSA-bench-${idx}`,
      summary: 'Benchmark synthetic advisory',
      fixVersion: '2.0.0'
    })));
    const issues = collector.getAll();
    const policyPackages = Array.from(graph.nodes.values()).map(n => ({
      name: n.name,
      version: n.version,
      license: n.license,
      direct: n.direct
    }));

    const policyStep = measureMs(`evaluatePolicy(${nodeCount} SPDX expressions)`, () => evaluatePolicy(issues, {
      failOn: 'high',
      failOnLicenses: ['AGPL-3.0'],
      packages: policyPackages
    }));

    const origLog = console.log;
    console.log = () => {};
    let sarifStep;
    try {
      sarifStep = measureMs('renderSarifOutput(50 findings)', () => renderSarifOutput(issues, {
        projectPath: tmpDir,
        projectName: 'bench-app',
        projectVersion: '1.0.0'
      }));
    } finally {
      console.log = origLog;
    }

    const cdxStep = measureMs(`buildCycloneDxBom(${nodeCount} nodes)`, () => buildCycloneDxBom(issues, {
      projectName: 'bench-app',
      projectVersion: '1.0.0'
    }, { graph }));

    const spdxStep = measureMs(`buildSpdxBom(${nodeCount} nodes)`, () => buildSpdxBom(issues, {
      projectName: 'bench-app',
      projectVersion: '1.0.0'
    }, { graph }));

    const cacheEntries = Array.from(graph.nodes.values()).map(n => ({
      package: n.name,
      version: n.version,
      vulnerabilities: []
    }));
    const cveCacheSetStep = measureMs(`cveCache.setMany(${cacheEntries.length} pkgs)`, () => cacheManager.setMany(cacheEntries));
    const cveCacheGetStep = measureMs(`cveCache.getMany(${cacheEntries.length} pkgs)`, () => cacheManager.getMany(cacheEntries));

    const astColdStep = await measureAsyncMs('buildSourceImportGraph(101 files cold)', () => buildSourceImportGraph(tmpDir));
    const astWarmStep = await measureAsyncMs('buildSourceImportGraph(101 files warm)', () => buildSourceImportGraph(tmpDir));

    const incColdStep = await measureAsyncMs('analyze(--incremental offline cold)', () => runAnalyze({
      projectPath: tmpDir,
      offline: true,
      incremental: true,
      silent: true,
      saveHistory: false
    }));
    const incWarmStep = await measureAsyncMs('analyze(--incremental offline warm)', () => runAnalyze({
      projectPath: tmpDir,
      offline: true,
      incremental: true,
      silent: true,
      saveHistory: false
    }));

    const containerCfgStep = measureMs('scanContainerConfigs(Dockerfile+Compose)', () => scanContainerConfigs(tmpDir));

    const tarPath = path.join(tmpDir, 'container-bench.tar');
    const makeUstarBlock = (name, contentBuf) => {
      const hdr = Buffer.alloc(512, 0);
      hdr.write(name, 0, Math.min(99, name.length), 'utf8');
      hdr.write('0000644\0', 100, 8, 'ascii');
      hdr.write('0000000\0', 108, 8, 'ascii');
      hdr.write('0000000\0', 116, 8, 'ascii');
      hdr.write(contentBuf.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
      hdr.write('00000000000\0', 136, 12, 'ascii');
      hdr.fill(0x20, 148, 156);
      hdr.write('0', 156, 1, 'ascii');
      hdr.write('ustar\0', 257, 6, 'ascii');
      hdr.write('00', 263, 2, 'ascii');
      let sum = 0;
      for (let i = 0; i < 512; i++) sum += hdr[i];
      hdr.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
      const pad = contentBuf.length % 512 === 0 ? Buffer.alloc(0) : Buffer.alloc(512 - (contentBuf.length % 512), 0);
      return Buffer.concat([hdr, contentBuf, pad]);
    };
    const benchDpkg = Array.from({ length: 200 }, (_, i) => `Package: os-pkg-${i}\nStatus: install ok installed\nArchitecture: amd64\nVersion: 1.${i % 10}.0-1\n\n`).join('');
    const benchLayer = Buffer.concat([
      makeUstarBlock('etc/os-release', Buffer.from('ID=debian\nVERSION_ID="12"\n')),
      makeUstarBlock('var/lib/dpkg/status', Buffer.from(benchDpkg)),
      Buffer.alloc(1024, 0)
    ]);
    const benchSave = Buffer.concat([
      makeUstarBlock('manifest.json', Buffer.from(JSON.stringify([{ Config: 'cfg.json', RepoTags: ['bench:1'], Layers: ['l.tar'] }]))),
      makeUstarBlock('cfg.json', Buffer.from(JSON.stringify({ config: { User: '1000', Healthcheck: { Test: ['CMD', 'true'] } } }))),
      makeUstarBlock('l.tar', benchLayer),
      Buffer.alloc(1024, 0)
    ]);
    fs.writeFileSync(tarPath, benchSave);
    const tarStep = await measureAsyncMs('inspectImageTarball(200 OS pkgs)', () => inspectImageTarball(tarPath));

    const polyStep = measureMs('detect+parseEcosystems(400 Py/Rs/Go)', () => {
      const detected = detectEcosystems(tmpDir);
      return detected.map(({ adapter, files }) => adapter.parse(tmpDir, files));
    });

    return {
      nodeVersion: process.version,
      platform: `${process.platform}-${process.arch}`,
      nodeCount: graph.nodes.size,
      edgeCount: graph.edges.length,
      benchmarks: [
        { name: graphStep.label, ms: graphStep.ms },
        { name: whyStep.label, ms: whyStep.ms },
        { name: policyStep.label, ms: policyStep.ms },
        { name: sarifStep.label, ms: sarifStep.ms },
        { name: cdxStep.label, ms: cdxStep.ms },
        { name: spdxStep.label, ms: spdxStep.ms },
        { name: cveCacheSetStep.label, ms: cveCacheSetStep.ms },
        { name: cveCacheGetStep.label, ms: cveCacheGetStep.ms },
        { name: astColdStep.label, ms: astColdStep.ms },
        { name: astWarmStep.label, ms: astWarmStep.ms },
        { name: incColdStep.label, ms: incColdStep.ms },
        { name: incWarmStep.label, ms: incWarmStep.ms },
        { name: containerCfgStep.label, ms: containerCfgStep.ms },
        { name: tarStep.label, ms: tarStep.ms },
        { name: polyStep.label, ms: polyStep.ms }
      ]
    };
  } finally {
    cveDb.close();
    if (prevHome === undefined) delete process.env.DEVCOMPASS_HOME;
    else process.env.DEVCOMPASS_HOME = prevHome;
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const json = args.includes('--json');
  const countArg = args.find(a => a.startsWith('--nodes='));
  const nodeCount = countArg ? Math.max(50, parseInt(countArg.split('=')[1], 10) || 2000) : 2000;

  runBenchmark({ nodeCount }).then(report => {
    if (json) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    console.log(`\nDevCompass Benchmark (${report.nodeVersion}, ${report.platform})`);
    console.log(`Graph: ${report.nodeCount} nodes, ${report.edgeCount} edges\n`);
    for (const row of report.benchmarks) {
      console.log(`  ${row.name.padEnd(42)} ${String(row.ms).padStart(8)} ms`);
    }
    console.log('');
  }).catch(err => {
    console.error(err);
    process.exitCode = 1;
  });
}

module.exports = { runBenchmark };

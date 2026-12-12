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
}

async function runBenchmark({ nodeCount = 2000 } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-bench-'));
  try {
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
        { name: spdxStep.label, ms: spdxStep.ms }
      ]
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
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

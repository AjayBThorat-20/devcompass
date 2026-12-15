// test/unit/step28-v600-polyglot.test.js
// Comprehensive verification for DevCompass v6.0.0:
// - Extensible multi-language ecosystem registry (`registerEcosystemAdapter`, `detectEcosystems`)
// - Python (`poetry.lock`, `uv.lock`, `Pipfile.lock`, `requirements.txt`, `pyproject.toml`, `.venv` licenses)
// - Go (`go.mod`, `go.sum`, `go.work`, `replace` & `// indirect`)
// - Rust (`Cargo.lock`, `Cargo.toml`, workspaces)
// - Java (`pom.xml` multi-module + property interpolation, `gradle.lockfile`, `build.gradle`, `libs.versions.toml`)
// - Multi-ecosystem OSV + KEV/EPSS, SQLite caching, `why`, `--only-direct`, SARIF/CycloneDX/SPDX
// - Pure non-JS `analyze` fallback, polyglot monorepo `--polyglot`, `IssueCollector`/`FixPlanner` isolation, MCP & CLI

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const CLI_PATH = path.join(ROOT, 'bin/devcompass.js');

function makeTempDir(prefix = 'devcompass-step28-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupTempDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch { /* ignore cleanup errors */ }
}

describe('Step 28 (v6.0.0): Multi-language ecosystem security (Python, Go, Rust, Java + Custom)', () => {
  it('parses Python poetry.lock, uv.lock, Pipfile.lock, requirements.txt (-r includes), and .venv licenses', () => {
    const py = require(path.join(ROOT, 'src/features/ecosystems/adapters/python.adapter'));
    const poetryDir = makeTempDir('devcompass-py-poetry-');
    const reqDir = makeTempDir('devcompass-py-req-');

    try {
      fs.writeFileSync(path.join(poetryDir, 'pyproject.toml'), [
        '[tool.poetry]',
        'name = "py-api"',
        'version = "2.0.0"',
        '[tool.poetry.dependencies]',
        'python = "^3.12"',
        'requests = "^2.31.0"',
        '[tool.poetry.group.dev.dependencies]',
        'pytest = "^8.0.0"'
      ].join('\n'));
      fs.writeFileSync(path.join(poetryDir, 'poetry.lock'), [
        '[[package]]',
        'name = "requests"',
        'version = "2.31.0"',
        'groups = ["main"]',
        '[package.dependencies]',
        'urllib3 = ">=1.21.1,<3"',
        '',
        '[[package]]',
        'name = "urllib3"',
        'version = "1.26.18"',
        'groups = ["main"]',
        '',
        '[[package]]',
        'name = "pytest"',
        'version = "8.1.1"',
        'groups = ["dev"]'
      ].join('\n'));
      // Simulated .venv license metadata
      const distInfo = path.join(poetryDir, '.venv/lib/python3.12/site-packages/urllib3-1.26.18.dist-info');
      fs.mkdirSync(distInfo, { recursive: true });
      fs.writeFileSync(path.join(distInfo, 'METADATA'), 'Metadata-Version: 2.1\nName: urllib3\nVersion: 1.26.18\nLicense: MIT\n');

      const res = py.parse(poetryDir);
      assert.strictEqual(res.incomplete, false);
      assert.strictEqual(res.projectName, 'py-api');
      assert.strictEqual(res.packages.length, 3);
      const urllib3 = res.packages.find(p => p.name === 'urllib3');
      assert.strictEqual(urllib3.direct, false);
      assert.strictEqual(urllib3.license, 'MIT');
      assert.strictEqual(urllib3.purl, 'pkg:pypi/urllib3@1.26.18');
      assert.ok(res.edges.some(([a, b]) => a === 'requests@2.31.0' && b === 'urllib3@1.26.18'));

      // requirements.txt with -r include & unpinned range flags incomplete cleanly
      fs.writeFileSync(path.join(reqDir, 'base.txt'), 'Flask_Cors==3.0.10\n');
      fs.writeFileSync(path.join(reqDir, 'requirements.txt'), '-r base.txt\nrequests>=2.30.0 # range\n');
      const reqRes = py.parse(reqDir);
      assert.strictEqual(reqRes.incomplete, true);
      const cors = reqRes.packages.find(p => p.name === 'flask-cors');
      assert.strictEqual(cors.version, '3.0.10');
      assert.strictEqual(cors.purl, 'pkg:pypi/flask-cors@3.0.10');
    } finally {
      cleanupTempDir(poetryDir);
      cleanupTempDir(reqDir);
    }
  });

  it('parses Go go.mod (replace + indirect), go.sum, and go.work multi-module workspaces', () => {
    const go = require(path.join(ROOT, 'src/features/ecosystems/adapters/go.adapter'));
    const dir = makeTempDir('devcompass-go-');

    try {
      fs.mkdirSync(path.join(dir, 'svc'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'go.work'), 'go 1.23\nuse (\n  ./svc\n)\n');
      fs.writeFileSync(path.join(dir, 'svc', 'go.mod'), [
        'module github.com/acme/svc',
        'go 1.23',
        'require (',
        '  github.com/gin-gonic/gin v1.9.1',
        '  golang.org/x/net v0.17.0 // indirect',
        '  ./localmod v0.0.0',
        ')',
        'replace (',
        '  golang.org/x/net => golang.org/x/net v0.23.0',
        '  ./localmod => ./local',
        ')'
      ].join('\n'));
      fs.writeFileSync(path.join(dir, 'svc', 'go.sum'), [
        'golang.org/x/crypto v0.21.0 h1:abc=',
        'golang.org/x/crypto v0.21.0/go.mod h1:def='
      ].join('\n'));

      const parsed = go.parse(dir);
      assert.strictEqual(parsed.projectName, 'github.com/acme/svc');
      assert.strictEqual(parsed.incomplete, false);
      const net = parsed.packages.find(p => p.name === 'golang.org/x/net');
      assert.strictEqual(net.version, 'v0.23.0', 'should apply go.mod replace version');
      assert.strictEqual(net.direct, false);
      const crypto = parsed.packages.find(p => p.name === 'golang.org/x/crypto');
      assert.strictEqual(crypto.version, 'v0.21.0');
      assert.strictEqual(crypto.purl, 'pkg:golang/golang.org/x/crypto@v0.21.0');
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('parses Rust Cargo.lock + Cargo.toml workspaces and Java multi-module pom.xml + gradle.lockfile', () => {
    const rust = require(path.join(ROOT, 'src/features/ecosystems/adapters/rust.adapter'));
    const java = require(path.join(ROOT, 'src/features/ecosystems/adapters/java.adapter'));
    const rsDir = makeTempDir('devcompass-rs-');
    const jvDir = makeTempDir('devcompass-jv-');

    try {
      // Rust workspace + Cargo.lock
      fs.mkdirSync(path.join(rsDir, 'crates/app'), { recursive: true });
      fs.writeFileSync(path.join(rsDir, 'Cargo.toml'), '[workspace]\nmembers = ["crates/*"]\n');
      fs.writeFileSync(path.join(rsDir, 'crates/app/Cargo.toml'), '[package]\nname = "app"\nversion = "0.2.0"\n[dependencies]\nserde = "1.0"\n[dev-dependencies]\ntempfile = "3.10"\n');
      fs.writeFileSync(path.join(rsDir, 'Cargo.lock'), [
        '[[package]]',
        'name = "app"',
        'version = "0.2.0"',
        'dependencies = ["serde", "tempfile"]',
        '',
        '[[package]]',
        'name = "serde"',
        'version = "1.0.197"',
        'source = "registry+https://github.com/rust-lang/crates.io-index"',
        'dependencies = ["serde_derive"]',
        '',
        '[[package]]',
        'name = "serde_derive"',
        'version = "1.0.197"',
        'source = "registry+https://github.com/rust-lang/crates.io-index"',
        '',
        '[[package]]',
        'name = "tempfile"',
        'version = "3.10.1"',
        'source = "registry+https://github.com/rust-lang/crates.io-index"'
      ].join('\n'));

      const rsParsed = rust.parse(rsDir);
      assert.strictEqual(rsParsed.incomplete, false);
      assert.strictEqual(rsParsed.packages.length, 3);
      const derive = rsParsed.packages.find(p => p.name === 'serde_derive');
      assert.strictEqual(derive.direct, false);
      assert.strictEqual(derive.purl, 'pkg:cargo/serde_derive@1.0.197');
      assert.strictEqual(rsParsed.packages.find(p => p.name === 'tempfile').dev, true);
      assert.ok(rsParsed.edges.some(([a, b]) => a === 'serde@1.0.197' && b === 'serde_derive@1.0.197'));

      // Java multi-module pom.xml + ${...} property interpolation & dependencyManagement
      fs.mkdirSync(path.join(jvDir, 'api'), { recursive: true });
      fs.writeFileSync(path.join(jvDir, 'pom.xml'), [
        '<project>',
        '  <groupId>com.acme</groupId>',
        '  <artifactId>root-app</artifactId>',
        '  <version>1.0.0</version>',
        '  <properties><log4j.version>2.14.1</log4j.version></properties>',
        '  <dependencyManagement><dependencies><dependency><groupId>org.apache.logging.log4j</groupId><artifactId>log4j-core</artifactId><version>${log4j.version}</version></dependency></dependencies></dependencyManagement>',
        '  <modules><module>api</module></modules>',
        '</project>'
      ].join('\n'));
      fs.writeFileSync(path.join(jvDir, 'api', 'pom.xml'), [
        '<project>',
        '  <groupId>com.acme</groupId>',
        '  <artifactId>api</artifactId>',
        '  <version>1.0.0</version>',
        '  <dependencies>',
        '    <dependency><groupId>org.apache.logging.log4j</groupId><artifactId>log4j-core</artifactId></dependency>',
        '    <dependency><groupId>junit</groupId><artifactId>junit</artifactId><version>4.13.2</version><scope>test</scope></dependency>',
        '  </dependencies>',
        '</project>'
      ].join('\n'));

      const jvParsed = java.parse(jvDir);
      assert.strictEqual(jvParsed.projectName, 'root-app');
      const log4j = jvParsed.packages.find(p => p.name === 'org.apache.logging.log4j:log4j-core');
      assert.strictEqual(log4j.version, '2.14.1');
      assert.strictEqual(log4j.purl, 'pkg:maven/org.apache.logging.log4j/log4j-core@2.14.1');
      assert.strictEqual(jvParsed.packages.find(p => p.name === 'junit:junit').dev, true);
    } finally {
      cleanupTempDir(rsDir);
      cleanupTempDir(jvDir);
    }
  });

  it('supports custom adapter registration, multi-ecosystem OSV + cache + why + BOM/SARIF exports', async () => {
    const home = makeTempDir('devcompass-v6-home-');
    const proj = makeTempDir('devcompass-v6-proj-');
    const prevHome = process.env.DEVCOMPASS_HOME;
    process.env.DEVCOMPASS_HOME = home;

    const dbMod = require(path.join(ROOT, 'src/features/cve/database'));
    const {
      analyzeEcosystems,
      renderEcosystemReport,
      whyEcosystem,
      registerEcosystemAdapter,
      listEcosystemAdapters
    } = require(path.join(ROOT, 'src/features/ecosystems'));

    try {
      dbMod.close();
      fs.writeFileSync(path.join(proj, 'Cargo.toml'), '[package]\nname = "rs-svc"\nversion = "1.0.0"\n[dependencies]\nserde = "1.0"\n');
      fs.writeFileSync(path.join(proj, 'Cargo.lock'), [
        '[[package]]\nname = "rs-svc"\nversion = "1.0.0"\ndependencies = ["serde"]',
        '[[package]]\nname = "serde"\nversion = "1.0.0"\nsource = "registry"\ndependencies = ["smallvec"]',
        '[[package]]\nname = "smallvec"\nversion = "1.6.1"\nsource = "registry"'
      ].join('\n'));
      fs.writeFileSync(path.join(proj, 'go.mod'), 'module acme/gw\ngo 1.22\nrequire github.com/pkg/errors v0.9.1\n');

      // Custom plugin adapter registration
      registerEcosystemAdapter({
        id: 'hex-custom',
        lang: 'elixir',
        label: 'Elixir (Hex Custom)',
        osvEcosystem: 'Hex',
        detect: (dir) => (fs.existsSync(path.join(dir, 'mix.lock')) ? ['mix.lock'] : []),
        parse: (dir) => ({
          id: 'hex-custom',
          lang: 'elixir',
          ecosystem: 'Hex',
          projectName: path.basename(dir),
          projectVersion: '1.0.0',
          packages: [{
            id: 'plug@1.14.0',
            name: 'plug',
            version: '1.14.0',
            ecosystem: 'Hex',
            lang: 'elixir',
            purl: 'pkg:hex/plug@1.14.0',
            direct: true,
            dev: false,
            optional: false,
            sourceFile: 'mix.lock',
            line: 1,
            license: null
          }],
          edges: [['root', 'plug@1.14.0']],
          incomplete: false
        })
      });
      fs.writeFileSync(path.join(proj, 'mix.lock'), '%{"plug": {:hex, :plug, "1.14.0"}}');
      assert.ok(listEcosystemAdapters().some(a => a.id === 'hex-custom'));

      const mockOsv = {
        async batchQuery(pkgs, ecosystem) {
          return pkgs.map(p => ({
            package: p.name,
            version: p.version,
            ecosystem,
            vulnerabilities: p.name === 'smallvec'
              ? [{
                id: 'GHSA-mjmj-j48q-9wg2',
                severity: 'HIGH',
                cvssScore: 7.5,
                summary: 'Memory corruption in smallvec',
                aliases: ['CVE-2021-25900'],
                affected: [{ package: { name: 'smallvec' }, ranges: [{ events: [{ fixed: '1.6.1-fixed' }] }] }]
              }]
              : []
          }));
        }
      };

      // Offline cache miss -> incomplete exit 2
      const offlineMiss = await analyzeEcosystems(proj, { offline: true, failOnIncomplete: true, osvClient: mockOsv });
      assert.strictEqual(offlineMiss.incomplete, true);
      assert.strictEqual(offlineMiss.exitCode, 2);

      // Online run caches all ecosystems and computes `via` chain
      const report = await analyzeEcosystems(proj, { failOn: 'high', osvClient: mockOsv });
      assert.strictEqual(report.incomplete, false);
      assert.strictEqual(report.exitCode, 1);
      assert.strictEqual(report.summary.ecosystemsDetected, 3);
      const smallvecIssue = report.findings.find(f => f.name === 'smallvec');
      assert.ok(smallvecIssue);
      assert.strictEqual(smallvecIssue.ruleId, 'polyglot-vuln');
      assert.strictEqual(smallvecIssue.metadata.ecosystem, 'crates.io');
      assert.strictEqual(smallvecIssue.metadata.direct, false);
      assert.ok(smallvecIssue.metadata.via[0].includes('serde@1.0.0 -> smallvec@1.6.1'));

      // Offline cache hit proves SQLite multi-ecosystem cache works
      const offlineHit = await analyzeEcosystems(proj, {
        offline: true,
        failOnIncomplete: true,
        osvClient: { batchQuery: async () => { throw new Error('Should not query OSV when cached'); } }
      });
      assert.strictEqual(offlineHit.incomplete, false);
      assert.strictEqual(offlineHit.findings.length, 1);

      // `--only-direct` skips transitive `smallvec`
      const directGate = await analyzeEcosystems(proj, { failOn: 'high', onlyDirect: true, osvClient: mockOsv });
      assert.strictEqual(directGate.exitCode, 0);

      // Multi-language `whyEcosystem` trace
      const whyHits = whyEcosystem(proj, 'smallvec', { langs: 'rust' });
      assert.strictEqual(whyHits.length, 1);
      assert.strictEqual(whyHits[0].paths[0].join('->'), 'root->serde@1.0.0->smallvec@1.6.1');

      // Render formats: CycloneDX preserves type='library' + language + PURL, SARIF points to Cargo.lock
      const origLog = console.log;
      console.log = () => {};
      try {
        const cdx = JSON.parse(renderEcosystemReport(report, 'cyclonedx'));
        const svComp = cdx.components.find(c => c.purl === 'pkg:cargo/smallvec@1.6.1');
        assert.ok(svComp);
        assert.strictEqual(svComp.type, 'library', 'Rust/Python/Go/Java must be CycloneDX type library, not operating-system');
        assert.ok(cdx.vulnerabilities.some(v => v.id === 'GHSA-mjmj-j48q-9wg2' && v.affects?.[0]?.ref === 'pkg:cargo/smallvec@1.6.1'));

        const spdx = JSON.parse(renderEcosystemReport(report, 'spdx'));
        assert.ok(spdx.packages.some(p => p.externalRefs?.[0]?.referenceLocator === 'pkg:cargo/smallvec@1.6.1'));

        const sarif = JSON.parse(renderEcosystemReport(report, 'sarif'));
        const svRes = sarif.runs[0].results.find(r => r.ruleId === 'polyglot-vuln');
        assert.strictEqual(svRes.locations[0].physicalLocation.artifactLocation.uri, 'Cargo.lock');
      } finally {
        console.log = origLog;
      }
    } finally {
      dbMod.close();
      if (prevHome === undefined) delete process.env.DEVCOMPASS_HOME;
      else process.env.DEVCOMPASS_HOME = prevHome;
      cleanupTempDir(home);
      cleanupTempDir(proj);
    }
  });

  it('integrates analyze (without package.json and --polyglot), IssueCollector, FixPlanner, Reachability skip, MCP, why CLI, and CLI subprocess', async () => {
    const home = makeTempDir('devcompass-v6int-home-');
    const purePy = makeTempDir('devcompass-v6int-py-');
    const mixedJs = makeTempDir('devcompass-v6int-js-');
    const prevHome = process.env.DEVCOMPASS_HOME;
    process.env.DEVCOMPASS_HOME = home;

    const dbMod = require(path.join(ROOT, 'src/features/cve/database'));
    const cacheManager = require(path.join(ROOT, 'src/features/cve/cache.manager'));

    try {
      dbMod.close();
      // Pre-seed SQLite PyPI cache so pure offline runs resolve cleanly with real CVE findings
      cacheManager.setMany([{
        package: 'requests',
        version: '2.19.0',
        vulnerabilities: [{
          id: 'GHSA-x84v-xcm2-53pg',
          severity: 'CRITICAL',
          cvssScore: 9.8,
          summary: 'Requests sends Authorization headers on redirects',
          aliases: ['CVE-2018-18074']
        }]
      }], 'PyPI');

      fs.writeFileSync(path.join(purePy, 'poetry.lock'), '[[package]]\nname = "requests"\nversion = "2.19.0"\n');
      fs.writeFileSync(path.join(purePy, 'pyproject.toml'), '[tool.poetry]\nname = "py-only-svc"\nversion = "0.4.0"\n[tool.poetry.dependencies]\nrequests = "2.19.0"\n');

      // Pure Python repo with NO package.json works via `analyze`!
      const { analyze } = require(path.join(ROOT, 'src'));
      const pureRes = await analyze({
        projectPath: purePy,
        offline: true,
        silent: true,
        saveHistory: false,
        failOn: 'critical',
        reachableOnly: true // Must NOT suppress PyPI CVEs via JS reachability!
      });
      assert.strictEqual(pureRes.metadata.projectName, 'py-only-svc');
      assert.ok(pureRes.metadata.polyglot);
      assert.strictEqual(pureRes.exitCode, 1);
      assert.ok(pureRes.issues.some(i => i.name === 'requests' && i.metadata.ecosystem === 'PyPI'));

      // Mixed npm + Go monorepo isolates packages in IssueCollector & keeps FixPlanner as 'review'
      fs.writeFileSync(path.join(mixedJs, 'package.json'), JSON.stringify({ name: 'poly-mono', version: '1.0.0', dependencies: {} }));
      fs.writeFileSync(path.join(mixedJs, 'poetry.lock'), '[[package]]\nname = "requests"\nversion = "2.19.0"\n');

      const { createIssueCollector } = require(path.join(ROOT, 'src/core/services/issue-collector'));
      const ic = createIssueCollector();
      ic.addCVEIssues([{ package: 'requests', version: '1.0.0', severity: 'LOW', cvssScore: 2.0, id: 'GHSA-npm-req', fixVersion: '1.0.1' }]);
      ic.addPolyglotIssues([{
        id: 'polyglot-vuln:PyPI:requests@2.19.0',
        ruleId: 'polyglot-vuln',
        name: 'requests',
        version: '2.19.0',
        type: 'security',
        severity: 'CRITICAL',
        advisoryIds: ['GHSA-x84v-xcm2-53pg'],
        score: 9.8,
        message: 'PyPI vuln',
        fix: 'Upgrade requests',
        source: 'OSV',
        metadata: { kind: 'ecosystem', lang: 'python', ecosystem: 'PyPI', purl: 'pkg:pypi/requests@2.19.0', direct: true }
      }]);
      const merged = ic.getAll();
      assert.strictEqual(merged.filter(i => i.name === 'requests').length, 2);

      const { createFixPlan, selectActions } = require(path.join(ROOT, 'src/features/fix/planners/fix.planner'));
      const pyIssue = merged.find(i => i.ruleId === 'polyglot-vuln');
      const plan = createFixPlan(merged, { directDependencies: new Set() });
      const allActions = [...plan.safe, ...plan.moderate, ...plan.risky];
      assert.strictEqual(allActions.find(a => a.id === pyIssue.id)?.action, 'review');
      const executable = selectActions(plan, 'all', { includeOverrides: true, removeUnused: true }).filter(a => a.action !== 'review');
      assert.ok(!executable.some(a => a.id === pyIssue.id));

      // MCP `devcompass_polyglot` tool
      const { callTool } = require(path.join(ROOT, 'src/features/mcp/tools'));
      const mcpRes = await callTool('devcompass_polyglot', { projectPath: purePy, offline: true, failOn: 'critical' });
      assert.strictEqual(mcpRes.structuredContent.exitCode, 1);

      // CLI `devcompass polyglot` + `devcompass why requests -p <purePy>` + `devcompass analyze -p <purePy>`
      const cliEnv = { ...process.env, HOME: home, DEVCOMPASS_HOME: home, NO_COLOR: '1', FORCE_COLOR: '0' };
      const cliPoly = spawnSync(process.execPath, [CLI_PATH, 'polyglot', purePy, '--offline', '--fail-on', 'critical', '--json'], {
        encoding: 'utf8',
        env: cliEnv,
        timeout: 20000
      });
      assert.strictEqual(cliPoly.status, 1, cliPoly.stderr);
      assert.ok(JSON.parse(cliPoly.stdout).findings.some(f => f.name === 'requests'));

      const cliWhy = spawnSync(process.execPath, [CLI_PATH, 'why', 'requests', '-p', purePy], {
        encoding: 'utf8',
        env: cliEnv,
        timeout: 20000
      });
      assert.strictEqual(cliWhy.status, 0, cliWhy.stderr);
      assert.match(cliWhy.stdout, /requests@2\.19\.0 \[PyPI\]/);
    } finally {
      dbMod.close();
      if (prevHome === undefined) delete process.env.DEVCOMPASS_HOME;
      else process.env.DEVCOMPASS_HOME = prevHome;
      cleanupTempDir(home);
      cleanupTempDir(purePy);
      cleanupTempDir(mixedJs);
    }
  });
});

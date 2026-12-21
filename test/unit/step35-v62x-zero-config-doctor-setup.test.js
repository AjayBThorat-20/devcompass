// test/unit/step35-v62x-zero-config-doctor-setup.test.js
// Work Packages F & G (`v6.2.0`–`v6.2.3`):
// - DX-11..17: discoverRepository safety guards, symlinks outside scope, PM conflicts, frameworks
// - DX-01..28, DX-61: shared ScanPlan & zero-config comprehensive `scan` / bare `devcompass` across mixed repo
// - DX-29: `devcompass config --explain`
// - DX-56..59: `devcompass doctor` read-only default + opt-in `--fix`
// - DX-40..48, DX-64: `devcompass setup <cursor|claude|codex|vscode|ci>` preview, atomic merge, handshake, uninstall

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '../..');
const BIN = path.join(ROOT, 'bin', 'devcompass.js');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Step 35 (v6.2.x): Zero-Config Discovery, ScanPlan, Doctor & Agent Setup', () => {
  it('discoverRepository flags conflicting lockfiles, skips escaped symlinks, detects mixed ecosystems/frameworks, and guards bare home dir', () => {
    const { discoverRepository } = require(path.join(ROOT, 'src/core/discovery'));
    const proj = makeTempDir('devcompass-disc-proj-');
    const outside = makeTempDir('devcompass-disc-out-');

    try {
      assert.throws(() => discoverRepository('/'), /Refusing automatic discovery on filesystem root/i);

      fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({
        name: 'mixed-app',
        version: '1.0.0',
        packageManager: 'yarn@4.0.0',
        dependencies: { next: '15.0.0', lodash: '4.17.21' }
      }));
      fs.writeFileSync(path.join(proj, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {} }));
      fs.writeFileSync(path.join(proj, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n");
      fs.writeFileSync(path.join(proj, 'requirements.txt'), 'requests==2.31.0\n');
      fs.writeFileSync(path.join(proj, 'Dockerfile'), 'FROM node:22-alpine\nUSER 1000\nCMD ["node", "src/index.js"]\n');
      fs.writeFileSync(path.join(proj, 'tsconfig.json'), JSON.stringify({ compilerOptions: { paths: { '@/*': ['src/*'] } } }));
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'src/index.ts'), 'export const x = 1;\n');
      fs.symlinkSync(outside, path.join(proj, 'escaped-link'));

      const rep = discoverRepository(proj);
      assert.equal(rep.hasPackageJson, true);
      assert.ok(rep.frameworks.includes('Next.js'));
      assert.equal(rep.typeScript.enabled, true);
      assert.equal(rep.typeScript.hasPathAliases, true);
      assert.ok(rep.ecosystems.nonJs.some(e => e.id === 'pypi' && e.lang === 'python'));
      assert.equal(rep.containers.dockerfiles.length, 1);
      assert.ok(rep.conflicts.length >= 2, 'must surface multiple lockfiles + packageManager mismatch');
      assert.ok(rep.limitations.some(l => /escaped-link.*outside project root/i.test(l)));
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('DX-61 & DX-29: zero-config `devcompass scan`, bare `devcompass`, `discover`, and `config --explain` run unified ScanPlan cleanly', () => {
    const proj = makeTempDir('devcompass-scan-mixed-');
    const home = makeTempDir('devcompass-scan-home-');
    const env = { ...process.env, HOME: home, DEVCOMPASS_HOME: home, NO_COLOR: '1', FORCE_COLOR: '0' };

    try {
      fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({
        name: 'mixed-scan',
        version: '1.0.0',
        license: 'MIT',
        dependencies: { express: '4.18.2' }
      }));
      fs.writeFileSync(path.join(proj, 'package-lock.json'), JSON.stringify({
        name: 'mixed-scan',
        version: '1.0.0',
        lockfileVersion: 3,
        packages: {
          '': { name: 'mixed-scan', version: '1.0.0', license: 'MIT', dependencies: { express: '4.18.2' } },
          'node_modules/express': { version: '4.18.2', license: 'MIT' }
        }
      }));
      fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
      fs.writeFileSync(path.join(proj, 'src/index.js'), 'const e = require("express");\nmodule.exports = e;\n');
      fs.writeFileSync(path.join(proj, 'requirements.txt'), 'flask==2.3.0\n');
      fs.writeFileSync(path.join(proj, 'Dockerfile'), 'FROM node:latest\nCMD ["node", "src/index.js"]\n');

      // 1. discover --json
      const discCli = spawnSync(process.execPath, [BIN, 'discover', proj, '--json'], { encoding: 'utf8', env });
      assert.equal(discCli.status, 0, discCli.stderr);
      const discPlan = JSON.parse(discCli.stdout);
      assert.equal(discPlan.effectiveOptions.includeContainer, true);
      assert.equal(discPlan.effectiveOptions.includePolyglot, true);
      assert.equal(discPlan.effectiveOptions.includeUnusedCode, true);

      // 2. scan --offline --json runs all detected engines automatically
      const scanCli = spawnSync(process.execPath, [BIN, 'scan', proj, '--offline', '--json'], { encoding: 'utf8', env });
      assert.equal(scanCli.status, 0, scanCli.stderr);
      const scanJson = JSON.parse(scanCli.stdout);
      assert.ok(scanJson.metadata.container, 'mixed repo scan must activate container');
      assert.ok(scanJson.metadata.polyglot, 'mixed repo scan must activate polyglot');
      assert.ok(scanJson.metadata.scanPlan.zeroConfig);
      assert.ok(scanJson.issues.some(i => i.ruleId?.startsWith('container-')));

      // 3. Bare `devcompass` with zero args runs default zero-config comprehensive scan without interactive menus
      const bareCli = spawnSync(process.execPath, [BIN], { cwd: proj, encoding: 'utf8', env });
      assert.equal(bareCli.status, 0, bareCli.stderr);
      assert.match(bareCli.stdout, /DevCompass/i);

      // 4. `config --explain --json`
      fs.writeFileSync(path.join(proj, 'devcompass.config.json'), JSON.stringify({ failOn: { severity: 'high' } }));
      const explainCli = spawnSync(process.execPath, [BIN, 'config', '--explain', '-p', proj, '--json'], { encoding: 'utf8', env });
      assert.equal(explainCli.status, 0, explainCli.stderr);
      const exp = JSON.parse(explainCli.stdout);
      assert.equal(exp.configFound, true);
      assert.equal(exp.effectivePolicy.effectiveFailOn, 'high');
      assert.equal(exp.effectivePolicy.origins.failOn, 'project');
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('DX-56..59: `devcompass doctor` stays read-only by default and tightens perms only on opt-in `--fix`', async () => {
    const { runDoctor } = require(path.join(ROOT, 'src/features/doctor'));
    const home = makeTempDir('devcompass-doc-home-');
    const proj = makeTempDir('devcompass-doc-proj-');
    const prevHome = process.env.DEVCOMPASS_HOME;
    process.env.DEVCOMPASS_HOME = home;
    try {
      fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'doc-app', version: '1.0.0' }));
      if (process.platform !== 'win32') {
        fs.chmodSync(home, 0o755);

        const readOnlyRep = await runDoctor({ projectPath: proj, silent: true });
        assert.equal(readOnlyRep.readOnly, true);
        assert.equal(readOnlyRep.ok, false);
        assert.equal(fs.statSync(home).mode & 0o777, 0o755, 'read-only doctor must not mutate filesystem');

        const fixedRep = await runDoctor({ projectPath: proj, fix: true, silent: true });
        assert.equal(fixedRep.readOnly, false);
        assert.equal(fixedRep.ok, true);
        assert.equal(fs.statSync(home).mode & 0o777, 0o700);
      } else {
        const readOnlyRep = await runDoctor({ projectPath: proj, silent: true });
        assert.equal(readOnlyRep.readOnly, true);
        assert.ok(readOnlyRep.runtime && readOnlyRep.storage);

        const fixedRep = await runDoctor({ projectPath: proj, fix: true, silent: true });
        assert.equal(fixedRep.readOnly, false);
        assert.equal(fixedRep.ok, true);
      }
    } finally {
      try { require(path.join(ROOT, 'src/features/cve/snapshot-store')).close(); } catch { /* ignore */ }
      try { require(path.join(ROOT, 'src/features/cve/database')).close(); } catch { /* ignore */ }
      if (prevHome === undefined) delete process.env.DEVCOMPASS_HOME;
      else process.env.DEVCOMPASS_HOME = prevHome;
      for (const dir of [home, proj]) {
        try {
          fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        } catch (err) {
          if (err?.code !== 'EPERM' && err?.code !== 'EBUSY') throw err;
        }
      }
    }
  });

  it('DX-40..48 & DX-64: `setup` previews without --yes, preserves unrelated entries, verifies handshake, and uninstalls cleanly across JSON, TOML & CI', async () => {
    const { runSetup } = require(path.join(ROOT, 'src/features/setup'));
    const proj = makeTempDir('devcompass-setup-proj-');
    try {
      fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'setup-app', version: '1.0.0' }));

      // Cursor with pre-existing unrelated MCP server
      fs.mkdirSync(path.join(proj, '.cursor'), { recursive: true });
      const origCursor = { mcpServers: { otherTool: { command: 'node', args: ['other.js'] } } };
      fs.writeFileSync(path.join(proj, '.cursor/mcp.json'), JSON.stringify(origCursor, null, 2));

      // Without --yes, only previews without mutating file
      const previewRes = await runSetup('cursor', { projectPath: proj, silent: true });
      assert.equal(previewRes.previewOnly, true);
      assert.equal(previewRes.applied, false);
      assert.equal(JSON.parse(fs.readFileSync(path.join(proj, '.cursor/mcp.json'), 'utf8')).mcpServers.devcompass, undefined);

      // Apply with --yes
      const installCursor = await runSetup('cursor', { projectPath: proj, yes: true, silent: true });
      assert.equal(installCursor.applied, true);
      assert.equal(installCursor.handshake.ok, true);
      assert.ok(fs.existsSync(installCursor.backupPath));
      const updatedCursor = JSON.parse(fs.readFileSync(path.join(proj, '.cursor/mcp.json'), 'utf8'));
      assert.ok(updatedCursor.mcpServers.otherTool, 'pre-existing server must survive install');
      assert.ok(updatedCursor.mcpServers.devcompass.args.includes('--allowed-root'));
      assert.ok(updatedCursor.mcpServers.devcompass.args.some(a => /^devcompass@\d+\.\d+\.\d+/.test(a)), 'version must be pinned');

      // Uninstall preserves pre-existing server
      const uninstallCursor = await runSetup('cursor', { projectPath: proj, uninstall: true, yes: true, silent: true });
      assert.equal(uninstallCursor.applied, true);
      const afterUninstallCursor = JSON.parse(fs.readFileSync(path.join(proj, '.cursor/mcp.json'), 'utf8'));
      assert.ok(afterUninstallCursor.mcpServers.otherTool, 'pre-existing server must survive uninstall');
      assert.equal(afterUninstallCursor.mcpServers.devcompass, undefined);

      // Codex TOML preserving unrelated section & comments
      fs.mkdirSync(path.join(proj, '.codex'), { recursive: true });
      fs.writeFileSync(path.join(proj, '.codex/config.toml'), '# User config\nmodel = "o3"\n\n[mcp_servers.git]\ncommand = "git-mcp"\n');
      await runSetup('codex', { projectPath: proj, yes: true, silent: true });
      const installedToml = fs.readFileSync(path.join(proj, '.codex/config.toml'), 'utf8');
      assert.match(installedToml, /\[mcp_servers\.git\]/);
      assert.match(installedToml, /\[mcp_servers\.devcompass\]/);

      await runSetup('codex', { projectPath: proj, uninstall: true, yes: true, silent: true });
      const cleanedToml = fs.readFileSync(path.join(proj, '.codex/config.toml'), 'utf8');
      assert.match(cleanedToml, /\[mcp_servers\.git\]/);
      assert.doesNotMatch(cleanedToml, /\[mcp_servers\.devcompass\]/);

      // Minimal CI workflow generation
      const ciRes = await runSetup('ci', { projectPath: proj, yes: true, silent: true });
      assert.equal(ciRes.applied, true);
      const ymlText = fs.readFileSync(path.join(proj, '.github/workflows/devcompass.yml'), 'utf8');
      assert.match(ymlText, /permissions:\n\s+contents: read/);
      assert.match(ymlText, /scan --fail-on high --format sarif/);
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });
});

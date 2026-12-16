const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');

function stripAnsi(str) {
  return String(str).replace(/\x1B\[[0-9;]*m/g, '');
}

function supportsSymlinks() {
  const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-symlink-probe-'));
  try {
    const target = path.join(probeDir, 'target.txt');
    const link = path.join(probeDir, 'link.txt');
    fs.writeFileSync(target, 'probe');
    fs.symlinkSync(target, link, 'file');
    return true;
  } catch (err) {
    if (process.platform === 'win32' && err?.code === 'EPERM') return false;
    throw err;
  } finally {
    fs.rmSync(probeDir, { recursive: true, force: true });
  }
}

const CAN_CREATE_SYMLINKS = supportsSymlinks();

describe('Step 18: multi-PM backups, symlink guards, atomic DB & strict .d.ts', () => {
  it('BackupManager & BackupRestorer support pnpm-lock.yaml and block symlink traversal', async () => {
    const BackupManager = require(path.join(ROOT, 'src/shared/utils/backup-manager'));
    const BackupRestorer = require(path.join(ROOT, 'src/shared/utils/backup-restorer'));

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-bkp-sec-'));
    const projectDir = path.join(tmpRoot, 'proj');
    const outsideDir = path.join(tmpRoot, 'outside');
    const outsideSecretDir = path.join(outsideDir, 'secret-dir');
    const outsideTargetFile = path.join(outsideDir, 'outside.txt');

    try {
      fs.mkdirSync(projectDir, { recursive: true });
      fs.mkdirSync(outsideSecretDir, { recursive: true });
      fs.writeFileSync(path.join(outsideSecretDir, 'keep.txt'), 'safe');
      fs.writeFileSync(outsideTargetFile, 'DO_NOT_OVERWRITE');

      fs.writeFileSync(path.join(projectDir, 'package.json'), JSON.stringify({ name: 'pnpm-proj', version: '1.0.0' }));
      fs.writeFileSync(path.join(projectDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\noriginal: true\n');

      const manager = new BackupManager(projectDir);
      const restorer = new BackupRestorer(projectDir);

      const backupPath = await manager.createBackup('pre-fix');
      assert.ok(backupPath);
      const backupName = path.basename(backupPath);
      const info = await manager.getBackupInfo(backupName);
      assert.equal(info.metadata.filesBackedUp.includes('package.json'), true);
      assert.equal(info.metadata.filesBackedUp.includes('pnpm-lock.yaml'), true);

      // Mutate both manifest and pnpm lockfile, then restore
      fs.writeFileSync(path.join(projectDir, 'package.json'), JSON.stringify({ name: 'pnpm-proj', version: '2.0.0' }));
      fs.writeFileSync(path.join(projectDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\noriginal: false\n');
      const restored = await restorer.restore(backupName);
      assert.equal(restored.success, true);
      assert.equal(restored.filesRestored.includes('pnpm-lock.yaml'), true);
      assert.match(fs.readFileSync(path.join(projectDir, 'pnpm-lock.yaml'), 'utf8'), /original: true/);

      if (CAN_CREATE_SYMLINKS) {
        // Place a symlink entry inside .devcompass-backups pointing outside -> must be ignored/rejected
        const evilLink = path.join(projectDir, '.devcompass-backups', 'evil-link');
        fs.symlinkSync(outsideSecretDir, evilLink, 'dir');
        assert.equal(manager.resolveBackupPath('evil-link'), null);
        assert.equal(restorer.resolveBackupPath('evil-link'), null);
        const listed = await manager.listBackups();
        assert.equal(listed.some((b) => b.name === 'evil-link'), false);
        await assert.rejects(() => manager.deleteBackup('evil-link'), /Invalid backup name/);
        assert.equal(fs.existsSync(path.join(outsideSecretDir, 'keep.txt')), true);
      }

      // Place fix-sessions directory inside .devcompass-backups -> cleanOldBackups must never delete undo history
      const fixSessionsDir = path.join(projectDir, '.devcompass-backups', 'fix-sessions');
      fs.mkdirSync(path.join(fixSessionsDir, 'fix-123'), { recursive: true });
      fs.writeFileSync(path.join(fixSessionsDir, 'latest.json'), JSON.stringify({ sessionId: 'fix-123' }));
      await new Promise((resolve) => setTimeout(resolve, 15));
      const secondBackup = await manager.createBackup('second-backup');
      const secondBackupName = path.basename(secondBackup);
      await manager.cleanOldBackups(1);
      assert.equal(fs.existsSync(path.join(fixSessionsDir, 'latest.json')), true);

      if (CAN_CREATE_SYMLINKS) {
        // Replace project pnpm-lock.yaml with symlink outside -> BackupRestorer must refuse overwriting through symlink
        fs.unlinkSync(path.join(projectDir, 'pnpm-lock.yaml'));
        fs.symlinkSync(outsideTargetFile, path.join(projectDir, 'pnpm-lock.yaml'));
        const symRestore = await restorer.restore(secondBackupName);
        assert.equal(symRestore.success, true);
        assert.equal(symRestore.filesRestored.includes('pnpm-lock.yaml'), false);
        assert.equal(fs.readFileSync(outsideTargetFile, 'utf8'), 'DO_NOT_OVERWRITE');
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('FixSessionManager refuses symlinked snapshot sources and symlinked restore targets', { skip: !CAN_CREATE_SYMLINKS && 'Symlinks require Developer Mode/admin privileges on Windows' }, () => {
    const { FixSessionManager, restoreSession } = require(
      path.join(ROOT, 'src/features/fix/services/fix-session.service')
    );

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-fixsec-'));
    const projectDir = path.join(tmpRoot, 'proj');
    const outsideFile = path.join(tmpRoot, 'secret.txt');

    try {
      fs.mkdirSync(projectDir, { recursive: true });
      fs.writeFileSync(path.join(projectDir, 'package.json'), JSON.stringify({ name: 'sec-proj', version: '1.0.0' }));
      fs.writeFileSync(path.join(projectDir, 'index.js'), 'console.log(1);\n');
      fs.writeFileSync(outsideFile, 'SECRET_DATA');
      fs.symlinkSync(outsideFile, path.join(projectDir, 'linked-out.js'));

      const session = new FixSessionManager(projectDir);
      const id = session.start({ mode: 'safe' });

      assert.equal(session.snapshotFile(path.join(projectDir, 'linked-out.js')), false);
      assert.equal(session.snapshotFile(path.join(projectDir, 'index.js')), true);
      session.finalize();

      // Replace index.js with symlink pointing outside before restore -> must fail safely without clobbering outsideFile
      fs.unlinkSync(path.join(projectDir, 'index.js'));
      fs.symlinkSync(outsideFile, path.join(projectDir, 'index.js'));
      const res = restoreSession(projectDir, id);
      assert.equal(res.success, false);
      assert.equal(res.failed.some((f) => f.file === 'index.js'), true);
      assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'SECRET_DATA');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('cleanCommand unlinks symlinks directly without wiping external target directory contents', { skip: !CAN_CREATE_SYMLINKS && 'Symlinks require Developer Mode/admin privileges on Windows' }, async () => {
    const cleanCommand = require(path.join(ROOT, 'src/features/clean'));
    const OutputManager = require(path.join(ROOT, 'src/shared/utils/output-manager'));

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-cleansec-'));
    const projectDir = path.join(tmpRoot, 'proj');
    const outsideDir = path.join(tmpRoot, 'keep-me');
    const origLog = console.log;
    console.log = () => {};

    try {
      fs.mkdirSync(projectDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(outsideDir, 'precious.txt'), 'safe');

      const outMgr = new OutputManager(projectDir);
      const tempDir = outMgr.getPath('temp');
      fs.mkdirSync(tempDir, { recursive: true });
      fs.symlinkSync(outsideDir, path.join(tempDir, 'ext-link'), 'dir');

      await cleanCommand({ projectPath: projectDir, temp: true, force: true });
      assert.equal(fs.existsSync(path.join(tempDir, 'ext-link')), false);
      assert.equal(fs.existsSync(path.join(outsideDir, 'precious.txt')), true);
    } finally {
      console.log = origLog;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('aiDatabase.setDefaultProvider rolls back atomically on nonexistent provider', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-aidb-atom-'));
    try {
      const script = `
        const assert = require('node:assert/strict');
        const aiDatabase = require(${JSON.stringify(path.join(ROOT, 'src/features/ai/ai.database'))});
        aiDatabase.addProvider('openai', 'enc-key', 'gpt-4o-mini');
        aiDatabase.setDefaultProvider('openai');
        assert.throws(() => aiDatabase.setDefaultProvider('does-not-exist'), /not found/i);
        const def = aiDatabase.getDefaultProvider();
        assert.ok(def);
        assert.equal(def.provider, 'openai');
      `;
      const res = spawnSync(process.execPath, ['-e', script], {
        encoding: 'utf8',
        env: { ...process.env, HOME: tmpHome, DEVCOMPASS_HOME: tmpHome },
      });
      assert.equal(res.status, 0, res.stderr || res.stdout);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('backup restore reports pnpm install hint and types/index.d.ts exports structured types', async () => {
    const backupCmd = require(path.join(ROOT, 'src/features/backup'));
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-bkp-pm-'));
    const logs = [];
    const origLog = console.log;
    console.log = (...args) => logs.push(args.map(String).join(' '));

    try {
      fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'pm-bkp', version: '1.0.0' }));
      fs.writeFileSync(path.join(tmpDir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
      const BackupManager = require(path.join(ROOT, 'src/shared/utils/backup-manager'));
      const mgr = new BackupManager(tmpDir);
      const bkp = await mgr.createBackup('test');

      await backupCmd('restore', { path: tmpDir, name: path.basename(bkp), force: true });
      const text = stripAnsi(logs.join('\n'));
      assert.match(text, /pnpm-lock\.yaml/);
      assert.match(text, /Run "pnpm install"/);

      const dts = fs.readFileSync(path.join(ROOT, 'types/index.d.ts'), 'utf8');
      assert.match(dts, /export interface FixAction/);
      assert.match(dts, /export interface FixPlan/);
      assert.match(dts, /export interface PolicyMatch/);
      assert.match(dts, /export interface AnalyzeMetadata/);
    } finally {
      console.log = origLog;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

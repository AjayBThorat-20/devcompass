// src/shared/utils/backup-restorer.js

const fs = require('fs');
const path = require('path');

const ALLOWED_RESTORE_FILES = new Set([
  'package.json',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb'
]);

class BackupRestorer {
  constructor(projectPath) {
    this.projectPath = projectPath;
    this.backupDir = path.join(projectPath, '.devcompass-backups');
  }

  resolveBackupPath(backupName) {
    if (typeof backupName !== 'string' || !/^[a-zA-Z0-9._-]+$/.test(backupName)) return null;
    const resolved = path.join(this.backupDir, backupName);
    const relative = path.relative(this.backupDir, resolved);
    // See backup-manager.js's resolveBackupPath for why "." must be rejected too.
    if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return null;
    if (fs.existsSync(this.backupDir) && fs.existsSync(resolved)) {
      const lstat = fs.lstatSync(resolved);
      const realRoot = fs.realpathSync(this.backupDir);
      const realResolved = fs.realpathSync(resolved);
      const realRel = path.relative(realRoot, realResolved);
      if (lstat.isSymbolicLink() || realRel === '' || realRel.startsWith('..') || path.isAbsolute(realRel)) return null;
    }
    return resolved;
  }

  async backupExists(backupName) {
    const backupPath = this.resolveBackupPath(backupName);
    return !!backupPath && fs.existsSync(backupPath);
  }

  async getBackupInfo(backupName) {
    const backupPath = this.resolveBackupPath(backupName);
    if (!backupPath || !fs.existsSync(backupPath)) return null;
    const metadataPath = path.join(backupPath, 'metadata.json');
    let metadata = {};
    if (fs.existsSync(metadataPath)) { try { metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8')); } catch (e) { /* skip */ } }
    const files = {};
    fs.readdirSync(backupPath).forEach(file => { if (file !== 'metadata.json') files[file] = path.join(backupPath, file); });
    return { name: backupName, path: backupPath, metadata, files };
  }

  async restore(backupName) {
    try {
      const backupInfo = await this.getBackupInfo(backupName);
      if (!backupInfo) return { success: false, error: 'Backup not found' };

      const realProjectRoot = fs.realpathSync(this.projectPath);
      const declaredFiles = Array.isArray(backupInfo.metadata?.filesBackedUp)
        ? new Set(backupInfo.metadata.filesBackedUp)
        : null;
      const filesRestored = [];
      for (const [filename, filepath] of Object.entries(backupInfo.files)) {
        if (!filename || filename === '.' || filename === '..' || filename.includes('/') || filename.includes('\\')) continue;
        if (!ALLOWED_RESTORE_FILES.has(filename)) continue;
        if (declaredFiles && !declaredFiles.has(filename)) continue;
        const targetPath = path.resolve(this.projectPath, filename);
        const rel = path.relative(this.projectPath, targetPath);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
        const srcStat = fs.lstatSync(filepath);
        if (srcStat.isSymbolicLink() || !srcStat.isFile()) continue;
        if (fs.existsSync(targetPath)) {
          const targetStat = fs.lstatSync(targetPath);
          const realTarget = fs.realpathSync(targetPath);
          const realTargetRel = path.relative(realProjectRoot, realTarget);
          if (targetStat.isSymbolicLink() || !realTargetRel || realTargetRel.startsWith('..') || path.isAbsolute(realTargetRel)) continue;
        }
        fs.copyFileSync(filepath, targetPath);
        filesRestored.push(filename);
      }
      return { success: true, filesRestored };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }
}

module.exports = BackupRestorer;

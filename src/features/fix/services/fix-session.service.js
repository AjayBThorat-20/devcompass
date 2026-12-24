// src/features/fix/services/fix-session.service.js
//
// Dedicated undo trail for `devcompass fix --migrate-syntax`, independent of
// the general `devcompass backup` system (which only ever covers
// package.json/package-lock.json). A session snapshots the *original*
// content of every file this fix run is about to rewrite — package.json,
// package-lock.json, and any source file touched by a syntax migration —
// so `devcompass fix undo` can put the project back exactly as it was.

const fs = require('fs');
const path = require('path');

class FixSessionManager {
  constructor(projectPath) {
    this.projectPath = projectPath;
    this.sessionsDir = path.join(projectPath, '.devcompass-backups', 'fix-sessions');
    this.sessionId = null;
    this.sessionDir = null;
    this.snapshotted = new Map(); // relativePath -> true, so a file is only ever snapshotted once per session (first write wins as "original")
    this.files = [];
  }

  start(metadata = {}) {
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    this.sessionId = `fix-${timestamp}`;
    this.sessionDir = path.join(this.sessionsDir, this.sessionId);
    fs.mkdirSync(this.sessionDir, { recursive: true });
    this.metadata = { ...metadata, startedAt: new Date().toISOString() };
    this._writeJournal('applying');
    return this.sessionId;
  }

  _writeJournal(status, extra = {}) {
    if (!this.sessionDir) return;
    const metadataPath = path.join(this.sessionDir, 'session.json');
    const tmpPath = `${metadataPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify({
      ...this.metadata,
      status,
      files: this.files,
      ...extra
    }, null, 2));
    fs.renameSync(tmpPath, metadataPath);
  }

  // Call this with the file's current on-disk (pre-fix) path, before it gets
  // overwritten. Safe to call more than once for the same file.
  snapshotFile(absoluteFilePath) {
    if (!this.sessionDir) throw new Error('FixSessionManager.start() must be called before snapshotFile()');

    const rawRelative = path.relative(this.projectPath, absoluteFilePath);
    if (!rawRelative || rawRelative.startsWith('..') || path.isAbsolute(rawRelative)) return false; // outside the project — refuse
    const relativePath = rawRelative.replace(/\\/g, '/');
    if (this.snapshotted.has(relativePath)) return true;
    if (!fs.existsSync(absoluteFilePath)) return false;
    const lstat = fs.lstatSync(absoluteFilePath);
    if (lstat.isSymbolicLink() || !lstat.isFile()) return false;
    const realProjectRoot = fs.realpathSync(this.projectPath);
    const realSource = fs.realpathSync(absoluteFilePath);
    const realRel = path.relative(realProjectRoot, realSource);
    if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) return false;

    const destPath = path.join(this.sessionDir, relativePath);
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.copyFileSync(absoluteFilePath, destPath);

    this.snapshotted.set(relativePath, true);
    this.files.push(relativePath);
    this._writeJournal('applying');
    return true;
  }

  finalize() {
    if (!this.sessionDir) return null;
    this._writeJournal('completed', { finishedAt: new Date().toISOString() });

    fs.mkdirSync(this.sessionsDir, { recursive: true });
    fs.writeFileSync(path.join(this.sessionsDir, 'latest.json'), JSON.stringify({ sessionId: this.sessionId }, null, 2));

    return this.sessionId;
  }

  hasSnapshots() {
    return this.files.length > 0;
  }
}

function resolveSessionPath(projectPath, sessionId) {
  if (typeof sessionId !== 'string' || !/^[a-zA-Z0-9._-]+$/.test(sessionId)) return null;
  const sessionsDir = path.join(projectPath, '.devcompass-backups', 'fix-sessions');
  const resolved = path.join(sessionsDir, sessionId);
  const relative = path.relative(sessionsDir, resolved);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return null;
  return resolved;
}

function getLatestSessionId(projectPath) {
  try {
    const latestPath = path.join(projectPath, '.devcompass-backups', 'fix-sessions', 'latest.json');
    if (!fs.existsSync(latestPath)) return null;
    return JSON.parse(fs.readFileSync(latestPath, 'utf8')).sessionId || null;
  } catch (error) {
    return null;
  }
}

// Restores every file recorded in the session back to its pre-fix content.
function restoreSession(projectPath, sessionId) {
  const sessionDir = resolveSessionPath(projectPath, sessionId);
  if (!sessionDir || !fs.existsSync(sessionDir)) return { success: false, error: 'Fix session not found' };

  const metadataPath = path.join(sessionDir, 'session.json');
  if (!fs.existsSync(metadataPath)) return { success: false, error: 'Fix session is missing its metadata' };

  let metadata;
  try {
    metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
  } catch (error) {
    return { success: false, error: 'Fix session metadata is corrupted' };
  }

  const realSessionRoot = fs.realpathSync(sessionDir);
  const realProjectRoot = fs.realpathSync(projectPath);
  const restored = [];
  const failed = [];
  for (const relativePath of metadata.files || []) {
    try {
      if (typeof relativePath !== 'string' || !relativePath) continue;
      const source = path.resolve(sessionDir, relativePath);
      const target = path.resolve(projectPath, relativePath);
      const relSource = path.relative(sessionDir, source);
      const relTarget = path.relative(projectPath, target);
      if (relSource.startsWith('..') || path.isAbsolute(relSource) || relTarget.startsWith('..') || path.isAbsolute(relTarget)) {
        failed.push({ file: relativePath, error: 'Refused unsafe path outside project directory' });
        continue;
      }
      const srcLstat = fs.lstatSync(source);
      const realSource = fs.realpathSync(source);
      const realRelSource = path.relative(realSessionRoot, realSource);
      if (srcLstat.isSymbolicLink() || !srcLstat.isFile() || !realRelSource || realRelSource.startsWith('..') || path.isAbsolute(realRelSource)) {
        failed.push({ file: relativePath, error: 'Refused unsafe or symlinked snapshot source' });
        continue;
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const realTargetParent = fs.realpathSync(path.dirname(target));
      const relParent = path.relative(realProjectRoot, realTargetParent);
      if (relParent.startsWith('..') || path.isAbsolute(relParent) || (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink())) {
        failed.push({ file: relativePath, error: 'Refused unsafe symlink target outside project directory' });
        continue;
      }
      fs.copyFileSync(source, target);
      restored.push(relativePath);
    } catch (error) {
      failed.push({ file: relativePath, error: error.message });
    }
  }

  return { success: failed.length === 0, restored, failed, metadata };
}

function restoreLatestSession(projectPath) {
  const sessionId = getLatestSessionId(projectPath);
  if (!sessionId) return { success: false, error: 'No fix session found — `devcompass fix --migrate-syntax` has not run yet in this project' };
  return { sessionId, ...restoreSession(projectPath, sessionId) };
}

function findPendingSessions(projectPath) {
  const sessionsDir = path.join(projectPath, '.devcompass-backups', 'fix-sessions');
  if (!fs.existsSync(sessionsDir)) return [];
  const pending = [];
  for (const entry of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const metaPath = path.join(sessionsDir, entry.name, 'session.json');
    if (!fs.existsSync(metaPath)) continue;
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      if (meta.status === 'applying') {
        pending.push({ sessionId: entry.name, startedAt: meta.startedAt || null, files: meta.files || [] });
      }
    } catch { /* ignore corrupted session */ }
  }
  return pending;
}

module.exports = { FixSessionManager, restoreSession, restoreLatestSession, getLatestSessionId, findPendingSessions };

// src/shared/utils/devcompass-home.js
// Centralizes the per-user state directory (~/.devcompass by default,
// overridable via DEVCOMPASS_HOME for CI, containers, or isolated test runs).

const fs = require('fs');
const os = require('os');
const path = require('path');

function getDevCompassHome() {
  return process.env.DEVCOMPASS_HOME || path.join(os.homedir(), '.devcompass');
}

function getCacheDir() {
  return path.join(getDevCompassHome(), 'cache');
}

function ensureSecureDir(dirPath = getDevCompassHome()) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  }
  try {
    fs.chmodSync(dirPath, 0o700);
  } catch { /* best-effort on filesystems without POSIX mode bits */ }
  return dirPath;
}

function secureFilePermissions(filePath, mode = 0o600) {
  try {
    if (filePath && fs.existsSync(filePath)) {
      fs.chmodSync(filePath, mode);
    }
  } catch { /* best-effort on filesystems without POSIX mode bits */ }
}

module.exports = { getDevCompassHome, getCacheDir, ensureSecureDir, secureFilePermissions };

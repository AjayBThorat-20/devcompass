// src/shared/utils/devcompass-home.js
// Centralizes the per-user state directory (~/.devcompass by default,
// overridable via DEVCOMPASS_HOME for CI, containers, or isolated test runs).

const os = require('os');
const path = require('path');

function getDevCompassHome() {
  return process.env.DEVCOMPASS_HOME || path.join(os.homedir(), '.devcompass');
}

function getCacheDir() {
  return path.join(getDevCompassHome(), 'cache');
}

module.exports = { getDevCompassHome, getCacheDir };

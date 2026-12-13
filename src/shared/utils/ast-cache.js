// src/shared/utils/ast-cache.js
//
// Persistent + in-memory content-addressed per-file AST analysis cache stored
// under ~/.devcompass/cache/ast/<projectHash>.json (respecting DEVCOMPASS_HOME).
// Avoids re-reading and re-parsing unchanged JS/TS/JSX/TSX source files across
// reachability and unused-code scans.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { version } = require('../../../package.json');
const { getCacheDir } = require('./devcompass-home');
const logger = require('./logger').default;

const AST_CACHE_VERSION = 1;
const MAX_AST_ENTRIES = 5000;
const AST_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function projectHash(projectPath) {
  return crypto.createHash('sha256').update(path.resolve(projectPath)).digest('hex').slice(0, 16);
}

function getAstCacheDir() {
  return path.join(getCacheDir(), 'ast');
}

function getAstCachePath(projectPath = process.cwd()) {
  return path.join(getAstCacheDir(), `${projectHash(projectPath)}.json`);
}

function writeAtomicJson(targetPath, payload) {
  const dir = path.dirname(targetPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tempPath = `${targetPath}.${process.pid}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(payload), 'utf8');
  try {
    fs.renameSync(tempPath, targetPath);
  } catch {
    if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
    fs.renameSync(tempPath, targetPath);
  }
}

function loadAstStore(cachePath) {
  try {
    if (!fs.existsSync(cachePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    if (!parsed || parsed.cacheVersion !== AST_CACHE_VERSION || parsed.toolVersion !== version) {
      return {};
    }
    if (!parsed.savedAt || Date.now() - Date.parse(parsed.savedAt) > AST_CACHE_TTL_MS) {
      return {};
    }
    return parsed.entries && typeof parsed.entries === 'object' ? parsed.entries : {};
  } catch (error) {
    logger.debug('AST cache load failed:', error.message);
    return {};
  }
}

/**
 * Creates a project-scoped per-file AST cache instance.
 * Automatically tracks hits, misses, and flushes atomic updates only when modified.
 */
function createAstProjectCache(projectPath = process.cwd(), { useCache = true } = {}) {
  const cachePath = getAstCachePath(projectPath);
  const entries = useCache ? loadAstStore(cachePath) : {};
  const contentMemo = new Map();
  let dirty = false;
  let hits = 0;
  let misses = 0;

  const readContentCached = (fullPath) => {
    if (contentMemo.has(fullPath)) return contentMemo.get(fullPath);
    const content = fs.readFileSync(fullPath, 'utf8');
    contentMemo.set(fullPath, content);
    return content;
  };

  const getOrCompute = (namespaceKey, relPath, fullPath, computeFn, options = {}) => {
    const { hydrate = (x) => x, dehydrate = (x) => x, extraKey = '' } = options;

    if (!useCache) {
      misses++;
      const content = readContentCached(fullPath);
      return { value: computeFn(content), hit: false };
    }

    let stats;
    try {
      stats = fs.statSync(fullPath);
    } catch {
      return { value: null, hit: false };
    }

    const size = stats.size;
    const mtimeMs = Math.trunc(stats.mtimeMs);
    const key = `${namespaceKey}:${relPath}`;
    const existing = entries[key];

    if (
      existing
      && existing.extraKey === extraKey
      && existing.size === size
      && existing.mtimeMs === mtimeMs
      && existing.data !== undefined
    ) {
      hits++;
      return { value: hydrate(existing.data), hit: true };
    }

    const content = readContentCached(fullPath);
    const sha256 = crypto.createHash('sha256').update(content).digest('hex');

    if (
      existing
      && existing.extraKey === extraKey
      && existing.sha256 === sha256
      && existing.data !== undefined
    ) {
      existing.size = size;
      existing.mtimeMs = mtimeMs;
      dirty = true;
      hits++;
      return { value: hydrate(existing.data), hit: true };
    }

    misses++;
    const result = computeFn(content);
    if (result !== null && result !== undefined) {
      entries[key] = {
        size,
        mtimeMs,
        sha256,
        extraKey,
        touchedAt: Date.now(),
        data: dehydrate(result)
      };
      dirty = true;
    }
    return { value: result, hit: false };
  };

  const flush = () => {
    if (!useCache || !dirty) return;
    try {
      const keys = Object.keys(entries);
      if (keys.length > MAX_AST_ENTRIES) {
        keys.sort((a, b) => (entries[a].touchedAt || 0) - (entries[b].touchedAt || 0));
        const removeCount = keys.length - MAX_AST_ENTRIES;
        for (let i = 0; i < removeCount; i++) delete entries[keys[i]];
      }
      writeAtomicJson(cachePath, {
        cacheVersion: AST_CACHE_VERSION,
        toolVersion: version,
        savedAt: new Date().toISOString(),
        entries
      });
      dirty = false;
    } catch (error) {
      logger.debug('AST cache flush failed:', error.message);
    }
  };

  return {
    getOrCompute,
    readContentCached,
    flush,
    getStats: () => ({ hits, misses, totalFiles: hits + misses })
  };
}

function clearAstCaches() {
  try {
    const dir = getAstCacheDir();
    if (!fs.existsSync(dir)) return 0;
    let count = 0;
    for (const file of fs.readdirSync(dir)) {
      if (file.endsWith('.json') || file.endsWith('.tmp')) {
        try { fs.unlinkSync(path.join(dir, file)); count++; } catch { /* ignore */ }
      }
    }
    return count;
  } catch {
    return 0;
  }
}

module.exports = {
  AST_CACHE_VERSION,
  getAstCacheDir,
  getAstCachePath,
  createAstProjectCache,
  clearAstCaches
};

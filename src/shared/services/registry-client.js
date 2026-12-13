// src/shared/services/registry-client.js

const httpClient = require('../utils/http-client');
const fs = require('fs');
const path = require('path');
const { RETRY } = require('../utils/constants');
const { getCacheDir } = require('../utils/devcompass-home');

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_CONCURRENCY = 5;
const REQUEST_TIMEOUT = 10000;
// Same exponential-backoff policy as nvd.client.js, read from the one shared
// constant so tuning retry behavior doesn't mean hunting down every client.
const MAX_RETRIES = RETRY.MAX_ATTEMPTS;
const INITIAL_RETRY_DELAY = RETRY.INITIAL_DELAY_MS;
const MAX_MEMORY_CACHE_SIZE = 1000;

class LRUCache {
  constructor(maxSize) { this.maxSize = maxSize; this.cache = new Map(); }
  get(key) { if (!this.cache.has(key)) return undefined; const value = this.cache.get(key); this.cache.delete(key); this.cache.set(key, value); return value; }
  set(key, value) { if (this.cache.has(key)) { this.cache.delete(key); } else if (this.cache.size >= this.maxSize) { this.cache.delete(this.cache.keys().next().value); } this.cache.set(key, value); }
  has(key) { return this.cache.has(key); }
  clear() { this.cache.clear(); }
  get size() { return this.cache.size; }
}

const memoryCache = new LRUCache(MAX_MEMORY_CACHE_SIZE);
const notFoundSet = new Set();

function ensureCacheDir() { try { const dir = getCacheDir(); if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true }); } catch (e) { /* silent */ } }

function getCachePath(packageName) {
  const safeName = packageName.replace(/\//g, '__').replace(/@/g, '_at_');
  return path.join(getCacheDir(), `${safeName}.json`);
}

function isCacheValid(cachePath) {
  try {
    if (!fs.existsSync(cachePath)) return false;
    const stats = fs.statSync(cachePath);
    if (Date.now() - stats.mtimeMs > CACHE_TTL_MS) { fs.unlinkSync(cachePath); return false; }
    return true;
  } catch (error) { return false; }
}

function extractSupplyChainMetadata(data, latest) {
  const versionMap = data.versions || {};
  const timeMap = data.time || {};
  const versionKeys = Object.keys(versionMap).filter(v => timeMap[v]);
  versionKeys.sort((a, b) => new Date(timeMap[a]).getTime() - new Date(timeMap[b]).getTime());

  const latestKey = latest && versionMap[latest] ? latest : versionKeys[versionKeys.length - 1];
  const latestMeta = latestKey ? versionMap[latestKey] : null;
  const latestIdx = latestKey ? versionKeys.indexOf(latestKey) : -1;
  const prevKey = latestIdx > 0 ? versionKeys[latestIdx - 1] : (versionKeys.length >= 2 ? versionKeys[versionKeys.length - 2] : null);
  const prevMeta = prevKey && prevKey !== latestKey ? versionMap[prevKey] : null;

  const latestPublisher = latestMeta?._npmUser?.name || null;
  const priorPublishers = [];
  let priorHasProvenance = false;
  for (const vKey of versionKeys) {
    if (vKey === latestKey) continue;
    const verMeta = versionMap[vKey];
    const pub = verMeta?._npmUser?.name;
    if (pub && !priorPublishers.includes(pub)) priorPublishers.push(pub);
    if (verMeta?.dist?.attestations) priorHasProvenance = true;
  }

  const latestSize = typeof latestMeta?.dist?.unpackedSize === 'number' ? latestMeta.dist.unpackedSize : null;
  const prevSize = typeof prevMeta?.dist?.unpackedSize === 'number' ? prevMeta.dist.unpackedSize : null;
  const sizeJumpBytes = latestSize !== null && prevSize !== null ? latestSize - prevSize : 0;
  const sizeJumpRatio = latestSize !== null && prevSize !== null && prevSize >= 5000
    ? Number((latestSize / prevSize).toFixed(2))
    : null;
  const hasProvenance = !!(latestMeta?.dist?.attestations);
  const rawRepo = latestMeta?.repository ?? data.repository ?? null;
  const repositoryUrl = typeof rawRepo === 'string' ? rawRepo : (rawRepo?.url || null);

  return {
    latestPublisher,
    previousPublishers: priorPublishers.slice(-5),
    maintainerTransfer: !!(latestPublisher && priorPublishers.length > 0 && !priorPublishers.includes(latestPublisher)),
    latestPublishedAt: latestKey ? (timeMap[latestKey] || timeMap.modified || null) : (timeMap.modified || null),
    hasProvenance,
    provenanceDowngrade: !hasProvenance && priorHasProvenance,
    attestationUrl: latestMeta?.dist?.attestations?.url || null,
    integrity: latestMeta?.dist?.integrity || null,
    tarballUrl: latestMeta?.dist?.tarball || null,
    hasRepository: Boolean(repositoryUrl),
    repositoryUrl,
    createdAt: timeMap.created || null,
    versionCount: Object.keys(versionMap).length,
    unpackedSize: latestSize,
    prevUnpackedSize: prevSize,
    sizeJumpRatio,
    sizeJumpBytes
  };
}

function minimizePackageData(data) {
  if (!data) return null;
  const latest = data['dist-tags']?.latest || data.version;
  const latestMeta = latest && data.versions && typeof data.versions === 'object' ? data.versions[latest] : null;
  // `versions` lets the outdated check work out what a declared range would
  // actually install (the highest version satisfying it), not just "latest".
  // Deprecation and per-version license live under `versions[latest]` in npm
  // packuments, while keeping top-level fallbacks for synthetic/partial fixtures.
  return {
    name: data.name,
    version: latest,
    versions: Object.keys(data.versions || {}),
    license: latestMeta?.license ?? data.license,
    time: latest
      ? { modified: data.time?.modified, [latest]: data.time?.[latest] }
      : { modified: data.time?.modified },
    deprecated: latestMeta?.deprecated ?? data.deprecated,
    supplyChain: extractSupplyChainMetadata(data, latest)
  };
}

function readFromDiskCache(packageName) {
  try {
    const cachePath = getCachePath(packageName);
    if (!isCacheValid(cachePath)) return null;
    return JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  } catch (error) { return null; }
}

function writeToDiskCache(packageName, data) {
  try { ensureCacheDir(); fs.writeFileSync(getCachePath(packageName), JSON.stringify(minimizePackageData(data)), 'utf8'); }
  catch (error) { /* silent */ }
}

async function fetchWithRetry(url, retryCount = 0) {
  try {
    const response = await httpClient.get(url, {
      timeout: REQUEST_TIMEOUT,
      headers: { 'Accept': 'application/json', 'User-Agent': 'devcompass-cli' },
      validateStatus: (status) => status === 200 || status === 404
    });
    if (response.status === 404) return null;
    return response.data;
  } catch (error) {
    const status = error.response?.status;
    const isRetryable = status === 429 || !status || status >= 500;
    if (isRetryable && retryCount < MAX_RETRIES) {
      await new Promise(resolve => setTimeout(resolve, INITIAL_RETRY_DELAY * Math.pow(RETRY.BACKOFF_MULTIPLIER, retryCount)));
      return fetchWithRetry(url, retryCount + 1);
    }
    throw error;
  }
}

async function fetchPackage(packageName, useCache = true) {
  if (!packageName || typeof packageName !== 'string') return null;
  if (useCache && memoryCache.has(packageName)) return memoryCache.get(packageName);
  if (useCache) { const cached = readFromDiskCache(packageName); if (cached) { memoryCache.set(packageName, cached); return cached; } }
  try {
    const encodedName = encodeURIComponent(packageName).replace('%40', '@');
    const data = await fetchWithRetry(`https://registry.npmjs.org/${encodedName}`);
    if (data) {
      notFoundSet.delete(packageName);
      const minimized = minimizePackageData(data);
      if (useCache) {
        memoryCache.set(packageName, minimized);
        writeToDiskCache(packageName, data);
      }
      return minimized;
    }
    if (data === null) notFoundSet.add(packageName);
    return data;
  } catch (error) { return null; }
}

async function fetchBatch(packageNames, useCache = true) {
  if (!Array.isArray(packageNames)) return new Map();
  const results = new Map();
  const uniqueNames = [...new Set(packageNames.filter(n => n && typeof n === 'string'))];
  const queue = [...uniqueNames];
  const active = new Set();
  while (queue.length > 0 || active.size > 0) {
    while (active.size < MAX_CONCURRENCY && queue.length > 0) {
      const name = queue.shift();
      const promise = fetchPackage(name, useCache).then(data => { if (data) results.set(name, data); active.delete(promise); }).catch(() => active.delete(promise));
      active.add(promise);
    }
    if (active.size > 0) await Promise.race(active);
  }
  return results;
}

function isRegistryCacheFile(file) {
  // Keep shared analysis/ast/incremental caches and CISA KEV cache intact when clearing registry packuments.
  if (!file.endsWith('.json') || file.endsWith('-analysis-cache.json') || file === 'cisa-kev.json') {
    return false;
  }
  try {
    return fs.statSync(path.join(getCacheDir(), file)).isFile();
  } catch {
    return false;
  }
}

function clearCache() {
  memoryCache.clear();
  notFoundSet.clear();
  try {
    const dir = getCacheDir();
    if (fs.existsSync(dir)) {
      fs.readdirSync(dir).forEach(file => {
        if (isRegistryCacheFile(file)) {
          try { fs.unlinkSync(path.join(dir, file)); } catch (e) { /* silent */ }
        }
      });
    }
  } catch (error) { /* silent */ }
}

function getCacheStats() {
  let diskCount = 0, diskSize = 0;
  const dir = getCacheDir();
  try {
    if (fs.existsSync(dir)) {
      fs.readdirSync(dir).forEach(file => {
        if (isRegistryCacheFile(file)) {
          diskCount++; diskSize += fs.statSync(path.join(dir, file)).size;
        }
      });
    }
  } catch (error) { /* silent */ }
  return { memoryCount: memoryCache.size, diskCount, diskSizeMB: (diskSize / (1024 * 1024)).toFixed(2), cacheDir: dir };
}

async function fetchRawPackument(packageName) {
  if (!packageName || typeof packageName !== 'string') {
    return { found: null, packument: null, error: 'Package name must be a non-empty string' };
  }
  try {
    const encodedName = encodeURIComponent(packageName).replace('%40', '@');
    const packument = await fetchWithRetry(`https://registry.npmjs.org/${encodedName}`);
    if (!packument) return { found: false, packument: null, error: null };
    return { found: true, packument, error: null };
  } catch (error) {
    return { found: null, packument: null, error: error.message || 'Registry request failed' };
  }
}

function wasNotFound(packageName) {
  return notFoundSet.has(packageName);
}

module.exports = {
  fetchPackage,
  fetchBatch,
  clearCache,
  getCacheStats,
  minimizePackageData,
  fetchRawPackument,
  extractSupplyChainMetadata,
  wasNotFound
};
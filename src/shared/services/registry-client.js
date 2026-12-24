// src/shared/services/registry-client.js

const httpClient = require('../utils/http-client');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { RETRY } = require('../utils/constants');
const { getCacheDir } = require('../utils/devcompass-home');

const DEFAULT_REGISTRY_URL = 'https://registry.npmjs.org';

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

function normalizeRegistryBaseUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

function parseNpmrcContent(content) {
  const result = { registry: null, scoped: {} };
  if (!content || typeof content !== 'string') return result;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = line.slice(eqIdx + 1).trim().replace(/^['"]|['"]$/g, '');
    if (key === 'registry') {
      const normalized = normalizeRegistryBaseUrl(val);
      if (normalized) result.registry = normalized;
    } else if (/^@[a-z0-9._-]+:registry$/i.test(key)) {
      const scope = key.slice(0, key.indexOf(':')).toLowerCase();
      const normalized = normalizeRegistryBaseUrl(val);
      if (normalized) result.scoped[scope] = normalized;
    }
  }
  return result;
}

function readNpmrcFileSafe(filePath) {
  try {
    if (filePath && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
      return parseNpmrcContent(fs.readFileSync(filePath, 'utf8'));
    }
  } catch { /* ignore unreadable .npmrc */ }
  return { registry: null, scoped: {} };
}

function resolveRegistryConfig({ projectPath = process.cwd(), env = process.env } = {}) {
  let defaultRegistry = DEFAULT_REGISTRY_URL;
  const scopedRegistries = {};

  const homeDir = env?.HOME || os.homedir();
  const userConfigPath = env?.npm_config_userconfig || env?.NPM_CONFIG_USERCONFIG || path.join(homeDir, '.npmrc');
  const candidates = [userConfigPath];
  if (projectPath) {
    candidates.push(path.join(projectPath, '.npmrc'));
  }

  for (const cfgPath of candidates) {
    const parsed = readNpmrcFileSafe(cfgPath);
    if (parsed.registry) defaultRegistry = parsed.registry;
    Object.assign(scopedRegistries, parsed.scoped);
  }

  const envDefault = normalizeRegistryBaseUrl(env?.npm_config_registry || env?.NPM_CONFIG_REGISTRY);
  if (envDefault) defaultRegistry = envDefault;

  if (env && typeof env === 'object') {
    for (const [k, v] of Object.entries(env)) {
      const match = k.match(/^npm_config_(@[^:=]+):registry$/i);
      if (match) {
        const normalized = normalizeRegistryBaseUrl(v);
        if (normalized) scopedRegistries[match[1].toLowerCase()] = normalized;
      }
    }
  }

  return { registry: defaultRegistry, scopedRegistries };
}

function getRegistryUrlForPackage(packageName, { projectPath = process.cwd(), env = process.env, registryUrl = null } = {}) {
  const override = normalizeRegistryBaseUrl(registryUrl);
  if (override) return override;
  const cfg = resolveRegistryConfig({ projectPath, env });
  if (typeof packageName === 'string' && packageName.startsWith('@') && packageName.includes('/')) {
    const scope = packageName.slice(0, packageName.indexOf('/')).toLowerCase();
    if (cfg.scopedRegistries[scope]) return cfg.scopedRegistries[scope];
  }
  return cfg.registry || DEFAULT_REGISTRY_URL;
}

function ensureCacheDir() { try { const dir = getCacheDir(); if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true }); } catch (e) { /* silent */ } }

function getCachePath(packageName, registryBase = DEFAULT_REGISTRY_URL) {
  const safeName = packageName.replace(/\//g, '__').replace(/@/g, '_at_');
  if (registryBase && registryBase !== DEFAULT_REGISTRY_URL) {
    const regSlug = registryBase.replace(/[^a-zA-Z0-9._-]/g, '_');
    return path.join(getCacheDir(), `${regSlug}__${safeName}.json`);
  }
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

  const resolvedTimeMs = latestKey && timeMap[latestKey] ? Date.parse(timeMap[latestKey]) : NaN;
  const hasResolvedTime = Number.isFinite(resolvedTimeMs);
  const latestPublisher = latestMeta?._npmUser?.name || null;
  const priorPublishers = [];
  let priorHasProvenance = false;
  for (let idx = 0; idx < versionKeys.length; idx++) {
    const vKey = versionKeys[idx];
    if (vKey === latestKey) {
      if (latestIdx >= 0 && idx >= latestIdx) break;
      continue;
    }
    if (latestIdx >= 0 && idx >= latestIdx) break;
    if (hasResolvedTime) {
      const vTimeMs = Date.parse(timeMap[vKey]);
      if (Number.isFinite(vTimeMs) && vTimeMs >= resolvedTimeMs) continue;
    }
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

function readFromDiskCache(packageName, registryBase = DEFAULT_REGISTRY_URL) {
  try {
    const cachePath = getCachePath(packageName, registryBase);
    if (!isCacheValid(cachePath)) return null;
    return JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  } catch (error) { return null; }
}

function writeToDiskCache(packageName, data, registryBase = DEFAULT_REGISTRY_URL) {
  try { ensureCacheDir(); fs.writeFileSync(getCachePath(packageName, registryBase), JSON.stringify(minimizePackageData(data)), 'utf8'); }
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

async function fetchPackage(packageName, useCache = true, options = {}) {
  if (!packageName || typeof packageName !== 'string') return null;
  const registryBase = getRegistryUrlForPackage(packageName, options);
  const cacheKey = registryBase === DEFAULT_REGISTRY_URL ? packageName : `${registryBase}::${packageName}`;
  if (useCache && memoryCache.has(cacheKey)) return memoryCache.get(cacheKey);
  if (useCache) { const cached = readFromDiskCache(packageName, registryBase); if (cached) { memoryCache.set(cacheKey, cached); return cached; } }
  try {
    const encodedName = encodeURIComponent(packageName).replace('%40', '@');
    const data = await fetchWithRetry(`${registryBase}/${encodedName}`);
    if (data) {
      notFoundSet.delete(packageName);
      const minimized = minimizePackageData(data);
      if (useCache) {
        memoryCache.set(cacheKey, minimized);
        writeToDiskCache(packageName, data, registryBase);
      }
      return minimized;
    }
    if (data === null) notFoundSet.add(packageName);
    return data;
  } catch (error) { return null; }
}

async function fetchBatch(packageNames, useCache = true, options = {}) {
  if (!Array.isArray(packageNames)) return new Map();
  const results = new Map();
  const uniqueNames = [...new Set(packageNames.filter(n => n && typeof n === 'string'))];
  const queue = [...uniqueNames];
  const active = new Set();
  while (queue.length > 0 || active.size > 0) {
    while (active.size < MAX_CONCURRENCY && queue.length > 0) {
      const name = queue.shift();
      const promise = fetchPackage(name, useCache, options).then(data => { if (data) results.set(name, data); active.delete(promise); }).catch(() => active.delete(promise));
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

async function fetchRawPackument(packageName, options = {}) {
  if (!packageName || typeof packageName !== 'string') {
    return { found: null, packument: null, error: 'Package name must be a non-empty string' };
  }
  const registryBase = getRegistryUrlForPackage(packageName, options);
  try {
    const encodedName = encodeURIComponent(packageName).replace('%40', '@');
    const packument = await fetchWithRetry(`${registryBase}/${encodedName}`);
    if (!packument) return { found: false, packument: null, error: null, registryUrl: registryBase };
    return { found: true, packument, error: null, registryUrl: registryBase };
  } catch (error) {
    return { found: null, packument: null, error: error.message || 'Registry request failed', registryUrl: registryBase };
  }
}

function wasNotFound(packageName) {
  return notFoundSet.has(packageName);
}

module.exports = {
  DEFAULT_REGISTRY_URL,
  fetchPackage,
  fetchRawPackument,
  fetchBatch,
  clearCache,
  getCacheStats,
  minimizePackageData,
  extractSupplyChainMetadata,
  wasNotFound,
  parseNpmrcContent,
  resolveRegistryConfig,
  getRegistryUrlForPackage
};
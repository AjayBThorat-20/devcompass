// src/features/ecosystems/registry.js
//
// Extensible multi-language ecosystem registry for DevCompass v6.0.0+.
// Ships built-in zero-dependency adapters for Python (PyPI), Go, Rust (Cargo),
// and Java (Maven/Gradle), and supports custom third-party adapters via
// `registerEcosystemAdapter(adapter)`.

const pythonAdapter = require('./adapters/python.adapter');
const goAdapter = require('./adapters/go.adapter');
const rustAdapter = require('./adapters/rust.adapter');
const javaAdapter = require('./adapters/java.adapter');

const ADAPTER_ALIASES = {
  python: 'pypi',
  py: 'pypi',
  pip: 'pypi',
  poetry: 'pypi',
  uv: 'pypi',
  pypi: 'pypi',
  golang: 'go',
  go: 'go',
  rust: 'cargo',
  rs: 'cargo',
  cargo: 'cargo',
  'crates.io': 'cargo',
  java: 'maven',
  jvm: 'maven',
  kotlin: 'maven',
  maven: 'maven',
  gradle: 'maven'
};

const adapters = new Map();

function registerEcosystemAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object') {
    throw new Error('Ecosystem adapter must be an object');
  }
  for (const key of ['id', 'lang', 'osvEcosystem']) {
    if (typeof adapter[key] !== 'string' || !adapter[key].trim()) {
      throw new Error(`Ecosystem adapter missing required string property "${key}"`);
    }
  }
  if (typeof adapter.detect !== 'function' || typeof adapter.parse !== 'function') {
    throw new Error(`Ecosystem adapter "${adapter.id}" must implement detect(projectPath) and parse(projectPath)`);
  }
  adapters.set(adapter.id.toLowerCase(), adapter);
  return adapter;
}

registerEcosystemAdapter(pythonAdapter);
registerEcosystemAdapter(goAdapter);
registerEcosystemAdapter(rustAdapter);
registerEcosystemAdapter(javaAdapter);

function normalizeEcosystemFilter(langs) {
  if (!langs) return null;
  const raw = Array.isArray(langs) ? langs : String(langs).split(',');
  const resolved = new Set();
  for (const item of raw) {
    const clean = String(item || '').trim().toLowerCase();
    if (!clean) continue;
    const mapped = ADAPTER_ALIASES[clean] || clean;
    if (!adapters.has(mapped)) {
      const available = Array.from(adapters.keys()).join(', ');
      throw new Error(`Unknown ecosystem/language "${item}" (supported: ${available})`);
    }
    resolved.add(mapped);
  }
  return resolved.size > 0 ? resolved : null;
}

function getEcosystemAdapter(idOrAlias) {
  const clean = String(idOrAlias || '').trim().toLowerCase();
  return adapters.get(ADAPTER_ALIASES[clean] || clean) || null;
}

function listEcosystemAdapters() {
  return Array.from(adapters.values());
}

/**
 * Detects which registered language ecosystems have manifests/lockfiles under projectPath.
 */
function detectEcosystems(projectPath, { langs = null } = {}) {
  const filter = normalizeEcosystemFilter(langs);
  const detected = [];
  for (const adapter of adapters.values()) {
    if (filter && !filter.has(adapter.id)) continue;
    try {
      const files = adapter.detect(projectPath);
      if (Array.isArray(files) && files.length > 0) {
        detected.push({ adapter, files });
      }
    } catch { /* skip failing detector cleanly */ }
  }
  return detected;
}

module.exports = {
  registerEcosystemAdapter,
  getEcosystemAdapter,
  listEcosystemAdapters,
  detectEcosystems,
  normalizeEcosystemFilter
};

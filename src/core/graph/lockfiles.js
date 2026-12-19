// src/core/graph/lockfiles.js
//
// Zero-dependency lockfile parsers for Yarn (v1 classic & v2+ Berry),
// pnpm (v5-v9), and Bun (text bun.lock JSONC). All normalize into the same
// { packageManager, nodes, edges, roots } contract used by core/graph/index.js.

function unquote(value) {
  const s = String(value ?? '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

function splitNameAtVersion(id) {
  const clean = unquote(id);
  const at = clean.lastIndexOf('@');
  if (at <= 0) return null;
  return { name: clean.slice(0, at), version: clean.slice(at + 1) };
}

function normalizePnpmVersion(rawVersion) {
  if (!rawVersion) return null;
  let v = unquote(rawVersion);
  // Strip peer dependency suffixes: "4.17.1(qs@6.7.0)" -> "4.17.1"
  const parenIdx = v.indexOf('(');
  if (parenIdx !== -1) v = v.slice(0, parenIdx);
  // Strip link/workspace/file specifiers that don't represent a registry semver
  if (v.startsWith('link:') || v.startsWith('workspace:') || v.startsWith('file:')) return null;
  return v.trim() || null;
}

function parsePnpmPkgKey(rawKey) {
  let key = unquote(rawKey).replace(/:$/, '');
  if (key.startsWith('/')) key = key.slice(1);
  const parenIdx = key.indexOf('(');
  const base = parenIdx === -1 ? key : key.slice(0, parenIdx);
  // v6+ & v9 style: "@scope/name@1.2.3" or "name@1.2.3"
  const lastAt = base.lastIndexOf('@');
  if (lastAt > 0) {
    return {
      fullKey: key,
      name: base.slice(0, lastAt),
      version: base.slice(lastAt + 1)
    };
  }
  // v5 style: "@scope/name/1.2.3" or "name/1.2.3"
  const parts = base.split('/');
  if (base.startsWith('@') && parts.length >= 3) {
    return { fullKey: key, name: `${parts[0]}/${parts[1]}`, version: parts[2].split('_')[0] };
  }
  if (parts.length >= 2) {
    return { fullKey: key, name: parts[0], version: parts[1].split('_')[0] };
  }
  return null;
}

/**
 * Splits a comma-separated Yarn block header while respecting quotes.
 * Example: `"foo@^1 || ^2", foo@^1.5.0:` -> ['foo@^1 || ^2', 'foo@^1.5.0']
 */
function splitYarnHeaderSpecs(headerLine) {
  const trimmed = headerLine.trim().replace(/:$/, '');
  const specs = [];
  let current = '';
  let inQuotes = false;
  let quoteChar = '';
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if ((ch === '"' || ch === "'") && trimmed[i - 1] !== '\\') {
      if (!inQuotes) { inQuotes = true; quoteChar = ch; }
      else if (ch === quoteChar) { inQuotes = false; quoteChar = ''; }
      continue;
    }
    if (ch === ',' && !inQuotes) {
      if (current.trim()) specs.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) specs.push(current.trim());
  return specs;
}

function buildGraphFromRootDeps({ packageManager, rootSpecs, resolveEdgeTarget, getEntryDetails }) {
  const nodes = new Map();
  const edges = [];
  const edgeKeys = new Set();
  const roots = [];

  function ensureNode(id, name, version, { direct = false, dev = true, optional = true, license = null, hasInstallScript = false, paths = [], integrity = null } = {}) {
    if (!nodes.has(id)) {
      nodes.set(id, {
        id,
        name,
        version,
        paths: [],
        direct: !!direct,
        dev: !!dev,
        optional: !!optional,
        hasInstallScript: !!hasInstallScript,
        license: license || null,
        integrity: integrity || null
      });
    }
    const node = nodes.get(id);
    if (Array.isArray(paths)) {
      for (const p of paths) {
        if (p && !node.paths.includes(p)) node.paths.push(p);
      }
    }
    if (direct) node.direct = true;
    if (!dev) node.dev = false;
    if (!optional) node.optional = false;
    if (license && !node.license) node.license = license;
    if (hasInstallScript) node.hasInstallScript = true;
    if (integrity && !node.integrity) node.integrity = integrity;
    return node;
  }

  function addEdge(fromId, toId) {
    if (!toId || fromId === toId) return;
    const key = `${fromId}->${toId}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push([fromId, toId]);
  }

  // BFS queue carrying propagation flags so dev=false / optional=false dominate
  // whenever any non-dev / non-optional path reaches a node.
  const queue = [];
  const visitedState = new Set();

  function enqueue(parentKey, parentId, depName, depRange, isDev, isOptional, isDirect) {
    const target = resolveEdgeTarget(parentKey, depName, depRange);
    if (!target || !target.name || !target.version) return;
    const id = `${target.name}@${target.version}`;
    const details = getEntryDetails ? (getEntryDetails(target.key, target) || {}) : {};

    ensureNode(id, target.name, target.version, {
      direct: isDirect,
      dev: isDev,
      optional: isOptional,
      license: details.license || target.license || null,
      hasInstallScript: details.hasInstallScript || target.hasInstallScript || false,
      paths: details.paths || target.paths || (isDirect ? [`node_modules/${target.name}`] : []),
      integrity: details.integrity || target.integrity || null
    });

    addEdge(parentId, id);
    if (isDirect && !roots.includes(id)) roots.push(id);

    const stateKey = `${id}|${target.key || id}|${isDev ? 1 : 0}|${isOptional ? 1 : 0}`;
    if (visitedState.has(stateKey)) return;
    visitedState.add(stateKey);
    queue.push({ id, key: target.key || id, target, isDev, isOptional });
  }

  for (const rootDep of rootSpecs) {
    enqueue(null, 'root', rootDep.name, rootDep.range, !!rootDep.dev, !!rootDep.optional, true);
  }

  while (queue.length > 0) {
    const current = queue.shift();
    const deps = current.target.dependencies || {};
    const optDeps = current.target.optionalDependencies || {};
    for (const [depName, depRange] of Object.entries(deps)) {
      enqueue(current.key, current.id, depName, depRange, current.isDev, current.isOptional, false);
    }
    for (const [depName, depRange] of Object.entries(optDeps)) {
      enqueue(current.key, current.id, depName, depRange, current.isDev, true, false);
    }
  }

  return { packageManager, nodes, edges, roots };
}

function collectRootPackageSpecs(rootPkg, extraWorkspaces = []) {
  const specs = [];
  const collectFromPkg = (pkg) => {
    if (!pkg || typeof pkg !== 'object') return;
    for (const [name, range] of Object.entries(pkg.dependencies || {})) {
      specs.push({ name, range: String(range), dev: false, optional: false });
    }
    for (const [name, range] of Object.entries(pkg.optionalDependencies || {})) {
      specs.push({ name, range: String(range), dev: false, optional: true });
    }
    for (const [name, range] of Object.entries(pkg.devDependencies || {})) {
      specs.push({ name, range: String(range), dev: true, optional: false });
    }
  };
  collectFromPkg(rootPkg);
  for (const ws of extraWorkspaces) collectFromPkg(ws);
  return specs;
}

/**
 * Parses yarn.lock (both Classic v1 and Berry YAML formats).
 */
function parseYarnLock(content, rootPkg = {}) {
  if (!content || !content.trim()) return null;

  const bySpec = new Map();
  const byName = new Map();
  const lines = content.split(/\r?\n/);

  let currentSpecs = null;
  let currentEntry = null;
  let currentSubSection = null;
  let inMetadata = false;

  const commitCurrent = () => {
    if (!currentEntry || !currentEntry.version || !currentSpecs?.length) return;
    for (const rawSpec of currentSpecs) {
      const clean = unquote(rawSpec);
      const at = clean.lastIndexOf('@');
      if (at <= 0) continue;
      const name = clean.slice(0, at);
      const rawRange = clean.slice(at + 1).replace(/^(npm|patch|workspace):/, '');
      currentEntry.name = name;
      bySpec.set(`${name}@${rawRange}`, currentEntry);
      bySpec.set(`${name}@${clean.slice(at + 1)}`, currentEntry);
      if (!byName.has(name)) byName.set(name, []);
      if (!byName.get(name).includes(currentEntry)) byName.get(name).push(currentEntry);
    }
  };

  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const indent = line.search(/\S/);
    const trimmed = line.trim();

    if (indent === 0) {
      commitCurrent();
      currentSpecs = null;
      currentEntry = null;
      currentSubSection = null;
      inMetadata = false;

      if (trimmed === '__metadata:' || trimmed.startsWith('__metadata:')) {
        inMetadata = true;
        continue;
      }
      if (!trimmed.endsWith(':')) continue;
      currentSpecs = splitYarnHeaderSpecs(trimmed);
      currentEntry = { version: null, integrity: null, dependencies: {}, optionalDependencies: {} };
      continue;
    }

    if (inMetadata || !currentEntry) continue;

    if (indent <= 2) {
      if (trimmed === 'dependencies:' || trimmed === 'optionalDependencies:') {
        currentSubSection = trimmed.slice(0, -1);
        continue;
      }
      currentSubSection = null;
      const match = trimmed.match(/^version(?::\s*|\s+)(.+)$/);
      if (match) {
        currentEntry.version = unquote(match[1]);
        continue;
      }
      const integMatch = trimmed.match(/^integrity(?::\s*|\s+)(.+)$/);
      if (integMatch) {
        currentEntry.integrity = unquote(integMatch[1]);
      }
      continue;
    }

    if (currentSubSection && indent >= 4) {
      // Classic v1: `depName "range"` | Berry v2+: `depName: "npm:range"` or `"@scope/dep": ^1.0.0`
      const colonIdx = trimmed.indexOf(':');
      if (colonIdx !== -1 && (trimmed[colonIdx + 1] === ' ' || trimmed.endsWith(':'))) {
        const depName = unquote(trimmed.slice(0, colonIdx));
        const depRange = unquote(trimmed.slice(colonIdx + 1)).replace(/^npm:/, '');
        if (depName) currentEntry[currentSubSection][depName] = depRange;
      } else {
        const spaceMatch = trimmed.match(/^("[^"]+"|'[^']+'|\S+)\s+(.+)$/);
        if (spaceMatch) {
          currentEntry[currentSubSection][unquote(spaceMatch[1])] = unquote(spaceMatch[2]);
        }
      }
    }
  }
  commitCurrent();

  if (bySpec.size === 0) return null;

  const rootSpecs = collectRootPackageSpecs(rootPkg);
  // If root package.json doesn't declare dependencies (e.g. a lockfile-only check),
  // expose all parsed lockfile entries cleanly rather than returning 0 nodes.
  if (rootSpecs.length === 0) {
    for (const [name, entries] of byName.entries()) {
      for (const entry of entries) {
        rootSpecs.push({ name, range: entry.version, dev: false, optional: false });
      }
    }
  }

  return buildGraphFromRootDeps({
    packageManager: 'yarn',
    rootSpecs,
    resolveEdgeTarget(parentKey, depName, depRange) {
      const cleanRange = String(depRange || '').replace(/^npm:/, '');
      const resolved = bySpec.get(`${depName}@${cleanRange}`) || bySpec.get(`${depName}@${depRange}`) || byName.get(depName)?.[0];
      if (!resolved) return null;
      const parentName = parentKey ? parentKey.slice(0, parentKey.lastIndexOf('@')) : null;
      const candidatePaths = parentName && parentName !== depName
        ? [`node_modules/${depName}`, `node_modules/${parentName}/node_modules/${depName}`]
        : [`node_modules/${depName}`];
      return {
        key: `${depName}@${resolved.version}`,
        name: depName,
        version: resolved.version,
        integrity: resolved.integrity || null,
        dependencies: resolved.dependencies,
        optionalDependencies: resolved.optionalDependencies,
        paths: candidatePaths
      };
    }
  });
}

/**
 * Parses pnpm-lock.yaml (v5, v6, v9, single-project and workspace importers).
 */
function parsePnpmLock(content, rootPkg = {}) {
  if (!content || !content.trim()) return null;

  const lines = content.split(/\r?\n/);
  const importers = new Map(); // importerPath -> { dependencies: Map, devDependencies: Map, optionalDependencies: Map }
  const packageMeta = new Map(); // normalized pkgKey -> { name, version, dependencies, optionalDependencies, dev, optional, hasInstallScript }
  const snapshotDeps = new Map(); // fullKey -> { dependencies, optionalDependencies }

  const ensureImporter = (imp) => {
    if (!importers.has(imp)) {
      importers.set(imp, { dependencies: {}, devDependencies: {}, optionalDependencies: {} });
    }
    return importers.get(imp);
  };

  let topSection = null;
  let currentImporter = '.';
  let importerSection = null;
  let currentDepName = null;
  let currentPkgKey = null;
  let currentPkgSubSection = null;

  for (const rawLine of lines) {
    if (!rawLine.trim() || rawLine.trim().startsWith('#')) continue;
    const indent = rawLine.search(/\S/);
    const trimmed = rawLine.trim();

    if (indent === 0) {
      const key = trimmed.replace(/:.*$/, '');
      topSection = unquote(key);
      importerSection = topSection === 'dependencies' || topSection === 'devDependencies' || topSection === 'optionalDependencies' ? topSection : null;
      currentImporter = '.';
      currentDepName = null;
      currentPkgKey = null;
      currentPkgSubSection = null;
      continue;
    }

    if (topSection === 'importers') {
      if (indent === 2 && trimmed.endsWith(':')) {
        currentImporter = unquote(trimmed.slice(0, -1));
        importerSection = null;
        currentDepName = null;
        continue;
      }
      if (indent === 4 && (trimmed === 'dependencies:' || trimmed === 'devDependencies:' || trimmed === 'optionalDependencies:')) {
        importerSection = trimmed.slice(0, -1);
        currentDepName = null;
        continue;
      }
      if (indent === 6 && importerSection) {
        const colonIdx = trimmed.indexOf(':');
        if (colonIdx !== -1) {
          currentDepName = unquote(trimmed.slice(0, colonIdx));
          const val = unquote(trimmed.slice(colonIdx + 1));
          if (val && val !== '{}') {
            ensureImporter(currentImporter)[importerSection][currentDepName] = val;
          }
        }
        continue;
      }
      if (indent === 8 && importerSection && currentDepName && trimmed.startsWith('version:')) {
        const ver = unquote(trimmed.slice('version:'.length));
        if (ver) ensureImporter(currentImporter)[importerSection][currentDepName] = ver;
      }
      continue;
    }

    if (importerSection) {
      if (indent === 2) {
        const colonIdx = trimmed.indexOf(':');
        if (colonIdx !== -1) {
          currentDepName = unquote(trimmed.slice(0, colonIdx));
          const val = unquote(trimmed.slice(colonIdx + 1));
          if (val && val !== '{}') {
            ensureImporter('.')[importerSection][currentDepName] = val;
          }
        }
      } else if (indent === 4 && currentDepName && trimmed.startsWith('version:')) {
        const ver = unquote(trimmed.slice('version:'.length));
        if (ver) ensureImporter('.')[importerSection][currentDepName] = ver;
      }
      continue;
    }

    if (topSection === 'packages' || topSection === 'snapshots') {
      if (indent === 2 && trimmed.endsWith(':')) {
        const parsed = parsePnpmPkgKey(trimmed.slice(0, -1));
        currentPkgSubSection = null;
        if (!parsed) { currentPkgKey = null; continue; }
        currentPkgKey = parsed.fullKey;
        if (topSection === 'packages' && !packageMeta.has(currentPkgKey)) {
          packageMeta.set(currentPkgKey, {
            key: currentPkgKey,
            name: parsed.name,
            version: parsed.version,
            integrity: null,
            dependencies: {},
            optionalDependencies: {},
            dev: false,
            optional: false,
            hasInstallScript: false
          });
        }
        if (topSection === 'snapshots' && !snapshotDeps.has(currentPkgKey)) {
          snapshotDeps.set(currentPkgKey, { dependencies: {}, optionalDependencies: {} });
        }
        continue;
      }

      if (!currentPkgKey) continue;
      if (indent === 4) {
        if (trimmed === 'dependencies:' || trimmed === 'optionalDependencies:') {
          currentPkgSubSection = trimmed.slice(0, -1);
          continue;
        }
        if (trimmed.startsWith('resolution:')) {
          const inlineIntegrity = trimmed.match(/integrity:\s*([^},\s]+)/);
          if (inlineIntegrity && topSection === 'packages') {
            packageMeta.get(currentPkgKey).integrity = unquote(inlineIntegrity[1]);
            currentPkgSubSection = null;
          } else {
            currentPkgSubSection = 'resolution';
          }
          continue;
        }
        currentPkgSubSection = null;
        if (topSection === 'packages') {
          const pkg = packageMeta.get(currentPkgKey);
          if (trimmed === 'dev: true') pkg.dev = true;
          else if (trimmed === 'optional: true') pkg.optional = true;
          else if (trimmed === 'requiresBuild: true') pkg.hasInstallScript = true;
          else if (trimmed.startsWith('hasBin:') && trimmed.includes('true')) pkg.hasInstallScript = false; // bin != install script
        }
        continue;
      }

      if (indent >= 6 && currentPkgSubSection === 'resolution') {
        const colonIdx = trimmed.indexOf(':');
        if (colonIdx !== -1 && unquote(trimmed.slice(0, colonIdx)) === 'integrity' && topSection === 'packages') {
          const val = unquote(trimmed.slice(colonIdx + 1));
          if (val) packageMeta.get(currentPkgKey).integrity = val;
        }
        continue;
      }

      if (indent >= 6 && currentPkgSubSection) {
        const colonIdx = trimmed.indexOf(':');
        if (colonIdx !== -1) {
          const depName = unquote(trimmed.slice(0, colonIdx));
          const depVer = unquote(trimmed.slice(colonIdx + 1));
          if (topSection === 'snapshots') {
            snapshotDeps.get(currentPkgKey)[currentPkgSubSection][depName] = depVer;
          } else {
            packageMeta.get(currentPkgKey)[currentPkgSubSection][depName] = depVer;
          }
        }
      }
    }
  }

  if (importers.size === 0 && packageMeta.size === 0 && snapshotDeps.size === 0) return null;

  const rootSpecs = [];
  for (const [, imp] of importers.entries()) {
    for (const [name, ver] of Object.entries(imp.dependencies || {})) {
      rootSpecs.push({ name, range: ver, dev: false, optional: false });
    }
    for (const [name, ver] of Object.entries(imp.optionalDependencies || {})) {
      rootSpecs.push({ name, range: ver, dev: false, optional: true });
    }
    for (const [name, ver] of Object.entries(imp.devDependencies || {})) {
      rootSpecs.push({ name, range: ver, dev: true, optional: false });
    }
  }
  if (rootSpecs.length === 0) {
    rootSpecs.push(...collectRootPackageSpecs(rootPkg));
  }

  // Index packages by clean name@version and clean name as fallback
  const byFullKey = new Map([...packageMeta.entries()]);
  const byCleanId = new Map();
  for (const pkg of packageMeta.values()) {
    byCleanId.set(`${pkg.name}@${pkg.version}`, pkg);
  }
  for (const [fullKey, snap] of snapshotDeps.entries()) {
    const parsed = parsePnpmPkgKey(fullKey);
    if (!parsed) continue;
    if (!byFullKey.has(fullKey)) {
      byFullKey.set(fullKey, {
        key: fullKey,
        name: parsed.name,
        version: parsed.version,
        dependencies: snap.dependencies,
        optionalDependencies: snap.optionalDependencies,
        dev: false,
        optional: false,
        hasInstallScript: false
      });
    } else {
      const existing = byFullKey.get(fullKey);
      existing.dependencies = { ...existing.dependencies, ...snap.dependencies };
      existing.optionalDependencies = { ...existing.optionalDependencies, ...snap.optionalDependencies };
    }
    if (!byCleanId.has(`${parsed.name}@${parsed.version}`)) {
      byCleanId.set(`${parsed.name}@${parsed.version}`, byFullKey.get(fullKey));
    }
  }

  return buildGraphFromRootDeps({
    packageManager: 'pnpm',
    rootSpecs,
    resolveEdgeTarget(parentKey, depName, rawVer) {
      const cleanVer = normalizePnpmVersion(rawVer);
      if (!cleanVer) return null;
      const snapMatch = snapshotDeps.get(`${depName}@${rawVer}`) || snapshotDeps.get(`${depName}@${cleanVer}`);
      const pkgMatch = byFullKey.get(`${depName}@${rawVer}`) || byCleanId.get(`${depName}@${cleanVer}`);
      const pnpmStoreDir = `${depName.replace(/\//g, '+')}@${cleanVer}`;
      const storePath = `node_modules/.pnpm/${pnpmStoreDir}/node_modules/${depName}`;
      const candidatePaths = parentKey ? [storePath, `node_modules/${depName}`] : [`node_modules/${depName}`, storePath];
      return {
        key: pkgMatch?.key || `${depName}@${rawVer}`,
        name: depName,
        version: cleanVer,
        integrity: pkgMatch?.integrity || null,
        hasInstallScript: !!pkgMatch?.hasInstallScript,
        paths: candidatePaths,
        dependencies: snapMatch?.dependencies || pkgMatch?.dependencies || {},
        optionalDependencies: snapMatch?.optionalDependencies || pkgMatch?.optionalDependencies || {}
      };
    }
  });
}

function stripJsonCommentsAndTrailingCommas(text) {
  let out = '';
  let inString = false;
  let escapeNext = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];

    if (inString) {
      out += ch;
      if (escapeNext) { escapeNext = false; continue; }
      if (ch === '\\') { escapeNext = true; continue; }
      if (ch === '"') inString = false;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
      continue;
    }
    out += ch;
  }

  // Remove trailing commas before } or ] outside strings
  let final = '';
  inString = false;
  escapeNext = false;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i];
    if (inString) {
      final += ch;
      if (escapeNext) { escapeNext = false; continue; }
      if (ch === '\\') { escapeNext = true; continue; }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; final += ch; continue; }
    if (ch === ',') {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j++;
      if (out[j] === '}' || out[j] === ']') continue;
    }
    final += ch;
  }
  return final;
}

/**
 * Parses Bun text lockfile (`bun.lock`, JSONC format).
 */
function parseBunLock(content, rootPkg = {}) {
  if (!content || !content.trim()) return null;
  let data;
  try {
    data = JSON.parse(stripJsonCommentsAndTrailingCommas(content));
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object' || !data.packages || typeof data.packages !== 'object') {
    return null;
  }

  const workspaces = Object.values(data.workspaces || {});
  const rootSpecs = workspaces.length > 0
    ? collectRootPackageSpecs({}, workspaces)
    : collectRootPackageSpecs(rootPkg);

  const entries = data.packages;
  const trustedDeps = new Set(Array.isArray(data.trustedDependencies) ? data.trustedDependencies : []);
  const keyToInstallPath = (candidateKey, depName) => {
    if (!candidateKey.includes('/')) return [`node_modules/${depName}`];
    const parts = [];
    const tokens = candidateKey.split('/');
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i].startsWith('@') && i + 1 < tokens.length) {
        parts.push(`${tokens[i]}/${tokens[i + 1]}`);
        i++;
      } else {
        parts.push(tokens[i]);
      }
    }
    const nested = parts.map(p => `node_modules/${p}`).join('/');
    return nested === `node_modules/${depName}` ? [nested] : [nested, `node_modules/${depName}`];
  };
  const popLastBunPackage = (pathKey) => {
    const parts = pathKey.split('/');
    // Scoped packages occupy two slash segments: "@scope/name".
    if (parts.length >= 2 && parts[parts.length - 2].startsWith('@')) {
      parts.splice(-2, 2);
    } else {
      parts.pop();
    }
    return parts.join('/');
  };

  function lookupEntry(parentPathKey, depName) {
    // Bun stores nested copies under path-prefixed keys like "a/lodash" or "a/b/lodash"
    let base = parentPathKey && parentPathKey !== 'root' ? parentPathKey : '';
    while (true) {
      const candidateKey = base ? `${base}/${depName}` : depName;
      const tuple = entries[candidateKey];
      if (Array.isArray(tuple) && tuple[0]) {
        const parsed = splitNameAtVersion(tuple[0]);
        if (parsed) {
          const meta = tuple[2] && typeof tuple[2] === 'object' ? tuple[2] : {};
          return {
            key: candidateKey,
            name: parsed.name,
            version: parsed.version,
            integrity: (typeof tuple[3] === 'string' && tuple[3]) || meta.integrity || null,
            dependencies: meta.dependencies || {},
            optionalDependencies: meta.optionalDependencies || {},
            hasInstallScript: !!(meta.hasInstallScript || trustedDeps.has(parsed.name)),
            paths: keyToInstallPath(candidateKey, parsed.name),
            license: meta.license || null
          };
        }
      }
      if (!base) return null;
      base = popLastBunPackage(base);
    }
  }

  return buildGraphFromRootDeps({
    packageManager: 'bun',
    rootSpecs,
    resolveEdgeTarget(parentKey, depName) {
      return lookupEntry(parentKey, depName);
    }
  });
}

module.exports = {
  parseYarnLock,
  parsePnpmLock,
  parseBunLock,
  stripJsonCommentsAndTrailingCommas
};

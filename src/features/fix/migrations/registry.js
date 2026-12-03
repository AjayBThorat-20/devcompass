// src/features/fix/migrations/registry.js
//
// Deterministic, hand-verified codemods for known breaking API changes.
// Kept intentionally small — every entry here is a real, well-documented
// breaking change with a transform that's been checked against sample code.
// Anything not listed here falls back to the configured AI provider
// (see ai-migrator.js), which is why this list doesn't need to be exhaustive.

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Shared helper for packages whose major upgrade moved `<pkg>.sync(...)` to a
 * named export `<pkg>Sync(...)` and dropped the CJS/ESM default function export
 * (e.g. rimraf v4+, glob v9+, mkdirp v2+). Only rewrites when `.sync(` calls
 * appear so callback-style async call sites aren't silently mis-transformed.
 */
function rewriteDefaultAndSyncExport(content, pkgName, asyncName, syncName) {
  const pkgEscaped = escapeRegExp(pkgName);
  let varName = null;

  const cjsRe = new RegExp(`(const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*require\\(\\s*['"]${pkgEscaped}['"]\\s*\\)\\s*;?`);
  const esmRe = new RegExp(`import\\s+([A-Za-z_$][\\w$]*)\\s+from\\s+['"]${pkgEscaped}['"]\\s*;?`);

  const cjsMatch = content.match(cjsRe);
  const esmMatch = content.match(esmRe);
  if (cjsMatch) varName = cjsMatch[2];
  else if (esmMatch) varName = esmMatch[1];
  if (!varName) return null;

  const syncCallRe = new RegExp(`\\b${escapeRegExp(varName)}\\.sync\\s*\\(`, 'g');
  if (!syncCallRe.test(content)) return null;

  let next = content;
  if (cjsMatch) {
    next = next.replace(cjsRe, (_, decl) => `${decl} { ${asyncName}, ${syncName} } = require('${pkgName}');`);
  } else {
    next = next.replace(esmRe, () => `import { ${asyncName}, ${syncName} } from '${pkgName}';`);
  }

  next = next.replace(new RegExp(`\\b${escapeRegExp(varName)}\\.sync\\s*\\(`, 'g'), `${syncName}(`);
  if (varName !== asyncName) {
    next = next.replace(new RegExp(`\\b${escapeRegExp(varName)}\\s*\\(`, 'g'), `${asyncName}(`);
  }
  return next !== content ? next : null;
}

const REGISTRY = {
  uuid: [
    {
      // uuid v3.x deep-imported each generator from its own subpath; v7.x
      // (and everything since v8) exports them as named exports of the
      // package root instead. https://github.com/uuidjs/uuid/blob/main/CHANGELOG.md
      minFromMajor: 1,
      maxFromMajor: 3,
      minToMajor: 8,
      description: "uuid v8+ dropped the 'uuid/v4'-style deep imports in favor of named exports",
      transform(content) {
        let changed = false;
        let next = content;

        // require('uuid/v4') / require("uuid/v1") assigned to a variable
        next = next.replace(
          /(const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*['"]uuid\/(v[1345])['"]\s*\)\s*;?/g,
          (match, decl, varName, fn) => { changed = true; return `${decl} { ${fn}: ${varName} } = require('uuid');`; }
        );

        // import uuidv4 from 'uuid/v4'
        next = next.replace(
          /import\s+([A-Za-z_$][\w$]*)\s+from\s+['"]uuid\/(v[1345])['"]\s*;?/g,
          (match, varName, fn) => { changed = true; return `import { ${fn} as ${varName} } from 'uuid';`; }
        );

        return changed ? next : null;
      }
    }
  ],
  rimraf: [
    {
      minFromMajor: 1,
      maxFromMajor: 3,
      minToMajor: 4,
      description: 'rimraf v4+ replaced default import and rimraf.sync() with named { rimraf, rimrafSync } exports',
      transform: (content) => rewriteDefaultAndSyncExport(content, 'rimraf', 'rimraf', 'rimrafSync')
    }
  ],
  glob: [
    {
      minFromMajor: 5,
      maxFromMajor: 8,
      minToMajor: 9,
      description: 'glob v9+ replaced default import and glob.sync() with named { glob, globSync } exports',
      transform: (content) => rewriteDefaultAndSyncExport(content, 'glob', 'glob', 'globSync')
    }
  ],
  mkdirp: [
    {
      minFromMajor: 0,
      maxFromMajor: 1,
      minToMajor: 2,
      description: 'mkdirp v2+ replaced default import and mkdirp.sync() with named { mkdirp, mkdirpSync } exports',
      transform: (content) => rewriteDefaultAndSyncExport(content, 'mkdirp', 'mkdirp', 'mkdirpSync')
    }
  ]
};

function findBuiltInTransform(packageName, fromVersion, toVersion) {
  const entries = REGISTRY[packageName];
  if (!entries) return null;

  const semver = require('semver');
  const from = semver.coerce(fromVersion);
  const to = semver.coerce(toVersion);
  if (!from || !to) return null;

  const fromMajor = semver.major(from);
  const toMajor = semver.major(to);

  return entries.find(entry =>
    fromMajor >= entry.minFromMajor &&
    fromMajor <= entry.maxFromMajor &&
    toMajor >= entry.minToMajor
  ) || null;
}

module.exports = { REGISTRY, findBuiltInTransform };

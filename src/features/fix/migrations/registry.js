// src/features/fix/migrations/registry.js
//
// Deterministic, hand-verified codemods for known breaking API changes.
// Kept intentionally small — every entry here is a real, well-documented
// breaking change with a transform that's been checked against sample code.
// Anything not listed here falls back to the configured AI provider
// (see ai-migrator.js), which is why this list doesn't need to be exhaustive.

const path = require('path');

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
  ],
  chalk: [
    {
      minFromMajor: 1,
      maxFromMajor: 4,
      minToMajor: 5,
      description: 'chalk v5+ removed chalk.keyword() and moved exclusively to ESM imports',
      transform(content, context = {}) {
        const CSS_HEX = {
          orange: '#FFA500',
          gray: '#808080',
          grey: '#808080',
          purple: '#800080',
          pink: '#FFC0CB',
          brown: '#A52A2A'
        };
        let next = content.replace(
          /\bchalk\.keyword\(\s*['"]([a-z]+)['"]\s*\)/gi,
          (match, kw) => {
            const hex = CSS_HEX[kw.toLowerCase()];
            return hex ? `chalk.hex('${hex}')` : match;
          }
        );
        const hasOtherCommonJs = /\bmodule\.exports\b|\bexports\./.test(next)
          || /(?:^|[^\w$.])require\(\s*['"](?!chalk['"])/.test(next);
        const fileExt = context?.filePath ? path.extname(context.filePath).toLowerCase() : '';
        const hasEsmSyntax = /^\s*import\s+/m.test(next) || /\bexport\s+(default|const|let|var|function|class|\{)/.test(next);
        const allowEsmConversion = !context?.filePath
          ? !hasOtherCommonJs
          : (fileExt === '.mjs' || fileExt === '.ts' || fileExt === '.tsx' || fileExt === '.jsx'
            || (fileExt !== '.cjs' && (context.isEsmPackage || hasEsmSyntax) && !hasOtherCommonJs));
        if (allowEsmConversion) {
          next = next.replace(
            /(const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*['"]chalk['"]\s*\)\s*;?/g,
            (_, _decl, varName) => `import ${varName} from 'chalk';`
          );
        }
        return next !== content ? next : null;
      }
    }
  ],
  'node-fetch': [
    {
      minFromMajor: 1,
      maxFromMajor: 2,
      minToMajor: 3,
      description: 'node-fetch v3 is redundant on Node 20+ where global fetch is built in',
      transform(content) {
        let next = content;
        next = next.replace(
          /^\s*(?:const|let|var)\s+fetch\s*=\s*require\(\s*['"]node-fetch['"]\s*\)\s*;?\r?\n?/gm,
          ''
        );
        next = next.replace(
          /^\s*import\s+fetch\s+from\s+['"]node-fetch['"]\s*;?\r?\n?/gm,
          ''
        );
        next = next.replace(
          /(const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*['"]node-fetch['"]\s*\)\s*;?/g,
          (_, decl, varName) => `${decl} ${varName} = globalThis.fetch;`
        );
        next = next.replace(
          /import\s+([A-Za-z_$][\w$]*)\s+from\s+['"]node-fetch['"]\s*;?/g,
          (_, varName) => `const ${varName} = globalThis.fetch;`
        );
        return next !== content ? next : null;
      }
    }
  ],
  express: [
    {
      minFromMajor: 4,
      maxFromMajor: 4,
      minToMajor: 5,
      description: 'Express v5 removed res.redirect("back"), app/router.del(), and res.sendfile()',
      transform(content) {
        let next = content;
        next = next.replace(/\bres\.redirect\(\s*['"]back['"]\s*\)/g, "res.redirect(req.get('Referrer') || '/')");
        next = next.replace(/\b(app|router)\.del\s*\(/g, '$1.delete(');
        next = next.replace(/\bres\.sendfile\s*\(/g, 'res.sendFile(');
        return next !== content ? next : null;
      }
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

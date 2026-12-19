// src/core/discovery/index.js
//
// Zero-configuration project & ecosystem discovery (`DX-01`–`DX-17`).
// Read-only bounded inspection of a target directory that identifies:
// - Project root safety (guards against accidental scan of `/` or home directory)
// - JavaScript/TypeScript manifests, lockfiles, package-manager conflicts, workspaces, frameworks
// - Supported polyglot ecosystems (Python, Go, Rust, Java + registered custom adapters)
// - Container artifacts (Dockerfiles, Containerfiles, Compose YAML, .dockerignore)
// - Existing CI workflows and agent/IDE configurations (inspected read-only)
// - Escaped symlinks or skipped scopes (recorded explicitly as limitations)

const fs = require('fs');
const os = require('os');
const path = require('path');

const IGNORED_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', '.next', '.nuxt', '.output',
  'dist', 'build', 'coverage', 'target', 'vendor', '__pycache__',
  '.venv', 'venv', '.devcompass', '.devcompass-backups', '.turbo', '.cache'
]);

const FRAMEWORK_SIGNATURES = [
  { pkg: 'next', name: 'Next.js' },
  { pkg: 'vite', name: 'Vite' },
  { pkg: 'react', name: 'React' },
  { pkg: 'vue', name: 'Vue' },
  { pkg: 'nuxt', name: 'Nuxt' },
  { pkg: '@sveltejs/kit', name: 'SvelteKit' },
  { pkg: 'svelte', name: 'Svelte' },
  { pkg: 'astro', name: 'Astro' },
  { pkg: '@angular/core', name: 'Angular' },
  { pkg: 'express', name: 'Express' },
  { pkg: 'fastify', name: 'Fastify' },
  { pkg: '@nestjs/core', name: 'NestJS' }
];

const JS_LOCKFILES = [
  { file: 'package-lock.json', pm: 'npm' },
  { file: 'npm-shrinkwrap.json', pm: 'npm' },
  { file: 'pnpm-lock.yaml', pm: 'pnpm' },
  { file: 'yarn.lock', pm: 'yarn' },
  { file: 'bun.lock', pm: 'bun' },
  { file: 'bun.lockb', pm: 'bun' }
];

function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function isDangerousBareRoot(resolvedTarget) {
  const realTarget = safeRealpath(resolvedTarget);
  const parsed = path.parse(realTarget);
  if (realTarget === parsed.root) return 'filesystem root directory';
  const home = safeRealpath(os.homedir());
  if (realTarget === home) return 'user home directory';
  return null;
}

function hasAnyProjectEvidenceSync(dirPath) {
  const markers = [
    'package.json', 'Dockerfile', 'Containerfile', 'compose.yml', 'compose.yaml',
    'docker-compose.yml', 'docker-compose.yaml', 'requirements.txt', 'pyproject.toml',
    'poetry.lock', 'uv.lock', 'go.mod', 'Cargo.toml', 'pom.xml', 'build.gradle', 'build.gradle.kts'
  ];
  return markers.some(m => fs.existsSync(path.join(dirPath, m)));
}

function walkBounded(rootDir, { maxDepth = 4, maxEntries = 2000 } = {}) {
  const realRoot = safeRealpath(rootDir);
  const visitedRealDirs = new Set([realRoot]);
  const files = [];
  const omitted = [];
  let truncated = false;

  function visit(currentDir, relPrefix, depth) {
    if (files.length >= maxEntries) {
      truncated = true;
      return;
    }
    let entries;
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch (err) {
      omitted.push({ path: relPrefix || '.', reason: `unreadable directory: ${err.message}` });
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= maxEntries) {
        truncated = true;
        return;
      }
      if (IGNORED_DIRS.has(entry.name)) continue;
      const absPath = path.join(currentDir, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;

      let lstat;
      try {
        lstat = fs.lstatSync(absPath);
      } catch {
        continue;
      }

      if (lstat.isSymbolicLink()) {
        const realTarget = safeRealpath(absPath);
        if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
          omitted.push({ path: relPath, reason: 'symlink resolves outside project root' });
          continue;
        }
        try {
          const stat = fs.statSync(absPath);
          if (stat.isDirectory()) {
            if (visitedRealDirs.has(realTarget) || depth >= maxDepth) continue;
            visitedRealDirs.add(realTarget);
            visit(absPath, relPath, depth + 1);
          } else if (stat.isFile()) {
            files.push(relPath);
          }
        } catch {
          omitted.push({ path: relPath, reason: 'dangling symlink' });
        }
        continue;
      }

      if (lstat.isDirectory()) {
        if (depth >= maxDepth) continue;
        const realChild = safeRealpath(absPath);
        if (!visitedRealDirs.has(realChild)) {
          visitedRealDirs.add(realChild);
          visit(absPath, relPath, depth + 1);
        }
      } else if (lstat.isFile()) {
        files.push(relPath);
      }
    }
  }

  visit(rootDir, '', 0);
  if (truncated) {
    omitted.push({ path: '.', reason: `file traversal bounded at ${maxEntries} entries` });
  }
  return { files, omitted, truncated };
}

function detectJsPackageManagers(projectPath, pkgJson) {
  const presentLockfiles = [];
  const lockManagers = new Set();
  for (const item of JS_LOCKFILES) {
    if (fs.existsSync(path.join(projectPath, item.file))) {
      presentLockfiles.push({ file: item.file, packageManager: item.pm });
      lockManagers.add(item.pm);
    }
  }

  let declaredPm = null;
  let declaredSpec = null;
  if (pkgJson && typeof pkgJson.packageManager === 'string') {
    declaredSpec = pkgJson.packageManager.trim();
    const pmName = declaredSpec.split('@')[0];
    if (['npm', 'pnpm', 'yarn', 'bun'].includes(pmName)) {
      declaredPm = pmName;
    }
  }

  const conflicts = [];
  if (lockManagers.size > 1) {
    conflicts.push(
      `Multiple JS lockfiles detected (${presentLockfiles.map(l => l.file).join(', ')}); pick one primary lockfile so resolution stays deterministic.`
    );
  }
  if (declaredPm && lockManagers.size > 0 && !lockManagers.has(declaredPm)) {
    conflicts.push(
      `package.json "packageManager": "${declaredSpec}" conflicts with lockfile(s) (${presentLockfiles.map(l => l.file).join(', ')}).`
    );
  }

  const primary = declaredPm || (presentLockfiles[0]?.pm || (pkgJson ? 'npm' : null));
  return {
    primary,
    declared: declaredSpec,
    lockfiles: presentLockfiles,
    conflicts
  };
}

function detectFrameworksAndTypeScript(projectPath, pkgJson, files) {
  const frameworks = [];
  const allDeps = {
    ...(pkgJson?.dependencies || {}),
    ...(pkgJson?.devDependencies || {}),
    ...(pkgJson?.peerDependencies || {})
  };
  for (const sig of FRAMEWORK_SIGNATURES) {
    if (allDeps[sig.pkg]) frameworks.push(sig.name);
  }

  const tsconfigFiles = files.filter(f => /(?:^|\/)tsconfig(?:\.[^/]+)?\.json$/.test(f));
  let hasPathAliases = false;
  for (const tf of tsconfigFiles.slice(0, 5)) {
    try {
      const content = fs.readFileSync(path.join(projectPath, tf), 'utf8');
      if (/"paths"\s*:/.test(content)) {
        hasPathAliases = true;
        break;
      }
    } catch { /* ignore */ }
  }

  const entryCandidates = [
    pkgJson?.main,
    pkgJson?.module,
    'src/index.ts', 'src/index.js', 'src/main.ts', 'src/main.js',
    'src/app/page.tsx', 'src/app/layout.tsx', 'pages/index.tsx', 'index.js', 'index.ts'
  ].filter(Boolean);
  const entrypoints = Array.from(new Set(
    entryCandidates.filter(rel => typeof rel === 'string' && fs.existsSync(path.join(projectPath, rel)))
  ));

  return { frameworks, tsconfigFiles, hasPathAliases, entrypoints };
}

function detectToolingReadOnly(projectPath, files) {
  const ciWorkflows = files.filter(f => /^\.github\/workflows\/[^/]+\.(?:yml|yaml)$/.test(f) || f === '.gitlab-ci.yml');
  const agentConfigs = [
    '.cursor/mcp.json',
    '.mcp.json',
    '.vscode/mcp.json',
    '.codex/config.toml',
    'CLAUDE.md',
    'AGENTS.md',
    'devcompass.config.json',
    '.devcompass-baseline.json'
  ].filter(rel => fs.existsSync(path.join(projectPath, rel)));

  return { ciWorkflows, agentConfigs };
}

function discoverRepository(targetPath = process.cwd(), options = {}) {
  const { allowRootScan = false, maxDepth = 4, maxEntries = 2000, langs = null } = options;
  const resolvedPath = path.resolve(targetPath || process.cwd());

  if (!fs.existsSync(resolvedPath)) {
    throw new Error(`Project directory not found: ${resolvedPath}`);
  }
  const stat = fs.statSync(resolvedPath);
  if (!stat.isDirectory()) {
    throw new Error(`Target path is not a directory: ${resolvedPath}`);
  }

  const dangerLabel = isDangerousBareRoot(resolvedPath);
  if (dangerLabel && !allowRootScan && !hasAnyProjectEvidenceSync(resolvedPath)) {
    throw new Error(
      `Refusing automatic discovery on ${dangerLabel} (${resolvedPath}) without a project manifest; pass an explicit subdirectory or --allow-root-scan.`
    );
  }

  const { findContainerFiles: findContainers } = require('../../features/container/dockerfile.scanner');
  const { detectEcosystems } = require('../../features/ecosystems/registry');
  const { loadWorkspacePackages } = require('../graph/workspaces');

  const traversal = walkBounded(resolvedPath, { maxDepth, maxEntries });

  const pkgJsonPath = path.join(resolvedPath, 'package.json');
  const hasPackageJson = fs.existsSync(pkgJsonPath);
  let pkgJson = null;
  const limitations = [...traversal.omitted.map(o => `${o.path}: ${o.reason}`)];

  if (hasPackageJson) {
    try {
      const parsed = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) pkgJson = parsed;
      else limitations.push('package.json is not a JSON object');
    } catch (err) {
      limitations.push(`package.json could not be parsed (${err.message})`);
    }
  }

  const packageManagers = detectJsPackageManagers(resolvedPath, pkgJson);
  const workspacePackages = pkgJson ? loadWorkspacePackages(resolvedPath, pkgJson) : [];
  const { frameworks, tsconfigFiles, hasPathAliases, entrypoints } = detectFrameworksAndTypeScript(resolvedPath, pkgJson, traversal.files);

  const detectedPolyglot = detectEcosystems(resolvedPath, { langs });
  const containerFiles = findContainers(resolvedPath);
  const hasContainers = containerFiles.dockerfiles.length > 0
    || containerFiles.composeFiles.length > 0
    || Boolean(options.containerImage || options.containerTarball || options.dockerfile);

  const tooling = detectToolingReadOnly(resolvedPath, traversal.files);

  const nonJsEcosystems = detectedPolyglot.map(d => ({
    id: d.adapter?.id || d.id,
    lang: d.adapter?.lang || d.adapter?.id || d.id,
    osvEcosystem: d.adapter?.osvEcosystem || null,
    displayName: d.adapter?.displayName || d.adapter?.lang || d.adapter?.id,
    files: d.files
  }));
  const nestedPackageJsons = traversal.files.filter(f => f !== 'package.json' && /(?:^|\/)package\.json$/.test(f));

  const applicableEngines = {
    jsDependencies: hasPackageJson,
    cve: hasPackageJson,
    license: hasPackageJson,
    quality: hasPackageJson,
    outdated: hasPackageJson,
    securityLocal: hasPackageJson,
    securityNetwork: hasPackageJson,
    reachability: hasPackageJson,
    unusedCode: hasPackageJson,
    container: hasContainers,
    polyglot: nonJsEcosystems.length > 0
  };

  return {
    schemaVersion: 1,
    projectPath: resolvedPath,
    hasPackageJson,
    projectName: pkgJson?.name || path.basename(resolvedPath),
    projectVersion: pkgJson?.version || '1.0.0',
    packageManagers,
    frameworks,
    typeScript: {
      enabled: tsconfigFiles.length > 0,
      configs: tsconfigFiles,
      hasPathAliases
    },
    entrypoints,
    workspaces: workspacePackages.map(w => ({ name: w.name, path: w.path })),
    nestedManifests: nestedPackageJsons,
    ecosystems: {
      javascript: hasPackageJson,
      nonJs: nonJsEcosystems
    },
    containers: containerFiles,
    tooling,
    applicableEngines,
    evidence: {
      filesSampled: traversal.files.length,
      truncated: traversal.truncated
    },
    conflicts: packageManagers.conflicts,
    limitations
  };
}

module.exports = {
  IGNORED_DIRS,
  discoverRepository,
  walkBounded,
  detectJsPackageManagers
};

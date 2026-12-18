// src/core/graph/workspaces.js
//
// Zero-dependency monorepo workspace manifest discovery for npm/yarn (`workspaces`)
// and pnpm (`pnpm-workspace.yaml`), expanding simple directory globs cleanly so
// collectors can inspect workspace member dependencies alongside the root manifest.

const fs = require('fs');
const path = require('path');

function unquote(val) {
  const s = String(val || '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

function parsePnpmWorkspaceYaml(projectPath) {
  const yamlPath = path.join(projectPath, 'pnpm-workspace.yaml');
  if (!fs.existsSync(yamlPath)) return [];
  try {
    const lines = fs.readFileSync(yamlPath, 'utf8').split(/\r?\n/);
    const patterns = [];
    let inPackages = false;
    for (const rawLine of lines) {
      if (!rawLine.trim() || rawLine.trim().startsWith('#')) continue;
      const indent = rawLine.search(/\S/);
      const trimmed = rawLine.trim();
      if (indent === 0) {
        inPackages = trimmed === 'packages:' || trimmed.startsWith('packages:');
        continue;
      }
      if (inPackages && trimmed.startsWith('-')) {
        const pat = unquote(trimmed.slice(1).trim());
        if (pat) patterns.push(pat);
      }
    }
    return patterns;
  } catch {
    return [];
  }
}

function extractWorkspacePatterns(projectPath, rootPackageJson) {
  const pkgWorkspaces = Array.isArray(rootPackageJson?.workspaces)
    ? rootPackageJson.workspaces
    : Array.isArray(rootPackageJson?.workspaces?.packages)
      ? rootPackageJson.workspaces.packages
      : [];
  const pnpmWorkspaces = parsePnpmWorkspaceYaml(projectPath);
  return [...pkgWorkspaces, ...pnpmWorkspaces].filter(p => typeof p === 'string' && p.trim());
}

function matchWorkspacePattern(projectPath, pattern) {
  const normalized = pattern.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized) return [];

  if (!normalized.includes('*')) {
    const candidate = path.join(projectPath, normalized);
    return fs.existsSync(path.join(candidate, 'package.json')) ? [candidate] : [];
  }

  const dirs = [];
  const parts = normalized.split('/').filter(Boolean);

  function walk(currentDir, index) {
    if (index >= parts.length) {
      if (fs.existsSync(path.join(currentDir, 'package.json'))) dirs.push(currentDir);
      return;
    }
    const seg = parts[index];
    if (seg === '**') {
      // Bounded recursive walk skipping node_modules and dotfiles
      const visit = (dir, depth) => {
        if (depth > 4) return;
        if (index + 1 >= parts.length && fs.existsSync(path.join(dir, 'package.json')) && dir !== projectPath) {
          dirs.push(dir);
        }
        let entries = [];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const entry of entries) {
          if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
          const child = path.join(dir, entry.name);
          if (index + 1 < parts.length) walk(child, index + 1);
          visit(child, depth + 1);
        }
      };
      visit(currentDir, 0);
      return;
    }
    if (seg === '*') {
      let entries = [];
      try { entries = fs.readdirSync(currentDir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
        walk(path.join(currentDir, entry.name), index + 1);
      }
      return;
    }
    const regex = new RegExp('^' + seg.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
    let entries = [];
    try { entries = fs.readdirSync(currentDir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (!entry.isDirectory() || !regex.test(entry.name)) continue;
      walk(path.join(currentDir, entry.name), index + 1);
    }
  }

  walk(projectPath, 0);
  return dirs;
}

function loadWorkspacePackages(projectPath, rootPackageJson) {
  const patterns = extractWorkspacePatterns(projectPath, rootPackageJson);
  if (patterns.length === 0) return [];

  const included = new Set();
  const excluded = new Set();
  for (const pat of patterns) {
    if (pat.startsWith('!')) {
      for (const dir of matchWorkspacePattern(projectPath, pat.slice(1))) excluded.add(path.resolve(dir));
    } else {
      for (const dir of matchWorkspacePattern(projectPath, pat)) included.add(path.resolve(dir));
    }
  }

  const workspaces = [];
  for (const dir of included) {
    if (excluded.has(dir) || dir === path.resolve(projectPath)) continue;
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      if (pkg && typeof pkg === 'object') {
        workspaces.push({
          name: pkg.name || path.relative(projectPath, dir),
          dir,
          packageJson: pkg
        });
      }
    } catch { /* skip unreadable workspace manifest */ }
  }
  return workspaces.sort((a, b) => a.name.localeCompare(b.name));
}

function mergeRootAndWorkspaceDeps(rootPackageJson, workspacePackages) {
  if (!workspacePackages || workspacePackages.length === 0) return rootPackageJson;
  const merged = {
    ...rootPackageJson,
    dependencies: { ...(rootPackageJson.dependencies || {}) },
    devDependencies: { ...(rootPackageJson.devDependencies || {}) },
    optionalDependencies: { ...(rootPackageJson.optionalDependencies || {}) }
  };
  const workspaceNames = new Set(workspacePackages.map(w => w.name));

  for (const ws of workspacePackages) {
    const p = ws.packageJson || {};
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      for (const [dep, range] of Object.entries(p[field] || {})) {
        // Don't treat internal workspace cross-links as external npm packages
        if (workspaceNames.has(dep) && String(range).startsWith('workspace:')) continue;
        if (!merged[field][dep]) merged[field][dep] = range;
      }
    }
  }
  return merged;
}

function getLocalWorkspaceNames(projectPath, rootPackageJson = null) {
  if (!projectPath) return [];
  let pkgJson = rootPackageJson;
  if (!pkgJson || typeof pkgJson !== 'object') {
    try {
      const pkgPath = path.join(projectPath, 'package.json');
      if (fs.existsSync(pkgPath)) {
        pkgJson = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      }
    } catch { /* ignore unreadable package.json */ }
  }
  if (!pkgJson) return [];
  return Array.from(new Set(
    loadWorkspacePackages(projectPath, pkgJson)
      .map(w => w?.name)
      .filter(name => typeof name === 'string' && name.trim().length > 0)
  ));
}

module.exports = {
  extractWorkspacePatterns,
  loadWorkspacePackages,
  mergeRootAndWorkspaceDeps,
  getLocalWorkspaceNames
};

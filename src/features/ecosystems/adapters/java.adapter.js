// src/features/ecosystems/adapters/java.adapter.js
//
// Zero-dependency Java/JVM parser (`pom.xml` multi-module, `gradle.lockfile`,
// `build.gradle` / `build.gradle.kts`, and `gradle/libs.versions.toml`):
// - Interpolates Maven `${...}` properties and `<dependencyManagement>` versions
// - Outputs Maven `groupId:artifactId` coordinates & `pkg:maven/<group>/<artifact>@<version>` PURLs

const fs = require('fs');
const path = require('path');

function toMavenPurl(groupId, artifactId, version) {
  const safeG = encodeURIComponent(String(groupId || 'unknown'));
  const safeA = encodeURIComponent(String(artifactId || 'unknown'));
  const safeV = version && version !== 'unknown' ? `@${encodeURIComponent(version)}` : '';
  return `pkg:maven/${safeG}/${safeA}${safeV}`;
}

function stripXmlComments(xml) {
  return String(xml || '').replace(/<!--[\s\S]*?-->/g, '');
}

function extractTag(block, tag) {
  const m = String(block || '').match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, 'i'));
  return m ? m[1].trim() : null;
}

function interpolateMavenProps(val, props) {
  if (!val || typeof val !== 'string') return val;
  return val.replace(/\$\{([^}]+)\}/g, (_, key) => props[key.trim()] || `\${${key}}`);
}

function parsePomXml(content, relFile = 'pom.xml', inheritedProps = {}, inheritedManaged = new Map()) {
  const xml = stripXmlComments(content);

  const withoutParent = xml.replace(/<parent>[\s\S]*?<\/parent>/gi, '');
  const withoutDeps = withoutParent
    .replace(/<dependencies>[\s\S]*?<\/dependencies>/gi, '')
    .replace(/<build>[\s\S]*?<\/build>/gi, '');

  const groupId = extractTag(withoutDeps, 'groupId') || extractTag(xml, 'groupId');
  const artifactId = extractTag(withoutDeps, 'artifactId') || extractTag(xml, 'artifactId');
  const version = extractTag(withoutDeps, 'version') || extractTag(xml, 'version');

  const props = {
    ...inheritedProps,
    ...(groupId ? { 'project.groupId': groupId } : {}),
    ...(artifactId ? { 'project.artifactId': artifactId } : {}),
    ...(version ? { 'project.version': version } : {})
  };

  const propsBlock = extractTag(xml, 'properties');
  if (propsBlock) {
    for (const m of propsBlock.matchAll(/<([A-Za-z0-9._-]+)>([^<]+)<\/\1>/g)) {
      props[m[1]] = m[2].trim();
    }
  }

  const managed = new Map(inheritedManaged);
  const mgmtBlock = extractTag(xml, 'dependencyManagement');
  if (mgmtBlock) {
    for (const dm of mgmtBlock.matchAll(/<dependency>([\s\S]*?)<\/dependency>/gi)) {
      const dg = interpolateMavenProps(extractTag(dm[1], 'groupId'), props);
      const da = interpolateMavenProps(extractTag(dm[1], 'artifactId'), props);
      const dv = interpolateMavenProps(extractTag(dm[1], 'version'), props);
      if (dg && da && dv && !dv.includes('${')) managed.set(`${dg}:${da}`, dv);
    }
  }

  // Direct `<dependencies>` excluding the `<dependencyManagement>` section
  const topLevelDepsXml = xml.replace(/<dependencyManagement>[\s\S]*?<\/dependencyManagement>/gi, '');
  const packages = [];
  for (const dm of topLevelDepsXml.matchAll(/<dependencies>([\s\S]*?)<\/dependencies>/gi)) {
    for (const depMatch of dm[1].matchAll(/<dependency>([\s\S]*?)<\/dependency>/gi)) {
      const block = depMatch[1];
      const dg = interpolateMavenProps(extractTag(block, 'groupId'), props);
      const da = interpolateMavenProps(extractTag(block, 'artifactId'), props);
      let dv = interpolateMavenProps(extractTag(block, 'version'), props);
      const scope = (extractTag(block, 'scope') || 'compile').toLowerCase();
      if (!dg || !da) continue;
      if ((!dv || dv.includes('${')) && managed.has(`${dg}:${da}`)) {
        dv = managed.get(`${dg}:${da}`);
      }
      const cleanVer = dv && !dv.includes('${') ? dv : 'unknown';
      const coord = `${dg}:${da}`;
      const isRange = /[\[\](,]/.test(cleanVer);
      packages.push({
        id: `${coord}@${cleanVer}`,
        name: coord,
        rawName: coord,
        version: cleanVer,
        ecosystem: 'Maven',
        lang: 'java',
        purl: toMavenPurl(dg, da, cleanVer),
        direct: true,
        dev: scope === 'test',
        optional: scope === 'provided',
        resolvedExact: cleanVer !== 'unknown' && !isRange,
        sourceFile: relFile,
        line: 1,
        license: null
      });
    }
  }

  const modules = [];
  const modulesBlock = extractTag(xml, 'modules');
  if (modulesBlock) {
    for (const m of modulesBlock.matchAll(/<module>([^<]+)<\/module>/gi)) {
      modules.push(m[1].trim());
    }
  }

  return { groupId, artifactId, version, props, managed, modules, packages };
}

function parseVersionCatalogToml(content) {
  const versions = new Map();
  const libs = new Map();
  let section = '';

  for (const rawLine of String(content || '').split(/\r?\n/)) {
    const trimmed = rawLine.replace(/\s+#.*$/, '').trim();
    if (!trimmed) continue;
    const sec = trimmed.match(/^\[([^\]]+)\]$/);
    if (sec) {
      section = sec[1].trim();
      continue;
    }
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim().replace(/^["']|["']$/g, '');
    const val = trimmed.slice(eq + 1).trim();

    if (section === 'versions') {
      const m = val.match(/^["']([^"']+)["']/);
      if (m) versions.set(key, m[1]);
    } else if (section === 'libraries') {
      const strMod = val.match(/^["']([^:"']+):([^:"']+):([^"']+)["']/);
      if (strMod) {
        libs.set(key, { group: strMod[1], name: strMod[2], version: strMod[3] });
        continue;
      }
      const g = val.match(/(?:group|module)\s*=\s*["']([^"']+)["']/);
      const n = val.match(/name\s*=\s*["']([^"']+)["']/);
      const vRef = val.match(/version\.ref\s*=\s*["']([^"']+)["']/);
      const vLit = val.match(/version\s*=\s*["']([^"']+)["']/);
      if (g) {
        const modParts = g[1].includes(':') ? g[1].split(':') : [g[1], n?.[1]];
        const resolvedVer = vLit?.[1] || (vRef ? versions.get(vRef[1]) : null);
        if (modParts[0] && modParts[1]) {
          libs.set(key, { group: modParts[0], name: modParts[1], version: resolvedVer || 'unknown' });
        }
      }
    }
  }
  return { versions, libs };
}

function parseGradleLockfile(content, relFile = 'gradle.lockfile') {
  const packages = [];
  const edges = [];
  const lines = String(content || '').split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('empty=')) continue;
    const eq = trimmed.indexOf('=');
    const coordSpec = eq > 0 ? trimmed.slice(0, eq).trim() : trimmed;
    const configs = eq > 0 ? trimmed.slice(eq + 1).toLowerCase() : '';
    const parts = coordSpec.split(':');
    if (parts.length < 3) continue;
    const [groupId, artifactId, version] = parts;
    const coord = `${groupId}:${artifactId}`;
    const id = `${coord}@${version}`;
    const isTestOnly = Boolean(configs) && configs.split(',').every(c => c.includes('test'));
    packages.push({
      id,
      name: coord,
      rawName: coord,
      version,
      ecosystem: 'Maven',
      lang: 'java',
      purl: toMavenPurl(groupId, artifactId, version),
      direct: true,
      dev: isTestOnly,
      optional: false,
      resolvedExact: true,
      sourceFile: relFile,
      line: i + 1,
      license: null
    });
    edges.push(['root', id]);
  }
  return { packages, edges };
}

function parseGradleBuild(content, relFile, catalog = { versions: new Map(), libs: new Map() }) {
  const packages = [];
  const extVars = {};
  for (const m of String(content || '').matchAll(/\b(?:val\s+)?([A-Za-z0-9_]+Version)\s*=\s*["']([^"']+)["']/g)) {
    extVars[m[1]] = m[2];
  }

  const lines = String(content || '').split(/\r?\n/);
  const coordRe = /^\s*(?:[A-Za-z0-9_]+\s+)?(implementation|api|compileOnly|runtimeOnly|testImplementation|testRuntimeOnly|compile)\s*(?:\(\s*)?["']([^"':\s]+):([^"':\s]+):([^"'\s)]+)["']/;
  const catalogRe = /^\s*(implementation|api|compileOnly|runtimeOnly|testImplementation|testRuntimeOnly)\s*\(?\s*libs\.([A-Za-z0-9_.]+)/;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNum = i + 1;
    const m = line.match(coordRe);
    if (m) {
      const scope = m[1];
      const groupId = m[2];
      const artifactId = m[3];
      let ver = m[4].replace(/\$\{?([A-Za-z0-9_]+)\}?/g, (_, k) => extVars[k] || catalog.versions.get(k) || `\${${k}}`);
      if (ver.includes('${') || ver.includes('$')) ver = 'unknown';
      const coord = `${groupId}:${artifactId}`;
      packages.push({
        id: `${coord}@${ver}`,
        name: coord,
        rawName: coord,
        version: ver,
        ecosystem: 'Maven',
        lang: 'java',
        purl: toMavenPurl(groupId, artifactId, ver),
        direct: true,
        dev: scope.startsWith('test'),
        optional: scope === 'compileOnly',
        resolvedExact: ver !== 'unknown' && !ver.endsWith('+'),
        sourceFile: relFile,
        line: lineNum,
        license: null
      });
      continue;
    }

    const cm = line.match(catalogRe);
    if (cm) {
      const aliasKey = cm[2].replace(/\./g, '-');
      const lib = catalog.libs.get(aliasKey) || catalog.libs.get(cm[2]);
      if (lib) {
        const coord = `${lib.group}:${lib.name}`;
        packages.push({
          id: `${coord}@${lib.version}`,
          name: coord,
          rawName: coord,
          version: lib.version,
          ecosystem: 'Maven',
          lang: 'java',
          purl: toMavenPurl(lib.group, lib.name, lib.version),
          direct: true,
          dev: cm[1].startsWith('test'),
          optional: cm[1] === 'compileOnly',
          resolvedExact: lib.version !== 'unknown',
          sourceFile: relFile,
          line: lineNum,
          license: null
        });
      }
    }
  }
  return packages;
}

function detectJava(projectPath) {
  const files = [];
  if (!projectPath || !fs.existsSync(projectPath)) return files;
  for (const f of ['pom.xml', 'gradle.lockfile', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts']) {
    const abs = path.join(projectPath, f);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) files.push(f);
  }
  return files;
}

function parseJava(projectPath) {
  const pkgMap = new Map();
  const edges = [];
  let projectName = null;
  let projectVersion = null;
  let hasLockfile = false;
  let incomplete = false;
  const reasons = [];

  const gradleLockPath = path.join(projectPath, 'gradle.lockfile');
  if (fs.existsSync(gradleLockPath)) {
    hasLockfile = true;
    const gl = parseGradleLockfile(fs.readFileSync(gradleLockPath, 'utf8'), 'gradle.lockfile');
    for (const p of gl.packages) pkgMap.set(p.id, p);
    edges.push(...gl.edges);
  }

  const catalogPath = path.join(projectPath, 'gradle', 'libs.versions.toml');
  const catalog = fs.existsSync(catalogPath)
    ? parseVersionCatalogToml(fs.readFileSync(catalogPath, 'utf8'))
    : { versions: new Map(), libs: new Map() };

  for (const gf of ['build.gradle', 'build.gradle.kts']) {
    const abs = path.join(projectPath, gf);
    if (fs.existsSync(abs)) {
      const pkgs = parseGradleBuild(fs.readFileSync(abs, 'utf8'), gf, catalog);
      for (const p of pkgs) {
        if (!hasLockfile && !pkgMap.has(p.id)) {
          pkgMap.set(p.id, p);
          edges.push(['root', p.id]);
          if (!p.resolvedExact) incomplete = true;
        }
      }
      if (!hasLockfile && pkgs.length > 0) {
        incomplete = true;
        reasons.push(`${gf} parsed without gradle.lockfile; transitive Maven dependencies unavailable`);
      }
    }
  }

  const visitedPoms = new Set();
  function walkPom(pomAbs, depth, parentProps, parentManaged) {
    const resolved = path.resolve(pomAbs);
    if (depth > 3 || visitedPoms.has(resolved) || !fs.existsSync(resolved)) return;
    visitedPoms.add(resolved);
    const rel = path.relative(projectPath, resolved).replace(/\\/g, '/') || 'pom.xml';
    const parsed = parsePomXml(fs.readFileSync(resolved, 'utf8'), rel, parentProps, parentManaged);
    if (!projectName && parsed.artifactId) projectName = parsed.artifactId;
    if (!projectVersion && parsed.version) projectVersion = parsed.version;
    for (const p of parsed.packages) {
      if (!pkgMap.has(p.id)) {
        pkgMap.set(p.id, p);
        edges.push(['root', p.id]);
      }
      if (!p.resolvedExact) incomplete = true;
    }
    for (const mod of parsed.modules) {
      walkPom(path.join(path.dirname(resolved), mod, 'pom.xml'), depth + 1, parsed.props, parsed.managed);
    }
  }

  const rootPom = path.join(projectPath, 'pom.xml');
  if (fs.existsSync(rootPom)) {
    walkPom(rootPom, 0, {}, new Map());
    if (pkgMap.size > 0 && !hasLockfile) {
      incomplete = true;
      reasons.push('pom.xml parsed statically without resolved Maven dependency tree (transitive JARs omitted)');
    }
  }

  return {
    id: 'maven',
    lang: 'java',
    ecosystem: 'Maven',
    projectName: projectName || path.basename(projectPath),
    projectVersion: projectVersion || '1.0.0',
    packages: Array.from(pkgMap.values()),
    edges,
    incomplete,
    incompleteReason: reasons[0] || (incomplete ? 'Unresolved Maven/Gradle versions without lockfile' : null)
  };
}

module.exports = {
  id: 'maven',
  lang: 'java',
  label: 'Java (Maven/Gradle)',
  osvEcosystem: 'Maven',
  detect: detectJava,
  parse: parseJava,
  toMavenPurl,
  parsePomXml,
  parseGradleLockfile,
  parseGradleBuild
};

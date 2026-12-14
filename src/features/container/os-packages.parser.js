// src/features/container/os-packages.parser.js
//
// Parses Linux distro identity (/etc/os-release, /etc/alpine-release, /etc/debian_version)
// and OS package databases (Alpine APK /lib/apk/db/installed, Debian/Ubuntu/Distroless
// DPKG /var/lib/dpkg/status and /var/lib/dpkg/status.d/*) into normalized package objects
// with OSV ecosystem identifiers and PURLs.

const DEBIAN_CODENAMES = {
  buster: '10',
  bullseye: '11',
  bookworm: '12',
  trixie: '13',
  forky: '14'
};

function stripQuotes(val) {
  const trimmed = String(val || '').trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function mapDistroToOsvEcosystem(id, versionId, codename) {
  const lowerId = String(id || '').toLowerCase();
  const ver = String(versionId || '').trim();
  const major = ver.split('.')[0];
  const minor = ver.split('.')[1];

  switch (lowerId) {
    case 'alpine':
      if (major && minor) return `Alpine:v${major}.${minor}`;
      return 'Alpine';
    case 'debian': {
      const debVer = major || DEBIAN_CODENAMES[String(codename || '').toLowerCase()] || '';
      return debVer ? `Debian:${debVer}` : 'Debian';
    }
    case 'ubuntu':
      if (major && minor) return `Ubuntu:${major}.${minor}`;
      return ver ? `Ubuntu:${ver}` : 'Ubuntu';
    case 'wolfi':
      return 'Wolfi';
    case 'chainguard':
      return 'Chainguard';
    case 'almalinux':
      return major ? `AlmaLinux:${major}` : 'AlmaLinux';
    case 'rocky':
      return major ? `Rocky Linux:${major}` : 'Rocky Linux';
    case 'rhel':
      return major ? `Red Hat:${major}` : 'Red Hat';
    case 'amzn':
      return major ? `Amazon Linux:${major}` : 'Amazon Linux';
    default:
      return id ? `${id}${ver ? `:${ver}` : ''}` : null;
  }
}

/**
 * Parses /etc/os-release (and fallback release files) to detect OS & OSV ecosystem.
 */
function parseOsRelease(osReleaseText, { alpineRelease = null, debianVersion = null } = {}) {
  const fields = {};
  if (osReleaseText) {
    for (const rawLine of String(osReleaseText).split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      fields[line.slice(0, eq).trim()] = stripQuotes(line.slice(eq + 1));
    }
  }

  let id = (fields.ID || '').toLowerCase();
  let versionId = fields.VERSION_ID || '';
  const codename = (fields.VERSION_CODENAME || '').toLowerCase();
  let prettyName = fields.PRETTY_NAME || fields.NAME || '';

  if (!id && alpineRelease) {
    id = 'alpine';
    versionId = String(alpineRelease).trim();
    prettyName = `Alpine Linux ${versionId}`;
  } else if (!id && debianVersion) {
    id = 'debian';
    const rawDeb = String(debianVersion).trim();
    const numMatch = rawDeb.match(/^(\d+)/);
    versionId = numMatch ? numMatch[1] : (DEBIAN_CODENAMES[rawDeb.split('/')[0].toLowerCase()] || rawDeb);
    prettyName = `Debian GNU/Linux ${versionId}`;
  }

  const osvEcosystem = mapDistroToOsvEcosystem(id, versionId, codename);
  return {
    id: id || 'unknown',
    versionId: versionId || '',
    codename: codename || '',
    prettyName: prettyName || (id ? `${id} ${versionId}`.trim() : 'unknown'),
    osvEcosystem
  };
}

function toOsPurl({ kind, distroId, name, version, arch }) {
  const safeName = encodeURIComponent(String(name || 'unknown'));
  const safeVer = version ? `@${encodeURIComponent(String(version))}` : '';
  const safeNs = encodeURIComponent(String(distroId || kind || 'linux').toLowerCase());
  const qs = arch ? `?arch=${encodeURIComponent(arch)}` : '';
  return `pkg:${kind}/${safeNs}/${safeName}${safeVer}${qs}`;
}

/**
 * Parses Alpine APK database (`/lib/apk/db/installed`).
 */
function parseApkInstalled(content, distro = {}) {
  const packages = [];
  if (!content) return packages;

  const distroId = (distro.id && distro.id !== 'unknown') ? distro.id : 'alpine';
  const ecosystem = distro.osvEcosystem || 'Alpine';
  const blocks = String(content).split(/\r?\n\r?\n+/);

  for (const block of blocks) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    const record = {};
    for (const line of trimmed.split(/\r?\n/)) {
      if (line.length < 2 || line[1] !== ':') continue;
      record[line[0]] = line.slice(2).trim();
    }
    if (!record.P || !record.V) continue;
    packages.push({
      name: record.P,
      version: record.V,
      sourceName: record.o || record.P,
      license: record.L || null,
      arch: record.A || null,
      description: record.T || null,
      ecosystem,
      purl: toOsPurl({ kind: 'apk', distroId, name: record.P, version: record.V, arch: record.A })
    });
  }

  return packages;
}

/**
 * Parses Debian / Ubuntu / Distroless DPKG status records.
 */
function parseDpkgStatus(content, distro = {}) {
  const packages = [];
  if (!content) return packages;

  const distroId = (distro.id && distro.id !== 'unknown') ? distro.id : 'debian';
  const ecosystem = distro.osvEcosystem || 'Debian';
  const blocks = String(content).split(/\r?\n\r?\n+/);

  for (const block of blocks) {
    if (!block.trim()) continue;
    const fields = {};
    let lastKey = null;
    for (const rawLine of block.split(/\r?\n/)) {
      if (!rawLine.trim()) continue;
      if (/^\s+/.test(rawLine) && lastKey) {
        fields[lastKey] = `${fields[lastKey]}\n${rawLine.trim()}`;
        continue;
      }
      const colon = rawLine.indexOf(':');
      if (colon <= 0) continue;
      lastKey = rawLine.slice(0, colon).trim();
      fields[lastKey] = rawLine.slice(colon + 1).trim();
    }

    const name = fields.Package;
    const version = fields.Version;
    if (!name || !version) continue;

    if (fields.Status) {
      const statusLower = fields.Status.toLowerCase();
      if (!statusLower.includes('installed') || statusLower.includes('deinstall') || statusLower.includes('not-installed')) {
        continue;
      }
    }

    let sourceName = name;
    let sourceVersion = version;
    if (fields.Source) {
      const srcMatch = fields.Source.match(/^([^\s(]+)(?:\s*\(([^)]+)\))?/);
      if (srcMatch) {
        sourceName = srcMatch[1];
        if (srcMatch[2]) sourceVersion = srcMatch[2];
      }
    }

    packages.push({
      name,
      version,
      sourceName,
      sourceVersion,
      license: null,
      arch: fields.Architecture || null,
      description: fields.Description ? fields.Description.split('\n')[0] : null,
      ecosystem,
      purl: toOsPurl({ kind: 'deb', distroId, name, version, arch: fields.Architecture })
    });
  }

  return packages;
}

/**
 * Deduplicates parsed OS packages by ecosystem + name + version.
 */
function mergeOsPackages(lists) {
  const seen = new Map();
  for (const pkg of lists.flat()) {
    if (!pkg || !pkg.name || !pkg.version) continue;
    const key = `${pkg.ecosystem || ''}:${pkg.name}@${pkg.version}`;
    if (!seen.has(key)) seen.set(key, pkg);
  }
  return Array.from(seen.values());
}

module.exports = {
  parseOsRelease,
  mapDistroToOsvEcosystem,
  parseApkInstalled,
  parseDpkgStatus,
  mergeOsPackages,
  toOsPurl
};

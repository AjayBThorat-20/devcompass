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
    case 'fedora':
      return ver ? `Fedora:${ver}` : 'Fedora';
    case 'centos':
      return major ? `CentOS:${major}` : 'CentOS';
    case 'ol':
    case 'oracle':
      return major ? `Oracle Linux:${major}` : 'Oracle Linux';
    case 'opensuse-leap':
    case 'opensuse-tumbleweed':
      return ver ? `openSUSE:${ver}` : 'openSUSE';
    case 'sles':
      return major ? `SLES:${major}` : 'SLES';
    case 'photon':
      return major ? `Photon OS:${major}` : 'Photon OS';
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

const fs = require('fs');
const os = require('os');
const path = require('path');

function readCStringBounds(buf, start, end) {
  if (start < 0 || start >= end || start >= buf.length) return '';
  const limit = Math.min(end, buf.length);
  let pos = start;
  while (pos < limit && buf[pos] !== 0) pos++;
  return buf.subarray(start, pos).toString('utf8');
}

function stripRpmSourceSuffix(srcRpm, version, release) {
  if (!srcRpm) return null;
  let s = String(srcRpm).replace(/\.(?:nosrc|src)\.rpm$/i, '').replace(/\.rpm$/i, '');
  if (version && release && s.endsWith(`-${version}-${release}`)) {
    return s.slice(0, -(version.length + release.length + 2)) || s;
  }
  const match = s.match(/^(.+?)-[^-]+-[^-]+$/);
  return match ? match[1] : s;
}

/**
 * Parses a binary RPM package header blob (with optional 8-byte `\x8e\xad\xe8\x01`
 * immutable header lead, or raw `[nindex][hsize]` blob as stored in `rpmdb.sqlite`).
 */
function parseRpmHeaderBlob(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return null;
  const hasLeadMagic = buf[0] === 0x8e && buf[1] === 0xad && buf[2] === 0xe8 && buf[3] === 0x01;
  const hdrStart = hasLeadMagic ? 8 : 0;
  if (hdrStart + 8 > buf.length) return null;

  const nindex = buf.readUInt32BE(hdrStart);
  const hsize = buf.readUInt32BE(hdrStart + 4);
  if (nindex <= 0 || nindex > 4096 || hsize <= 0 || hsize > 8 * 1024 * 1024) return null;

  const indexBase = hdrStart + 8;
  const storeBase = indexBase + (nindex * 16);
  const storeEnd = storeBase + hsize;
  if (storeEnd > buf.length) return null;

  const record = { name: null, version: null, release: null, epoch: null, license: null, arch: null, sourceRpm: null };
  for (let i = 0; i < nindex; i++) {
    const entryOff = indexBase + (i * 16);
    const tag = buf.readUInt32BE(entryOff);
    const type = buf.readUInt32BE(entryOff + 4);
    const dataOff = buf.readUInt32BE(entryOff + 8);
    const absOff = storeBase + dataOff;
    if (absOff < storeBase || absOff >= storeEnd) continue;

    if (tag === 1000 && (type === 6 || type === 9)) record.name = readCStringBounds(buf, absOff, storeEnd);
    else if (tag === 1001 && (type === 6 || type === 9)) record.version = readCStringBounds(buf, absOff, storeEnd);
    else if (tag === 1002 && (type === 6 || type === 9)) record.release = readCStringBounds(buf, absOff, storeEnd);
    else if (tag === 1003 && type === 4 && absOff + 4 <= storeEnd) record.epoch = buf.readInt32BE(absOff);
    else if (tag === 1014 && (type === 6 || type === 9)) record.license = readCStringBounds(buf, absOff, storeEnd);
    else if (tag === 1022 && (type === 6 || type === 9)) record.arch = readCStringBounds(buf, absOff, storeEnd);
    else if (tag === 1044 && (type === 6 || type === 9)) record.sourceRpm = readCStringBounds(buf, absOff, storeEnd);
  }

  if (!record.name || !record.version) return null;
  const verRel = record.release ? `${record.version}-${record.release}` : record.version;
  const evr = Number.isInteger(record.epoch) && record.epoch > 0 ? `${record.epoch}:${verRel}` : verRel;
  const sourceName = stripRpmSourceSuffix(record.sourceRpm, record.version, record.release) || record.name;

  return {
    name: record.name,
    version: evr,
    sourceName,
    license: record.license || null,
    arch: record.arch || null
  };
}

/**
 * Parses an RPM SQLite package database (`rpmdb.sqlite`) via `better-sqlite3`
 * in an isolated temporary file.
 */
function parseRpmSqliteBuffer(dbBuffer, distro = {}) {
  if (!Buffer.isBuffer(dbBuffer) || dbBuffer.length < 100) {
    throw new Error('RPM SQLite database buffer is empty or truncated');
  }
  const Database = require('better-sqlite3');
  const distroId = (distro.id && distro.id !== 'unknown') ? distro.id : 'rhel';
  const ecosystem = distro.osvEcosystem || 'Red Hat';
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-rpmdb-'));
  const tmpPath = path.join(tmpDir, 'rpmdb.sqlite');
  let db = null;
  try {
    fs.writeFileSync(tmpPath, dbBuffer, { mode: 0o600 });
    db = new Database(tmpPath, { readonly: true, fileMustExist: true });
    const hasPackages = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='Packages'").get();
    if (!hasPackages) {
      throw new Error('rpmdb.sqlite does not contain a Packages table');
    }
    const rows = db.prepare('SELECT blob FROM Packages').all();
    const packages = [];
    for (const row of rows) {
      const parsed = parseRpmHeaderBlob(Buffer.isBuffer(row.blob) ? row.blob : Buffer.from(row.blob || []));
      if (!parsed) continue;
      packages.push({
        ...parsed,
        ecosystem,
        purl: toOsPurl({ kind: 'rpm', distroId, name: parsed.name, version: parsed.version, arch: parsed.arch })
      });
    }
    return packages;
  } finally {
    try { if (db) db.close(); } catch { /* ignore */ }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

/**
 * Parses textual/JSON RPM manifests (e.g. UBI micro `/etc/rpm-manifest.json` or NEVRA dumps).
 */
function parseRpmManifest(content, distro = {}) {
  if (!content) return [];
  const distroId = (distro.id && distro.id !== 'unknown') ? distro.id : 'rhel';
  const ecosystem = distro.osvEcosystem || 'Red Hat';
  const text = String(content).trim();
  const packages = [];

  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text);
      const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.packages) ? parsed.packages : []);
      for (const item of list) {
        if (!item || !item.name || !item.version) continue;
        const verRel = item.release ? `${item.version}-${item.release}` : item.version;
        const evr = item.epoch && Number(item.epoch) > 0 ? `${item.epoch}:${verRel}` : verRel;
        packages.push({
          name: item.name,
          version: evr,
          sourceName: item.sourceName || item.name,
          license: item.license || null,
          arch: item.arch || null,
          ecosystem,
          purl: toOsPurl({ kind: 'rpm', distroId, name: item.name, version: evr, arch: item.arch })
        });
      }
      return packages;
    } catch { /* fall through to line parser */ }
  }

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const cols = line.split('\t');
    if (cols.length >= 2) {
      const [name, version, release = '', arch = '', epoch = '', sourceRpm = '', license = ''] = cols;
      if (!name || !version) continue;
      const verRel = release ? `${version}-${release}` : version;
      const evr = epoch && Number(epoch) > 0 ? `${epoch}:${verRel}` : verRel;
      packages.push({
        name,
        version: evr,
        sourceName: stripRpmSourceSuffix(sourceRpm, version, release) || name,
        license: license || null,
        arch: arch || null,
        ecosystem,
        purl: toOsPurl({ kind: 'rpm', distroId, name, version: evr, arch: arch || null })
      });
    }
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
  parseRpmHeaderBlob,
  parseRpmSqliteBuffer,
  parseRpmManifest,
  mergeOsPackages,
  toOsPurl
};

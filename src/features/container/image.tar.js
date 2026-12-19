// src/features/container/image.tar.js
//
// Zero-dependency streaming POSIX USTAR / PAX / GNU-LongLink tar & tar.gz reader
// for Docker `docker save` archives, OCI image layouts, extracted rootfs dirs,
// and local Docker/Podman image exports — streaming layer tarballs in O(1) memory
// without extracting full layers or writing temporary files from image contents.

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { Writable } = require('stream');
const { pipeline } = require('stream/promises');
const spawn = require('cross-spawn');
const {
  parseOsRelease,
  parseApkInstalled,
  parseDpkgStatus,
  parseRpmSqliteBuffer,
  parseRpmManifest,
  mergeOsPackages
} = require('./os-packages.parser');
const { buildContainerFinding, isSensitiveSecretAssignment } = require('./dockerfile.scanner');

const MAX_FILE_BYTES = 32 * 1024 * 1024;

function normalizeArchivePath(p) {
  return String(p || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
}

function parseTarSize(field) {
  if (field.length > 0 && (field[0] & 0x80) !== 0) {
    let val = 0;
    for (let i = 1; i < field.length; i++) {
      val = (val * 256) + field[i];
    }
    return val;
  }
  const str = field.toString('ascii').replace(/\0.*$/, '').trim();
  if (!str) return 0;
  const parsed = parseInt(str, 8);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function readCString(buf, start, end) {
  const slice = buf.subarray(start, end);
  const nullIdx = slice.indexOf(0);
  return (nullIdx >= 0 ? slice.subarray(0, nullIdx) : slice).toString('utf8');
}

function parsePaxAttributes(buf) {
  const attrs = {};
  const text = buf.toString('utf8');
  let pos = 0;
  while (pos < text.length) {
    const spaceIdx = text.indexOf(' ', pos);
    if (spaceIdx < 0) break;
    const len = parseInt(text.slice(pos, spaceIdx), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const rec = text.slice(spaceIdx + 1, pos + len);
    const eq = rec.indexOf('=');
    if (eq > 0) {
      const k = rec.slice(0, eq);
      const v = rec.slice(eq + 1).replace(/\n$/, '');
      attrs[k] = v;
    }
    pos += len;
  }
  return attrs;
}

/**
 * Creates a streaming tar (or gzip-compressed tar) decoder Writable.
 * Calls `shouldCapture(name, size, type)` per entry:
 * - return false to skip bytes on the fly
 * - return true to buffer up to MAX_FILE_BYTES and invoke `onEntry({ name, size, type, buffer })`
 * - OR pass `onStreamChunk(entry, chunk)` option to stream large nested layer tarballs without buffering.
 */
function createTarWritable({ shouldCapture, onEntry, openEntryStream }) {
  let rawBuf = Buffer.alloc(0);
  let state = 'header';
  let current = null;
  let remaining = 0;
  let padding = 0;
  let capturedChunks = [];
  let capturedLen = 0;
  let paxNext = {};
  let gnuLongName = null;
  let zeroBlocks = 0;
  let done = false;

  async function processTarChunk(chunk) {
    if (done || chunk.length === 0) return;
    rawBuf = rawBuf.length > 0 ? Buffer.concat([rawBuf, chunk]) : chunk;

    while (!done) {
      if (state === 'header') {
        if (rawBuf.length < 512) break;
        const hdr = rawBuf.subarray(0, 512);
        rawBuf = rawBuf.subarray(512);

        if (hdr.every(b => b === 0)) {
          zeroBlocks++;
          if (zeroBlocks >= 2) {
            done = true;
            break;
          }
          continue;
        }
        zeroBlocks = 0;

        const namePart = readCString(hdr, 0, 100);
        const prefixPart = readCString(hdr, 345, 500);
        const rawType = hdr[156] === 0 ? '0' : String.fromCharCode(hdr[156]);
        let name = prefixPart ? `${prefixPart}/${namePart}` : namePart;
        if (gnuLongName !== null) {
          name = gnuLongName;
          gnuLongName = null;
        }
        if (paxNext.path) name = paxNext.path;

        let size = parseTarSize(hdr.subarray(124, 136));
        if (paxNext.size) {
          const paxSize = parseInt(paxNext.size, 10);
          if (Number.isFinite(paxSize) && paxSize >= 0) size = paxSize;
        }
        paxNext = {};

        const normName = normalizeArchivePath(name);
        padding = (512 - (size % 512)) % 512;
        remaining = size;

        const isMetaHeader = rawType === 'x' || rawType === 'L';
        const isRegular = rawType === '0' || rawType === '7';
        const streamTarget = isRegular && openEntryStream ? openEntryStream(normName, size, rawType) : null;
        const wantBuffer = !streamTarget
          && (isMetaHeader || (isRegular && shouldCapture && shouldCapture(normName, size, rawType)))
          && size <= MAX_FILE_BYTES;

        current = { name: normName, size, type: rawType, wantBuffer, streamTarget };
        capturedChunks = [];
        capturedLen = 0;

        if (remaining > 0) {
          state = 'data';
        } else {
          if (streamTarget) await finishEntryStream(streamTarget);
          else if (wantBuffer && isRegular && onEntry) {
            await onEntry({ name: normName, size: 0, type: rawType, buffer: Buffer.alloc(0) });
          }
          if (padding > 0) state = 'pad';
        }
      } else if (state === 'data') {
        if (rawBuf.length === 0) break;
        const take = Math.min(remaining, rawBuf.length);
        const slice = rawBuf.subarray(0, take);
        if (current.streamTarget) {
          await writeEntryStream(current.streamTarget, slice);
        } else if (current.wantBuffer && capturedLen + take <= MAX_FILE_BYTES) {
          capturedChunks.push(slice);
          capturedLen += take;
        }
        rawBuf = rawBuf.subarray(take);
        remaining -= take;

        if (remaining === 0) {
          if (current.streamTarget) {
            await finishEntryStream(current.streamTarget);
          } else {
            const fullBuf = current.wantBuffer ? Buffer.concat(capturedChunks, capturedLen) : null;
            capturedChunks = [];
            if (current.type === 'x' && fullBuf) {
              paxNext = parsePaxAttributes(fullBuf);
            } else if (current.type === 'L' && fullBuf) {
              gnuLongName = fullBuf.toString('utf8').replace(/\0.*$/, '');
            } else if (current.wantBuffer && fullBuf && onEntry) {
              await onEntry({ name: current.name, size: current.size, type: current.type, buffer: fullBuf });
            }
          }
          state = padding > 0 ? 'pad' : 'header';
        }
      } else if (state === 'pad') {
        if (rawBuf.length < padding) break;
        rawBuf = rawBuf.subarray(padding);
        padding = 0;
        state = 'header';
      }
    }
  }

  let head = Buffer.alloc(0);
  let mode = null; // 'raw' | 'gzip'
  let gunzip = null;
  let gunzipPromise = null;

  return new Writable({
    async write(chunk, _enc, cb) {
      try {
        if (!mode) {
          head = Buffer.concat([head, chunk]);
          if (head.length < 2) {
            cb();
            return;
          }
          if (head[0] === 0x1f && head[1] === 0x8b) {
            mode = 'gzip';
            gunzip = zlib.createGunzip();
            gunzipPromise = (async () => {
              for await (const decChunk of gunzip) {
                await processTarChunk(decChunk);
              }
            })();
            const ok = gunzip.write(head);
            head = Buffer.alloc(0);
            if (!ok) await new Promise(resolve => gunzip.once('drain', resolve));
          } else {
            mode = 'raw';
            const first = head;
            head = Buffer.alloc(0);
            await processTarChunk(first);
          }
          cb();
          return;
        }

        if (mode === 'gzip') {
          const ok = gunzip.write(chunk);
          if (!ok) await new Promise(resolve => gunzip.once('drain', resolve));
        } else {
          await processTarChunk(chunk);
        }
        cb();
      } catch (err) {
        cb(err);
      }
    },
    async final(cb) {
      try {
        if (mode === 'gzip' && gunzip) {
          gunzip.end();
          await gunzipPromise;
        } else if (!mode && head.length > 0) {
          await processTarChunk(head);
          head = Buffer.alloc(0);
        }
        cb();
      } catch (err) {
        cb(err);
      }
    }
  });
}

function writeEntryStream(target, chunk) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      target.removeListener('drain', onDrain);
      reject(err);
    };
    const onDrain = () => {
      target.removeListener('error', onError);
      resolve();
    };
    target.once('error', onError);
    if (target.write(chunk)) {
      target.removeListener('error', onError);
      resolve();
    } else {
      target.once('drain', onDrain);
    }
  });
}

function finishEntryStream(target) {
  return new Promise((resolve, reject) => {
    target.once('error', reject);
    target.end(resolve);
  });
}

async function streamTarEntries(rawStream, shouldCapture, onEntry, openEntryStream = null) {
  const writer = createTarWritable({ shouldCapture, onEntry, openEntryStream });
  await pipeline(rawStream, writer);
}

function isInterestingImageFile(normPath) {
  if (!normPath) return false;
  const base = path.posix.basename(normPath);
  if (base.startsWith('.wh.')) return true;
  if (
    normPath === 'etc/os-release'
    || normPath === 'usr/lib/os-release'
    || normPath === 'etc/alpine-release'
    || normPath === 'etc/debian_version'
    || normPath === 'etc/redhat-release'
    || normPath === 'etc/fedora-release'
    || normPath === 'etc/rocky-release'
    || normPath === 'etc/almalinux-release'
    || normPath === 'etc/system-release'
    || normPath === 'etc/rpm-manifest.json'
    || normPath === 'var/lib/rpm-manifest.json'
    || normPath === 'var/lib/rpm/rpmdb.sqlite'
    || normPath === 'usr/lib/sysimage/rpm/rpmdb.sqlite'
    || normPath === 'var/lib/rpm/Packages'
    || normPath === 'usr/lib/sysimage/rpm/Packages'
    || normPath === 'var/lib/rpm/Packages.db'
    || normPath === 'usr/lib/sysimage/rpm/installed'
    || normPath === 'lib/apk/db/installed'
    || normPath === 'usr/lib/apk/db/installed'
    || normPath === 'var/lib/dpkg/status'
    || normPath.startsWith('var/lib/dpkg/status.d/')
  ) {
    return true;
  }
  if (base === 'package.json' && (normPath.includes('node_modules/') || !normPath.includes('/') || normPath.startsWith('app/') || normPath.startsWith('usr/src/app/') || normPath.startsWith('srv/'))) {
    return true;
  }
  return false;
}

function applyWhiteoutToVirtualFs(vfs, normPath) {
  const dir = path.posix.dirname(normPath);
  const base = path.posix.basename(normPath);
  const prefix = dir === '.' ? '' : `${dir}/`;
  if (base === '.wh..wh..opq') {
    for (const key of Array.from(vfs.keys())) {
      if (key.startsWith(prefix)) vfs.delete(key);
    }
    return true;
  }
  if (base.startsWith('.wh.')) {
    const targetName = base.slice(4);
    const targetPath = `${prefix}${targetName}`;
    vfs.delete(targetPath);
    for (const key of Array.from(vfs.keys())) {
      if (key.startsWith(`${targetPath}/`)) vfs.delete(key);
    }
    return true;
  }
  return false;
}

function resolveImageConfigSecurity(configJson, sourceLabel) {
  const findings = [];
  if (!configJson || typeof configJson !== 'object') return findings;

  const cfg = configJson.config || configJson;
  const user = String(cfg.User || '').trim();
  const userPart = user.split(':')[0].toLowerCase();
  if (!userPart || userPart === 'root' || userPart === '0') {
    findings.push(buildContainerFinding({
      ruleId: 'container-image-root-user',
      file: sourceLabel,
      line: 1,
      severity: 'HIGH',
      source: 'ContainerImage',
      message: user
        ? `Container image config runs as root user ("User": "${user}")`
        : 'Container image config has no non-root User set (defaults to UID 0 root)',
      risk: 'Containers launched from this image default to root privileges unless overridden by runtime policy',
      fix: 'Set a non-root numeric USER in the image build configuration'
    }));
  }

  for (const envEntry of cfg.Env || []) {
    const eq = String(envEntry).indexOf('=');
    if (eq <= 0) continue;
    const key = String(envEntry).slice(0, eq).trim();
    const val = String(envEntry).slice(eq + 1).trim();
    if (isSensitiveSecretAssignment(key, val)) {
      findings.push(buildContainerFinding({
        ruleId: 'container-image-secret-env',
        file: sourceLabel,
        line: 1,
        severity: 'CRITICAL',
        source: 'ContainerImage',
        message: `Container image config Env leaks secret ${key}=<redacted>`,
        risk: 'Image runtime environment variables are readable in plaintext from image metadata',
        fix: `Rebuild the image without ${key} in Config.Env and pass secrets only at runtime`
      }));
    }
  }

  if (!cfg.Healthcheck) {
    findings.push(buildContainerFinding({
      ruleId: 'container-image-missing-healthcheck',
      file: sourceLabel,
      line: 1,
      severity: 'LOW',
      confidence: 'medium',
      source: 'ContainerImage',
      message: 'Container image config defines no Healthcheck probe',
      risk: 'Runtime health state cannot be probed natively without orchestrator overrides',
      fix: 'Define a HEALTHCHECK instruction when building the image'
    }));
  }

  return findings;
}

function extractNpmPackagesFromVfs(vfs) {
  const found = [];
  const seen = new Set();
  for (const [filePath, buf] of vfs.entries()) {
    if (!filePath.endsWith('package.json') || !filePath.includes('node_modules/')) continue;
    try {
      const parsed = JSON.parse(buf.toString('utf8'));
      if (!parsed || typeof parsed.name !== 'string' || typeof parsed.version !== 'string') continue;
      const key = `${parsed.name}@${parsed.version}`;
      if (seen.has(key)) continue;
      seen.add(key);
      found.push({
        name: parsed.name,
        version: parsed.version,
        sourceName: parsed.name,
        ecosystem: 'npm',
        license: typeof parsed.license === 'string' ? parsed.license : null,
        purl: `pkg:npm/${parsed.name.startsWith('@') ? `%40${parsed.name.slice(1)}` : parsed.name}@${parsed.version}`,
        imagePath: `/${filePath}`
      });
    } catch { /* ignore invalid json */ }
  }
  return found;
}

function buildInventoryFromVfs(vfs, configJson, sourceLabel, imageTag = null) {
  const osReleaseText = vfs.get('etc/os-release')?.toString('utf8')
    || vfs.get('usr/lib/os-release')?.toString('utf8')
    || '';
  const alpineRelease = vfs.get('etc/alpine-release')?.toString('utf8') || null;
  const debianVersion = vfs.get('etc/debian_version')?.toString('utf8') || null;
  const redhatRelease = vfs.get('etc/redhat-release')?.toString('utf8')
    || vfs.get('etc/fedora-release')?.toString('utf8')
    || vfs.get('etc/rocky-release')?.toString('utf8')
    || vfs.get('etc/almalinux-release')?.toString('utf8')
    || vfs.get('etc/system-release')?.toString('utf8')
    || null;
  let distro = parseOsRelease(osReleaseText, { alpineRelease, debianVersion });
  if (distro.id === 'unknown' && redhatRelease) {
    const trimmedRh = redhatRelease.trim();
    const inferredId = /fedora/i.test(trimmedRh)
      ? 'fedora'
      : (/rocky/i.test(trimmedRh) ? 'rocky' : (/almalinux/i.test(trimmedRh) ? 'almalinux' : 'rhel'));
    const verMatch = trimmedRh.match(/\brelease\s+(\d+(?:\.\d+)?)/i);
    distro = {
      ...distro,
      id: inferredId,
      versionId: verMatch?.[1] || '',
      prettyName: trimmedRh || 'Red Hat Enterprise Linux',
      osvEcosystem: inferredId === 'fedora'
        ? (verMatch?.[1] ? `Fedora:${verMatch[1].split('.')[0]}` : 'Fedora')
        : (inferredId === 'rocky'
          ? (verMatch?.[1] ? `Rocky Linux:${verMatch[1].split('.')[0]}` : 'Rocky Linux')
          : (inferredId === 'almalinux'
            ? (verMatch?.[1] ? `AlmaLinux:${verMatch[1].split('.')[0]}` : 'AlmaLinux')
            : (verMatch?.[1] ? `Red Hat:${verMatch[1].split('.')[0]}` : 'Red Hat')))
    };
  }

  const pkgLists = [];
  const apkText = vfs.get('lib/apk/db/installed')?.toString('utf8')
    || vfs.get('usr/lib/apk/db/installed')?.toString('utf8');
  const hasApkDb = Boolean(apkText);
  if (apkText) pkgLists.push(parseApkInstalled(apkText, distro));

  const dpkgMain = vfs.get('var/lib/dpkg/status')?.toString('utf8');
  let hasDpkgDb = Boolean(dpkgMain);
  if (dpkgMain) pkgLists.push(parseDpkgStatus(dpkgMain, distro));

  for (const [p, buf] of vfs.entries()) {
    if (p.startsWith('var/lib/dpkg/status.d/')) {
      hasDpkgDb = true;
      pkgLists.push(parseDpkgStatus(buf.toString('utf8'), distro));
    }
  }

  let hasRpmDb = false;
  let rpmParseError = null;
  const rpmSqliteBuf = vfs.get('var/lib/rpm/rpmdb.sqlite') || vfs.get('usr/lib/sysimage/rpm/rpmdb.sqlite');
  if (rpmSqliteBuf) {
    try {
      pkgLists.push(parseRpmSqliteBuffer(rpmSqliteBuf, distro));
      hasRpmDb = true;
    } catch (err) {
      rpmParseError = err.message;
    }
  }

  const rpmManifestBuf = vfs.get('etc/rpm-manifest.json')
    || vfs.get('var/lib/rpm-manifest.json')
    || vfs.get('usr/lib/sysimage/rpm/installed');
  if (!hasRpmDb && rpmManifestBuf) {
    const manifestPkgs = parseRpmManifest(rpmManifestBuf.toString('utf8'), distro);
    if (manifestPkgs.length > 0) {
      pkgLists.push(manifestPkgs);
      hasRpmDb = true;
    }
  }

  const hasLegacyRpmBdb = Boolean(
    !hasRpmDb
    && (vfs.has('var/lib/rpm/Packages') || vfs.has('usr/lib/sysimage/rpm/Packages') || vfs.has('var/lib/rpm/Packages.db'))
  );
  const hasSupportedPkgDb = hasApkDb || hasDpkgDb || hasRpmDb;

  const osPackages = mergeOsPackages(pkgLists);
  const npmPackages = extractNpmPackagesFromVfs(vfs);
  const configFindings = resolveImageConfigSecurity(configJson, sourceLabel);

  return {
    source: sourceLabel,
    imageTag: imageTag || sourceLabel,
    distro,
    hasApkDb,
    hasDpkgDb,
    hasRpmDb,
    hasLegacyRpmBdb,
    ...(rpmParseError ? { rpmParseError } : {}),
    hasSupportedPkgDb,
    osPackages,
    npmPackages,
    config: configJson
      ? {
        user: configJson.config?.User || '',
        architecture: configJson.architecture || null,
        os: configJson.os || null,
        hasHealthcheck: Boolean(configJson.config?.Healthcheck),
        envCount: Array.isArray(configJson.config?.Env) ? configJson.config.Env.length : 0
      }
      : null,
    configFindings
  };
}

function resolveBlobPath(digest) {
  if (!digest || typeof digest !== 'string') return null;
  const [algo, hex] = digest.split(':');
  if (!algo || !hex) return null;
  return `blobs/${algo}/${hex}`;
}

/**
 * Inspects a Docker `docker save` or OCI archive (.tar / .tar.gz / .tgz) using streaming O(1) layer traversal.
 */
async function inspectImageTarball(tarPath, { imageTag = null } = {}) {
  if (!tarPath || !fs.existsSync(tarPath)) {
    throw new Error(`Container image archive not found: ${tarPath}`);
  }

  const topEntries = new Map();
  await streamTarEntries(
    fs.createReadStream(tarPath),
    (name, size) => (
      name === 'manifest.json'
      || name === 'index.json'
      || name === 'oci-layout'
      || (name.endsWith('.json') && size <= 2 * 1024 * 1024)
      || (name.startsWith('blobs/') && size <= 2 * 1024 * 1024)
    ),
    entry => {
      topEntries.set(entry.name, entry.buffer);
    }
  );

  let configJson = null;
  let layerPaths = [];
  let repoTag = imageTag;

  if (topEntries.has('manifest.json')) {
    const manifestArr = JSON.parse(topEntries.get('manifest.json').toString('utf8'));
    const entry = Array.isArray(manifestArr) ? manifestArr[0] : manifestArr;
    if (entry?.RepoTags?.length && !repoTag) repoTag = entry.RepoTags[0];
    if (entry?.Config) {
      const cfgBuf = topEntries.get(normalizeArchivePath(entry.Config));
      if (cfgBuf) configJson = JSON.parse(cfgBuf.toString('utf8'));
    }
    if (Array.isArray(entry?.Layers)) {
      layerPaths = entry.Layers.map(normalizeArchivePath);
    }
  } else if (topEntries.has('index.json')) {
    const indexJson = JSON.parse(topEntries.get('index.json').toString('utf8'));
    const firstDesc = indexJson?.manifests?.[0];
    if (firstDesc?.annotations?.['org.opencontainers.image.ref.name'] && !repoTag) {
      repoTag = firstDesc.annotations['org.opencontainers.image.ref.name'];
    }
    const manifestBuf = topEntries.get(normalizeArchivePath(resolveBlobPath(firstDesc?.digest)));
    if (manifestBuf) {
      const ociManifest = JSON.parse(manifestBuf.toString('utf8'));
      const cfgBuf = topEntries.get(normalizeArchivePath(resolveBlobPath(ociManifest?.config?.digest)));
      if (cfgBuf) configJson = JSON.parse(cfgBuf.toString('utf8'));
      layerPaths = (ociManifest?.layers || []).map(l => normalizeArchivePath(resolveBlobPath(l.digest))).filter(Boolean);
    }
  }

  const wantedLayers = new Set(layerPaths);
  const layerEvents = new Map();
  const vfs = new Map();

  if (wantedLayers.size > 0) {
    await streamTarEntries(
      fs.createReadStream(tarPath),
      null,
      null,
      (name) => {
        if (!wantedLayers.has(name)) return null;
        const events = [];
        layerEvents.set(name, events);
        return createTarWritable({
          shouldCapture: isInterestingImageFile,
          onEntry: (entry) => {
            events.push({ name: entry.name, buffer: entry.buffer });
          }
        });
      }
    );

    for (const lp of layerPaths) {
      for (const ev of layerEvents.get(lp) || []) {
        if (applyWhiteoutToVirtualFs(vfs, ev.name)) continue;
        vfs.set(ev.name, ev.buffer);
      }
    }
  }

  const label = repoTag || path.basename(tarPath);
  return buildInventoryFromVfs(vfs, configJson, label, repoTag);
}

/**
 * Inspects an extracted rootfs directory or unpacked OCI image layout directory.
 */
async function inspectImageDirectory(dirPath, { imageTag = null } = {}) {
  const ociLayoutPath = path.join(dirPath, 'oci-layout');
  const indexJsonPath = path.join(dirPath, 'index.json');
  if (fs.existsSync(ociLayoutPath) && fs.existsSync(indexJsonPath)) {
    const indexJson = JSON.parse(fs.readFileSync(indexJsonPath, 'utf8'));
    const desc = indexJson?.manifests?.[0];
    const refTag = imageTag || desc?.annotations?.['org.opencontainers.image.ref.name'] || null;
    const manifestRel = resolveBlobPath(desc?.digest);
    if (!manifestRel || !fs.existsSync(path.join(dirPath, manifestRel))) {
      throw new Error(`OCI layout manifest missing under ${dirPath}`);
    }
    const ociManifest = JSON.parse(fs.readFileSync(path.join(dirPath, manifestRel), 'utf8'));
    const cfgRel = resolveBlobPath(ociManifest?.config?.digest);
    const configJson = cfgRel && fs.existsSync(path.join(dirPath, cfgRel))
      ? JSON.parse(fs.readFileSync(path.join(dirPath, cfgRel), 'utf8'))
      : null;

    const vfs = new Map();
    for (const layer of ociManifest?.layers || []) {
      const layerRel = resolveBlobPath(layer?.digest);
      const layerAbs = layerRel ? path.join(dirPath, layerRel) : null;
      if (!layerAbs || !fs.existsSync(layerAbs)) continue;
      await streamTarEntries(
        fs.createReadStream(layerAbs),
        isInterestingImageFile,
        entry => {
          if (applyWhiteoutToVirtualFs(vfs, entry.name)) return;
          vfs.set(entry.name, entry.buffer);
        }
      );
    }
    return buildInventoryFromVfs(vfs, configJson, refTag || path.basename(dirPath), refTag);
  }

  const vfs = new Map();
  const relCandidates = [
    'etc/os-release',
    'usr/lib/os-release',
    'etc/alpine-release',
    'etc/debian_version',
    'etc/redhat-release',
    'etc/fedora-release',
    'etc/rocky-release',
    'etc/almalinux-release',
    'etc/system-release',
    'etc/rpm-manifest.json',
    'var/lib/rpm-manifest.json',
    'var/lib/rpm/rpmdb.sqlite',
    'usr/lib/sysimage/rpm/rpmdb.sqlite',
    'var/lib/rpm/Packages',
    'usr/lib/sysimage/rpm/Packages',
    'var/lib/rpm/Packages.db',
    'usr/lib/sysimage/rpm/installed',
    'lib/apk/db/installed',
    'usr/lib/apk/db/installed',
    'var/lib/dpkg/status'
  ];
  for (const rel of relCandidates) {
    const abs = path.join(dirPath, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      vfs.set(rel, fs.readFileSync(abs));
    }
  }
  const dpkgDir = path.join(dirPath, 'var/lib/dpkg/status.d');
  if (fs.existsSync(dpkgDir) && fs.statSync(dpkgDir).isDirectory()) {
    for (const f of fs.readdirSync(dpkgDir)) {
      const abs = path.join(dpkgDir, f);
      if (fs.statSync(abs).isFile()) vfs.set(`var/lib/dpkg/status.d/${f}`, fs.readFileSync(abs));
    }
  }

  if (vfs.size === 0) return null;
  return buildInventoryFromVfs(vfs, null, imageTag || path.basename(dirPath), imageTag);
}

/**
 * Saves and inspects a local Docker/Podman image reference safely via spawnSync (never shell).
 */
async function inspectLocalRuntimeImage(imageRef, { runner = spawn } = {}) {
  if (!imageRef || typeof imageRef !== 'string' || imageRef.startsWith('-') || /[\s;&|`$<>]/.test(imageRef)) {
    throw new Error(`Invalid container image reference: ${imageRef}`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devcompass-img-'));
  const outTar = path.join(tmpDir, 'image.tar');
  try {
    let saved = false;
    let lastError = 'Docker or Podman daemon is not available locally';
    for (const bin of ['docker', 'podman']) {
      const res = runner.sync(bin, ['save', '-o', outTar, imageRef], { encoding: 'utf8', timeout: 60000 });
      if (res && res.status === 0 && fs.existsSync(outTar)) {
        saved = true;
        break;
      }
      if (res && res.error && res.error.code === 'ENOENT') continue;
      if (res && (res.stderr || res.error)) {
        lastError = (res.stderr || res.error.message || '').trim() || `${bin} save failed`;
      }
    }
    if (!saved) {
      throw new Error(lastError);
    }
    return await inspectImageTarball(outTar, { imageTag: imageRef });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

module.exports = {
  createTarWritable,
  streamTarEntries,
  parsePaxAttributes,
  inspectImageTarball,
  inspectImageDirectory,
  inspectLocalRuntimeImage,
  buildInventoryFromVfs,
  resolveImageConfigSecurity
};

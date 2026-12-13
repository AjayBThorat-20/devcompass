// src/features/security/source-scanner.js
//
// Static malicious source code & in-memory .tgz tarball analyzer for v5.2.0.
// Inspects package source files (especially JS scripts invoked by install hooks
// like `"postinstall": "node ./setup.js"`) without ever extracting tarballs to
// node_modules or executing package code.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const INSTALL_HOOKS = ['preinstall', 'install', 'postinstall', 'prepare'];
const DEFAULT_MAX_FILE_BYTES = 256 * 1024;
const DEFAULT_MAX_FILES_PER_PKG = 10;
const DEFAULT_MAX_PACKAGES = 300;
const DEFAULT_MAX_TAR_BYTES = 16 * 1024 * 1024;
const SCANNABLE_EXTS = new Set(['.js', '.cjs', '.mjs']);

const CREDENTIAL_PATTERN = /(?:\.ssh\/(?:id_rsa|id_ed25519|authorized_keys|known_hosts)|\.aws\/credentials|\.npmrc\b|\.kube\/config|\.docker\/config\.json|\b(?:NPM_TOKEN|AWS_SECRET_ACCESS_KEY|GITHUB_TOKEN|GH_TOKEN|SLACK_BOT_TOKEN|DISCORD_TOKEN|PRIVATE_KEY)\b)/;
const OUTBOUND_NET_PATTERN = /(?:\bfetch\s*\(|(?:https?|require\(['"]https?['"]\))\.(?:get|request)\s*\(|net\.(?:connect|createConnection)\s*\(|dgram\.createSocket\s*\(|new\s+WebSocket\s*\(|dns\.(?:resolve|lookup)[A-Za-z]*\s*\(|\b(?:curl|wget|Invoke-WebRequest)\b)/;
const DOWNLOAD_PATTERN = /(?:\bfetch\s*\(|(?:https?|require\(['"]https?['"]\))\.(?:get|request)\s*\(|\b(?:curl|wget|Invoke-WebRequest)\b)/;
const SHELL_EXEC_PATTERN = /(?:child_process|\b(?:bash|sh|zsh)\s+-c\b|powershell(?:\.exe)?\s+-(?:e|enc|encodedcommand)\b|cmd(?:\.exe)?\s+\/c\b)/;
const DYNAMIC_EVAL_PATTERN = /(?:(?:^|[^.\w$])eval\s*\(|new\s+Function\s*\(|vm\.runIn(?:New|This)?Context\s*\()/;
const BASE64_DECODE_PATTERN = /(?:Buffer\.from\([^)]*['"]base64['"]|\batob\s*\()/;
const CONSECUTIVE_HEX_ESCAPE = /(?:\\x[0-9a-fA-F]{2}){4,}/;
const CONSECUTIVE_UNI_ESCAPE = /(?:\\u[0-9a-fA-F]{4}){4,}/;
const OBFUSCATOR_ID_PATTERN = /\b_0x[a-f0-9]{4,}\b/;
const KNOWN_EXFIL_ENDPOINTS = /(?:discord(?:app)?\.com\/api\/webhooks\/|api\.telegram\.org\/bot|webhook\.site\/|oastify\.com\b|burpcollaborator\.net\b|interact\.sh\b)/i;
const PUBLIC_IP_URL_PATTERN = /\bhttps?:\/\/(?!127\.0\.0\.1\b|0\.0\.0\.0\b|10\.\d+\.\d+\.\d+\b|192\.168\.\d+\.\d+\b|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+\b)\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?(?:\/|['"`\s])/;

function findFirstMatchLine(code, regex) {
  const flags = regex.flags.replace('g', '');
  const single = new RegExp(regex.source, flags);
  const match = single.exec(code);
  if (!match) return 1;
  return code.slice(0, match.index).split('\n').length;
}

function countPatternMatches(code, regex, cap = 25) {
  const global = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`);
  let count = 0;
  while (global.exec(code) !== null) {
    count++;
    if (count >= cap) break;
  }
  return count;
}

function parseInstallScriptTargets(scripts = {}) {
  const targets = new Set();
  if (!scripts || typeof scripts !== 'object') return [];

  for (const hook of INSTALL_HOOKS) {
    const cmd = typeof scripts[hook] === 'string' ? scripts[hook].trim() : '';
    if (!cmd) continue;

    // Split chained shell commands (`&&`, `;`, `||`) and look for `node <path>` or script paths
    const segments = cmd.split(/&&|\|\||;/);
    for (const seg of segments) {
      const nodeMatch = seg.match(/\bnode(?:\.exe)?\s+(?:--[^\s]+\s+)*(['"]?)([^'"\s]+?\.(?:[cm]?js|jsx|ts))\1/i);
      if (nodeMatch && nodeMatch[2]) {
        targets.add(nodeMatch[2].replace(/^\.\//, ''));
      }
      const scriptMatch = seg.match(/(?:^|\s)(\.?\/[^\s'"]+?\.(?:sh|ps1|[cm]?js))/i);
      if (scriptMatch && scriptMatch[1]) {
        targets.add(scriptMatch[1].replace(/^\.\//, ''));
      }
    }
  }
  return Array.from(targets);
}

function analyzeSourceCode(code, { filePath = 'index.js', isInstallEntry = false } = {}) {
  if (typeof code !== 'string' || !code.trim()) return [];
  const findings = [];

  const hasCredentialRef = CREDENTIAL_PATTERN.test(code);
  const hasOutboundNet = OUTBOUND_NET_PATTERN.test(code);
  if (hasCredentialRef && hasOutboundNet) {
    findings.push({
      ruleId: 'credential-exfiltration',
      severity: 'CRITICAL',
      file: filePath,
      line: findFirstMatchLine(code, CREDENTIAL_PATTERN),
      reason: `Reads credential or secret tokens alongside outbound network activity in "${filePath}"`
    });
  }

  if (KNOWN_EXFIL_ENDPOINTS.test(code)) {
    findings.push({
      ruleId: 'c2-webhook-exfil',
      severity: 'CRITICAL',
      file: filePath,
      line: findFirstMatchLine(code, KNOWN_EXFIL_ENDPOINTS),
      reason: `References known webhook/OAST exfiltration endpoint in "${filePath}"`
    });
  }

  const hasDownload = DOWNLOAD_PATTERN.test(code);
  const hasShell = SHELL_EXEC_PATTERN.test(code);
  const writesTempOrChmod = /(?:chmodSync\s*\(|os\.tmpdir\s*\(\)|writeFile(?:Sync)?\s*\([^)]*\.(?:sh|ps1|exe|dll|so|bin))/i.test(code);
  if (hasDownload && hasShell && (isInstallEntry || writesTempOrChmod)) {
    findings.push({
      ruleId: 'install-hook-backdoor',
      severity: isInstallEntry ? 'CRITICAL' : 'HIGH',
      file: filePath,
      line: findFirstMatchLine(code, SHELL_EXEC_PATTERN),
      reason: `${isInstallEntry ? 'Install hook script' : 'Dropper module'} "${filePath}" downloads remote payloads and executes system commands`
    });
  }

  const hexCount = countPatternMatches(code, CONSECUTIVE_HEX_ESCAPE, 5);
  const uniCount = countPatternMatches(code, CONSECUTIVE_UNI_ESCAPE, 5);
  const hasObfuscator = hexCount >= 2 || uniCount >= 2 || OBFUSCATOR_ID_PATTERN.test(code);
  const hasBase64Exec = BASE64_DECODE_PATTERN.test(code) && (DYNAMIC_EVAL_PATTERN.test(code) || hasShell);
  const hasObfuscatedExec = hasObfuscator && (DYNAMIC_EVAL_PATTERN.test(code) || hasShell || hasOutboundNet);

  if (hasBase64Exec || hasObfuscatedExec) {
    findings.push({
      ruleId: 'obfuscated-execution',
      severity: isInstallEntry ? 'CRITICAL' : 'HIGH',
      file: filePath,
      line: findFirstMatchLine(code, hasBase64Exec ? BASE64_DECODE_PATTERN : OBFUSCATOR_ID_PATTERN),
      reason: `Contains heavily obfuscated or base64-encoded payload execution in "${filePath}"`
    });
  }

  if (isInstallEntry && PUBLIC_IP_URL_PATTERN.test(code) && (hasShell || hasOutboundNet)) {
    findings.push({
      ruleId: 'c2-webhook-exfil',
      severity: 'HIGH',
      file: filePath,
      line: findFirstMatchLine(code, PUBLIC_IP_URL_PATTERN),
      reason: `Install script "${filePath}" connects to a hardcoded public IP address`
    });
  }

  return findings;
}

function collectCandidateRelativeFiles(pkgDir, pkgJson, maxFiles = DEFAULT_MAX_FILES_PER_PKG) {
  const ordered = [];
  const seen = new Set();

  const addRel = (rel, isInstallEntry = false) => {
    if (!rel || typeof rel !== 'string') return;
    const clean = path.posix.normalize(rel.replace(/\\/g, '/').replace(/^\.\//, ''));
    if (clean.startsWith('..') || path.isAbsolute(clean)) return;
    if (seen.has(clean)) return;
    seen.add(clean);
    ordered.push({ rel: clean, isInstallEntry });
  };

  for (const target of parseInstallScriptTargets(pkgJson?.scripts)) {
    addRel(target, true);
  }

  if (typeof pkgJson?.main === 'string') addRel(pkgJson.main, false);
  if (typeof pkgJson?.exports === 'string') addRel(pkgJson.exports, false);
  if (typeof pkgJson?.bin === 'string') addRel(pkgJson.bin, false);
  else if (pkgJson?.bin && typeof pkgJson.bin === 'object') {
    for (const binPath of Object.values(pkgJson.bin)) addRel(binPath, false);
  }

  addRel('index.js', false);
  addRel('index.cjs', false);
  addRel('index.mjs', false);

  try {
    for (const entry of fs.readdirSync(pkgDir, { withFileTypes: true })) {
      if (ordered.length >= maxFiles) break;
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!SCANNABLE_EXTS.has(ext) || entry.name.endsWith('.min.js')) continue;
      addRel(entry.name, false);
    }
  } catch { /* ignore unreadable dirs */ }

  return ordered.slice(0, maxFiles);
}

function resolvePackageDir(projectPath, installPaths, pkgName) {
  const candidates = Array.isArray(installPaths) && installPaths.length > 0
    ? installPaths.map(rel => path.join(projectPath, rel))
    : [path.join(projectPath, 'node_modules', pkgName)];

  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
  }
  return null;
}

function scanPackageSources(projectPath, graph = null, declaredDeps = {}, options = {}) {
  const {
    maxPackages = DEFAULT_MAX_PACKAGES,
    maxFilesPerPkg = DEFAULT_MAX_FILES_PER_PKG,
    maxFileBytes = DEFAULT_MAX_FILE_BYTES
  } = options;

  const targets = [];
  if (graph && !graph.incomplete && graph.nodes instanceof Map && graph.nodes.size > 0) {
    for (const node of graph.nodes.values()) {
      targets.push({ name: node.name, version: node.version, paths: node.paths });
    }
  } else {
    for (const name of Object.keys(declaredDeps || {})) {
      targets.push({ name, version: null, paths: [`node_modules/${name}`] });
    }
  }

  const findings = [];
  let scannedPackages = 0;
  let scannedFiles = 0;

  for (const target of targets.slice(0, maxPackages)) {
    const pkgDir = resolvePackageDir(projectPath, target.paths, target.name);
    if (!pkgDir) continue;

    let pkgJson;
    try {
      pkgJson = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
    } catch {
      continue;
    }

    scannedPackages++;
    const resolvedDir = fs.realpathSync(pkgDir);
    const candidates = collectCandidateRelativeFiles(pkgDir, pkgJson, maxFilesPerPkg);
    const pkgHits = [];

    for (const { rel, isInstallEntry } of candidates) {
      const fullPath = path.resolve(pkgDir, rel);
      try {
        if (!fs.existsSync(fullPath)) continue;
        const realFile = fs.realpathSync(fullPath);
        if (realFile !== resolvedDir && !realFile.startsWith(resolvedDir + path.sep)) continue;
        const stat = fs.statSync(realFile);
        if (!stat.isFile() || stat.size > maxFileBytes) continue;
        const code = fs.readFileSync(realFile, 'utf8');
        scannedFiles++;
        pkgHits.push(...analyzeSourceCode(code, { filePath: rel, isInstallEntry }));
      } catch { /* ignore unreadable files */ }
    }

    if (pkgHits.length > 0) {
      const topSeverity = pkgHits.some(h => h.severity === 'CRITICAL') ? 'critical' : 'high';
      const primary = pkgHits.find(h => h.severity === 'CRITICAL') || pkgHits[0];
      findings.push({
        package: target.name,
        version: target.version || pkgJson.version || 'unknown',
        type: 'malicious-source',
        severity: topSeverity,
        file: primary.file,
        line: primary.line,
        indicators: [...new Set(pkgHits.map(h => h.ruleId))],
        files: [...new Set(pkgHits.map(h => h.file))],
        description: `Malicious source pattern in ${target.name}: ${pkgHits.map(h => h.reason).join('; ')}`,
        risk: 'Installed package source contains high-risk backdoor, exfiltration, or obfuscated execution patterns',
        fix: `Audit ${target.name} files (${[...new Set(pkgHits.map(h => h.file))].join(', ')}) and remove package if unverified`
      });
    }
  }

  return { findings, scannedPackages, scannedFiles };
}

function verifyTarballIntegrity(tgzBuffer, expectedIntegrity) {
  if (!expectedIntegrity || typeof expectedIntegrity !== 'string') {
    return { checked: false, valid: null };
  }
  const match = expectedIntegrity.match(/^(sha512|sha256|sha1)-([A-Za-z0-9+/=]+)$/);
  if (!match) return { checked: false, valid: null };
  const [, alg, expectedB64] = match;
  const actualB64 = crypto.createHash(alg).update(tgzBuffer).digest('base64');
  return { checked: true, valid: actualB64 === expectedB64, algorithm: alg };
}

function parseOctal(buf, start, length) {
  const raw = buf.slice(start, start + length).toString('utf8').replace(/\0.*$/, '').trim();
  if (!raw) return 0;
  const val = parseInt(raw, 8);
  return Number.isFinite(val) ? val : 0;
}

function extractTarballEntries(tgzBuffer, { maxDecompressedBytes = DEFAULT_MAX_TAR_BYTES, maxFiles = 200, maxFileBytes = DEFAULT_MAX_FILE_BYTES } = {}) {
  const tarBuf = zlib.gunzipSync(tgzBuffer, { maxOutputLength: maxDecompressedBytes });
  const entries = new Map();
  let offset = 0;
  let paxPath = null;
  let gnuLongName = null;

  while (offset + 512 <= tarBuf.length && entries.size < maxFiles) {
    const header = tarBuf.slice(offset, offset + 512);
    // Two zero blocks denote EOF
    if (header.every(b => b === 0)) break;

    const rawName = header.slice(0, 100).toString('utf8').replace(/\0.*$/, '');
    const prefix = header.slice(345, 500).toString('utf8').replace(/\0.*$/, '');
    const typeFlag = String.fromCharCode(header[156]);
    const size = parseOctal(header, 124, 12);
    offset += 512;

    if (offset + size > tarBuf.length) break;
    const dataSlice = tarBuf.slice(offset, offset + size);
    const blocks = Math.ceil(size / 512) * 512;
    offset += blocks;

    if (typeFlag === 'L') {
      gnuLongName = dataSlice.toString('utf8').replace(/\0.*$/, '');
      continue;
    }
    if (typeFlag === 'x') {
      const paxText = dataSlice.toString('utf8');
      const m = paxText.match(/\d+\spath=([^\n]+)/);
      if (m) paxPath = m[1];
      continue;
    }

    const entryPath = (paxPath || gnuLongName || (prefix ? `${prefix}/${rawName}` : rawName)).replace(/^\.\//, '');
    paxPath = null;
    gnuLongName = null;

    if ((typeFlag === '0' || typeFlag === '\0') && entryPath && size <= maxFileBytes) {
      const normalized = entryPath.replace(/^[^/]+\//, '');
      entries.set(normalized, dataSlice.toString('utf8'));
    }
  }

  return entries;
}

function scanTarballBuffer(tgzBuffer, { integrity = null, maxFileBytes = DEFAULT_MAX_FILE_BYTES, maxFiles = 25 } = {}) {
  if (!Buffer.isBuffer(tgzBuffer) || tgzBuffer.length === 0) {
    throw new Error('Tarball payload is empty or invalid');
  }

  const integrityResult = verifyTarballIntegrity(tgzBuffer, integrity);
  if (integrityResult.checked && !integrityResult.valid) {
    return {
      integrityVerified: false,
      integrityMismatch: true,
      packageJson: null,
      scannedFiles: 0,
      findings: [{
        ruleId: 'tarball-integrity-mismatch',
        severity: 'CRITICAL',
        file: 'tarball',
        line: 1,
        reason: `Tarball ${integrityResult.algorithm} digest does not match registry dist.integrity`
      }]
    };
  }

  const entries = extractTarballEntries(tgzBuffer, { maxFileBytes });
  let pkgJson = null;
  if (entries.has('package.json')) {
    try { pkgJson = JSON.parse(entries.get('package.json')); } catch { /* ignore invalid */ }
  }

  const installTargets = new Set(parseInstallScriptTargets(pkgJson?.scripts));
  const findings = [];
  let scannedFiles = 0;

  // Scan install hook targets first, then general JS entries
  const paths = Array.from(entries.keys()).sort((a, b) => {
    const aHook = installTargets.has(a) ? 0 : 1;
    const bHook = installTargets.has(b) ? 0 : 1;
    return aHook - bHook;
  });

  for (const relPath of paths) {
    if (scannedFiles >= maxFiles) break;
    const ext = path.extname(relPath).toLowerCase();
    const isHook = installTargets.has(relPath);
    if (!isHook && !SCANNABLE_EXTS.has(ext) && ext !== '.sh' && ext !== '.ps1') continue;
    if (relPath.endsWith('.min.js') && !isHook) continue;

    scannedFiles++;
    const content = entries.get(relPath);
    findings.push(...analyzeSourceCode(content, { filePath: relPath, isInstallEntry: isHook }));
  }

  return {
    integrityVerified: integrityResult.checked ? integrityResult.valid : null,
    integrityMismatch: false,
    packageJson: pkgJson,
    scannedFiles,
    findings
  };
}

module.exports = {
  parseInstallScriptTargets,
  analyzeSourceCode,
  scanPackageSources,
  extractTarballEntries,
  scanTarballBuffer,
  verifyTarballIntegrity
};

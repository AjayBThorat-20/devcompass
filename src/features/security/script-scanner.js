// src/features/security/script-scanner.js
//
// Pure static supply-chain heuristic inspection for installed lifecycle scripts
// (preinstall / install / postinstall / prepare) and unencrypted/unauthenticated
// dependency source URLs (`http://`, `git://`). Never executes package scripts.

const fs = require('fs');
const path = require('path');

const INSTALL_HOOKS = ['preinstall', 'install', 'postinstall', 'prepare'];
const MAINTAINER_TRANSFER_WINDOW_MS = 180 * 24 * 60 * 60 * 1000;
const SIZE_JUMP_MIN_RATIO = 5;
const SIZE_JUMP_MIN_BYTES = 500 * 1024;

const SCRIPT_RISK_RULES = [
  {
    id: 'remote-shell-pipe',
    severity: 'CRITICAL',
    pattern: /\b(curl|wget|fetch|Invoke-WebRequest|iwr)\b[^|;\n]*(\|\s*(sh|bash|zsh|pwsh|powershell|node)\b|>\s*[^\s]+\.(sh|ps1|exe|dll|so)\b)/i,
    reason: 'Downloads and pipes remote content straight into a shell or executable'
  },
  {
    id: 'encoded-powershell',
    severity: 'CRITICAL',
    pattern: /\b(pwsh|powershell)(\.exe)?\b[^\n]*\s-(e|enc|encodedcommand)\b/i,
    reason: 'Runs encoded PowerShell command during install'
  },
  {
    id: 'inline-node-network-eval',
    severity: 'CRITICAL',
    pattern: /\bnode\s+(-e|--eval)\b[^\n]*(https?:\/\/|fetch\s*\(|Buffer\.from\([^)]+base64|eval\s*\()/i,
    reason: 'Executes inline Node payload referencing network URLs, eval, or base64 decoding'
  },
  {
    id: 'obfuscated-eval',
    severity: 'HIGH',
    pattern: /(\b(eval|Function)\s*\([^\n]*(atob|Buffer\.from|\\x[0-9a-fA-F]{2})|Buffer\.from\([^)]*,\s*['"]base64['"]\s*\)[^\n]*(exec|spawn|eval))/i,
    reason: 'Contains obfuscated base64/hex evaluation or command execution'
  },
  {
    id: 'credential-exfil',
    severity: 'CRITICAL',
    pattern: /((\.ssh\/|\.aws\/|\.npmrc|id_rsa|GITHUB_TOKEN|NPM_TOKEN)[^\n]*(curl|wget|https?:\/\/|fetch\()|(curl|wget|https?:\/\/|fetch\()[^\n]*(\.ssh\/|\.aws\/|\.npmrc|id_rsa|GITHUB_TOKEN|NPM_TOKEN))/i,
    reason: 'References credential files or secrets alongside outbound network commands'
  }
];

function analyzeScriptString(scriptCmd) {
  if (typeof scriptCmd !== 'string' || !scriptCmd.trim()) return [];
  const hits = [];
  for (const rule of SCRIPT_RISK_RULES) {
    if (rule.pattern.test(scriptCmd)) {
      hits.push({ ruleId: rule.id, severity: rule.severity, reason: rule.reason });
    }
  }
  return hits;
}

function readPackageScripts(projectPath, installPaths, pkgName) {
  const candidates = Array.isArray(installPaths) && installPaths.length > 0
    ? installPaths.map(rel => path.join(projectPath, rel, 'package.json'))
    : [path.join(projectPath, 'node_modules', pkgName, 'package.json')];

  for (const pkgPath of candidates) {
    try {
      if (!fs.existsSync(pkgPath)) continue;
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg?.scripts && typeof pkg.scripts === 'object') {
        const hooks = {};
        for (const hook of INSTALL_HOOKS) {
          if (typeof pkg.scripts[hook] === 'string' && pkg.scripts[hook].trim()) {
            hooks[hook] = pkg.scripts[hook].trim();
          }
        }
        return { version: pkg.version || null, hooks };
      }
    } catch { /* ignore unreadable package.json */ }
  }
  return { version: null, hooks: {} };
}

function scanInstallScripts(projectPath, graph = null, declaredDeps = {}) {
  const findings = [];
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

  for (const target of targets) {
    const { version, hooks } = readPackageScripts(projectPath, target.paths, target.name);
    for (const [hook, cmd] of Object.entries(hooks)) {
      const hits = analyzeScriptString(cmd);
      if (hits.length === 0) continue;
      const topSeverity = hits.some(h => h.severity === 'CRITICAL') ? 'CRITICAL' : 'HIGH';
      const sanitizedCmd = cmd
        .replace(/(https?:\/\/)[^@\s/]+@/gi, '$1[REDACTED]@')
        .replace(/((?:token|apikey|api_key|api-key|secret|password|passwd|auth|bearer)[=:\s]+)[^\s&"';]+/gi, '$1[REDACTED]')
        .replace(/\b(gh[pousr]_[A-Za-z0-9_]{16,}|npm_[A-Za-z0-9]{16,}|sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16})\b/g, '[REDACTED]');
      findings.push({
        package: target.name,
        version: target.version || version || 'unknown',
        type: 'suspicious-script',
        severity: topSeverity.toLowerCase(),
        hook,
        command: sanitizedCmd.length > 160 ? `${sanitizedCmd.slice(0, 157)}...` : sanitizedCmd,
        indicators: hits.map(h => h.ruleId),
        description: `Suspicious ${hook} script in ${target.name}: ${hits.map(h => h.reason).join('; ')}`,
        risk: `Runs unverified ${hook} lifecycle payload during npm install`,
        fix: `Inspect node_modules/${target.name}/package.json (${hook}) or use npm install --ignore-scripts`
      });
    }
  }

  return findings;
}

function enrichInstallScripts(projectPath, installScripts, graph = null) {
  if (!Array.isArray(installScripts) || installScripts.length === 0) return installScripts;
  return installScripts.map(entry => {
    const node = graph?.nodes?.get?.(`${entry.package}@${entry.version}`);
    const { hooks } = readPackageScripts(projectPath, node?.paths, entry.package);
    const indicators = [];
    for (const cmd of Object.values(hooks)) {
      for (const hit of analyzeScriptString(cmd)) {
        if (!indicators.includes(hit.ruleId)) indicators.push(hit.ruleId);
      }
    }
    return {
      ...entry,
      ...(Object.keys(hooks).length > 0 ? { hooks: Object.keys(hooks) } : {}),
      suspicious: indicators.length > 0,
      ...(indicators.length > 0 ? { indicators } : {})
    };
  });
}

function scanManifestSources(packageJson = {}) {
  const warnings = [];
  for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    const deps = packageJson?.[section];
    if (!deps || typeof deps !== 'object') continue;
    for (const [name, spec] of Object.entries(deps)) {
      if (typeof spec !== 'string') continue;
      const trimmed = spec.trim();
      if (/^http:\/\//i.test(trimmed)) {
        warnings.push({
          package: name,
          version: trimmed,
          type: 'unpinned-source',
          severity: 'high',
          description: `Dependency "${name}" uses unencrypted http:// source (${trimmed}) in ${section}`,
          risk: 'Vulnerable to man-in-the-middle tampering during install',
          fix: 'Switch to an https:// URL or a pinned npm registry version'
        });
      } else if (/^git:\/\//i.test(trimmed)) {
        warnings.push({
          package: name,
          version: trimmed,
          type: 'unpinned-source',
          severity: 'high',
          description: `Dependency "${name}" uses unauthenticated git:// transport (${trimmed}) in ${section}`,
          risk: 'Unauthenticated git:// transport lacks integrity/TLS verification',
          fix: 'Use git+https:// with a commit hash or publish to a registry'
        });
      }
    }
  }
  return warnings;
}

function scanRegistrySignals(registryDataMap, { nowMs = Date.now() } = {}) {
  const warnings = [];
  if (!registryDataMap || typeof registryDataMap[Symbol.iterator] !== 'function') return warnings;

  for (const [name, data] of registryDataMap) {
    const sc = data?.supplyChain;
    if (!sc) continue;

    if (sc.maintainerTransfer) {
      const publishedMs = sc.latestPublishedAt ? new Date(sc.latestPublishedAt).getTime() : NaN;
      const isRecent = Number.isFinite(publishedMs) && nowMs - publishedMs >= 0 && nowMs - publishedMs <= MAINTAINER_TRANSFER_WINDOW_MS;
      if (isRecent) {
        const provNote = sc.hasProvenance ? 'with npm provenance' : 'without npm provenance attestations';
        warnings.push({
          package: name,
          version: data.version || 'latest',
          type: 'maintainer-transfer',
          // Heuristic publisher changes are kept below high-gate failure severity
          // so routine multi-maintainer handoffs do not break --fail-on high.
          severity: sc.hasProvenance ? 'low' : 'medium',
          publisher: sc.latestPublisher,
          previousPublishers: sc.previousPublishers || [],
          hasProvenance: !!sc.hasProvenance,
          description: `Recent maintainer/publisher change in ${name}@${data.version || 'latest'} (${sc.latestPublisher}, ${provNote})`,
          risk: 'Sudden publisher handoffs are a common package-takeover vector',
          fix: `Review release diff for ${name}@${data.version || 'latest'} before upgrading`
        });
      }
    }

    if (typeof sc.sizeJumpRatio === 'number' && sc.sizeJumpRatio >= SIZE_JUMP_MIN_RATIO && (sc.sizeJumpBytes || 0) >= SIZE_JUMP_MIN_BYTES) {
      const addedKB = Math.round(sc.sizeJumpBytes / 1024);
      const provNote = sc.hasProvenance ? 'with npm provenance' : 'without npm provenance attestations';
      warnings.push({
        package: name,
        version: data.version || 'latest',
        type: 'tarball-size-jump',
        severity: sc.hasProvenance ? 'medium' : 'high',
        sizeJumpRatio: sc.sizeJumpRatio,
        sizeJumpBytes: sc.sizeJumpBytes,
        hasProvenance: !!sc.hasProvenance,
        description: `Unpacked package size of ${name}@${data.version || 'latest'} jumped ${sc.sizeJumpRatio}x (+${addedKB} KB, ${provNote})`,
        risk: 'Sudden unpacked-size spikes can indicate bundled payloads or obfuscated assets',
        fix: `Inspect published files of ${name}@${data.version || 'latest'} before installing`
      });
    }

    if (sc.provenanceDowngrade) {
      warnings.push({
        package: name,
        version: data.version || 'latest',
        type: 'provenance-downgrade',
        severity: 'high',
        hasProvenance: false,
        description: `Provenance attestations disappeared in ${name}@${data.version || 'latest'} despite prior signed releases`,
        risk: 'An unattested publish on a previously CI-provenanced package can indicate stolen maintainer tokens or manual tampering',
        fix: `Verify why CI provenance stopped for ${name}@${data.version || 'latest'} before upgrading`
      });
    }
  }

  return warnings;
}

module.exports = {
  scanInstallScripts,
  enrichInstallScripts,
  scanManifestSources,
  scanRegistrySignals,
  analyzeScriptString
};

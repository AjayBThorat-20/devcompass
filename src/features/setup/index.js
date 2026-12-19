// src/features/setup/index.js
//
// Guided, reversible per-client MCP & CI setup adapters (`DX-40`–`DX-48`, `DX-64`):
// Supports `cursor`, `claude`, `codex`, `vscode`, and `ci` in project or user scope.
// Preserves all pre-existing user configurations, pins exact package version, binds
// workspace `allowedRoots`, previews before writing (requires `--yes`), verifies
// live MCP JSON-RPC handshake, and cleanly uninstalls only DevCompass's entry.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { PassThrough } = require('stream');
const chalk = require('chalk');
const pkg = require('../../../package.json');
const { createMcpServer } = require('../mcp/server');

const SUPPORTED_TARGETS = ['cursor', 'claude', 'codex', 'vscode', 'ci'];

function resolveTargetConfigPath(target, { projectPath = process.cwd(), scope = 'project', homeDir = os.homedir() } = {}) {
  const proj = path.resolve(projectPath);
  const home = path.resolve(homeDir);
  if (target === 'cursor') {
    return scope === 'user' ? path.join(home, '.cursor', 'mcp.json') : path.join(proj, '.cursor', 'mcp.json');
  }
  if (target === 'claude') {
    return scope === 'user' ? path.join(home, '.claude.json') : path.join(proj, '.mcp.json');
  }
  if (target === 'vscode') {
    return scope === 'user'
      ? path.join(home, '.config', 'Code', 'User', 'mcp.json')
      : path.join(proj, '.vscode', 'mcp.json');
  }
  if (target === 'codex') {
    return scope === 'user' ? path.join(home, '.codex', 'config.toml') : path.join(proj, '.codex', 'config.toml');
  }
  if (target === 'ci') {
    return path.join(proj, '.github', 'workflows', 'devcompass.yml');
  }
  throw new Error(`Unsupported setup target "${target}" (valid: ${SUPPORTED_TARGETS.join(', ')})`);
}

function buildPinnedMcpEntry(projectPath) {
  const resolved = path.resolve(projectPath);
  return {
    command: 'npx',
    args: ['-y', `devcompass@${pkg.version}`, 'mcp', '--allowed-root', resolved]
  };
}

function mergeJsonMcpConfig(existingText, containerKey, entry) {
  let obj = {};
  if (existingText && existingText.trim()) {
    obj = JSON.parse(existingText);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      throw new Error('Existing MCP JSON configuration root must be an object');
    }
  }
  const servers = obj[containerKey] && typeof obj[containerKey] === 'object' && !Array.isArray(obj[containerKey])
    ? { ...obj[containerKey] }
    : {};
  servers.devcompass = entry;
  return JSON.stringify({ ...obj, [containerKey]: servers }, null, 2) + '\n';
}

function removeJsonMcpEntry(existingText, containerKey) {
  if (!existingText || !existingText.trim()) return { changed: false, content: existingText };
  const obj = JSON.parse(existingText);
  if (!obj || typeof obj !== 'object' || !obj[containerKey] || !Object.prototype.hasOwnProperty.call(obj[containerKey], 'devcompass')) {
    return { changed: false, content: existingText };
  }
  const nextServers = { ...obj[containerKey] };
  delete nextServers.devcompass;
  const nextObj = { ...obj, [containerKey]: nextServers };
  return { changed: true, content: JSON.stringify(nextObj, null, 2) + '\n' };
}

function formatTomlString(str) {
  return JSON.stringify(String(str));
}

function buildCodexTomlSection(entry) {
  const argsLiteral = `[${entry.args.map(formatTomlString).join(', ')}]`;
  return [
    '[mcp_servers.devcompass]',
    `command = ${formatTomlString(entry.command)}`,
    `args = ${argsLiteral}`
  ].join('\n');
}

function mergeCodexToml(existingText, entry) {
  const section = buildCodexTomlSection(entry);
  if (!existingText || !existingText.trim()) {
    return `${section}\n`;
  }
  const lines = existingText.split(/\r?\n/);
  const out = [];
  let inDevcompassSection = false;
  let replaced = false;

  for (const line of lines) {
    const headerMatch = line.match(/^\s*\[([^\]]+)\]\s*(?:#.*)?$/);
    if (headerMatch) {
      const sectionName = headerMatch[1].trim();
      if (sectionName === 'mcp_servers.devcompass' || sectionName.startsWith('mcp_servers.devcompass.')) {
        if (!replaced) {
          out.push(section);
          replaced = true;
        }
        inDevcompassSection = true;
        continue;
      }
      inDevcompassSection = false;
    }
    if (!inDevcompassSection) {
      out.push(line);
    }
  }

  if (!replaced) {
    if (out.length > 0 && out[out.length - 1] !== '') out.push('');
    out.push(section);
  }
  return out.join('\n').replace(/\n*$/, '\n');
}

function removeCodexTomlEntry(existingText) {
  if (!existingText || !existingText.trim()) return { changed: false, content: existingText };
  const lines = existingText.split(/\r?\n/);
  const out = [];
  let inDevcompassSection = false;
  let changed = false;

  for (const line of lines) {
    const headerMatch = line.match(/^\s*\[([^\]]+)\]\s*(?:#.*)?$/);
    if (headerMatch) {
      const sectionName = headerMatch[1].trim();
      if (sectionName === 'mcp_servers.devcompass' || sectionName.startsWith('mcp_servers.devcompass.')) {
        inDevcompassSection = true;
        changed = true;
        continue;
      }
      inDevcompassSection = false;
    }
    if (!inDevcompassSection) {
      out.push(line);
    }
  }

  if (!changed) return { changed: false, content: existingText };
  const trimmed = out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
  return { changed: true, content: trimmed ? `${trimmed}\n` : '' };
}

function buildMinimalCiWorkflow() {
  return [
    'name: DevCompass Security Scan',
    '',
    'on:',
    '  pull_request:',
    '  push:',
    '    branches: [main, master]',
    '',
    'permissions:',
    '  contents: read',
    '',
    'jobs:',
    '  devcompass:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
    '        with:',
    '          persist-credentials: false',
    '      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0',
    '        with:',
    '          node-version: "24"',
    '      - name: Run DevCompass scan (fail-closed policy gate)',
    `        run: npx --yes devcompass@${pkg.version} scan --fail-on high --format sarif > devcompass.sarif`,
    ''
  ].join('\n');
}

async function verifyMcpHandshake(projectPath) {
  const input = new PassThrough();
  const output = new PassThrough();
  const received = [];
  let buf = '';
  output.on('data', chunk => {
    buf += chunk.toString('utf8');
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const l of lines) {
      if (l.trim()) received.push(JSON.parse(l));
    }
  });

  const server = createMcpServer({ input, output, allowedRoots: [path.resolve(projectPath)], isolateStdout: false });
  const runPromise = server.start();
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
  input.end();
  await runPromise;

  const byId = new Map(received.map(r => [r.id, r]));
  const initOk = Boolean(byId.get(1)?.result?.protocolVersion);
  const tools = byId.get(2)?.result?.tools || [];
  return {
    ok: initOk && tools.some(t => t.name === 'devcompass_analyze'),
    protocolVersion: byId.get(1)?.result?.protocolVersion || null,
    toolCount: tools.length
  };
}

function inspectSetupStatus({ projectPath = process.cwd(), scope = 'project', homeDir = os.homedir() } = {}) {
  const statuses = {};
  for (const target of SUPPORTED_TARGETS) {
    const filePath = resolveTargetConfigPath(target, { projectPath, scope, homeDir });
    const exists = fs.existsSync(filePath);
    let configured = false;
    let error = null;
    if (exists) {
      try {
        const text = fs.readFileSync(filePath, 'utf8');
        if (target === 'codex') {
          configured = /^\s*\[mcp_servers\.devcompass\]/m.test(text);
        } else if (target === 'ci') {
          configured = /devcompass/i.test(text);
        } else {
          const obj = JSON.parse(text);
          const containerKey = target === 'vscode' ? 'servers' : 'mcpServers';
          configured = Boolean(obj?.[containerKey]?.devcompass);
        }
      } catch (err) {
        error = err.message;
      }
    }
    statuses[target] = { target, scope, filePath, exists, configured, ...(error ? { error } : {}) };
  }
  return statuses;
}

async function runSetup(target, options = {}) {
  const {
    projectPath = process.cwd(),
    scope = 'project',
    homeDir = os.homedir(),
    yes = false,
    dryRun = false,
    statusOnly = false,
    uninstall = false,
    json = false,
    silent = false,
    verifyHandshake = true
  } = options;

  if (statusOnly || !target) {
    const statuses = inspectSetupStatus({ projectPath, scope, homeDir });
    const handshake = verifyHandshake ? await verifyMcpHandshake(projectPath) : null;
    const payload = { action: 'status', projectPath: path.resolve(projectPath), scope, targets: statuses, handshake };
    if (json) console.log(JSON.stringify(payload, null, 2));
    else if (!silent) {
      console.log(chalk.bold.cyan(`\n⚙️  DevCompass Setup Status (${scope} scope)\n`));
      for (const s of Object.values(statuses)) {
        console.log(`  ${s.configured ? chalk.green('✔') : chalk.gray('○')} ${s.target.padEnd(8)} ${s.filePath}`);
      }
      if (handshake) {
        console.log(`  MCP Handshake: ${handshake.ok ? chalk.green(`OK (${handshake.toolCount} tools, v${handshake.protocolVersion})`) : chalk.red('FAILED')}\n`);
      }
    }
    return payload;
  }

  if (!SUPPORTED_TARGETS.includes(target)) {
    throw new Error(`Unknown setup target "${target}". Valid targets: ${SUPPORTED_TARGETS.join(', ')}`);
  }

  const resolvedProject = path.resolve(projectPath);
  const targetPath = resolveTargetConfigPath(target, { projectPath: resolvedProject, scope, homeDir });
  const existed = fs.existsSync(targetPath);
  const existingText = existed ? fs.readFileSync(targetPath, 'utf8') : '';
  const entry = buildPinnedMcpEntry(resolvedProject);

  let nextText = null;
  let changed = true;

  if (uninstall) {
    if (!existed) {
      changed = false;
      nextText = '';
    } else if (target === 'codex') {
      const rmRes = removeCodexTomlEntry(existingText);
      changed = rmRes.changed;
      nextText = rmRes.content;
    } else if (target === 'ci') {
      changed = /npx.*devcompass|devcompass/i.test(existingText);
      nextText = null;
    } else {
      const containerKey = target === 'vscode' ? 'servers' : 'mcpServers';
      const rmRes = removeJsonMcpEntry(existingText, containerKey);
      changed = rmRes.changed;
      nextText = rmRes.content;
    }
  } else if (target === 'codex') {
    nextText = mergeCodexToml(existingText, entry);
  } else if (target === 'ci') {
    nextText = existed ? existingText : buildMinimalCiWorkflow();
    if (existed && !/devcompass/i.test(existingText)) {
      throw new Error(`Workflow ${targetPath} already exists cleanly; pass --dry-run or choose a dedicated workflow filename to avoid overwriting existing CI jobs.`);
    }
    changed = !existed;
  } else {
    const containerKey = target === 'vscode' ? 'servers' : 'mcpServers';
    nextText = mergeJsonMcpConfig(existingText, containerKey, entry);
  }

  const shouldWrite = Boolean(yes && !dryRun && changed);
  let backupPath = null;
  let handshake = null;

  if (shouldWrite) {
    if (existed) {
      backupPath = `${targetPath}.bak`;
      fs.writeFileSync(backupPath, existingText, 'utf8');
    }
    if (uninstall && target === 'ci') {
      if (fs.existsSync(targetPath)) fs.rmSync(targetPath, { force: true });
    } else {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, nextText, 'utf8');
    }
    if (!uninstall && target !== 'ci' && verifyHandshake) {
      handshake = await verifyMcpHandshake(resolvedProject);
    }
  }

  const result = {
    action: uninstall ? 'uninstall' : 'install',
    target,
    scope,
    targetPath,
    existed,
    changed,
    applied: shouldWrite,
    previewOnly: !shouldWrite,
    backupPath,
    preview: nextText,
    handshake
  };

  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (!silent) {
    if (shouldWrite) {
      console.log(chalk.green(`\n✔ Updated ${target} configuration at ${targetPath}`));
      if (backupPath) console.log(chalk.gray(`  Backup saved: ${backupPath}`));
      if (handshake) console.log(chalk.green(`  ✔ MCP handshake verified (${handshake.toolCount} tools, protocol ${handshake.protocolVersion})\n`));
    } else {
      console.log(chalk.yellow(`\n⚠️  Preview only — pass --yes to write ${targetPath}\n`));
      if (nextText) console.log(nextText);
    }
  }

  return result;
}

module.exports = {
  SUPPORTED_TARGETS,
  resolveTargetConfigPath,
  buildPinnedMcpEntry,
  mergeJsonMcpConfig,
  removeJsonMcpEntry,
  mergeCodexToml,
  removeCodexTomlEntry,
  verifyMcpHandshake,
  inspectSetupStatus,
  runSetup
};

// src/features/mcp/tools.js
//
// MCP tool & resource handlers backed directly by DevCompass's core engine.
// All console/stdout writes emitted by underlying analyzers/loggers during an
// MCP tool call are silenced cleanly so the stdio JSON-RPC stream on stdout is
// never corrupted.

const fs = require('fs');
const path = require('path');
const { runAnalyze } = require('../analyze');
const { loadDependencyGraph } = require('../../core/graph');
const { why } = require('../../core/graph/why');
const { createFixPlan, selectActions } = require('../fix/planners/fix.planner');
const { loadProjectConfig } = require('../../core/config/project-config');
const { loadBaseline } = require('../../core/services/baseline');
const { checkPackagesBeforeInstall } = require('../preinstall/preinstall.checker');
const { analyzeUnusedCode } = require('../unused');
const { analyzeReachability } = require('../reachability');
const { analyzeContainer } = require('../container');
const { analyzeEcosystems } = require('../ecosystems');

const SCHEMA_DIR = path.resolve(__dirname, '../../../schema');

const TOOL_DEFINITIONS = [
  {
    name: 'devcompass_check_package',
    description: 'Pre-install security, supply-chain, and license audit for candidate npm packages BEFORE installing (detects non-existent slopsquatting packages, typosquats, OSV CVEs + KEV/EPSS, install scripts, provenance, maintainer handoffs, and license policy violations).',
    inputSchema: {
      type: 'object',
      properties: {
        packages: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          description: 'Package names or version specs to inspect (e.g. ["express@^4.18.0", "lodash@4.17.15"]).'
        },
        projectPath: { type: 'string', description: 'Project directory for devcompass.config.json policy lookup.' },
        strict: { type: 'boolean', description: 'Treat warnings as blocking (exitCode: 1).' },
        failOn: { type: 'string', enum: ['critical', 'high', 'medium', 'low', 'kev'] },
        failOnLicenses: { type: 'array', items: { type: 'string' } },
        failOnUnknownLicense: { type: 'boolean' },
        failOnInvalidLicense: { type: 'boolean' },
        failOnIncomplete: { type: 'boolean' },
        offline: { type: 'boolean' },
        noCache: { type: 'boolean' },
        inspectSource: { type: 'boolean', description: 'Download and statically scan tarball source code in memory without installing.' }
      },
      required: ['packages']
    }
  },
  {
    name: 'devcompass_analyze',
    description: 'Audit an existing JavaScript/Node.js project across lockfiles and workspaces for OSV CVEs, CISA KEV/EPSS, supply-chain signals, SPDX license risks, outdated updates, and unused dependencies.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string', description: 'Project directory containing package.json.' },
        offline: { type: 'boolean', description: 'Run offline-only checks (cve/registry skipped).' },
        noCache: { type: 'boolean' },
        incremental: { type: 'boolean', description: 'Reuse unchanged collectors, lockfiles, and AST caches across runs (diffing lockfile changes).' },
        cacheTtlSeconds: { type: 'integer', minimum: 0, description: 'Maximum age in seconds for reusing cached network collectors in incremental mode (default: 3600).' },
        onlyDirect: { type: 'boolean' },
        includeEcosystem: { type: 'boolean' },
        includeUnusedCode: { type: 'boolean', description: 'Also scan unused files, exports, functions, TypeScript types, unlisted deps, and unresolved imports.' },
        includeContainer: { type: 'boolean', description: 'Also scan Dockerfiles, Compose manifests, container image archives, and OS package CVEs.' },
        containerImage: { type: 'string', description: 'Optional local Docker/Podman image reference to inspect (implies includeContainer).' },
        containerTarball: { type: 'string', description: 'Optional Docker/OCI image tarball path to inspect (implies includeContainer).' },
        includePolyglot: { type: 'boolean', description: 'Also scan detected Python, Go, Rust, and Java dependencies alongside JS/TS.' },
        polyglotLangs: { type: 'string', description: 'Comma-separated multi-language filter (e.g. "python,go,rust,java").' },
        includeReachability: { type: 'boolean', description: 'Run AST source-import & vulnerable-function reachability analysis (default true).' },
        reachableOnly: { type: 'boolean', description: 'Ignore statically proven unreachable vulnerabilities in policy gates.' },
        failOn: { type: 'string', enum: ['critical', 'high', 'medium', 'low', 'kev'] },
        failOnLicenses: { type: 'array', items: { type: 'string' } },
        failOnUnknownLicense: { type: 'boolean' },
        failOnInvalidLicense: { type: 'boolean' },
        failOnIncomplete: { type: 'boolean' },
        allowIncomplete: { type: 'boolean' },
        baseline: { type: 'boolean' },
        zeroConfig: { type: 'boolean', description: 'Use comprehensive auto-discovery ScanPlan (default true).' },
        orgPolicy: { type: 'string', description: 'Optional path to organization policy JSON file.' },
        teamPolicy: { type: 'string', description: 'Optional path to team policy JSON file.' }
      }
    }
  },
  {
    name: 'devcompass_unused_code',
    description: 'Complete unused code & dead-symbol analysis across JS/TS/JSX/TSX projects and workspaces using Knip + oxc-parser AST scanning (detects unused files, unused exports, unexported dead functions, unused TypeScript types/interfaces/enums, unused dependencies, unlisted imports, and unresolved paths).',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string', description: 'Project directory containing package.json.' },
        types: {
          oneOf: [
            { type: 'string' },
            { type: 'array', items: { type: 'string' } }
          ],
          description: 'Filter categories: "all" or subset of ["files","exports","functions","types","dependencies","unlisted","unresolved","enumMembers","duplicates"].'
        },
        production: { type: 'boolean', description: 'Analyze only production source code & dependencies.' },
        includeEntryExports: { type: 'boolean', description: 'Also flag unused exports in entry files.' },
        ignoreTests: { type: 'boolean', description: 'Keep tests as consumers while filtering findings inside test files.' },
        workspace: {
          oneOf: [
            { type: 'string' },
            { type: 'array', items: { type: 'string' } }
          ],
          description: 'Filter workspace name(s) or path(s).'
        },
        useKnip: { type: 'boolean', description: 'Use Knip cross-file analyzer when true (default true); falls back to oxc-parser AST.' },
        includeAst: { type: 'boolean', description: 'Run oxc-parser AST unexported dead-function scan (default true).' },
        noCache: { type: 'boolean' },
        failOnUnused: { type: 'boolean', description: 'Set exitCode 1 if any unused item is detected.' },
        maxUnused: { type: 'integer', minimum: 0, description: 'Maximum allowed unused findings before exitCode 1.' },
        failOnIncomplete: { type: 'boolean' }
      }
    }
  },
  {
    name: 'devcompass_why',
    description: 'Trace every installed copy of a package and all dependency paths from the project root lockfile.',
    inputSchema: {
      type: 'object',
      properties: {
        packageName: { type: 'string', description: 'Target package name to trace (e.g. "qs").' },
        projectPath: { type: 'string', description: 'Project directory.' }
      },
      required: ['packageName']
    }
  },
  {
    name: 'devcompass_reachability',
    description: 'Analyze whether vulnerabilities or a target package/function are actually imported and invoked from live project entrypoints and transitive node_modules call paths.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string', description: 'Project directory containing package.json.' },
        packageName: { type: 'string', description: 'Optional specific package name to trace instead of all project CVEs.' },
        symbols: {
          oneOf: [
            { type: 'string' },
            { type: 'array', items: { type: 'string' } }
          ],
          description: 'Optional comma-separated or array of function/export names to check (e.g. ["template","merge"]).'
        },
        offline: { type: 'boolean', description: 'Skip OSV lookup and check direct/lockfile package reachability locally.' },
        production: { type: 'boolean', description: 'Ignore test files when checking reachability.' },
        inspectNodeModules: { type: 'boolean', description: 'Traverse installed node_modules dependencies along lockfile hops (default true).' },
        noCache: { type: 'boolean' },
        failOnReachable: { type: 'boolean', description: 'Set exitCode 1 if any target/vulnerability is reachable.' },
        failOnIncomplete: { type: 'boolean' }
      }
    }
  },
  {
    name: 'devcompass_fix_plan',
    description: 'Preview safe, moderate, risky, and manual/override remediation actions without modifying files.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string', description: 'Project directory.' },
        mode: { type: 'string', enum: ['safe', 'moderate', 'all'] },
        includeOverrides: { type: 'boolean' },
        removeUnused: { type: 'boolean' },
        offline: { type: 'boolean' }
      }
    }
  },
  {
    name: 'devcompass_check_config',
    description: 'Inspect and validate a project devcompass.config.json policy and .devcompass-baseline.json status.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string', description: 'Project directory.' }
      }
    }
  },
  {
    name: 'devcompass_container',
    description: 'Scan Dockerfiles, Compose YAML, .dockerignore, container image tarballs (Docker save / OCI), rootfs directories, and local images for misconfigurations and OS package CVEs (OSV + KEV/EPSS).',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string', description: 'Project directory, Dockerfile, rootfs/OCI dir, or image tarball path.' },
        dockerfile: { type: 'string', description: 'Optional specific Dockerfile or Compose file path.' },
        tarball: { type: 'string', description: 'Optional Docker save or OCI image tarball path.' },
        image: { type: 'string', description: 'Optional local Docker or Podman image reference.' },
        offline: { type: 'boolean', description: 'Run local Dockerfile/Compose/image extraction without querying OSV.' },
        noCache: { type: 'boolean' },
        failOn: { type: 'string', enum: ['critical', 'high', 'medium', 'low', 'kev'] },
        failOnIncomplete: { type: 'boolean' }
      }
    }
  },
  {
    name: 'devcompass_polyglot',
    description: 'Scan Python (PyPI), Go (go.mod/go.sum/go.work), Rust (Cargo.lock/Cargo.toml), and Java (pom.xml/Gradle) dependencies for OSV CVEs, KEV/EPSS, licenses, and transitive paths.',
    inputSchema: {
      type: 'object',
      properties: {
        projectPath: { type: 'string', description: 'Project directory.' },
        langs: { type: 'string', description: 'Optional comma-separated ecosystem/language filter (e.g. "python,go,rust,java").' },
        offline: { type: 'boolean', description: 'Parse lockfiles/manifests locally and use cache without querying OSV.' },
        noCache: { type: 'boolean' },
        onlyDirect: { type: 'boolean' },
        baseline: { type: 'boolean' },
        failOn: { type: 'string', enum: ['critical', 'high', 'medium', 'low', 'kev'] },
        failOnLicenses: { type: 'array', items: { type: 'string' } },
        failOnIncomplete: { type: 'boolean' }
      }
    }
  }
];

const RESOURCE_DEFINITIONS = [
  {
    uri: 'devcompass://schema/analysis-result-v1',
    name: 'DevCompass Analysis Result Schema (v1)',
    description: 'JSON Schema for `devcompass analyze --json` output.',
    mimeType: 'application/json'
  },
  {
    uri: 'devcompass://schema/config-v1',
    name: 'DevCompass Project Config Schema (v1)',
    description: 'JSON Schema for `devcompass.config.json`.',
    mimeType: 'application/json'
  }
];

function canonicalizeForContainment(targetPath) {
  const abs = path.resolve(targetPath);
  if (fs.existsSync(abs)) {
    return fs.realpathSync(abs);
  }
  const missingParts = [];
  let cursor = abs;
  while (cursor && !fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    missingParts.unshift(path.basename(cursor));
    cursor = parent;
  }
  const baseReal = fs.existsSync(cursor) ? fs.realpathSync(cursor) : path.resolve(cursor || '/');
  return path.join(baseReal, ...missingParts);
}

function isWithinRoots(targetPath, roots) {
  if (!Array.isArray(roots) || roots.length === 0) return true;
  const realTarget = canonicalizeForContainment(targetPath);
  return roots.some((root) => {
    const realRoot = canonicalizeForContainment(root);
    return realTarget === realRoot || realTarget.startsWith(realRoot + path.sep);
  });
}

function resolveAllowedPath(rawPath, allowedRoots, label = 'projectPath', fallbackDir = null) {
  const candidate = rawPath ? path.resolve(String(rawPath)) : path.resolve(fallbackDir || allowedRoots?.[0] || process.cwd());
  if (Array.isArray(allowedRoots) && allowedRoots.length > 0 && !isWithinRoots(candidate, allowedRoots)) {
    const err = new Error(`Invalid argument "${label}": path "${candidate}" resolves outside allowed MCP workspace roots`);
    err.code = -32602;
    throw err;
  }
  return candidate;
}

function matchesSchemaType(value, propSchema) {
  if (!propSchema) return true;
  if (Array.isArray(propSchema.oneOf)) {
    return propSchema.oneOf.some(branch => matchesSchemaType(value, branch));
  }
  if (propSchema.type === 'string') return typeof value === 'string';
  if (propSchema.type === 'boolean') return typeof value === 'boolean';
  if (propSchema.type === 'integer') {
    if (!Number.isInteger(value)) return false;
    if (propSchema.minimum !== undefined && value < propSchema.minimum) return false;
    if (propSchema.maximum !== undefined && value > propSchema.maximum) return false;
    return true;
  }
  if (propSchema.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return false;
    if (propSchema.minimum !== undefined && value < propSchema.minimum) return false;
    if (propSchema.maximum !== undefined && value > propSchema.maximum) return false;
    return true;
  }
  if (propSchema.type === 'array') {
    if (!Array.isArray(value)) return false;
    if (propSchema.minItems !== undefined && value.length < propSchema.minItems) return false;
    if (propSchema.items) {
      return value.every(item => matchesSchemaType(item, propSchema.items));
    }
    return true;
  }
  if (propSchema.type === 'object') {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }
  return true;
}

function validateToolArgs(name, args) {
  const toolDef = TOOL_DEFINITIONS.find(t => t.name === name);
  if (!toolDef) {
    const err = new Error(`Unknown tool: ${name}`);
    err.code = -32602;
    throw err;
  }
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    const err = new Error(`Invalid arguments for ${name}: expected JSON object`);
    err.code = -32602;
    throw err;
  }
  const schema = toolDef.inputSchema || {};
  const properties = schema.properties || {};
  const required = schema.required || [];

  for (const reqKey of required) {
    if (args[reqKey] === undefined || args[reqKey] === null) {
      const err = new Error(`Missing required argument "${reqKey}" for ${name}`);
      err.code = -32602;
      throw err;
    }
  }

  for (const [key, val] of Object.entries(args)) {
    if (val === undefined) continue;
    const propSchema = properties[key];
    if (!propSchema) {
      const err = new Error(`Unknown argument "${key}" for ${name}`);
      err.code = -32602;
      throw err;
    }
    if (!matchesSchemaType(val, propSchema)) {
      const err = new Error(`Invalid type or constraint for argument "${key}" in ${name}`);
      err.code = -32602;
      throw err;
    }
    if (Array.isArray(propSchema.enum) && !propSchema.enum.includes(val)) {
      const err = new Error(`Invalid value "${val}" for argument "${key}" in ${name} (expected: ${propSchema.enum.join(', ')})`);
      err.code = -32602;
      throw err;
    }
  }
}

// Legacy helper retained as a concurrency-safe pass-through: stdio JSON-RPC isolation
// is owned at the transport layer in createMcpServer() without global monkeypatching races.
async function withSuppressedStdout(fn) {
  return await fn();
}

function summarizeCheckText(report) {
  const lines = report.results.map(r => {
    const ver = r.version ? `@${r.version}` : '';
    const detail = r.findings.length > 0 ? r.findings.map(f => `[${f.severity}] ${f.message}`).join('; ') : 'clean';
    return `- ${r.verdict.toUpperCase()} ${r.package}${ver}: ${detail}`;
  });
  return [
    `Pre-install verdict: ${report.verdict.toUpperCase()} (exitCode: ${report.exitCode})`,
    ...lines
  ].join('\n');
}

function summarizeAnalyzeText(res) {
  const issues = res.issues || [];
  const top = issues.slice(0, 10).map(i => `- [${i.severity}] ${i.name}@${i.version || 'unknown'} (${i.type}): ${i.message}`);
  return [
    `Project: ${res.metadata?.projectInfo || 'unknown'} | Health Score: ${res.healthScore}/10 | Findings: ${issues.length} | Exit Code: ${res.exitCode}`,
    ...(res.metadata?.incomplete ? ['Scan status: INCOMPLETE'] : []),
    ...top
  ].join('\n');
}

async function handleToolCall(name, args = {}, context = {}) {
  validateToolArgs(name, args);
  const envRoots = process.env.DEVCOMPASS_MCP_ALLOWED_ROOTS
    ? process.env.DEVCOMPASS_MCP_ALLOWED_ROOTS.split(path.delimiter).map(p => p.trim()).filter(Boolean)
    : null;
  const allowedRoots = Array.isArray(context.allowedRoots) && context.allowedRoots.length > 0
    ? context.allowedRoots
    : envRoots;
  const projectPath = resolveAllowedPath(args.projectPath, allowedRoots, 'projectPath', allowedRoots?.[0] || process.cwd());
  const nestedAllowedRoots = allowedRoots || [projectPath];

  const trustedOrgPolicy = context.orgPolicy || process.env.DEVCOMPASS_ORG_POLICY || null;
  const trustedTeamPolicy = context.teamPolicy || process.env.DEVCOMPASS_TEAM_POLICY || null;

  if (name === 'devcompass_check_package') {
    if (!Array.isArray(args.packages) || args.packages.length === 0) {
      throw new Error('Argument "packages" must be a non-empty array of npm package specs');
    }
    const report = await checkPackagesBeforeInstall(args.packages, {
      projectPath,
      strict: !!args.strict,
      failOn: args.failOn || null,
      failOnLicenses: Array.isArray(args.failOnLicenses) ? args.failOnLicenses : null,
      failOnUnknownLicense: typeof args.failOnUnknownLicense === 'boolean' ? args.failOnUnknownLicense : null,
      failOnInvalidLicense: typeof args.failOnInvalidLicense === 'boolean' ? args.failOnInvalidLicense : null,
      failOnIncomplete: !!args.failOnIncomplete,
      offline: !!args.offline,
      useCache: !args.noCache,
      inspectSource: !!args.inspectSource,
      orgPolicy: trustedOrgPolicy,
      teamPolicy: trustedTeamPolicy
    });
    return {
      content: [{ type: 'text', text: `${summarizeCheckText(report)}\n\n${JSON.stringify(report, null, 2)}` }],
      structuredContent: report
    };
  }

  if (name === 'devcompass_analyze') {
    // Trust boundary (Rev02 P0-04): bind authoritative server/env org & team
    // policies on the trusted side; never permit caller paths to override them
    // or escape MCP allowedRoots.
    if (args.orgPolicy && trustedOrgPolicy) {
      const err = new Error('Caller argument "orgPolicy" cannot replace server/environment-configured trusted organization policy');
      err.code = -32602;
      throw err;
    }
    if (args.teamPolicy && trustedTeamPolicy) {
      const err = new Error('Caller argument "teamPolicy" cannot replace server/environment-configured trusted team policy');
      err.code = -32602;
      throw err;
    }
    const effectiveOrgPolicy = trustedOrgPolicy
      || (args.orgPolicy ? resolveAllowedPath(path.resolve(projectPath, args.orgPolicy), nestedAllowedRoots, 'orgPolicy', projectPath) : null);
    const effectiveTeamPolicy = trustedTeamPolicy
      || (args.teamPolicy ? resolveAllowedPath(path.resolve(projectPath, args.teamPolicy), nestedAllowedRoots, 'teamPolicy', projectPath) : null);

    const res = await runAnalyze({
      projectPath,
      mode: 'silent',
      silent: true,
      json: false,
      saveHistory: false,
      offline: !!args.offline,
      noCache: !!args.noCache,
      incremental: typeof args.incremental === 'boolean' ? args.incremental : null,
      cacheTtlSeconds: typeof args.cacheTtlSeconds === 'number' ? args.cacheTtlSeconds : null,
      onlyDirect: !!args.onlyDirect,
      includeEcosystem: typeof args.includeEcosystem === 'boolean' ? args.includeEcosystem : false,
      includeUnusedCode: typeof args.includeUnusedCode === 'boolean' ? args.includeUnusedCode : undefined,
      includeContainer: (typeof args.includeContainer === 'boolean' || args.containerImage || args.containerTarball)
        ? (args.includeContainer === false ? false : true)
        : undefined,
      containerImage: args.containerImage || null,
      containerTarball: args.containerTarball ? resolveAllowedPath(path.resolve(projectPath, args.containerTarball), nestedAllowedRoots, 'containerTarball', projectPath) : null,
      includePolyglot: (typeof args.includePolyglot === 'boolean' || args.polyglotLangs)
        ? (args.includePolyglot === false ? false : true)
        : undefined,
      polyglotLangs: args.polyglotLangs || null,
      includeReachability: typeof args.includeReachability === 'boolean' ? args.includeReachability : undefined,
      zeroConfig: typeof args.zeroConfig === 'boolean' ? args.zeroConfig : true,
      orgPolicy: effectiveOrgPolicy,
      teamPolicy: effectiveTeamPolicy,
      reachableOnly: typeof args.reachableOnly === 'boolean' ? args.reachableOnly : null,
      failOn: args.failOn || null,
      failOnLicenses: Array.isArray(args.failOnLicenses) ? args.failOnLicenses : null,
      failOnUnknownLicense: typeof args.failOnUnknownLicense === 'boolean' ? args.failOnUnknownLicense : null,
      failOnInvalidLicense: typeof args.failOnInvalidLicense === 'boolean' ? args.failOnInvalidLicense : null,
      failOnIncomplete: typeof args.failOnIncomplete === 'boolean' ? args.failOnIncomplete : null,
      allowIncomplete: typeof args.allowIncomplete === 'boolean' ? args.allowIncomplete : null,
      baseline: !!args.baseline,
      _entrypoint: 'mcp'
    });
    return {
      content: [{ type: 'text', text: `${summarizeAnalyzeText(res)}\n\n${JSON.stringify(res, null, 2)}` }],
      structuredContent: res
    };
  }

  if (name === 'devcompass_unused_code') {
    const report = await analyzeUnusedCode(projectPath, {
      types: args.types || 'all',
      production: Boolean(args.production),
      includeEntryExports: Boolean(args.includeEntryExports),
      ignoreTests: Boolean(args.ignoreTests),
      workspace: args.workspace || null,
      useKnip: args.useKnip !== false,
      includeAst: args.includeAst !== false,
      useCache: !args.noCache,
      failOnUnused: Boolean(args.failOnUnused),
      maxUnused: typeof args.maxUnused === 'number' ? args.maxUnused : null,
      failOnIncomplete: Boolean(args.failOnIncomplete)
    });
    const s = report.summary || {};
    const summaryText = `Unused Code (${report.engine}): total=${s.total || 0} (files=${s.files || 0}, exports=${s.exports || 0}, functions=${s.functions || 0}, types=${s.types || 0}, deps=${s.dependencies || 0}, unlisted=${s.unlisted || 0}, unresolved=${s.unresolved || 0})`;
    return {
      content: [{ type: 'text', text: `${summaryText}\n\n${JSON.stringify(report, null, 2)}` }],
      structuredContent: report
    };
  }

  if (name === 'devcompass_why') {
    if (!args.packageName || typeof args.packageName !== 'string') {
      throw new Error('Argument "packageName" must be a non-empty string');
    }
    const graph = await loadDependencyGraph(projectPath);
    if (!graph || graph.incomplete) {
      const payload = { package: args.packageName, incomplete: true, reason: graph?.incompleteReason || 'No usable lockfile graph found', matches: [] };
      return {
        content: [{ type: 'text', text: `Graph unavailable (${payload.reason})\n${JSON.stringify(payload, null, 2)}` }],
        structuredContent: payload
      };
    }
    const entries = why(graph, args.packageName).map(({ node, paths }) => ({
      id: node.id,
      version: node.version,
      direct: node.direct,
      dev: node.dev,
      optional: node.optional,
      paths
    }));
    const payload = { package: args.packageName, incomplete: false, matches: entries };
    const summary = entries.length === 0
      ? `${args.packageName} is not installed in ${projectPath}`
      : entries.map(m => `${m.id} (${m.paths.length} path(s)): ${m.paths.map(p => p.join(' -> ')).join(' | ')}`).join('\n');
    return {
      content: [{ type: 'text', text: `${summary}\n\n${JSON.stringify(payload, null, 2)}` }],
      structuredContent: payload
    };
  }

  if (name === 'devcompass_reachability') {
    const report = await analyzeReachability(projectPath, {
      targetPackage: args.packageName || null,
      symbols: args.symbols || null,
      offline: Boolean(args.offline),
      production: Boolean(args.production),
      inspectNodeModules: args.inspectNodeModules !== false,
      useCache: !args.noCache,
      failOnReachable: Boolean(args.failOnReachable),
      failOnIncomplete: Boolean(args.failOnIncomplete)
    });
    const s = report.summary || {};
    const summaryText = `Reachability (${report.mode}): total=${s.total || 0}, reachable=${s.reachable || 0} (function=${s.functionReachable || 0}), unreachable=${(s.functionNotReached || 0) + (s.notImported || 0)}, unknown=${s.unknown || 0}`;
    return {
      content: [{ type: 'text', text: `${summaryText}\n\n${JSON.stringify(report, null, 2)}` }],
      structuredContent: report
    };
  }

  if (name === 'devcompass_container') {
    const report = await analyzeContainer(projectPath, {
      dockerfile: args.dockerfile ? resolveAllowedPath(path.resolve(projectPath, args.dockerfile), nestedAllowedRoots, 'dockerfile', projectPath) : null,
      tarball: args.tarball ? resolveAllowedPath(path.resolve(projectPath, args.tarball), nestedAllowedRoots, 'tarball', projectPath) : null,
      image: args.image || null,
      offline: Boolean(args.offline),
      useCache: !args.noCache,
      failOn: args.failOn || null,
      failOnIncomplete: Boolean(args.failOnIncomplete)
    });
    const s = report.summary || {};
    const summaryText = `Container scan (${report.projectName}): dockerfiles=${s.dockerfiles || 0}, compose=${s.composeFiles || 0}, images=${s.imagesInspected || 0}, osPackages=${s.osPackages || 0}, findings=${s.totalFindings || 0}, health=${report.healthScore}/10, exitCode=${report.exitCode}`;
    return {
      content: [{ type: 'text', text: `${summaryText}\n\n${JSON.stringify(report, null, 2)}` }],
      structuredContent: report
    };
  }

  if (name === 'devcompass_polyglot') {
    const report = await analyzeEcosystems(projectPath, {
      langs: args.langs || null,
      offline: Boolean(args.offline),
      useCache: !args.noCache,
      onlyDirect: Boolean(args.onlyDirect),
      baseline: Boolean(args.baseline),
      failOn: args.failOn || null,
      failOnLicenses: Array.isArray(args.failOnLicenses) ? args.failOnLicenses : null,
      failOnIncomplete: Boolean(args.failOnIncomplete)
    });
    const s = report.summary || {};
    const summaryText = `Polyglot scan (${report.projectName}): ecosystems=${s.ecosystemsDetected || 0}, packages=${s.totalPackages || 0}, findings=${s.totalFindings || 0}, health=${report.healthScore}/10, exitCode=${report.exitCode}`;
    return {
      content: [{ type: 'text', text: `${summaryText}\n\n${JSON.stringify(report, null, 2)}` }],
      structuredContent: report
    };
  }

  if (name === 'devcompass_fix_plan') {
    const mode = args.mode || 'safe';
    const includeOverrides = !!args.includeOverrides;
    const removeUnused = !!args.removeUnused;
    const analysis = await runAnalyze({
      projectPath,
      mode: 'silent',
      silent: true,
      json: false,
      saveHistory: false,
      offline: !!args.offline,
      zeroConfig: true,
      orgPolicy: trustedOrgPolicy,
      teamPolicy: trustedTeamPolicy,
      _entrypoint: 'mcp'
    });
    const pkgPath = path.join(projectPath, 'package.json');
    const pkg = fs.existsSync(pkgPath) ? JSON.parse(fs.readFileSync(pkgPath, 'utf8')) : {};
    const directDependencies = new Set(Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies }));
    let directPackageIds = null;
    const graph = await loadDependencyGraph(projectPath).catch(() => null);
    if (graph && !graph.incomplete && graph.nodes instanceof Map) {
      directPackageIds = new Set(Array.from(graph.nodes.values()).filter(n => n.direct).map(n => n.id));
    }
    const plan = createFixPlan(analysis.issues || [], { directDependencies, directPackageIds, includeOverrides, removeUnused });
    const selected = selectActions(plan, mode, { includeOverrides, removeUnused });
    const payload = { mode, healthScore: analysis.healthScore, summary: plan.summary, selected, plan };
    return {
      content: [{ type: 'text', text: `Fix plan (${mode}): ${selected.length} action(s) selected out of ${plan.summary.totalIssues} finding(s).\n\n${JSON.stringify(payload, null, 2)}` }],
      structuredContent: payload
    };
  }

  if (name === 'devcompass_check_config') {
    const config = loadProjectConfig(projectPath);
    const baseline = loadBaseline(projectPath);
    const payload = {
      projectPath,
      configFound: Boolean(config.path),
      config,
      baseline: baseline ? { savedAt: baseline.savedAt, findingsCount: baseline.findings?.length || 0 } : null
    };
    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload
    };
  }

  const err = new Error(`Unknown tool: ${name}`);
  err.code = -32602;
  throw err;
}

async function callTool(name, args = {}, options = {}) {
  return handleToolCall(name, args, options || {});
}

function readResource(uri) {
  const map = {
    'devcompass://schema/analysis-result-v1': path.join(SCHEMA_DIR, 'analysis-result-v1.json'),
    'devcompass://schema/config-v1': path.join(SCHEMA_DIR, 'config-v1.json')
  };
  const filePath = map[uri];
  if (!filePath || !fs.existsSync(filePath)) {
    const err = new Error(`Resource not found: ${uri}`);
    err.code = -32002;
    throw err;
  }
  return {
    contents: [{
      uri,
      mimeType: 'application/json',
      text: fs.readFileSync(filePath, 'utf8')
    }]
  };
}

module.exports = {
  TOOL_DEFINITIONS,
  RESOURCE_DEFINITIONS,
  callTool,
  readResource,
  withSuppressedStdout
};

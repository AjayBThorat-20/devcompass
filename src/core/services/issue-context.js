// src/core/services/issue-context.js
//
// Enriches analysis issues with dependency graph context:
// direct vs. transitive, prod vs. dev-only vs. optional, unused overlap,
// root-to-package `why` paths, and suggested `package.json` `overrides`.

const { findPaths } = require('../graph/why');

const BUILD_TOOL_NAMES = new Set([
  'vite', 'webpack', 'webpack-cli', 'rollup', 'esbuild', 'parcel', 'turbo',
  'typescript', 'tsup', 'tsx', 'ts-node', 'postcss', 'tailwindcss', 'sass',
  'less', 'eslint', 'prettier', 'jest', 'vitest', 'mocha', 'chai', 'swc'
]);

function isBuildToolName(pkgName) {
  if (!pkgName || typeof pkgName !== 'string') return false;
  if (BUILD_TOOL_NAMES.has(pkgName)) return true;
  return /^(@babel|@swc|@rollup|@vitejs|@typescript-eslint)\//.test(pkgName)
    || /^(vite-plugin-|rollup-plugin-|webpack-|babel-|eslint-plugin-|eslint-config-)/.test(pkgName);
}

function extractOverrideVersion(issue) {
  if (!issue || issue.type !== 'security' || !issue.fix) return null;
  const match = String(issue.fix).match(/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/);
  return match ? match[1] : null;
}

function enrichIssuesWithGraphContext(issues, { graph = null, packageJson = {} } = {}) {
  if (!Array.isArray(issues) || issues.length === 0) return issues;

  const usableGraph = !!(graph && !graph.incomplete && graph.nodes instanceof Map && graph.nodes.size > 0);
  const unusedNames = new Set(
    issues
      .filter(i => i.type === 'unused' && (!i.ruleId || i.ruleId === 'unused' || i.metadata?.kind === 'dependency'))
      .map(i => i.name)
  );

  const prodDeclared = new Set(Object.keys(packageJson?.dependencies || {}));
  const optDeclared = new Set(Object.keys(packageJson?.optionalDependencies || {}));
  const devDeclared = new Set(Object.keys(packageJson?.devDependencies || {}));

  const nodesByName = new Map();
  if (usableGraph) {
    for (const node of graph.nodes.values()) {
      if (!nodesByName.has(node.name)) nodesByName.set(node.name, []);
      nodesByName.get(node.name).push(node);
    }
  }

  return issues.map(issue => {
    if (issue.metadata?.kind === 'container' || issue.metadata?.kind === 'ecosystem') {
      return issue;
    }
    const matchedNodes = [];
    if (usableGraph) {
      if (issue.version && issue.version !== 'unknown') {
        const exact = graph.nodes.get(`${issue.name}@${issue.version}`);
        if (exact) matchedNodes.push(exact);
      }
      if (matchedNodes.length === 0) {
        matchedNodes.push(...(nodesByName.get(issue.name) || []));
      }
    }

    let direct;
    let devOnly;
    let optional;

    if (matchedNodes.length > 0) {
      direct = matchedNodes.some(n => n.direct);
      devOnly = matchedNodes.every(n => !!n.dev);
      optional = matchedNodes.every(n => !!n.optional);
    } else {
      const inProd = prodDeclared.has(issue.name);
      const inOpt = optDeclared.has(issue.name);
      const inDev = devDeclared.has(issue.name);
      direct = inProd || inOpt || inDev;
      devOnly = inDev && !inProd && !inOpt;
      optional = inOpt && !inProd;
    }

    let via = [];
    if (usableGraph && !direct && matchedNodes.length > 0) {
      const primaryNode = matchedNodes[0];
      const paths = findPaths(graph.edges || [], primaryNode.id);
      via = paths.slice(0, 2).map(trail => trail.slice(1).join(' -> ')).filter(Boolean);
    }

    const viaBuildTool = via.some(chain => {
      const topDep = chain.split(' -> ')[0];
      const nameOnly = topDep ? topDep.replace(/@[^@]+$/, '') : '';
      return isBuildToolName(nameOnly);
    });
    const buildOnly = !!devOnly && (isBuildToolName(issue.name) || viaBuildTool);

    const unused = unusedNames.has(issue.name);
    const scope = buildOnly ? 'build-only' : devOnly ? 'dev-only' : optional ? 'optional' : 'prod';

    let overrideSuggestion = null;
    if (!direct && issue.type === 'security') {
      const targetVer = extractOverrideVersion(issue);
      if (targetVer) overrideSuggestion = { [issue.name]: `>=${targetVer}` };
    }

    issue.metadata = {
      ...(issue.metadata || {}),
      direct,
      devOnly,
      ...(buildOnly ? { buildOnly: true } : {}),
      optional,
      unused,
      scope,
      ...(via.length > 0 ? { via } : {}),
      ...(overrideSuggestion ? { overrideSuggestion } : {})
    };
    return issue;
  });
}

module.exports = { enrichIssuesWithGraphContext };

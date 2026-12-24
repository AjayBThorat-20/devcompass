// src/features/analyze/renderers/cyclonedx.renderer.js
//
// CycloneDX v1.5 JSON SBOM output (`devcompass analyze --format cyclonedx`),
// encoding software components (with PURLs, licenses, direct/dev scope),
// dependency graph edges, and matched vulnerabilities.

const { randomUUID } = require('crypto');
const { version: toolVersion } = require('../../../../package.json');

function toNpmPurl(name, ver) {
  const safeName = String(name || 'unknown').startsWith('@')
    ? `%40${String(name).slice(1)}`
    : String(name || 'unknown');
  const safeVersion = ver && ver !== 'unknown' ? `@${ver}` : '';
  return `pkg:npm/${safeName}${safeVersion}`;
}

function formatLicenseEntry(licenseStr) {
  if (!licenseStr || typeof licenseStr !== 'string') return null;
  const trimmed = licenseStr.trim();
  if (!trimmed || trimmed === 'Unknown') return null;
  if (/\s+(AND|OR)\s+/i.test(trimmed) || /[()]/.test(trimmed)) {
    return [{ expression: trimmed }];
  }
  return [{ license: { id: trimmed } }];
}

function buildCycloneDxBom(issues = [], metadata = {}, { graph = null, packageJson = {}, ignoredFindings = [], extraPackages = [] } = {}) {
  const projectName = metadata.projectName || packageJson.name || 'unknown';
  const projectVersion = metadata.projectVersion || packageJson.version || '1.0.0';
  const rootRef = toNpmPurl(projectName, projectVersion);

  const componentMap = new Map(); // ref -> component
  const refByNodeId = new Map(); // graph node id -> bom-ref
  const depsAdjacency = new Map(); // bom-ref -> Set<bom-ref>

  const ensureDepSet = (ref) => {
    if (!depsAdjacency.has(ref)) depsAdjacency.set(ref, new Set());
    return depsAdjacency.get(ref);
  };
  ensureDepSet(rootRef);

  const usableGraph = !!(graph && !graph.incomplete && graph.nodes instanceof Map && graph.nodes.size > 0);
  if (usableGraph) {
    for (const node of graph.nodes.values()) {
      const ref = toNpmPurl(node.name, node.version);
      refByNodeId.set(node.id, ref);
      if (!componentMap.has(ref)) {
        const component = {
          type: 'library',
          'bom-ref': ref,
          name: node.name,
          version: node.version,
          purl: ref,
          scope: node.optional ? 'optional' : 'required',
          properties: [
            { name: 'devcompass:direct', value: String(!!node.direct) },
            { name: 'devcompass:devOnly', value: String(!!node.dev) }
          ]
        };
        const licenses = formatLicenseEntry(node.license);
        if (licenses) component.licenses = licenses;
        componentMap.set(ref, component);
      }
      ensureDepSet(ref);
    }

    for (const [fromId, toId] of graph.edges || []) {
      const fromRef = fromId === 'root' ? rootRef : refByNodeId.get(fromId);
      const toRef = refByNodeId.get(toId);
      if (fromRef && toRef) ensureDepSet(fromRef).add(toRef);
    }
  } else {
    const groups = [
      { deps: packageJson.dependencies || {}, dev: false, optional: false },
      { deps: packageJson.optionalDependencies || {}, dev: false, optional: true },
      { deps: packageJson.devDependencies || {}, dev: true, optional: false }
    ];
    for (const group of groups) {
      for (const [name, rawVer] of Object.entries(group.deps)) {
        const ver = String(rawVer).replace(/^[^0-9]*/, '') || String(rawVer);
        const ref = toNpmPurl(name, ver);
        if (!componentMap.has(ref)) {
          componentMap.set(ref, {
            type: 'library',
            'bom-ref': ref,
            name,
            version: ver,
            purl: ref,
            scope: group.optional ? 'optional' : 'required',
            properties: [
              { name: 'devcompass:direct', value: 'true' },
              { name: 'devcompass:devOnly', value: String(group.dev) }
            ]
          });
        }
        ensureDepSet(rootRef).add(ref);
        ensureDepSet(ref);
      }
    }
  }

  const NON_VULN_SECURITY_RULES = new Set([
    'typosquat',
    'suspicious-script',
    'malicious-source',
    'maintainer-transfer',
    'tarball-size-jump',
    'provenance-downgrade',
    'provenance-mismatch',
    'hallucinated-package',
    'dependency-confusion',
    'compound-risk',
    'unpinned-source',
    'supply-chain',
    'container-root-user',
    'container-image-root-user',
    'container-latest-tag',
    'container-unpinned-digest',
    'container-secret-env',
    'container-image-secret-env',
    'container-tls-disabled',
    'container-unverified-http',
    'container-exposed-insecure-port',
    'container-pipe-shell',
    'container-sudo-usage',
    'container-npm-unsafe-lifecycle',
    'container-pkg-cache-leftover',
    'container-missing-healthcheck',
    'container-image-missing-healthcheck',
    'container-missing-dockerignore',
    'container-compose-privileged',
    'container-compose-docker-sock',
    'container-compose-host-namespace',
    'container-compose-capabilities'
  ]);

  if (Array.isArray(extraPackages) && extraPackages.length > 0) {
    for (const pkg of extraPackages) {
      if (!pkg || !pkg.name) continue;
      const ref = pkg.purl || toNpmPurl(pkg.name, pkg.version);
      if (!componentMap.has(ref)) {
        const isOs = Boolean(pkg.purl && (pkg.purl.startsWith('pkg:apk/') || pkg.purl.startsWith('pkg:deb/') || pkg.purl.startsWith('pkg:rpm/')));
        const comp = {
          type: isOs ? 'operating-system' : 'library',
          'bom-ref': ref,
          name: pkg.name,
          version: pkg.version || 'unknown',
          purl: ref,
          scope: pkg.optional ? 'optional' : 'required',
          ...(pkg.ecosystem ? {
            properties: [
              { name: 'devcompass:ecosystem', value: pkg.ecosystem },
              ...(pkg.lang ? [{ name: 'devcompass:language', value: pkg.lang }] : []),
              ...(pkg.image ? [{ name: 'devcompass:image', value: pkg.image }] : [])
            ]
          } : {})
        };
        const licenses = formatLicenseEntry(pkg.license);
        if (licenses) comp.licenses = licenses;
        componentMap.set(ref, comp);
      }
      ensureDepSet(rootRef).add(ref);
      ensureDepSet(ref);
    }
  }

  const findComponentRef = (name, version, metadataObj = null) => {
    if (metadataObj?.purl) return metadataObj.purl;
    const exactNodeRef = refByNodeId.get(`${name}@${version}`);
    if (exactNodeRef) return exactNodeRef;
    const candidatePurl = toNpmPurl(name, version);
    if (componentMap.has(candidatePurl)) return candidatePurl;
    if (!version || version === 'unknown' || !usableGraph) {
      for (const comp of componentMap.values()) {
        if (comp.name === name) return comp['bom-ref'];
      }
    }
    return candidatePurl;
  };

  const vulnerabilities = [];
  const pushIssueVulns = (issue, vexAnalysis = null) => {
    if (!issue || issue.type !== 'security') return;
    const hasAdvisoryId = Array.isArray(issue.advisoryIds)
      && issue.advisoryIds.some(id => /^(CVE|GHSA|NPM)-/i.test(id));
    if (NON_VULN_SECURITY_RULES.has(issue.ruleId) && !hasAdvisoryId) return;

    const targetRef = findComponentRef(issue.name, issue.version, issue.metadata);
    const ids = Array.isArray(issue.advisoryIds) && issue.advisoryIds.length > 0
      ? issue.advisoryIds
      : [issue.id || `vuln:${issue.name}@${issue.version || 'unknown'}`];
    const hasCvssScore = typeof issue.score === 'number' && issue.score > 0 && issue.score <= 10
      && (typeof issue.metadata?.cvss === 'number' || ['OSV', 'NVD', 'CVE', 'OSPackageCVE'].includes(issue.source));

    for (const vulnId of ids) {
      vulnerabilities.push({
        id: vulnId,
        source: { name: issue.source || 'OSV' },
        ratings: [{
          severity: String(issue.severity || 'medium').toLowerCase(),
          ...(hasCvssScore ? { score: issue.score, method: 'CVSSv3' } : {})
        }],
        description: issue.message || '',
        ...(issue.fix ? { recommendation: issue.fix } : {}),
        ...(vexAnalysis ? { analysis: vexAnalysis } : {}),
        affects: [{ ref: targetRef }]
      });
    }
  };

  const metadataCoverageUnknown = metadata?.reachability !== undefined
    && (
      Boolean(metadata?.reachability?.incomplete)
      || metadata?.reachability?.coverageComplete !== true
    );
  const reachabilityIncomplete = Boolean(
    metadata?.scanIncomplete?.reachability
    || metadataCoverageUnknown
  );
  for (const issue of issues || []) {
    const reach = issue?.metadata?.reachability;
    let vexAnalysis = null;
    const isUnknownScope = reach?.scope === 'unknown' || reach?.status === 'unknown';
    const hasPositiveCoverageProof = Boolean(
      reach
      && reach.coverageComplete === true
      && !reachabilityIncomplete
      && !isUnknownScope
    );
    if (reach && reach.reachable === false && hasPositiveCoverageProof) {
      vexAnalysis = {
        state: 'not_affected',
        justification: 'code_not_reachable',
        detail: reach.reason || `Unreachable (${reach.status})`
      };
    } else if (reach && reach.reachable === false && !hasPositiveCoverageProof) {
      vexAnalysis = {
        state: 'in_triage',
        detail: reach.reason || 'Reachability scan coverage incomplete or unverified; manual verification required'
      };
    } else if (reach && reach.reachable === true) {
      const chainSuffix = reach.evidence?.[0]?.chain ? ` (${reach.evidence[0].chain})` : '';
      vexAnalysis = reach.exploitable === true
        ? {
          state: 'exploitable',
          detail: `${reach.reason || reach.status}${chainSuffix}`
        }
        : {
          state: 'in_triage',
          detail: `Statically reachable (exploitability not proven): ${reach.reason || reach.status}${chainSuffix}`
        };
    }
    pushIssueVulns(issue, vexAnalysis);
  }
  for (const item of ignoredFindings || []) {
    if (item?.issue && item?.entry) {
      // Policy exceptions record risk acceptance rather than technical `not_affected`
      pushIssueVulns(item.issue, {
        state: 'in_triage',
        response: ['will_not_fix'],
        detail: `Accepted risk (devcompass.config.json ignore): ${item.entry.reason}`
      });
    }
  }

  return {
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    serialNumber: `urn:uuid:${randomUUID()}`,
    version: 1,
    metadata: {
      timestamp: new Date().toISOString(),
      tools: {
        components: [{
          type: 'application',
          name: 'devcompass',
          version: toolVersion
        }]
      },
      component: {
        type: 'application',
        'bom-ref': rootRef,
        name: projectName,
        version: projectVersion,
        purl: rootRef
      }
    },
    components: Array.from(componentMap.values()),
    dependencies: Array.from(depsAdjacency.entries()).map(([ref, deps]) => ({
      ref,
      dependsOn: Array.from(deps)
    })),
    ...(vulnerabilities.length > 0 ? { vulnerabilities } : {})
  };
}

function renderCycloneDxOutput(issues, metadata, context = {}) {
  const bom = buildCycloneDxBom(issues, metadata, context);
  console.log(JSON.stringify(bom, null, 2));
}

module.exports = { renderCycloneDxOutput, buildCycloneDxBom, toNpmPurl };

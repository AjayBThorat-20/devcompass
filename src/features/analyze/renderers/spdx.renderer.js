// src/features/analyze/renderers/spdx.renderer.js
//
// SPDX v2.3 JSON SBOM output (`devcompass analyze --format spdx`),
// reusing the dependency graph / PURL conventions from cyclonedx.renderer.js.

const { randomUUID } = require('crypto');
const crypto = require('crypto');
const { version: toolVersion } = require('../../../../package.json');
const { toNpmPurl } = require('./cyclonedx.renderer');

function sanitizeSpdxId(raw) {
  return `SPDXRef-${String(raw || 'pkg').replace(/[^A-Za-z0-9.-]/g, '-')}`;
}

function allocateSpdxId(rawKey, usedIds) {
  const base = sanitizeSpdxId(`pkg-${rawKey}`);
  if (!usedIds.has(base)) {
    usedIds.add(base);
    return base;
  }
  const digest = crypto.createHash('sha256').update(String(rawKey)).digest('hex').slice(0, 8);
  let candidate = `${base}-${digest}`;
  let suffix = 2;
  while (usedIds.has(candidate)) {
    candidate = `${base}-${digest}-${suffix++}`;
  }
  usedIds.add(candidate);
  return candidate;
}

function normalizeSpdxLicense(license) {
  if (!license || typeof license !== 'string') return 'NOASSERTION';
  const trimmed = license.trim();
  return !trimmed || trimmed === 'Unknown' ? 'NOASSERTION' : trimmed;
}

function buildSpdxBom(issues = [], metadata = {}, { graph = null, packageJson = {}, extraPackages = [] } = {}) {
  const projectName = metadata.projectName || packageJson.name || 'unknown';
  const projectVersion = metadata.projectVersion || packageJson.version || '1.0.0';
  const rootId = 'SPDXRef-Root';
  const rootLicense = normalizeSpdxLicense(packageJson.license);

  const packages = [{
    SPDXID: rootId,
    name: projectName,
    versionInfo: projectVersion,
    downloadLocation: 'NOASSERTION',
    filesAnalyzed: false,
    licenseConcluded: rootLicense,
    licenseDeclared: rootLicense,
    primaryPackagePurpose: 'APPLICATION'
  }];

  const relationships = [{
    spdxElementId: 'SPDXRef-DOCUMENT',
    relationshipType: 'DESCRIBES',
    relatedSpdxElement: rootId
  }];

  const spdxByKey = new Map();
  const usedSpdxIds = new Set(['SPDXRef-DOCUMENT', rootId]);
  const seenRels = new Set();
  const addRel = (fromId, relType, toId) => {
    const key = `${fromId}|${relType}|${toId}`;
    if (seenRels.has(key)) return;
    seenRels.add(key);
    relationships.push({ spdxElementId: fromId, relationshipType: relType, relatedSpdxElement: toId });
  };

  const addDepPackage = ({ name, version, license, optional = false, dev = false, purl: customPurl = null, ecosystem = null }) => {
    const key = customPurl || `${ecosystem ? `${ecosystem}:` : ''}${name}@${version}`;
    if (spdxByKey.has(key)) return spdxByKey.get(key);
    const spdxId = allocateSpdxId(key, usedSpdxIds);
    const spdxLicense = normalizeSpdxLicense(license);
    const purl = customPurl || toNpmPurl(name, version);
    const isOs = Boolean(purl && (purl.startsWith('pkg:apk/') || purl.startsWith('pkg:deb/') || purl.startsWith('pkg:rpm/')));
    packages.push({
      SPDXID: spdxId,
      name,
      versionInfo: version || 'unknown',
      downloadLocation: 'NOASSERTION',
      filesAnalyzed: false,
      licenseConcluded: spdxLicense,
      licenseDeclared: spdxLicense,
      ...(isOs ? { primaryPackagePurpose: 'OPERATING-SYSTEM' } : {}),
      externalRefs: [{
        referenceCategory: 'PACKAGE-MANAGER',
        referenceType: 'purl',
        referenceLocator: purl
      }]
    });
    spdxByKey.set(key, { spdxId, optional, dev });
    return { spdxId, optional, dev };
  };

  const usableGraph = !!(graph && !graph.incomplete && graph.nodes instanceof Map && graph.nodes.size > 0);
  if (usableGraph) {
    const idByNodeId = new Map();
    for (const node of graph.nodes.values()) {
      const entry = addDepPackage(node);
      idByNodeId.set(node.id, entry.spdxId);
    }
    for (const [fromNodeId, toNodeId] of graph.edges || []) {
      const fromId = fromNodeId === 'root' ? rootId : idByNodeId.get(fromNodeId);
      const toNode = graph.nodes.get(toNodeId);
      const toId = idByNodeId.get(toNodeId);
      if (!fromId || !toId) continue;
      if (fromId === rootId && toNode?.dev) addRel(toId, 'DEV_DEPENDENCY_OF', rootId);
      else if (fromId === rootId && toNode?.optional) addRel(toId, 'OPTIONAL_DEPENDENCY_OF', rootId);
      else addRel(fromId, 'DEPENDS_ON', toId);
    }
  } else {
    const groups = [
      { deps: packageJson.dependencies || {}, relType: 'DEPENDS_ON', reverse: false },
      { deps: packageJson.optionalDependencies || {}, relType: 'OPTIONAL_DEPENDENCY_OF', reverse: true },
      { deps: packageJson.devDependencies || {}, relType: 'DEV_DEPENDENCY_OF', reverse: true }
    ];
    for (const group of groups) {
      for (const [name, rawVer] of Object.entries(group.deps)) {
        const version = String(rawVer).replace(/^[^0-9]*/, '') || String(rawVer);
        const { spdxId } = addDepPackage({ name, version });
        if (group.reverse) addRel(spdxId, group.relType, rootId);
        else addRel(rootId, group.relType, spdxId);
      }
    }
  }

  if (Array.isArray(extraPackages) && extraPackages.length > 0) {
    for (const pkg of extraPackages) {
      if (!pkg || !pkg.name) continue;
      const { spdxId } = addDepPackage({
        name: pkg.name,
        version: pkg.version,
        license: pkg.license,
        purl: pkg.purl || null,
        ecosystem: pkg.ecosystem || null
      });
      addRel(rootId, 'DEPENDS_ON', spdxId);
    }
  }

  return {
    spdxVersion: 'SPDX-2.3',
    dataLicense: 'CC0-1.0',
    SPDXID: 'SPDXRef-DOCUMENT',
    name: `${projectName}@${projectVersion}`,
    documentNamespace: `https://devcompass.ajaythorat.com/spdx/${encodeURIComponent(projectName)}-${randomUUID()}`,
    creationInfo: {
      created: new Date().toISOString(),
      creators: [`Tool: devcompass-${toolVersion}`],
      licenseListVersion: '3.22'
    },
    documentDescribes: [rootId],
    packages,
    relationships
  };
}

function renderSpdxOutput(issues, metadata, context = {}) {
  console.log(JSON.stringify(buildSpdxBom(issues, metadata, context), null, 2));
}

module.exports = { renderSpdxOutput, buildSpdxBom };

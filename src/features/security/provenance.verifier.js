// src/features/security/provenance.verifier.js
//
// Zero-dependency cryptographic provenance & registry signature verifier for v5.2.0.
// Goes beyond checking whether `dist.attestations` exists:
// 1. Fetches or accepts Sigstore DSSE attestation bundles
// 2. Verifies DSSE Pre-Authentication Encoding (PAE) signatures against Fulcio X.509 leaf keys
// 3. Checks Fulcio certificate validity against Rekor integratedTime when present
// 4. Verifies in-toto Statement subject (<pkg>@<version>) & SHA-512 tarball digest match
// 5. Cross-checks attested SLSA source repository against package.json `repository`
// 6. Supports npm registry ECDSA key signature checks over `<pkg>@<ver>:<integrity>`

const crypto = require('crypto');
const httpClient = require('../../shared/utils/http-client');

function computeDssePae(payloadType, payloadBytes) {
  const typeBuf = Buffer.from(String(payloadType || ''), 'utf8');
  const dataBuf = Buffer.isBuffer(payloadBytes) ? payloadBytes : Buffer.from(payloadBytes || '', 'utf8');
  return Buffer.concat([
    Buffer.from(`DSSEv1 ${typeBuf.length} `, 'utf8'),
    typeBuf,
    Buffer.from(` ${dataBuf.length} `, 'utf8'),
    dataBuf
  ]);
}

function rawCertToPem(rawOrPem) {
  if (!rawOrPem || typeof rawOrPem !== 'string') return null;
  if (rawOrPem.includes('-----BEGIN CERTIFICATE-----')) return rawOrPem;
  const clean = rawOrPem.replace(/\s+/g, '');
  const lines = clean.match(/.{1,64}/g) || [];
  return `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`;
}

function normalizeRepoSlug(rawRepo) {
  if (!rawRepo) return null;
  const raw = typeof rawRepo === 'string' ? rawRepo : rawRepo.url;
  if (!raw || typeof raw !== 'string') return null;

  let trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^github:/i.test(trimmed)) {
    return `github.com/${trimmed.slice('github:'.length).replace(/\.git$/i, '').replace(/\/+$/, '').toLowerCase()}`;
  }

  trimmed = trimmed.replace(/^git\+/i, '').replace(/^git:\/\//i, 'https://');
  if (/^git@github\.com:/i.test(trimmed)) {
    trimmed = `https://github.com/${trimmed.slice('git@github.com:'.length)}`;
  }

  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    const slug = parsed.pathname.replace(/\.git$/i, '').replace(/\/+$/, '').toLowerCase();
    return slug ? `${host}${slug}` : null;
  } catch {
    return null;
  }
}

function parseSriDigest(integrity) {
  if (!integrity || typeof integrity !== 'string') return null;
  const m = integrity.trim().match(/^(sha512|sha256|sha1)-([A-Za-z0-9+/=]+)$/);
  if (!m) return null;
  return {
    algorithm: m[1],
    hex: Buffer.from(m[2], 'base64').toString('hex').toLowerCase()
  };
}

function normalizeSubjectPackage(subjectName) {
  if (!subjectName || typeof subjectName !== 'string') return null;
  let cleaned = subjectName.trim();
  if (cleaned.startsWith('pkg:npm/')) {
    cleaned = cleaned.slice('pkg:npm/'.length);
    try { cleaned = decodeURIComponent(cleaned); } catch { /* keep raw */ }
  }
  const atIdx = cleaned.lastIndexOf('@');
  if (atIdx > 0) {
    return { name: cleaned.slice(0, atIdx), version: cleaned.slice(atIdx + 1) };
  }
  return { name: cleaned, version: null };
}

function extractStatementClaims(statement) {
  const predicate = statement?.predicate || {};
  const extParams = predicate.buildDefinition?.externalParameters || {};
  const workflow = extParams.workflow || {};
  const resolvedDeps = Array.isArray(predicate.buildDefinition?.resolvedDependencies)
    ? predicate.buildDefinition.resolvedDependencies
    : [];

  const sourceRepository = workflow.repository
    || resolvedDeps.find(d => typeof d?.uri === 'string')?.uri
    || predicate.invocation?.configSource?.uri
    || predicate.materials?.[0]?.uri
    || null;

  const builderId = predicate.runDetails?.builder?.id || predicate.builder?.id || null;
  const workflowRef = workflow.ref || predicate.invocation?.configSource?.entryPoint || null;
  const workflowPath = workflow.path || null;

  return {
    predicateType: statement?.predicateType || null,
    builderId,
    sourceRepository,
    normalizedSourceRepo: normalizeRepoSlug(sourceRepository),
    workflowRef,
    workflowPath
  };
}

function extractLeafCertPem(verificationMaterial) {
  if (!verificationMaterial || typeof verificationMaterial !== 'object') return null;
  if (verificationMaterial.certificate?.rawBytes) {
    return rawCertToPem(verificationMaterial.certificate.rawBytes);
  }
  const chain = verificationMaterial.x509CertificateChain?.certificates;
  if (Array.isArray(chain) && chain.length > 0 && chain[0]?.rawBytes) {
    return rawCertToPem(chain[0].rawBytes);
  }
  return null;
}

function verifyDsseEnvelope(dsseEnvelope, verificationMaterial, { fallbackPublicKey = null } = {}) {
  if (!dsseEnvelope || typeof dsseEnvelope.payload !== 'string' || !Array.isArray(dsseEnvelope.signatures) || dsseEnvelope.signatures.length === 0) {
    return { checked: false, signatureValid: false, error: 'Malformed or missing DSSE envelope signatures' };
  }

  const payloadBuf = Buffer.from(dsseEnvelope.payload, 'base64');
  const pae = computeDssePae(dsseEnvelope.payloadType, payloadBuf);
  const sigB64 = dsseEnvelope.signatures[0]?.sig;
  if (!sigB64) {
    return { checked: false, signatureValid: false, error: 'Empty DSSE signature entry' };
  }
  const sigBuf = Buffer.from(sigB64, 'base64');

  const leafPem = extractLeafCertPem(verificationMaterial);
  let verifyKey = fallbackPublicKey;
  let certificateSubject = null;
  let tlogIndex = null;
  let certWindowValid = true;

  if (leafPem) {
    try {
      const cert = new crypto.X509Certificate(leafPem);
      verifyKey = cert.publicKey;
      certificateSubject = cert.subjectAltName || cert.subject || null;

      const tlogEntries = verificationMaterial?.tlogEntries;
      if (Array.isArray(tlogEntries) && tlogEntries.length > 0) {
        const entry = tlogEntries[0];
        if (entry.logIndex !== undefined) tlogIndex = entry.logIndex;
        const integratedSec = Number(entry.integratedTime);
        if (Number.isFinite(integratedSec) && integratedSec > 0) {
          const tMs = integratedSec * 1000;
          const validFrom = Date.parse(cert.validFrom);
          const validTo = Date.parse(cert.validTo);
          if (Number.isFinite(validFrom) && Number.isFinite(validTo)) {
            certWindowValid = tMs >= validFrom && tMs <= validTo;
          }
        }
      }
    } catch (err) {
      return { checked: true, signatureValid: false, error: `Invalid Fulcio X.509 certificate: ${err.message}` };
    }
  }

  if (!verifyKey) {
    return { checked: false, signatureValid: false, error: 'No public key or Fulcio X.509 certificate in attestation bundle' };
  }

  if (!certWindowValid) {
    return {
      checked: true,
      signatureValid: false,
      certificateSubject,
      tlogIndex,
      error: 'Fulcio signing certificate was not valid at Rekor integratedTime'
    };
  }

  let signatureValid = false;
  try {
    const keyObj = typeof verifyKey === 'string' ? crypto.createPublicKey(verifyKey) : verifyKey;
    if (keyObj.asymmetricKeyType === 'ed25519' || keyObj.asymmetricKeyType === 'ed448') {
      signatureValid = crypto.verify(null, pae, keyObj, sigBuf);
    } else {
      signatureValid = crypto.verify('sha256', pae, keyObj, sigBuf);
      if (!signatureValid && keyObj.asymmetricKeyType === 'ec' && sigBuf.length === 64) {
        signatureValid = crypto.verify('sha256', pae, { key: keyObj, dsaEncoding: 'ieee-p1363' }, sigBuf);
      }
    }
  } catch (err) {
    return {
      checked: true,
      signatureValid: false,
      certificateSubject,
      tlogIndex,
      error: `Signature verification error: ${err.message}`
    };
  }

  return {
    checked: true,
    signatureValid,
    certificateSubject,
    tlogIndex,
    payloadJson: (() => {
      try { return JSON.parse(payloadBuf.toString('utf8')); } catch { return null; }
    })()
  };
}

function verifyRegistrySignature({ packageName, version, integrity, signatures = [], keys = [] } = {}) {
  if (!Array.isArray(signatures) || signatures.length === 0 || !integrity || !packageName || !version) {
    return { checked: false, valid: null };
  }
  const message = Buffer.from(`${packageName}@${version}:${integrity}`, 'utf8');
  const keyMap = new Map((Array.isArray(keys) ? keys : []).filter(k => k?.keyid && k?.pem).map(k => [k.keyid, k.pem]));

  for (const entry of signatures) {
    const pem = keyMap.get(entry?.keyid);
    if (!pem || !entry?.sig) continue;
    try {
      const valid = crypto.verify('sha256', message, pem, Buffer.from(entry.sig, 'base64'));
      return { checked: true, valid, keyid: entry.keyid };
    } catch {
      return { checked: true, valid: false, keyid: entry.keyid };
    }
  }
  return { checked: false, valid: null };
}

function verifyAttestationBundle(bundleResponse, {
  packageName,
  version,
  integrity = null,
  declaredRepoUrl = null,
  fallbackPublicKey = null
} = {}) {
  const list = Array.isArray(bundleResponse?.attestations) ? bundleResponse.attestations : [];
  if (list.length === 0) {
    return {
      present: false,
      verified: false,
      status: 'missing',
      errors: ['Attestation endpoint returned no attestations']
    };
  }

  const entry = list.find(a => typeof a?.predicateType === 'string' && a.predicateType.includes('slsa.dev/provenance')) || list[0];
  const bundle = entry?.bundle || entry;
  const dsse = bundle?.dsseEnvelope;
  const verificationMaterial = bundle?.verificationMaterial;

  const sigRes = verifyDsseEnvelope(dsse, verificationMaterial, { fallbackPublicKey });
  const errors = [];
  if (sigRes.error) errors.push(sigRes.error);
  if (sigRes.checked && !sigRes.signatureValid && !sigRes.error) {
    errors.push('DSSE cryptographic signature check failed');
  }

  const statement = sigRes.payloadJson;
  if (!statement || !Array.isArray(statement.subject) || statement.subject.length === 0) {
    errors.push('Attestation payload is not a valid in-toto statement with subjects');
    return {
      present: true,
      verified: false,
      status: 'invalid',
      predicateType: entry?.predicateType || null,
      errors
    };
  }

  const parsedSri = parseSriDigest(integrity);
  let matchedSubject = false;
  let missingSubjectVersion = false;
  let digestMismatch = false;
  let matchedDigest = false;
  let missingDigest = false;

  for (const subj of statement.subject) {
    const parsedSubj = normalizeSubjectPackage(subj?.name);
    if (!parsedSubj || (packageName && parsedSubj.name !== packageName)) continue;
    if (!parsedSubj.version) {
      missingSubjectVersion = true;
      continue;
    }
    if (version && parsedSubj.version !== version) continue;
    matchedSubject = true;

    if (parsedSri) {
      const actualHex = subj?.digest?.[parsedSri.algorithm]?.toLowerCase();
      if (actualHex) {
        if (actualHex === parsedSri.hex) matchedDigest = true;
        else digestMismatch = true;
      } else {
        missingDigest = true;
      }
    } else {
      missingDigest = true;
    }
  }

  const claims = extractStatementClaims(statement);
  const declaredSlug = normalizeRepoSlug(declaredRepoUrl);
  const repoMismatch = Boolean(declaredSlug && claims.normalizedSourceRepo && declaredSlug !== claims.normalizedSourceRepo);

  const onlyMissingSubjectVersion = !matchedSubject && missingSubjectVersion;
  if (!matchedSubject) {
    errors.push(
      onlyMissingSubjectVersion
        ? `Attestation subject is missing package version for ${packageName}`
        : `Attestation subject does not match ${packageName}@${version}`
    );
  }
  if (digestMismatch && !matchedDigest) {
    errors.push('Attestation tarball digest does not match registry dist.integrity');
  } else if (matchedSubject && !matchedDigest && missingDigest) {
    errors.push('Attestation tarball digest or registry integrity is missing — digest verification incomplete');
  }
  if (repoMismatch) {
    errors.push(`Attested source repository (${claims.normalizedSourceRepo}) does not match declared repository (${declaredSlug})`);
  }

  let status = 'verified';
  let incomplete = false;
  if (!sigRes.signatureValid) status = 'invalid';
  else if (onlyMissingSubjectVersion) { status = 'incomplete'; incomplete = true; }
  else if (!matchedSubject || (digestMismatch && !matchedDigest)) status = 'digest-mismatch';
  else if (!matchedDigest) { status = 'incomplete'; incomplete = true; }
  else if (repoMismatch) status = 'repo-mismatch';

  return {
    present: true,
    verified: status === 'verified',
    incomplete,
    status,
    trustChainChecked: false,
    predicateType: claims.predicateType || entry?.predicateType || null,
    builderId: claims.builderId,
    sourceRepository: claims.sourceRepository,
    normalizedSourceRepo: claims.normalizedSourceRepo,
    declaredRepository: declaredSlug,
    workflowRef: claims.workflowRef,
    certificateSubject: sigRes.certificateSubject,
    tlogIndex: sigRes.tlogIndex,
    errors
  };
}

async function fetchAttestationBundle(attestationUrl) {
  if (!attestationUrl || typeof attestationUrl !== 'string') {
    throw new Error('Missing attestation URL');
  }
  const response = await httpClient.get(attestationUrl, {
    timeout: 8000,
    headers: { Accept: 'application/json', 'User-Agent': 'devcompass-cli' },
    validateStatus: status => status === 200 || status === 404
  });
  if (response.status === 404) return { attestations: [] };
  return response.data;
}

async function verifyPackageProvenance({
  packageName,
  version,
  attestationUrl = null,
  integrity = null,
  declaredRepoUrl = null,
  offline = false,
  fetchAttestations = url => fetchAttestationBundle(url)
} = {}) {
  if (!attestationUrl) {
    return {
      present: false,
      verified: false,
      status: 'missing',
      errors: []
    };
  }
  if (offline) {
    return {
      present: true,
      verified: false,
      incomplete: true,
      status: 'incomplete',
      errors: ['Offline mode — skipped provenance attestation verification']
    };
  }
  try {
    const bundle = await fetchAttestations(attestationUrl);
    return verifyAttestationBundle(bundle, {
      packageName,
      version,
      integrity,
      declaredRepoUrl
    });
  } catch (error) {
    return {
      present: true,
      verified: false,
      incomplete: true,
      status: 'incomplete',
      errors: [error.message || 'Could not fetch provenance attestation bundle']
    };
  }
}

module.exports = {
  computeDssePae,
  normalizeRepoSlug,
  parseSriDigest,
  verifyDsseEnvelope,
  verifyRegistrySignature,
  verifyAttestationBundle,
  verifyPackageProvenance,
  extractStatementClaims
};

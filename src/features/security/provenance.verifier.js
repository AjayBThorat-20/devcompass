// src/features/security/provenance.verifier.js
//
// Full Sigstore cryptographic provenance & registry signature verifier.
// 1. Fetches or accepts Sigstore DSSE attestation bundles (@sigstore/bundle)
// 2. Loads and caches Sigstore TUF trusted root (@sigstore/tuf)
// 3. Verifies Fulcio X.509 chain, CT log SCTs, Rekor inclusion proof & SET,
//    DSSE signature, and workflow SAN + OIDC issuer identity policy (@sigstore/verify)
// 4. Verifies in-toto Statement subject (<pkg>@<version>) & SHA-512 tarball digest match
// 5. Cross-checks attested SLSA source repository against package.json `repository`
// 6. Supports npm registry ECDSA key signature checks over `<pkg>@<ver>:<integrity>`

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const sigstoreVerify = require('@sigstore/verify');
const sigstoreTuf = require('@sigstore/tuf');
const sigstoreBundle = require('@sigstore/bundle');
const { TrustedRoot } = require('@sigstore/protobuf-specs');
const httpClient = require('../../shared/utils/http-client');
const { getCacheDir } = require('../../shared/utils/devcompass-home');

const { Verifier, toTrustMaterial, toSignedEntity } = sigstoreVerify;
const { getTrustedRoot, DEFAULT_MIRROR_URL } = sigstoreTuf;
const { bundleFromJSON, BUNDLE_V01_MEDIA_TYPE, BUNDLE_V02_MEDIA_TYPE, BUNDLE_V03_MEDIA_TYPE } = sigstoreBundle;

const TUF_CACHE_TTL_MS = 60 * 60 * 1000;
const tufTrustMaterialCache = new Map();

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getTufCachePath(cachePath = null) {
  return cachePath || path.join(getCacheDir(), 'sigstore-tuf');
}

function coerceTrustMaterial({ trustMaterial = null, trustedRoot = null } = {}) {
  if (trustMaterial) return trustMaterial;
  if (!trustedRoot) return null;
  const needsJsonParse = typeof trustedRoot === 'object'
    && Array.isArray(trustedRoot.certificateAuthorities)
    && trustedRoot.certificateAuthorities.length > 0
    && !(trustedRoot.certificateAuthorities[0]?.validFor?.start instanceof Date);
  const parsedRoot = needsJsonParse ? TrustedRoot.fromJSON(trustedRoot) : trustedRoot;
  return toTrustMaterial(parsedRoot);
}

async function loadSigstoreTrustMaterial({
  trustMaterial = null,
  trustedRoot = null,
  offline = false,
  cachePath = null,
  mirrorURL = DEFAULT_MIRROR_URL,
  forceCache = false,
  timeout = 8000,
  bypassCache = false
} = {}) {
  if (trustMaterial) return { ok: true, trustMaterial, source: 'injected-material' };
  if (trustedRoot) {
    try {
      return { ok: true, trustMaterial: coerceTrustMaterial({ trustedRoot }), source: 'injected-root' };
    } catch (error) {
      return { ok: false, incomplete: true, error: `Invalid Sigstore trusted root: ${error.message}` };
    }
  }
  if (offline) {
    return { ok: false, incomplete: true, error: 'Offline mode — skipped Sigstore TUF trust-chain verification' };
  }

  const resolvedCachePath = getTufCachePath(cachePath);
  const cacheKey = `${resolvedCachePath}::${mirrorURL}`;
  const cached = !bypassCache ? tufTrustMaterialCache.get(cacheKey) : null;
  if (cached && cached.expiresAt > Date.now()) {
    return { ok: true, trustMaterial: cached.trustMaterial, source: 'tuf-memory-cache' };
  }

  try {
    fs.mkdirSync(resolvedCachePath, { recursive: true });
    const root = await getTrustedRoot({
      cachePath: resolvedCachePath,
      mirrorURL,
      forceCache,
      timeout
    });
    const material = toTrustMaterial(root);
    tufTrustMaterialCache.set(cacheKey, {
      trustMaterial: material,
      expiresAt: Date.now() + TUF_CACHE_TTL_MS
    });
    return { ok: true, trustMaterial: material, source: 'tuf' };
  } catch (error) {
    tufTrustMaterialCache.delete(cacheKey);
    return {
      ok: false,
      incomplete: true,
      error: `Could not load Sigstore TUF trusted root: ${error.message || 'TUF fetch failed'}`
    };
  }
}

function clearTufTrustCache() {
  tufTrustMaterialCache.clear();
}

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

function normalizeSigstoreBundleJson(rawBundle) {
  let mediaType = rawBundle?.mediaType;
  if (!mediaType) {
    const tlogs = rawBundle?.verificationMaterial?.tlogEntries;
    const hasOnlyInclusionPromise = Array.isArray(tlogs) && tlogs.some(e => e?.inclusionPromise && !e?.inclusionProof);
    if (hasOnlyInclusionPromise) mediaType = BUNDLE_V01_MEDIA_TYPE;
    else mediaType = rawBundle?.verificationMaterial?.certificate ? BUNDLE_V03_MEDIA_TYPE : BUNDLE_V02_MEDIA_TYPE;
  }
  return bundleFromJSON({ ...rawBundle, mediaType });
}

function buildSignerIdentityPolicy({ declaredRepoUrl = null, expectedSan = null, expectedIssuer = undefined, claims = null } = {}) {
  const policy = {};
  const normalizedDeclaredRepo = normalizeRepoSlug(declaredRepoUrl);

  if (expectedSan) {
    policy.subjectAlternativeName = expectedSan;
  } else if (normalizedDeclaredRepo) {
    policy.subjectAlternativeName = new RegExp(`^https://${escapeRegex(normalizedDeclaredRepo)}(?:/|$)`, 'i');
  } else {
    policy.subjectAlternativeName = '^https://';
  }

  if (typeof expectedIssuer === 'string' && expectedIssuer) {
    policy.extensions = { issuer: expectedIssuer };
  } else if (expectedIssuer !== false) {
    const repoHint = normalizedDeclaredRepo || claims?.normalizedSourceRepo || '';
    const builderHint = String(claims?.builderId || '');
    if (repoHint.startsWith('github.com/') || builderHint.includes('github.com')) {
      policy.extensions = { issuer: 'https://token.actions.githubusercontent.com' };
    } else if (repoHint.startsWith('gitlab.com/') || builderHint.includes('gitlab.com')) {
      policy.extensions = { issuer: 'https://gitlab.com' };
    }
  }

  return { policy, normalizedDeclaredRepo };
}

function verifyWithSigstoreTrustMaterial(rawBundle, trustMaterial, policy, options = {}) {
  const bundleObj = normalizeSigstoreBundleJson(rawBundle);
  const entity = toSignedEntity(bundleObj);
  const verifier = new Verifier(trustMaterial, {
    tlogThreshold: options.tlogThreshold ?? 1,
    ctlogThreshold: options.ctlogThreshold ?? 1,
    timestampThreshold: options.timestampThreshold ?? 1
  });

  let chainTrusted = false;
  let signatureValid = null;
  let identityMatched = false;
  let signer = null;
  let chainError = null;
  let sigError = null;
  let policyError = null;

  try {
    const timestamps = verifier.verifyTimestamps(entity);
    signer = verifier.verifySigningKey(entity, timestamps);
    verifier.verifyTLogs(entity);
    chainTrusted = true;
  } catch (err) {
    chainError = err.message || 'Sigstore Fulcio chain or Rekor inclusion verification failed';
  }

  if (signer) {
    try {
      verifier.verifySignature(entity, signer);
      signatureValid = true;
    } catch (err) {
      signatureValid = false;
      sigError = err.message || 'DSSE cryptographic signature check failed';
    }
  }

  if (chainTrusted && signatureValid && signer) {
    try {
      const identity = signer.identity || {};
      if (Object.keys(policy).length > 0) {
        verifier.verifyPolicy(policy, identity);
      }
      if (!identity.subjectAlternativeName) {
        throw new Error('Signing certificate lacks a workflow subjectAlternativeName');
      }
      if (options.requireOidcIssuer !== false && !identity.extensions?.issuer) {
        throw new Error('Signing certificate lacks an OIDC issuer extension');
      }
      identityMatched = true;
    } catch (err) {
      identityMatched = false;
      policyError = err.message || 'Signer identity policy verification failed';
    }
  }

  return {
    ran: true,
    chainTrusted,
    signatureValid,
    identityMatched,
    signerIdentity: signer?.identity || null,
    chainError,
    sigError,
    policyError
  };
}

function buildEmptyProvenanceResult({ present, status, errors = [], incomplete = false } = {}) {
  return {
    present,
    verified: false,
    complete: false,
    signatureValid: false,
    chainTrusted: false,
    identityMatched: false,
    digestMatched: false,
    trustChainChecked: false,
    incomplete,
    status,
    errors
  };
}

function verifyAttestationBundle(bundleResponse, options = {}) {
  const {
    packageName,
    version,
    integrity = null,
    declaredRepoUrl = null,
    fallbackPublicKey = null,
    trustMaterial = null,
    trustedRoot = null,
    expectedSan = null,
    expectedIssuer = undefined,
    tlogThreshold = 1,
    ctlogThreshold = 1,
    timestampThreshold = 1,
    requireOidcIssuer = true,
    requireTrustChain = false
  } = options;

  const list = Array.isArray(bundleResponse?.attestations) ? bundleResponse.attestations : [];
  if (list.length === 0) {
    return buildEmptyProvenanceResult({
      present: false,
      status: 'missing',
      errors: ['Attestation endpoint returned no attestations']
    });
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
      ...buildEmptyProvenanceResult({ present: true, status: 'invalid', errors }),
      signatureValid: Boolean(sigRes.signatureValid),
      predicateType: entry?.predicateType || null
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
  const { policy, normalizedDeclaredRepo: declaredSlug } = buildSignerIdentityPolicy({
    declaredRepoUrl,
    expectedSan,
    expectedIssuer,
    claims
  });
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

  const digestMatched = Boolean(matchedSubject && matchedDigest && !digestMismatch);
  let resolvedTrustMaterial = null;
  let trustRootLoadError = null;
  try {
    resolvedTrustMaterial = coerceTrustMaterial({ trustMaterial, trustedRoot });
  } catch (err) {
    trustRootLoadError = `Invalid Sigstore trusted root: ${err.message}`;
  }

  let signatureValid = Boolean(sigRes.signatureValid);
  let chainTrusted = false;
  let identityMatched = false;
  let certificateSubject = sigRes.certificateSubject || null;
  let signerIssuer = null;

  if (resolvedTrustMaterial) {
    try {
      const trustRes = verifyWithSigstoreTrustMaterial(bundle, resolvedTrustMaterial, policy, {
        tlogThreshold,
        ctlogThreshold,
        timestampThreshold,
        requireOidcIssuer
      });
      chainTrusted = trustRes.chainTrusted;
      if (trustRes.signatureValid !== null) signatureValid = trustRes.signatureValid;
      identityMatched = Boolean(trustRes.identityMatched && !repoMismatch);
      if (trustRes.signerIdentity?.subjectAlternativeName) {
        certificateSubject = trustRes.signerIdentity.subjectAlternativeName;
      }
      signerIssuer = trustRes.signerIdentity?.extensions?.issuer || null;
      if (trustRes.sigError && !errors.includes(trustRes.sigError)) errors.push(trustRes.sigError);
      if (trustRes.chainError) errors.push(trustRes.chainError);
      if (trustRes.policyError) errors.push(trustRes.policyError);
    } catch (err) {
      errors.push(`Sigstore bundle verification error: ${err.message}`);
    }
  } else if (trustRootLoadError) {
    errors.push(trustRootLoadError);
  }

  let status = 'verified';
  let incomplete = false;
  if (!signatureValid) {
    status = 'invalid';
  } else if (onlyMissingSubjectVersion) {
    status = 'incomplete';
    incomplete = true;
  } else if (!matchedSubject || (digestMismatch && !matchedDigest)) {
    status = 'digest-mismatch';
  } else if (repoMismatch) {
    status = 'repo-mismatch';
  } else if (resolvedTrustMaterial && !chainTrusted) {
    status = 'untrusted-chain';
  } else if (!matchedDigest) {
    status = 'incomplete';
    incomplete = true;
  } else if (resolvedTrustMaterial && !identityMatched) {
    status = 'identity-mismatch';
  } else if (!resolvedTrustMaterial && requireTrustChain) {
    status = 'incomplete';
    incomplete = true;
    if (!errors.some(e => e.includes('TUF') || e.includes('trust chain'))) {
      errors.push('Sigstore TUF trust chain was not verified');
    }
  }

  const complete = Boolean(
    signatureValid
    && chainTrusted
    && identityMatched
    && digestMatched
    && !incomplete
    && status === 'verified'
  );
  const signatureVerified = Boolean(
    signatureValid
    && matchedSubject
    && digestMatched
    && !repoMismatch
    && !incomplete
  );
  // Machine-readable `verified` NEVER claims true unless the full trust chain
  // (Fulcio root + CT + Rekor + signer identity + digest) succeeded.
  const verified = complete;

  return {
    present: true,
    verified,
    complete,
    signatureVerified,
    signatureValid,
    chainTrusted,
    identityMatched,
    digestMatched,
    trustChainChecked: chainTrusted,
    incomplete,
    status,
    predicateType: claims.predicateType || entry?.predicateType || null,
    builderId: claims.builderId,
    sourceRepository: claims.sourceRepository,
    normalizedSourceRepo: claims.normalizedSourceRepo,
    declaredRepository: declaredSlug,
    workflowRef: claims.workflowRef,
    certificateSubject,
    signerIssuer,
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
  verifyTrustChain = true,
  trustedRoot = null,
  trustMaterial = null,
  expectedSan = null,
  expectedIssuer = undefined,
  tufCachePath = null,
  tufMirrorUrl = DEFAULT_MIRROR_URL,
  tufTimeout = 8000,
  tlogThreshold = 1,
  ctlogThreshold = 1,
  timestampThreshold = 1,
  fallbackPublicKey = null,
  fetchAttestations = url => fetchAttestationBundle(url)
} = {}) {
  if (!attestationUrl) {
    return buildEmptyProvenanceResult({ present: false, status: 'missing' });
  }
  if (offline) {
    return buildEmptyProvenanceResult({
      present: true,
      status: 'incomplete',
      incomplete: true,
      errors: ['Offline mode — skipped provenance attestation verification']
    });
  }
  try {
    const bundle = await fetchAttestations(attestationUrl);
    const hasBundledTrust = Boolean(trustedRoot || trustMaterial);
    let tufRes = { ok: false, trustMaterial: null, error: null };

    if (verifyTrustChain !== false || hasBundledTrust) {
      tufRes = await loadSigstoreTrustMaterial({
        trustedRoot,
        trustMaterial,
        offline,
        cachePath: tufCachePath,
        mirrorURL: tufMirrorUrl,
        timeout: tufTimeout
      });
    }

    if (verifyTrustChain !== false && !tufRes.ok) {
      // Run statement/signature checks first so tampered signatures or hijacked
      // repos still block immediately even when TUF CDN is unreachable.
      const prelim = verifyAttestationBundle(bundle, {
        packageName,
        version,
        integrity,
        declaredRepoUrl,
        fallbackPublicKey,
        expectedSan,
        expectedIssuer,
        requireTrustChain: false
      });
      if (['missing', 'invalid', 'digest-mismatch', 'repo-mismatch'].includes(prelim.status)) {
        return prelim;
      }
      return {
        ...prelim,
        verified: false,
        complete: false,
        chainTrusted: false,
        identityMatched: false,
        trustChainChecked: false,
        incomplete: true,
        status: 'incomplete',
        errors: [...prelim.errors, tufRes.error]
      };
    }

    return verifyAttestationBundle(bundle, {
      packageName,
      version,
      integrity,
      declaredRepoUrl,
      fallbackPublicKey,
      trustMaterial: tufRes.trustMaterial,
      expectedSan,
      expectedIssuer,
      tlogThreshold,
      ctlogThreshold,
      timestampThreshold,
      requireTrustChain: verifyTrustChain !== false
    });
  } catch (error) {
    return buildEmptyProvenanceResult({
      present: true,
      status: 'incomplete',
      incomplete: true,
      errors: [error.message || 'Could not fetch provenance attestation bundle']
    });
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
  extractStatementClaims,
  loadSigstoreTrustMaterial,
  clearTufTrustCache
};

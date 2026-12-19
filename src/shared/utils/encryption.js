// src/shared/utils/encryption.js

const crypto = require('crypto');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { getDevCompassHome, ensureSecureDir, secureFilePermissions } = require('./devcompass-home');
const logger = require('./logger').default;

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;
const SALT_LENGTH = 32;

let warnedFallbackSalt = false;

function getSaltPath() {
  return path.join(getDevCompassHome(), '.encryption-salt');
}

function getOrCreateSalt() {
  const saltPath = getSaltPath();

  // The salt file's content is load-bearing for every previously-encrypted
  // token. A *transient* failure to read an already-existing salt file (e.g. a
  // permissions change, a disk hiccup, an AV lock on Windows) must not be
  // swallowed into the same fallback path as "no salt file yet" below — doing
  // so would derive a different key than the one existing data was encrypted
  // with, so decrypt() silently fails against real data instead of a clear error.
  if (fs.existsSync(saltPath)) {
    secureFilePermissions(saltPath, 0o600);
    return { salt: fs.readFileSync(saltPath), fallbackSalt: false };
  }

  try {
    ensureSecureDir(path.dirname(saltPath));
    const salt = crypto.randomBytes(SALT_LENGTH);
    fs.writeFileSync(saltPath, salt, { mode: 0o600 });
    secureFilePermissions(saltPath, 0o600);
    return { salt, fallbackSalt: false };
  } catch (error) {
    if (!warnedFallbackSalt) {
      warnedFallbackSalt = true;
      logger.warn(`Could not persist encryption salt at ${saltPath} (${error.message}); using degraded deterministic fallback key derivation.`);
    }
    return {
      salt: crypto.createHash('sha256').update('devcompass-fallback-salt').digest(),
      fallbackSalt: true
    };
  }
}

// Salted + computationally expensive (scrypt) key, tied to this machine/user and a
// persisted per-install salt so the key can't be recomputed from hostname/username alone.
function getEncryptionKey() {
  const material = `${os.hostname()}-${os.userInfo().username}`;
  const { salt, fallbackSalt } = getOrCreateSalt();
  return {
    key: crypto.scryptSync(material, salt, 32),
    fallbackSalt
  };
}

// Pre-existing unsalted key, kept only so tokens encrypted before the salt was
// introduced can still be decrypted; never used for new encryption.
function getLegacyEncryptionKey() {
  return crypto.createHash('sha256').update(`${os.hostname()}-${os.userInfo().username}`).digest();
}

function encrypt(text) {
  if (!text) return null;
  const { key } = getEncryptionKey();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  let encrypted = cipher.update(text, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const authTag = cipher.getAuthTag();
  return iv.toString('hex') + authTag.toString('hex') + encrypted;
}

function decryptWithStatus(encryptedData) {
  if (!encryptedData) return { plaintext: null, usedLegacyKey: false, fallbackSalt: false };
  const iv = Buffer.from(encryptedData.slice(0, IV_LENGTH * 2), 'hex');
  const authTag = Buffer.from(encryptedData.slice(IV_LENGTH * 2, (IV_LENGTH + AUTH_TAG_LENGTH) * 2), 'hex');
  const encrypted = encryptedData.slice((IV_LENGTH + AUTH_TAG_LENGTH) * 2);

  const primary = getEncryptionKey();
  const candidates = [
    { key: primary.key, usedLegacyKey: false, fallbackSalt: primary.fallbackSalt },
    { key: getLegacyEncryptionKey(), usedLegacyKey: true, fallbackSalt: primary.fallbackSalt }
  ];

  for (const candidate of candidates) {
    try {
      const decipher = crypto.createDecipheriv(ALGORITHM, candidate.key, iv);
      decipher.setAuthTag(authTag);
      let decrypted = decipher.update(encrypted, 'hex', 'utf8');
      decrypted += decipher.final('utf8');
      return { plaintext: decrypted, usedLegacyKey: candidate.usedLegacyKey, fallbackSalt: candidate.fallbackSalt };
    } catch (error) { /* try next key */ }
  }
  logger.debug('Decryption failed with all known keys');
  return { plaintext: null, usedLegacyKey: false, fallbackSalt: primary.fallbackSalt };
}

function decrypt(encryptedData) {
  return decryptWithStatus(encryptedData).plaintext;
}

function maskToken(token) {
  if (!token || token.length < 12) return '***';
  return token.slice(0, 7) + '***' + token.slice(-4);
}

module.exports = { encrypt, decrypt, decryptWithStatus, maskToken };
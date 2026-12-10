'use strict';

// Encrypted credential vault for NodeDeck (issue #16). Secrets are stored as
// AES-256-GCM ciphertext derived from a secret key via scrypt; the database
// only ever holds opaque blobs. Masked entries (metadata only) are safe to
// expose over HTTP — plaintext is available exclusively through decrypt(),
// which is internal adapter use and never routed.

const crypto = require('node:crypto');

const KDF_SALT = 'nodedeck-vault-kdf';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const CIPHERTEXT_VERSION = 1;
const NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const KIND_MAX = 32;
const VALUE_MAX = 4096;

class VaultError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'VaultError';
    this.code = code;
  }
}

function deriveKey(secretKey) {
  return crypto.scryptSync(secretKey, KDF_SALT, KEY_BYTES);
}

function encryptValue(secretKey, value) {
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey(secretKey), iv);
  const ct = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
  const payload = {
    v: CIPHERTEXT_VERSION,
    iv: iv.toString('base64'),
    ct: ct.toString('base64'),
    tag: cipher.getAuthTag().toString('base64')
  };
  return JSON.stringify(payload);
}

function decryptValue(secretKey, ciphertextJson) {
  let payload;
  try {
    payload = JSON.parse(ciphertextJson);
  } catch {
    throw new VaultError('DECRYPT_FAILED', 'Vault ciphertext is not valid JSON.');
  }
  if (!payload || payload.v !== CIPHERTEXT_VERSION ||
      typeof payload.iv !== 'string' || typeof payload.ct !== 'string' || typeof payload.tag !== 'string') {
    throw new VaultError('DECRYPT_FAILED', 'Vault ciphertext has an unsupported shape.');
  }
  try {
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      deriveKey(secretKey),
      Buffer.from(payload.iv, 'base64')
    );
    decipher.setAuthTag(Buffer.from(payload.tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(payload.ct, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    // Wrong key or tampered auth tag both surface here.
    throw new VaultError('DECRYPT_FAILED', 'Vault entry could not be decrypted.');
  }
}

function maskEntry(row) {
  // Metadata only — never plaintext, never ciphertext.
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    updatedAt: row.updated_at,
    revoked: row.revoked === 1
  };
}

function createVault({ db, secretKey, now = () => Date.now() }) {
  function requireKey() {
    if (typeof secretKey !== 'string' || secretKey.length === 0) {
      throw new VaultError('SECRET_KEY_REQUIRED', 'A secret key is required to read or write vault secrets.');
    }
  }

  function findRow(name) {
    return db.prepare('SELECT * FROM vault_entries WHERE name = ?').get(name);
  }

  function list() {
    return db.prepare('SELECT * FROM vault_entries ORDER BY name ASC').all().map(maskEntry);
  }

  function set(name, kind, value) {
    if (typeof name !== 'string' || !NAME_PATTERN.test(name)) {
      throw new VaultError('INVALID_NAME', 'Name must start with alphanumerics and use [a-zA-Z0-9._-], max 64 chars.');
    }
    if (typeof kind !== 'string' || kind.length === 0 || kind.length > KIND_MAX) {
      throw new VaultError('INVALID_KIND', `Kind must be a non-empty string of at most ${KIND_MAX} characters.`);
    }
    if (typeof value !== 'string' || value.length === 0 || value.length > VALUE_MAX) {
      throw new VaultError('EMPTY_VALUE', `Value must be a non-empty string of at most ${VALUE_MAX} characters.`);
    }
    requireKey();

    const ciphertext = encryptValue(secretKey, value);
    const updatedAt = new Date(now()).toISOString();
    // Upsert by name: rotation overwrites the ciphertext and clears revocation.
    db.prepare(
      'INSERT INTO vault_entries (id, name, kind, ciphertext, updated_at, revoked) ' +
      'VALUES (?, ?, ?, ?, ?, 0) ' +
      'ON CONFLICT(name) DO UPDATE SET ' +
      'kind = excluded.kind, ciphertext = excluded.ciphertext, updated_at = excluded.updated_at, revoked = 0'
    ).run(crypto.randomUUID(), name, kind, ciphertext, updatedAt);
    return maskEntry(findRow(name));
  }

  function revoke(name) {
    if (!findRow(name)) {
      throw new VaultError('NOT_FOUND', `No vault entry named "${name}".`);
    }
    db.prepare('UPDATE vault_entries SET revoked = 1 WHERE name = ?').run(name);
    return maskEntry(findRow(name));
  }

  function decrypt(name) {
    // Internal adapter use only — never routed over HTTP.
    requireKey();
    const row = findRow(name);
    if (!row) {
      throw new VaultError('NOT_FOUND', `No vault entry named "${name}".`);
    }
    if (row.revoked === 1) {
      throw new VaultError('REVOKED', `Vault entry "${name}" has been revoked.`);
    }
    return decryptValue(secretKey, row.ciphertext);
  }

  function remove(name) {
    const info = db.prepare('DELETE FROM vault_entries WHERE name = ?').run(name);
    if (info.changes === 0) {
      throw new VaultError('NOT_FOUND', `No vault entry named "${name}".`);
    }
  }

  return { list, set, revoke, decrypt, remove };
}

module.exports = { VaultError, createVault };
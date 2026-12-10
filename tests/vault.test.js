import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

// Issue #16 acceptance: encrypted credential vault — AES-256-GCM at rest,
// metadata-only listings, rotation via upsert, revocation and hard deletion.
const require = createRequire(import.meta.url);
const { openDatabase, runMigrations, MIGRATIONS } = require('../server/db.js');
const { createVault, VaultError } = require('../server/vault.js');

const cleanup = [];

afterEach(() => {
  while (cleanup.length) {
    const { db, dir } = cleanup.pop();
    try { db.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

function openTemp() {
  const dir = mkdtempSync(join(tmpdir(), 'nodedeck-vault-'));
  const db = openDatabase(dir);
  runMigrations(db, MIGRATIONS);
  cleanup.push({ db, dir });
  return { db, dir };
}

// Deterministic clock so updatedAt comparisons are exact.
const BASE_MS = 1_700_000_000_000;
let clockMs = BASE_MS;
const fixedNow = () => clockMs;
function advance(ms) { clockMs += ms; }

const SECRET = 'correct horse battery staple';

function expectVaultCode(fn, code) {
  let thrown = null;
  try { fn(); } catch (error) { thrown = error; }
  expect(thrown).toBeInstanceOf(VaultError);
  expect(thrown.code).toBe(code);
}

describe('vault encrypt/decrypt', () => {
  it('round-trips a secret through AES-256-GCM ciphertext', () => {
    const { db } = openTemp();
    const vault = createVault({ db, secretKey: SECRET, now: fixedNow });
    const entry = vault.set('db_password', 'database', 'hunter2');
    expect(entry.name).toBe('db_password');
    expect(entry.kind).toBe('database');
    expect(entry.revoked).toBe(false);
    expect(entry.updatedAt).toBe(new Date(BASE_MS).toISOString());
    expect(vault.decrypt('db_password')).toBe('hunter2');

    // The stored blob is opaque JSON {v, iv, ct, tag} — plaintext never lands in the DB.
    const row = db.prepare('SELECT ciphertext FROM vault_entries WHERE name = ?').get('db_password');
    expect(row.ciphertext).not.toContain('hunter2');
    const payload = JSON.parse(row.ciphertext);
    expect(payload.v).toBe(1);
    expect(typeof payload.iv).toBe('string');
    expect(typeof payload.ct).toBe('string');
    expect(typeof payload.tag).toBe('string');
  });

  it('fails with DECRYPT_FAILED when the secret key differs', () => {
    const { db } = openTemp();
    const writer = createVault({ db, secretKey: SECRET, now: fixedNow });
    writer.set('api_token', 'token', 'tok_live_abc');
    const reader = createVault({ db, secretKey: 'a different key entirely', now: fixedNow });
    expectVaultCode(() => reader.decrypt('api_token'), 'DECRYPT_FAILED');
  });

  it('fails with DECRYPT_FAILED on tampered ciphertext', () => {
    const { db } = openTemp();
    const vault = createVault({ db, secretKey: SECRET, now: fixedNow });
    vault.set('db_password', 'database', 'hunter2');
    const row = db.prepare('SELECT ciphertext FROM vault_entries WHERE name = ?').get('db_password');
    const payload = JSON.parse(row.ciphertext);
    payload.ct = Buffer.from('tampered-bytes').toString('base64');
    db.prepare('UPDATE vault_entries SET ciphertext = ? WHERE name = ?')
      .run(JSON.stringify(payload), 'db_password');
    expectVaultCode(() => vault.decrypt('db_password'), 'DECRYPT_FAILED');
  });

  it('requires a secret key for set and decrypt, but list still works', () => {
    const { db } = openTemp();
    const vault = createVault({ db, secretKey: SECRET, now: fixedNow });
    vault.set('db_password', 'database', 'hunter2');

    const keyless = createVault({ db, now: fixedNow });
    expectVaultCode(() => keyless.set('other', 'kind', 'value'), 'SECRET_KEY_REQUIRED');
    expectVaultCode(() => keyless.decrypt('db_password'), 'SECRET_KEY_REQUIRED');
    expectVaultCode(() => keyless.decrypt('missing'), 'SECRET_KEY_REQUIRED');
    // Metadata listing works without any key.
    expect(keyless.list()).toEqual([
      { id: expect.any(String), name: 'db_password', kind: 'database',
        updatedAt: new Date(BASE_MS).toISOString(), revoked: false }
    ]);
  });

  it('revoked entries refuse decrypt', () => {
    const { db } = openTemp();
    const vault = createVault({ db, secretKey: SECRET, now: fixedNow });
    vault.set('db_password', 'database', 'hunter2');
    const revoked = vault.revoke('db_password');
    expect(revoked.revoked).toBe(true);
    expect(vault.list()[0].revoked).toBe(true);
    expectVaultCode(() => vault.decrypt('db_password'), 'REVOKED');
  });

  it('set-twice rotates: ciphertext differs, timestamp advances, revocation resets', () => {
    const { db } = openTemp();
    const vault = createVault({ db, secretKey: SECRET, now: fixedNow });
    const first = vault.set('db_password', 'database', 'old-password');
    const firstRow = db.prepare('SELECT ciphertext FROM vault_entries WHERE name = ?').get('db_password');

    vault.revoke('db_password');
    advance(1000);
    const second = vault.set('db_password', 'database', 'new-password');
    const secondRow = db.prepare('SELECT ciphertext FROM vault_entries WHERE name = ?').get('db_password');

    expect(second.id).toBe(first.id); // same row, rotated in place
    expect(secondRow.ciphertext).not.toBe(firstRow.ciphertext);
    expect(second.updatedAt).toBe(new Date(BASE_MS + 1000).toISOString());
    expect(second.revoked).toBe(false);
    expect(vault.decrypt('db_password')).toBe('new-password');
  });

  it('remove hard-deletes; subsequent ops report NOT_FOUND', () => {
    const { db } = openTemp();
    const vault = createVault({ db, secretKey: SECRET, now: fixedNow });
    vault.set('db_password', 'database', 'hunter2');
    vault.remove('db_password');
    expect(vault.list()).toHaveLength(0);
    expectVaultCode(() => vault.decrypt('db_password'), 'NOT_FOUND');
    expectVaultCode(() => vault.revoke('db_password'), 'NOT_FOUND');
    expectVaultCode(() => vault.remove('db_password'), 'NOT_FOUND');
  });
});

describe('vault validation', () => {
  it('rejects invalid names', () => {
    const { db } = openTemp();
    const vault = createVault({ db, secretKey: SECRET, now: fixedNow });
    for (const bad of ['', '_leading', '.leading', '-leading', 'has space', 'bad/name', 42, null, 'a'.repeat(65)]) {
      expectVaultCode(() => vault.set(bad, 'kind', 'value'), 'INVALID_NAME');
    }
    // Boundary: 64 chars is allowed.
    expect(vault.set('a'.repeat(64), 'kind', 'value').name).toBe('a'.repeat(64));
  });

  it('rejects invalid kinds', () => {
    const { db } = openTemp();
    const vault = createVault({ db, secretKey: SECRET, now: fixedNow });
    for (const bad of ['', 'x'.repeat(33), 42, null]) {
      expectVaultCode(() => vault.set('ok_name', bad, 'value'), 'INVALID_KIND');
    }
    expect(vault.set('ok_kind', 'x'.repeat(32), 'value').kind).toBe('x'.repeat(32));
  });

  it('rejects empty or oversized values', () => {
    const { db } = openTemp();
    const vault = createVault({ db, secretKey: SECRET, now: fixedNow });
    for (const bad of ['', 'v'.repeat(4097), 42, null]) {
      expectVaultCode(() => vault.set('ok_value', 'kind', bad), 'EMPTY_VALUE');
    }
    vault.set('ok_value', 'kind', 'v'.repeat(4096)); // boundary length is accepted
    expect(vault.decrypt('ok_value')).toBe('v'.repeat(4096));
  });
});

describe('vault listing hygiene', () => {
  it('lists sorted by name and never exposes plaintext or ciphertext', () => {
    const { db } = openTemp();
    const vault = createVault({ db, secretKey: SECRET, now: fixedNow });
    vault.set('zeta_key', 'key', 'sup3r-s3cret-value');
    vault.set('alpha_key', 'key', 'another-secret');
    vault.set('mid_key', 'key', 'third-secret');

    const listing = vault.list();
    expect(listing.map((entry) => entry.name)).toEqual(['alpha_key', 'mid_key', 'zeta_key']);

    const serialized = JSON.stringify(listing);
    expect(serialized).not.toContain('sup3r-s3cret-value');
    expect(serialized).not.toContain('another-secret');
    expect(serialized).not.toContain('third-secret');
    for (const row of db.prepare('SELECT ciphertext FROM vault_entries').all()) {
      expect(serialized).not.toContain(row.ciphertext);
    }
    expect(serialized).not.toContain('ciphertext');
    expect(serialized).not.toContain('"ct"');
  });
});
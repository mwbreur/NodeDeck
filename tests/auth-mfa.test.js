import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, runMigrations, getSchemaVersion, MIGRATIONS } from '../server/db';
import { createAuth, AuthError } from '../server/auth';

// Issue #94 regression: TOTP MFA for local accounts. Password-only login stays
// the default when no secret is enrolled; once enrolled, login fails closed
// (MFA_REQUIRED, no session row) until a valid TOTP code or an unused
// recovery code completes it. Re-enrolment invalidates old secrets and drops
// pending recovery codes; codes are stored hashed and consumed once.

const PASSWORD = 'correct-horse-battery-staple';
let dir;
let db;
let auth;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nodedeck-mfa-'));
  db = openDatabase(dir);
  runMigrations(db, MIGRATIONS);
  auth = createAuth({ db });
  auth.setupAdmin('admin', PASSWORD);
});

afterEach(() => {
  try { db.close(); } catch { /* file may already be closed */ }
  rmSync(dir, { recursive: true, force: true });
});

function sessionCount() {
  return db.prepare('SELECT COUNT(*) AS c FROM sessions').get().c;
}

// setupAdmin assigns its own id, so tests must look the account up.
function adminId() {
  return auth.listAccounts()[0].id;
}

function expectAuthError(fn, code) {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AuthError);
    expect(error.code).toBe(code);
    return error;
  }
  throw new Error('Expected AuthError ' + code + ' but nothing was thrown.');
}

describe('issue #94 — TOTP MFA for local accounts', () => {
  it('schema reaches version 13 with the recovery-code table', () => {
    expect(getSchemaVersion(db)).toBe(13);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    expect(tables).toContain('account_recovery_codes');
  });

  it('local login remains unchanged while no MFA is enrolled', () => {
    expect(auth.mfaEnabled(adminId())).toBe(false);
    const result = auth.login('admin', PASSWORD, '127.0.0.1');
    expect(typeof result.token).toBe('string');
    expect(result.account.username).toBe('admin');
    expect(sessionCount()).toBe(1);
  });

  it('enableTotp issues a base32 secret, otpauth URL and eight recovery codes', () => {
    const enrolled = auth.enableTotp(adminId());
    expect(enrolled.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(enrolled.otpauthUrl).toContain('otpauth://totp/NodeDeck:admin');
    expect(enrolled.otpauthUrl).toContain('secret=' + enrolled.secret);
    expect(enrolled.recoveryCodes).toHaveLength(8);
    expect(auth.mfaEnabled(adminId())).toBe(true);
  });

  it('recovery codes are stored hashed, never in plaintext', () => {
    const enrolled = auth.enableTotp(adminId());
    const rows = db.prepare('SELECT code_hash FROM account_recovery_codes WHERE account_id = ?').all(adminId());
    expect(rows).toHaveLength(8);
    for (const row of rows) {
      expect(row.code_hash).not.toContain(enrolled.recoveryCodes[0]);
      for (const code of enrolled.recoveryCodes) {
        expect(row.code_hash).not.toBe(code);
      }
    }
  });

  it('password-only login on an MFA account fails closed without a session', () => {
    auth.enableTotp(adminId());
    expectAuthError(() => auth.login('admin', PASSWORD, '127.0.0.1'), 'MFA_REQUIRED');
    expect(sessionCount()).toBe(0);
  });

  it('a valid TOTP code completes login and creates exactly one session', () => {
    const { secret } = auth.enableTotp(adminId());
    const code = auth.totpCode(secret, Date.now());
    const result = auth.login('admin', PASSWORD, '127.0.0.1', { totpCode: code });
    expect(typeof result.token).toBe('string');
    expect(sessionCount()).toBe(1);
  });

  it('clock skew within one step is accepted; two steps away is refused', () => {
    const { secret } = auth.enableTotp(adminId());
    const now = Date.now();
    const skewed = auth.totpCode(secret, now - 30000); // previous window: ±1 drift OK
    expect(auth.login('admin', PASSWORD, '127.0.0.1', { totpCode: skewed }).token).toBeTruthy();
    expectAuthError(
      () => auth.login('admin', PASSWORD, '127.0.0.1', { totpCode: auth.totpCode(secret, now + 90000) }),
      'MFA_REQUIRED'
    );
  });

  it('malformed codes are rejected without creating sessions', () => {
    auth.enableTotp(adminId());
    for (const bad of ['12345', 'abcdef', '', null]) {
      expectAuthError(() => auth.login('admin', PASSWORD, '127.0.0.1', { totpCode: bad }), 'MFA_REQUIRED');
    }
    expect(sessionCount()).toBe(0);
  });

  it('wrong password still fails before the MFA gate is reached', () => {
    const { secret } = auth.enableTotp(adminId());
    expectAuthError(
      () => auth.login('admin', 'wrong-password', '127.0.0.1', { totpCode: auth.totpCode(secret, Date.now()) }),
      'AUTH_FAILED'
    );
  });

  it('a recovery code completes login once and is then consumed', () => {
    const { recoveryCodes } = auth.enableTotp(adminId());
    const first = recoveryCodes[0];
    expect(auth.login('admin', PASSWORD, '127.0.0.1', { recoveryCode: first }).token).toBeTruthy();
    // Same code again: consumed row must not authenticate a second time.
    expectAuthError(
      () => auth.login('admin', PASSWORD, '127.0.0.1', { recoveryCode: first }),
      'MFA_REQUIRED'
    );
  });

  it('a valid TOTP never burns a recovery code as fallback', () => {
    const { secret, recoveryCodes } = auth.enableTotp(adminId());
    auth.login('admin', PASSWORD, '127.0.0.1', { totpCode: auth.totpCode(secret, Date.now()) });
    // The unused recovery code still works afterwards.
    expect(auth.login('admin', PASSWORD, '127.0.0.1', { recoveryCode: recoveryCodes[1] }).token).toBeTruthy();
  });

  it('re-enrolment replaces the secret and drops pending recovery codes', () => {
    const first = auth.enableTotp(adminId());
    auth.login('admin', PASSWORD, '127.0.0.1', { totpCode: auth.totpCode(first.secret, Date.now()) });
    const second = auth.enableTotp(adminId());
    expect(second.secret).not.toBe(first.secret);
    // Old secret's current code is refused...
    expectAuthError(
      () => auth.login('admin', PASSWORD, '127.0.0.1', { totpCode: auth.totpCode(first.secret, Date.now()) }),
      'MFA_REQUIRED'
    );
    // ...and its pending recovery codes were dropped at re-enrolment.
    expectAuthError(
      () => auth.login('admin', PASSWORD, '127.0.0.1', { recoveryCode: first.recoveryCodes[2] }),
      'MFA_REQUIRED'
    );
    // New credentials work.
    expect(auth.login('admin', PASSWORD, '127.0.0.1', { totpCode: auth.totpCode(second.secret, Date.now()) }).token).toBeTruthy();
  });

  it('redeemRecoveryCode is case-insensitive and rejects empty input', () => {
    const { recoveryCodes } = auth.enableTotp(adminId());
    expect(auth.redeemRecoveryCode(adminId(), '  ' + recoveryCodes[0].toLowerCase() + ' ')).toBe(true);
    expect(auth.redeemRecoveryCode(adminId(), '')).toBe(false);
    expect(auth.redeemRecoveryCode(adminId(), 'NOPE-NOPE')).toBe(false);
  });

  it('TOTP codes are deterministic per step and six digits wide', () => {
    const secret = auth.enableTotp(adminId()).secret;
    const ts = 1703356800000; // fixed epoch: stable counter
    expect(auth.totpCode(secret, ts)).toMatch(/^\d{6}$/);
    expect(auth.totpCode(secret, ts)).toBe(auth.totpCode(secret, ts + 29999));
    expect(auth.totpCode(secret, ts + 30000)).not.toBe(auth.totpCode(secret, ts));
  });
});

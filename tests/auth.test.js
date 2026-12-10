import { describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, runMigrations, MIGRATIONS } from '../server/db';
import { AuthError, createAuth } from '../server/auth';

const ADMIN_PASSWORD = 'correct horse battery staple';

// Each test gets an isolated data dir (like tests/runtime.test.js) plus a fake
// clock so session expiry and the brute-force window are deterministic.
async function withAuth(options = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'nodedeck-auth-'));
  const db = openDatabase(dataDir);
  runMigrations(db, MIGRATIONS);
  let clock = 1700000000000;
  const auth = createAuth({ db, now: () => clock, ...options });
  return {
    auth,
    db,
    advance(ms) { clock += ms; },
    async close() {
      db.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  };
}

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

describe('auth setup', () => {
  it('creates the first admin and refuses any later setup', async () => {
    const env = await withAuth();
    try {
      expect(env.auth.hasAccounts()).toBe(false);
      const admin = env.auth.setupAdmin('root', ADMIN_PASSWORD);
      expect(admin.role).toBe('admin');
      expect(typeof admin.id).toBe('string');
      expect(admin.username).toBe('root');
      expect(env.auth.hasAccounts()).toBe(true);
      try {
        env.auth.setupAdmin('second', ADMIN_PASSWORD);
        expect.unreachable('second setup should be refused');
      } catch (error) {
        expect(error).toBeInstanceOf(AuthError);
        expect(error.code).toBe('SETUP_CLOSED');
      }
    } finally {
      await env.close();
    }
  });

  it('rejects invalid usernames', async () => {
    const env = await withAuth();
    try {
      for (const username of ['', '-root', '.root', 'has space', 'x'.repeat(33), '9lives!']) {
        try {
          env.auth.setupAdmin(username, ADMIN_PASSWORD);
          expect.unreachable('username ' + JSON.stringify(username) + ' should be rejected');
        } catch (error) {
          expect(error).toBeInstanceOf(AuthError);
          expect(error.code).toBe('INVALID_USERNAME');
        }
      }
      expect(env.auth.hasAccounts()).toBe(false);
    } finally {
      await env.close();
    }
  });

  it('rejects weak passwords', async () => {
    const env = await withAuth();
    try {
      for (const password of ['short1', 'ninechars', 'x'.repeat(201)]) {
        try {
          env.auth.setupAdmin('root', password);
          expect.unreachable('password length ' + password.length + ' should be rejected');
        } catch (error) {
          expect(error).toBeInstanceOf(AuthError);
          expect(error.code).toBe('WEAK_PASSWORD');
        }
      }
      expect(env.auth.hasAccounts()).toBe(false);
    } finally {
      await env.close();
    }
  });
});

describe('auth login', () => {
  it('returns a token and role on success and stores only the hashed token', async () => {
    const env = await withAuth();
    try {
      env.auth.setupAdmin('root', ADMIN_PASSWORD);
      const result = env.auth.login('root', ADMIN_PASSWORD, '10.0.0.1');
      expect(result.token).toMatch(/^[0-9a-f]{64}$/);
      expect(result.account).toEqual({ id: expect.any(String), username: 'root', role: 'admin' });
      const stored = env.db.prepare('SELECT token_hash FROM sessions').all();
      expect(stored).toHaveLength(1);
      expect(stored[0].token_hash).toBe(sha256Hex(result.token));
      expect(stored[0].token_hash).not.toBe(result.token);
    } finally {
      await env.close();
    }
  });

  it('fails identically for wrong passwords and unknown users', async () => {
    const env = await withAuth();
    try {
      env.auth.setupAdmin('root', ADMIN_PASSWORD);
      let wrongPassword;
      let unknownUser;
      try {
        env.auth.login('root', 'wrong password here', '10.0.0.1');
        expect.unreachable('wrong password should fail');
      } catch (error) {
        wrongPassword = error;
      }
      try {
        env.auth.login('ghost', ADMIN_PASSWORD, '10.0.0.1');
        expect.unreachable('unknown user should fail');
      } catch (error) {
        unknownUser = error;
      }
      expect(wrongPassword).toBeInstanceOf(AuthError);
      expect(unknownUser).toBeInstanceOf(AuthError);
      expect(wrongPassword.code).toBe('AUTH_FAILED');
      expect(unknownUser.code).toBe('AUTH_FAILED');
      // Same shape: identical generic message, no hint about account existence.
      expect(unknownUser.message).toBe(wrongPassword.message);
    } finally {
      await env.close();
    }
  });

  it('locks out after maxLoginFailures and recovers once the window elapses', async () => {
    const env = await withAuth({ maxLoginFailures: 3, lockoutWindowMs: 600000 });
    try {
      env.auth.setupAdmin('root', ADMIN_PASSWORD);
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          env.auth.login('root', 'wrong password here', '10.0.0.1');
          expect.unreachable('attempt ' + attempt + ' should fail');
        } catch (error) {
          expect(error.code).toBe('AUTH_FAILED');
        }
      }
      // Even the correct password is now rate-limited until the window passes.
      try {
        env.auth.login('root', ADMIN_PASSWORD, '10.0.0.1');
        expect.unreachable('locked-out login should be rate limited');
      } catch (error) {
        expect(error).toBeInstanceOf(AuthError);
        expect(error.code).toBe('RATE_LIMITED');
      }
      // A different IP keeps its own counter.
      const otherIp = env.auth.login('root', ADMIN_PASSWORD, '10.0.0.2');
      expect(otherIp.token).toMatch(/^[0-9a-f]{64}$/);
      // Recovery: once the rolling window has elapsed, logins work again.
      env.advance(600001);
      const recovered = env.auth.login('root', ADMIN_PASSWORD, '10.0.0.1');
      expect(recovered.account.role).toBe('admin');
    } finally {
      await env.close();
    }
  });

  it('clears the failure counter on a successful login', async () => {
    const env = await withAuth({ maxLoginFailures: 3, lockoutWindowMs: 600000 });
    try {
      env.auth.setupAdmin('root', ADMIN_PASSWORD);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          env.auth.login('root', 'wrong password here', '10.0.0.1');
          expect.unreachable('attempt should fail');
        } catch (error) {
          expect(error.code).toBe('AUTH_FAILED');
        }
      }
      env.auth.login('root', ADMIN_PASSWORD, '10.0.0.1'); // success resets the counter
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          env.auth.login('root', 'wrong password here', '10.0.0.1');
          expect.unreachable('attempt ' + attempt + ' should fail');
        } catch (error) {
          expect(error.code).toBe('AUTH_FAILED');
        }
      }
      try {
        env.auth.login('root', ADMIN_PASSWORD, '10.0.0.1');
        expect.unreachable('third consecutive failure should trigger lockout');
      } catch (error) {
        expect(error.code).toBe('RATE_LIMITED');
      }
    } finally {
      await env.close();
    }
  });
});

describe('auth sessions', () => {
  it('resolves valid sessions, expires lazily, and honours logout', async () => {
    const env = await withAuth({ sessionTtlMs: 1000 });
    try {
      env.auth.setupAdmin('root', ADMIN_PASSWORD);
      const { token } = env.auth.login('root', ADMIN_PASSWORD, '10.0.0.1');

      const resolved = env.auth.resolveSession(token);
      expect(resolved.account).toEqual({ id: expect.any(String), username: 'root', role: 'admin' });
      expect(resolved.expiresAt).toBe(new Date(1700000000000 + 1000).toISOString());

      // Expired session: resolveSession returns null and deletes the row lazily.
      env.advance(1001);
      expect(env.auth.resolveSession(token)).toBeNull();
      expect(env.db.prepare('SELECT COUNT(*) AS count FROM sessions').get().count).toBe(0);

      // Logout invalidates a live session; unknown/expired tokens are no-ops.
      const second = env.auth.login('root', ADMIN_PASSWORD, '10.0.0.1');
      expect(env.auth.logout(second.token)).toBeUndefined();
      expect(env.auth.resolveSession(second.token)).toBeNull();
      expect(env.auth.logout(randomBytes(32).toString('hex'))).toBeUndefined();
      expect(env.auth.resolveSession(randomBytes(32).toString('hex'))).toBeNull();
    } finally {
      await env.close();
    }
  });

  it('purges expired sessions and reports how many were removed', async () => {
    const env = await withAuth({ sessionTtlMs: 500 });
    try {
      env.auth.setupAdmin('root', ADMIN_PASSWORD);
      env.auth.login('root', ADMIN_PASSWORD, '10.0.0.1');
      env.auth.login('root', ADMIN_PASSWORD, '10.0.0.2');
      expect(env.auth.purgeExpiredSessions()).toBe(0); // nothing expired yet
      env.advance(501);
      expect(env.auth.purgeExpiredSessions()).toBe(2);
      expect(env.db.prepare('SELECT COUNT(*) AS count FROM sessions').get().count).toBe(0);
      expect(env.auth.purgeExpiredSessions()).toBe(0); // idempotent
    } finally {
      await env.close();
    }
  });
});

describe('auth account listing', () => {
  it('lists accounts without exposing password hashes', async () => {
    const env = await withAuth();
    try {
      const admin = env.auth.setupAdmin('root', ADMIN_PASSWORD);
      const accounts = env.auth.listAccounts();
      expect(accounts).toHaveLength(1);
      expect(accounts[0]).toEqual({ id: admin.id, username: 'root', role: 'admin', createdAt: expect.any(String) });
      expect(accounts[0]).not.toHaveProperty('password_hash');
      expect(JSON.stringify(accounts)).not.toContain('scrypt$');
      const rawHash = env.db.prepare('SELECT password_hash FROM accounts').get().password_hash;
      expect(rawHash).toMatch(/^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
    } finally {
      await env.close();
    }
  });
});
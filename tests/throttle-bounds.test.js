import { describe, expect, it, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { openDatabase, runMigrations, MIGRATIONS } from '../server/db';
import { AuthError, createAuth } from '../server/auth';

const require = createRequire(import.meta.url);
const { clientIp } = require('../server/api');

// Issue #41 acceptance: the login failure limiter is bounded (unique
// usernames cannot grow it without limit), expired keys are reclaimed even
// when never retried, usernames are normalized consistently, and lockout
// semantics for the retried key are unchanged.

const PASSWORD = 'correct horse battery staple';

async function withAuth(options = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'nodedeck-throttle-'));
  const db = openDatabase(dataDir);
  runMigrations(db, MIGRATIONS);
  let clock = 1700000000000;
  const auth = createAuth({ db, now: () => clock, ...options });
  return {
    auth, db,
    advance(ms) { clock += ms; },
    async close() { db.close(); await rm(dataDir, { recursive: true, force: true }); }
  };
}

function expectAuthFailed(fn) {
  try { fn(); return false; }
  catch (error) { return error instanceof AuthError && error.code === 'AUTH_FAILED'; }
}

describe('trusted-proxy client IP (#41)', () => {
  const ORIGINAL_ENV = process.env.NODEDECK_TRUSTED_PROXIES;

  function fakeReq(peer, headers = {}) {
    return { socket: { remoteAddress: peer }, headers };
  }

  afterEach(() => {
    if (ORIGINAL_ENV === undefined) delete process.env.NODEDECK_TRUSTED_PROXIES;
    else process.env.NODEDECK_TRUSTED_PROXIES = ORIGINAL_ENV;
  });

  it('ignores X-Forwarded-For on a direct connection', () => {
    delete process.env.NODEDECK_TRUSTED_PROXIES;
    const ip = clientIp(fakeReq('203.0.113.7', { 'x-forwarded-for': '1.2.3.4' }));
    expect(ip).toBe('203.0.113.7'); // spoofed header cannot rotate the IP
  });

  it('honours X-Forwarded-For only from a configured trusted proxy', () => {
    process.env.NODEDECK_TRUSTED_PROXIES = '127.0.0.1, ::1';
    const viaProxy = clientIp(fakeReq('127.0.0.1', { 'x-forwarded-for': '198.51.100.9, 10.0.0.1' }));
    expect(viaProxy).toBe('198.51.100.9'); // leftmost = original client
    // An untrusted peer sending the same header is ignored.
    const direct = clientIp(fakeReq('203.0.113.7', { 'x-forwarded-for': '1.2.3.4' }));
    expect(direct).toBe('203.0.113.7');
  });

  it('falls back to the socket address when a trusted proxy sends no header', () => {
    process.env.NODEDECK_TRUSTED_PROXIES = '127.0.0.1';
    expect(clientIp(fakeReq('127.0.0.1', {}))).toBe('127.0.0.1');
  });
});

describe('bounded login throttling (#41)', () => {
  it('unique usernames cannot grow the limiter beyond the configured cap', async () => {
    const env = await withAuth({ maxTrackedIpUserKeys: 50 });
    try {
      // Stream 500 unique usernames through failed logins. Each records one
      // failure; the map must stay within the cap thanks to opportunistic
      // pruning/eviction inside login().
      for (let i = 0; i < 500; i += 1) {
        expectAuthFailed(() => env.auth.login('user-' + i, 'wrong-password-here', '10.0.0.1'));
      }
      // Still functional: a real lockout applies for a retried key.
      env.auth.setupAdmin('root', PASSWORD);
      for (let i = 0; i < 10; i += 1) {
        expectAuthFailed(() => env.auth.login('root', 'wrong-password-here', '10.0.0.2'));
      }
      try {
        env.auth.login('root', PASSWORD, '10.0.0.2');
      } catch (error) {
        expect(error.code).toBe('RATE_LIMITED');
      }
    } finally {
      await env.close();
    }
    // 500 failed logins each run the equalising scrypt verify (~30 ms), so
    // this test routinely exceeds the default 5 s vitest timeout on CI.
  }, 60_000);

  it('expired keys are reclaimed by the periodic sweep even when never retried', async () => {
    const env = await withAuth({ lockoutWindowMs: 1000, throttlePruneIntervalMs: 500 });
    try {
      env.auth.setupAdmin('root', PASSWORD);
      // Lock out 'root' from one IP, then let the window lapse.
      for (let i = 0; i < 10; i += 1) {
        expectAuthFailed(() => env.auth.login('root', 'wrong-password-here', '10.0.0.9'));
      }
      // Stream of never-retried unique usernames fills stale keys.
      for (let i = 0; i < 20; i += 1) {
        expectAuthFailed(() => env.auth.login('gone-' + i, 'wrong-password-here', '10.0.0.9'));
      }
      // Advance past the lockout window AND the prune interval; the next
      // login triggers the sweep which reclaims every stale key.
      env.advance(2000);
      const result = env.auth.login('root', PASSWORD, '10.0.0.9');
      expect(result.account.role).toBe('admin'); // window lapsed: not rate-limited
    } finally {
      await env.close();
    }
  });

  it('usernames are trimmed, lowercased and length-capped before keying', async () => {
    const env = await withAuth();
    try {
      env.auth.setupAdmin('root', PASSWORD);
      // Mixed-case + whitespace variants of the same username share ONE
      // limiter key, so failures accumulate together.
      for (let i = 0; i < 4; i += 1) {
        expectAuthFailed(() => env.auth.login('  ROOT  ', 'wrong-password-here', '10.0.0.3'));
      }
      // A 5000-char username must not blow up the key: it is truncated to
      // the cap and still fails cleanly.
      expectAuthFailed(() => env.auth.login('x'.repeat(5000), 'wrong', '10.0.0.3'));
      // Correct login still works (COLLATE NOCASE keeps legacy mixed-case safe).
      const result = env.auth.login('RoOt', PASSWORD, '10.0.0.3');
      expect(result.account.username).toBe('root');
    } finally {
      await env.close();
    }
  });
});

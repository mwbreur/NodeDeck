'use strict';

// Accounts, sessions, roles and brute-force control for NodeDeck (issue #16).
// Passwords are scrypt-hashed with node:crypto and stored as
// 'scrypt$<saltHex>$<hashHex>'; sessions are opaque random tokens whose
// SHA-256 digest is stored — the raw token never touches the database.
// Brute-force protection is an in-memory rolling window keyed by ip|username.

const crypto = require('node:crypto');

const USERNAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/;
const PASSWORD_MIN_LENGTH = 10;
const PASSWORD_MAX_LENGTH = 200;
const SCRYPT_KEY_LENGTH = 64;
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 };
const DEFAULT_SESSION_TTL_MS = 43200000; // 12 hours
const DEFAULT_MAX_LOGIN_FAILURES = 10;
const DEFAULT_LOCKOUT_WINDOW_MS = 900000; // 15 minutes
// Issue #41: bound the in-memory failure map. A stream of attempts using
// distinct usernames/IPs used to grow it without limit because entries were
// only pruned when their exact key was retried. MAX_TRACKED_IP_USER_KEYS caps
// the map size (oldest keys evicted first) and pruneIntervalMs bounds how
// often a full expiry sweep runs, so stale keys are reclaimed even when
// never retried.
const DEFAULT_MAX_TRACKED_IP_USER_KEYS = 10_000;
const DEFAULT_THROTTLE_PRUNE_INTERVAL_MS = 60_000;
// Usernames longer than this can never match an account (USERNAME_PATTERN
// caps at 32), so they are normalized/truncated before hitting the limiter.
const LOGIN_USERNAME_MAX_CHARS = 64;

class AuthError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'AuthError';
    this.code = code;
  }
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(password, salt, SCRYPT_KEY_LENGTH, SCRYPT_PARAMS);
  return 'scrypt$' + salt.toString('hex') + '$' + derived.toString('hex');
}

function verifyPassword(password, storedHash) {
  const parts = String(storedHash).split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const salt = Buffer.from(parts[1], 'hex');
  const expected = Buffer.from(parts[2], 'hex');
  if (expected.length === 0) return false;
  const derived = crypto.scryptSync(password, salt, expected.length, SCRYPT_PARAMS);
  return crypto.timingSafeEqual(derived, expected);
}

// Precomputed dummy hash so unknown-user logins perform the same scrypt work
// as known-user ones — timing must not reveal whether an account exists.
const DUMMY_HASH = hashPassword(crypto.randomBytes(32).toString('hex'));

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

// --- TOTP helpers (issue #94, RFC 6238/4226 — zero dependencies) ---
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const TOTP_STEP_MS = 30000;
const TOTP_DIGITS = 6;

function base32Encode(buffer) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(text) {
  const clean = String(text).toUpperCase().replace(/=+$/, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx < 0) throw new AuthError('MFA_INVALID', 'TOTP secret is not valid base32.');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

// RFC 6238: HMAC-SHA1 over the 8-byte big-endian counter, dynamic truncation.
function totpCode(secretBase32, timestampMs) {
  const counter = Math.floor(timestampMs / TOTP_STEP_MS);
  const buf = Buffer.alloc(8);
  let remaining = counter;
  for (let i = 7; i >= 0; i--) {
    buf[i] = remaining & 255;
    remaining = Math.floor(remaining / 256);
  }
  const hmac = crypto.createHmac('sha1', base32Decode(secretBase32)).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary = ((hmac[offset] & 0x7f) << 24) | ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) | (hmac[offset + 3] & 0xff);
  return String(binary % (10 ** TOTP_DIGITS)).padStart(TOTP_DIGITS, '0');
}

// Accepts the current step plus a ±window drift allowance for clock skew.
function verifyTotpCode(secretBase32, code, timestampMs, windowSteps = 1) {
  const normalized = String(code || '').trim();
  if (!/^\d{6}$/.test(normalized)) return false;
  const counter = Math.floor(timestampMs / TOTP_STEP_MS);
  for (let drift = -windowSteps; drift <= windowSteps; drift++) {
    const candidate = totpCode(secretBase32, (counter + drift) * TOTP_STEP_MS);
    if (candidate.length === normalized.length &&
      crypto.timingSafeEqual(Buffer.from(candidate), Buffer.from(normalized))) {
      return true;
    }
  }
  return false;
}

function createAuth(deps) {
  const {
    db,
    sessionTtlMs = DEFAULT_SESSION_TTL_MS,
    maxLoginFailures = DEFAULT_MAX_LOGIN_FAILURES,
    lockoutWindowMs = DEFAULT_LOCKOUT_WINDOW_MS,
    maxTrackedIpUserKeys = DEFAULT_MAX_TRACKED_IP_USER_KEYS,
    throttlePruneIntervalMs = DEFAULT_THROTTLE_PRUNE_INTERVAL_MS,
    now = () => Date.now()
  } = deps;

  // Keyed 'ip|lowercased-username' -> array of failure timestamps inside the
  // rolling lockout window.
  const loginFailures = new Map();
  let lastThrottlePruneMs = 0;

  // Issue #41: global expiry sweep. Runs at most once per prune interval OR
  // opportunistically when the map grows past its cap, so keys that are never
  // retried still get reclaimed. When still over cap after pruning, the
  // oldest-inserted keys are evicted (Map preserves insertion order).
  function pruneThrottleState(timestamp) {
    if (timestamp - lastThrottlePruneMs < throttlePruneIntervalMs && loginFailures.size <= maxTrackedIpUserKeys) {
      return;
    }
    lastThrottlePruneMs = timestamp;
    for (const [key, entries] of loginFailures) {
      const fresh = entries.filter((at) => timestamp - at < lockoutWindowMs);
      if (fresh.length === 0) loginFailures.delete(key);
      else if (fresh.length !== entries.length) loginFailures.set(key, fresh);
    }
    let excess = loginFailures.size - maxTrackedIpUserKeys;
    if (excess > 0) {
      for (const key of loginFailures.keys()) {
        if (excess <= 0) break;
        loginFailures.delete(key);
        excess -= 1;
      }
    }
  }

  function isoTime(ms) {
    return new Date(ms).toISOString();
  }

  function hasAccounts() {
    const row = db.prepare('SELECT COUNT(*) AS count FROM accounts').get();
    return row.count > 0;
  }

  function setupAdmin(username, password) {
    if (hasAccounts()) {
      throw new AuthError('SETUP_CLOSED', 'Setup is closed because accounts already exist.');
    }
    if (typeof username !== 'string' || !USERNAME_PATTERN.test(username)) {
      throw new AuthError('INVALID_USERNAME',
        'Username must start with a letter or digit and then use [a-zA-Z0-9._-], up to 32 characters.');
    }
    if (typeof password !== 'string' || password.length < PASSWORD_MIN_LENGTH || password.length > PASSWORD_MAX_LENGTH) {
      throw new AuthError('WEAK_PASSWORD', 'Password must be between 10 and 200 characters.');
    }
    const id = crypto.randomUUID();
    db.prepare('INSERT INTO accounts (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, username, hashPassword(password), 'admin', isoTime(now()));
    return { id, username, role: 'admin' };
  }

  function recordFailure(key, timestamp) {
    const entries = loginFailures.get(key) || [];
    entries.push(timestamp);
    loginFailures.set(key, entries);
  }

  // Failures strictly inside the rolling window; stale entries are pruned.
  function recentFailures(key, timestamp) {
    const entries = loginFailures.get(key) || [];
    const fresh = entries.filter((at) => timestamp - at < lockoutWindowMs);
    if (fresh.length === 0) loginFailures.delete(key);
    else loginFailures.set(key, fresh);
    return fresh;
  }

  // Issue #41: normalize the username once — trim, lowercase and cap length —
  // so attacker-supplied mega-usernames cannot inflate limiter keys, and use
  // the same normalized value for the account lookup (accounts are stored
  // lowercased-by-convention via USERNAME_PATTERN validation at setup).
  function normalizeLoginUsername(username) {
    return String(username == null ? '' : username).trim().toLowerCase().slice(0, LOGIN_USERNAME_MAX_CHARS);
  }

  // Issue #94: opts carries the optional second factor. When the account has
  // a TOTP secret enrolled, login fails closed with MFA_REQUIRED unless a
  // valid TOTP code or an unused recovery code is supplied — no session row
  // is created on that path.
  function login(username, password, ip = 'unknown', opts = {}) {
    const timestamp = now();
    const normalizedUsername = normalizeLoginUsername(username);
    const key = String(ip) + '|' + normalizedUsername;
    pruneThrottleState(timestamp);
    if (recentFailures(key, timestamp).length >= maxLoginFailures) {
      throw new AuthError('RATE_LIMITED', 'Too many failed login attempts; try again later.');
    }
    // COLLATE NOCASE keeps logins working for pre-existing mixed-case
    // accounts while the limiter key stays consistently normalized (issue #41).
    const account = db.prepare(
      'SELECT id, username, password_hash, role, totp_secret FROM accounts WHERE username = ? COLLATE NOCASE'
    ).get(normalizedUsername);
    if (!account) {
      // Equalise timing: run a dummy scrypt verify for unknown users.
      verifyPassword(String(password), DUMMY_HASH);
      recordFailure(key, timestamp);
      throw new AuthError('AUTH_FAILED', 'Invalid username or password.');
    }
    if (!verifyPassword(String(password), account.password_hash)) {
      recordFailure(key, timestamp);
      throw new AuthError('AUTH_FAILED', 'Invalid username or password.');
    }
    // MFA gate: only reached after the password verified. Recovery codes are
    // consumed solely when the TOTP attempt fails, so a valid code never
    // burns a fallback; failures feed the same throttle as bad passwords.
    if (account.totp_secret) {
      const totpOk = verifyTotpCode(account.totp_secret, opts.totpCode, now());
      const recoveryOk = !totpOk && String(opts.recoveryCode || '').trim() !== ''
        ? redeemRecoveryCode(account.id, opts.recoveryCode)
        : false;
      if (!totpOk && !recoveryOk) {
        recordFailure(key, timestamp);
        throw new AuthError('MFA_REQUIRED', 'A valid TOTP code or recovery code is required.');
      }
    }
    loginFailures.delete(key);
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = timestamp + sessionTtlMs;
    db.prepare('INSERT INTO sessions (token_hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .run(sha256Hex(token), account.id, isoTime(timestamp), isoTime(expiresAt));
    return { token, account: { id: account.id, username: account.username, role: account.role } };
  }

  function logout(token) {
    if (typeof token !== 'string' || token.length === 0) return undefined;
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256Hex(token));
    return undefined;
  }

  function resolveSession(token) {
    if (typeof token !== 'string' || token.length === 0) return null;
    const row = db.prepare(
      'SELECT s.token_hash, s.expires_at, a.id, a.username, a.role ' +
      'FROM sessions s JOIN accounts a ON a.id = s.account_id WHERE s.token_hash = ?'
    ).get(sha256Hex(token));
    if (!row) return null;
    if (row.expires_at <= isoTime(now())) {
      // Lazily delete expired rows encountered during resolution.
      db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(row.token_hash);
      return null;
    }
    return { account: { id: row.id, username: row.username, role: row.role }, expiresAt: row.expires_at };
  }

  function listAccounts() {
    return db.prepare('SELECT id, username, role, created_at AS createdAt FROM accounts ORDER BY created_at, id')
      .all()
      .map((row) => ({ id: row.id, username: row.username, role: row.role, createdAt: row.createdAt }));
  }

  function purgeExpiredSessions() {
    const result = db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(isoTime(now()));
    return Number(result.changes);
  }

  // Issue #94: enrol/verify local-account MFA. enableTotp issues a fresh
  // base32 secret, drops pending recovery codes (re-enrolment) and returns
  // the secret plus eight one-time recovery codes exactly once; only their
  // hashes are stored.
  function enableTotp(accountId) {
    const account = db.prepare('SELECT id, username FROM accounts WHERE id = ?').get(accountId);
    if (!account) throw new AuthError('NOT_FOUND', 'Account not found.');
    const secret = base32Encode(crypto.randomBytes(20));
    db.prepare('DELETE FROM account_recovery_codes WHERE account_id = ? AND used_at IS NULL').run(accountId);
    const codes = [];
    for (let i = 0; i < 8; i++) {
      const code = crypto.randomBytes(6).toString('base64url').toUpperCase();
      codes.push(code);
      db.prepare('INSERT INTO account_recovery_codes (account_id, code_hash) VALUES (?, ?)')
        .run(accountId, sha256Hex(code));
    }
    db.prepare('UPDATE accounts SET totp_secret = ? WHERE id = ?').run(secret, accountId);
    const otpauthUrl = 'otpauth://totp/NodeDeck:' + encodeURIComponent(account.username) +
      '?secret=' + secret + '&issuer=NodeDeck&algorithm=SHA1&digits=6&period=30';
    return { secret, otpauthUrl, recoveryCodes: codes };
  }

  function redeemRecoveryCode(accountId, code) {
    const normalized = String(code || '').trim().toUpperCase();
    if (!normalized) return false;
    const row = db.prepare(
      'SELECT id FROM account_recovery_codes WHERE account_id = ? AND code_hash = ? AND used_at IS NULL'
    ).get(accountId, sha256Hex(normalized));
    if (!row) return false;
    db.prepare('UPDATE account_recovery_codes SET used_at = ? WHERE id = ?').run(isoTime(now()), row.id);
    return true;
  }

  function mfaEnabled(accountId) {
    const row = db.prepare('SELECT totp_secret FROM accounts WHERE id = ?').get(accountId);
    return Boolean(row && row.totp_secret);
  }

  // Issue #42: run fn inside one SQLite transaction so a companion audit
  // Issue #42: run fn inside one SQLite transaction so a companion audit
  // insert can share the mutation's fate — an audit failure rolls the account
  // or session creation back instead of leaving half-committed state. The
  // caller commits by returning; a throw rolls back and propagates.
  function withTransaction(fn) {
    db.exec('BEGIN');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* best-effort rollback */ }
      throw error;
    }
  }

  return {
    hasAccounts, setupAdmin, login, logout, resolveSession, listAccounts, purgeExpiredSessions,
    withTransaction, enableTotp, mfaEnabled, redeemRecoveryCode, totpCode
  };
}

module.exports = { AuthError, createAuth };
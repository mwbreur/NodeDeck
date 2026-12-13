import { describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, runMigrations, MIGRATIONS } from '../server/db';
import { AuthError, createAuth } from '../server/auth';

// Issue #42 acceptance: first-run setup and login are atomic with their
// audit writes. A simulated audit failure rolls the account/session back so
// setup can be retried and no orphaned session row is left behind; successful
// paths commit both records; expired sessions are purged by the bounded
// cleanup path.

const PASSWORD = 'correct horse battery staple';

async function withAuth(auditImpl) {
  const dataDir = await mkdtemp(join(tmpdir(), 'nodedeck-atomic-'));
  const db = openDatabase(dataDir);
  runMigrations(db, MIGRATIONS);
  let clock = 1700000000000;
  const auth = createAuth({ db, now: () => clock });
  const audit = auditImpl || { record: () => ({ id: 1 }) };
  return {
    auth, db, audit,
    advance(ms) { clock += ms; },
    async close() { db.close(); await rm(dataDir, { recursive: true, force: true }); }
  };
}

const sessionRows = (db) => Number(db.prepare('SELECT COUNT(*) AS t FROM sessions').get().t);
const accountRows = (db) => Number(db.prepare('SELECT COUNT(*) AS t FROM accounts').get().t);

describe('atomic setup/login with audit (#42)', () => {
  it('commits the admin account and its audit record together', async () => {
    const recorded = [];
    const env = await withAuth({ record: (entry) => { recorded.push(entry); return { id: recorded.length }; } });
    try {
      env.auth.withTransaction(() => {
        const created = env.auth.setupAdmin('root', PASSWORD);
        env.audit.record({ actor: created.username, action: 'setup.admin', target: created.id });
      });
      expect(accountRows(env.db)).toBe(1);
      expect(recorded).toHaveLength(1);
    } finally { await env.close(); }
  });

  it('an audit failure rolls back first-run account creation so setup can retry', async () => {
    let failAudit = true;
    const env = await withAuth({ record: () => { if (failAudit) throw new Error('disk full'); return { id: 1 }; } });
    try {
      expect(() => env.auth.withTransaction(() => {
        const created = env.auth.setupAdmin('root', PASSWORD);
        env.audit.record({ actor: created.username, action: 'setup.admin', target: created.id });
      })).toThrow('disk full');
      // Rollback: no account row, setup is still open.
      expect(accountRows(env.db)).toBe(0);
      expect(env.auth.hasAccounts()).toBe(false);
      // Retry after the audit writer recovers succeeds cleanly.
      failAudit = false;
      env.auth.withTransaction(() => {
        const created = env.auth.setupAdmin('root', PASSWORD);
        env.audit.record({ actor: created.username, action: 'setup.admin', target: created.id });
      });
      expect(accountRows(env.db)).toBe(1);
    } finally { await env.close(); }
  });

  it('an audit failure rolls back session creation with no orphaned row', async () => {
    let failAudit = true;
    const env = await withAuth({ record: () => { if (failAudit) throw new Error('disk full'); return { id: 1 }; } });
    try {
      env.auth.setupAdmin('root', PASSWORD);
      expect(() => env.auth.withTransaction(() => {
        const result = env.auth.login('root', PASSWORD, '10.0.0.1');
        env.audit.record({ actor: 'root', action: 'login.success', target: result.account.id });
      })).toThrow('disk full');
      expect(sessionRows(env.db)).toBe(0); // no orphaned session row
      // Retry succeeds and leaves exactly one session.
      failAudit = false;
      env.auth.withTransaction(() => {
        const result = env.auth.login('root', PASSWORD, '10.0.0.1');
        env.audit.record({ actor: 'root', action: 'login.success', target: result.account.id });
      });
      expect(sessionRows(env.db)).toBe(1);
    } finally { await env.close(); }
  });

  it('the periodic cleanup path purges only expired sessions', async () => {
    const env = await withAuth();
    try {
      env.auth.setupAdmin('root', PASSWORD);
      const first = env.auth.login('root', PASSWORD, '10.0.0.1');
      env.advance(43200000 + 1000); // past the 12 h TTL
      const second = env.auth.login('root', PASSWORD, '10.0.0.2');
      expect(env.auth.purgeExpiredSessions()).toBe(1);
      expect(sessionRows(env.db)).toBe(1);
      const resolved = env.auth.resolveSession(second.token);
      expect(resolved && resolved.account.username).toBe('root');
      expect(() => env.auth.resolveSession(first.token)).not.toThrow();
      expect(env.auth.resolveSession(first.token)).toBeNull(); // lazily deleted
    } finally { await env.close(); }
  });
});

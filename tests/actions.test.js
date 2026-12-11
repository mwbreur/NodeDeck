import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, runMigrations, MIGRATIONS } from '../server/db';
import { createAudit } from '../server/audit';
import { createActionRegistry, ActionError } from '../server/actions';

// Issue #19 acceptance: server-side role enforcement, destructive-action
// confirmation tokens (single use, TTL), audit records on success AND denial,
// and metadata exposure without secrets.
// Issue #27 acceptance: confirmations bound to exact parameters + actor,
// atomic single-use consumption, explicit safe errors, redacted audit summaries.

const BASE_MS = 1_700_000_000_000;

const cleanup = [];
afterEach(() => {
  while (cleanup.length) {
    const { db, dir } = cleanup.pop();
    try { db.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

const ADMIN = { username: 'root', role: 'admin' };
const OPERATOR = { username: 'ops', role: 'operator' };
const VIEWER = { username: 'lee', role: 'viewer' };

function withActions(handlerOverrides = {}, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'nodedeck-actions-'));
  const db = openDatabase(dir);
  runMigrations(db, MIGRATIONS);
  let clock = BASE_MS;
  const audit = 'audit' in overrides ? overrides.audit : createAudit({ db, now: () => clock });
  const handlers = {
    'probe.now': async (params, account) => ({ probed: true, by: account.username, params }),
    'rules.evaluate': async () => ({ evaluated: true }),
    'topology.purge_discovered': async () => ({ purged: 2 }),
    'vault.revoke': async (params) => ({ revoked: params.name }),
    ...handlerOverrides
  };
  const registry = createActionRegistry({ audit, handlers, now: () => clock });
  cleanup.push({ db, dir });
  return { db, registry, advance: (ms) => { clock += ms; } };
}

function auditRows(db) {
  return db.prepare('SELECT actor, action, target, detail, ip FROM audit_log ORDER BY id').all();
}

describe('declared action metadata', () => {
  it('lists built-in actions with capability, roles and destructive flag', () => {
    const env = withActions();
    const listed = env.registry.list();
    const probe = listed.find((a) => a.id === 'probe.now');
    const evaluate = listed.find((a) => a.id === 'rules.evaluate');
    const purge = listed.find((a) => a.id === 'topology.purge_discovered');
    expect(probe).toMatchObject({ capability: 'monitoring', roles: ['admin', 'operator'], destructive: false });
    expect(evaluate).toMatchObject({ capability: 'automation', roles: ['admin', 'operator'], destructive: false });
    expect(purge).toMatchObject({ capability: 'topology', roles: ['admin'], destructive: true });
  });

  it('never exposes secrets or handler internals in list()/get()', () => {
    const env = withActions();
    const serialized = JSON.stringify(env.registry.list());
    expect(serialized).not.toMatch(/password|ciphertext|secret/i);
    for (const entry of env.registry.list()) {
      expect(Object.keys(entry)).toEqual(['id', 'capability', 'roles', 'destructive', 'description']);
    }
    expect(env.registry.get('probe.now')).toMatchObject({ destructive: false });
    expect(env.registry.get('does.not.exist')).toBeNull();
  });
});

describe('role enforcement', () => {
  it('denies a viewer operator-level actions with PERMISSION_DENIED 403', async () => {
    const env = withActions();
    await expect(env.registry.execute(VIEWER, 'probe.now', {}))
      .rejects.toMatchObject({ name: 'ActionError', code: 'PERMISSION_DENIED', status: 403 });
    const rows = auditRows(env.db);
    expect(rows).toHaveLength(1);
    expect(rows[0].action).toBe('action.probe.now');
    expect(rows[0].actor).toBe('lee');
    expect(JSON.parse(rows[0].detail)).toMatchObject({ outcome: 'denied', reason: 'PERMISSION_DENIED' });
  });

  it('denies prepare() for a role outside the allowed set', () => {
    const env = withActions();
    try {
      env.registry.prepare(VIEWER, 'topology.purge_discovered', {});
      expect.unreachable('viewer prepare should be refused');
    } catch (error) {
      expect(error).toBeInstanceOf(ActionError);
      expect(error.code).toBe('PERMISSION_DENIED');
      expect(error.status).toBe(403);
    }
    expect(auditRows(env.db)[0].detail).toContain('PERMISSION_DENIED');
  });

  it('allows an operator to run non-admin-gated actions', async () => {
    const env = withActions();
    const result = await env.registry.execute(OPERATOR, 'probe.now', { round: 1 });
    expect(result).toMatchObject({ probed: true, by: 'ops' });
    expect(auditRows(env.db)[0].detail).toContain('"outcome":"ok"');
  });

  it('denies admin-only actions to operators', async () => {
    const env = withActions();
    await expect(env.registry.execute(OPERATOR, 'topology.purge_discovered', {}, null))
      .rejects.toMatchObject({ code: 'PERMISSION_DENIED', status: 403 });
  });
});

describe('destructive confirmation flow', () => {
  it('prepare mints a token and execute consumes it successfully', async () => {
    const env = withActions();
    const prepared = env.registry.prepare(ADMIN, 'topology.purge_discovered', {}, { ip: '203.0.113.5' });
    expect(prepared.requiresConfirmation).toBe(true);
    expect(prepared.token).toMatch(/^[0-9a-f]{64}$/);
    expect(Date.parse(prepared.expiresAt)).toBe(BASE_MS + 120000);

    const result = await env.registry.execute(ADMIN, 'topology.purge_discovered', {}, prepared.token, { ip: '203.0.113.5' });
    expect(result).toEqual({ purged: 2 });
    const rows = auditRows(env.db);
    // Issue #28: prepare() records its own event class before execute().
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      actor: 'root',
      action: 'action.topology.purge_discovered',
      target: 'topology.purge_discovered',
      ip: '203.0.113.5'
    });
    expect(JSON.parse(rows[0].detail)).toMatchObject({
      outcome: 'confirmation_required',
      destructive: true,
      requiresConfirmation: true
    });
    expect(JSON.parse(rows[1].detail)).toMatchObject({ outcome: 'ok', destructive: true });
  });

  it('refuses a missing token with CONFIRMATION_REQUIRED 409', async () => {
    const env = withActions();
    await expect(env.registry.execute(ADMIN, 'topology.purge_discovered', {}, null))
      .rejects.toMatchObject({ code: 'CONFIRMATION_REQUIRED', status: 409 });
    expect(auditRows(env.db)[0].detail).toContain('CONFIRMATION_REQUIRED');
  });

  it('refuses a reused (already consumed) token', async () => {
    const env = withActions();
    const prepared = env.registry.prepare(ADMIN, 'topology.purge_discovered', {});
    await env.registry.execute(ADMIN, 'topology.purge_discovered', {}, prepared.token);
    await expect(env.registry.execute(ADMIN, 'topology.purge_discovered', {}, prepared.token))
      .rejects.toMatchObject({ code: 'CONFIRMATION_USED', status: 409 });
  });

  it('refuses an expired token', async () => {
    const env = withActions();
    const prepared = env.registry.prepare(ADMIN, 'topology.purge_discovered', {});
    env.advance(120001);
    await expect(env.registry.execute(ADMIN, 'topology.purge_discovered', {}, prepared.token))
      .rejects.toMatchObject({ code: 'CONFIRMATION_EXPIRED', status: 409 });
  });

  it('non-destructive prepare requires no confirmation', async () => {
    const env = withActions();
    const prepared = env.registry.prepare(ADMIN, 'probe.now', {});
    expect(prepared.requiresConfirmation).toBe(false);
    expect(prepared.token).toBeNull();
    const result = await env.registry.execute(ADMIN, 'probe.now', {});
    expect(result).toMatchObject({ probed: true });
  });
});

describe('unknown actions and handler failures', () => {
  it('execute and prepare on an unknown action give NOT_FOUND 404', async () => {
    const env = withActions();
    await expect(env.registry.execute(ADMIN, 'no.such.action', {}))
      .rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
    try {
      env.registry.prepare(ADMIN, 'no.such.action', {});
      expect.unreachable('prepare of unknown action should be refused');
    } catch (error) {
      expect(error).toBeInstanceOf(ActionError);
      expect(error.code).toBe('NOT_FOUND');
      expect(error.status).toBe(404);
    }
  });

  it('audits handler errors and rethrows', async () => {
    const env = withActions({
      'probe.now': async () => { throw new Error('probe backend unavailable'); }
    });
    await expect(env.registry.execute(ADMIN, 'probe.now', {}))
      .rejects.toThrow('probe backend unavailable');
    const detail = JSON.parse(auditRows(env.db)[0].detail);
    expect(detail).toMatchObject({ outcome: 'error', reason: 'probe backend unavailable' });
  });
});

describe('issue #27: confirmations bound to exact parameters and actor', () => {
  it('rejects altered parameters after confirmation (digest mismatch)', async () => {
    let executions = 0;
    const env = withActions({
      'vault.revoke': async (params) => { executions += 1; return { revoked: params.name }; }
    });
    const prepared = env.registry.prepare(ADMIN, 'vault.revoke', { name: 'prod-key' });
    expect(prepared.paramsDigest).toMatch(/^[0-9a-f]{64}$/);
    await expect(env.registry.execute(ADMIN, 'vault.revoke', { name: 'dev-key' }, prepared.token))
      .rejects.toMatchObject({ code: 'CONFIRMATION_PARAM_MISMATCH', status: 409 });
    expect(executions).toBe(0);
    const rows = auditRows(env.db);
    expect(rows).toHaveLength(2);
    expect(JSON.parse(rows[0].detail)).toMatchObject({ outcome: 'confirmation_required' });
    const detail = JSON.parse(rows[rows.length - 1].detail);
    expect(detail).toMatchObject({ outcome: 'denied', reason: 'CONFIRMATION_PARAM_MISMATCH' });
  });

  it('accepts the same payload with reordered keys (canonicalization)', async () => {
    const env = withActions();
    const prepared = env.registry.prepare(ADMIN, 'vault.revoke', { name: 'k', tier: 'high' });
    const result = await env.registry.execute(ADMIN, 'vault.revoke', { tier: 'high', name: 'k' }, prepared.token);
    expect(result).toEqual({ revoked: 'k' });
  });

  it('rejects a confirmation used by a different account', async () => {
    let executions = 0;
    const env = withActions({
      'topology.purge_discovered': async () => { executions += 1; return { purged: 2 }; }
    });
    const otherAdmin = { username: 'mallory', role: 'admin' };
    const prepared = env.registry.prepare(ADMIN, 'topology.purge_discovered', {});
    await expect(env.registry.execute(otherAdmin, 'topology.purge_discovered', {}, prepared.token))
      .rejects.toMatchObject({ code: 'CONFIRMATION_ACTOR_MISMATCH', status: 409 });
    expect(executions).toBe(0);
    // The impersonation attempt must not burn the legitimate owner's token.
    const result = await env.registry.execute(ADMIN, 'topology.purge_discovered', {}, prepared.token);
    expect(result).toEqual({ purged: 2 });
    expect(executions).toBe(1);
  });

  it('rejects an unknown confirmation token explicitly', async () => {
    const env = withActions();
    await expect(env.registry.execute(ADMIN, 'topology.purge_discovered', {}, 'f'.repeat(64)))
      .rejects.toMatchObject({ code: 'CONFIRMATION_UNKNOWN', status: 409 });
    expect(JSON.parse(auditRows(env.db)[0].detail)).toMatchObject({
      outcome: 'denied', reason: 'CONFIRMATION_UNKNOWN'
    });
  });

  it('rejects a token minted for a different action', async () => {
    const env = withActions();
    const prepared = env.registry.prepare(ADMIN, 'vault.revoke', {});
    await expect(env.registry.execute(ADMIN, 'topology.purge_discovered', {}, prepared.token))
      .rejects.toMatchObject({ code: 'CONFIRMATION_MISMATCH', status: 409 });
  });

  it('concurrent replays execute the handler at most once', async () => {
    let executions = 0;
    const env = withActions({
      'topology.purge_discovered': async () => {
        executions += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { purged: 2 };
      }
    });
    const prepared = env.registry.prepare(ADMIN, 'topology.purge_discovered', {});
    const attempts = await Promise.allSettled([
      env.registry.execute(ADMIN, 'topology.purge_discovered', {}, prepared.token),
      env.registry.execute(ADMIN, 'topology.purge_discovered', {}, prepared.token)
    ]);
    expect(executions).toBe(1);
    expect(attempts.filter((a) => a.status === 'fulfilled')).toHaveLength(1);
    expect(attempts.find((a) => a.status === 'rejected').reason)
      .toMatchObject({ code: 'CONFIRMATION_USED', status: 409 });
  });

  it('success executes the confirmed payload and audits a redacted summary', async () => {
    const env = withActions();
    const params = { name: 'legacy-key', api_token: 'super-secret-value' };
    const prepared = env.registry.prepare(ADMIN, 'vault.revoke', params, { ip: '203.0.113.5' });
    const result = await env.registry.execute(ADMIN, 'vault.revoke', params, prepared.token, { ip: '203.0.113.5' });
    expect(result).toEqual({ revoked: 'legacy-key' });
    const rows = auditRows(env.db);
    expect(rows).toHaveLength(2);
    expect(JSON.parse(rows[0].detail)).toMatchObject({ outcome: 'confirmation_required' });
    const row = rows[rows.length - 1];
    const detail = JSON.parse(row.detail);
    expect(detail).toMatchObject({ outcome: 'ok', destructive: true });
    expect(detail.paramsSummary.name).toBe('legacy-key');
    expect(detail.paramsSummary.api_token).toBe('[redacted]');
    expect(detail.confirmationDigest).toBe(prepared.paramsDigest);
    for (const r of rows) {
      expect(r.detail).not.toContain('super-secret-value');
    }
  });
});

describe('issue #28: shared audit wiring is fail-closed and redacted', () => {
  it('fails closed when audit persistence fails', () => {
    const env = withActions({}, {
      audit: { record() { throw new Error('disk full'); } }
    });
    let destructiveErr = null;
    try { env.registry.prepare(ADMIN, 'topology.purge_discovered', {}); } catch (error) { destructiveErr = error; }
    expect(destructiveErr.code).toBe('AUDIT_WRITE_FAILED');
    expect(destructiveErr.status).toBe(503);
    let plainErr = null;
    try { env.registry.prepare(OPERATOR, 'probe.now', {}); } catch (error) { plainErr = error; }
    expect(plainErr.code).toBe('AUDIT_WRITE_FAILED');
    expect(plainErr.status).toBe(503);
    expect(auditRows(env.db)).toHaveLength(0);
  });

  it('destructive actions refuse outright when no audit service is wired', async () => {
    const env = withActions({}, { audit: null });
    let prepareErr = null;
    try { env.registry.prepare(ADMIN, 'topology.purge_discovered', {}); } catch (error) { prepareErr = error; }
    expect(prepareErr.code).toBe('AUDIT_UNAVAILABLE');
    expect(prepareErr.status).toBe(503);
    await expect(env.registry.execute(ADMIN, 'topology.purge_discovered', {}, null))
      .rejects.toMatchObject({ code: 'AUDIT_UNAVAILABLE', status: 503 });
    expect(env.registry.auditStatus().mode).toBe('unavailable');
  });

  it('non-destructive events are skipped but counted while degraded', async () => {
    const env = withActions({}, { audit: null });
    const prepared = await env.registry.prepare(OPERATOR, 'probe.now', {});
    expect(prepared.requiresConfirmation).toBe(false);
    const executed = await env.registry.execute(OPERATOR, 'probe.now', {}, null);
    expect(executed.probed).toBe(true);
    expect(env.registry.auditStatus()).toEqual({ mode: 'unavailable', degradedWrites: 2 });
  });

  it('records every event class across a full lifecycle', async () => {
    const env = withActions({
      'vault.revoke': async () => { throw new Error('backend unavailable'); }
    });
    await env.registry.prepare(OPERATOR, 'probe.now', {});
    const prepared = env.registry.prepare(ADMIN, 'vault.revoke', { name: 'k' });
    await expect(env.registry.execute(ADMIN, 'vault.revoke', { name: 'k' }, 'bogus-token'))
      .rejects.toMatchObject({ code: 'CONFIRMATION_UNKNOWN', status: 409 });
    await expect(env.registry.execute(ADMIN, 'vault.revoke', { name: 'k' }, prepared.token))
      .rejects.toThrow('backend unavailable');
    const outcomes = auditRows(env.db).map((r) => JSON.parse(r.detail).outcome);
    expect(outcomes).toContain('requested');
    expect(outcomes).toContain('confirmation_required');
    expect(outcomes).toContain('denied');
    expect(outcomes).toContain('error');
  });

  it('redacts nested secrets and caps oversized details', async () => {
    const env = withActions();
    const params = {
      name: 'prod-key',
      nested: { password: 'hunter2', api_token: 'tok-abc' },
      blob: 'x'.repeat(5000)
    };
    const prepared = env.registry.prepare(ADMIN, 'vault.revoke', params);
    await env.registry.execute(ADMIN, 'vault.revoke', params, prepared.token);
    const rows = auditRows(env.db);
    expect(rows.length).toBeGreaterThanOrEqual(2);
    for (const row of rows) {
      expect(row.detail.length).toBeLessThanOrEqual(2000);
      expect(row.detail).not.toContain('hunter2');
      expect(row.detail).not.toContain('tok-abc');
    }
  });
});
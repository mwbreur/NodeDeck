import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, runMigrations, MIGRATIONS } from '../server/db';
import { createOutbox } from '../server/outbox';

// Issue #30 acceptance: durable notification queue — idempotent enqueue,
// bounded retries with exponential backoff, dead-lettering, admin visibility.
// rule_outbox enforces FKs (rule_id -> event_rules, firing_id -> rule_firings)
// and UNIQUE(firing_id, channel), so parent rows are seeded per test.

const BASE_MS = 1_700_000_000_000;

const cleanup = [];
afterEach(() => {
  while (cleanup.length) {
    const { db, dir } = cleanup.pop();
    try { db.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

let ruleSeq = 0;

function withOutbox(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'nodedeck-outbox-'));
  const db = openDatabase(dir);
  runMigrations(db, MIGRATIONS);
  let clock = BASE_MS;
  const outbox = createOutbox({ db, now: () => clock, ...overrides });
  cleanup.push({ db, dir });

  // Real parents for the FK constraints.
  const ruleId = `rule-${++ruleSeq}`;
  const iso = new Date(clock).toISOString();
  db.prepare(
    'INSERT INTO event_rules (id, name, metric, operator, threshold, action, params, enabled, created_at, updated_at) ' +
    "VALUES (?, ?, 'latency_ms', 'gt', 500, 'notify', '{}', 1, ?, ?)"
  ).run(ruleId, `${ruleId}-name`, iso, iso);
  const seedFiring = (sampleId = 1) => Number(
    db.prepare('INSERT INTO rule_firings (rule_id, fired_at, sample_id, detail) VALUES (?, ?, ?, ?)')
      .run(ruleId, iso, sampleId, '{}').lastInsertRowid
  );
  const firingId = seedFiring();

  return {
    db,
    outbox,
    ruleId,
    firingId,
    seedFiring,
    clock: () => clock,
    advance: (ms) => { clock += ms; },
    rowById: (id) => db.prepare('SELECT * FROM rule_outbox WHERE id = ?').get(id),
    stats: () => outbox.stats()
  };
}

describe('outbox lifecycle (#30)', () => {
  it('enqueue is idempotent per (firing_id, channel)', () => {
    const env = withOutbox();
    const first = env.outbox.enqueue({
      firingId: env.firingId,
      ruleId: env.ruleId,
      channel: 'webhook',
      payload: { url: 'https://hooks.example.test/a', body: { ruleName: 'x' } }
    });
    expect(first.queued).toBe(true);
    const dupe = env.outbox.enqueue({
      firingId: env.firingId,
      ruleId: env.ruleId,
      channel: 'webhook',
      payload: { url: 'https://hooks.example.test/a', body: { ruleName: 'x' } }
    });
    expect(dupe.queued).toBe(false);
    expect(dupe.id).toBeNull();
    const rows = env.db.prepare('SELECT * FROM rule_outbox').all();
    expect(rows).toHaveLength(1);
    expect(env.rowById(first.id).next_attempt_at).toBe(new Date(BASE_MS).toISOString());
  });

  it('different channels for the same firing coexist', () => {
    const env = withOutbox();
    env.outbox.enqueue({ firingId: env.firingId, ruleId: env.ruleId, channel: 'log', payload: { body: {} } });
    env.outbox.enqueue({ firingId: env.firingId, ruleId: env.ruleId, channel: 'webhook', payload: { url: 'https://hooks.example.test/b', body: {} } });
    expect(env.db.prepare('SELECT COUNT(*) AS n FROM rule_outbox').get().n).toBe(2);
  });

  it('dueRows returns only rows whose next_attempt_at has arrived', () => {
    const env = withOutbox();
    const a = env.outbox.enqueue({ firingId: env.firingId, ruleId: env.ruleId, channel: 'log', payload: { body: {} } });
    const b = env.outbox.enqueue({ firingId: env.seedFiring(2), ruleId: env.ruleId, channel: 'webhook', payload: { url: 'https://hooks.example.test/c', body: {} } });
    // Push b far into the future; only a is due.
    env.db.prepare('UPDATE rule_outbox SET next_attempt_at = ? WHERE id = ?')
      .run(new Date(BASE_MS + 3_600_000).toISOString(), b.id);
    expect(env.outbox.dueRows(10).map((r) => r.id)).toEqual([a.id]);
    env.advance(3_600_000);
    expect(env.outbox.dueRows(10).map((r) => r.id).sort()).toEqual([a.id, b.id].sort());
  });

  it('markDelivered stamps delivered_at and clears any error', () => {
    const env = withOutbox();
    const { id } = env.outbox.enqueue({ firingId: env.firingId, ruleId: env.ruleId, channel: 'log', payload: { body: {} } });
    env.outbox.markDelivered(id);
    const row = env.rowById(id);
    expect(row.status).toBe('delivered');
    expect(row.delivered_at).toBe(new Date(BASE_MS).toISOString());
    expect(row.last_error).toBeNull();
  });

  it('failure backs off exponentially and dead-letters at the cap', () => {
    const env = withOutbox();
    const { id } = env.outbox.enqueue({ firingId: env.firingId, ruleId: env.ruleId, channel: 'webhook', payload: { url: 'https://hooks.example.test/x', body: {} } });
    // Default cap is 5 attempts; delays grow 1s, 2s, 4s, 8s before the 5th kills it.
    const expectedDelays = [1000, 2000, 4000, 8000];
    for (let i = 0; i < 4; i += 1) {
      expect(env.outbox.markFailure(id, new Error('boom'))).toMatchObject({ status: 'pending', attempts: i + 1 });
      const row = env.rowById(id);
      expect(row.status).toBe('pending');
      expect(row.attempts).toBe(i + 1);
      expect(row.last_error).toBe('boom');
      expect(row.next_attempt_at).toBe(new Date(BASE_MS + expectedDelays[i]).toISOString());
    }
    expect(env.outbox.markFailure(id, new Error('final'))).toMatchObject({ status: 'dead', attempts: 5 });
    const dead = env.rowById(id);
    expect(dead.status).toBe('dead');
    expect(dead.attempts).toBe(5);
    expect(dead.delivered_at).toBeNull();
    // Further marks on a dead row are no-ops (null).
    expect(env.outbox.markFailure(id, new Error('again'))).toBeNull();
  });

  it('custom attempt budget overrides the default cap', () => {
    const env = withOutbox({ maxAttempts: 2 });
    const { id } = env.outbox.enqueue({ firingId: env.firingId, ruleId: env.ruleId, channel: 'log', payload: { body: {} } });
    expect(env.outbox.markFailure(id, new Error('one'))).toMatchObject({ status: 'pending', attempts: 1 });
    expect(env.rowById(id).status).toBe('pending');
    expect(env.outbox.markFailure(id, new Error('two'))).toMatchObject({ status: 'dead', attempts: 2 });
    expect(env.rowById(id).status).toBe('dead');
  });

  it('requeue revives a dead row: attempts reset, error cleared, immediately due', () => {
    const env = withOutbox({ maxAttempts: 1 });
    const { id } = env.outbox.enqueue({ firingId: env.firingId, ruleId: env.ruleId, channel: 'log', payload: { body: {} } });
    env.outbox.markFailure(id, new Error('transient'));
    expect(env.rowById(id).status).toBe('dead');
    expect(env.outbox.requeue(id)).toEqual({ status: 'pending' });
    const row = env.rowById(id);
    expect(row.status).toBe('pending');
    expect(row.last_error).toBeNull();
    expect(row.next_attempt_at).toBe(new Date(BASE_MS).toISOString());
    expect(row.attempts).toBe(0); // budget restarts on manual recovery
    // Requeue on a non-dead row is a no-op report.
    expect(env.outbox.requeue(id)).toEqual({ status: 'pending' });
  });

  it('stats and listRecent give the admin surface visibility', () => {
    const env = withOutbox();
    const old = env.outbox.enqueue({ firingId: env.firingId, ruleId: env.ruleId, channel: 'log', payload: { body: {} } });
    env.advance(1000);
    const fresh = env.outbox.enqueue({ firingId: env.seedFiring(2), ruleId: env.ruleId, channel: 'webhook', payload: { url: 'https://hooks.example.test/y', body: {} } });
    env.outbox.markDelivered(old.id);
    expect(env.stats()).toMatchObject({ pending: 1, delivered: 1, dead: 0 });
    const recent = env.outbox.listRecent(10);
    expect(recent.map((r) => r.id)).toEqual([fresh.id, old.id]); // newest first
  });
});
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, runMigrations, MIGRATIONS } from '../server/db';
import { createAudit } from '../server/audit';
import { createOutbox } from '../server/outbox';
import { createRuleEngine, RuleError } from '../server/rules';

// Issue #30 acceptance: typed delivery parameters validated at save time,
// firing gates (cooldown / per-minute rate limit) read persisted state, and
// the notification side effect is enqueued into the outbox inside the same
// transaction as the firing. An enqueue failure degrades observably instead
// of rolling back a valid firing.

const BASE_MS = 1_700_000_000_000;

const cleanup = [];
afterEach(() => {
  while (cleanup.length) {
    const { db, dir } = cleanup.pop();
    try { db.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

let sampleCounter = 0;

function withEngine(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'nodedeck-delivery-'));
  const db = openDatabase(dir);
  runMigrations(db, MIGRATIONS);
  let clock = BASE_MS;
  const samples = new Map(); // serviceId -> ordered sample array
  const audit = 'audit' in overrides ? overrides.audit : createAudit({ db, now: () => clock });
  const outbox = 'outbox' in overrides ? overrides.outbox : createOutbox({ db, now: () => clock });
  const engine = createRuleEngine({
    db,
    audit,
    now: () => clock,
    outbox,
    getLatestSample: (serviceId) => {
      const history = samples.get(serviceId);
      return history && history.length ? history[history.length - 1] : null;
    },
    listServices: () => [...samples.keys()].map((id) => ({ id }))
  });
  cleanup.push({ db, dir });
  return {
    db,
    engine,
    advance: (ms) => { clock += ms; },
    push(serviceId, patch = {}) {
      const sample = {
        id: ++sampleCounter,
        serviceId,
        state: 'up',
        statusCode: 200,
        latencyMs: 100,
        checkedAt: new Date(clock).toISOString(),
        ...patch
      };
      const history = samples.get(serviceId) || [];
      history.push(sample);
      samples.set(serviceId, history);
      return sample;
    },
    firings: () => Number(db.prepare('SELECT COUNT(*) AS total FROM rule_firings').get().total),
    outboxRows: () => db.prepare('SELECT * FROM rule_outbox ORDER BY id').all(),
    storedParams: (ruleId) => JSON.parse(db.prepare('SELECT params FROM event_rules WHERE id = ?').get(ruleId).params)
  };
}

describe('delivery params at save time (#30)', () => {
  it('refuses unknown channels, url-less webhooks, bad urls and negative bounds', () => {
    const env = withEngine();
    const badSpecs = [
      // #97 makes 'email' a first-class channel; the unknown-channel probe moves to a name no release will ever register.
      { name: 'bad-channel', metric: 'state', operator: 'eq', threshold: 'down', params: { channel: 'pager-dance' } },
      { name: 'webhook-no-url', metric: 'state', operator: 'eq', threshold: 'down', params: { channel: 'webhook' } },
      { name: 'webhook-bad-url', metric: 'state', operator: 'eq', threshold: 'down', params: { channel: 'webhook', url: 'ftp://hooks.example.test/hook' } },
      { name: 'negative-cooldown', metric: 'state', operator: 'eq', threshold: 'down', params: { cooldown_ms: -5 } },
      { name: 'params-array', metric: 'state', operator: 'eq', threshold: 'down', params: ['log'] }
    ];
    for (const spec of badSpecs) {
      try {
        env.engine.createRule(spec);
        expect.unreachable('invalid delivery params should be refused: ' + JSON.stringify(spec));
      } catch (error) {
        expect(error).toBeInstanceOf(RuleError);
        expect(error.code).toBe('INVALID_RULE');
        expect(error.status).toBe(400);
      }
    }
    expect(env.engine.listRules()).toHaveLength(0);
  });

  it('stores normalized typed params and exposes them on the rule', () => {
    const env = withEngine();
    const rule = env.engine.createRule({
      name: 'ok-webhook',
      metric: 'latency_ms',
      operator: 'gt',
      threshold: 500,
      params: { channel: 'webhook', url: 'https://hooks.example.test/alert', cooldown_ms: 60000, rate_limit_per_min: 3 }
    });
    expect(env.storedParams(rule.id)).toMatchObject({
      channel: 'webhook',
      url: 'https://hooks.example.test/alert',
      cooldown_ms: 60000,
      rate_limit_per_min: 3
    });
    expect(rule.delivery.cooldownMs).toBe(60000);
  });
});

describe('firing gates (#30)', () => {
  it('cooldown holds back repeat firings inside the window and releases after it', () => {
    const env = withEngine();
    env.engine.createRule({
      name: 'cooldown-rule',
      metric: 'state',
      operator: 'eq',
      threshold: 'down',
      params: { cooldown_ms: 60000 }
    });
    env.push('router', { state: 'down' });
    env.engine.evaluate();
    expect(env.firings()).toBe(1);
    expect(env.outboxRows()).toHaveLength(1);
    expect(env.outboxRows()[0].channel).toBe('log'); // default channel

    env.push('router', { state: 'down' }); // fresh sample, still inside cooldown
    env.engine.evaluate();
    expect(env.firings()).toBe(1);
    expect(env.outboxRows()).toHaveLength(1);

    env.advance(60000);
    env.push('router', { state: 'down' });
    env.engine.evaluate();
    expect(env.firings()).toBe(2);
    expect(env.outboxRows()).toHaveLength(2);
  });

  it('per-minute rate limit caps firings across the window', () => {
    const env = withEngine();
    env.engine.createRule({
      name: 'rate-rule',
      metric: 'state',
      operator: 'eq',
      threshold: 'down',
      params: { rate_limit_per_min: 2 }
    });
    env.push('router', { state: 'down' });
    env.engine.evaluate();
    env.push('router', { state: 'down' });
    env.engine.evaluate();
    expect(env.firings()).toBe(2);
    env.push('router', { state: 'down' });
    env.engine.evaluate();
    expect(env.firings()).toBe(2); // third firing held back: rate_limited
    expect(env.outboxRows()).toHaveLength(2);
  });
});

describe('side-effect enqueue (#30)', () => {
  it('a webhook firing enqueues its delivery row in the same transaction', () => {
    const env = withEngine();
    const rule = env.engine.createRule({
      name: 'notify-webhook',
      metric: 'latency_ms',
      operator: 'gt',
      threshold: 500,
      params: { channel: 'webhook', url: 'https://hooks.example.test/x' }
    });
    const sample = env.push('nas', { latencyMs: 900 });
    env.engine.evaluate();

    const firingId = Number(env.db.prepare('SELECT MAX(id) AS id FROM rule_firings').get().id);
    const rows = env.outboxRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      firing_id: firingId,
      rule_id: rule.id,
      service_id: 'nas',
      channel: 'webhook',
      status: 'pending'
    });
    const payload = JSON.parse(rows[0].payload);
    expect(payload.url).toBe('https://hooks.example.test/x');
    expect(payload.body).toMatchObject({
      ruleName: 'notify-webhook',
      serviceId: 'nas',
      sampleId: sample.id
    });
  });

  it('an enqueue failure degrades observably without rolling back the firing', () => {
    const env = withEngine({
      outbox: { enqueue: () => { throw new Error('outbox down'); } }
    });
    env.engine.createRule({ name: 'degrade-rule', metric: 'state', operator: 'eq', threshold: 'down' });
    env.push('router', { state: 'down' });
    env.engine.evaluate();

    expect(env.firings()).toBe(1); // the firing itself survived
    const status = env.engine.auditStatus();
    expect(status.sideEffectMode).toBe('ok');
    expect(status.sideEffectDegraded).toBe(1);
  });
});
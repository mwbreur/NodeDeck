import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, runMigrations, MIGRATIONS } from '../server/db';
import { createAudit } from '../server/audit';
import { createRuleEngine, RuleError } from '../server/rules';

// Issue #19 acceptance: rule CRUD + validation, evaluation against injected
// samples, changed-operator transition detection, dedupe by sample id, and
// dry-run that neither persists firings nor writes audit records.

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

function withRules(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'nodedeck-rules-'));
  const db = openDatabase(dir);
  runMigrations(db, MIGRATIONS);
  let clock = BASE_MS;
  const samples = new Map(); // serviceId -> ordered sample array
  const audit = 'audit' in overrides ? overrides.audit : createAudit({ db, now: () => clock });
  const engine = createRuleEngine({
    db,
    audit,
    now: () => clock,
    getLatestSample: (serviceId) => {
      const history = samples.get(serviceId);
      return history && history.length ? history[history.length - 1] : null;
    },
    getLastTwoSamples: (serviceId) => {
      const history = samples.get(serviceId);
      return history ? history.slice(-2) : [];
    },
    listServices: () => [...samples.keys()].map((id) => ({ id }))
  });
  cleanup.push({ db, dir });
  return {
    db,
    dir,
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
    firings() {
      return Number(db.prepare('SELECT COUNT(*) AS total FROM rule_firings').get().total);
    },
    auditRows() {
      return db.prepare('SELECT actor, action, target, detail FROM audit_log ORDER BY id').all();
    }
  };
}

describe('rule CRUD', () => {
  it('creates a valid rule and lists it', () => {
    const env = withRules();
    const rule = env.engine.createRule({ name: 'slow-api', metric: 'latency_ms', operator: 'gt', threshold: 500 });
    expect(rule.id).toBeTruthy();
    expect(rule).toMatchObject({ name: 'slow-api', metric: 'latency_ms', operator: 'gt', threshold: 500, enabled: true });
    const listed = env.engine.listRules();
    expect(listed).toHaveLength(1);
    expect(listed[0].name).toBe('slow-api');
  });

  it('refuses duplicate rule names with CONFLICT 409', () => {
    const env = withRules();
    env.engine.createRule({ name: 'dup', metric: 'state', operator: 'eq', threshold: 'down' });
    try {
      env.engine.createRule({ name: 'dup', metric: 'state', operator: 'ne', threshold: 'up' });
      expect.unreachable('duplicate name should be refused');
    } catch (error) {
      expect(error).toBeInstanceOf(RuleError);
      expect(error.code).toBe('CONFLICT');
      expect(error.status).toBe(409);
    }
  });

  it('validates metric/operator/threshold coherence', () => {
    const env = withRules();
    const badSpecs = [
      { name: 'a', metric: 'cpu', operator: 'gt', threshold: 1 },            // unknown metric
      { name: 'b', metric: 'latency_ms', operator: '>=', threshold: 1 },     // unknown operator
      { name: 'c', metric: 'latency_ms', operator: 'gt' },                   // missing threshold
      { name: 'd', metric: 'state', operator: 'gt', threshold: 'up' },       // gt on state
      { name: 'e', metric: 'status_code', operator: 'lt', threshold: 'fast' }, // non-numeric threshold
      { name: '', metric: 'state', operator: 'eq', threshold: 'up' }         // empty name
    ];
    for (const spec of badSpecs) {
      try {
        env.engine.createRule(spec);
        expect.unreachable('invalid spec should be refused: ' + JSON.stringify(spec));
      } catch (error) {
        expect(error).toBeInstanceOf(RuleError);
        expect(error.code).toBe('INVALID_RULE');
        expect(error.status).toBe(400);
      }
    }
    expect(env.engine.listRules()).toHaveLength(0);
  });

  it('accepts a changed rule without a threshold', () => {
    const env = withRules();
    const rule = env.engine.createRule({ name: 'flap', metric: 'state', operator: 'changed' });
    expect(rule.threshold).toBeNull();
  });

  it('updates a rule, refuses name clashes and unknown ids', () => {
    const env = withRules();
    const first = env.engine.createRule({ name: 'one', metric: 'latency_ms', operator: 'gt', threshold: 100 });
    const second = env.engine.createRule({ name: 'two', metric: 'latency_ms', operator: 'gt', threshold: 200 });
    const updated = env.engine.updateRule(first.id, { threshold: 900 });
    expect(updated.threshold).toBe(900);
    expect(updated.name).toBe('one');
    try {
      env.engine.updateRule(second.id, { name: 'one' });
      expect.unreachable('clashing rename should be refused');
    } catch (error) {
      expect(error.code).toBe('CONFLICT');
      expect(error.status).toBe(409);
    }
    try {
      env.engine.updateRule('missing-id', { threshold: 1 });
      expect.unreachable('unknown rule update should be refused');
    } catch (error) {
      expect(error.code).toBe('NOT_FOUND');
      expect(error.status).toBe(404);
    }
  });

  it('deletes a rule and its firings; unknown id gives NOT_FOUND', () => {
    const env = withRules();
    const rule = env.engine.createRule({ name: 'gone', metric: 'latency_ms', operator: 'gt', threshold: 50 });
    env.push('svc', { latencyMs: 500 });
    env.engine.evaluate();
    expect(env.firings()).toBe(1);
    env.engine.deleteRule(rule.id);
    expect(env.engine.listRules()).toHaveLength(0);
    expect(env.firings()).toBe(0);
    try {
      env.engine.deleteRule(rule.id);
      expect.unreachable('second delete should be refused');
    } catch (error) {
      expect(error.code).toBe('NOT_FOUND');
      expect(error.status).toBe(404);
    }
  });
});

describe('issue #28: rule firings pair atomically with audit records', () => {
  it('rolls back the firing when audit persistence fails', () => {
    const env = withRules({ audit: { record() { throw new Error('disk full'); } } });
    env.engine.createRule({ name: 'slow', metric: 'latency_ms', operator: 'gt', threshold: 500 });
    env.push('alpha', { latencyMs: 800 });
    let caught = null;
    try { env.engine.evaluate(); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(RuleError);
    expect(caught.code).toBe('AUDIT_WRITE_FAILED');
    expect(caught.status).toBe(503);
    expect(env.firings()).toBe(0);
    expect(env.auditRows()).toHaveLength(0);
  });

  it('persists firings but reports degraded state when no audit service is wired', () => {
    const env = withRules({ audit: null });
    env.engine.createRule({ name: 'slow', metric: 'latency_ms', operator: 'gt', threshold: 500 });
    env.push('alpha', { latencyMs: 800 });
    const results = env.engine.evaluate();
    expect(results).toHaveLength(1);
    expect(env.firings()).toBe(1);
    expect(env.auditRows()).toHaveLength(0);
    expect(env.engine.auditStatus()).toEqual({
      mode: 'unavailable',
      degradedFirings: 1,
      sideEffectMode: 'unavailable',
      sideEffectDegraded: 1
    });
  });

  it('a firing never exists without its audit record (actor system, redacted detail)', () => {
    const env = withRules();
    const rule = env.engine.createRule({ name: 'slow', metric: 'latency_ms', operator: 'gt', threshold: 500 });
    env.push('alpha', { latencyMs: 800 });
    env.engine.evaluate();
    expect(env.firings()).toBe(1);
    const rows = env.auditRows();
    expect(rows).toHaveLength(env.firings());
    expect(rows[0]).toMatchObject({ actor: 'system', action: 'rule.fired', target: rule.id });
    expect(JSON.parse(rows[0].detail)).toMatchObject({
      ruleName: 'slow', metric: 'latency_ms', operator: 'gt', threshold: 500
    });
  });
});

describe('evaluation', () => {
  it('fires on latency threshold, persists the firing and audits it', () => {
    const env = withRules();
    const rule = env.engine.createRule({ name: 'slow', metric: 'latency_ms', operator: 'gt', threshold: 500 });
    const sample = env.push('alpha', { latencyMs: 800 });
    const results = env.engine.evaluate();
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ ruleId: rule.id, serviceId: 'alpha', sampleId: sample.id, fires: true });
    expect(env.firings()).toBe(1);
    const rows = env.auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor: 'system', action: 'rule.fired', target: rule.id });
    expect(JSON.parse(rows[0].detail)).toMatchObject({
      metric: 'latency_ms', operator: 'gt', threshold: 500, sampleId: sample.id
    });
  });

  it('dedupes: never fires twice for the same sample id', () => {
    const env = withRules();
    env.engine.createRule({ name: 'slow', metric: 'latency_ms', operator: 'gt', threshold: 500 });
    env.push('alpha', { latencyMs: 800 });
    env.engine.evaluate();
    const second = env.engine.evaluate(); // same latest sample -> deduped
    expect(second).toHaveLength(0);
    expect(env.firings()).toBe(1);
    const fresh = env.push('alpha', { latencyMs: 900 }); // new sample id -> fires again
    const third = env.engine.evaluate();
    expect(third).toHaveLength(1);
    expect(third[0].sampleId).toBe(fresh.id);
    expect(env.firings()).toBe(2);
  });

  it('state eq/ne compares strings', () => {
    const env = withRules();
    env.engine.createRule({ name: 'down-alert', metric: 'state', operator: 'eq', threshold: 'down' });
    env.push('alpha', { state: 'up' });
    expect(env.engine.evaluate()[0].fires).toBe(false);
    expect(env.firings()).toBe(0);
    env.push('alpha', { state: 'down' });
    expect(env.engine.evaluate()[0].fires).toBe(true);
    expect(env.firings()).toBe(1);
  });

  it('changed operator detects up<->down transitions', () => {
    const env = withRules();
    env.engine.createRule({ name: 'flap', metric: 'state', operator: 'changed' });
    env.push('alpha', { state: 'up' });
    expect(env.engine.evaluate()[0].fires).toBe(false); // only one sample yet
    env.push('alpha', { state: 'down' });
    expect(env.engine.evaluate()[0].fires).toBe(true); // transition fired
    expect(env.firings()).toBe(1);
  });

  it('changed operator stays quiet when states are stable', () => {
    const env = withRules();
    env.engine.createRule({ name: 'flap', metric: 'state', operator: 'changed' });
    env.push('alpha', { state: 'up' });
    env.push('alpha', { state: 'up' });
    expect(env.engine.evaluate()[0].fires).toBe(false);
    expect(env.firings()).toBe(0);
  });

  it('dry-run computes would-fire results without persisting or auditing', () => {
    const env = withRules();
    env.engine.createRule({ name: 'slow', metric: 'latency_ms', operator: 'gt', threshold: 500 });
    env.push('alpha', { latencyMs: 800 });
    const results = env.engine.evaluate({ dryRun: true });
    expect(results).toHaveLength(1);
    expect(results[0].fires).toBe(true);
    expect(env.firings()).toBe(0);
    expect(env.auditRows()).toHaveLength(0);
  });

  it('scopes rules by service_id and applies null-service rules everywhere', () => {
    const env = withRules();
    env.engine.createRule({ name: 'alpha-only', metric: 'latency_ms', operator: 'gt', threshold: 100, service_id: 'alpha' });
    env.engine.createRule({ name: 'everywhere', metric: 'latency_ms', operator: 'gt', threshold: 100 });
    env.push('alpha', { latencyMs: 500 });
    env.push('beta', { latencyMs: 500 });
    const results = env.engine.evaluate();
    expect(results).toHaveLength(3);
    const alphaOnly = results.filter((r) => r.ruleName === 'alpha-only');
    expect(alphaOnly).toHaveLength(1);
    expect(alphaOnly[0].serviceId).toBe('alpha');
    expect(results.filter((r) => r.ruleName === 'everywhere')).toHaveLength(2);
    // Explicit serviceId narrows evaluation to that service only.
    const betaResults = env.engine.evaluate({ dryRun: true, serviceId: 'beta' });
    expect(betaResults.every((r) => r.serviceId === 'beta'));
    expect(betaResults.some((r) => r.ruleName === 'alpha-only')).toBe(false);
  });
});

// Issue #29 acceptance: dedupe is independent per (rule, service, sample) —
// durable unique key, idempotent inserts, order-independent results, safe
// across restart/re-evaluation and concurrent evaluators.
describe('issue #29: per-service dedupe', () => {
  it('two services sharing one global rule each fire once for their own sample', () => {
    const env = withRules();
    env.engine.createRule({ name: 'slow', metric: 'latency_ms', operator: 'gt', threshold: 100 });
    const alpha = env.push('alpha', { latencyMs: 500 });
    const beta = env.push('beta', { latencyMs: 600 });
    const results = env.engine.evaluate();
    expect(results).toHaveLength(2);
    expect(results.every((r) => r.fires)).toBe(true);
    expect(env.firings()).toBe(2);
    expect(env.auditRows()).toHaveLength(2);
    const rows = env.db.prepare('SELECT service_id, sample_id FROM rule_firings ORDER BY id').all();
    expect(rows).toEqual([
      { service_id: 'alpha', sample_id: alpha.id },
      { service_id: 'beta', sample_id: beta.id }
    ]);
  });

  it('evaluation order does not affect results or firing counts', () => {
    const env = withRules();
    env.engine.createRule({ name: 'slow', metric: 'latency_ms', operator: 'gt', threshold: 100 });
    env.push('alpha', { latencyMs: 500 });
    env.push('beta', { latencyMs: 600 });
    // Evaluate beta alone first, then globally: beta still fires exactly once.
    const betaFirst = env.engine.evaluate({ serviceId: 'beta' });
    expect(betaFirst).toHaveLength(1);
    expect(betaFirst[0]).toMatchObject({ serviceId: 'beta', fires: true });
    const rest = env.engine.evaluate();
    expect(rest).toHaveLength(1);
    expect(rest[0]).toMatchObject({ serviceId: 'alpha', fires: true });
    expect(env.firings()).toBe(2);
    // A repeated full evaluation adds nothing.
    expect(env.engine.evaluate()).toHaveLength(0);
    expect(env.firings()).toBe(2);
  });

  it('repeated evaluation of the same sample never creates duplicates, even after restart', () => {
    const env = withRules();
    env.engine.createRule({ name: 'slow', metric: 'latency_ms', operator: 'gt', threshold: 100 });
    const sample = env.push('alpha', { latencyMs: 500 });
    env.engine.evaluate();
    expect(env.firings()).toBe(1);
    env.db.close();
    // Restart: reopen the same database file; the unique key survives.
    const db2 = openDatabase(env.dir);
    cleanup.push({ db: db2, dir: env.dir });
    runMigrations(db2, MIGRATIONS); // v4 already applied -> skipped
    const engine2 = createRuleEngine({
      db: db2,
      now: () => BASE_MS,
      getLatestSample: () => sample,
      getLastTwoSamples: () => [sample],
      listServices: () => [{ id: 'alpha' }]
    });
    const results = engine2.evaluate(); // same sample id -> deduped
    expect(results).toHaveLength(0);
    expect(Number(db2.prepare('SELECT COUNT(*) AS total FROM rule_firings').get().total)).toBe(1);
  });

  it('concurrent evaluators on one database produce exactly one firing', () => {
    const env = withRules();
    env.engine.createRule({ name: 'slow', metric: 'latency_ms', operator: 'gt', threshold: 100 });
    const sample = env.push('alpha', { latencyMs: 500 });
    // Second engine instance simulates a concurrent evaluator over the same db.
    const other = createRuleEngine({
      db: env.db,
      now: () => BASE_MS,
      getLatestSample: () => sample,
      getLastTwoSamples: () => [sample],
      listServices: () => [{ id: 'alpha' }]
    });
    env.engine.evaluate(); // first evaluator fires + audits
    other.evaluate();      // second evaluator sees the firing -> no-op
    expect(env.firings()).toBe(1);
    expect(env.auditRows()).toHaveLength(1);
  });

  it('migration v4 backfills service_id, collapses duplicates and enforces uniqueness', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nodedeck-rules-'));
    const db = openDatabase(dir);
    cleanup.push({ db, dir });
    runMigrations(db, MIGRATIONS.filter((m) => m.version <= 3));
    db.prepare(
      'INSERT INTO event_rules (id, name, metric, service_id, operator, threshold, action, params, enabled, created_at, updated_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run('r1', 'legacy', 'latency_ms', null, 'gt', 100, 'notify', '{}', 1, 't', 't');
    db.prepare(
      'INSERT INTO history_samples (id, service_id, state, status_code, latency_ms, checked_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?)'
    ).run(77, 'alpha', 'up', 200, 500, 't');
    const ins = db.prepare('INSERT INTO rule_firings (rule_id, fired_at, sample_id, detail) VALUES (?, ?, ?, ?)');
    ins.run('r1', 't1', 77, '{}');
    ins.run('r1', 't2', 77, '{}'); // duplicate under the new (rule, service, sample) key
    ins.run('r1', 't3', 78, '{}'); // sample with no history row -> service_id stays NULL
    runMigrations(db, MIGRATIONS); // applies v4
    const rows = db.prepare('SELECT service_id, sample_id FROM rule_firings ORDER BY id').all();
    expect(rows).toHaveLength(2); // duplicate collapsed, keeping the oldest row
    expect(rows[0]).toMatchObject({ service_id: 'alpha', sample_id: 77 });
    expect(rows[1]).toMatchObject({ service_id: null, sample_id: 78 });
    // The unique index now rejects an exact duplicate key at the DB level.
    expect(() => db.prepare(
      'INSERT INTO rule_firings (rule_id, fired_at, sample_id, service_id, detail) VALUES (?, ?, ?, ?, ?)'
    ).run('r1', 't4', 77, 'alpha', '{}')).toThrow();
  });
});

// Issue #31 acceptance: 'changed' compares the SELECTED metric (not implicit
// state), with explicit null/missing semantics and type-aware equality;
// invalid operator/metric combinations are refused with a stable 400 in both
// the create and update paths.
describe('issue #31: changed compares the selected metric', () => {
  it('latency_ms changed fires on numeric change and stays quiet when stable', () => {
    const env = withRules();
    env.engine.createRule({ name: 'lat-flap', metric: 'latency_ms', operator: 'changed' });
    env.push('alpha', { latencyMs: 100 });
    expect(env.engine.evaluate()[0].fires).toBe(false); // only one sample yet
    env.push('alpha', { latencyMs: 500 });
    expect(env.engine.evaluate()[0].fires).toBe(true); // 100 -> 500
    expect(env.firings()).toBe(1);
    env.push('alpha', { latencyMs: 500 }); // stable numeric value
    expect(env.engine.evaluate()[0].fires).toBe(false);
    expect(env.firings()).toBe(1);
  });

  it('status_code changed fires on code transitions and stays quiet when stable', () => {
    const env = withRules();
    env.engine.createRule({ name: 'code-flap', metric: 'status_code', operator: 'changed' });
    env.push('alpha', { statusCode: 200 });
    env.push('alpha', { statusCode: 503 });
    expect(env.engine.evaluate()[0].fires).toBe(true);
    expect(env.firings()).toBe(1);
    env.push('alpha', { statusCode: 503 });
    expect(env.engine.evaluate()[0].fires).toBe(false);
    expect(env.firings()).toBe(1);
  });

  it('compares numbers and strings type-aware (100 equals "100")', () => {
    const env = withRules();
    env.engine.createRule({ name: 'lat-flap', metric: 'latency_ms', operator: 'changed' });
    env.push('alpha', { latencyMs: 100 });
    env.push('alpha', { latencyMs: '100' }); // same numeric value, different type
    expect(env.engine.evaluate()[0].fires).toBe(false);
    env.push('alpha', { latencyMs: '101' });
    expect(env.engine.evaluate()[0].fires).toBe(true);
    expect(env.firings()).toBe(1);
  });

  it('null or missing metric values never fire (explicit null semantics)', () => {
    const env = withRules();
    env.engine.createRule({ name: 'lat-flap', metric: 'latency_ms', operator: 'changed' });
    env.push('alpha', { latencyMs: null });
    env.push('alpha', { latencyMs: 500 });
    expect(env.engine.evaluate()[0].fires).toBe(false); // previous value unknown
    env.push('alpha', { latencyMs: undefined }); // missing value on the current sample
    expect(env.engine.evaluate()[0].fires).toBe(false); // current value unknown
    env.push('alpha', { latencyMs: 500 });
    expect(env.engine.evaluate()[0].fires).toBe(false); // previous value still unknown
    env.push('alpha', { latencyMs: 600 });
    expect(env.engine.evaluate()[0].fires).toBe(true); // 500 -> 600 known change
    expect(env.firings()).toBe(1);
  });

  it('refuses changed + threshold with INVALID_RULE 400 on create and update', () => {
    const env = withRules();
    try {
      env.engine.createRule({ name: 'bad', metric: 'latency_ms', operator: 'changed', threshold: 500 });
      expect.unreachable('changed + threshold should be refused');
    } catch (error) {
      expect(error).toBeInstanceOf(RuleError);
      expect(error.code).toBe('INVALID_RULE');
      expect(error.status).toBe(400);
    }
    const rule = env.engine.createRule({ name: 'ok', metric: 'latency_ms', operator: 'gt', threshold: 100 });
    try {
      env.engine.updateRule(rule.id, { operator: 'changed', threshold: 500 });
      expect.unreachable('switching to changed with a threshold should be refused');
    } catch (error) {
      expect(error.code).toBe('INVALID_RULE');
      expect(error.status).toBe(400);
    }
    // Switching to changed WITHOUT a threshold succeeds and clears the threshold.
    const switched = env.engine.updateRule(rule.id, { operator: 'changed' });
    expect(switched.operator).toBe('changed');
    expect(switched.threshold).toBeNull();
    // Invalid metric/operator combinations stay refused in the update path too.
    try {
      env.engine.updateRule(rule.id, { metric: 'state', operator: 'gt', threshold: 'up' });
      expect.unreachable('gt on state should be refused');
    } catch (error) {
      expect(error.code).toBe('INVALID_RULE');
      expect(error.status).toBe(400);
    }
  });
});

import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, runMigrations, MIGRATIONS } from '../server/db';
import { createStore } from '../server/store';
import { createAudit } from '../server/audit';
import { createOutbox } from '../server/outbox';
import { createNotifier } from '../server/notifier';
import { createIncidents } from '../server/incidents';
import { createRuleEngine } from '../server/rules';
import { createPostCyclePipeline } from '../server/postCycle';

// Issue #47 acceptance: the manual 'probe.now' action and scheduled cycles
// share ONE post-probe pipeline (server/postCycle.js). A manual probe run
// derives incidents, fires rules and delivers notifications exactly once;
// repeated runs over the same persisted samples stay idempotent; each stage
// is failure-isolated so a notification failure never undoes persisted
// samples or kills the caller.

const BASE_MS = 1_700_000_000_000;
const FIXED_NOW = new Date(BASE_MS + 60 * 60 * 1000);

const cleanup = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (cleanup.length) {
    const { db, dir } = cleanup.pop();
    try { db.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

function setup(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'nodedeck-postcycle-'));
  const db = openDatabase(dir);
  cleanup.push({ db, dir });
  runMigrations(db, MIGRATIONS);
  let clock = BASE_MS;
  const store = createStore(db);
  const audit = createAudit({ db, now: () => clock });
  const outbox = createOutbox({ db, now: () => clock });
  const logged = [];
  const notifier = createNotifier({
    outbox,
    audit,
    logger: { info: (line) => logged.push(line), error: () => {} },
    fetchImpl: overrides.fetchImpl || null
  });
  const incidents = createIncidents({ db, audit, now: () => FIXED_NOW });
  const ruleEngine = createRuleEngine({
    db,
    audit,
    outbox,
    now: () => clock,
    listServices: () => store.listServices(),
    // Same read path the server wiring uses in index.js.
    getLatestSample: (serviceId) => db.prepare(
      'SELECT id, state, status_code AS statusCode, latency_ms AS latencyMs, error, checked_at ' +
      'FROM history_samples WHERE service_id = ? ORDER BY id DESC LIMIT 1'
    ).get(serviceId) || null,
    getLastTwoSamples: (serviceId) => db.prepare(
      'SELECT id, state, status_code AS statusCode, latency_ms AS latencyMs, error, checked_at ' +
      'FROM history_samples WHERE service_id = ? ORDER BY id DESC LIMIT 2'
    ).all(serviceId)
  });
  const pipeline = createPostCyclePipeline({ incidents, ruleEngine, notifier });
  return { db, store, outbox, notifier, ruleEngine, pipeline, logged, advance: (ms) => { clock += ms; } };
}

// Mirrors the 'probe.now' action body in server/index.js: probe each service,
// persist the sample, collect ONLY the ids whose samples were persisted, then
// run the shared post-probe pipeline.
async function manualProbe(env, probeFn) {
  const targets = env.store.listServices();
  let probed = 0;
  let failed = 0;
  const persistedIds = [];
  for (const service of targets) {
    try {
      env.store.recordSample(service.id, await probeFn(service));
      probed += 1;
      persistedIds.push(service.id);
    } catch {
      failed += 1;
    }
  }
  await env.pipeline.run(persistedIds);
  return { probed, failed, total: targets.length };
}

function counts(db) {
  return {
    incidents: Number(db.prepare('SELECT COUNT(*) AS t FROM incidents').get().t),
    firings: Number(db.prepare('SELECT COUNT(*) AS t FROM rule_firings').get().t),
    outbox: Number(db.prepare('SELECT COUNT(*) AS t FROM rule_outbox').get().t),
    delivered: Number(db.prepare("SELECT COUNT(*) AS t FROM rule_outbox WHERE status = 'delivered'").get().t)
  };
}

describe('shared post-probe pipeline (#47)', () => {
  it('a manual probe derives an incident, fires the rule and delivers exactly once', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const env = setup();
    env.store.replaceServices([
      { id: 'nas', name: 'nas', url: 'http://nas.local/', intervalMs: 30_000 },
      { id: 'api', name: 'api', url: 'http://api.local/', intervalMs: 30_000 }
    ]);
    env.ruleEngine.createRule({
      name: 'nas-down',
      metric: 'state',
      operator: 'eq',
      threshold: 'down',
      params: { channel: 'log' }
    });

    // Two consecutive failing samples for 'nas' (sustained failure), healthy
    // 'api' — one of the two probes throws so only persisted ids reach rules.
    let pass = 0;
    const result = await manualProbe(env, async (service) => {
      if (service.id === 'api') throw new Error('probe exploded');
      pass += 1;
      return {
        id: service.id, state: 'down', statusCode: 503, latencyMs: 5,
        error: 'boom', checkedAt: new Date(BASE_MS + pass * 30_000).toISOString()
      };
    });

    expect(result).toEqual({ probed: 1, failed: 1, total: 2 });
    const after = counts(env.db);
    // One down sample alone is not yet a *sustained* failure (the incident
    // planner needs 2+ samples), so no incident exists after the first probe.
    expect(after.incidents).toBe(0);
    expect(after.firings).toBe(1);
    expect(after.outbox).toBe(1);
    expect(after.delivered).toBe(1);
    expect(env.logged.filter((l) => l.includes('nas-down'))).toHaveLength(1);

    // A second manual probe with a NEW failing sample: the nas incident is
    // now sustained (2+ samples) so exactly ONE incident exists — no
    // duplicate. Per-sample dedupe means the new nas sample fires again and
    // the api rule (service-agnostic) fires on its first sample; every firing
    // enqueues its own outbox row exactly once (issue #47 firing-id fix).
    pass += 2;
    await manualProbe(env, async (service) => ({
      id: service.id, state: 'down', statusCode: 503, latencyMs: 5,
      error: 'boom', checkedAt: new Date(BASE_MS + pass * 30_000).toISOString()
    }));
    const later = counts(env.db);
    expect(later.incidents).toBe(1); // exactly one open incident, not a duplicate
    expect(later.firings).toBe(3);   // nas sample #2 + api sample #1 (deduped by sample id)
    expect(later.outbox).toBe(3);
    expect(later.delivered).toBe(3);
  });

  it('re-running the pipeline over unchanged samples is fully idempotent', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const env = setup();
    env.store.replaceServices([{ id: 'nas', name: 'nas', url: 'http://nas.local/', intervalMs: 30_000 }]);
    env.ruleEngine.createRule({ name: 'nas-down', metric: 'state', operator: 'eq', threshold: 'down', params: { channel: 'log' } });

    await manualProbe(env, async (service) => ({
      id: service.id, state: 'down', statusCode: 503, latencyMs: 5,
      error: 'boom', checkedAt: new Date(BASE_MS).toISOString()
    }));
    await manualProbe(env, async (service) => ({
      id: service.id, state: 'down', statusCode: 503, latencyMs: 5,
      error: 'boom', checkedAt: new Date(BASE_MS + 30_000).toISOString()
    }));
    const once = counts(env.db);
    expect(once.incidents).toBe(1); // sustained across two samples
    expect(once.firings).toBe(2);

    // Replay the pipeline with NO new samples persisted.
    await env.pipeline.run(['nas']);
    await env.pipeline.run(['nas']);
    const twice = counts(env.db);
    expect(twice).toEqual(once);
  });

  it('an empty or non-array id list is a no-op', async () => {
    const env = setup();
    await env.pipeline.run([]);
    await env.pipeline.run(undefined);
    expect(counts(env.db)).toEqual({ incidents: 0, firings: 0, outbox: 0, delivered: 0 });
  });

  it('a failing dispatch stage is contained: samples stay persisted, caller survives', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const env = setup({ fetchImpl: async () => { throw new Error('webhook down'); } });
    vi.spyOn(env.notifier, 'dispatchOnce').mockRejectedValue(new Error('outbox exploded'));
    env.store.replaceServices([{ id: 'nas', name: 'nas', url: 'http://nas.local/', intervalMs: 30_000 }]);
    env.ruleEngine.createRule({
      name: 'nas-down',
      metric: 'state',
      operator: 'eq',
      threshold: 'down',
      params: { channel: 'log' }
    });

    const result = await manualProbe(env, async (service) => ({
      id: service.id, state: 'down', statusCode: 503, latencyMs: 5,
      error: 'boom', checkedAt: new Date(BASE_MS).toISOString()
    }));

    expect(result.probed).toBe(1);
    expect(env.store.historyFor('nas', 5)).toHaveLength(1); // sample survived
    // The rule fired and its delivery was enqueued even though dispatch blew
    // up; a single down sample is not yet a sustained incident, so no incident
    // row exists — the point is that nothing rolled back or threw outward.
    expect(counts(env.db).firings).toBe(1);
    expect(counts(env.db).outbox).toBe(1);
  });
});

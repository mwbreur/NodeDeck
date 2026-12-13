import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

// Issue #15 acceptance: scheduler due-filtering, concurrency cap, metrics and
// readiness lifecycle — driven entirely by fake probe functions.
const require = createRequire(import.meta.url);
const { openDatabase, runMigrations, MIGRATIONS } = require('../server/db.js');
const { createStore } = require('../server/store.js');
const { createScheduler, MAX_PARALLEL_PROBES } = require('../server/scheduler.js');

const cleanup = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (cleanup.length) {
    const { db, dir } = cleanup.pop();
    try { db.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'nodedeck-scheduler-'));
  const db = openDatabase(dir);
  cleanup.push({ db, dir });
  runMigrations(db, MIGRATIONS);
  return createStore(db);
}

function service(id, intervalMs) {
  return { id, name: id, url: 'http://127.0.0.1:1/', intervalMs };
}

function sample(id) {
  return { id, state: 'up', statusCode: 200, latencyMs: 1, checkedAt: new Date().toISOString() };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await sleep(20);
  }
}

describe('probe scheduler', () => {
  it('only probes services whose interval has elapsed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = setup();
    store.replaceServices([service('fast', 10), service('slow', 60_000)]);
    const scheduler = createScheduler({ store, probeFn: async (s) => sample(s.id), tickMs: 40 });
    scheduler.setServices(store.listServices());
    scheduler.start();
    await waitFor(() => scheduler.metrics().cycles >= 3);
    // 'fast' (10ms interval) is due every tick; 'slow' (60s) only once.
    expect(store.historyFor('slow', 100)).toHaveLength(1);
    expect(store.historyFor('fast', 100).length).toBeGreaterThanOrEqual(2);
    await scheduler.stop();
  });

  it('caps concurrent probes at MAX_PARALLEL_PROBES per batch', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = setup();
    const many = Array.from({ length: 20 }, (_, i) => service('s' + i, 60_000));
    store.replaceServices(many);
    let active = 0;
    let maxActive = 0;
    const scheduler = createScheduler({
      store,
      probeFn: async (s) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await sleep(20);
        active -= 1;
        return sample(s.id);
      },
      tickMs: 60_000
    });
    scheduler.setServices(store.listServices());
    scheduler.start();
    await waitFor(() => scheduler.metrics().cycles >= 1);
    expect(maxActive).toBe(MAX_PARALLEL_PROBES);
    expect(store.historyFor('s0', 100)).toHaveLength(1);
    await scheduler.stop();
  });

  it('tracks cycles, inFlight and failures deltas; never throws on cycle errors', async () => {
    const errors = [];
    vi.spyOn(console, 'error').mockImplementation((...args) => errors.push(args.join(' ')));
    const store = setup();
    store.replaceServices([service('good', 60_000), service('bad', 60_000)]);
    const scheduler = createScheduler({
      store,
      probeFn: async (s) => {
        if (s.id === 'bad') throw new Error('probe exploded');
        return sample(s.id);
      },
      tickMs: 60_000
    });
    scheduler.setServices(store.listServices());
    const before = scheduler.metrics();
    expect(before.ready).toBe(false);
    expect(before.cycles).toBe(0);
    scheduler.start();
    await waitFor(() => scheduler.metrics().cycles >= 1);
    const after = scheduler.metrics();
    expect(after.cycles).toBe(1);
    expect(after.failures).toBe(1);
    expect(after.inFlight).toBe(0);
    expect(typeof after.lastCycleMs).toBe('number');
    expect(Number.isNaN(Date.parse(after.lastCycleAt))).toBe(false);
    expect(store.historyFor('good', 10)).toHaveLength(1);
    expect(store.historyFor('bad', 10)).toHaveLength(0);
    expect(errors.join('\n')).toContain('probe exploded');
    await scheduler.stop();
  });

  it('stop() aborts in-flight probes, clears the timer and reports ready=false', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = setup();
    store.replaceServices([service('a', 60_000), service('b', 60_000)]);
    const scheduler = createScheduler({
      store,
      probeFn: (s, signal) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(sample(s.id)), 500);
        if (signal) {
          signal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new Error('aborted'));
          }, { once: true });
        }
      }),
      tickMs: 40
    });
    scheduler.setServices(store.listServices());
    scheduler.start();
    await waitFor(() => scheduler.metrics().inFlight > 0);
    expect(scheduler.metrics().ready).toBe(false); // still starting until first cycle settles
    await scheduler.stop();
    expect(scheduler.metrics().ready).toBe(false);
    expect(scheduler.metrics().inFlight).toBe(0);
    expect(scheduler.metrics().failures).toBeGreaterThanOrEqual(1);
    const cyclesAfterStop = scheduler.metrics().cycles;
    await sleep(120);
    expect(scheduler.metrics().cycles).toBe(cyclesAfterStop); // timer cleared
  });

  it('stop() waits for the real cycle even after multiple timer ticks', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = setup();
    store.replaceServices([service('slow', 60_000)]);
    let finishProbe;
    const probeGate = new Promise((resolve) => { finishProbe = resolve; });
    const scheduler = createScheduler({
      store,
      probeFn: async (s) => {
        await probeGate; // deliberately ignores abort until the test releases it
        return sample(s.id);
      },
      tickMs: 20
    });
    scheduler.setServices(store.listServices());
    scheduler.start();
    await waitFor(() => scheduler.metrics().inFlight === 1);
    await sleep(70); // allow several timer ticks while the first cycle is blocked

    let stopped = false;
    const stopping = scheduler.stop().then(() => { stopped = true; });
    await sleep(30);
    expect(stopped).toBe(false); // stop must still await the original probe cycle

    finishProbe();
    await stopping;
    expect(stopped).toBe(true);
    expect(scheduler.metrics().inFlight).toBe(0);
    expect(store.historyFor('slow', 10)).toHaveLength(1);
  });

  it('readiness transitions idle -> ready -> stopped', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = setup();
    store.replaceServices([service('a', 60_000)]);
    const scheduler = createScheduler({ store, probeFn: async (s) => sample(s.id), tickMs: 60_000 });
    scheduler.setServices(store.listServices());
    expect(scheduler.metrics().ready).toBe(false);
    scheduler.start();
    await waitFor(() => scheduler.metrics().ready === true);
    expect(scheduler.metrics().ready).toBe(true);
    await scheduler.stop();
    expect(scheduler.metrics().ready).toBe(false);
  });
});
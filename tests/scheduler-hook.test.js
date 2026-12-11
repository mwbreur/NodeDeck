import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, runMigrations, MIGRATIONS } from '../server/db';
import { createStore } from '../server/store';
import { createScheduler } from '../server/scheduler';

// Issue #30 acceptance: the scheduler runs rules automatically after each
// probe cycle via onCycleComplete. The hook is awaited inside the cycle, a
// throwing hook is contained (postCycleFailures metric climbs, probing
// continues), and empty cycles never invoke it.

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
  const dir = mkdtempSync(join(tmpdir(), 'nodedeck-schedhook-'));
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

describe('scheduler cycle hook (#30)', () => {
  it('onCycleComplete receives the recorded service ids after each cycle', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = setup();
    store.replaceServices([service('a', 10), service('b', 10)]);
    const seen = [];
    const scheduler = createScheduler({
      store,
      probeFn: async (s) => sample(s.id),
      tickMs: 20,
      onCycleComplete: async (ids) => { seen.push(ids); }
    });
    scheduler.setServices(store.listServices());
    scheduler.start();
    try {
      await waitFor(() => seen.length >= 1);
      expect([...seen[0]].sort()).toEqual(['a', 'b']);
    } finally {
      await scheduler.stop();
    }
  });

  it('a throwing hook is contained: postCycleFailures climbs and probing continues', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = setup();
    store.replaceServices([service('a', 10)]);
    let boom = true;
    const scheduler = createScheduler({
      store,
      probeFn: async (s) => sample(s.id),
      tickMs: 20,
      onCycleComplete: async () => {
        if (boom) {
          boom = false;
          throw new Error('hook down');
        }
      }
    });
    scheduler.setServices(store.listServices());
    scheduler.start();
    try {
      await waitFor(() => scheduler.metrics().postCycleFailures >= 1);
      // Probes keep landing samples despite the hook failure.
      await waitFor(() => store.historyFor('a', 5).length >= 2, 5000);
      expect(scheduler.metrics().cycles).toBeGreaterThan(0);
    } finally {
      await scheduler.stop();
    }
  });

  it('the hook is not invoked when a cycle records nothing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = setup();
    let called = 0;
    const scheduler = createScheduler({
      store,
      probeFn: async (s) => sample(s.id),
      tickMs: 20,
      onCycleComplete: () => { called += 1; }
    });
    scheduler.setServices([]);
    scheduler.start();
    try {
      await sleep(80);
      expect(called).toBe(0);
    } finally {
      await scheduler.stop();
    }
  });
});
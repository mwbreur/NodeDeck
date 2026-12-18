import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runInThisContext } from 'node:vm';
import net from 'node:net';
// The server-side probe engine (server/probe.js) backs the cancellation suite below.
import { probe, PROBE_TIMEOUT_MS } from '../server/probe.js';

// probe.js is a browser IIFE attaching window.NodeDeckProbe. Load the source
// into this context with window aliased to globalThis and fetch stubbed per
// test, so the real helpers run without a browser. Shutdown mutates module
// state permanently, so its describe block runs LAST.
globalThis.window = globalThis;
const src = readFileSync(fileURLToPath(new URL('../probe.js', import.meta.url)), 'utf8');
runInThisContext(src);
const P = globalThis.NodeDeckProbe;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- bounded-concurrency pool (issue #26) ---------- */

describe('runPool', () => {
  it('never exceeds the concurrency limit and eventually runs every item', async () => {
    let active = 0;
    let maxActive = 0;
    const done = new Set();
    const items = Array.from({ length: 12 }, (_, i) => i);
    await P.runPool(items, (n) => new Promise((resolve) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      expect(P.metrics().inFlight).toBeLessThanOrEqual(3);
      setTimeout(() => { active -= 1; done.add(n); resolve(n); }, 5);
    }), 3);
    expect(maxActive).toBeLessThanOrEqual(3);
    expect(done.size).toBe(12);
    expect(P.metrics().inFlight).toBe(0);
    expect(P.metrics().queued).toBe(0);
  });

  it('defaults to DEFAULT_CONCURRENCY when no limit given', async () => {
    let active = 0;
    let maxActive = 0;
    const items = Array.from({ length: 14 }, (_, i) => i);
    await P.runPool(items, () => new Promise((resolve) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      setTimeout(() => { active -= 1; resolve(); }, 5);
    }));
    expect(maxActive).toBeGreaterThan(0);
    expect(maxActive).toBeLessThanOrEqual(P.DEFAULT_CONCURRENCY);
  });

  it('one slow item does not starve the others', async () => {
    const finishedAt = [];
    const t0 = Date.now();
    await P.runPool(['slow', 'fast-a', 'fast-b'], (name) => new Promise((resolve) => {
      setTimeout(() => { finishedAt.push(name); resolve(name); }, name === 'slow' ? 120 : 5);
    }), 2);
    expect(finishedAt[finishedAt.length - 1]).toBe('slow'); // fast ones beat the slow one
    expect(Date.now() - t0).toBeLessThan(300);
  });

  it('a worker that throws synchronously does not break the pool', async () => {
    const ran = [];
    await P.runPool([1, 2, 3], (n) => {
      ran.push(n);
      if (n === 2) throw new Error('boom');
      return Promise.resolve(n);
    }, 2);
    expect(ran).toEqual([1, 2, 3]);
  });

  it('empty list resolves immediately', async () => {
    await expect(P.runPool([], () => {}, 3)).resolves.toEqual([]);
  });
});

/* ---------- jittered scheduling (issue #26) ---------- */

describe('boundedJitter', () => {
  it('deterministic with an injected rng', () => {
    expect(P.boundedJitter(60000, 0.2, () => 0)).toBe(-12000);
    expect(P.boundedJitter(60000, 0.2, () => 1)).toBe(12000);
    expect(P.boundedJitter(60000, 0.2, () => 0.5)).toBe(0);
  });
  it('always bounded to ±fraction*baseMs', () => {
    for (let i = 0; i < 200; i++) {
      const j = P.boundedJitter(60000, 0.2, Math.random);
      expect(Math.abs(j)).toBeLessThanOrEqual(12000);
    }
  });
  it('degenerate inputs give zero jitter; fraction capped at 1', () => {
    expect(P.boundedJitter(0, 0.2)).toBe(0);
    expect(P.boundedJitter(-5, 0.2)).toBe(0);
    expect(P.boundedJitter(NaN, 0.2)).toBe(0);
    expect(P.boundedJitter(1000, 5, () => 1)).toBe(1000);
  });
});

/* ---------- failure streaks / recovery / last-good (issue #26) ---------- */

describe('createStreakTracker', () => {
  it('tracks failure streaks honestly per state', () => {
    const t = P.createStreakTracker();
    t.record('svc', 'up', 1000, 42);
    expect(t.info('svc')).toEqual({
      consecutiveFailures: 0,
      lastGood: { state: 'up', ts: 1000, latencyMs: 42 },
      recovered: false,
    });
    t.record('svc', 'down', 2000, null);
    t.record('svc', 'unreach', 3000, null);
    const e = t.info('svc');
    expect(e.consecutiveFailures).toBe(2);
    expect(e.recovered).toBe(false);
    expect(e.lastGood.ts).toBe(1000); // last known good preserved across failures
  });

  it('first up after a streak is an explicit recovery transition', () => {
    const t = P.createStreakTracker();
    t.record('svc', 'down');
    t.record('svc', 'down');
    t.record('svc', 'up', 5000, 10);
    const e = t.info('svc');
    expect(e.consecutiveFailures).toBe(0);
    expect(e.recovered).toBe(true);
    expect(e.lastGood.ts).toBe(5000);
  });

  it("'unknown' leaves history untouched", () => {
    const t = P.createStreakTracker();
    t.record('svc', 'unknown');
    expect(t.info('svc')).toEqual({ consecutiveFailures: 0, lastGood: null, recovered: false });
  });

  it('snapshot copies state per id', () => {
    const t = P.createStreakTracker();
    t.record('a', 'up', 100, 5);
    t.record('b', 'down');
    const snap = t.snapshot();
    expect(snap.a.consecutiveFailures).toBe(0);
    expect(snap.b.consecutiveFailures).toBe(1);
    snap.a.consecutiveFailures = 99; // copy, not live reference
    expect(t.info('a').consecutiveFailures).toBe(0);
  });

  it('lastGood age supports stale detection (> 10 min threshold)', () => {
    const t = P.createStreakTracker();
    const oldTs = Date.now() - 11 * 60 * 1000;
    t.record('svc', 'up', oldTs, 30);
    t.record('svc', 'down');
    const age = Date.now() - t.info('svc').lastGood.ts;
    expect(age).toBeGreaterThan(10 * 60 * 1000);
  });
});

/* ---------- scheduler/probe metrics (issue #26) ---------- */

describe('metrics', () => {
  it('noteCycle counts cycles and rounds durations', () => {
    const before = P.metrics().cycles;
    P.noteCycle(123.6);
    const m = P.metrics();
    expect(m.cycles).toBe(before + 1);
    expect(m.lastCycleMs).toBe(124);
  });
  it('failure/recovery counters move with streak records', () => {
    const before = P.metrics();
    const t = P.createStreakTracker();
    t.record('x', 'down');
    t.record('x', 'unreach');
    t.record('x', 'up');
    const m = P.metrics();
    expect(m.failures - before.failures).toBe(2);
    expect(m.recoveries - before.recoveries).toBe(1);
  });
});

/* ---------- probeOne regression (existing API unchanged) ---------- */

describe('probeOne', () => {
  it('OK response -> up', async () => {
    globalThis.fetch = () => Promise.resolve({ ok: true });
    const r = await new Promise((resolve) => P.probeOne({ id: 'a', url: 'http://a.local/' }, resolve));
    expect(r.state).toBe('up');
    expect(r.mode).toBe('fetch');
    expect(typeof r.latencyMs).toBe('number');
  });
  it('network failure -> unreach (never claims down)', async () => {
    globalThis.fetch = () => Promise.reject(new Error('Failed to fetch'));
    const r = await new Promise((resolve) => P.probeOne({ id: 'b', url: 'http://b.local/' }, resolve));
    expect(r.state).toBe('unreach');
  });
  it('abort -> unreach', async () => {
    globalThis.fetch = () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      return Promise.reject(err);
    };
    const r = await new Promise((resolve) => P.probeOne({ id: 'c', url: 'http://c.local/' }, resolve));
    expect(r.state).toBe('unreach');
  });
  it('missing url -> unknown without fetching', async () => {
    let calls = 0;
    globalThis.fetch = () => { calls++; return Promise.resolve({ ok: true }); };
    const r = await new Promise((resolve) => P.probeOne({ id: 'd' }, resolve));
    expect(r.state).toBe('unknown');
    expect(calls).toBe(0);
  });
});

/* ---------- clean shutdown (issue #26) — runs LAST, mutates module state ---------- */

describe('shutdown', () => {
  it('aborts in-flight fetches and prevents new probes', async () => {
    let fetchCalls = 0;
    globalThis.fetch = (url, opts) => {
      fetchCalls++;
      return new Promise((resolve, reject) => {
        const onAbort = () => {
          const err = new Error('The user aborted a request.');
          err.name = 'AbortError';
          reject(err);
        };
        if (opts && opts.signal) {
          if (opts.signal.aborted) return onAbort();
          opts.signal.addEventListener('abort', onAbort);
        }
      });
    };
    let inFlightResult = null;
    P.probeOne({ id: 'slow', url: 'http://slow.local/', timeout: 5000 }, (r) => { inFlightResult = r; });
    await sleep(5); // let the fetch start
    expect(fetchCalls).toBe(1);

    P.shutdown();
    await sleep(20);
    expect(inFlightResult.state).toBe('unreach'); // aborted probe reported honestly
    expect(inFlightResult.mode).toBe('fetch');

    const callsBefore = fetchCalls;
    let afterResult = null;
    P.probeOne({ id: 'new', url: 'http://new.local/' }, (r) => { afterResult = r; });
    expect(fetchCalls).toBe(callsBefore); // no new fetch started after shutdown
    expect(afterResult.state).toBe('unreach');
    expect(afterResult.mode).toBe('shutdown');

    P.shutdown(); // idempotent — must not throw
    expect(P.metrics().inFlight).toBe(0);
  });
});
// Regression: probes must stay cancellable. A bare `return probeX(...)` inside
// try/finally cleared the timeout and detached the abort listener before the
// probe settled, so silent endpoints hung forever and blocked shutdown (#72).
describe('probe cancellation guarantees', () => {
  function blackHoleServer() {
    return new Promise((resolve) => {
      const sockets = new Set();
      const server = net.createServer((socket) => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        // accept and hold silently -- never respond
      });
      server.listen(0, '127.0.0.1', () => resolve({ server, sockets }));
    });
  }

  it('settles unreachable within the probe timeout against a silent endpoint', async () => {
    const { server, sockets } = await blackHoleServer();
    const port = server.address().port;
    try {
      const startedAt = Date.now();
      const sample = await probe({ id: 'silent', name: 'Silent', url: `http://127.0.0.1:${port}/`, intervalMs: 60000 });
      const elapsed = Date.now() - startedAt;
      expect(sample.state).toBe('unreachable');
      expect(elapsed).toBeLessThanOrEqual(PROBE_TIMEOUT_MS + 2000);
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(r));
    }
  }, 15000);

  it('an external abort cancels an in-flight HTTP probe immediately', async () => {
    const { server, sockets } = await blackHoleServer();
    const port = server.address().port;
    const controller = new AbortController();
    try {
      const pending = probe(
        { id: 'silent2', name: 'Silent2', url: `http://127.0.0.1:${port}/`, intervalMs: 60000 },
        controller.signal
      );
      setTimeout(() => controller.abort(), 30);
      const sample = await Promise.race([
        pending,
        new Promise((_, reject) => setTimeout(() => reject(new Error('external abort did not cancel the probe')), 1500))
      ]);
      expect(sample.state).toBe('unreachable');
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(r));
    }
  }, 10000);

  it('settles immediately when the external signal is already aborted', async () => {
    const { server, sockets } = await blackHoleServer();
    const port = server.address().port;
    const controller = new AbortController();
    controller.abort(); // aborted BEFORE probe() is called — the 'abort' event never replays
    try {
      const startedAt = Date.now();
      const sample = await probe(
        { id: 'precancelled', name: 'PreCancelled', url: `http://127.0.0.1:${port}/`, intervalMs: 60000 },
        controller.signal
      );
      const elapsed = Date.now() - startedAt;
      expect(sample.state).toBe('unreachable');
      expect(elapsed).toBeLessThan(1000); // must NOT wait out the 4 s probe timeout
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(r));
    }
  }, 10000);
});

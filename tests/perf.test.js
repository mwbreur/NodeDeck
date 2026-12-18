import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

// Issue #39 acceptance: the diagnostics snapshot is built from whitelisted
// counters only (no secret can leak through it), its lag timer is owned by
// start()/stop(), and the bench budget evaluator/p95 are pure and correct.
const require = createRequire(import.meta.url);
const { openDatabase, runMigrations, MIGRATIONS } = require('../server/db.js');
const { createDiagnostics, DIAGNOSTIC_FIELDS } = require('../server/diagnostics.js');
const { evaluate, p95, TIERS, BUDGETS } = require('../scripts/bench.js');

const cleanupDirs = [];
const cleanupDbs = [];

function tempDb() {
  const dir = mkdtempSync(join(tmpdir(), 'nodedeck-perf-'));
  cleanupDirs.push(dir);
  const db = openDatabase(dir);
  cleanupDbs.push(db);
  runMigrations(db, MIGRATIONS);
  return db;
}

afterEach(() => {
  while (cleanupDbs.length) {
    try { cleanupDbs.pop().close(); } catch { /* already closed */ }
  }
  while (cleanupDirs.length) {
    rmSync(cleanupDirs.pop(), { recursive: true, force: true });
  }
});

describe('diagnostics snapshot', () => {
  it('exposes exactly the whitelisted field set', () => {
    const db = tempDb();
    const diag = createDiagnostics({ db, getSchemaVersion: () => 9 });
    const snap = diag.snapshot();
    expect(Object.keys(snap).sort()).toEqual([...DIAGNOSTIC_FIELDS].sort());
    expect(snap.schemaVersion).toBe(9);
    expect(typeof snap.uptimeMs).toBe('number');
    expect(typeof snap.eventLoopLagMs).toBe('number');
    expect(typeof snap.memoryMB.rss).toBe('number');
  });

  it('counts real rows from the seeded database', () => {
    const db = tempDb();
    const now = new Date().toISOString();
    db.prepare('INSERT INTO services (id, name, url, interval_ms) VALUES (?, ?, ?, ?)').run('svc-1', 'One', 'http://127.0.0.1:9/x', 60000);
    db.prepare('INSERT INTO services (id, name, url, interval_ms) VALUES (?, ?, ?, ?)').run('svc-2', 'Two', 'http://127.0.0.1:9/y', 60000);
    db.prepare('INSERT INTO history_samples (service_id, state, status_code, latency_ms, error, checked_at) VALUES (?, ?, ?, ?, NULL, ?)').run('svc-1', 'up', 200, 5, now);
    db.prepare('INSERT INTO history_samples (service_id, state, status_code, latency_ms, error, checked_at) VALUES (?, ?, ?, ?, ?, ?)').run('svc-1', 'down', 0, null, 'timeout', now);
    const diag = createDiagnostics({ db, getSchemaVersion: () => 9 });
    const snap = diag.snapshot();
    expect(snap.services).toBe(2);
    expect(snap.historySamples).toBe(2);
  });

  it('redact strips any key outside the whitelist', () => {
    const diag = createDiagnostics({ getSchemaVersion: () => 9 });
    const poisoned = {
      uptimeMs: 10,
      services: 1,
      token: 'hunter2-secret-value',
      NODEDECK_SECRET: 'also-secret',
      nested: { password: 'x' }
    };
    const clean = diag.redact(poisoned);
    expect(clean.uptimeMs).toBe(10);
    expect(clean.services).toBe(1);
    expect(JSON.stringify(clean)).not.toContain('hunter2');
    expect(JSON.stringify(clean)).not.toContain('also-secret');
    expect(Object.keys(clean)).toEqual(['uptimeMs', 'services']);
  });

  it('snapshot never reads config or environment values', () => {
    process.env.NODEDECK_FAKE_SECRET = 'leak-me';
    const db = tempDb();
    const diag = createDiagnostics({ db, getSchemaVersion: () => 9 });
    expect(JSON.stringify(diag.snapshot())).not.toContain('leak-me');
    delete process.env.NODEDECK_FAKE_SECRET;
  });

  it('start/stop own the lag timer and are idempotent', () => {
    const diag = createDiagnostics({ getSchemaVersion: () => 9 });
    diag.start();
    diag.start(); // double-start must not stack timers
    expect(diag.sampleLag()).toBeGreaterThanOrEqual(0);
    diag.stop();
    diag.stop(); // double-stop is harmless
    // After stop, no further sampling occurs; lastLag stays frozen.
    const lag = diag.sampleLag();
    expect(lag).toBeGreaterThanOrEqual(0);
  });
});

describe('bench helpers', () => {
  it('p95 picks the 95th percentile of a sorted sample', () => {
    const values = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(p95(values)).toBe(95);
    expect(p95([5])).toBe(5);
    // Sorted [1,2,3]: index ceil(0.95*3)-1 = 2 -> the max element.
    expect(p95([3, 1, 2])).toBe(3);
  });

  it('evaluate flags every metric above its budget and passes clean runs', () => {
    const clean = { ingestMs: 100, latestMs: 10, edgeQueryMs: 5, p95ServicesMs: 2, p95HealthMs: 1, peakRssMB: 150 };
    expect(evaluate(clean, BUDGETS.small)).toHaveLength(0);
    const dirty = { ...clean, ingestMs: 999999, p95ServicesMs: 99999 };
    const failures = evaluate(dirty, BUDGETS.small);
    expect(failures).toHaveLength(2);
    expect(failures.some((f) => f.startsWith('ingestMs:'))).toBe(true);
    expect(failures.some((f) => f.startsWith('p95ServicesMs:'))).toBe(true);
  });

  it('every tier carries budgets covering every measured metric', () => {
    for (const [name, spec] of Object.entries(TIERS)) {
      expect(spec.services).toBeGreaterThan(0);
      const budget = BUDGETS[name];
      expect(budget).toBeDefined();
      for (const key of ['ingestMs', 'latestMs', 'edgeQueryMs', 'p95ServicesMs', 'p95HealthMs', 'peakRssMB']) {
        expect(typeof budget[key]).toBe('number');
      }
    }
  });
});
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runInThisContext } from 'node:vm';

// reports.js is a browser IIFE that attaches NodeDeckReports to window/globalThis.
// In node there is no window, so it falls back to globalThis; load its source into
// this context so the pure computation functions are unit-testable.
const src = readFileSync(fileURLToPath(new URL('../reports.js', import.meta.url)), 'utf8');
runInThisContext(src);
const R = globalThis.NodeDeckReports;

describe('NodeDeckReports.uptimePercent', () => {
  it('returns null for empty samples', () => {
    expect(R.uptimePercent([], 3600000)).toBe(null);
  });

  it('computes the % of up samples inside the window', () => {
    const now = 1000000;
    const samples = [
      { ts: now - 1000, state: 'up' },
      { ts: now - 2000, state: 'down' },
      { ts: now - 3000, state: 'up' },
      { ts: now - 4000, state: 'up' },
    ];
    // window 5000ms covers all four; 3 up / 4 = 75%
    expect(R.uptimePercent(samples, 5000, now)).toBe(75);
  });

  it('excludes samples older than the window', () => {
    const now = 1000000;
    const samples = [
      { ts: now - 1000, state: 'up' },    // inside window
      { ts: now - 10000, state: 'down' }, // outside a 5000ms window
    ];
    expect(R.uptimePercent(samples, 5000, now)).toBe(100);
  });

  it('returns null when nothing falls inside the window', () => {
    const now = 1000000;
    expect(R.uptimePercent([{ ts: now - 10000, state: 'up' }], 5000, now)).toBe(null);
  });
});

describe('NodeDeckReports.incidents', () => {
  it('returns [] for empty input', () => {
    expect(R.incidents([])).toEqual([]);
  });

  it('treats a contiguous down/unreach run as one incident with recovery', () => {
    const samples = [
      { ts: 100, state: 'up' },
      { ts: 200, state: 'down' },
      { ts: 300, state: 'unreach' },
      { ts: 400, state: 'up' },
    ];
    const inc = R.incidents(samples);
    expect(inc).toHaveLength(1);
    expect(inc[0].start).toBe(200);
    expect(inc[0].recovery).toBe(400);
    expect(inc[0].durationMs).toBe(200);
    expect(inc[0].ongoing).toBe(false);
    expect(inc[0].badCount).toBe(2);
  });

  it('marks an unresolved incident as ongoing', () => {
    const samples = [
      { ts: 100, state: 'up' },
      { ts: 200, state: 'down' },
      { ts: 300, state: 'down' },
    ];
    const inc = R.incidents(samples);
    expect(inc).toHaveLength(1);
    expect(inc[0].ongoing).toBe(true);
    expect(inc[0].recovery).toBe(null);
  });

  it('treats unknown as neutral — it neither extends nor closes an incident', () => {
    const samples = [
      { ts: 100, state: 'down' },
      { ts: 200, state: 'unknown' },
      { ts: 300, state: 'up' },
    ];
    const inc = R.incidents(samples);
    expect(inc).toHaveLength(1);
    expect(inc[0].start).toBe(100);
    expect(inc[0].recovery).toBe(300);
  });

  it('detects multiple separate incidents', () => {
    const samples = [
      { ts: 100, state: 'down' },
      { ts: 200, state: 'up' },
      { ts: 300, state: 'down' },
      { ts: 400, state: 'up' },
    ];
    expect(R.incidents(samples)).toHaveLength(2);
  });
});

describe('NodeDeckReports serializers', () => {
  it('toCSV emits a header plus data rows', () => {
    const csv = R.toCSV([{ ts: 1000, state: 'up', latencyMs: 42 }]);
    const lines = csv.split('\n');
    expect(lines[0]).toBe('timestamp,iso_time,state,latency_ms');
    expect(csv).toContain('1000');
    expect(csv).toContain('up');
  });

  it('toCSV skips rows without a timestamp', () => {
    const csv = R.toCSV([{ ts: 1000, state: 'up' }, { state: 'down' }]);
    expect(csv.split('\n')).toHaveLength(2); // header + one valid row
  });

  it('toJSON labels the source as browser-observed (no 24/7 claim)', () => {
    const json = JSON.parse(R.toJSON([{ ts: 1, state: 'up' }]));
    expect(json.source).toBe('nodedeck-browser-observed');
    expect(json.sampleCount).toBe(1);
  });
});
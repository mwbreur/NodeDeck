/**
 * Unit tests for metrics-panel.js pure helpers (#33 UI layer).
 * DOM wiring (buildSettings/open/refresh) needs a browser; these tests
 * cover the transforms the acceptance criteria ride on: latest map ->
 * rows, history points -> sparkline series, value formatting where a
 * null sensor must render as "n/a" and never as zero.
 */
import { describe, it, expect } from 'vitest';

globalThis.window = globalThis;
import '../metrics-panel.js';

const MP = globalThis.NodeDeckMetricsPanel;

describe('metricLabel', () => {
  it('maps known metric names to human labels', () => {
    expect(MP.metricLabel('cpu_load')).toBe('CPU load');
    expect(MP.metricLabel('memory')).toBe('Memory');
  });
  it('falls back to the raw name for unknown metrics', () => {
    expect(MP.metricLabel('gpu_temp')).toBe('gpu_temp');
    expect(MP.metricLabel('')).toBe('—');
  });
});

describe('formatValue — unavailable must never become zero', () => {
  it('renders null and undefined sensors as n/a', () => {
    expect(MP.formatValue(null, '%')).toBe('n/a');
    expect(MP.formatValue(undefined, '')).toBe('n/a');
  });
  it('formats finite numbers with their unit, trimmed to 2 decimals', () => {
    expect(MP.formatValue(12.3456, '%')).toBe('12.35 %');
    expect(MP.formatValue(7, 'MB')).toBe('7 MB');
    expect(MP.formatValue(0.5, '')).toBe('0.5');
  });
  it('keeps an honest zero distinct from unavailable', () => {
    expect(MP.formatValue(0, 'MB')).toBe('0 MB');
  });
  it('passes through non-numeric junk defensively', () => {
    expect(MP.formatValue('oops', '')).toBe('oops');
  });
});

describe('summarizeLatest — latest map to sorted rows', () => {
  it('sorts rows by metric name and preserves unavailable values', () => {
    const rows = MP.summarizeLatest({
      memory: { value: 4096, unit: 'MB', collectedAt: '2026-12-12T18:00:00Z' },
      cpu_load: { value: null, unit: 'ratio', collectedAt: '2026-12-12T18:00:00Z' }
    });
    expect(rows.map((r) => r.name)).toEqual(['cpu_load', 'memory']);
    expect(rows[0].value).toBeNull();
    expect(rows[1].unit).toBe('MB');
  });
  it('skips junk entries and returns [] for missing input', () => {
    expect(MP.summarizeLatest({ bad: 'not-an-object', ok: { value: 1, unit: '' } }).map((r) => r.name))
      .toEqual(['ok']);
    expect(MP.summarizeLatest(null)).toEqual([]);
    expect(MP.summarizeLatest([1, 2])).toEqual([]);
  });
});

describe('numericSeries — history points to sparkline values', () => {
  it('drops unavailable (null) points instead of zero-filling', () => {
    const series = MP.numericSeries([
      { value: 1.2, collectedAt: 'a' },
      { value: null, collectedAt: 'b' },
      { value: 3.4, collectedAt: 'c' }
    ]);
    expect(series).toEqual([1.2, 3.4]);
  });
  it('returns [] for non-arrays and skips NaN/Infinity', () => {
    expect(MP.numericSeries(null)).toEqual([]);
    expect(MP.numericSeries([{ value: NaN }, { value: Infinity }, { value: 2 }])).toEqual([2]);
  });
});

describe('formatCollectedAt', () => {
  it('formats a valid ISO timestamp as local HH:MM', () => {
    const out = MP.formatCollectedAt('2026-12-12T18:45:00Z');
    expect(out).toMatch(/^\d{2}:\d{2}$/);
  });
  it('returns empty string for missing or unparseable input', () => {
    expect(MP.formatCollectedAt('')).toBe('');
    expect(MP.formatCollectedAt(null)).toBe('');
    expect(MP.formatCollectedAt('not-a-date')).toBe('');
  });
});
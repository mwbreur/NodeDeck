import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const contract = require('../shared/metrics-contract.js');
const agentMetrics = require('../agent/metrics.js');
const serverMetrics = require('../server/metrics.js');
// Classic script (no bundler): loading it under vitest is safe — the DOM
// wiring is guarded, so only the namespace + pure helpers are exercised.
await import('../metrics-panel.js');

describe('metrics contract (issue #81)', () => {
  it('shared module exposes six frozen metrics with names+units', () => {
    expect(contract.METRICS).toHaveLength(6);
    expect(Object.isFrozen(contract.METRICS)).toBe(true);
    expect([...contract.METRIC_NAMES]).toEqual(['cpu_load', 'memory', 'filesystem', 'network', 'uptime', 'temperature']);
    expect(contract.UNIT_BY_NAME.temperature).toBe('celsius');
  });

  it('agent capabilities ARE the shared contract', () => {
    expect(agentMetrics.CAPABILITIES).toEqual(contract.METRICS);
    expect([...agentMetrics.ALLOWED_NAMES]).toEqual([...contract.METRIC_NAMES]);
  });

  it('server accepted names ARE the shared contract', () => {
    expect([...serverMetrics.METRIC_NAMES]).toEqual([...contract.METRIC_NAMES]);
  });

  it('browser panel list matches the shared module exactly', () => {
    const panel = globalThis.NodeDeckMetricsPanel;
    expect(panel).toBeTruthy();
    // Exact name set AND order — any drift (added/removed/renamed metric) fails here.
    expect(Object.keys(panel.METRIC_LABELS)).toEqual([...contract.METRIC_NAMES]);
    expect(panel.METRIC_LABELS).toEqual(contract.METRIC_LABELS);
  });
});
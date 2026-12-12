import { describe, it, expect, afterEach, vi } from 'vitest';
import { createRequire } from 'node:module';

// Issue #33 acceptance: agent-side metrics collector — wire contract v1,
// the NULL <=> unavailable hard rule, rounding, name normalization and the
// pure /proc/net/dev parser. All sensors are injected; no host reads.
const require = createRequire(import.meta.url);
const {
  PROTOCOL_VERSION, CAPABILITIES, ALLOWED_NAMES, capabilities, createCollector, parseNetDev,
} = require('../agent/metrics.js');

afterEach(() => {
  vi.restoreAllMocks();
});

describe('capabilities contract', () => {
  it('exposes protocol version 1 and the frozen six-capability list', () => {
    expect(PROTOCOL_VERSION).toBe(1);
    expect(CAPABILITIES).toHaveLength(6);
    expect(Object.isFrozen(CAPABILITIES)).toBe(true);
    expect(ALLOWED_NAMES).toEqual(['cpu_load', 'memory', 'filesystem', 'network', 'uptime', 'temperature']);
  });

  it('capabilities() returns plain copies of the contract entries', () => {
    expect(capabilities()).toEqual([
      { name: 'cpu_load', unit: 'ratio', elevated: false },
      { name: 'memory', unit: 'bytes', elevated: false },
      { name: 'filesystem', unit: 'bytes', elevated: false },
      { name: 'network', unit: 'bytes-per-s', elevated: false },
      { name: 'uptime', unit: 'seconds', elevated: false },
      { name: 'temperature', unit: 'celsius', elevated: true },
    ]);
  });

  it('collector.capabilities() matches the module-level contract', () => {
    expect(createCollector({}).capabilities()).toEqual(capabilities());
  });
});

describe('collect entry rule (value null exactly when unavailable)', () => {
  it('finite numbers become available entries with their unit', () => {
    const collector = createCollector({
      names: ['cpu_load'],
      readers: { cpu_load: () => 0.5 },
    });
    expect(collector.collect().metrics.cpu_load).toEqual({ value: 0.5, unit: 'ratio', unavailable: false });
  });

  it('null, NaN, Infinity and throwing readers all degrade to unavailable — never 0', () => {
    const collector = createCollector({
      names: ['cpu_load', 'memory', 'network', 'uptime'],
      readers: {
        cpu_load: () => null,
        memory: () => NaN,
        network: () => Infinity,
        uptime: () => { throw new Error('sensor blew up'); },
      },
    });
    const metrics = collector.collect().metrics;
    for (const name of ['cpu_load', 'memory', 'network', 'uptime']) {
      expect(metrics[name].value).toBeNull();
      expect(metrics[name].unavailable).toBe(true);
    }
    expect(metrics.network.unit).toBe('bytes-per-s');
  });
});

describe('rounding keeps payloads small and stable', () => {
  it('cpu_load rounds to 3 decimals; network and temperature to 1 decimal', () => {
    const collector = createCollector({
      names: ['cpu_load', 'network', 'temperature'],
      readers: {
        cpu_load: () => 0.12345,
        network: () => 12.34,
        temperature: () => 45.67,
      },
    });
    const metrics = collector.collect().metrics;
    expect(metrics.cpu_load.value).toBe(0.123);
    expect(metrics.network.value).toBe(12.3);
    expect(metrics.temperature.value).toBe(45.7);
  });

  it('memory and uptime pass through unrounded', () => {
    const collector = createCollector({
      names: ['memory', 'uptime'],
      readers: { memory: () => 1234.5678, uptime: () => 98765.4321 },
    });
    const metrics = collector.collect().metrics;
    expect(metrics.memory.value).toBe(1234.5678);
    expect(metrics.uptime.value).toBe(98765.4321);
  });
});

describe('name normalization via createCollector', () => {
  it('unknown names are dropped with a warning; duplicates collapse', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const collector = createCollector({ names: ['cpu_load', 'cpu_load', 'bogus'] });
    expect(Object.keys(collector.collect().metrics)).toEqual(['cpu_load']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('bogus');
  });

  it('empty or non-array lists attempt ALL six capabilities', () => {
    const readers = Object.fromEntries(ALLOWED_NAMES.map((n) => [n, () => 1]));
    expect(Object.keys(createCollector({ names: [], readers }).collect().metrics)).toEqual(ALLOWED_NAMES);
    expect(Object.keys(createCollector({ names: 'not-an-array', readers }).collect().metrics)).toEqual(ALLOWED_NAMES);
    expect(Object.keys(createCollector({ readers }).collect().metrics)).toEqual(ALLOWED_NAMES);
  });

  it('a restricted name list limits which metrics appear', () => {
    const collector = createCollector({ names: ['memory'], readers: { memory: () => 4096 } });
    const metrics = collector.collect().metrics;
    expect(Object.keys(metrics)).toEqual(['memory']);
    expect(metrics.memory).toEqual({ value: 4096, unit: 'bytes', unavailable: false });
  });
});

describe('parseNetDev (pure, no Linux files needed)', () => {
  const NET_DEV = [
    'Inter-|   Receive                                                |  Transmit',
    ' face |bytes    packets errs drop fifo frame     bytes    packets errs drop fifo colls carrier',
    '  lo:    100     1    0    0    0     0    200     1    0    0    0     0       0',
    '  eth0:  1000    5    0    0    0     0   2000     7    0    0    0     0       0',
    ' wlan0:  500     2    0    0    0     0    300     3    0    0    0     0       0',
  ].join('\n');

  it('skips headers and loopback, sums rx (field 0) and tx (field 6)', () => {
    expect(parseNetDev(NET_DEV)).toEqual({ rx: 1500, tx: 2300 });
  });

  it('returns null when no real interface is present', () => {
    expect(parseNetDev('Inter-|   Receive |  Transmit\n face |bytes ...')).toBeNull();
    expect(parseNetDev('  lo: 100 1 0 0 0 0 200 1 0 0 0 0 0')).toBeNull();
    expect(parseNetDev('')).toBeNull();
  });
});

describe('collect envelope', () => {
  it('includes protocolVersion 1 and an ISO collectedAt timestamp', () => {
    const collector = createCollector({
      names: ['cpu_load'],
      readers: { cpu_load: () => 0.25 },
    });
    const sample = collector.collect();
    expect(sample.protocolVersion).toBe(1);
    expect(typeof sample.collectedAt).toBe('string');
    expect(sample.collectedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Number.isFinite(Date.parse(sample.collectedAt))).toBe(true);
    expect(sample.metrics.cpu_load.unavailable).toBe(false);
  });
});
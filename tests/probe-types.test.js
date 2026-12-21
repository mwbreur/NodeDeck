import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const shared = require('../shared/probe-types.js');
const services = require('../server/services.js');
const probe = require('../server/probe.js');

describe('probe-type contract (issue #81)', () => {
  it('shared module owns PROBE_TYPES and the default', () => {
    expect(shared.PROBE_TYPES).toEqual(['http', 'tcp', 'dns']);
    expect(Object.isFrozen(shared.PROBE_TYPES)).toBe(true);
    expect(shared.DEFAULT_PROBE_TYPE).toBe('http');
  });

  it('canonical normalize defaults blanks, trims, validates', () => {
    expect(shared.normalizeProbeType(undefined)).toBe('http');
    expect(shared.normalizeProbeType(null)).toBe('http');
    expect(shared.normalizeProbeType('')).toBe('http');
    expect(shared.normalizeProbeType(' TCP ')).toBe('tcp');
    expect(() => shared.normalizeProbeType('smtp')).toThrow(/Unsupported probe type: smtp/);
  });

  it('services wrapper keeps the strict, id-bearing error contract', () => {
    expect(() => services.validateServices(
      [{ id: 'svc1', name: 'S', url: 'http://example/', probeType: 'smtp' }]
    )).toThrow(/Service svc1 has an unsupported probe type: smtp/);
    expect(services.validateServices(
      [{ id: 'svc1', name: 'S', url: 'http://example/' }]
    )[0].probeType).toBe('http');
  });

  it('probe wrapper keeps the null contract', () => {
    expect(probe.PROBE_TYPES).toEqual(['http', 'tcp', 'dns']);
    expect(probe.normalizeProbeType('smtp')).toBeNull();
    expect(probe.normalizeProbeType(' TCP ')).toBe('tcp');
    expect(probe.normalizeProbeType(undefined)).toBe('http');
  });
});
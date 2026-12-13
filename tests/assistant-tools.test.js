import { describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createAssistantTools, AssistantToolError } = require('../server/assistantTools.js');

function fixture(overrides = {}) {
  const deps = {
    getServices: () => [],
    getLatestSamples: () => ({}),
    getSchedulingMetrics: () => ({ ready: true, cycles: 4, inFlight: 0, failures: 0, postCycleFailures: 0 }),
    getRecentIncidents: () => [],
    getAgentStatus: () => ({ reachable: true, version: '1.4.2' }),
    validateServiceConfig: (services) => services.map((service) => ({ id: service.id, findings: [] })),
    runSelfTest: () => ({ status: 'pass', findings: [{ id: 'database.integrity', status: 'pass' }] }),
    ...overrides
  };
  return createAssistantTools(deps);
}

function caughtError(fn) {
  try {
    fn();
    return null;
  } catch (error) {
    return error;
  }
}

describe('assistant tool registry', () => {
  it('exposes every tool with name, description and minimum role', () => {
    const entries = fixture().registry();
    expect(entries.map((entry) => entry.name)).toEqual([
      'list_services', 'recent_samples', 'recent_incidents',
      'scheduler_status', 'agent_status', 'validate_config', 'run_selftest'
    ]);
    for (const entry of entries) {
      expect(typeof entry.description).toBe('string');
      expect(['viewer', 'operator', 'admin']).toContain(entry.role);
    }
    expect(entries.find((e) => e.name === 'run_selftest').role).toBe('admin');
    expect(entries.find((e) => e.name === 'validate_config').role).toBe('operator');
  });

  it('rejects unknown tools with TOOL_NOT_ALLOWED', () => {
    const error = caughtError(() => fixture().run('drop_database', {}, { role: 'admin' }));
    expect(error).toBeInstanceOf(AssistantToolError);
    expect(error.code).toBe('TOOL_NOT_ALLOWED');
  });

  it('list_services returns only id/name/url/intervalMs/tags and caps at 200 entries', () => {
    const services = Array.from({ length: 250 }, (_, i) => ({
      id: `s${i}`, name: `S${i}`, url: 'http://x/', intervalMs: 1000,
      tags: [], secret: 'SHOULD-NOT-APPEAR', apiKey: 'leak'
    }));
    const result = fixture({ getServices: () => services }).run('list_services', {}, { role: 'viewer' });
    expect(result.services).toHaveLength(200);
    expect(result.capped).toBe(true);
    expect(result.total).toBe(250);
    expect(Object.keys(result.services[0])).toEqual(['id', 'name', 'url', 'intervalMs', 'tags']);
    expect(JSON.stringify(result)).not.toContain('SHOULD-NOT-APPEAR');
  });

  it('recent_samples filters by serviceId and honours limit', () => {
    const samples = {
      router: { checkedAt: '2026-12-12T12:00:00.000Z', status: 'up', latencyMs: 12 },
      nas: { checkedAt: '2026-12-12T12:00:01.000Z', status: 'down', latencyMs: null, banner: '<script>x</script>' }
    };
    const tools = fixture({ getLatestSamples: () => samples });
    const all = tools.run('recent_samples', { limit: 50 }, { role: 'viewer' });
    expect(all.samples.map((s) => s.serviceId)).toEqual(['nas', 'router']); // deterministic ordering
    expect(all.samples[0]).toMatchObject({ status: 'down', latencyMs: null });
    const filtered = tools.run('recent_samples', { serviceId: 'router' }, { role: 'viewer' });
    expect(filtered.samples).toHaveLength(1);
    expect(filtered.samples[0].serviceId).toBe('router');
  });

  it('rejects bad argument types and oversized strings with INVALID_ARGUMENT', () => {
    const tools = fixture();
    const cases = [
      () => tools.run('recent_samples', { limit: '5' }, { role: 'viewer' }),
      () => tools.run('recent_samples', { limit: 51 }, { role: 'viewer' }),
      () => tools.run('recent_samples', { limit: 0 }, { role: 'viewer' }),
      () => tools.run('recent_samples', { serviceId: 'x'.repeat(129) }, { role: 'viewer' }),
      () => tools.run('recent_incidents', { limit: 2.5 }, { role: 'viewer' }),
      () => tools.run('list_services', { unexpected: 1 }, { role: 'viewer' }),
      () => tools.run('list_services', [1, 2], { role: 'viewer' })
    ];
    for (const fn of cases) {
      const error = caughtError(fn);
      expect(error).toBeInstanceOf(AssistantToolError);
      expect(error.code).toBe('INVALID_ARGUMENT');
    }
  });

  it('rejects prototype-pollution keys with INVALID_ARGUMENT', () => {
    const tools = fixture();
    const poisoned = JSON.parse('{"__proto__":{"polluted":true}}');
    expect(Object.keys(poisoned)).toContain('__proto__');
    const error = caughtError(() => tools.run('recent_samples', poisoned, { role: 'viewer' }));
    expect(error.code).toBe('INVALID_ARGUMENT');
    const ctor = JSON.parse('{"constructor":{"x":1}}');
    expect(caughtError(() => tools.run('recent_incidents', ctor, { role: 'viewer' })).code).toBe('INVALID_ARGUMENT');
    expect({}.polluted).toBeUndefined();
  });

  it('scheduler_status exposes numbers only', () => {
    const result = fixture({
      getSchedulingMetrics: () => ({ ready: true, cycles: '7', inFlight: NaN, failures: 'oops', postCycleFailures: 2 })
    }).run('scheduler_status', {}, { role: 'viewer' });
    expect(result).toEqual({ ready: true, cycles: 7, inFlight: null, failures: null, postCycleFailures: 2 });
  });

  it('agent_status bounds the version string', () => {
    const result = fixture({ getAgentStatus: () => ({ reachable: true, version: 'v'.repeat(200) }) })
      .run('agent_status', {}, { role: 'viewer' });
    expect(result.reachable).toBe(true);
    expect(result.version).toHaveLength(64);
  });

  it('enforces roles: a viewer cannot run operator or admin tools', () => {
    const tools = fixture();
    expect(caughtError(() => tools.run('validate_config',
      { services: [{ id: 'a', url: 'http://example.invalid/' }] }, { role: 'viewer' })).code).toBe('TOOL_NOT_ALLOWED');
    expect(caughtError(() => tools.run('run_selftest', {}, { role: 'operator' })).code).toBe('TOOL_NOT_ALLOWED');
    expect(caughtError(() => tools.run('list_services', {}, { role: 'stranger' })).code).toBe('TOOL_NOT_ALLOWED');
  });

  it('run_selftest requires approvedDiagnostics and otherwise yields CONFIRMATION_REQUIRED', () => {
    const tools = fixture();
    const error = caughtError(() => tools.run('run_selftest', {}, { role: 'admin' }));
    expect(error).toBeInstanceOf(AssistantToolError);
    expect(error.code).toBe('CONFIRMATION_REQUIRED');
    const report = tools.run('run_selftest', {}, { role: 'admin', approvedDiagnostics: true });
    expect(report.status).toBe('pass');
    expect(report.findings[0].id).toBe('database.integrity');
  });

  it('validate_config runs through the injected validator without mutating input', () => {
    const services = Object.freeze([{ id: 'router', url: 'http://192.0.2.1/', intervalMs: 60_000 }]);
    const validator = vi.fn(() => [{ id: 'router', findings: [{ id: 'config.timeout_missing', severity: 'warning' }] }]);
    const result = fixture({ validateServiceConfig: validator }).run('validate_config', { services }, { role: 'operator' });
    expect(validator).toHaveBeenCalledWith(services);
    expect(result.count).toBe(1);
    expect(result.findings[0].findings[0].id).toBe('config.timeout_missing');
    expect(services).toHaveLength(1); // untouched
    expect(caughtError(() => fixture().run('validate_config',
      { services: Array.from({ length: 51 }, (_, i) => ({ id: `s${i}` })) }, { role: 'operator' })).code)
      .toBe('INVALID_ARGUMENT');
  });

  it('caps serialized output around 16KB with a truncation marker', () => {
    const huge = {
      status: 'fail',
      findings: Array.from({ length: 400 }, (_, i) => ({
        id: `finding.${i}`, component: 'probe', status: 'failure', severity: 'critical',
        summary: 'x'.repeat(200), evidence: { detail: 'y'.repeat(100) }
      }))
    };
    const result = fixture({ runSelfTest: () => huge }).run('run_selftest', {}, { role: 'admin', approvedDiagnostics: true });
    expect(result.truncated).toBe(true);
    expect(result.marker).toBe('[truncated]');
    expect(Buffer.byteLength(result.preview, 'utf8')).toBeLessThanOrEqual(16 * 1024);
  });

  it('missing dependencies degrade to empty results instead of throwing', () => {
    const bare = createAssistantTools({});
    expect(bare.run('list_services', {}, { role: 'viewer' })).toMatchObject({ services: [], total: 0 });
    expect(bare.run('scheduler_status', {}, { role: 'viewer' }).ready).toBe(false);
  });

  it('AssistantToolError carries a machine-readable code', () => {
    const error = new AssistantToolError('TOOL_NOT_ALLOWED', 'nope');
    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe('TOOL_NOT_ALLOWED');
  });
});
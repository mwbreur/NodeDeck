import { describe, it, expect, afterEach } from 'vitest';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { createRequire } from 'node:module';

// Issue #65 acceptance: discovery proposals carry an inferred probe type and
// the scheduler probes each service with a matching transport — TCP connect
// checks, DNS queries and HTTP GETs instead of blanket HTTP fetches. Legacy
// services without a probe type stay HTTP; unsupported values are refused
// loudly instead of silently probed.
const require = createRequire(import.meta.url);
const { validateServices, inspectServices } = require('../server/services.js');
const { probe, normalizeProbeType, PROBE_TYPES } = require('../server/probe.js');

// Deterministic DNS stub injected through probe()'s resolver factory option:
// resolve() answers NS records when __dnsMode is 'ok', otherwise fails like a
// dead resolver would.
let dnsMode = 'fail';
function stubResolverFactory() {
  return {
    setServers() { /* recorded only */ },
    cancel() { /* no-op */ },
    async resolve() {
      if (dnsMode === 'ok') return ['ns1.example.test.'];
      const error = new Error('query failed');
      error.code = 'ECONNREFUSED';
      throw error;
    }
  };
}

const cleanup = [];
afterEach(async () => {
  while (cleanup.length) {
    const server = cleanup.pop();
    await new Promise((resolve) => server.close(resolve));
  }
  dnsMode = 'fail';
});

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function service(overrides) {
  return { id: 'svc', name: 'svc', url: 'http://127.0.0.1:9', intervalMs: 5000, ...overrides };
}

describe('probe type validation', () => {
  it('keeps tcp/dns probe types and defaults legacy entries to http', () => {
    const validated = validateServices([
      { id: 'ssh', name: 'SSH', url: 'http://192.168.1.10:22', probeType: 'tcp' },
      { id: 'dns', name: 'DNS', url: 'http://192.168.1.2:53', probeType: 'DNS' },
      { id: 'web', name: 'Web', url: 'http://192.168.1.20:80' }
    ]);
    expect(validated.map((entry) => entry.probeType)).toEqual(['tcp', 'dns', 'http']);
    expect(PROBE_TYPES).toEqual(['http', 'tcp', 'dns']);
  });

  it('rejects unsupported probe types with an explicit reason', () => {
    expect(() => validateServices([
      { id: 'x', name: 'x', url: 'http://192.168.1.9:80', probeType: 'udp' }
    ])).toThrow(/unsupported probe type: udp/);
  });

  it('flags bad probe types during inspection instead of throwing', () => {
    const result = inspectServices([
      { id: 'good', name: 'good', url: 'http://192.168.1.9:80', intervalMs: 5000, probeType: 'tcp' },
      { id: 'bad', name: 'bad', url: 'http://192.168.1.9:80', intervalMs: 5000, probeType: 'ws' }
    ]);
    expect(result.valid).toBe(false);
    expect(result.issues).toContainEqual({ index: 1, code: 'INVALID_PROBE_TYPE' });
  });

  it('normalizeProbeType maps blanks to http and refuses junk', () => {
    expect(normalizeProbeType(undefined)).toBe('http');
    expect(normalizeProbeType(null)).toBe('http');
    expect(normalizeProbeType('')).toBe('http');
    expect(normalizeProbeType(' TCP ')).toBe('tcp');
    expect(normalizeProbeType('smtp')).toBeNull();
  });
});

describe('probe dispatch', () => {
  it('probes tcp services with a TCP connect check', async () => {
    const server = createTcpServer();
    cleanup.push(server);
    const port = await listen(server);
    const sample = await probe(service({ url: `http://127.0.0.1:${port}`, probeType: 'tcp' }));
    expect(sample.state).toBe('up');
    expect(sample.statusCode).toBeNull();
  });

  it('marks tcp services unreachable when nothing listens', async () => {
    const server = createTcpServer();
    cleanup.push(server);
    const port = await listen(server);
    await new Promise((resolve) => server.close(resolve)); // free the port again
    const sample = await probe(service({ url: `http://127.0.0.1:${port}`, probeType: 'tcp' }));
    expect(sample.state).toBe('unreachable');
    expect(sample.error).toBe('connection-failed');
  });

  it('probes dns services against the resolver at their host', async () => {
    dnsMode = 'ok';
    const up = await probe(
      service({ url: 'http://192.168.1.2:53', probeType: 'dns' }),
      undefined,
      { dnsResolverFactory: stubResolverFactory }
    );
    expect(up.state).toBe('up');
    dnsMode = 'fail';
    const failed = await probe(
      service({ url: 'http://192.168.1.2:53', probeType: 'dns' }),
      undefined,
      { dnsResolverFactory: stubResolverFactory }
    );
    expect(failed.state).toBe('unreachable');
    expect(failed.error).toBe('dns-query-failed');
  });

  it('keeps legacy services on the HTTP path', async () => {
    const server = createHttpServer((_req, res) => {
      res.writeHead(204);
      res.end();
    });
    cleanup.push(server);
    const port = await listen(server);
    const sample = await probe(service({ url: `http://127.0.0.1:${port}` }));
    expect(sample.state).toBe('up');
    expect(sample.statusCode).toBe(204);
  });

  it('refuses unsupported probe types instead of probing them as HTTP', async () => {
    const sample = await probe(service({ url: 'http://127.0.0.1:9', probeType: 'udp' }));
    expect(sample.state).toBe('unreachable');
    expect(sample.error).toBe('unsupported-probe-type');
  });
});
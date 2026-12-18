'use strict';

// Typed probe dispatch (issue #65). Services carry an optional probeType:
//   http -> HTTP(S) GET         (default; backward compatible with legacy rows)
//   tcp  -> TCP connect check   (host/port parsed from the service URL)
//   dns  -> DNS query           (resolver addressed at the service host)
// Pure: returns a sample and never mutates storage — the scheduler persists
// samples through the store. Unsupported probe types are rejected explicitly
// instead of being silently probed as HTTP.

const net = require('node:net');
const dns = require('node:dns');

const PROBE_TIMEOUT_MS = 4_000;
const PROBE_TYPES = ['http', 'tcp', 'dns'];

// Liveness query for dns services: ask the resolver for the root NS record
// set. A NOERROR answer proves the responder actually speaks DNS.
const DNS_LIVENESS_NAME = '.';
const DNS_LIVENESS_TYPE = 'NS';

// Injectable resolver factory (issue #65): production uses node:dns directly;
// tests pass a stub so DNS dispatch stays deterministic without network access.
function defaultResolverFactory() {
  return new dns.promises.Resolver();
}

// Missing/blank probeType stays backward compatible with legacy HTTP configs.
// Returns null when a value is present but unsupported.
function normalizeProbeType(value) {
  if (value === undefined || value === null) return 'http';
  const normalized = String(value).trim().toLowerCase();
  if (normalized === '') return 'http';
  return PROBE_TYPES.includes(normalized) ? normalized : null;
}

// Host/port parsed from a service URL; brackets stripped for IPv6 literals.
// Ports absent fall back to the scheme default (https 443, else 80).
function endpointFromUrl(url) {
  const parsed = new URL(url);
  let host = parsed.hostname;
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  const port = parsed.port !== '' ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80);
  return { host, port };
}

function unreachableSample(service, startedAt, error) {
  return {
    id: service.id,
    state: 'unreachable',
    statusCode: null,
    latencyMs: Date.now() - startedAt,
    error,
    checkedAt: new Date().toISOString()
  };
}

async function probeHttp(service, startedAt, signal) {
  if (signal && signal.aborted) {
    return unreachableSample(service, startedAt, 'timeout');
  }
  try {
    const response = await fetch(service.url, {
      method: 'GET',
      redirect: 'manual',
      cache: 'no-store',
      signal,
      headers: { 'User-Agent': 'NodeDeck-Monitor/0.1' }
    });
    const sample = {
      id: service.id,
      state: response.status >= 200 && response.status < 400 ? 'up' : 'down',
      statusCode: response.status,
      latencyMs: Date.now() - startedAt,
      checkedAt: new Date().toISOString()
    };
    if (response.body) await response.body.cancel().catch(() => {});
    return sample;
  } catch (error) {
    return unreachableSample(service, startedAt, error.name === 'AbortError' ? 'timeout' : 'connection-failed');
  }
}

// TCP-connect check: success means something listens on host:port.
function probeTcp(service, startedAt, signal) {
  // An already-aborted signal never replays its 'abort' event, so the listener
  // below would never fire — bail out immediately instead (#71 hardening).
  if (signal && signal.aborted) {
    return Promise.resolve(unreachableSample(service, startedAt, 'timeout'));
  }
  let endpoint;
  try {
    endpoint = endpointFromUrl(service.url);
  } catch {
    return Promise.resolve(unreachableSample(service, startedAt, 'invalid-url'));
  }
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: endpoint.host, port: endpoint.port });
    let settled = false;
    function finish(state, error) {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onExternalAbort);
      socket.destroy();
      const sample = {
        id: service.id,
        state,
        statusCode: null,
        latencyMs: Date.now() - startedAt,
        checkedAt: new Date().toISOString()
      };
      if (error) sample.error = error;
      resolve(sample);
    }
    function onExternalAbort() {
      finish('unreachable', 'timeout');
    }
    signal.addEventListener('abort', onExternalAbort, { once: true });
    socket.setTimeout(PROBE_TIMEOUT_MS, () => finish('unreachable', 'timeout'));
    socket.once('connect', () => finish('up'));
    socket.once('error', (err) => {
      finish('unreachable', err && err.code === 'ETIMEDOUT' ? 'timeout' : 'connection-failed');
    });
  });
}

// DNS query against the resolver hosted at the service URL's hostname.
async function probeDns(service, startedAt, signal, resolverFactory) {
  if (signal && signal.aborted) {
    return unreachableSample(service, startedAt, 'timeout');
  }
  let endpoint;
  try {
    endpoint = endpointFromUrl(service.url);
  } catch {
    return unreachableSample(service, startedAt, 'invalid-url');
  }
  const resolver = (resolverFactory || defaultResolverFactory)();
  resolver.setServers([endpoint.host]);
  const onExternalAbort = () => {
    try { resolver.cancel(); } catch { /* resolver may already be finished */ }
  };
  signal.addEventListener('abort', onExternalAbort, { once: true });
  try {
    await resolver.resolve(DNS_LIVENESS_NAME, DNS_LIVENESS_TYPE);
    return {
      id: service.id,
      state: 'up',
      statusCode: null,
      latencyMs: Date.now() - startedAt,
      checkedAt: new Date().toISOString()
    };
  } catch (error) {
    const timedOut = signal.aborted || Boolean(error && (error.name === 'AbortError' || error.code === 'ETIMEOUT'));
    return unreachableSample(service, startedAt, timedOut ? 'timeout' : 'dns-query-failed');
  } finally {
    signal.removeEventListener('abort', onExternalAbort);
  }
}

async function probe(service, externalSignal, options = {}) {
  const started = Date.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    // Fire-and-forget signals that are ALREADY aborted never emit another
    // 'abort' event; short-circuit so the probe doesn't burn its full timeout
    // window on a request the caller has already cancelled (#71 hardening).
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  try {
    const probeType = normalizeProbeType(service.probeType);
    if (probeType === null) {
      return unreachableSample(service, started, 'unsupported-probe-type');
    }
    // Await INSIDE the try: an async function's finally block runs when the
    // return statement executes, not when the returned promise settles -- a
    // bare `return probeX(...)` would clear the timeout and detach the abort
    // listener before the probe finishes, disabling BOTH cancellation paths
    // (a silent endpoint then hangs forever and blocks scheduler.stop()).
    let sample;
    if (probeType === 'tcp') sample = await probeTcp(service, started, controller.signal);
    else if (probeType === 'dns') sample = await probeDns(service, started, controller.signal, options.dnsResolverFactory);
    else sample = await probeHttp(service, started, controller.signal);
    return sample;
  } finally {
    clearTimeout(timeout);
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
  }
}

module.exports = { probe, PROBE_TIMEOUT_MS, PROBE_TYPES, normalizeProbeType };
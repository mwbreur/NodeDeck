'use strict';

// One HTTP(S) probe against a single service. Pure: it returns a sample and
// never mutates storage — the scheduler persists samples through the store.

const PROBE_TIMEOUT_MS = 4_000;

async function probe(service, externalSignal) {
  const started = Date.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  const onExternalAbort = () => controller.abort();
  if (externalSignal) externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  let sample;
  try {
    const response = await fetch(service.url, {
      method: 'GET',
      redirect: 'manual',
      cache: 'no-store',
      signal: controller.signal,
      headers: { 'User-Agent': 'NodeDeck-Monitor/0.1' }
    });
    sample = {
      id: service.id,
      state: response.status >= 200 && response.status < 400 ? 'up' : 'down',
      statusCode: response.status,
      latencyMs: Date.now() - started,
      checkedAt: new Date().toISOString()
    };
    if (response.body) await response.body.cancel().catch(() => {});
  } catch (error) {
    sample = {
      id: service.id,
      state: 'unreachable',
      statusCode: null,
      latencyMs: Date.now() - started,
      error: error.name === 'AbortError' ? 'timeout' : 'connection-failed',
      checkedAt: new Date().toISOString()
    };
  } finally {
    clearTimeout(timeout);
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
  }
  return sample;
}

module.exports = { probe, PROBE_TIMEOUT_MS };
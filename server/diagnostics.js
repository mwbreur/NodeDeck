'use strict';

// Bounded internal metrics snapshot for NodeDeck (issue #39).
//
// Redaction guarantee: the snapshot is built exclusively from whitelisted
// counters and process statistics — never from stored values, configuration,
// request data or environment variables — so no secret can leak through it.
// redact() additionally strips any key outside DIAGNOSTIC_FIELDS as a
// defensive second pass. Event-loop lag is sampled by an unref'd 1-second
// timer owned by start()/stop(); shutdown calls stop() so the interval never
// outlives the process.

const DIAGNOSTIC_FIELDS = Object.freeze([
  'uptimeMs',
  'schemaVersion',
  'services',
  'historySamples',
  'firings',
  'incidents',
  'topologyNodes',
  'topologyEdges',
  'eventLoopLagMs',
  'memoryMB'
]);

function round1(n) {
  return Math.round(n * 10) / 10;
}

function createDiagnostics(options = {}) {
  const db = options.db;
  const getSchemaVersion = typeof options.getSchemaVersion === 'function'
    ? options.getSchemaVersion
    : () => null;
  const startedAtMs = Date.now();
  let lastTickMs = Date.now();
  let lastLagMs = 0;
  let timer = null;

  function count(table) {
    try {
      return db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c;
    } catch {
      return 0;
    }
  }

  // One lag sample: how far the 1s tick drifted past its expected deadline.
  function sampleLag() {
    const now = Date.now();
    lastLagMs = Math.max(0, now - lastTickMs - 1000);
    lastTickMs = now;
    return lastLagMs;
  }

  function snapshot() {
    const mem = process.memoryUsage();
    return {
      uptimeMs: Date.now() - startedAtMs,
      schemaVersion: getSchemaVersion(),
      services: count('services'),
      historySamples: count('history_samples'),
      firings: count('rule_firings'),
      incidents: count('incidents'),
      topologyNodes: count('topology_nodes'),
      topologyEdges: count('topology_edges'),
      eventLoopLagMs: lastLagMs,
      memoryMB: { rss: round1(mem.rss / 1048576), heapUsed: round1(mem.heapUsed / 1048576) }
    };
  }

  // Defensive whitelist pass: only DIAGNOSTIC_FIELDS survive.
  function redact(value) {
    const out = {};
    for (const key of DIAGNOSTIC_FIELDS) {
      if (value && Object.prototype.hasOwnProperty.call(value, key)) out[key] = value[key];
    }
    return out;
  }

  function start() {
    if (timer) return;
    lastTickMs = Date.now();
    timer = setInterval(sampleLag, 1000);
    if (timer.unref) timer.unref();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return { snapshot, redact, start, stop, sampleLag };
}

module.exports = { createDiagnostics, DIAGNOSTIC_FIELDS };
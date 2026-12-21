'use strict';

// Host metrics collection for NodeDeck (issue #33). Polls each monitored
// agent's /metrics endpoints over plain HTTP, negotiates the wire contract
// (protocol version + capability list), stores raw per-sample rows with
// honest NULLs for unavailable sensors (never coerced to 0), and rolls raw
// data up through hourly and daily aggregates with configurable retention.
//
// Wire contract v1 (agents report this shape):
//   GET <baseUrl>/metrics/capabilities ->
//     { protocolVersion: 1, enabled: true, capabilities: [{ name, unit, elevated }] }
//   GET <baseUrl>/metrics/sample ->
//     { protocolVersion: 1, collectedAt: ISO string,
//       metrics: { <name>: { value: number|null, unit, unavailable: boolean } } }
// RULE: value is null exactly when unavailable is true; a missing sensor is
// stored as NULL, never as 0. Unknown metric names are rejected outright.
//
// Failure policy: every negotiation/schema violation raises a typed
// MetricsError and NO rows are written (validation completes before the
// transaction opens, so a rejected sample can never land partially).
//
// Auditing: capability negotiation is audited once per service (best effort —
// telemetry is not security-sensitive, so an audit outage degrades logging
// but never blocks collection). Per-sample collection is deliberately NOT
// audited: at interval cadence it would flood the audit log.
//
// Dependency-light: node builtins only. The transport is injectable
// (fetchImpl) so tests and schedulers can run without network access.

const PROTOCOL_VERSION = 1;

// The only metric names the server accepts; anything else is rejected.
// Canonical list from shared/metrics-contract.js (issue #81).
const { METRIC_NAMES } = require('../shared/metrics-contract.js');

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

const DEFAULT_METRICS_CONFIG = {
  enabled: false,
  intervalMs: 60_000,
  jitterMs: 5_000,
  maxConcurrency: 4,
  requestTimeoutMs: 5_000,
  maxPayloadBytes: 65_536,
  rawRetentionHours: 24,
  hourRetentionDays: 7,
  dayRetentionDays: 90,
};

const HISTORY_DEFAULT_LIMIT = 500;
const HISTORY_MAX_LIMIT = 5_000;
const USER_AGENT = 'NodeDeck-Monitor/0.1';

class MetricsError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'MetricsError';
    this.status = status || 400;
  }
}

function parseMs(value) {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : NaN;
}

function isoFromMs(ms) {
  return new Date(ms).toISOString();
}

function hourFloorMs(ms) {
  return Math.floor(ms / HOUR_MS) * HOUR_MS;
}

function dayFloorMs(ms) {
  return Math.floor(ms / DAY_MS) * DAY_MS;
}

// Fetch JSON with a hard timeout and a payload-size cap. Rejects on transport
// failure, non-2xx status, oversized declared Content-Length, oversized body
// or unparsable JSON — all as typed MetricsError so callers see one error class.
async function fetchJson(url, { timeoutMs, maxPayloadBytes, fetchImpl }) {
  const impl = fetchImpl || globalThis.fetch;
  if (typeof impl !== 'function') {
    throw new MetricsError('No fetch implementation available for metrics collection.', 500);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await impl(url, {
      method: 'GET',
      redirect: 'manual',
      cache: 'no-store',
      signal: controller.signal,
      headers: { 'User-Agent': USER_AGENT },
    });
    if (!response || !response.ok) {
      throw new MetricsError(`Agent responded with HTTP ${response ? response.status : 0}`, 502);
    }
    const headers = response.headers && typeof response.headers.get === 'function' ? response.headers : null;
    const declaredHeader = headers ? headers.get('content-length') : null;
    const declared = declaredHeader != null ? Number(declaredHeader) : NaN;
    if (Number.isFinite(declared) && declared > maxPayloadBytes) {
      throw new MetricsError(`Payload exceeds limit (${maxPayloadBytes} bytes)`, 413);
    }
    const text = await response.text();
    if (Buffer.byteLength(text) > maxPayloadBytes) {
      throw new MetricsError(`Payload exceeds limit (${maxPayloadBytes} bytes)`, 413);
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new MetricsError('Agent returned invalid JSON', 502);
    }
  } finally {
    clearTimeout(timer);
  }
}

// Validate + normalise a capabilities payload. Duplicates are tolerated
// (first wins); unknown names are rejected because the contract limits them.
function validateCapabilitiesPayload(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new MetricsError('Capabilities payload must be an object', 422);
  }
  if (payload.protocolVersion !== PROTOCOL_VERSION) {
    throw new MetricsError(`Unsupported protocol version ${payload.protocolVersion}`, 502);
  }
  if (payload.enabled !== true) {
    throw new MetricsError('Agent reports metrics disabled', 502);
  }
  if (!Array.isArray(payload.capabilities)) {
    throw new MetricsError('Capabilities must be an array', 422);
  }
  const seen = new Set();
  const out = [];
  for (const cap of payload.capabilities) {
    if (!cap || typeof cap !== 'object') {
      throw new MetricsError('Capability entries must be objects', 422);
    }
    if (!METRIC_NAMES.includes(cap.name)) {
      throw new MetricsError(`Unknown metric name '${cap.name}'`, 422);
    }
    if (seen.has(cap.name)) continue;
    seen.add(cap.name);
    out.push({
      name: cap.name,
      unit: typeof cap.unit === 'string' ? cap.unit : null,
      elevated: cap.elevated === true,
    });
  }
  return out;
}

// Validate + normalise a sample payload. Enforces the NULL <=> unavailable
// rule strictly: an unavailable sensor must carry value null (undefined is
// tolerated and normalised to null); an available sensor must carry a finite
// number. Every entry is checked before any write happens.
function validateSamplePayload(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new MetricsError('Sample payload must be an object', 422);
  }
  if (payload.protocolVersion !== PROTOCOL_VERSION) {
    throw new MetricsError(`Unsupported protocol version ${payload.protocolVersion}`, 502);
  }
  const collectedMs = parseMs(payload.collectedAt);
  if (!Number.isFinite(collectedMs)) {
    throw new MetricsError('collectedAt must be an ISO timestamp', 422);
  }
  if (!payload.metrics || typeof payload.metrics !== 'object' || Array.isArray(payload.metrics)) {
    throw new MetricsError('metrics must be an object', 422);
  }
  const entries = [];
  for (const [name, entry] of Object.entries(payload.metrics)) {
    if (!METRIC_NAMES.includes(name)) {
      throw new MetricsError(`Unknown metric name '${name}'`, 422);
    }
    if (!entry || typeof entry !== 'object') {
      throw new MetricsError(`Metric '${name}' entry must be an object`, 422);
    }
    const unit = typeof entry.unit === 'string' ? entry.unit : null;
    if (entry.unavailable === true) {
      if (entry.value !== null && entry.value !== undefined) {
        throw new MetricsError(`Metric '${name}' is unavailable but carries a value`, 422);
      }
      entries.push({ name, value: null, unit });
    } else {
      if (typeof entry.value !== 'number' || !Number.isFinite(entry.value)) {
        throw new MetricsError(`Metric '${name}' must carry a finite number when available`, 422);
      }
      entries.push({ name, value: entry.value, unit });
    }
  }
  return { collectedAt: payload.collectedAt, entries };
}

function createMetrics(options) {
  const {
    db,
    audit = null,
    config = {},
    fetchImpl = null,
    now = () => new Date(),
  } = options || {};

  const cfg = { ...DEFAULT_METRICS_CONFIG, ...(config && config.metrics) };
  const capabilityCache = new Map(); // serviceId -> { capabilities, negotiatedAt }

  function requireText(value, label) {
    if (typeof value !== 'string' || value.trim() === '') {
      throw new MetricsError(`${label} is required`, 400);
    }
    return value.trim();
  }

  function auditNegotiation(serviceId, capabilityCount) {
    if (!audit) return;
    try {
      audit.record({
        actor: 'system',
        action: 'metrics.capabilities',
        target: serviceId,
        detail: { protocolVersion: PROTOCOL_VERSION, capabilityCount },
      });
    } catch {
      // Telemetry is not security-sensitive: an audit outage degrades the
      // negotiation log but never blocks metric collection itself.
    }
  }

  // --- negotiation ---------------------------------------------------------

  async function negotiateCapabilities(serviceId, base) {
    const cached = capabilityCache.get(serviceId);
    if (cached) return cached.capabilities;
    const payload = await fetchJson(`${base}/metrics/capabilities`, {
      timeoutMs: cfg.requestTimeoutMs,
      maxPayloadBytes: cfg.maxPayloadBytes,
      fetchImpl,
    });
    const capabilities = validateCapabilitiesPayload(payload);
    capabilityCache.set(serviceId, { capabilities, negotiatedAt: isoFromMs(now().getTime()) });
    auditNegotiation(serviceId, capabilities.length);
    return capabilities;
  }

  // --- collection ------------------------------------------------------------

  // Fetch capabilities (cached per service) + one sample, validate everything,
  // then insert raw rows in a single transaction. Returns
  // { stored, unavailable }. Any failure raises MetricsError with zero writes.
  async function collect(serviceId, baseUrl) {
    if (!cfg.enabled) throw new MetricsError('Host metrics collection is disabled', 409);
    const svc = requireText(serviceId, 'serviceId');
    const base = requireText(baseUrl, 'baseUrl').replace(/\/+$/, '');
    await negotiateCapabilities(serviceId, base);
    const payload = await fetchJson(`${base}/metrics/sample`, {
      timeoutMs: cfg.requestTimeoutMs,
      maxPayloadBytes: cfg.maxPayloadBytes,
      fetchImpl,
    });
    const { collectedAt, entries } = validateSamplePayload(payload);
    db.exec('BEGIN');
    try {
      const stmt = db.prepare(
        "INSERT INTO host_metrics (service_id, metric, value, unit, collected_at, tier) VALUES (?, ?, ?, ?, ?, 'raw')"
      );
      for (const entry of entries) {
        stmt.run(svc, entry.name, entry.value, entry.unit, collectedAt);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    const unavailable = entries.filter((entry) => entry.value === null).map((entry) => entry.name);
    return { stored: entries.length, unavailable };
  }

  // --- downsampling + retention ---------------------------------------------

  function summarize(values) {
    if (values.length === 0) return { avg: null, min: null, max: null };
    const sum = values.reduce((acc, v) => acc + v, 0);
    return {
      avg: sum / values.length,
      min: Math.min(...values),
      max: Math.max(...values),
    };
  }

  // Raw -> hour. Buckets are keyed by (service, metric, hour floor); existing
  // hour rows for touched buckets are replaced, so repeated runs are idempotent.
  function aggregateRawIntoHours() {
    const rows = db.prepare("SELECT service_id, metric, value, collected_at FROM host_metrics WHERE tier = 'raw'").all();
    const buckets = new Map();
    for (const row of rows) {
      const ms = parseMs(row.collected_at);
      if (!Number.isFinite(ms)) continue; // unparsable timestamps cannot be bucketed
      const key = `${row.service_id}|${row.metric}|${hourFloorMs(ms)}`;
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = { serviceId: row.service_id, metric: row.metric, startMs: hourFloorMs(ms), values: [], samples: 0 };
        buckets.set(key, bucket);
      }
      bucket.samples += 1;
      if (row.value !== null && typeof row.value === 'number') bucket.values.push(row.value);
    }
    const del = db.prepare("DELETE FROM metric_aggregates WHERE tier = 'hour' AND service_id = ? AND metric = ? AND bucket_start = ?");
    const ins = db.prepare(
      "INSERT INTO metric_aggregates (service_id, metric, bucket_start, bucket_end, avg, min, max, samples, tier) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'hour')"
    );
    let inserted = 0;
    for (const bucket of buckets.values()) {
      const startIso = isoFromMs(bucket.startMs);
      del.run(bucket.serviceId, bucket.metric, startIso);
      const stats = summarize(bucket.values);
      ins.run(bucket.serviceId, bucket.metric, startIso, isoFromMs(bucket.startMs + HOUR_MS),
        stats.avg, stats.min, stats.max, bucket.samples);
      inserted += 1;
    }
    return inserted;
  }

  // Hour -> day. Weighted mean over non-null hourly avgs (weighted by their
  // sample counts); min/max taken over non-null hourly extremes. Buckets with
  // only unavailable samples stay NULL instead of inventing numbers.
  function aggregateHoursIntoDays() {
    const rows = db.prepare(
      "SELECT service_id, metric, bucket_start, avg, min, max, samples FROM metric_aggregates WHERE tier = 'hour'"
    ).all();
    const buckets = new Map();
    for (const row of rows) {
      const ms = parseMs(row.bucket_start);
      if (!Number.isFinite(ms)) continue;
      const key = `${row.service_id}|${row.metric}|${dayFloorMs(ms)}`;
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = { serviceId: row.service_id, metric: row.metric, startMs: dayFloorMs(ms), samples: 0,
          weightedSum: 0, weightSamples: 0, min: null, max: null };
        buckets.set(key, bucket);
      }
      bucket.samples += row.samples;
      if (row.avg !== null && typeof row.avg === 'number') {
        bucket.weightedSum += row.avg * row.samples;
        bucket.weightSamples += row.samples;
        if (bucket.min === null || row.min < bucket.min) bucket.min = row.min;
        if (bucket.max === null || row.max > bucket.max) bucket.max = row.max;
      }
    }
    const del = db.prepare("DELETE FROM metric_aggregates WHERE tier = 'day' AND service_id = ? AND metric = ? AND bucket_start = ?");
    const ins = db.prepare(
      "INSERT INTO metric_aggregates (service_id, metric, bucket_start, bucket_end, avg, min, max, samples, tier) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'day')"
    );
    let inserted = 0;
    for (const bucket of buckets.values()) {
      const startIso = isoFromMs(bucket.startMs);
      del.run(bucket.serviceId, bucket.metric, startIso);
      const avg = bucket.weightSamples > 0 ? bucket.weightedSum / bucket.weightSamples : null;
      ins.run(bucket.serviceId, bucket.metric, startIso, isoFromMs(bucket.startMs + DAY_MS),
        avg, bucket.min, bucket.max, bucket.samples);
      inserted += 1;
    }
    return inserted;
  }

  function prune(nowMs) {
    const rawCutoff = isoFromMs(nowMs - cfg.rawRetentionHours * HOUR_MS);
    const hourCutoff = isoFromMs(nowMs - cfg.hourRetentionDays * DAY_MS);
    const dayCutoff = isoFromMs(nowMs - cfg.dayRetentionDays * DAY_MS);
    const raw = db.prepare("DELETE FROM host_metrics WHERE tier = 'raw' AND collected_at < ?").run(rawCutoff).changes;
    const hour = db.prepare("DELETE FROM metric_aggregates WHERE tier = 'hour' AND bucket_start < ?").run(hourCutoff).changes;
    const day = db.prepare("DELETE FROM metric_aggregates WHERE tier = 'day' AND bucket_start < ?").run(dayCutoff).changes;
    return { raw, hour, day };
  }

  // Aggregate raw -> hour -> day, then prune each tier by its retention window.
  // Runs inside one transaction; returns { aggregated, pruned }.
  function downsample(nowIso) {
    const nowMs = parseMs(nowIso);
    if (!Number.isFinite(nowMs)) throw new MetricsError('nowIso must be an ISO timestamp', 400);
    db.exec('BEGIN');
    try {
      const hourRows = aggregateRawIntoHours();
      const dayRows = aggregateHoursIntoDays();
      const pruned = prune(nowMs);
      db.exec('COMMIT');
      return { aggregated: hourRows + dayRows, pruned };
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  // --- queries ---------------------------------------------------------------

  // Newest raw row per metric for a service. NULL values are preserved as-is.
  function latest(serviceId) {
    const svc = requireText(serviceId, 'serviceId');
    const rows = db.prepare(
      "SELECT metric, value, unit, collected_at FROM host_metrics WHERE service_id = ? AND tier = 'raw' ORDER BY collected_at DESC, id DESC"
    ).all(svc);
    const out = {};
    for (const row of rows) {
      if (!(row.metric in out)) out[row.metric] = { value: row.value, unit: row.unit, collectedAt: row.collected_at };
    }
    return out;
  }

  // Most recent unit reported for a metric, used to keep aggregate history
  // rows carrying their unit even though metric_aggregates has no unit column.
  function unitFor(serviceId, metric) {
    const row = db.prepare(
      'SELECT unit FROM host_metrics WHERE service_id = ? AND metric = ? AND unit IS NOT NULL ORDER BY collected_at DESC, id DESC LIMIT 1'
    ).get(serviceId, metric);
    return row ? row.unit : null;
  }

  // Ascending point series for one metric. tier 'raw' reads host_metrics;
  // 'hour'/'day' read metric_aggregates (value = avg, collectedAt = bucket_end,
  // plus min/max/samples/bucket bounds as extras). Limit keeps the MOST RECENT
  // N points, returned ascending.
  function history(serviceId, metric, options = {}) {
    const svc = requireText(serviceId, 'serviceId');
    if (!METRIC_NAMES.includes(metric)) throw new MetricsError(`Unknown metric name '${metric}'`, 400);
    const tier = options.tier || 'raw';
    if (!['raw', 'hour', 'day'].includes(tier)) {
      throw new MetricsError("tier must be 'raw', 'hour' or 'day'", 400);
    }
    const limit = Math.min(Math.max(parseInt(options.limit, 10) || HISTORY_DEFAULT_LIMIT, 1), HISTORY_MAX_LIMIT);
    const params = [svc, metric];
    let sinceClause = '';
    if (options.sinceIso != null) {
      const ms = parseMs(options.sinceIso);
      if (!Number.isFinite(ms)) throw new MetricsError('sinceIso must be an ISO timestamp', 400);
      sinceClause = tier === 'raw' ? ' AND collected_at >= ?' : ' AND bucket_end >= ?';
      params.push(options.sinceIso);
    }
    if (tier === 'raw') {
      const rows = db.prepare(
        'SELECT value, unit, collected_at FROM host_metrics WHERE service_id = ? AND metric = ?' +
        sinceClause + ' ORDER BY collected_at DESC, id DESC LIMIT ?'
      ).all(...params, limit);
      return rows.reverse().map((row) => ({ value: row.value, unit: row.unit, collectedAt: row.collected_at }));
    }
    const unit = unitFor(svc, metric);
    const rows = db.prepare(
      'SELECT avg, min, max, samples, bucket_start, bucket_end, tier FROM metric_aggregates ' +
      'WHERE service_id = ? AND metric = ? AND tier = ?' + sinceClause + ' ORDER BY bucket_start DESC LIMIT ?'
    ).all(...params, tier, limit);
    return rows.reverse().map((row) => ({
      value: row.avg,
      unit,
      collectedAt: row.bucket_end,
      bucketStart: row.bucket_start,
      bucketEnd: row.bucket_end,
      min: row.min,
      max: row.max,
      samples: row.samples,
      tier: row.tier,
    }));
  }

  // Cached negotiated capability list for a service, or null when never
  // negotiated in this process.
  function capabilities(serviceId) {
    const cached = capabilityCache.get(serviceId);
    return cached ? cached.capabilities.map((cap) => ({ ...cap })) : null;
  }

  return {
    collect,
    downsample,
    latest,
    history,
    capabilities,
  };
}

module.exports = {
  createMetrics,
  MetricsError,
  METRIC_NAMES,
  PROTOCOL_VERSION,
  DEFAULT_METRICS_CONFIG,
};
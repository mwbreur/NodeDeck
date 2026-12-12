import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

// Issue #33 acceptance: server metrics module — negotiation + sample over an
// injectable fetch, strict NULL handling, transactional writes, roll-up
// downsampling with retention pruning, latest/history queries, audit hookup.
const require = createRequire(import.meta.url);
const { openDatabase, runMigrations, MIGRATIONS } = require('../server/db.js');
const {
  createMetrics, MetricsError, METRIC_NAMES, PROTOCOL_VERSION, DEFAULT_METRICS_CONFIG,
} = require('../server/metrics.js');

const cleanup = [];
afterEach(() => {
  while (cleanup.length) {
    const { db, dir } = cleanup.pop();
    try { db.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

function openTemp() {
  const dir = mkdtempSync(join(tmpdir(), 'nodedeck-metrics-'));
  const db = openDatabase(dir);
  runMigrations(db, MIGRATIONS);
  cleanup.push({ db, dir });
  return db;
}

const BASE_MS = Date.parse('2024-01-01T00:00:00.000Z');
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const iso = (ms) => new Date(ms).toISOString();
const BASE_URL = 'http://agent.test:9123';

function fakeResponse(body, { status = 200, contentLength = null } = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => (name.toLowerCase() === 'content-length' && contentLength != null ? String(contentLength) : null) },
    text: async () => text,
  };
}

function fakeFetch(routes) {
  const calls = [];
  const impl = async (url) => {
    calls.push(url);
    const route = routes[url];
    if (!route) throw new Error(`Unexpected fetch to ${url}`);
    return route;
  };
  impl.calls = calls;
  return impl;
}

const capsPayload = (names = ['cpu_load'], overrides = {}) => ({
  protocolVersion: PROTOCOL_VERSION,
  enabled: true,
  capabilities: names.map((name) => ({ name, unit: 'x', elevated: false })),
  ...overrides,
});

const samplePayload = (metrics, overrides = {}) => ({
  protocolVersion: PROTOCOL_VERSION,
  collectedAt: iso(BASE_MS),
  metrics,
  ...overrides,
});

function enabledRoutes({ caps, sample } = {}) {
  return {
    [`${BASE_URL}/metrics/capabilities`]: fakeResponse(caps || capsPayload(['cpu_load'])),
    [`${BASE_URL}/metrics/sample`]: fakeResponse(
      sample || samplePayload({ cpu_load: { value: 0.5, unit: 'ratio', unavailable: false } })
    ),
  };
}

function enabledMetrics(db, options = {}) {
  return createMetrics({
    db,
    config: { metrics: { enabled: true, ...(options.config || {}) } },
    fetchImpl: options.fetchImpl || fakeFetch(enabledRoutes(options)),
    audit: options.audit || null,
  });
}

const rawCount = (db) => db.prepare('SELECT COUNT(*) AS n FROM host_metrics').get().n;

function insertRaw(db, { serviceId = 'svc', metric = 'cpu_load', value = null, unit = 'ratio', collectedAt }) {
  db.prepare("INSERT INTO host_metrics (service_id, metric, value, unit, collected_at, tier) VALUES (?, ?, ?, ?, ?, 'raw')")
    .run(serviceId, metric, value, unit, collectedAt);
}

async function captureError(promise) {
  try { await promise; return null; } catch (error) { return error; }
}

describe('contract constants', () => {
  it('exports defaults and the metric whitelist', () => {
    expect(PROTOCOL_VERSION).toBe(1);
    expect(METRIC_NAMES).toEqual(['cpu_load', 'memory', 'filesystem', 'network', 'uptime', 'temperature']);
    expect(DEFAULT_METRICS_CONFIG.enabled).toBe(false);
    expect(DEFAULT_METRICS_CONFIG.rawRetentionHours).toBe(24);
    expect(DEFAULT_METRICS_CONFIG.hourRetentionDays).toBe(7);
    expect(DEFAULT_METRICS_CONFIG.dayRetentionDays).toBe(90);
  });
});

describe('collect: disabled and transport failures', () => {
  it('throws MetricsError 409 when disabled (default config)', async () => {
    const db = openTemp();
    const error = await captureError(createMetrics({ db }).collect('svc', BASE_URL));
    expect(error).toBeInstanceOf(MetricsError);
    expect(error.status).toBe(409);
    expect(rawCount(db)).toBe(0);
  });

  it('non-2xx response -> 502', async () => {
    const db = openTemp();
    const metrics = enabledMetrics(db, {
      fetchImpl: fakeFetch({ [`${BASE_URL}/metrics/capabilities`]: fakeResponse(capsPayload(), { status: 500 }) }),
    });
    const error = await captureError(metrics.collect('svc', BASE_URL));
    expect(error).toBeInstanceOf(MetricsError);
    expect(error.status).toBe(502);
    expect(rawCount(db)).toBe(0);
  });

  it('invalid JSON -> 502', async () => {
    const db = openTemp();
    const metrics = enabledMetrics(db, {
      fetchImpl: fakeFetch({ [`${BASE_URL}/metrics/capabilities`]: fakeResponse('{not json') }),
    });
    const error = await captureError(metrics.collect('svc', BASE_URL));
    expect(error).toBeInstanceOf(MetricsError);
    expect(error.status).toBe(502);
    expect(rawCount(db)).toBe(0);
  });

  it('oversized declared Content-Length -> 413', async () => {
    const db = openTemp();
    const metrics = enabledMetrics(db, {
      fetchImpl: fakeFetch({
        [`${BASE_URL}/metrics/capabilities`]: fakeResponse(capsPayload(), {
          contentLength: DEFAULT_METRICS_CONFIG.maxPayloadBytes + 1,
        }),
      }),
    });
    const error = await captureError(metrics.collect('svc', BASE_URL));
    expect(error).toBeInstanceOf(MetricsError);
    expect(error.status).toBe(413);
  });

  it('oversized actual body vs lowered maxPayloadBytes -> 413, zero rows', async () => {
    const db = openTemp();
    const fatUnit = 'x'.repeat(200);
    const metrics = enabledMetrics(db, {
      config: { maxPayloadBytes: 120 },
      fetchImpl: fakeFetch(enabledRoutes({
        sample: samplePayload({ cpu_load: { value: 0.5, unit: fatUnit, unavailable: false } }),
      })),
    });
    const error = await captureError(metrics.collect('svc', BASE_URL));
    expect(error).toBeInstanceOf(MetricsError);
    expect(error.status).toBe(413);
    expect(rawCount(db)).toBe(0);
  });
});

describe('collect: schema validation rejects with zero writes', () => {
  it('wrong protocolVersion on capabilities -> 502', async () => {
    const db = openTemp();
    const metrics = enabledMetrics(db, {
      fetchImpl: fakeFetch({
        [`${BASE_URL}/metrics/capabilities`]: fakeResponse(capsPayload(['cpu_load'], { protocolVersion: 2 })),
      }),
    });
    const error = await captureError(metrics.collect('svc', BASE_URL));
    expect(error).toBeInstanceOf(MetricsError);
    expect(error.status).toBe(502);
    expect(rawCount(db)).toBe(0);
  });

  it('wrong protocolVersion on the sample -> 502', async () => {
    const db = openTemp();
    const metrics = enabledMetrics(db, {
      fetchImpl: fakeFetch(enabledRoutes({
        sample: samplePayload({ cpu_load: { value: 0.5, unit: 'ratio', unavailable: false } }, { protocolVersion: 2 }),
      })),
    });
    const error = await captureError(metrics.collect('svc', BASE_URL));
    expect(error).toBeInstanceOf(MetricsError);
    expect(error.status).toBe(502);
    expect(rawCount(db)).toBe(0);
  });

  it('unknown capability name during negotiation -> 422', async () => {
    const db = openTemp();
    const metrics = enabledMetrics(db, {
      fetchImpl: fakeFetch({ [`${BASE_URL}/metrics/capabilities`]: fakeResponse(capsPayload(['gpu_temp'])) }),
    });
    const error = await captureError(metrics.collect('svc', BASE_URL));
    expect(error).toBeInstanceOf(MetricsError);
    expect(error.status).toBe(422);
    expect(rawCount(db)).toBe(0);
  });

  it('unknown metric name in the sample -> 422, nothing written', async () => {
    const db = openTemp();
    const metrics = enabledMetrics(db, {
      fetchImpl: fakeFetch(enabledRoutes({
        sample: samplePayload({ gpu_temp: { value: 40, unit: 'celsius', unavailable: false } }),
      })),
    });
    const error = await captureError(metrics.collect('svc', BASE_URL));
    expect(error).toBeInstanceOf(MetricsError);
    expect(error.status).toBe(422);
    expect(rawCount(db)).toBe(0);
  });

  it('unavailable sensor carrying a value -> 422, ZERO rows (validation before BEGIN)', async () => {
    const db = openTemp();
    const metrics = enabledMetrics(db, {
      fetchImpl: fakeFetch(enabledRoutes({
        sample: samplePayload({
          // A valid entry first, so any partial write would be observable.
          cpu_load: { value: 0.5, unit: 'ratio', unavailable: false },
          memory: { value: 123, unit: 'bytes', unavailable: true },
        }),
      })),
    });
    const error = await captureError(metrics.collect('svc', BASE_URL));
    expect(error).toBeInstanceOf(MetricsError);
    expect(error.status).toBe(422);
    expect(rawCount(db)).toBe(0);
  });

  it('available sensor with non-finite value -> 422', async () => {
    const db = openTemp();
    // JSON.parse("1e999") yields Infinity: a finite-looking literal that trips
    // the Number.isFinite guard.
    const rawBody = '{"protocolVersion":' + PROTOCOL_VERSION + ',"collectedAt":"' + iso(BASE_MS) + '",' +
      '"metrics":{"cpu_load":{"value":1e999,"unit":"ratio","unavailable":false}}}';
    const metrics = enabledMetrics(db, {
      fetchImpl: fakeFetch(enabledRoutes({ sample: rawBody })),
    });
    const error = await captureError(metrics.collect('svc', BASE_URL));
    expect(error).toBeInstanceOf(MetricsError);
    expect(error.status).toBe(422);
    expect(rawCount(db)).toBe(0);
  });
});

describe('collect: happy path', () => {
  it('stores valid rows; returns {stored, unavailable} with honest NULLs', async () => {
    const db = openTemp();
    const metrics = enabledMetrics(db, {
      fetchImpl: fakeFetch(enabledRoutes({
        caps: capsPayload(['cpu_load', 'memory']),
        sample: samplePayload({
          cpu_load: { value: 0.5, unit: 'ratio', unavailable: false },
          memory: { value: null, unit: 'bytes', unavailable: true },
        }),
      })),
    });
    const result = await metrics.collect('svc', BASE_URL);
    expect(result).toEqual({ stored: 2, unavailable: ['memory'] });
    const rows = db.prepare('SELECT metric, value, unit, collected_at FROM host_metrics ORDER BY metric').all();
    expect(rows).toEqual([
      { metric: 'cpu_load', value: 0.5, unit: 'ratio', collected_at: iso(BASE_MS) },
      { metric: 'memory', value: null, unit: 'bytes', collected_at: iso(BASE_MS) },
    ]);
  });

  it('capabilities are negotiated once per service (cached), samples every time', async () => {
    const db = openTemp();
    const fetchImpl = fakeFetch(enabledRoutes());
    const metrics = enabledMetrics(db, { fetchImpl });
    await metrics.collect('svc', BASE_URL);
    await metrics.collect('svc', BASE_URL);
    expect(fetchImpl.calls.filter((u) => u.endsWith('/metrics/capabilities'))).toHaveLength(1);
    expect(fetchImpl.calls.filter((u) => u.endsWith('/metrics/sample'))).toHaveLength(2);
  });

  it('capabilities(serviceId): null before negotiation, copy afterwards', async () => {
    const db = openTemp();
    const metrics = enabledMetrics(db, {
      fetchImpl: fakeFetch(enabledRoutes({ caps: capsPayload(['cpu_load']) })),
    });
    expect(metrics.capabilities('svc')).toBeNull();
    await metrics.collect('svc', BASE_URL);
    expect(metrics.capabilities('svc')).toEqual([{ name: 'cpu_load', unit: 'x', elevated: false }]);
    expect(metrics.capabilities('other')).toBeNull();
  });
});

describe('audit integration', () => {
  it('records the capability negotiation exactly once per service', async () => {
    const db = openTemp();
    const record = vi.fn();
    const metrics = enabledMetrics(db, { audit: { record } });
    await metrics.collect('svc', BASE_URL);
    await metrics.collect('svc', BASE_URL); // cached capabilities -> no second audit
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0][0]).toMatchObject({
      actor: 'system', action: 'metrics.capabilities', target: 'svc',
    });
  });

  it('an audit outage does not block collection', async () => {
    const db = openTemp();
    const metrics = enabledMetrics(db, {
      audit: { record: () => { throw new Error('audit log down'); } },
    });
   const result = await metrics.collect('svc', BASE_URL);
   expect(result.stored).toBe(1);
   expect(rawCount(db)).toBe(1);
 });
});

describe('downsample and retention', () => {
  it('rolls raw -> hour -> day with avg/min/max/samples; NULL-only bucket stays NULL', () => {
    const db = openTemp();
    const metrics = createMetrics({ db });

    // Hour bucket 2024-01-01T10: values 10 and 20 -> avg 15, min 10, max 20.
    insertRaw(db, { value: 10, collectedAt: iso(BASE_MS + 10 * HOUR_MS + 15 * 60_000) });
    insertRaw(db, { value: 20, collectedAt: iso(BASE_MS + 10 * HOUR_MS + 45 * 60_000) });
    // Hour bucket 2024-01-01T11: only an unavailable sample -> stays NULL.
    insertRaw(db, { value: null, collectedAt: iso(BASE_MS + 11 * HOUR_MS + 5 * 60_000) });
    // Day 2024-01-02: single sample 30.
    insertRaw(db, { value: 30, collectedAt: iso(BASE_MS + DAY_MS + 10 * HOUR_MS + 30 * 60_000) });

    const nowIso = iso(BASE_MS + DAY_MS + 12 * HOUR_MS);
    const result = metrics.downsample(nowIso);
    expect(result.aggregated).toBe(5); // 3 hour buckets + 2 day buckets
    expect(result.pruned).toEqual({ raw: 3, hour: 0, day: 0 }); // 24h window eats the Jan-1 rows

    const hours = db.prepare(
      "SELECT bucket_start, bucket_end, avg, min, max, samples FROM metric_aggregates WHERE tier = 'hour' ORDER BY bucket_start"
    ).all();
    expect(hours).toEqual([
      {
        bucket_start: iso(BASE_MS + 10 * HOUR_MS),
        bucket_end: iso(BASE_MS + 11 * HOUR_MS),
        avg: 15, min: 10, max: 20, samples: 2,
      },
      {
        bucket_start: iso(BASE_MS + 11 * HOUR_MS),
        bucket_end: iso(BASE_MS + 12 * HOUR_MS),
        avg: null, min: null, max: null, samples: 1, // NULL-only bucket stays NULL
      },
      {
        bucket_start: iso(BASE_MS + DAY_MS + 10 * HOUR_MS),
        bucket_end: iso(BASE_MS + DAY_MS + 11 * HOUR_MS),
        avg: 30, min: 30, max: 30, samples: 1,
      },
    ]);

    const days = db.prepare(
      "SELECT bucket_start, bucket_end, avg, min, max, samples FROM metric_aggregates WHERE tier = 'day' ORDER BY bucket_start"
    ).all();
    expect(days).toEqual([
      {
        bucket_start: iso(BASE_MS),
        bucket_end: iso(BASE_MS + DAY_MS),
        avg: 15, min: 10, max: 20, samples: 3, // weighted by sample counts; NULL hour excluded
      },
      {
        bucket_start: iso(BASE_MS + DAY_MS),
        bucket_end: iso(BASE_MS + 2 * DAY_MS),
        avg: 30, min: 30, max: 30, samples: 1,
      },
    ]);
  });

  it('prunes each tier by its own retention window; recent data survives', () => {
    const db = openTemp();
    const metrics = createMetrics({ db });
    const nowMs = BASE_MS + 2 * DAY_MS;

    insertRaw(db, { value: 1, collectedAt: iso(nowMs - 25 * HOUR_MS) }); // older than 24h raw window
    insertRaw(db, { value: 2, collectedAt: iso(nowMs - HOUR_MS) });       // recent, kept

    const aggInsert = db.prepare(
      "INSERT INTO metric_aggregates (service_id, metric, bucket_start, bucket_end, avg, min, max, samples, tier) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
    );
    aggInsert.run('svc', 'cpu_load', iso(nowMs - 8 * DAY_MS), iso(nowMs - 8 * DAY_MS + HOUR_MS), 5, 5, 5, 1, 'hour');
    aggInsert.run('svc', 'cpu_load', iso(nowMs - 91 * DAY_MS), iso(nowMs - 90 * DAY_MS), 7, 7, 7, 1, 'day');

    const result = metrics.downsample(iso(nowMs));
    expect(result.pruned).toEqual({ raw: 1, hour: 1, day: 1 });
    expect(db.prepare("SELECT value FROM host_metrics WHERE tier = 'raw'").all()).toEqual([{ value: 2 }]);
  });

  it('repeated runs are idempotent for touched buckets', () => {
    const db = openTemp();
    const metrics = createMetrics({ db });
    insertRaw(db, { value: 10, collectedAt: iso(BASE_MS + 30 * 60_000) });
    const nowIso = iso(BASE_MS + HOUR_MS);
    metrics.downsample(nowIso);
    metrics.downsample(nowIso);
    expect(db.prepare("SELECT COUNT(*) AS n FROM metric_aggregates WHERE tier = 'hour'").get().n).toBe(1);
    expect(db.prepare("SELECT COUNT(*) AS n FROM metric_aggregates WHERE tier = 'day'").get().n).toBe(1);
  });

  it('rejects a non-ISO nowIso with 400', () => {
    const db = openTemp();
    let error = null;
    try { createMetrics({ db }).downsample('not-a-date'); } catch (err) { error = err; }
    expect(error).toBeInstanceOf(MetricsError);
    expect(error.status).toBe(400);
  });
});

describe('latest and history queries', () => {
  it('latest returns newest raw per metric and preserves NULL', () => {
    const db = openTemp();
    const metrics = createMetrics({ db });
    insertRaw(db, { metric: 'cpu_load', value: 0.9, collectedAt: iso(BASE_MS) });
    insertRaw(db, { metric: 'cpu_load', value: null, collectedAt: iso(BASE_MS + 60_000) });
    insertRaw(db, { metric: 'memory', value: 4096, unit: 'bytes', collectedAt: iso(BASE_MS) });
    const latest = metrics.latest('svc');
    expect(latest.cpu_load).toEqual({ value: null, unit: 'ratio', collectedAt: iso(BASE_MS + 60_000) });
    expect(latest.memory).toEqual({ value: 4096, unit: 'bytes', collectedAt: iso(BASE_MS) });
  });

  it('history raw tier: ascending points, limit keeps MOST RECENT N', () => {
    const db = openTemp();
    const metrics = createMetrics({ db });
    for (let i = 0; i < 5; i += 1) {
      insertRaw(db, { value: i, collectedAt: iso(BASE_MS + i * 60_000) });
    }
    const all = metrics.history('svc', 'cpu_load');
    expect(all.map((row) => row.value)).toEqual([0, 1, 2, 3, 4]);
    expect(all[0]).toEqual({ value: 0, unit: 'ratio', collectedAt: iso(BASE_MS) });
    const recent = metrics.history('svc', 'cpu_load', { limit: 2 });
    expect(recent.map((row) => row.collectedAt)).toEqual([iso(BASE_MS + 3 * 60_000), iso(BASE_MS + 4 * 60_000)]);
  });

  it('history hour/day tiers carry avg as value, bucket_end as collectedAt, plus extras', () => {
    const db = openTemp();
    const metrics = createMetrics({ db });
    insertRaw(db, { value: 10, collectedAt: iso(BASE_MS + 10 * HOUR_MS) });
    insertRaw(db, { value: 20, collectedAt: iso(BASE_MS + 10 * HOUR_MS + 20 * 60_000) });
    metrics.downsample(iso(BASE_MS + DAY_MS));

    const hours = metrics.history('svc', 'cpu_load', { tier: 'hour' });
    expect(hours).toHaveLength(1);
    expect(hours[0]).toEqual({
      value: 15,
      unit: 'ratio',
      collectedAt: iso(BASE_MS + 11 * HOUR_MS),
      bucketStart: iso(BASE_MS + 10 * HOUR_MS),
      bucketEnd: iso(BASE_MS + 11 * HOUR_MS),
      min: 10,
      max: 20,
      samples: 2,
      tier: 'hour',
    });

    const days = metrics.history('svc', 'cpu_load', { tier: 'day' });
    expect(days).toHaveLength(1);
    expect(days[0].value).toBe(15);
    expect(days[0].collectedAt).toBe(iso(BASE_MS + DAY_MS));
    expect(days[0].bucketStart).toBe(iso(BASE_MS));
    expect(days[0].samples).toBe(2);
    expect(days[0].tier).toBe('day');
  });

  it('history rejects unknown metrics and bad tiers with 400', () => {
    const db = openTemp();
    const metrics = createMetrics({ db });
    let e1 = null;
    try { metrics.history('svc', 'gpu_temp'); } catch (err) { e1 = err; }
    expect(e1).toBeInstanceOf(MetricsError);
    expect(e1.status).toBe(400);
    let e2 = null;
    try { metrics.history('svc', 'cpu_load', { tier: 'minute' }); } catch (err) { e2 = err; }
    expect(e2).toBeInstanceOf(MetricsError);
    expect(e2.status).toBe(400);
  });

  it('history sinceIso filters raw rows', () => {
    const db = openTemp();
    const metrics = createMetrics({ db });
    insertRaw(db, { value: 1, collectedAt: iso(BASE_MS) });
    insertRaw(db, { value: 2, collectedAt: iso(BASE_MS + 60_000) });
    const rows = metrics.history('svc', 'cpu_load', { sinceIso: iso(BASE_MS + 30_000) });
    expect(rows.map((row) => row.value)).toEqual([2]);
  });
});
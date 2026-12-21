'use strict';

// Repository layer over the SQLite database: services config, bounded probe
// history and small key/value metadata. All multi-statement writes run inside
// transactions so a failure never leaves half-written state.

const { DEFAULT_PROBE_TYPE } = require('../shared/probe-types.js');

const MAX_HISTORY_PER_SERVICE = 300;

function toSample(row) {
  const sample = {
    id: row.service_id,
    state: row.state,
    statusCode: row.status_code,
    latencyMs: row.latency_ms,
    checkedAt: row.checked_at
  };
  if (row.error != null) sample.error = row.error;
  return sample;
}

function createStore(db) {
  function listServices() {
    return db.prepare(
      'SELECT id, name, url, interval_ms AS intervalMs, probe_type AS probeType FROM services ORDER BY id'
    ).all()
      .map((row) => ({
        id: row.id,
        name: row.name,
        url: row.url,
        intervalMs: row.intervalMs,
        // Issue #65: legacy rows migrated before probe_type existed read as http.
        probeType: row.probeType != null ? row.probeType : DEFAULT_PROBE_TYPE
      }));
  }

  // Atomically swap the whole service configuration. Invalid rows (NOT NULL
  // violations, duplicate ids) roll the transaction back, keeping the previous
  // configuration intact.
  function replaceServices(services) {
    db.exec('BEGIN');
    try {
      db.exec('DELETE FROM services');
      const insert = db.prepare(
        'INSERT INTO services (id, name, url, interval_ms, probe_type) VALUES (?, ?, ?, ?, ?)'
      );
      for (const service of services) {
        insert.run(service.id, service.name, service.url, service.intervalMs,
          service.probeType != null ? service.probeType : DEFAULT_PROBE_TYPE);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  // Append one probe sample and prune this service's history beyond the cap,
  // deleting the oldest samples first.
  function recordSample(serviceId, sample) {
    db.exec('BEGIN');
    try {
      db.prepare(
        'INSERT INTO history_samples (service_id, state, status_code, latency_ms, error, checked_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?)'
      ).run(serviceId, sample.state, sample.statusCode ?? null, sample.latencyMs ?? null,
        sample.error ?? null, sample.checkedAt);
      db.prepare(
        'DELETE FROM history_samples WHERE service_id = ? AND id NOT IN (' +
        'SELECT id FROM history_samples WHERE service_id = ? ORDER BY id DESC LIMIT ?)'
      ).run(serviceId, serviceId, MAX_HISTORY_PER_SERVICE);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  // Most recent sample per service, as { serviceId: sample }.
  function latestSamples() {
    const rows = db.prepare(
      'SELECT h.service_id, h.state, h.status_code, h.latency_ms, h.error, h.checked_at ' +
      'FROM history_samples h JOIN (' +
      'SELECT service_id, MAX(id) AS max_id FROM history_samples GROUP BY service_id) m ' +
      'ON h.id = m.max_id'
    ).all();
    const latest = Object.create(null);
    for (const row of rows) latest[row.service_id] = toSample(row);
    return latest;
  }

  // Bounded recent history for one service, oldest first.
  function historyFor(serviceId, limit) {
    const rows = db.prepare(
      'SELECT service_id, state, status_code, latency_ms, error, checked_at FROM history_samples ' +
      'WHERE service_id = ? ORDER BY id DESC LIMIT ?'
    ).all(serviceId, limit);
    return rows.reverse().map(toSample);
  }

  function setMeta(key, value) {
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ' +
      'ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
  }

  function getMeta(key) {
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
    return row ? row.value : null;
  }

  return { listServices, replaceServices, recordSample, latestSamples, historyFor, setMeta, getMeta, MAX_HISTORY_PER_SERVICE };
}

module.exports = { createStore, MAX_HISTORY_PER_SERVICE };
'use strict';

// Incident lifecycle for NodeDeck (issue #35). Derives an incident history
// from sustained failure/recovery transitions instead of only exposing the
// current red/green state, audits every acknowledge/assign/annotate/resolve/
// reopen operation through the shared audit log, computes uptime over
// selectable windows, links incidents back to rule firings and notification
// deliveries, and supports retention pruning plus CSV/JSON export.
//
// Anti-flapping contract: a failing run only becomes an incident when it is
// sustained (its span reaches the debounce window, or it holds more than one
// sample); isolated single-sample dips between healthy samples are dropped.
// A recurrence within the correlation window of a resolved incident REOPENES
// that incident instead of creating a new row, so flapping can never produce
// unbounded duplicates. Recovery likewise needs a sustained up-run, so a lone
// healthy probe mid-outage does not close the incident.
//
// Measurement honesty: uptime is probe-based. Reports carry sample counts,
// first/last sample times and a coverage figure so gaps in sampling are
// visible rather than silently averaged away; a service with no samples in
// the window reports null availability, not 100%.

const crypto = require('node:crypto');

const DEFAULT_DEBOUNCE_MS = 60_000;
const CORRELATION_WINDOW_MS = 300_000;
const DEFAULT_RETENTION_DAYS = 90;
const SAMPLE_SCAN_LIMIT = 500;
const LINK_SCAN_LIMIT = 200;
const LIST_DEFAULT_LIMIT = 100;
const LIST_MAX_LIMIT = 500;
const EXPORT_LIMIT = 1000;

const MEASUREMENT_NOTE =
  'Probe-based measurement: availability reflects recorded probe outcomes only. ' +
  'Gaps between probes are not measured; coverage shows how much of the window ' +
  'the retained samples actually span.';

class IncidentError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'IncidentError';
    this.status = status || 400;
  }
}

function newId() {
  return crypto.randomBytes(8).toString('hex');
}

function isFailure(sample) {
  return sample.state !== 'up';
}

function parseMs(value) {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : NaN;
}

// Pure planner for ONE service's samples (any order; sorted here). Returns
// candidate incidents oldest-first: { startedAt, endedAt|null, lastFailureAt,
// cause }. endedAt is null while the outage is still running at the end of
// the sample window. Sustained-failure and sustained-recovery rules per the
// anti-flapping contract above.
function planIncidents(samples, debounceMs) {
  const ordered = [...samples].sort((a, b) => parseMs(a.checkedAt) - parseMs(b.checkedAt));
  const candidates = [];
  let i = 0;
  while (i < ordered.length) {
    if (!isFailure(ordered[i])) { i += 1; continue; }
    let j = i;
    while (j < ordered.length && isFailure(ordered[j])) j += 1;
    const run = ordered.slice(i, j);
    const startMs = parseMs(run[0].checkedAt);
    const endMs = parseMs(run[run.length - 1].checkedAt);
    const sustained = (endMs - startMs) >= debounceMs || run.length >= 2;
    if (sustained) {
      // Look for a sustained recovery run right after the failure run.
      let recoveredAt = null;
      if (j < ordered.length) {
        let k = j;
        const upRun = [];
        while (k < ordered.length && !isFailure(ordered[k])) { upRun.push(ordered[k]); k += 1; }
        const upSpan = parseMs(upRun[upRun.length - 1].checkedAt) - parseMs(upRun[0].checkedAt);
        if (upSpan >= debounceMs || upRun.length >= 2) recoveredAt = upRun[0].checkedAt;
      }
      candidates.push({
        startedAt: run[0].checkedAt,
        lastFailureAt: run[run.length - 1].checkedAt,
        endedAt: recoveredAt,
        cause: run[0],
      });
    }
    i = j;
  }
  return candidates;
}

// Availability percentage from counts; null when there are no samples so
// missing data is reported honestly instead of as perfect uptime.
function computeAvailability(totalSamples, upSamples) {
  if (!totalSamples) return null;
  return Math.round((upSamples / totalSamples) * 1000) / 10;
}

// RFC-4180-ish escaping: quote when the value contains a comma, quote, CR or
// LF, and double any embedded quotes. Null/undefined become empty cells.
function csvEscape(value) {
  if (value === null || value === undefined) return '';
  let text = String(value);
  // CSV quoting alone does not stop spreadsheet formula evaluation. Prefix
  // dangerous formula-leading cells (even after whitespace/control chars)
  // with an apostrophe before applying RFC-4180 quoting.
  if (/^[\s\uFEFF]*[=+\-@]/.test(text)) text = "'" + text;
  if (/[",\n\r]/.test(text)) return '"' + text.replace(/"/g, '""') + '"';
  return text;
}

function createIncidents(options) {
  const {
    db,
    audit = null,
    debounceMs = DEFAULT_DEBOUNCE_MS,
    correlationWindowMs = CORRELATION_WINDOW_MS,
    retentionDays = DEFAULT_RETENTION_DAYS,
    now = () => new Date(),
  } = options;

  function isoNow() {
    return now().toISOString();
  }

  function recordEvent(incidentId, action, actor, detail) {
    db.prepare('INSERT INTO incident_events (incident_id, at, actor, action, detail) VALUES (?, ?, ?, ?, ?)')
      .run(incidentId, isoNow(), actor ?? null, action, detail == null ? null : JSON.stringify(detail));
  }

  function recordAudit(action, target, detail) {
    // Contract (issue #28): record() throws on failure. Incident mutations are
    // audited inside their transaction, so an audit failure rolls the whole
    // operation back — acknowledgement/resolution can never land unaudited.
    if (audit) audit.record({ actor: detail && detail.actor ? detail.actor : null, action, target, detail });
  }

  function getRow(id) {
    return db.prepare('SELECT * FROM incidents WHERE id = ?').get(id) || null;
  }

  // --- derivation ---------------------------------------------------------

  // Best-effort dependency grouping: when topology edges connect this
  // service's node to another service's node, incidents opened within the
  // correlation window share the group_key of the earliest related incident.
  // Falls back to the service id itself when no edge resolves (honest default).
  function correlationGroup(serviceId, startedAtMs) {
    let groupKey = serviceId;
    try {
      const related = db.prepare(
        'SELECT n1.name AS a_name, n2.name AS b_name FROM topology_edges e ' +
        'JOIN topology_nodes n1 ON n1.id = e.source_node_id ' +
        'JOIN topology_nodes n2 ON n2.id = e.target_node_id ' +
        "WHERE e.relation = 'depends_on'"
      ).all();
      const myName = db.prepare('SELECT name FROM services WHERE id = ?').get(serviceId);
      if (myName) {
        const peerIds = [];
        for (const row of related) {
          if (row.a_name === myName.name) {
            const svc = db.prepare('SELECT id FROM services WHERE name = ?').get(row.b_name);
            if (svc) peerIds.push(svc.id);
          } else if (row.b_name === myName.name) {
            const svc = db.prepare('SELECT id FROM services WHERE name = ?').get(row.a_name);
            if (svc) peerIds.push(svc.id);
          }
        }
        if (peerIds.length > 0) {
          const placeholders = peerIds.map(() => '?').join(',');
          const cutoff = new Date(startedAtMs - correlationWindowMs).toISOString();
          const peers = db.prepare(
            'SELECT id, service_id, started_at FROM incidents WHERE service_id IN (' + placeholders + ') ' +
            'AND started_at >= ? ORDER BY started_at ASC LIMIT 1'
          ).all(peerIds, cutoff);
          if (peers.length > 0) groupKey = peers[0].service_id;
        }
      }
    } catch {
      // Topology lookup is best-effort; grouping degrades to self-grouping.
    }
    return groupKey;
  }

  // Evidence links: attach rule firings and notification deliveries for this
  // service inside the incident window so reports can point at original events.
  function linkEvidenceFor(incidentId, serviceId, startedAt, endedAt) {
    const until = endedAt || isoNow();
    const createdAt = isoNow();
    db.prepare(
      'INSERT OR IGNORE INTO incident_links (incident_id, kind, ref_id, created_at) ' +
      'SELECT ?, \'rule_firing\', CAST(id AS TEXT), ? FROM rule_firings ' +
      'WHERE service_id = ? AND fired_at >= ? AND fired_at <= ? LIMIT ?'
    ).run(incidentId, createdAt, serviceId, startedAt, until, LINK_SCAN_LIMIT);
    db.prepare(
      'INSERT OR IGNORE INTO incident_links (incident_id, kind, ref_id, created_at) ' +
      'SELECT ?, \'outbox_delivery\', CAST(id AS TEXT), ? FROM rule_outbox ' +
      'WHERE service_id = ? AND created_at >= ? AND created_at <= ? LIMIT ?'
    ).run(incidentId, createdAt, serviceId, startedAt, until, LINK_SCAN_LIMIT);
  }

  function createIncidentRow(serviceId, candidate, status, actor) {
    const id = newId();
    const startedMs = parseMs(candidate.startedAt);
    const groupKey = correlationGroup(serviceId, startedMs);
    const causeText = candidate.cause
      ? `${candidate.cause.state}${candidate.cause.statusCode != null ? ' ' + candidate.cause.statusCode : ''}${candidate.cause.error ? ': ' + candidate.cause.error : ''}`
      : null;
    // Keep the incident row, lifecycle event, audit entry and evidence links
    // atomic. If audit persistence fails, a later scheduler cycle must be able
    // to retry creation rather than treating a partially-created row as done.
    db.exec('BEGIN');
    try {
      db.prepare(
        'INSERT INTO incidents (id, service_id, started_at, ended_at, cause, group_key, status, ' +
        'resolved_at, resolved_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(
        id, serviceId, candidate.startedAt, candidate.endedAt, causeText, groupKey, status,
        status === 'resolved' ? (candidate.endedAt || isoNow()) : null,
        status === 'resolved' ? 'system' : null,
        isoNow(), isoNow()
      );
      recordEvent(id, 'create', actor ?? 'system', { serviceId, cause: causeText, groupKey });
      recordAudit('incident.create', id, { actor: actor ?? 'system', serviceId, startedAt: candidate.startedAt });
      linkEvidenceFor(id, serviceId, candidate.startedAt, candidate.endedAt);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return id;
  }

  // Derive incidents for the services probed this cycle. Called from the
  // scheduler post-cycle hook; failures are contained by the scheduler.
  function derive(serviceIds) {
    const results = { created: [], reopened: [], closed: [] };
    for (const serviceId of serviceIds) {
      // Alias to camelCase: planIncidents and callers read checkedAt, while
      // SQLite rows arrive with the raw checked_at column name.
      const samples = db.prepare(
        'SELECT id, service_id AS serviceId, state, status_code AS statusCode, ' +
        'latency_ms AS latencyMs, error, checked_at AS checkedAt ' +
        'FROM history_samples WHERE service_id = ? ORDER BY id DESC LIMIT ?'
      ).all(serviceId, SAMPLE_SCAN_LIMIT).reverse();
      if (samples.length === 0) continue;
      const candidates = planIncidents(samples, debounceMs);
      // Process candidates oldest-first with a fresh read per candidate so
      // backfills, recurrences and resolutions stay consistent, and repeated
      // derivations over the same samples are idempotent (no reopen spam).
      for (let idx = 0; idx < candidates.length; idx += 1) {
        const candidate = candidates[idx];
        const startMs = parseMs(candidate.startedAt);
        const effEndMs = candidate.endedAt ? parseMs(candidate.endedAt) : now().getTime();
        const active = db.prepare(
          "SELECT * FROM incidents WHERE service_id = ? AND status != 'resolved' AND started_at <= ? " +
          'AND (ended_at IS NULL OR ended_at >= ?) ORDER BY started_at DESC LIMIT 1'
        ).get(serviceId, new Date(effEndMs).toISOString(), candidate.startedAt);
        if (active) {
          // A later candidate without sustained recovery means the outage is
          // still running past this candidate's recovery point: keep open.
          const laterOngoing = candidates.slice(idx + 1).some((c) => !c.endedAt);
          if (laterOngoing || !candidate.endedAt) {
            db.prepare('UPDATE incidents SET updated_at = ? WHERE id = ?').run(isoNow(), active.id);
            continue;
          }
          // Recovery confirmed by a sustained up-run: auto-resolve.
          db.exec('BEGIN');
          try {
            db.prepare(
              "UPDATE incidents SET status = 'resolved', ended_at = ?, resolved_at = ?, resolved_by = 'system', updated_at = ? WHERE id = ?"
            ).run(candidate.endedAt, candidate.endedAt, isoNow(), active.id);
            recordEvent(active.id, 'auto-resolve', 'system', { recoveredAt: candidate.endedAt });
            recordAudit('incident.auto-resolve', active.id, { actor: 'system', recoveredAt: candidate.endedAt });
            db.exec('COMMIT');
          } catch (error) {
            db.exec('ROLLBACK');
            throw error;
          }
          results.closed.push(active.id);
          continue;
        }
        // No active incident. A recurrence right after a resolved incident
        // reopens it instead of duplicating (anti-flapping, bounded).
        const recentResolved = db.prepare(
          "SELECT * FROM incidents WHERE service_id = ? AND status = 'resolved' AND ended_at IS NOT NULL AND ended_at >= ? ORDER BY ended_at DESC LIMIT 1"
        ).get(serviceId, new Date(startMs - correlationWindowMs).toISOString());
        if (recentResolved) {
          const gapMs = startMs - parseMs(recentResolved.ended_at);
          if (Number.isFinite(gapMs) && gapMs >= 0 && gapMs <= correlationWindowMs) {
            db.exec('BEGIN');
            try {
              db.prepare(
                "UPDATE incidents SET status = 'open', ended_at = NULL, resolved_at = NULL, resolved_by = NULL, " +
                'reopened_count = reopened_count + 1, updated_at = ? WHERE id = ?'
              ).run(isoNow(), recentResolved.id);
              recordEvent(recentResolved.id, 'reopen', 'system', { reason: 'recurrence-within-correlation-window', startedAt: candidate.startedAt });
              recordAudit('incident.reopen', recentResolved.id, { actor: 'system', reason: 'auto-recurrence' });
              db.exec('COMMIT');
            } catch (error) {
              db.exec('ROLLBACK');
              throw error;
            }
            results.reopened.push(recentResolved.id);
            continue;
          }
        }
        // New incident: backfill as resolved when the candidate already
        // recovered inside the retained window, otherwise open.
        const status = candidate.endedAt ? 'resolved' : 'open';
        const id = createIncidentRow(serviceId, candidate, status, 'system');
        results.created.push(id);
      }
    }
    return results;
  }

  // --- operations (audited) ------------------------------------------------

  function acknowledge(id, actor) {
    const row = getRow(id);
    if (!row) throw new IncidentError('Incident not found', 404);
    if (row.status !== 'open') throw new IncidentError(`Incident is ${row.status}; only open incidents can be acknowledged`, 409);
    db.exec('BEGIN');
    try {
      db.prepare("UPDATE incidents SET status = 'acknowledged', acknowledged_by = ?, acknowledged_at = ?, updated_at = ? WHERE id = ?")
        .run(actor, isoNow(), isoNow(), id);
      recordEvent(id, 'acknowledge', actor, { at: isoNow() });
      recordAudit('incident.acknowledge', id, { actor, serviceId: row.service_id });
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return getRow(id);
  }

  function assign(id, actor, assignee) {
    const row = getRow(id);
    if (!row) throw new IncidentError('Incident not found', 404);
    if (typeof assignee !== 'string' || assignee.trim() === '') throw new IncidentError('assignee is required', 400);
    db.exec('BEGIN');
    try {
      db.prepare('UPDATE incidents SET assigned_to = ?, updated_at = ? WHERE id = ?').run(assignee.trim(), isoNow(), id);
      recordEvent(id, 'assign', actor, { assignee: assignee.trim() });
      recordAudit('incident.assign', id, { actor, assignee: assignee.trim() });
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return getRow(id);
  }

  function annotate(id, actor, note) {
    const row = getRow(id);
    if (!row) throw new IncidentError('Incident not found', 404);
    if (typeof note !== 'string' || note.trim() === '') throw new IncidentError('note is required', 400);
    db.exec('BEGIN');
    try {
      db.prepare('UPDATE incidents SET updated_at = ? WHERE id = ?').run(isoNow(), id);
      recordEvent(id, 'annotate', actor, { note: note.trim() });
      recordAudit('incident.annotate', id, { actor, note: note.trim().slice(0, 500) });
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return getRow(id);
  }

  function resolve(id, actor) {
    const row = getRow(id);
    if (!row) throw new IncidentError('Incident not found', 404);
    if (row.status === 'resolved') throw new IncidentError('Incident is already resolved', 409);
    db.exec('BEGIN');
    try {
      const at = isoNow();
      db.prepare("UPDATE incidents SET status = 'resolved', ended_at = COALESCE(ended_at, ?), resolved_at = ?, resolved_by = ?, updated_at = ? WHERE id = ?")
        .run(at, at, actor, at, id);
      recordEvent(id, 'resolve', actor, { at });
      recordAudit('incident.resolve', id, { actor, serviceId: row.service_id });
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return getRow(id);
  }

  function reopen(id, actor) {
    const row = getRow(id);
    if (!row) throw new IncidentError('Incident not found', 404);
    if (row.status !== 'resolved') throw new IncidentError('Incident is not resolved; reopen applies to resolved incidents', 409);
    db.exec('BEGIN');
    try {
      db.prepare(
        "UPDATE incidents SET status = 'open', ended_at = NULL, resolved_at = NULL, resolved_by = NULL, " +
        'reopened_count = reopened_count + 1, updated_at = ? WHERE id = ?'
      ).run(isoNow(), id);
      recordEvent(id, 'reopen', actor, { at: isoNow() });
      recordAudit('incident.reopen', id, { actor, serviceId: row.service_id });
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return getRow(id);
  }

  // --- queries --------------------------------------------------------------

  function listIncidents(filters = {}) {
    const where = [];
    const params = [];
    if (filters.serviceId) { where.push('service_id = ?'); params.push(filters.serviceId); }
    if (filters.status) { where.push('status = ?'); params.push(filters.status); }
    if (filters.from) { where.push('started_at >= ?'); params.push(filters.from); }
    if (filters.to) { where.push('started_at <= ?'); params.push(filters.to); }
    const clause = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const limit = Math.min(Math.max(parseInt(filters.limit, 10) || LIST_DEFAULT_LIMIT, 1), LIST_MAX_LIMIT);
    return db.prepare('SELECT * FROM incidents ' + clause + ' ORDER BY started_at DESC LIMIT ?').all(...params, limit);
  }

  function getIncident(id) {
    const incident = getRow(id);
    if (!incident) return null;
    const events = db.prepare('SELECT * FROM incident_events WHERE incident_id = ? ORDER BY id ASC').all(id);
    const links = db.prepare('SELECT * FROM incident_links WHERE incident_id = ? ORDER BY id ASC').all(id);
    return { incident, events, links };
  }

  // Uptime/availability over a selectable window. Missing data is reported
  // honestly: null availability when no samples, coverage shows the span the
  // retained samples actually cover, and the measurement note states the
  // probe-based limitation.
  function uptimeReport(fromIso, toIso) {
    const fromMs = parseMs(fromIso);
    const toMs = parseMs(toIso);
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) throw new IncidentError('from and to must be ISO timestamps', 400);
    if (fromMs > toMs) throw new IncidentError('from must be before to', 400);
    const windowMs = toMs - fromMs;
    const services = db.prepare('SELECT id, name FROM services ORDER BY name').all();
    const rows = services.map((service) => {
      const samples = db.prepare(
        'SELECT state, checked_at AS checkedAt FROM history_samples ' +
        'WHERE service_id = ? AND checked_at >= ? AND checked_at <= ? ORDER BY checked_at ASC'
      ).all(service.id, fromIso, toIso);
      const total = samples.length;
      const up = samples.filter((s) => s.state === 'up').length;
      const first = total ? parseMs(samples[0].checkedAt) : null;
      const last = total ? parseMs(samples[total - 1].checkedAt) : null;
      const coveragePct = total >= 2 && windowMs > 0
        ? Math.min(100, Math.round(((last - first) / windowMs) * 1000) / 10)
        : (total === 1 ? 0 : null);
      return {
        serviceId: service.id,
        name: service.name,
        sampleCount: total,
        upCount: up,
        availabilityPct: computeAvailability(total, up),
        coveragePct,
        firstSampleAt: total ? samples[0].checkedAt : null,
        lastSampleAt: total ? samples[total - 1].checkedAt : null,
      };
    });
    return { from: fromIso, to: toIso, measurementNote: MEASUREMENT_NOTE, services: rows };
  }

  // Export of retained incidents (+ their events) as CSV or JSON. Bounded so
  // an export can never dump the whole table unthinkingly.
  function exportIncidents(format, filters = {}) {
    const rows = db.prepare(
      'SELECT * FROM incidents ' + (filters.serviceId ? 'WHERE service_id = ?' : '') +
      ' ORDER BY started_at DESC LIMIT ?'
    ).all(...(filters.serviceId ? [filters.serviceId] : []), EXPORT_LIMIT);
    if (format === 'json') {
      const events = rows.length
        ? db.prepare('SELECT * FROM incident_events WHERE incident_id IN (' + rows.map(() => '?').join(',') + ') ORDER BY id ASC')
            .all(...rows.map((r) => r.id))
        : [];
      return {
        contentType: 'application/json',
        body: JSON.stringify({ exportedAt: isoNow(), count: rows.length, incidents: rows, events }),
      };
    }
    if (format !== 'csv') throw new IncidentError("format must be 'csv' or 'json'", 400);
    const header = ['id', 'service_id', 'started_at', 'ended_at', 'status', 'cause', 'group_key',
      'acknowledged_by', 'acknowledged_at', 'assigned_to', 'resolved_at', 'resolved_by', 'reopened_count'];
    const lines = [header.map(csvEscape).join(',')];
    for (const row of rows) lines.push(header.map((key) => csvEscape(row[key])).join(','));
    return { contentType: 'text/csv', body: lines.join('\n') + '\n' };
  }

  // Retention pruning: drop incidents (and their events/links) older than the
  // configured window. Returns how many incidents were removed.
  function pruneIncidents() {
    const cutoff = new Date(now().getTime() - retentionDays * 86_400_000).toISOString();
    db.exec('BEGIN');
    try {
      const stale = db.prepare('SELECT id FROM incidents WHERE started_at < ?').all(cutoff);
      if (stale.length > 0) {
        const placeholders = stale.map(() => '?').join(',');
        const ids = stale.map((r) => r.id);
        db.prepare('DELETE FROM incident_events WHERE incident_id IN (' + placeholders + ')').run(...ids);
        db.prepare('DELETE FROM incident_links WHERE incident_id IN (' + placeholders + ')').run(...ids);
        db.prepare('DELETE FROM incidents WHERE id IN (' + placeholders + ')').run(...ids);
      }
      db.exec('COMMIT');
      return { removed: stale.length, cutoff };
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  return {
    derive,
    acknowledge,
    assign,
    annotate,
    resolve,
    reopen,
    listIncidents,
    getIncident,
    uptimeReport,
    exportIncidents,
    pruneIncidents,
  };
}

module.exports = {
  createIncidents,
  planIncidents,
  computeAvailability,
  csvEscape,
  IncidentError,
  DEFAULT_DEBOUNCE_MS,
  CORRELATION_WINDOW_MS,
  DEFAULT_RETENTION_DAYS,
  MEASUREMENT_NOTE,
};
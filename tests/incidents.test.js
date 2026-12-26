import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, runMigrations, getSchemaVersion, MIGRATIONS } from '../server/db';
import {
  createIncidents, planIncidents, computeAvailability, csvEscape,
  IncidentError, DEFAULT_DEBOUNCE_MS,
} from '../server/incidents';

// Issue #35 acceptance: flapping does not create unbounded duplicate
// incidents; acknowledgement and resolution are audited; reports are
// reproducible from retained samples and handle missing data honestly.

const BASE_MS = 1_700_000_000_000;
const FIXED_NOW = new Date(BASE_MS + 10 * 60 * 60 * 1000);

const cleanup = [];
afterEach(() => {
  while (cleanup.length) {
    const { db, dir } = cleanup.pop();
    try { db.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

function withDb(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'nodedeck-incidents-'));
  const db = openDatabase(dir);
  runMigrations(db, MIGRATIONS);
  const audits = [];
  const audit = { record: (entry) => { audits.push(entry); } };
  const incidents = createIncidents({ db, audit, now: () => FIXED_NOW, ...overrides });
  const ctx = { db, dir, audit, audits, incidents };
  cleanup.push({ db, dir });
  return ctx;
}

function addService(db, id, name) {
  db.prepare('INSERT INTO services (id, name, url, interval_ms) VALUES (?, ?, ?, ?)')
    .run(id, name, `http://${name}.local`, 30_000);
}

function addSamples(db, serviceId, entries) {
  const stmt = db.prepare(
    'INSERT INTO history_samples (service_id, state, status_code, latency_ms, error, checked_at) VALUES (?, ?, ?, ?, ?, ?)'
  );
  for (const [state, offsetMs] of entries) {
    stmt.run(serviceId, state, state === 'up' ? 200 : 503, 10, state === 'up' ? null : 'boom',
      new Date(BASE_MS + offsetMs).toISOString());
  }
}

function sample(state, offsetMs) {
  return { state, checkedAt: new Date(BASE_MS + offsetMs).toISOString() };
}

function insertIncident(db, id, serviceId, status, startedOffsetMs, endedOffsetMs = null) {
  const nowIso = FIXED_NOW.toISOString();
  db.prepare(
    'INSERT INTO incidents (id, service_id, started_at, ended_at, cause, group_key, status, created_at, updated_at) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(id, serviceId, new Date(BASE_MS + startedOffsetMs).toISOString(),
    endedOffsetMs == null ? null : new Date(BASE_MS + endedOffsetMs).toISOString(),
    '503 boom', serviceId, status, nowIso, nowIso);
}

describe('pure planners', () => {
  it('drops isolated single-sample dips (flapping)', () => {
    const samples = [
      sample('up', 0), sample('down', 30_000), sample('up', 60_000),
      sample('down', 90_000), sample('up', 120_000),
    ];
    expect(planIncidents(samples, DEFAULT_DEBOUNCE_MS)).toEqual([]);
  });

  it('treats two consecutive failures as sustained even under the debounce span', () => {
    const samples = [sample('down', 0), sample('down', 30_000), sample('up', 60_000), sample('up', 90_000)];
    const planned = planIncidents(samples, DEFAULT_DEBOUNCE_MS);
    expect(planned).toHaveLength(1);
    expect(planned[0].startedAt).toBe(new Date(BASE_MS).toISOString());
    expect(planned[0].endedAt).toBe(new Date(BASE_MS + 60_000).toISOString());
  });

  it('keeps the incident open when recovery is not sustained', () => {
    const samples = [sample('down', 0), sample('down', 30_000), sample('up', 60_000), sample('down', 90_000)];
    const planned = planIncidents(samples, DEFAULT_DEBOUNCE_MS);
    expect(planned).toHaveLength(1);
    expect(planned[0].endedAt).toBeNull();
  });

  it('computeAvailability returns null for zero samples, else a rounded pct', () => {
    expect(computeAvailability(0, 0)).toBeNull();
    expect(computeAvailability(4, 3)).toBe(75);
    expect(computeAvailability(3, 1)).toBeCloseTo(33.3, 1);
  });

  it('csvEscape quotes fields and neutralizes spreadsheet formulas', () => {
    expect(csvEscape(null)).toBe('');
    expect(csvEscape('plain')).toBe('plain');
    expect(csvEscape('a,b')).toBe('"a,b"');
    expect(csvEscape('say "hi"')).toBe('"say ""hi"""');
    expect(csvEscape('line\nbreak')).toBe('"line\nbreak"');
    for (const value of ['=1+1', '+1+1', '-1+1', '@SUM(A1:A2)', '  =1+1', '\t=1+1', '\uFEFF=1+1']) {
      expect(csvEscape(value)).toBe("'" + value);
    }
    expect(csvEscape('=HYPERLINK("https://example.test","open")'))
      .toBe('"\'=HYPERLINK(""https://example.test"",""open"")"');
  });
});

describe('derivation against retained samples', () => {
  it('never creates incidents from flapping alone', () => {
    const { db, incidents } = withDb();
    addService(db, 'web', 'web');
    addSamples(db, 'web', [
      ['up', 0], ['down', 30_000], ['up', 60_000], ['down', 90_000], ['up', 120_000],
      ['down', 150_000], ['up', 180_000],
    ]);
    const result = incidents.derive(['web']);
    expect(result.created).toEqual([]);
    expect(incidents.listIncidents({ serviceId: 'web' })).toHaveLength(0);
  });

  it('backfills a sustained outage that already recovered as one resolved incident', () => {
    const { db, incidents, audits } = withDb();
    addService(db, 'web', 'web');
    addSamples(db, 'web', [
      ['up', 0], ['down', 60_000], ['down', 120_000], ['up', 180_000], ['up', 240_000],
    ]);
    const result = incidents.derive(['web']);
    expect(result.created).toHaveLength(1);
    const [incident] = incidents.listIncidents({ serviceId: 'web' });
    expect(incident.status).toBe('resolved');
    expect(incident.ended_at).toBe(new Date(BASE_MS + 180_000).toISOString());
    expect(audits.some((a) => a.action === 'incident.create')).toBe(true);
  });

  it('reopens a recently resolved incident instead of duplicating it (bounded flapping)', () => {
    const { db, incidents } = withDb();
    addService(db, 'db', 'db');
    // First outage resolves at 6 min; recurrence starts 1 min later (< 5 min window).
    addSamples(db, 'db', [
      ['down', 360_000], ['down', 420_000], ['up', 480_000], ['up', 540_000],
      ['down', 600_000], ['down', 660_000],
    ]);
    const first = incidents.derive(['db']);
    expect(first.created).toHaveLength(1); // the recovered outage is backfilled
    expect(first.reopened).toHaveLength(1); // the recurrence reopens, not duplicates
    expect(incidents.listIncidents({ serviceId: 'db' })).toHaveLength(1);
    const [incident] = incidents.listIncidents({ serviceId: 'db' });
    expect(incident.status).toBe('open');
    expect(incident.reopened_count).toBe(1);
    expect(incident.ended_at).toBeNull();
    // Deriving again over the same samples is idempotent: no duplicate rows,
    // no reopen spam.
    const second = incidents.derive(['db']);
    expect(second.created).toEqual([]);
    expect(second.reopened).toEqual([]);
    expect(incidents.listIncidents({ serviceId: 'db' })).toHaveLength(1);
  });

  it('auto-resolves an open incident once recovery is sustained', () => {
    const { db, incidents, audits } = withDb();
    addService(db, 'api', 'api');
    insertIncident(db, 'inc-open', 'api', 'open', 0);
    addSamples(db, 'api', [['down', 0], ['down', 60_000], ['up', 120_000], ['up', 180_000]]);
    const result = incidents.derive(['api']);
    expect(result.closed).toEqual(['inc-open']);
    const detail = incidents.getIncident('inc-open');
    expect(detail.incident.status).toBe('resolved');
    expect(detail.events.some((e) => e.action === 'auto-resolve')).toBe(true);
    expect(audits.some((a) => a.action === 'incident.auto-resolve')).toBe(true);
  });

  it('links rule firings inside the incident window as evidence', () => {
    const { db, incidents } = withDb();
    addService(db, 'web', 'web');
    db.prepare('INSERT INTO event_rules (id, name, metric, operator, action, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('rule-1', 'web down', 'state', 'eq', 'notify', FIXED_NOW.toISOString(), FIXED_NOW.toISOString());
    db.prepare('INSERT INTO rule_firings (rule_id, fired_at, service_id, detail) VALUES (?, ?, ?, ?)')
      .run('rule-1', new Date(BASE_MS + 90_000).toISOString(), 'web', 'fired');
    addSamples(db, 'web', [['down', 60_000], ['down', 120_000], ['up', 180_000], ['up', 240_000]]);
    incidents.derive(['web']);
    const [incident] = incidents.listIncidents({ serviceId: 'web' });
    const detail = incidents.getIncident(incident.id);
    expect(detail.links.some((l) => l.kind === 'rule_firing')).toBe(true);
  });
});

describe('audited operations', () => {
  it('acknowledge, assign, annotate, resolve, reopen transition and audit correctly', () => {
    const { db, incidents, audits } = withDb();
    addService(db, 'web', 'web');
    insertIncident(db, 'inc-1', 'web', 'open', 0);

    const acked = incidents.acknowledge('inc-1', 'alice');
    expect(acked.status).toBe('acknowledged');
    expect(acked.acknowledged_by).toBe('alice');
    expect(audits.some((a) => a.action === 'incident.acknowledge' && a.actor === 'alice')).toBe(true);

    const assigned = incidents.assign('inc-1', 'alice', 'bob');
    expect(assigned.assigned_to).toBe('bob');

    incidents.annotate('inc-1', 'alice', 'checking upstream');
    const detail = incidents.getIncident('inc-1');
    expect(detail.events.filter((e) => e.action === 'annotate')).toHaveLength(1);

    const resolved = incidents.resolve('inc-1', 'alice');
    expect(resolved.status).toBe('resolved');
    expect(resolved.resolved_by).toBe('alice');
    expect(audits.some((a) => a.action === 'incident.resolve')).toBe(true);

    const reopened = incidents.reopen('inc-1', 'alice');
    expect(reopened.status).toBe('open');
    expect(reopened.reopened_count).toBe(1);
    expect(reopened.resolved_at).toBeNull();
  });

  it('rejects invalid transitions with 404/409 and empty inputs with 400', () => {
    const { db, incidents } = withDb();
    addService(db, 'web', 'web');
    insertIncident(db, 'inc-2', 'web', 'resolved', 0, 60_000);
    expect(() => incidents.acknowledge('missing', 'x')).toThrowError(/not found/);
    try { incidents.acknowledge('inc-2', 'x'); expect.fail('should throw'); }
    catch (e) { expect(e).toBeInstanceOf(IncidentError); expect(e.status).toBe(409); }
    try { incidents.resolve('inc-2', 'x'); expect.fail('should throw'); }
    catch (e) { expect(e.status).toBe(409); }
    try { incidents.assign('inc-2', 'x', '  '); expect.fail('should throw'); }
    catch (e) { expect(e.status).toBe(400); }
    try { incidents.annotate('inc-2', 'x', ''); expect.fail('should throw'); }
    catch (e) { expect(e.status).toBe(400); }
  });

  it('fails closed: an audit write failure rolls the whole operation back', () => {
    const { db } = withDb();
    addService(db, 'web', 'web');
    insertIncident(db, 'inc-3', 'web', 'open', 0);
    const incidents = createIncidents({
      db,
      audit: { record: () => { throw new Error('audit unavailable'); } },
      now: () => FIXED_NOW,
    });
    expect(() => incidents.acknowledge('inc-3', 'alice')).toThrow(/audit unavailable/);
    const row = db.prepare('SELECT status FROM incidents WHERE id = ?').get('inc-3');
    expect(row.status).toBe('open'); // rolled back, never landed unaudited
  });
});

describe('uptime reports', () => {
  it('computes availability and coverage over a window', () => {
    const { db, incidents } = withDb();
    addService(db, 'web', 'web');
    addSamples(db, 'web', [
      ['up', 0], ['up', 60_000], ['down', 120_000], ['up', 180_000],
    ]);
    const report = incidents.uptimeReport(new Date(BASE_MS).toISOString(), new Date(BASE_MS + 180_000).toISOString());
    const [row] = report.services;
    expect(row.sampleCount).toBe(4);
    expect(row.availabilityPct).toBe(75);
    expect(row.coveragePct).toBe(100);
    expect(report.measurementNote).toMatch(/probe-based/i);
  });

  it('reports missing data honestly: null availability, null coverage', () => {
    const { db, incidents } = withDb();
    addService(db, 'quiet', 'quiet'); // no samples at all
    const report = incidents.uptimeReport(new Date(BASE_MS).toISOString(), new Date(BASE_MS + 600_000).toISOString());
    const [row] = report.services;
    expect(row.sampleCount).toBe(0);
    expect(row.availabilityPct).toBeNull();
    expect(row.coveragePct).toBeNull();
    expect(row.firstSampleAt).toBeNull();
  });

  it('rejects malformed or inverted windows', () => {
    const { incidents } = withDb();
    try { incidents.uptimeReport('not-a-date', new Date().toISOString()); expect.fail('should throw'); }
    catch (e) { expect(e).toBeInstanceOf(IncidentError); expect(e.status).toBe(400); }
    try {
      incidents.uptimeReport(new Date(BASE_MS + 60_000).toISOString(), new Date(BASE_MS).toISOString());
      expect.fail('should throw');
    } catch (e) { expect(e.status).toBe(400); }
  });
});

describe('incident creation atomicity', () => {
  it('rolls back the incident, event and evidence links when audit persistence fails', () => {
    const { db, incidents } = withDb({
      audit: { record: () => { throw new Error('audit storage unavailable'); } }
    });
    addService(db, 'web', 'web');
    addSamples(db, 'web', [['down', 0], ['down', 30_000]]);

    expect(() => incidents.derive(['web'])).toThrow('audit storage unavailable');
    expect(db.prepare('SELECT COUNT(*) AS count FROM incidents').get().count).toBe(0);
    expect(db.prepare('SELECT COUNT(*) AS count FROM incident_events').get().count).toBe(0);
    expect(db.prepare('SELECT COUNT(*) AS count FROM incident_links').get().count).toBe(0);
  });
});

describe('export and retention', () => {
  it('exports CSV with header and escaped fields, JSON with events', () => {
    const { db, incidents } = withDb();
    addService(db, 'web', 'web');
    insertIncident(db, 'inc-4', 'web', 'open', 0);
    const csv = incidents.exportIncidents('csv');
    expect(csv.contentType).toBe('text/csv');
    expect(csv.body.split('\n')[0]).toContain('id,service_id,started_at');
    expect(csv.body.trim().split('\n')).toHaveLength(2);
    const json = incidents.exportIncidents('json');
    const parsed = JSON.parse(json.body);
    expect(parsed.count).toBe(1);
    expect(parsed.incidents[0].id).toBe('inc-4');
    try { incidents.exportIncidents('xml'); expect.fail('should throw'); }
    catch (e) { expect(e.status).toBe(400); }
  });

  it('prunes incidents older than retention, cascading events and links', () => {
    const { db, incidents } = withDb({ retentionDays: 1 });
    addService(db, 'old-svc', 'old');
    addService(db, 'new-svc', 'new');
    insertIncident(db, 'inc-old', 'old-svc', 'resolved', -2 * 86_400_000, -2 * 86_400_000 + 60_000);
    insertIncident(db, 'inc-new', 'new-svc', 'open', 0);
    db.prepare('INSERT INTO incident_events (incident_id, at, actor, action, detail) VALUES (?, ?, ?, ?, ?)')
      .run('inc-old', FIXED_NOW.toISOString(), 'system', 'create', '{}');
    const result = incidents.pruneIncidents();
    expect(result.removed).toBe(1);
    expect(incidents.listIncidents()).toHaveLength(1);
    expect(incidents.listIncidents()[0].id).toBe('inc-new');
    const orphanEvents = db.prepare('SELECT COUNT(*) AS c FROM incident_events WHERE incident_id = ?').get('inc-old');
    expect(orphanEvents.c).toBe(0);
  });

  it('current migration version is applied and reads 13', () => {
    const { db } = withDb();
    expect(getSchemaVersion(db)).toBe(13);
  });
});
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

// Issue #38 acceptance: a SQLite volume created at ANY supported prior schema
// version upgrades to the current schema with its data preserved, migrations
// are idempotent, and a mid-migration failure rolls back leaving the previous
// version intact and usable. All runs happen on ephemeral temp volumes.
const require = createRequire(import.meta.url);
const { openDatabase, runMigrations, getSchemaVersion, MIGRATIONS } = require('../server/db.js');
const { createStore } = require('../server/store.js');

const CURRENT_SCHEMA_VERSION = MIGRATIONS.reduce((max, m) => Math.max(max, m.version), 0);

const cleanupDirs = [];
const cleanupDbs = [];

function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function openTracked(dir) {
  const db = openDatabase(dir);
  cleanupDbs.push(db);
  return db;
}

afterEach(() => {
  while (cleanupDbs.length) {
    try { cleanupDbs.pop().close(); } catch { /* already closed */ }
  }
  while (cleanupDirs.length) {
    rmSync(cleanupDirs.pop(), { recursive: true, force: true });
  }
});

// Seeds one representative row in every table that exists at the given schema
// version, using raw SQL so the seed never depends on modules that assume the
// full schema.
function seedEra(db, version) {
  const now = new Date().toISOString();
  db.prepare('INSERT INTO services (id, name, url, interval_ms) VALUES (?, ?, ?, ?)')
    .run('router', 'Router', 'http://192.168.1.1/', 60000);
  db.prepare('INSERT INTO history_samples (service_id, state, status_code, latency_ms, error, checked_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run('router', 'up', 200, 4, null, now);
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('seed-era', 'v' + version);
  if (version >= 2) {
    db.prepare('INSERT INTO accounts (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('acct1', 'operator-one', 'hash-placeholder', 'operator', now);
    db.prepare('INSERT INTO audit_log (at, actor, action, target, detail, ip) VALUES (?, ?, ?, ?, ?, ?)')
      .run(now, 'operator-one', 'login', 'session', 'seed row', '127.0.0.1');
  }
  let firingId = null;
  if (version >= 3) {
    db.prepare('INSERT INTO topology_nodes (id, name, kind, source, labels, tags, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('node1', 'Core switch', 'host', 'manual', '{}', '[]', now, now);
    db.prepare('INSERT INTO event_rules (id, name, metric, service_id, operator, threshold, action, params, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('rule1', 'latency-high', 'latency_ms', 'router', 'gt', 50, 'notify', '{}', 1, now, now);
    // rule_firings keeps one shape across every version that has it (v3+):
    // id, rule_id, fired_at, sample_id, detail — no service_id column.
    const info = db.prepare('INSERT INTO rule_firings (rule_id, fired_at, sample_id, detail) VALUES (?, ?, ?, ?)')
      .run('rule1', now, 1, 'seed firing');
    firingId = Number(info.lastInsertRowid);
  }
  if (version >= 5) {
    db.prepare('INSERT INTO rule_outbox (firing_id, rule_id, service_id, channel, payload, next_attempt_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(firingId, 'rule1', 'router', 'log', '{"seed":true}', now, now);
  }
  if (version >= 6) {
    db.prepare('INSERT INTO incidents (id, service_id, started_at, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('inc1', 'router', now, 'open', now, now);
  }
}

describe('schema upgrades preserve data', () => {
  for (let from = 1; from < CURRENT_SCHEMA_VERSION; from += 1) {
    it(`volume at schema v${from} upgrades to v${CURRENT_SCHEMA_VERSION} with every seeded row intact`, () => {
      const dir = tempDir('nodedeck-upgrade-');
      let db = openTracked(dir);
      runMigrations(db, MIGRATIONS.filter((m) => m.version <= from));
      expect(getSchemaVersion(db)).toBe(from);
      seedEra(db, from);
      db.close();

      // Reopen as a fresh instance would: full migration run upgrades the volume.
      db = openTracked(dir);
      expect(runMigrations(db, MIGRATIONS)).toBe(CURRENT_SCHEMA_VERSION);
      // Idempotent: re-running records nothing twice.
      expect(runMigrations(db, MIGRATIONS)).toBe(CURRENT_SCHEMA_VERSION);
      expect(db.prepare('SELECT COUNT(*) AS c FROM schema_migrations').get().c).toBe(CURRENT_SCHEMA_VERSION);

      const store = createStore(db);
      expect(store.listServices().map((s) => s.id)).toEqual(['router']);
      expect(store.historyFor('router', 10)).toHaveLength(1);

      const count = (table) => db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c;
      expect(count('services')).toBe(1);
      expect(count('history_samples')).toBe(1);
      expect(count('meta')).toBe(1);
      if (from >= 2) {
        expect(count('accounts')).toBe(1);
        expect(count('audit_log')).toBe(1);
      }
      if (from >= 3) {
        expect(count('topology_nodes')).toBe(1);
        expect(count('event_rules')).toBe(1);
        expect(count('rule_firings')).toBe(1);
      }
      if (from >= 5) expect(count('rule_outbox')).toBe(1);
      if (from >= 6) expect(count('incidents')).toBe(1);

      // Tables introduced after `from` exist and accept writes (NULL sensor
      // values stay NULL — never coerced).
      db.prepare('INSERT INTO host_metrics (service_id, metric, value, unit, collected_at, tier) VALUES (?, ?, ?, ?, ?, ?)')
        .run('router', 'cpu_percent', null, 'percent', new Date().toISOString(), 'raw');
      expect(count('host_metrics')).toBe(1);
      expect(count('metric_aggregates')).toBe(0);
    });
  }
});

describe('migration failure safety', () => {
  it('a mid-migration failure rolls back and leaves the previous version intact and usable', () => {
    const dir = tempDir('nodedeck-rollback-');
    const db = openTracked(dir);
    runMigrations(db, MIGRATIONS.slice(0, 1));
    db.prepare('INSERT INTO services (id, name, url, interval_ms) VALUES (?, ?, ?, ?)')
      .run('keep', 'Keep', 'http://10.0.0.1/', 60000);

    const exploding = {
      version: 2,
      up(target) {
        target.exec('CREATE TABLE boom_table (x INTEGER)');
        throw new Error('mid-migration failure');
      }
    };
    expect(() => runMigrations(db, [...MIGRATIONS.slice(0, 1), exploding]))
      .toThrow(/mid-migration failure/);

    // Rolled back: version unchanged, partial table absent, database usable.
    expect(getSchemaVersion(db)).toBe(1);
    expect(() => db.prepare('SELECT x FROM boom_table').get()).toThrow();
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('post-failure', 'ok');
    expect(db.prepare('SELECT value FROM meta WHERE key = ?').get('post-failure').value).toBe('ok');
  });
});
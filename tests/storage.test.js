import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, utimesSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

// Issue #15 acceptance: SQLite persistence with versioned migrations, seeded
// file-based config, bounded history and transactional service replacement.
const require = createRequire(import.meta.url);
const { openDatabase, runMigrations, getSchemaVersion, MIGRATIONS } = require('../server/db.js');
const { createStore, MAX_HISTORY_PER_SERVICE } = require('../server/store.js');
const { validateServices, seedConfig } = require('../server/services.js');

const cleanup = [];

afterEach(() => {
  while (cleanup.length) {
    const { db, dir } = cleanup.pop();
    try { db.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

function openTemp() {
  const dir = mkdtempSync(join(tmpdir(), 'nodedeck-storage-'));
  const db = openDatabase(dir);
  cleanup.push({ db, dir });
  return { db, dir, store: createStore(db) };
}

function hasTable(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

// Fixed epoch so every call produces identical timestamps (deterministic
// comparisons instead of Date.now() drift between record and assert).
const BASE_MS = 1_700_000_000_000;
function sample(serviceId, index) {
  return {
    id: serviceId,
    state: 'up',
    statusCode: 200,
    latencyMs: 5,
    checkedAt: new Date(BASE_MS + index * 1000).toISOString()
  };
}

describe('SQLite migrations', () => {
  it('applies every migration once, records the version and is idempotent', () => {
    const { db } = openTemp();
    expect(getSchemaVersion(db)).toBe(0);
    runMigrations(db, MIGRATIONS);
    expect(getSchemaVersion(db)).toBe(13);
    // Second run must be a no-op: no duplicate rows, no errors.
    runMigrations(db, MIGRATIONS);
    expect(getSchemaVersion(db)).toBe(13);
    const rows = db.prepare('SELECT version FROM schema_migrations').all();
    expect(rows.map((row) => row.version)).toEqual(MIGRATIONS.map((m) => m.version));
    expect(hasTable(db, 'services')).toBe(true);
    expect(hasTable(db, 'history_samples')).toBe(true);
    expect(hasTable(db, 'topology_nodes')).toBe(true);
    expect(hasTable(db, 'event_rules')).toBe(true);
    expect(hasTable(db, 'meta')).toBe(true);
    expect(hasTable(db, 'accounts')).toBe(true);
    expect(hasTable(db, 'sessions')).toBe(true);
    expect(hasTable(db, 'vault_entries')).toBe(true);
    expect(hasTable(db, 'audit_log')).toBe(true);
    expect(hasTable(db, 'rule_outbox')).toBe(true);
    expect(!!db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_history_service_checked'"
    ).get()).toBe(true);
  });

  it('rolls back a failing migration and keeps the previous version intact', () => {
    const { db } = openTemp();
    const migrations = [
      { version: 1, up(conn) { conn.exec('CREATE TABLE good_table (a TEXT)'); } },
      {
        version: 2,
        up(conn) {
          conn.exec('CREATE TABLE partial_table (a TEXT)');
          throw new Error('migration boom');
        }
      }
    ];
    expect(() => runMigrations(db, migrations)).toThrow('migration boom');
    expect(getSchemaVersion(db)).toBe(1);
    expect(hasTable(db, 'good_table')).toBe(true); // committed migration survives
    expect(hasTable(db, 'partial_table')).toBe(false); // failed migration rolled back
    // A corrected migration set then applies cleanly from version 1.
    runMigrations(db, [migrations[0], { version: 2, up(conn) { conn.exec('CREATE TABLE fixed_table (a TEXT)'); } }]);
    expect(getSchemaVersion(db)).toBe(2);
    expect(hasTable(db, 'fixed_table')).toBe(true);
  });
});


describe('store history', () => {
  it('prunes each service beyond MAX_HISTORY_PER_SERVICE, oldest first', () => {
    const { db, store } = openTemp();
    runMigrations(db, MIGRATIONS);
    store.replaceServices(validateServices([
      { id: 'router', name: 'Router', url: 'http://192.168.1.1/' }
    ]));
    const total = MAX_HISTORY_PER_SERVICE + 5;
    for (let i = 0; i < total; i += 1) store.recordSample('router', sample('router', i));
    const kept = store.historyFor('router', total);
    expect(kept).toHaveLength(MAX_HISTORY_PER_SERVICE);
    // Oldest samples were deleted; the newest survived and ordering is oldest-first.
    expect(kept[0].checkedAt).toBe(sample('router', 5).checkedAt);
    expect(kept[kept.length - 1].checkedAt).toBe(sample('router', total - 1).checkedAt);
  });

  it('latestSamples returns the newest sample per service; historyFor is bounded and ordered', () => {
    const { db, store } = openTemp();
    runMigrations(db, MIGRATIONS);
    store.replaceServices(validateServices([
      { id: 'a', name: 'A', url: 'http://192.168.1.1/' },
      { id: 'b', name: 'B', url: 'http://192.168.1.2/' }
    ]));
    store.recordSample('a', sample('a', 0));
    store.recordSample('b', sample('b', 1));
    store.recordSample('a', sample('a', 2));
    const latest = store.latestSamples();
    expect(latest.a.checkedAt).toBe(sample('a', 2).checkedAt);
    expect(latest.b.checkedAt).toBe(sample('b', 1).checkedAt);
    const recent = store.historyFor('a', 2);
    expect(recent).toHaveLength(2);
    expect(recent.map((row) => row.checkedAt)).toEqual([sample('a', 0).checkedAt, sample('a', 2).checkedAt]);
  });

  it('replaceServices rejects invalid lists transactionally, keeping the prior config', () => {
    const { db, store } = openTemp();
    runMigrations(db, MIGRATIONS);
    const good = validateServices([{ id: 'router', name: 'Router', url: 'http://192.168.1.1/' }]);
    store.replaceServices(good);
    expect(store.listServices()).toHaveLength(1);
    // Duplicate id violates PRIMARY KEY mid-transaction -> full rollback.
    expect(() => store.replaceServices([...good, { ...good[0], name: 'Other' }])).toThrow();
    expect(store.listServices()).toHaveLength(1);
    // Missing name violates NOT NULL -> full rollback.
    expect(() => store.replaceServices([{ id: 'x', name: undefined, url: 'http://192.168.1.9/', intervalMs: 60000 }])).toThrow();
    expect(store.listServices()).toHaveLength(1);
    expect(store.listServices()[0].id).toBe('router');
  });
});

describe('seedConfig mtime workflow', () => {
  it('seeds once, skips when mtime is unchanged, re-seeds on change, tolerates a missing file', async () => {
    const { dir, db, store } = openTemp();
    runMigrations(db, MIGRATIONS);
    const file = join(dir, 'services.json');
    writeFileSync(file, JSON.stringify([{ id: 'router', name: 'Router', url: 'http://192.168.1.1/', intervalMs: 60000 }]));

    const seeded = await seedConfig(store, file);
    expect(seeded).toHaveLength(1);
    expect(store.listServices()[0].id).toBe('router');

    // Same file, edited content but preserved mtime -> must NOT re-seed.
    // Numeric seconds keep full sub-ms precision through utimesSync.
    const stat = statSync(file);
    writeFileSync(file, JSON.stringify([{ id: 'other', name: 'Other', url: 'http://192.168.1.2/', intervalMs: 60000 }]));
    utimesSync(file, stat.atimeMs / 1000, stat.mtimeMs / 1000);
    const skipped = await seedConfig(store, file);
    expect(skipped[0].id).toBe('router');
    expect(store.listServices()[0].id).toBe('router');

    // Force a distinct mtime instead of relying on filesystem timestamp
    // resolution or how quickly the test runner performs consecutive writes.
    writeFileSync(file, JSON.stringify([{ id: 'nas', name: 'NAS', url: 'http://192.168.1.20/', intervalMs: 60000 }]));
    const changedMtimeMs = statSync(file).mtimeMs + 2_000;
    utimesSync(file, changedMtimeMs / 1000, changedMtimeMs / 1000);
    const reseeded = await seedConfig(store, file);
    expect(reseeded[0].id).toBe('nas');
    expect(store.listServices()[0].id).toBe('nas');

    // No file mounted: the database stays authoritative, nothing is wiped.
    const missing = join(dir, 'absent-services.json');
    const authoritative = await seedConfig(store, missing);
    expect(authoritative[0].id).toBe('nas');

    // An invalid file throws and leaves the persisted configuration untouched.
    writeFileSync(file, JSON.stringify([
      { id: 'dup', name: 'Dup', url: 'http://192.168.1.1/' },
      { id: 'dup', name: 'Dup', url: 'http://192.168.1.2/' }
    ]));
    // Back-to-back writes can land in the same truncated millisecond, which
    // would leave the mtime stamp unchanged and make seedConfig skip the
    // re-seed path entirely. Pin a clearly newer mtime so the validation
    // path below is exercised deterministically.
    utimesSync(file, Date.now() / 1000, Date.now() / 1000 + 5);
    await expect(seedConfig(store, file)).rejects.toThrow('Duplicate service id');
    expect(store.listServices()[0].id).toBe('nas');
  });
});
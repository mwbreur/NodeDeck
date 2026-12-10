'use strict';

// SQLite persistence for NodeDeck (issue #15). Uses the built-in node:sqlite
// module (DatabaseSync) — no external dependencies. The database lives at
// <dataDir>/nodedeck.db with WAL journaling so probes can write while readers
// query, and busy_timeout so concurrent writers wait instead of failing.

const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const DB_FILENAME = 'nodedeck.db';
const BUSY_TIMEOUT_MS = 5000;

function openDatabase(dataDir) {
  const db = new DatabaseSync(path.join(dataDir, DB_FILENAME));
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = ' + BUSY_TIMEOUT_MS);
  return db;
}

function hasTable(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

function getSchemaVersion(db) {
  if (!hasTable(db, 'schema_migrations')) return 0;
  const row = db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get();
  return row && row.version != null ? row.version : 0;
}

// Versioned migrations. Each migration is applied inside its own BEGIN/COMMIT:
// a failure rolls back that migration only, leaving the database at the
// previous version with no partial state. Migrations are idempotent — already
// applied versions are skipped.
function runMigrations(db, migrations) {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (' +
    'version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
  const current = getSchemaVersion(db);
  const ordered = [...migrations].sort((a, b) => a.version - b.version);
  for (const migration of ordered) {
    if (migration.version <= current) continue;
    db.exec('BEGIN');
    try {
      migration.up(db);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
        .run(migration.version, new Date().toISOString());
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  return getSchemaVersion(db);
}

const MIGRATIONS = [
  {
    version: 1,
    up(db) {
      db.exec(
        'CREATE TABLE services (' +
        'id TEXT PRIMARY KEY, name TEXT NOT NULL, url TEXT NOT NULL, interval_ms INTEGER NOT NULL)'
      );
      db.exec(
        'CREATE TABLE history_samples (' +
        'id INTEGER PRIMARY KEY AUTOINCREMENT, service_id TEXT NOT NULL, state TEXT NOT NULL, ' +
        'status_code INTEGER, latency_ms INTEGER, error TEXT, checked_at TEXT NOT NULL)'
      );
      db.exec('CREATE INDEX idx_history_service_checked ON history_samples (service_id, checked_at)');
      db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)');
    }
  }
  ,
  {
    // Issue #16: accounts, sessions, encrypted credential vault, audit log.
    version: 2,
    up(db) {
      db.exec(
        'CREATE TABLE accounts (' +
        'id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, ' +
        'role TEXT NOT NULL CHECK (role IN (\'admin\', \'operator\', \'viewer\')), created_at TEXT NOT NULL)'
      );
      db.exec(
        'CREATE TABLE sessions (' +
        'token_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id), ' +
        'created_at TEXT NOT NULL, expires_at TEXT NOT NULL)'
      );
      db.exec('CREATE INDEX idx_sessions_expiry ON sessions (expires_at)');
      db.exec(
        'CREATE TABLE vault_entries (' +
        'id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, ' +
        'ciphertext TEXT NOT NULL, updated_at TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0)'
      );
      db.exec(
        'CREATE TABLE audit_log (' +
        'id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT, action TEXT NOT NULL, ' +
        'target TEXT, detail TEXT, ip TEXT)'
      );
      db.exec('CREATE INDEX idx_audit_at ON audit_log (at)');
    }
  }
];

module.exports = { openDatabase, runMigrations, getSchemaVersion, MIGRATIONS, DB_FILENAME };
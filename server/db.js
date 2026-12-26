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
  ,
  {
    // Issue #19: topology graph, event rules + firings, discovery runs.
    version: 3,
    up(db) {
      db.exec(
        'CREATE TABLE topology_nodes (' +
        'id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, ' +
        'kind TEXT NOT NULL CHECK (kind IN (\'host\', \'container\', \'service\', \'network\', \'device\', \'other\')), ' +
        'source TEXT NOT NULL CHECK (source IN (\'manual\', \'discovery\', \'adapter\')), ' +
        'labels TEXT NOT NULL DEFAULT \'{}\', tags TEXT NOT NULL DEFAULT \'[]\', ' +
        'created_at TEXT NOT NULL, updated_at TEXT NOT NULL)'
      );
      db.exec(
        'CREATE TABLE topology_edges (' +
        'id TEXT PRIMARY KEY, source_node_id TEXT NOT NULL REFERENCES topology_nodes(id), ' +
        'target_node_id TEXT NOT NULL REFERENCES topology_nodes(id), ' +
        'relation TEXT NOT NULL CHECK (relation IN (\'depends_on\', \'connects_to\', \'member_of\', \'hosts\')), ' +
        'verified INTEGER NOT NULL DEFAULT 0 CHECK (verified IN (0, 1)), ' +
        'evidence TEXT, created_at TEXT NOT NULL, ' +
        'UNIQUE (source_node_id, target_node_id, relation))'
      );
      db.exec(
        'CREATE TABLE event_rules (' +
        'id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, ' +
        'metric TEXT NOT NULL CHECK (metric IN (\'state\', \'latency_ms\', \'status_code\')), ' +
        'service_id TEXT, operator TEXT NOT NULL CHECK (operator IN (\'eq\', \'ne\', \'gt\', \'lt\', \'changed\')), ' +
        'threshold REAL, action TEXT NOT NULL DEFAULT \'notify\', params TEXT NOT NULL DEFAULT \'{}\', ' +
        'enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)), ' +
        'created_at TEXT NOT NULL, updated_at TEXT NOT NULL)'
      );
      db.exec(
        'CREATE TABLE rule_firings (' +
        'id INTEGER PRIMARY KEY AUTOINCREMENT, rule_id TEXT NOT NULL REFERENCES event_rules(id), ' +
        'fired_at TEXT NOT NULL, sample_id INTEGER, detail TEXT)'
      );
      db.exec('CREATE INDEX idx_firings_rule_at ON rule_firings (rule_id, fired_at)');
      db.exec(
        'CREATE TABLE discovery_runs (' +
        'id TEXT PRIMARY KEY, mode TEXT NOT NULL CHECK (mode IN (\'preview\', \'run\')), ' +
        'cidr TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, ' +
        'targets_scanned INTEGER NOT NULL DEFAULT 0, found_json TEXT NOT NULL DEFAULT \'[]\', ' +
        'status TEXT NOT NULL DEFAULT \'ok\')'
      );
    }
  }
  ,
  {
    // Issue #29: rule firings deduplicated independently per (rule, service,
    // sample). Adds service_id to rule_firings, backfills it from
    // history_samples for rows whose sample still exists, collapses any
    // pre-existing duplicate (rule, service, sample) rows keeping the oldest,
    // then enforces durability with a unique index so concurrent evaluators
    // cannot double-fire.
    version: 4,
    up(db) {
      db.exec('ALTER TABLE rule_firings ADD COLUMN service_id TEXT');
      db.exec(
        'UPDATE rule_firings SET service_id = (' +
        'SELECT hs.service_id FROM history_samples hs WHERE hs.id = rule_firings.sample_id) ' +
        'WHERE service_id IS NULL AND sample_id IS NOT NULL'
      );
      db.exec(
        'DELETE FROM rule_firings ' +
        'WHERE sample_id IS NOT NULL AND id NOT IN (' +
        'SELECT MIN(id) FROM rule_firings WHERE sample_id IS NOT NULL ' +
        'GROUP BY rule_id, service_id, sample_id)'
      );
     db.exec(
       'CREATE UNIQUE INDEX idx_firings_rule_service_sample ' +
       'ON rule_firings (rule_id, service_id, sample_id)'
     );
    }
  },
  {
    // Issue #30: outbox/dispatch queue separating rule side effects from
    // condition evaluation. A firing enqueues delivery rows here; a dispatcher
    // drains them with bounded attempts, exponential backoff and dead-letter
    // visibility. The unique (firing, channel) index makes enqueue idempotent,
    // so retries and repeated evaluations never duplicate deliveries, and the
    // persisted next_attempt_at lets dispatch resume correctly after restart.
    version: 5,
    up(db) {
      db.exec(
        'CREATE TABLE rule_outbox (' +
        'id INTEGER PRIMARY KEY AUTOINCREMENT, ' +
        'firing_id INTEGER REFERENCES rule_firings(id), ' +
        'rule_id TEXT NOT NULL REFERENCES event_rules(id), ' +
        'service_id TEXT, ' +
        'channel TEXT NOT NULL CHECK (channel IN (\'log\', \'webhook\')), ' +
        'payload TEXT NOT NULL, ' +
        'status TEXT NOT NULL DEFAULT \'pending\' CHECK (status IN (\'pending\', \'delivered\', \'dead\')), ' +
        'attempts INTEGER NOT NULL DEFAULT 0, ' +
        'next_attempt_at TEXT NOT NULL, ' +
        'last_error TEXT, ' +
        'created_at TEXT NOT NULL, ' +
        'delivered_at TEXT)'
      );
     db.exec('CREATE UNIQUE INDEX idx_outbox_firing_channel ON rule_outbox (firing_id, channel)');
     db.exec('CREATE INDEX idx_outbox_status_due ON rule_outbox (status, next_attempt_at)');
   }
 }
  ,
  {
    // Issue #35: incident lifecycle. Incidents derived from sustained
    // failure/recovery transitions, an append-only event log auditing every
    // acknowledge/assign/annotate/resolve/reopen, and evidence links back to
    // rule firings and notification deliveries so reports stay reproducible
    // from retained samples.
    version: 6,
    up(db) {
      db.exec(
        'CREATE TABLE incidents (' +
        'id TEXT PRIMARY KEY, service_id TEXT NOT NULL REFERENCES services(id), ' +
        'started_at TEXT NOT NULL, ended_at TEXT, cause TEXT, group_key TEXT, ' +
        'status TEXT NOT NULL DEFAULT \'open\' CHECK (status IN (\'open\', \'acknowledged\', \'resolved\')), ' +
        'acknowledged_by TEXT, acknowledged_at TEXT, assigned_to TEXT, ' +
        'resolved_at TEXT, resolved_by TEXT, reopened_count INTEGER NOT NULL DEFAULT 0, ' +
        'created_at TEXT NOT NULL, updated_at TEXT NOT NULL)'
      );
      db.exec('CREATE INDEX idx_incidents_service_started ON incidents (service_id, started_at)');
      db.exec('CREATE INDEX idx_incidents_status ON incidents (status)');
      db.exec(
        'CREATE TABLE incident_events (' +
        'id INTEGER PRIMARY KEY AUTOINCREMENT, incident_id TEXT NOT NULL REFERENCES incidents(id), ' +
        'at TEXT NOT NULL, actor TEXT, action TEXT NOT NULL, detail TEXT)');
      db.exec('CREATE INDEX idx_incident_events_incident ON incident_events (incident_id, at)');
      db.exec(
        'CREATE TABLE incident_links (' +
        'id INTEGER PRIMARY KEY AUTOINCREMENT, incident_id TEXT NOT NULL REFERENCES incidents(id), ' +
        'kind TEXT NOT NULL CHECK (kind IN (\'rule_firing\', \'outbox_delivery\')), ' +
        'ref_id TEXT NOT NULL, created_at TEXT NOT NULL, ' +
        'UNIQUE (incident_id, kind, ref_id))'
      );
    }
  },
  {
    // Issue #33: host metrics. Raw per-sample rows keep value NULL whenever a
    // sensor is unavailable (never coerced to 0); metric_aggregates holds the
    // hourly ('hour') and daily ('day') rollups; the indexes serve the
    // service+metric+time lookups the dashboard issues.
    version: 7,
    up(db) {
      db.exec(
        'CREATE TABLE host_metrics (' +
        'id INTEGER PRIMARY KEY AUTOINCREMENT, service_id TEXT NOT NULL, metric TEXT NOT NULL, ' +
        'value REAL, unit TEXT, collected_at TEXT NOT NULL, tier TEXT NOT NULL DEFAULT \'raw\')'
      );
      db.exec(
        'CREATE TABLE metric_aggregates (' +
        'id INTEGER PRIMARY KEY AUTOINCREMENT, service_id TEXT NOT NULL, metric TEXT NOT NULL, ' +
        'bucket_start TEXT NOT NULL, bucket_end TEXT NOT NULL, avg REAL, min REAL, max REAL, ' +
        'samples INTEGER NOT NULL, tier TEXT NOT NULL)'
      );
      db.exec('CREATE INDEX idx_host_metrics_svc ON host_metrics (service_id, metric, collected_at)');
      db.exec('CREATE INDEX idx_agg_svc ON metric_aggregates (service_id, metric, bucket_start)');
    }
  },
  {
    // Issue #39: scale indexes. Edge lookups filter by either endpoint
    // (OR across source/target) — verified to resolve as MULTI-INDEX OR over
    // the two single-column indexes. The discovery last-run query filters
    // mode+status and orders by started_at, so a composite index covers both
    // the filter and the ordering (reverse scan, no temp b-tree).
    version: 8,
    up(db) {
      db.exec('CREATE INDEX IF NOT EXISTS idx_edges_source ON topology_edges (source_node_id)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_edges_target ON topology_edges (target_node_id)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_discovery_run ON discovery_runs (mode, status, started_at)');
    }
  },
  {
    // Issue #65: typed probe dispatch. Persist the probe type alongside the
    // endpoint URL so TCP/DNS discoveries are monitored with matching probes
    // instead of HTTP GETs. Existing rows backfill to 'http'.
    version: 9,
    up(db) {
      db.exec("ALTER TABLE services ADD COLUMN probe_type TEXT NOT NULL DEFAULT 'http'");
    }
  }
  ,
  {
    // Issue #97: notification adapters add ntfy/gotify/email channels. SQLite
    // cannot widen a CHECK constraint in place, so rule_outbox is rebuilt with
    // the five-channel constraint; existing rows carry over and both indexes
    // are recreated (they live on the dropped table).
    version: 10,
    up(db) {
      db.exec(
        'CREATE TABLE rule_outbox_new (' +
        'id INTEGER PRIMARY KEY AUTOINCREMENT, ' +
        'firing_id INTEGER REFERENCES rule_firings(id), ' +
        'rule_id TEXT NOT NULL REFERENCES event_rules(id), ' +
        'service_id TEXT, ' +
        "channel TEXT NOT NULL CHECK (channel IN ('log', 'webhook', 'ntfy', 'gotify', 'email')), " +
        "payload TEXT NOT NULL, " +
        "status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'dead')), " +
        'attempts INTEGER NOT NULL DEFAULT 0, ' +
        'next_attempt_at TEXT NOT NULL, ' +
        'last_error TEXT, ' +
        'created_at TEXT NOT NULL, ' +
        'delivered_at TEXT)'
      );
      db.exec('INSERT INTO rule_outbox_new SELECT * FROM rule_outbox');
      db.exec('DROP TABLE rule_outbox');
      db.exec('ALTER TABLE rule_outbox_new RENAME TO rule_outbox');
      db.exec('CREATE UNIQUE INDEX idx_outbox_firing_channel ON rule_outbox (firing_id, channel)');
      db.exec('CREATE INDEX idx_outbox_status_due ON rule_outbox (status, next_attempt_at)');
    }
  }
  ,
  {
    // Issue #96: per-user saved board layouts. One row per user holding the
    // sanitized config JSON; `shared` marks a layout any authenticated session
    // may adopt as a default when it has no personal config.
    version: 11,
    up(db) {
      db.exec(
        'CREATE TABLE IF NOT EXISTS user_boards (' +
        'user TEXT PRIMARY KEY, ' +
        'config TEXT NOT NULL, ' +
        'shared INTEGER NOT NULL DEFAULT 0 CHECK (shared IN (0, 1)), ' +
        'updated_at TEXT NOT NULL)'
      );
    }
  }
  ,
  {
    // Issue #95: remote agents enrol with a token whose SHA-256 hash is the
    // only stored secret (plaintext is returned once, never persisted). Jobs
    // form a bounded, deadline-bearing queue claimed exactly once per agent.
    version: 12,
    up(db) {
      db.exec(
        'CREATE TABLE IF NOT EXISTS remote_agents (' +
        'id INTEGER PRIMARY KEY AUTOINCREMENT, ' +
        'name TEXT NOT NULL UNIQUE, ' +
        'token_hash TEXT NOT NULL, ' +
        "status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'revoked')), " +
        'capabilities TEXT NOT NULL DEFAULT \'[]\', ' +
        'protocol_version INTEGER NOT NULL DEFAULT 1, ' +
        'last_seen_at TEXT, ' +
        'created_at TEXT NOT NULL, ' +
        'approved_at TEXT, ' +
        'revoked_at TEXT)'
      );
      db.exec(
        'CREATE TABLE IF NOT EXISTS agent_jobs (' +
        'id INTEGER PRIMARY KEY AUTOINCREMENT, ' +
        'agent_id INTEGER NOT NULL REFERENCES remote_agents(id), ' +
        'kind TEXT NOT NULL, ' +
        'payload TEXT NOT NULL, ' +
        "status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'claimed', 'done', 'failed', 'expired')), " +
        'nonce TEXT, ' +
        'issued_at TEXT, ' +
        'expires_at TEXT NOT NULL, ' +
        'created_at TEXT NOT NULL, ' +
        'finished_at TEXT, ' +
        'result TEXT)'
      );
      db.exec('CREATE INDEX idx_agent_jobs_agent_status ON agent_jobs (agent_id, status)');
    }
  },
  {
    // Issue #94: per-account TOTP MFA secrets and single-use recovery codes.
    // totp_secret stays NULL for accounts without MFA so the default local
    // login path is unchanged; recovery codes are stored hashed with a
    // used_at stamp (consumed once), never in plain text. Re-enrolment drops
    // pending codes when a new secret is issued.
    version: 13,
    up(db) {
      db.exec(
        'ALTER TABLE accounts ADD COLUMN totp_secret TEXT;' +
        'CREATE TABLE IF NOT EXISTS account_recovery_codes (' +
        'id INTEGER PRIMARY KEY AUTOINCREMENT, ' +
        'account_id INTEGER NOT NULL REFERENCES accounts(id), ' +
        'code_hash TEXT NOT NULL, ' +
        'used_at TEXT)'
      );
      db.exec('CREATE INDEX idx_recovery_account ON account_recovery_codes (account_id)');
    }
  }
];

module.exports = { openDatabase, runMigrations, getSchemaVersion, MIGRATIONS, DB_FILENAME };
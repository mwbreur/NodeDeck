import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Issue #38 acceptance: graceful shutdown of the scheduler workers and the
// notification dispatch queue. SIGTERM must stop ticking, settle any
// in-flight cycle, close HTTP and the database, and exit 0. Queued outbox
// rows are durable across the shutdown (nothing is lost or half-written),
// and dispatch resumes on the restarted instance's first probe cycle.
const require = createRequire(import.meta.url);
const { openDatabase, runMigrations, getSchemaVersion, MIGRATIONS } = require('../server/db.js');
const { createStore } = require('../server/store.js');
const { validateServices } = require('../server/services.js');

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

const cleanupDirs = [];
const cleanupDbs = [];

function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function openTemp() {
  const dir = tempDir('nodedeck-shutdown-');
  const db = openDatabase(dir);
  cleanupDbs.push(db);
  return { db, dir };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const iso = (ms) => new Date(ms).toISOString();

beforeEach(() => {
  delete process.env.NODEDECK_SECRET_KEY;
});

afterEach(() => {
  delete process.env.NODEDECK_SECRET_KEY;
  while (cleanupDbs.length) {
    try { cleanupDbs.pop().close(); } catch { /* already closed */ }
  }
  while (cleanupDirs.length) {
    rmSync(cleanupDirs.pop(), { recursive: true, force: true });
  }
});

// A disabled rule keeps the outbox row's FK realistic without letting cycle
// evaluation fire anything during the test window.
function seedRule(db) {
  const ts = iso(Date.now());
  db.prepare(
    'INSERT INTO event_rules (id, name, metric, operator, threshold, action, params, enabled, created_at, updated_at) ' +
    "VALUES ('rule-shutdown', 'Shutdown watcher', 'latency_ms', 'gt', 1000000000, 'notify', '{}', 0, ?, ?)"
  ).run(ts, ts);
}

// Direct insert lets us control the due window: a future next_attempt_at
// keeps the row pending through the whole uptime; a past one makes it due
// for the first dispatch pass after boot.
function seedOutboxRow(db, nextAttemptAt) {
  const ts = iso(Date.now());
  db.prepare(
    'INSERT INTO rule_outbox (firing_id, rule_id, service_id, channel, payload, status, attempts, next_attempt_at, created_at) ' +
    "VALUES (NULL, 'rule-shutdown', 'router', 'log', ?, 'pending', 0, ?, ?)"
  ).run(JSON.stringify({ ruleId: 'rule-shutdown', serviceId: 'router', note: 'shutdown durability probe' }), nextAttemptAt, ts);
  return Number(db.prepare('SELECT last_insert_rowid() AS id').get().id);
}

function spawnInstance(dataDir) {
  const port = 19800 + Math.floor(Math.random() * 400);
  // Point the services file at a path that never exists so startup takes the
  // database-authoritative branch (seedConfig falls back to stored services).
  const absentServices = join(tempDir('nodedeck-shutdown-absent-'), 'services-absent.json');
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      NODEDECK_DATA_DIR: dataDir,
      NODEDECK_SERVICES_FILE: absentServices,
      PORT: String(port),
      HOST: '127.0.0.1',
      NODEDECK_AGENT_CONFIG_FILE: join(tempDir('nodedeck-shutdown-absent-'), 'agent-config-absent.json')
    }
  });
  let log = '';
  child.stdout.on('data', (chunk) => { log += chunk; });
  child.stderr.on('data', (chunk) => { log += chunk; });
  return { child, port, log: () => log };
}

async function waitForHealthy(port) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/v1/health`);
      const body = await response.text();
      if (response.ok && body.includes('"status":"ok"')) return true;
    } catch { /* not listening yet */ }
    await sleep(400);
  }
  return false;
}

async function sigtermAndAwait(instance) {
  const child = instance.child;
  child.kill('SIGTERM');
  const exited = new Promise((resolve) => {
    child.on('exit', (code, signal) => resolve({ code, signal }));
  });
  const raced = await Promise.race([exited, sleep(9000).then(() => null)]);
  if (raced === null) {
    // Diagnostic path: when graceful shutdown overruns its budget, surface the
    // child's own output tail (and a forced final exit) so CI failures name
    // the blocking stage instead of reporting only the timeout.
    child.kill('SIGKILL');
    const final = await exited;
    throw new Error('graceful shutdown exceeded 9s (forced exit ' + JSON.stringify(final) +
      '); child output tail:\n' + instance.log().slice(-2000));
  }
  return raced.code;
}

describe('graceful shutdown durability', () => {
  it('SIGTERM exits 0 and leaves pending outbox rows, services and schema untouched', async () => {
    const { db, dir } = openTemp();
    runMigrations(db, MIGRATIONS);
    const store = createStore(db);
    store.replaceServices(validateServices([
      { id: 'router', name: 'Router', url: 'http://192.168.1.1/', intervalMs: 60000 },
      { id: 'nas', name: 'NAS', url: 'http://192.168.1.20/', intervalMs: 120000 }
    ]));
    store.recordSample('router', { state: 'up', statusCode: 200, latencyMs: 4, checkedAt: iso(Date.now()) });
    seedRule(db);
    // Due only an hour in the future: the row must stay pending for the whole
    // uptime window, proving shutdown neither delivers nor discards it.
    const rowId = seedOutboxRow(db, iso(Date.now() + 3_600_000));
    db.close();

    const instance = spawnInstance(dir);
    expect(await waitForHealthy(instance.port)).toBe(true);
    const exitCode = await sigtermAndAwait(instance);
    expect(exitCode).toBe(0);
    expect(instance.log()).toContain('shutting down');

    // The volume survived the shutdown byte-for-queryable: schema intact,
    // services intact, and the queued row exactly as it was left.
    const probe = openDatabase(dir);
    expect(getSchemaVersion(probe)).toBe(13);
    expect(createStore(probe).listServices().map((s) => s.id).sort()).toEqual(['nas', 'router']);
    const row = probe.prepare('SELECT status, attempts, delivered_at, payload FROM rule_outbox WHERE id = ?').get(rowId);
    expect(row).toBeDefined();
    expect(row.status).toBe('pending');
    expect(row.attempts).toBe(0);
    expect(row.delivered_at).toBeNull();
    expect(JSON.parse(row.payload).note).toBe('shutdown durability probe');
    probe.close();
  }, 30000);
});

describe('dispatch queue resumes after restart', () => {
  it('a due outbox row is drained by the restarted instance and then shuts down cleanly', async () => {
    const { db, dir } = openTemp();
    runMigrations(db, MIGRATIONS);
    const store = createStore(db);
    // Port 9 on localhost refuses instantly, so probe cycles complete fast
    // and the first dispatch pass is deterministic instead of timing-bound.
    store.replaceServices(validateServices([
      { id: 'refused', name: 'Refused probe', url: 'http://127.0.0.1:9/', intervalMs: 60000 }
    ]));
    seedRule(db);
    // Due right now: the first cycle after boot drains it via the built-in
    // log channel.
    const rowId = seedOutboxRow(db, iso(Date.now() - 3_600_000));
    db.close();

    const instance = spawnInstance(dir);
    expect(await waitForHealthy(instance.port)).toBe(true);

    // Poll the volume from outside while the instance runs; the dispatcher
    // marks the row delivered on its first cycle hook.
    const probe = openDatabase(dir);
    let row = null;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      try {
        row = probe.prepare('SELECT status, delivered_at FROM rule_outbox WHERE id = ?').get(rowId);
        if (row && row.status === 'delivered') break;
      } catch { /* brief write lock from the running instance */ }
      await sleep(500);
    }
    probe.close();
    expect(row).not.toBeNull();
    expect(row.status).toBe('delivered');
    expect(row.delivered_at).not.toBeNull();

    const exitCode = await sigtermAndAwait(instance);
    expect(exitCode).toBe(0);
    expect(instance.log()).toContain('shutting down');
  }, 30000);
});
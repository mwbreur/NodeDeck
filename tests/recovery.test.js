import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, existsSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Issue #38 acceptance: recovery paths exercised on ephemeral volumes —
// an interrupted restore (failure at the atomic-swap point leaves the previous
// database intact), restart recovery (a restored volume boots a fresh instance
// that serves its data), and graceful shutdown on SIGTERM. Checksum-tamper,
// corruption and newer-schema refusals are covered by tests/backup.test.js.
const require = createRequire(import.meta.url);
const { openDatabase, runMigrations, getSchemaVersion, MIGRATIONS } = require('../server/db.js');
const { createStore } = require('../server/store.js');
const { validateServices } = require('../server/services.js');
const { createBackup, validateBackup, restoreBackup } = require('../server/backup.js');
const { DatabaseSync } = require('node:sqlite');

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

const cleanupDirs = [];
const cleanupDbs = [];

function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function openTemp() {
  const dir = tempDir('nodedeck-recovery-');
  const db = openDatabase(dir);
  cleanupDbs.push(db);
  return { db, dir };
}

function seedData(db) {
  runMigrations(db, MIGRATIONS);
  const store = createStore(db);
  store.replaceServices(validateServices([
    { id: 'router', name: 'Router', url: 'http://192.168.1.1/', intervalMs: 60000 },
    { id: 'nas', name: 'NAS', url: 'http://192.168.1.20/', intervalMs: 120000 }
  ]));
  store.recordSample('router', { state: 'up', statusCode: 200, latencyMs: 4, checkedAt: new Date().toISOString() });
  return store;
}

beforeEach(() => {
  delete process.env.NODEDECK_SECRET_KEY;
  process.env.NODEDECK_AGENT_CONFIG_FILE = join(tempDir('nodedeck-absent-'), 'agent-config-absent.json');
});

afterEach(() => {
  delete process.env.NODEDECK_AGENT_CONFIG_FILE;
  delete process.env.NODEDECK_SECRET_KEY;
  while (cleanupDbs.length) {
    try { cleanupDbs.pop().close(); } catch { /* already closed */ }
  }
  while (cleanupDirs.length) {
    rmSync(cleanupDirs.pop(), { recursive: true, force: true });
  }
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe('interrupted restore', () => {
  it('failure during the atomic swap leaves the previous database byte-identical and stages nothing', () => {
    const source = openTemp();
    seedData(source.db);
    const backupsDir = tempDir('nodedeck-recovery-backups-');
    const manifest = createBackup(source.db, { destDir: backupsDir });
    const dbPath = join(backupsDir, manifest.dbFile);

    // Target holds an existing healthy database that must survive the failure.
    const targetDir = tempDir('nodedeck-recovery-interrupted-');
    // Seed old data and capture its exact bytes. Close BEFORE snapshotting:
    // close() checkpoints the WAL into the main database file, so a snapshot
    // taken while the connection is open goes stale the moment it closes.
    const existing = new DatabaseSync(join(targetDir, 'nodedeck.db'));
    runMigrations(existing, MIGRATIONS);
    existing.prepare('INSERT INTO services (id, name, url, interval_ms) VALUES (?, ?, ?, ?)')
      .run('old', 'Old service', 'http://old.local/', 60000);
    existing.close();
    const beforeBytes = readFileSync(join(targetDir, 'nodedeck.db'));

    const validated = validateBackup(dbPath, manifest, { currentSchemaVersion: 13 });

    // Simulate an interruption exactly at the dangerous moment: the rename
    // that swaps staging -> target. node:fs builtins are a shared singleton
    // between this test and server/backup.js, so patching the property is
    // deterministic — no timing-dependent process kills.
    const fsModule = require('node:fs');
    const originalRename = fsModule.renameSync;
    fsModule.renameSync = () => { throw new Error('simulated interruption during atomic swap'); };
    try {
      expect(() => restoreBackup({ dbPath, manifest: validated, dataDir: targetDir }))
        .toThrow(/interruption during atomic swap/);
    } finally {
      fsModule.renameSync = originalRename;
    }

    // Previous database untouched: byte-identical, passes integrity, staging
    // file cleaned up best-effort, old data still queryable.
    expect(readFileSync(join(targetDir, 'nodedeck.db')).equals(beforeBytes)).toBe(true);
    expect(existsSync(join(targetDir, 'nodedeck.db.restore-tmp'))).toBe(false);
    const probe = new DatabaseSync(join(targetDir, 'nodedeck.db'));
    expect(probe.prepare('PRAGMA integrity_check').get().integrity_check).toBe('ok');
    expect(createStore(probe).listServices().map((s) => s.id)).toEqual(['old']);
    probe.close();
  });
});

describe('restart recovery and graceful shutdown', () => {
  it('a restored volume boots a fresh instance, serves restored data, and exits cleanly on SIGTERM', async () => {
    const source = openTemp();
    seedData(source.db);
    const backupsDir = tempDir('nodedeck-recovery-backups-');
    const manifest = createBackup(source.db, { destDir: backupsDir });
    const dbPath = join(backupsDir, manifest.dbFile);

    const targetDir = tempDir('nodedeck-recovery-restart-');
    const validated = validateBackup(dbPath, manifest, { currentSchemaVersion: 13 });
    restoreBackup({ dbPath, manifest: validated, dataDir: targetDir });

    // The restored volume carries the data before any process touches it.
    const probe = openDatabase(targetDir);
    expect(getSchemaVersion(probe)).toBe(13);
    expect(createStore(probe).listServices().map((s) => s.id)).toEqual(['nas', 'router']);
    probe.close();

    // Boot a fresh instance against the restored volume. Ensure the repo's
    // services config exists so startup never depends on a developer-local file.
    const servicesConfig = join(REPO_ROOT, 'config', 'services.json');
    if (!existsSync(servicesConfig)) {
      copyFileSync(join(REPO_ROOT, 'config', 'services.example.json'), servicesConfig);
    }

    const port = 19300 + Math.floor(Math.random() * 400);
    const child = spawn(process.execPath, ['server/index.js'], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        NODEDECK_DATA_DIR: targetDir,
        PORT: String(port),
        HOST: '127.0.0.1',
        NODEDECK_AGENT_CONFIG_FILE: join(tempDir('nodedeck-recovery-absent-'), 'agent-config-absent.json')
      }
    });
    let log = '';
    child.stdout.on('data', (chunk) => { log += chunk; });
    child.stderr.on('data', (chunk) => { log += chunk; });

    let healthy = false;
    for (let attempt = 0; attempt < 20 && !healthy; attempt += 1) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/api/v1/health`);
        const body = await response.text();
        if (response.ok && body.includes('"status":"ok"')) healthy = true;
      } catch { /* not listening yet */ }
      if (!healthy) await sleep(400);
    }
    expect(healthy).toBe(true);

    // Graceful shutdown: SIGTERM drains, exits 0 well inside the 10s safety net.
    child.kill('SIGTERM');
    const exited = new Promise((resolve) => {
      child.on('exit', (code, signal) => resolve({ code, signal }));
    });
    const raced = await Promise.race([exited, sleep(9000).then(() => null)]);
    if (raced === null) {
      // Diagnostic path: surface the child's output tail on overrun so the CI
      // failure names the blocking stage instead of only the timeout.
      child.kill('SIGKILL');
      const final = await exited;
      throw new Error('graceful shutdown exceeded 9s (forced exit ' + JSON.stringify(final) +
        '); child output tail:\n' + log.slice(-2000));
    }
    expect(raced.code).toBe(0);
    expect(log).toContain('shutting down');
  }, 30000);
});
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';

// Issue #17 acceptance: consistent SQLite snapshots with manifests+checksums,
// integrity validation, upgrade-safe schema refusals, retention pruning,
// secrets-key guarding, scheduled backups, CLI-equivalent roundtrips and an
// HTTP-level backup/restore exercise over real sockets.
const require = createRequire(import.meta.url);
const { openDatabase, runMigrations, getSchemaVersion, MIGRATIONS } = require('../server/db.js');
const { createStore } = require('../server/store.js');
const { validateServices } = require('../server/services.js');
const { DatabaseSync } = require('node:sqlite');
const {
  BackupError,
  createBackup,
  listBackups,
  pruneBackups,
  validateBackup,
  assertSecretsAvailable,
  restoreBackup,
  createScheduledBackups
} = require('../server/backup.js');

const cleanupDirs = [];
const cleanupDbs = [];

function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function openTemp() {
  const dir = tempDir('nodedeck-backup-');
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
  store.recordSample('nas', { state: 'down', statusCode: null, latencyMs: null, error: 'timeout', checkedAt: new Date().toISOString() });
  return store;
}

beforeEach(() => {
  // Deterministic secrets situation: no bundled agent config unless a test
  // opts in, and no encryption key unless a test opts in.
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

describe('backup roundtrip', () => {
  it('create -> list -> validate -> restore into a clean data dir keeps data intact', () => {
    const source = openTemp();
    seedData(source.db);
    const backupsDir = tempDir('nodedeck-backups-');
    const manifest = createBackup(source.db, { destDir: backupsDir, appVersion: '1.0.0' });

    expect(manifest.format).toBe('nodedeck-backup');
    expect(manifest.manifestVersion).toBe(1);
    expect(manifest.appVersion).toBe('1.0.0');
    expect(manifest.schemaVersion).toBe(5);
    expect(manifest.secretsIncluded).toBe(false);
    expect(manifest.nodeVersion).toBe(process.version);
    expect(manifest.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(existsSync(join(backupsDir, manifest.dbFile))).toBe(true);
    expect(existsSync(join(backupsDir, manifest.dbFile.replace(/\.db$/, '.json')))).toBe(true);

    const listed = listBackups(backupsDir);
    expect(listed).toHaveLength(1);
    expect(listed[0].dbFile).toBe(manifest.dbFile);

    const validated = validateBackup(join(backupsDir, manifest.dbFile), manifest, { currentSchemaVersion: 5 });
    expect(validated.schemaVersion).toBe(5);

    const targetDir = tempDir('nodedeck-target-');
    const summary = restoreBackup({ dbPath: join(backupsDir, manifest.dbFile), manifest: validated, dataDir: targetDir });
    expect(summary.restoredFrom).toContain(manifest.dbFile);
    expect(summary.schemaVersion).toBe(5);

    // Data survives the swap: services and history samples are all there.
    const restored = openDatabase(targetDir);
    const store = createStore(restored);
    const services = store.listServices();
    expect(services.map((s) => s.id)).toEqual(['nas', 'router']);
    expect(store.historyFor('router', 10)).toHaveLength(1);
    expect(store.historyFor('nas', 10)[0].error).toBe('timeout');
    expect(getSchemaVersion(restored)).toBe(5);
  });

  it('listBackups sorts newest-first and skips corrupt/orphan entries defensively', () => {
    const source = openTemp();
    seedData(source.db);
    const backupsDir = tempDir('nodedeck-backups-');
    const first = createBackup(source.db, { destDir: backupsDir });
    const second = createBackup(source.db, { destDir: backupsDir });
    writeFileSync(join(backupsDir, 'nodedeck-corrupt.json'), '{not json');
    writeFileSync(join(backupsDir, 'nodedeck-orphan.json'), JSON.stringify({
      format: 'nodedeck-backup', manifestVersion: 1, dbFile: 'missing.db'
    }));
    const listed = listBackups(backupsDir);
    expect(listed).toHaveLength(2);
    expect(listed[0].createdAt >= listed[1].createdAt).toBe(true);
    expect(listed.map((b) => b.dbFile)).toContain(first.dbFile);
    expect(listed.map((b) => b.dbFile)).toContain(second.dbFile);
  });
});

describe('validation refusals', () => {
  it('rejects a checksum-tampered snapshot', () => {
    const source = openTemp();
    seedData(source.db);
    const backupsDir = tempDir('nodedeck-backups-');
    const manifest = createBackup(source.db, { destDir: backupsDir });
    const dbPath = join(backupsDir, manifest.dbFile);
    // Tamper one byte of the snapshot.
    const bytes = readFileSync(dbPath);
    bytes[bytes.length - 1] ^= 0xff;
    writeFileSync(dbPath, bytes);
    let error;
    try {
      validateBackup(dbPath, manifest, { currentSchemaVersion: 1 });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(BackupError);
    expect(error.code).toBe('CHECKSUM_MISMATCH');
  });

  it('rejects a truncated/corrupt database via integrity_check even with a matching manifest', () => {
    const source = openTemp();
    seedData(source.db);
    const backupsDir = tempDir('nodedeck-backups-');
    const manifest = createBackup(source.db, { destDir: backupsDir });
    const dbPath = join(backupsDir, manifest.dbFile);
    // Truncate the snapshot, then re-stamp the manifest so the checksum passes
    // and only the integrity check can catch it.
    const truncated = readFileSync(dbPath).subarray(0, 512);
    writeFileSync(dbPath, truncated);
    const tampered = Object.assign({}, manifest, {
      sha256: crypto.createHash('sha256').update(truncated).digest('hex'),
      sizeBytes: truncated.length
    });
    let error;
    try {
      validateBackup(dbPath, tampered, { currentSchemaVersion: 1 });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(BackupError);
    expect(error.code).toBe('INTEGRITY_FAILED');

    // Pure garbage with a matching checksum also fails validation.
    const garbagePath = join(backupsDir, 'garbage.db');
    const garbage = Buffer.from('this is definitely not a SQLite database');
    writeFileSync(garbagePath, garbage);
    expect(() => validateBackup(garbagePath, {
      format: 'nodedeck-backup',
      manifestVersion: 1,
      sha256: crypto.createHash('sha256').update(garbage).digest('hex'),
      sizeBytes: garbage.length
    }, { currentSchemaVersion: 1 })).toThrow(/integrity|validate/i);
  });

  it('refuses snapshots whose schema is newer than the app (upgrade-safe)', () => {
    const source = openTemp();
    seedData(source.db);
    const backupsDir = tempDir('nodedeck-backups-');
    const manifest = createBackup(source.db, { destDir: backupsDir });
    const dbPath = join(backupsDir, manifest.dbFile);

    // Simulate a backup taken by a NEWER NodeDeck: raise the snapshot's own
    // schema_migrations version above what this app knows, then re-stamp the
    // manifest so its checksum still binds to the modified snapshot.
    const writer = new DatabaseSync(dbPath);
    writer.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
      .run(99, new Date().toISOString());
    writer.close();
    const bytes = readFileSync(dbPath);
    const stamped = Object.assign({}, manifest, {
      sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      sizeBytes: bytes.length
    });

    let error;
    try {
      validateBackup(dbPath, stamped, { currentSchemaVersion: 1 });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(BackupError);
    expect(error.code).toBe('SCHEMA_TOO_NEW');
    expect(error.message).toContain('Upgrade NodeDeck');

    source.db.close();
  });

  it('refuses snapshots carrying no schema version at all', () => {
    const backupsDir = tempDir('nodedeck-backups-');
    const barePath = join(backupsDir, 'bare.db');
    const bare = new DatabaseSync(barePath);
    bare.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
    bare.close();
    expect(() => validateBackup(barePath,
      { format: 'nodedeck-backup', manifestVersion: 1 }, { currentSchemaVersion: 1 }))
      .toThrow(/no schema_migrations version/i);
  });

  it('rejects foreign manifests and missing files', () => {
    const backupsDir = tempDir('nodedeck-backups-');
    expect(() => validateBackup(join(backupsDir, 'x.db'), { format: 'other-format', manifestVersion: 1 }, {}))
      .toThrow(/Not a NodeDeck backup manifest/);
    let error;
    try {
      validateBackup(join(backupsDir, 'absent.db'), { format: 'nodedeck-backup', manifestVersion: 1 }, {});
    } catch (caught) {
      error = caught;
    }
    expect(error.code).toBe('MISSING_FILE');
  });
});

describe('retention pruning', () => {
  it('deletes the oldest backups beyond keep, including sidecars', async () => {
    const source = openTemp();
    seedData(source.db);
    const backupsDir = tempDir('nodedeck-backups-');
    const a = createBackup(source.db, { destDir: backupsDir });
    await sleep(2);
    const b = createBackup(source.db, { destDir: backupsDir });
    await sleep(2);
    const c = createBackup(source.db, { destDir: backupsDir });

    const deleted = pruneBackups(backupsDir, 2);
    expect(deleted).toEqual([a.dbFile]); // oldest beyond keep=2
    expect(existsSync(join(backupsDir, a.dbFile))).toBe(false);
    expect(existsSync(join(backupsDir, a.dbFile.replace(/\.db$/, '.json')))).toBe(false);
    expect(existsSync(join(backupsDir, b.dbFile))).toBe(true);
    expect(existsSync(join(backupsDir, c.dbFile))).toBe(true);
    expect(listBackups(backupsDir)).toHaveLength(2);
  });
});

describe('secrets bundling and key guard', () => {
  it('bundles agent/config.json as-is and prunes it with the backup set', () => {
    const source = openTemp();
    seedData(source.db);
    const agentConfig = join(tempDir('nodedeck-agent-'), 'config.json');
    writeFileSync(agentConfig, JSON.stringify({ integrations: { docker: { token: 'encrypted-blob' } } }));
    process.env.NODEDECK_AGENT_CONFIG_FILE = agentConfig;
    const backupsDir = tempDir('nodedeck-backups-');
    const manifest = createBackup(source.db, { destDir: backupsDir });
    expect(manifest.secretsIncluded).toBe(true);
    const sidecar = join(backupsDir, manifest.secretsFile);
    expect(existsSync(sidecar)).toBe(true);
    // The blob travels as-is — still encrypted, key stays external.
    expect(JSON.parse(readFileSync(sidecar, 'utf8')).integrations.docker.token).toBe('encrypted-blob');

    const deleted = pruneBackups(backupsDir, 0);
    expect(deleted).toEqual([manifest.dbFile]);
    expect(existsSync(sidecar)).toBe(false);
  });

  it('assertSecretsAvailable refuses loudly without the key, honours key or explicit allowance', () => {
    const manifest = { secretsIncluded: true };
    expect(() => assertSecretsAvailable(manifest)).toThrow(/NODEDECK_SECRET_KEY/);
    expect(() => assertSecretsAvailable(manifest, { secretKey: 'the-key' })).not.toThrow();
    expect(() => assertSecretsAvailable(manifest, { allowNoSecrets: true })).not.toThrow();
    expect(() => assertSecretsAvailable({ secretsIncluded: false })).not.toThrow();
    process.env.NODEDECK_SECRET_KEY = 'set';
    expect(() => assertSecretsAvailable(manifest)).not.toThrow();
  });
});

describe('scheduled backups', () => {
  it('ticks create+prune while running and stops cleanly', async () => {
    const source = openTemp();
    seedData(source.db);
    const backupsDir = tempDir('nodedeck-backups-');
    const scheduled = createScheduledBackups({
      destDir: backupsDir,
      intervalMs: 25,
      keep: 2,
      openDbFactory: () => openDatabase(source.dir),
      appVersion: 'test'
    });
    expect(scheduled.enabled).toBe(true);
    scheduled.start();
    await sleep(120);
    scheduled.stop();
    const count = listBackups(backupsDir).length;
    expect(count).toBeGreaterThan(0);
    expect(count).toBeLessThanOrEqual(2); // retention enforced every tick
    await sleep(80);
    expect(listBackups(backupsDir).length).toBe(count); // timer really stopped
  });

  it('is disabled when intervalMs <= 0', () => {
    const backupsDir = tempDir('nodedeck-backups-');
    const scheduled = createScheduledBackups({
      destDir: backupsDir,
      intervalMs: 0,
      keep: 7,
      openDbFactory: () => openDatabase(tempDir('nodedeck-unused-'))
    });
    expect(scheduled.enabled).toBe(false);
    scheduled.start(); // must be a no-op
    scheduled.stop();
    expect(listBackups(backupsDir)).toHaveLength(0);
  });
});

describe('HTTP backup API roundtrip', () => {
  async function freePort() {
    return new Promise((resolve, reject) => {
      const probe = createServer();
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', () => {
        const selected = probe.address().port;
        probe.close((error) => error ? reject(error) : resolve(selected));
      });
    });
  }

  it('POST create -> GET list -> GET download -> POST restore over real sockets', async () => {
    const port = await freePort();
    const dataDir = tempDir('nodedeck-http-data-');
    const backupsDir = tempDir('nodedeck-http-backups-');
    const child = spawn(process.execPath, [fileURLToPath(new URL('../server/index.js', import.meta.url))], {
      env: {
        ...process.env,
        HOST: '127.0.0.1',
        PORT: String(port),
        NODEDECK_DATA_DIR: dataDir,
        NODEDECK_SERVICES_FILE: join(dataDir, 'services.json'),
        NODEDECK_BACKUP_DIR: backupsDir,
        NODEDECK_AGENT_CONFIG_FILE: join(backupsDir, 'absent-agent-config.json')
      },
      stdio: 'ignore'
    });
    const base = `http://127.0.0.1:${port}`;
    try {
      let ready = false;
      for (let attempt = 0; attempt < 50; attempt += 1) {
        try {
          const response = await fetch(base + '/api/v1/health');
          if (response.ok) { ready = true; break; }
        } catch {
          // Server may still be starting.
        }
        await sleep(100);
      }
      expect(ready).toBe(true);

      // Issue #16: protected endpoints refuse unauthenticated callers...
      expect((await fetch(base + '/api/v1/backups')).status).toBe(401);
      expect((await fetch(base + '/api/v1/backups', { method: 'POST' })).status).toBe(401);

      // First-run admin setup, then login; gated calls carry the session cookie.
      const setup = await fetch(base + '/api/v1/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'correct-horse-battery' })
      });
      expect(setup.status).toBe(201);
      const login = await fetch(base + '/api/v1/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'correct-horse-battery' })
      });
      expect(login.status).toBe(200);
      const setCookie = login.headers.get('set-cookie');
      expect(setCookie).toContain('HttpOnly');
      expect(setCookie).toContain('SameSite=Strict');
      const cookie = setCookie.split(';')[0];

      // Create a fresh snapshot (empty body).
      const created = await fetch(base + '/api/v1/backups', { method: 'POST', headers: { Cookie: cookie } });
      expect(created.status).toBe(201);
      const manifest = await created.json();
      expect(manifest.format).toBe('nodedeck-backup');
      expect(manifest.schemaVersion).toBe(5);
      expect(manifest.secretsIncluded).toBe(false);

      // List it.
      const listResponse = await fetch(base + '/api/v1/backups', { headers: { Cookie: cookie } });
      expect(listResponse.status).toBe(200);
      const { backups } = await listResponse.json();
      expect(backups.some((backup) => backup.dbFile === manifest.dbFile)).toBe(true);

      // Download the snapshot and verify the checksum end-to-end.
      const download = await fetch(base + '/api/v1/backups/' + manifest.dbFile, { headers: { Cookie: cookie } });
      expect(download.status).toBe(200);
      expect(download.headers.get('content-disposition')).toContain('attachment');
      const bytes = Buffer.from(await download.arrayBuffer());
      expect(bytes.length).toBe(manifest.sizeBytes);
      expect(crypto.createHash('sha256').update(bytes).digest('hex')).toBe(manifest.sha256);

      // Unknown names 404 (exact-match listing; no traversal).
      expect((await fetch(base + '/api/v1/backups/no-such.db', { headers: { Cookie: cookie } })).status).toBe(404);

      // Import the downloaded snapshot back as a raw upload.
      const imported = await fetch(base + '/api/v1/backups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', Cookie: cookie },
        body: bytes
      });
      expect(imported.status).toBe(201);
      const importedManifest = await imported.json();
      expect(importedManifest.schemaVersion).toBe(5);
      expect(importedManifest.secretsIncluded).toBe(false);

      // Restore the original snapshot over the live data dir.
      const restored = await fetch(base + '/api/v1/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ name: manifest.dbFile, confirm: manifest.dbFile })
      });
      expect(restored.status).toBe(200);
      const summary = await restored.json();
      expect(summary.schemaVersion).toBe(5);
      expect(summary.restoredFrom).toContain(manifest.dbFile);

      // The swapped file is a valid v5 database on disk.
      const check = new DatabaseSync(join(dataDir, 'nodedeck.db'), { readOnly: true });
      const row = check.prepare('SELECT MAX(version) AS version FROM schema_migrations').get();
      expect(row.version).toBe(5);
      check.close();

      // Unknown restore name -> 404.
      const unknown = await fetch(base + '/api/v1/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ name: 'no-such.db', confirm: 'no-such.db' })
      });
      expect(unknown.status).toBe(404);

      // Health/services/status shapes remain unchanged.
      const health = await (await fetch(base + '/api/v1/health')).json();
      expect(health.status).toBe('ok');
      expect(Object.keys(health).sort()).toEqual([
        'cycles', 'lastCycleAt', 'probeInProgress', 'schemaVersion',
        'servicesConfigured', 'status', 'version', 'workerReady'
      ]);
    } finally {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await new Promise((resolve) => child.once('exit', resolve));
      }
    }
  });
});
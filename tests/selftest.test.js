import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';

// Issue #60: the self-test must validate the newest backup with the canonical
// restore checks (checksum/manifest, SQLite integrity, schema compatibility)
// and report freshness, manifest validity and schema/integrity separately,
// never claiming restoreability without an actual restore validation.
// Issue #61: persisted service records must be checked with the production
// rules via a non-mutating path, and the schema version must match exactly.
const require = createRequire(import.meta.url);
const { createSelfTest } = require('../server/selftest.js');
const { inspectServices } = require('../server/services.js');
const { openDatabase, runMigrations, MIGRATIONS } = require('../server/db.js');
const { createBackup, listBackups } = require('../server/backup.js');

const cleanup = [];
const NOW = Date.parse('2026-12-12T12:00:00.000Z');
const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(dir);
  return dir;
}

beforeEach(() => {
  // Deterministic secrets situation: never bundle a real agent config.
  process.env.NODEDECK_AGENT_CONFIG_FILE = join(tempDir('nodedeck-absent-'), 'agent-config-absent.json');
});

afterEach(() => {
  delete process.env.NODEDECK_AGENT_CONFIG_FILE;
  while (cleanup.length) rmSync(cleanup.pop(), { recursive: true, force: true });
});

// Real migrated database + snapshot; manifest createdAt is rewritten so the
// freshness window stays deterministic against the fixed clock.
function healthyBackup(backupsDir, createdAt) {
  const sourceDir = tempDir('nodedeck-selftest-source-');
  const db = openDatabase(sourceDir);
  runMigrations(db, MIGRATIONS);
  const manifest = createBackup(db, { destDir: backupsDir });
  db.close();
  const manifestPath = join(backupsDir, manifest.dbFile.replace(/\.db$/, '.json'));
  const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
  parsed.createdAt = createdAt;
  writeFileSync(manifestPath, JSON.stringify(parsed, null, 2) + '\n');
  return manifest;
}

// Hand-built snapshot + manifest for a given .db file (checksum/size computed
// from the actual bytes so validation reaches the intended failure stage).
function syntheticBackup(backupsDir, dbFileName, schemaVersion, createdAt) {
  const dbPath = join(backupsDir, dbFileName);
  const bytes = readFileSync(dbPath);
  const manifest = {
    format: 'nodedeck-backup',
    manifestVersion: 1,
    appVersion: 'test',
    schemaVersion,
    createdAt,
    dbFile: dbFileName,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    sizeBytes: bytes.length,
    nodeVersion: process.version,
    secretsIncluded: false,
    extraFiles: []
  };
  writeFileSync(join(backupsDir, dbFileName.replace(/\.db$/, '.json')), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

function fixture(overrides = {}) {
  const dataDir = tempDir('nodedeck-selftest-');
  const backupsDir = tempDir('nodedeck-selftest-backups-');
  healthyBackup(backupsDir, new Date(NOW - 60_000).toISOString());
  const defaults = {
    db: { prepare: vi.fn(() => ({ all: () => [{ integrity_check: 'ok' }] })) },
    dataDir,
    backupDir: backupsDir,
    getServices: () => [{ id: 'router', name: 'Router', url: 'http://192.0.2.1/', intervalMs: 60_000 }],
    getLatestSamples: () => ({ router: { checkedAt: new Date(NOW - 30_000).toISOString() } }),
    getSchedulingMetrics: () => ({ ready: true, cycles: 4, inFlight: 0, failures: 0, postCycleFailures: 0 }),
    getSchemaVersion: () => SCHEMA_VERSION,
    expectedSchemaVersion: SCHEMA_VERSION,
    getOutboxStats: () => ({ pending: 0, dead: 0 }),
    listBackups: () => listBackups(backupsDir),
    now: () => NOW
  };
  return createSelfTest({ ...defaults, ...overrides });
}

const finding = (report, id) => report.findings.find((entry) => entry.id === id);

describe('deterministic self-test', () => {
  it('returns a passing, evidence-backed report for a healthy installation', () => {
    const report = fixture().run();
    expect(report.status).toBe('pass');
    expect(report.summary.failure).toBe(0);
    expect(finding(report, 'database.integrity').status).toBe('pass');
    expect(finding(report, 'scheduler.readiness').status).toBe('pass');
    expect(finding(report, 'probes.sample-freshness').status).toBe('pass');
    expect(finding(report, 'backups.manifest').status).toBe('pass');
    expect(finding(report, 'backups.integrity').status).toBe('pass');
    expect(finding(report, 'backups.restore').status).toBe('not_tested');
  });

  it('reports database integrity failures without leaking database output', () => {
    const report = fixture({
      db: { prepare: () => ({ all: () => [{ integrity_check: 'corrupt SECRET_TOKEN' }] }) }
    }).run();
    const entry = finding(report, 'database.integrity');
    expect(entry.status).toBe('failure');
    expect(JSON.stringify(entry)).not.toContain('SECRET_TOKEN');
  });

  it('reports scheduler, missing probe and notification delivery warnings', () => {
    const report = fixture({
      getSchedulingMetrics: () => ({ ready: false, failures: 2, postCycleFailures: 1 }),
      getLatestSamples: () => ({}),
      getOutboxStats: () => ({ pending: 80, dead: 2 })
    }).run();
    expect(report.status).toBe('warning');
    expect(finding(report, 'scheduler.readiness').status).toBe('warning');
    expect(finding(report, 'probes.initial-coverage').evidence.count).toBe(1);
    expect(finding(report, 'notifications.outbox').status).toBe('warning');
  });

  it('does not expose service URLs or names in diagnostic evidence', () => {
    const report = fixture().run();
    const serialised = JSON.stringify(report);
    expect(serialised).not.toContain('192.0.2.1');
    expect(serialised).not.toContain('Router');
  });

  it('marks unavailable backup checks as not tested instead of claiming success', () => {
    const report = fixture({ listBackups: null }).run();
    expect(finding(report, 'backups.availability').status).toBe('not_tested');
    expect(finding(report, 'backups.manifest').status).toBe('not_tested');
    expect(finding(report, 'backups.restore').status).toBe('not_tested');
  });

  it('reports old backups and invalid service configuration', () => {
    const report = fixture({
      listBackups: () => [{ createdAt: '2026-11-01T00:00:00.000Z' }],
      getServices: () => [{ id: 'bad', name: '', url: 'not-a-url', intervalMs: 1000 }]
    }).run();
    expect(finding(report, 'services.configuration').status).toBe('failure');
    expect(finding(report, 'backups.freshness').status).toBe('warning');
    expect(finding(report, 'backups.manifest').status).toBe('failure');
    expect(finding(report, 'backups.manifest').evidence.reasonCode).toBe('MISSING_FILE');
  });
});

describe('backup integrity validation (#60)', () => {
  it('passes a valid recent backup with separate freshness/manifest/integrity findings', () => {
    const backupsDir = tempDir('nodedeck-valid-');
    healthyBackup(backupsDir, new Date(NOW - 60_000).toISOString());
    const report = fixture({ backupDir: backupsDir, listBackups: () => listBackups(backupsDir) }).run();
    expect(finding(report, 'backups.freshness').status).toBe('pass');
    expect(finding(report, 'backups.manifest').status).toBe('pass');
    expect(finding(report, 'backups.integrity').status).toBe('pass');
    expect(finding(report, 'backups.integrity').evidence.schemaVersion).toBe(SCHEMA_VERSION);
    expect(report.status).toBe('pass');
  });

  it('reports a fresh but checksum-corrupt backup as failure, not pass', () => {
    const backupsDir = tempDir('nodedeck-corrupt-');
    const manifest = healthyBackup(backupsDir, new Date(NOW - 60_000).toISOString());
    // Tamper with the snapshot after the manifest was written.
    const dbPath = join(backupsDir, manifest.dbFile);
    writeFileSync(dbPath, Buffer.concat([readFileSync(dbPath), Buffer.from('tampered')]));
    const report = fixture({ backupDir: backupsDir, listBackups: () => listBackups(backupsDir) }).run();
    expect(finding(report, 'backups.freshness').status).toBe('pass');
    expect(finding(report, 'backups.manifest').status).toBe('failure');
    expect(finding(report, 'backups.manifest').evidence.reasonCode).toBe('CHECKSUM_MISMATCH');
    expect(finding(report, 'backups.integrity').status).toBe('not_tested');
    expect(report.status).toBe('failure');
    // Redaction: no filesystem paths or snapshot names in the report.
    const serialised = JSON.stringify(report);
    expect(serialised).not.toContain(backupsDir);
    expect(serialised).not.toContain(manifest.dbFile);
  });

  it('distinguishes a missing snapshot file from an unsupported schema version', () => {
    const backupsDir = tempDir('nodedeck-missing-');
    const missing = fixture({
      backupDir: backupsDir,
      listBackups: () => [{
        format: 'nodedeck-backup',
        manifestVersion: 1,
        dbFile: 'nodedeck-absent.db',
        createdAt: new Date(NOW - 60_000).toISOString()
      }]
    }).run();
    expect(finding(missing, 'backups.manifest').status).toBe('failure');
    expect(finding(missing, 'backups.manifest').evidence.reasonCode).toBe('MISSING_FILE');

    const futurePath = join(backupsDir, 'nodedeck-future.db');
    const futureDb = new DatabaseSync(futurePath);
    futureDb.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
    futureDb.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
      .run(SCHEMA_VERSION + 1, new Date(NOW).toISOString());
    futureDb.close();
    syntheticBackup(backupsDir, 'nodedeck-future.db', SCHEMA_VERSION + 1, new Date(NOW - 60_000).toISOString());
    const newer = fixture({ backupDir: backupsDir, listBackups: () => listBackups(backupsDir) }).run();
    expect(finding(newer, 'backups.manifest').status).toBe('pass');
    expect(finding(newer, 'backups.integrity').status).toBe('failure');
    expect(finding(newer, 'backups.integrity').evidence.reasonCode).toBe('SCHEMA_TOO_NEW');
    expect(newer.status).toBe('failure');
  });

  it('reports an invalid SQLite snapshot as an integrity failure without leaking evidence', () => {
    const backupsDir = tempDir('nodedeck-garbage-');
    const dbPath = join(backupsDir, 'nodedeck-garbage.db');
    writeFileSync(dbPath, Buffer.from('SECRET_TOKEN this is not a SQLite database'));
    syntheticBackup(backupsDir, 'nodedeck-garbage.db', SCHEMA_VERSION, new Date(NOW - 60_000).toISOString());
    const report = fixture({ backupDir: backupsDir, listBackups: () => listBackups(backupsDir) }).run();
    expect(finding(report, 'backups.manifest').status).toBe('pass');
    expect(finding(report, 'backups.integrity').status).toBe('failure');
    expect(finding(report, 'backups.integrity').severity).toBe('critical');
    expect(finding(report, 'backups.integrity').evidence.reasonCode).toBe('INTEGRITY_FAILED');
    expect(report.status).toBe('failure');
    const serialised = JSON.stringify(report);
    expect(serialised).not.toContain('SECRET_TOKEN');
    expect(serialised).not.toContain(backupsDir);
  });

  it('warns on a stale but otherwise valid backup instead of failing validation', () => {
    const backupsDir = tempDir('nodedeck-stale-');
    healthyBackup(backupsDir, new Date(NOW - 8 * 24 * 60 * 60 * 1000).toISOString());
    const report = fixture({ backupDir: backupsDir, listBackups: () => listBackups(backupsDir) }).run();
    expect(finding(report, 'backups.freshness').status).toBe('warning');
    expect(finding(report, 'backups.manifest').status).toBe('pass');
    expect(finding(report, 'backups.integrity').status).toBe('pass');
    expect(report.status).toBe('warning');
  });

  it('marks validation not tested when no backups exist or no backup directory is configured', () => {
    const emptyDir = tempDir('nodedeck-empty-');
    const empty = fixture({ backupDir: emptyDir, listBackups: () => listBackups(emptyDir) }).run();
    expect(finding(empty, 'backups.availability').status).toBe('warning');
    expect(finding(empty, 'backups.manifest').status).toBe('not_tested');
    expect(finding(empty, 'backups.integrity').status).toBe('not_tested');

    const noDir = fixture({ backupDir: null, dataDir: null }).run();
    expect(finding(noDir, 'backups.manifest').status).toBe('not_tested');
    expect(finding(noDir, 'backups.integrity').status).toBe('not_tested');
  });

  it('derives the backup directory from the data directory when none is injected', () => {
    const dataDir = tempDir('nodedeck-default-backups-');
    const backupsDir = join(dataDir, 'backups');
    healthyBackup(backupsDir, new Date(NOW - 60_000).toISOString());
    const report = createSelfTest({
      db: { prepare: () => ({ all: () => [{ integrity_check: 'ok' }] }) },
      dataDir,
      getServices: () => [],
      getLatestSamples: () => ({}),
      getSchedulingMetrics: () => ({ ready: true }),
      getSchemaVersion: () => SCHEMA_VERSION,
      expectedSchemaVersion: SCHEMA_VERSION,
      listBackups: () => listBackups(backupsDir),
      now: () => NOW
    }).run();
    expect(finding(report, 'backups.manifest').status).toBe('pass');
    expect(finding(report, 'backups.integrity').status).toBe('pass');
  });

  it('never claims restoreability — the restore finding is always not tested', () => {
    const report = fixture().run();
    const restore = finding(report, 'backups.restore');
    expect(restore.status).toBe('not_tested');
    expect(restore.summary).toMatch(/not been performed/);
    expect(JSON.stringify(report)).not.toContain('restored');
  });
});

describe('service configuration validation (#61)', () => {
  it('passes valid persisted service records with safe counts only', () => {
    const report = fixture().run();
    const entry = finding(report, 'services.configuration');
    expect(entry.status).toBe('pass');
    expect(entry.evidence.configured).toBe(1);
    expect(entry.evidence.reasons).toBeUndefined();
  });

  it('rejects unsafe URL schemes without leaking the URL', () => {
    const report = fixture({
      getServices: () => [
        { id: 'a', name: 'A', url: 'file:///etc/passwd', intervalMs: 60_000 },
        { id: 'b', name: 'B', url: 'javascript:alert(1)', intervalMs: 60_000 }
      ]
    }).run();
    const entry = finding(report, 'services.configuration');
    expect(entry.status).toBe('failure');
    expect(entry.evidence.invalid).toBe(2);
    expect(entry.evidence.reasons.map((reason) => reason.code)).toEqual(['UNSUPPORTED_SCHEME', 'UNSUPPORTED_SCHEME']);
    const serialised = JSON.stringify(report);
    expect(serialised).not.toContain('/etc/passwd');
    expect(serialised).not.toContain('alert');
  });

  it('rejects malformed URLs and embedded credentials', () => {
    const report = fixture({
      getServices: () => [
        { id: 'a', name: 'A', url: 'not-a-url', intervalMs: 60_000 },
        { id: 'b', name: 'B', url: 'http://user:hunter2@internal.example/', intervalMs: 60_000 }
      ]
    }).run();
    const entry = finding(report, 'services.configuration');
    expect(entry.status).toBe('failure');
    expect(entry.evidence.reasons.map((reason) => reason.code)).toEqual(['INVALID_URL', 'EMBEDDED_CREDENTIALS']);
    const serialised = JSON.stringify(report);
    expect(serialised).not.toContain('hunter2');
    expect(serialised).not.toContain('internal.example');
  });

  it('rejects out-of-range and non-numeric intervals', () => {
    const report = fixture({
      getServices: () => [
        { id: 'a', name: 'A', url: 'http://192.0.2.1/', intervalMs: 0 },
        { id: 'b', name: 'B', url: 'http://192.0.2.2/', intervalMs: -5 },
        { id: 'c', name: 'C', url: 'http://192.0.2.3/', intervalMs: 10_000 },
        { id: 'd', name: 'D', url: 'http://192.0.2.4/', intervalMs: 400_000 },
        { id: 'e', name: 'E', url: 'http://192.0.2.5/', intervalMs: 'soon' }
      ]
    }).run();
    const entry = finding(report, 'services.configuration');
    expect(entry.status).toBe('failure');
    expect(entry.evidence.reasons.map((reason) => reason.code))
      .toEqual(['INTERVAL_OUT_OF_RANGE', 'INTERVAL_OUT_OF_RANGE', 'INTERVAL_OUT_OF_RANGE', 'INTERVAL_OUT_OF_RANGE', 'INVALID_INTERVAL']);
  });

  it('detects duplicate IDs and invalid ID/name fields', () => {
    const report = fixture({
      getServices: () => [
        { id: 'dup', name: 'X', url: 'http://192.0.2.1/', intervalMs: 60_000 },
        { id: 'dup', name: 'Y', url: 'http://192.0.2.2/', intervalMs: 60_000 },
        { id: '', name: '', url: 'http://192.0.2.3/', intervalMs: 60_000 }
      ]
    }).run();
    const entry = finding(report, 'services.configuration');
    expect(entry.status).toBe('failure');
    const codes = entry.evidence.reasons.map((reason) => reason.code);
    expect(codes).toContain('DUPLICATE_ID');
    expect(codes).toContain('INVALID_ID');
    expect(codes).toContain('MISSING_NAME');
  });

  it('distinguishes an unreadable service list from invalid configuration', () => {
    const report = fixture({ getServices: () => { throw new Error('boom'); } }).run();
    const entry = finding(report, 'services.configuration');
    expect(entry.status).toBe('failure');
    expect(entry.summary).toMatch(/could not be read/);
    expect(entry.evidence.reasons).toBeUndefined();
  });
});

describe('schema version findings (#61)', () => {
  it('requires an exact version match and reports distinct reason codes', () => {
    expect(finding(fixture().run(), 'database.schema').evidence.reasonCode).toBe('current');

    const older = fixture({ getSchemaVersion: () => SCHEMA_VERSION - 1 }).run();
    expect(finding(older, 'database.schema').status).toBe('warning');
    expect(finding(older, 'database.schema').evidence.reasonCode).toBe('older-schema');

    const newer = fixture({ getSchemaVersion: () => SCHEMA_VERSION + 1 }).run();
    expect(finding(newer, 'database.schema').status).toBe('failure');
    expect(finding(newer, 'database.schema').evidence.reasonCode).toBe('unsupported-newer-schema');
    expect(newer.status).toBe('failure');
  });
});

describe('inspectServices (non-mutating production rules)', () => {
  it('does not mutate the stored records', () => {
    const list = [{ id: 'bad id', name: 'N', url: 'file:///etc/passwd', intervalMs: 5 }];
    const before = JSON.stringify(list);
    const result = inspectServices(list);
    expect(JSON.stringify(list)).toBe(before);
    expect(result.valid).toBe(false);
  });

  it('reports field-level reason codes without URLs or credentials', () => {
    const result = inspectServices([
      { id: 'ok', name: 'Ok', url: 'https://192.0.2.9/probe', intervalMs: 60_000 },
      { id: 'dup', name: 'D', url: 'http://192.0.2.8/', intervalMs: 60_000 },
      { id: 'dup', name: 'D2', url: 'http://user:pw@192.0.2.7/', intervalMs: 60_000 },
      null,
      { id: 'x', name: '', url: 'javascript:x', intervalMs: 1_000 }
    ]);
    expect(result.valid).toBe(false);
    expect(result.issues.map((issue) => issue.code)).toEqual([
      'DUPLICATE_ID', 'EMBEDDED_CREDENTIALS', 'NOT_OBJECT', 'MISSING_NAME', 'UNSUPPORTED_SCHEME', 'INTERVAL_OUT_OF_RANGE'
    ]);
    expect(JSON.stringify(result)).not.toContain('pw@');
    expect(JSON.stringify(result)).not.toContain('javascript');
  });

  it('rejects non-array input and accepts valid records', () => {
    expect(inspectServices('nope')).toEqual({ valid: false, issues: [{ code: 'NOT_ARRAY' }] });
    expect(inspectServices([{ id: 'router', name: 'Router', url: 'http://192.0.2.1/', intervalMs: 60_000 }])).toEqual({
      valid: true, issues: []
    });
  });
});
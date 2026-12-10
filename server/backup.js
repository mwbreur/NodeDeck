'use strict';

// Backup/restore for the SQLite database (issue #17). Consistent snapshots are
// produced with `VACUUM INTO` — verified empirically on node:sqlite: DatabaseSync
// exposes no db.backup() method, while VACUUM INTO writes a single-file copy of
// the committed state (it sees data sitting in the WAL) and refuses to overwrite
// an existing target. Each snapshot gets a sidecar JSON manifest carrying a
// SHA-256 checksum, size, schema version and metadata. Restore is an atomic
// rename swap; validation refuses checksum mismatches, failed integrity checks,
// foreign manifests and schemas newer than the running app (upgrade-safe).
//
// Integration secrets: when agent/config.json exists it is bundled next to the
// snapshot AS-IS (still encrypted). The encryption key lives outside NodeDeck;
// restoring a secrets-bearing backup without NODEDECK_SECRET_KEY is refused
// loudly so secrets are never silently lost.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { getSchemaVersion, DB_FILENAME } = require('./db');

const BACKUP_FORMAT = 'nodedeck-backup';
const MANIFEST_VERSION = 1;
const MAX_IMPORT_BYTES = 64 * 1024 * 1024; // ~64 MiB upload cap
const REPO_ROOT = path.resolve(__dirname, '..');

// Typed errors so callers (CLI, API) can map codes to exit statuses/messages.
class BackupError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'BackupError';
    this.code = code;
  }
}

function agentConfigFilePath() {
  return process.env.NODEDECK_AGENT_CONFIG_FILE || path.join(REPO_ROOT, 'agent', 'config.json');
}

function sha256OfFile(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(256 * 1024);
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

// Open a snapshot read-only, verify physical integrity and read its schema
// version. Any open/read failure counts as an integrity failure.
function inspectSnapshot(dbPath) {
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare('PRAGMA integrity_check').all();
    if (!rows.length || rows[0].integrity_check !== 'ok') {
      throw new BackupError('INTEGRITY_FAILED',
        'SQLite integrity_check failed for ' + dbPath + ': ' + JSON.stringify(rows));
    }
    return getSchemaVersion(db);
  } catch (error) {
    if (error instanceof BackupError) throw error;
    throw new BackupError('INTEGRITY_FAILED',
      'Could not validate ' + dbPath + ': ' + error.message);
  } finally {
    if (db) {
      try { db.close(); } catch { /* best effort */ }
    }
  }
}

function uniqueStem(destDir, prefix) {
  let stem = prefix + '-' + new Date().toISOString().replace(/[:.]/g, '-');
  let attempt = 1;
  while (fs.existsSync(path.join(destDir, stem + '.db'))) {
    stem = prefix + '-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + attempt;
    attempt += 1;
  }
  return stem;
}

function bundleAgentConfig(destDir, stem) {
  const source = agentConfigFilePath();
  if (!fs.existsSync(source)) return null;
  const target = path.join(destDir, stem + '.agent-config.json');
  fs.copyFileSync(source, target);
  return stem + '.agent-config.json';
}

// Create a consistent snapshot + manifest in destDir. Returns the manifest.
// extraFiles: optional list of absolute file paths bundled alongside the
// snapshot (recorded in the manifest, pruned together with the backup set).
function createBackup(db, options) {
  const { destDir, appVersion = '', extraFiles = [] } = options || {};
  fs.mkdirSync(destDir, { recursive: true });
  const stem = uniqueStem(destDir, 'nodedeck');
  const dbPath = path.join(destDir, stem + '.db');
  // VACUUM INTO produces a transactionally consistent single-file snapshot of
  // the committed state (including WAL-resident committed data). It fails if
  // the target exists — the unique stem above guarantees a fresh target.
  db.prepare('VACUUM INTO ?').run(dbPath);
  const schemaVersion = inspectSnapshot(dbPath);
  const secretsFile = bundleAgentConfig(destDir, stem);
  const extras = [];
  for (const file of extraFiles) {
    if (!fs.existsSync(file)) continue;
    const name = stem + '.' + path.basename(file);
    fs.copyFileSync(file, path.join(destDir, name));
    extras.push(name);
  }
  const stat = fs.statSync(dbPath);
  const manifest = {
    format: BACKUP_FORMAT,
    manifestVersion: MANIFEST_VERSION,
    appVersion,
    schemaVersion,
    createdAt: new Date().toISOString(),
    dbFile: stem + '.db',
    sha256: sha256OfFile(dbPath),
    sizeBytes: stat.size,
    nodeVersion: process.version,
    secretsIncluded: secretsFile != null,
    extraFiles: extras
  };
  if (secretsFile) manifest.secretsFile = secretsFile;
  fs.writeFileSync(path.join(destDir, stem + '.json'), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

// Adopt an externally supplied .db file (e.g. an API upload) into the backup
// directory after validation, generating a fresh manifest. Throws BackupError.
function importBackupFile(options) {
  const { sourcePath, destDir, appVersion = '', currentSchemaVersion = 0 } = options || {};
  fs.mkdirSync(destDir, { recursive: true });
  const stem = uniqueStem(destDir, 'nodedeck-import');
  const dbPath = path.join(destDir, stem + '.db');
  fs.copyFileSync(sourcePath, dbPath);
  let validated;
  try {
    validated = validateBackup(dbPath, { format: BACKUP_FORMAT, manifestVersion: MANIFEST_VERSION }, { currentSchemaVersion });
  } catch (error) {
    // Never leave an orphan snapshot behind when adoption is refused.
    try { fs.unlinkSync(dbPath); } catch { /* best effort */ }
    throw error;
  }
  const stat = fs.statSync(dbPath);
  const manifest = {
    format: BACKUP_FORMAT,
    manifestVersion: MANIFEST_VERSION,
    appVersion,
    schemaVersion: validated.schemaVersion,
    createdAt: new Date().toISOString(),
    dbFile: stem + '.db',
    sha256: sha256OfFile(dbPath),
    sizeBytes: stat.size,
    nodeVersion: process.version,
    secretsIncluded: false
  };
  fs.writeFileSync(path.join(destDir, stem + '.json'), JSON.stringify(manifest, null, 2) + '\n');
  return manifest;
}

// All valid manifests in destDir, newest first. Corrupt JSON, foreign formats
// and manifests whose .db file is missing are skipped defensively.
function listBackups(destDir) {
  let entries;
  try {
    entries = fs.readdirSync(destDir);
  } catch {
    return [];
  }
  const manifests = [];
  for (const name of entries) {
    if (!name.endsWith('.json') || !name.startsWith('nodedeck-')) continue;
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(path.join(destDir, name), 'utf8'));
    } catch {
      continue; // corrupt manifest — skip
    }
    if (!manifest || manifest.format !== BACKUP_FORMAT || typeof manifest.manifestVersion !== 'number') continue;
    if (!manifest.dbFile || !fs.existsSync(path.join(destDir, manifest.dbFile))) continue;
    manifests.push(Object.assign({ manifestFile: name }, manifest));
  }
  manifests.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return manifests;
}

// Delete the oldest backups beyond `keep` (snapshot, manifest, secret sidecar
// and extras all go together). Returns the deleted snapshot file names.
function pruneBackups(destDir, keep) {
  const count = Math.max(0, Number(keep) || 0);
  const backups = listBackups(destDir);
  const deleted = [];
  for (const backup of backups.slice(count)) {
    const files = [backup.dbFile, backup.manifestFile];
    if (backup.secretsFile) files.push(backup.secretsFile);
    for (const extra of backup.extraFiles || []) files.push(extra);
    for (const file of files) {
      try {
        fs.unlinkSync(path.join(destDir, file));
      } catch { /* already gone */ }
    }
    deleted.push(backup.dbFile);
  }
  return deleted;
}

// Validate a snapshot against its manifest. Refuses (typed BackupError):
// - FORMAT_MISMATCH: not a nodedeck-backup manifest / wrong manifestVersion
// - MISSING_FILE: snapshot absent
// - CHECKSUM_MISMATCH / SIZE_MISMATCH: sha256 or size differs from manifest
// - INTEGRITY_FAILED: PRAGMA integrity_check fails or the file will not open
// - SCHEMA_MISSING: snapshot carries no schema_migrations version
// - SCHEMA_TOO_NEW: snapshot schema is newer than this app supports (the
//   running instance must be upgraded before restoring — upgrade-safe refusal)
function validateBackup(dbPath, manifest, options) {
  const currentSchemaVersion = Number((options && options.currentSchemaVersion) || 0);
  if (!manifest || manifest.format !== BACKUP_FORMAT || manifest.manifestVersion !== MANIFEST_VERSION) {
    throw new BackupError('FORMAT_MISMATCH',
      'Not a NodeDeck backup manifest (expected format "' + BACKUP_FORMAT + '" version ' + MANIFEST_VERSION + ')');
  }
  if (!fs.existsSync(dbPath)) {
    throw new BackupError('MISSING_FILE', 'Backup file not found: ' + dbPath);
  }
  const actualSha = sha256OfFile(dbPath);
  if (manifest.sha256 && actualSha !== manifest.sha256) {
    throw new BackupError('CHECKSUM_MISMATCH',
      'SHA-256 mismatch for ' + dbPath + ': expected ' + manifest.sha256 + ', got ' + actualSha);
  }
  const stat = fs.statSync(dbPath);
  if (manifest.sizeBytes != null && stat.size !== manifest.sizeBytes) {
    throw new BackupError('SIZE_MISMATCH',
      'Size mismatch for ' + dbPath + ': expected ' + manifest.sizeBytes + ' bytes, got ' + stat.size);
  }
  const schemaVersion = inspectSnapshot(dbPath);
  if (!schemaVersion) {
    throw new BackupError('SCHEMA_MISSING',
      'Backup ' + dbPath + ' has no schema_migrations version — it is empty or predates versioned migrations');
  }
  if (schemaVersion > currentSchemaVersion) {
    throw new BackupError('SCHEMA_TOO_NEW',
      'Backup schema version ' + schemaVersion + ' is newer than this app supports (' + currentSchemaVersion +
      '). Upgrade NodeDeck before restoring this backup.');
  }
  return Object.assign({}, manifest, { schemaVersion });
}

// Guard for secrets-bearing restores: refuse loudly when the backup bundles
// encrypted integration secrets but the encryption key is unavailable. Never
// silent — the key is external, so losing it means losing the credentials.
function assertSecretsAvailable(manifest, options) {
  const opts = options || {};
  if (!manifest || !manifest.secretsIncluded) return;
  const key = opts.secretKey !== undefined ? opts.secretKey : process.env.NODEDECK_SECRET_KEY;
  if (key) return;
  if (opts.allowNoSecrets) return;
  throw new BackupError('SECRET_KEY_REQUIRED',
    'This backup includes encrypted integration secrets (agent/config.json). Set NODEDECK_SECRET_KEY ' +
    'to confirm you hold the external encryption key before restoring — secrets are never silently lost.');
}

// Atomic restore: copy the snapshot over <dataDir>/nodedeck.db via a temp file
// and rename, removing stale WAL sidecars. The caller MUST have paused writers
// (scheduler.stop()) first; the running process keeps its original file handle
// until restarted, so restart the instance after an in-place restore.
function restoreBackup(options) {
  const { dbPath, manifest, dataDir } = options || {};
  fs.mkdirSync(dataDir, { recursive: true });
  const target = path.join(dataDir, DB_FILENAME);
  const tmp = path.join(dataDir, DB_FILENAME + '.restore-tmp');
  try { fs.unlinkSync(tmp); } catch { /* nothing stale */ }
  try {
    fs.copyFileSync(dbPath, tmp);
    for (const suffix of ['-wal', '-shm']) {
      try { fs.unlinkSync(path.join(dataDir, DB_FILENAME + suffix)); } catch { /* not present */ }
    }
    fs.renameSync(tmp, target);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* best effort cleanup */ }
    throw error;
  }
  return {
    restoredFrom: dbPath,
    schemaVersion: manifest ? manifest.schemaVersion : undefined
  };
}

// Timer-driven scheduled backups: each tick opens a fresh connection, takes a
// snapshot and prunes to `keep`. Disabled when intervalMs <= 0. Errors are
// logged, never thrown — a bad tick must not kill the process.
function createScheduledBackups(options) {
  const { destDir, intervalMs = 0, keep = 7, openDbFactory, appVersion = '' } = options || {};
  const enabled = Number(intervalMs) > 0;
  let timer = null;

  function runOnce() {
    let db = null;
    try {
      db = openDbFactory();
      createBackup(db, { destDir, appVersion });
      pruneBackups(destDir, keep);
    } catch (error) {
      console.error('[NodeDeck] scheduled backup failed:', error.message);
    } finally {
      if (db) {
        try { db.close(); } catch { /* best effort */ }
      }
    }
  }

  return {
    enabled,
    start() {
      if (!enabled || timer) return;
      timer = setInterval(runOnce, Number(intervalMs));
      timer.unref();
    },
    stop() {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    }
  };
}

module.exports = {
  BackupError,
  BACKUP_FORMAT,
  MANIFEST_VERSION,
  MAX_IMPORT_BYTES,
  agentConfigFilePath,
  sha256OfFile,
  createBackup,
  importBackupFile,
  listBackups,
  pruneBackups,
  validateBackup,
  assertSecretsAvailable,
  restoreBackup,
  createScheduledBackups
};
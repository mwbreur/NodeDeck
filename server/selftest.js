'use strict';

// Deterministic, read-only diagnostics. This module deliberately has no LLM,
// network-probing, mutation, or provider dependency: it remains useful when
// every optional assistant/provider feature is disabled or unavailable.
// Backup validation reuses the canonical restore checks (validateBackup) and
// service validation reuses the production rules (inspectServices); both are
// read-only and injectable, defaulting to the real production implementations
// so no wiring change is required. Findings never carry filesystem paths,
// service URLs, hostnames or secret sidecar contents.

const fs = require('node:fs');
const path = require('node:path');

const { validateBackup: defaultValidateBackup } = require('./backup.js');
const { inspectServices: defaultInspectServices } = require('./services.js');

const BACKUP_WARNING_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_BACKUP_SUBDIR = 'backups';
const MAX_REASON_CODES = 20;

// BackupError codes that indicate a manifest/checksum problem, as opposed to
// snapshot integrity or schema-compatibility problems.
const MANIFEST_CODES = new Set(['FORMAT_MISMATCH', 'MISSING_FILE', 'CHECKSUM_MISMATCH', 'SIZE_MISMATCH']);

function createSelfTest(options = {}) {
  const {
    db,
    dataDir,
    getServices = () => [],
    getLatestSamples = () => ({}),
    getSchedulingMetrics = () => ({}),
    getSchemaVersion = () => 0,
    expectedSchemaVersion = 0,
    listBackups = null,
    getOutboxStats = null,
    backupDir = null,
    validateBackup = defaultValidateBackup,
    inspectServices = defaultInspectServices,
    now = () => Date.now()
  } = options;
  // Production default mirrors the server's backup location (<dataDir>/backups)
  // so existing wiring keeps working; inject backupDir for custom layouts.
  const resolvedBackupDir = backupDir || (dataDir ? path.join(dataDir, DEFAULT_BACKUP_SUBDIR) : null);

  function run() {
    const generatedAt = new Date(now()).toISOString();
    const findings = [];
    const add = (id, component, status, severity, summary, evidence = {}) => {
      findings.push({ id, component, status, severity, summary, evidence });
    };

    // SQLite's integrity_check is read-only and does not expose row contents.
    try {
      const rows = db.prepare('PRAGMA integrity_check').all();
      const healthy = rows.length > 0 && rows.every((row) => row.integrity_check === 'ok');
      add('database.integrity', 'database', healthy ? 'pass' : 'failure',
        healthy ? 'info' : 'critical',
        healthy ? 'SQLite integrity check passed.' : 'SQLite integrity check reported a problem.',
        { checks: rows.length });
    } catch {
      add('database.integrity', 'database', 'failure', 'critical',
        'SQLite integrity check could not be completed.');
    }

    // Schema currency requires an exact version match: a newer schema is
    // unsupported by this application (restore refuses it), an older one is
    // behind expectations. Each case gets a distinct reason code.
    try {
      const current = Number(getSchemaVersion());
      const expected = Number(expectedSchemaVersion);
      if (!Number.isInteger(current) || !Number.isInteger(expected)) {
        add('database.schema', 'database', 'failure', 'high',
          'Database schema version could not be read.',
          { reasonCode: 'unreadable', currentVersion: null, expectedVersion: null });
      } else if (current === expected) {
        add('database.schema', 'database', 'pass', 'info',
          'Database schema matches the version the application expects.',
          { reasonCode: 'current', currentVersion: current, expectedVersion: expected });
      } else if (current > expected) {
        add('database.schema', 'database', 'failure', 'high',
          'Database schema is newer than the application supports (unsupported-newer-schema). ' +
          'Upgrade NodeDeck before relying on this data.',
          { reasonCode: 'unsupported-newer-schema', currentVersion: current, expectedVersion: expected });
      } else {
        add('database.schema', 'database', 'warning', 'high',
          'Database schema is older than the application expects.',
          { reasonCode: 'older-schema', currentVersion: current, expectedVersion: expected });
      }
    } catch {
      add('database.schema', 'database', 'failure', 'high',
        'Database schema version could not be read.',
        { reasonCode: 'unreadable' });
    }

    try {
      if (!dataDir) throw new Error('Data directory is not configured');
      fs.accessSync(dataDir, fs.constants.R_OK | fs.constants.W_OK);
      add('storage.data-directory', 'storage', 'pass', 'info',
        'NodeDeck data directory is readable and writable.');
    } catch {
      add('storage.data-directory', 'storage', 'failure', 'high',
        'NodeDeck data directory is not accessible for read/write operations.');
    }

    // Issue #61: validate persisted service records with the production rules
    // (HTTP(S) only, no embedded credentials, ID/name rules, duplicate-ID
    // detection, interval bounds) through a non-mutating inspector. Evidence
    // carries safe counts and field-level reason codes only — never URLs,
    // hostnames or credentials.
    let services;
    try {
      services = getServices();
      const inspection = inspectServices(services);
      if (inspection.valid) {
        add('services.configuration', 'services', 'pass', 'info',
          'Configured services satisfy the production validation rules.',
          { configured: services.length });
      } else {
        add('services.configuration', 'services', 'failure', 'high',
          'One or more configured services violate the production validation rules.',
          {
            configured: Array.isArray(services) ? services.length : 0,
            invalid: inspection.issues.length,
            reasons: inspection.issues.slice(0, MAX_REASON_CODES)
          });
        services = [];
      }
    } catch {
      // Distinguish "configuration is invalid" from "the check could not run".
      add('services.configuration', 'services', 'failure', 'high',
        'Service configuration could not be read.');
      services = [];
    }

    try {
      const metrics = getSchedulingMetrics() || {};
      if (metrics.ready !== true) {
        add('scheduler.readiness', 'scheduler', 'warning', 'high',
          'Probe scheduler is not reporting ready state.',
          { cycles: Number(metrics.cycles) || 0 });
      } else {
        add('scheduler.readiness', 'scheduler', 'pass', 'info',
          'Probe scheduler is ready.',
          { cycles: Number(metrics.cycles) || 0, inFlight: Number(metrics.inFlight) || 0 });
      }
      if (Number(metrics.failures) > 0) {
        add('scheduler.probe-errors', 'scheduler', 'warning', 'medium',
          'The scheduler has recorded probe failures.',
          { failures: Number(metrics.failures) });
      } else {
        add('scheduler.probe-errors', 'scheduler', 'pass', 'info',
          'No probe-cycle failures have been recorded.');
      }
      if (Number(metrics.postCycleFailures) > 0) {
        add('scheduler.post-cycle-errors', 'scheduler', 'warning', 'medium',
          'Post-cycle processing has reported failures.',
          { failures: Number(metrics.postCycleFailures) });
      }
    } catch {
      add('scheduler.readiness', 'scheduler', 'failure', 'high',
        'Scheduler metrics could not be read.');
    }

    try {
      const latest = getLatestSamples() || {};
      const stale = [];
      const missing = [];
      for (const service of services) {
        const sample = latest[service.id];
        if (!sample || !sample.checkedAt || !Number.isFinite(Date.parse(sample.checkedAt))) {
          missing.push(service.id);
          continue;
        }
        const ageMs = now() - Date.parse(sample.checkedAt);
        const intervalMs = Number(service.intervalMs) || 60_000;
        if (ageMs > Math.max(intervalMs * 3, 5 * 60_000)) stale.push(service.id);
      }
      if (missing.length) {
        add('probes.initial-coverage', 'probes', 'warning', 'medium',
          'Some configured services do not have a recorded probe result yet.',
          { count: missing.length });
      } else if (services.length) {
        add('probes.initial-coverage', 'probes', 'pass', 'info',
          'Every configured service has at least one recorded probe result.');
      } else {
        add('probes.initial-coverage', 'probes', 'not_tested', 'info',
          'Probe coverage cannot be assessed because no services are configured.');
      }
      if (stale.length) {
        add('probes.sample-freshness', 'probes', 'warning', 'medium',
          'Some service probe results are older than expected.',
          { count: stale.length });
      } else if (services.length && !missing.length) {
        add('probes.sample-freshness', 'probes', 'pass', 'info',
          'Recorded probe results are within the freshness threshold.');
      }
    } catch {
      add('probes.initial-coverage', 'probes', 'not_tested', 'info',
        'Probe coverage could not be assessed.');
    }

    if (typeof getOutboxStats === 'function') {
      try {
        const stats = getOutboxStats() || {};
        const dead = Number(stats.dead) || 0;
        const pending = Number(stats.pending) || 0;
        add('notifications.outbox', 'notifications', dead > 0 || pending > 50 ? 'warning' : 'pass',
          dead > 0 ? 'high' : pending > 50 ? 'medium' : 'info',
          dead > 0 ? 'Notification deliveries are in the dead-letter queue.'
            : pending > 50 ? 'Notification delivery queue is unusually large.'
              : 'Notification delivery queue is within normal bounds.',
          { pending, dead });
      } catch {
        add('notifications.outbox', 'notifications', 'not_tested', 'info',
          'Notification queue status could not be read.');
      }
    } else {
      add('notifications.outbox', 'notifications', 'not_tested', 'info',
        'Notification queue diagnostics are not available.');
    }

    // Issue #60: report freshness, manifest/checksum validity and schema/
    // integrity as separate findings. Validation runs the same canonical
    // checks restore uses (validateBackup) against the newest snapshot.
    // Restoreability is never claimed unless an actual restore validation ran;
    // the restore finding stays 'not tested' in production.
    const notTested = (id, summary) => add(id, 'backups', 'not_tested', 'info', summary);
    const validateNewestBackup = (backup) => {
      if (!resolvedBackupDir) {
        notTested('backups.manifest', 'Backup validation could not run: no backup directory is configured.');
        notTested('backups.integrity', 'Backup validation could not run: no backup directory is configured.');
        return;
      }
      const dbFile = backup && typeof backup.dbFile === 'string' ? backup.dbFile : null;
      if (!dbFile) {
        add('backups.manifest', 'backups', 'failure', 'high',
          'The newest backup record does not reference a snapshot file.',
          { reasonCode: 'MISSING_FILE' });
        notTested('backups.integrity', 'Snapshot integrity was not checked: the backup record references no snapshot file.');
        return;
      }
      const currentSchemaVersion = Number(expectedSchemaVersion);
      try {
        const validated = validateBackup(path.join(resolvedBackupDir, dbFile), backup, {
          currentSchemaVersion: Number.isInteger(currentSchemaVersion) ? currentSchemaVersion : 0
        });
        add('backups.manifest', 'backups', 'pass', 'info',
          'Newest backup manifest and checksum validate.',
          { manifestVersion: Number(validated.manifestVersion) || null, checksumMatch: true });
        add('backups.integrity', 'backups', 'pass', 'info',
          'Newest backup snapshot passes SQLite integrity and schema checks.',
          { schemaVersion: Number(validated.schemaVersion) || null });
      } catch (error) {
        // Evidence carries only the typed reason code — never the error
        // message, which can contain filesystem paths or row contents.
        const code = error && typeof error.code === 'string' ? error.code : 'VALIDATION_FAILED';
        if (MANIFEST_CODES.has(code)) {
          add('backups.manifest', 'backups', 'failure', 'high',
            'Newest backup failed manifest or checksum validation.',
            { reasonCode: code });
          notTested('backups.integrity', 'Snapshot integrity was not checked because validation stopped at manifest/checksum.');
        } else if (code === 'INTEGRITY_FAILED') {
          add('backups.manifest', 'backups', 'pass', 'info',
            'Newest backup manifest and checksum validate.',
            { checksumMatch: true });
          add('backups.integrity', 'backups', 'failure', 'critical',
            'Newest backup snapshot failed the SQLite integrity check.',
            { reasonCode: code });
        } else if (code === 'SCHEMA_TOO_NEW') {
          add('backups.manifest', 'backups', 'pass', 'info',
            'Newest backup manifest and checksum validate.',
            { checksumMatch: true });
          add('backups.integrity', 'backups', 'failure', 'high',
            'Newest backup carries a schema newer than this application supports (unsupported-newer-schema). ' +
            'Upgrade NodeDeck before restoring this backup.',
            { reasonCode: code });
        } else if (code === 'SCHEMA_MISSING') {
          add('backups.manifest', 'backups', 'pass', 'info',
            'Newest backup manifest and checksum validate.',
            { checksumMatch: true });
          add('backups.integrity', 'backups', 'warning', 'medium',
            'Newest backup snapshot carries no schema version.',
            { reasonCode: code });
        } else {
          add('backups.manifest', 'backups', 'failure', 'high',
            'Newest backup validation could not be completed.',
            { reasonCode: code });
          notTested('backups.integrity', 'Snapshot integrity check did not complete.');
        }
      }
    };

    if (typeof listBackups !== 'function') {
      add('backups.availability', 'backups', 'not_tested', 'info',
        'Backup diagnostics are not available.');
      notTested('backups.manifest', 'Backup validation is not available.');
      notTested('backups.integrity', 'Backup validation is not available.');
    } else {
      let backups = null;
      let listed = false;
      try {
        backups = listBackups();
        listed = Array.isArray(backups);
      } catch { /* reported below */ }
      if (!listed) {
        add('backups.availability', 'backups', 'not_tested', 'info',
          'Backup availability could not be checked.');
        notTested('backups.manifest', 'Backup validation could not run: availability could not be checked.');
        notTested('backups.integrity', 'Backup validation could not run: availability could not be checked.');
      } else if (backups.length === 0) {
        add('backups.availability', 'backups', 'warning', 'medium',
          'No backup snapshots are currently available.');
        notTested('backups.manifest', 'Backup validation could not run because no snapshots are available.');
        notTested('backups.integrity', 'Backup validation could not run because no snapshots are available.');
      } else {
        const newest = backups
          .map((backup) => ({ backup, ts: Date.parse(backup && backup.createdAt) }))
          .filter((entry) => Number.isFinite(entry.ts))
          .sort((a, b) => b.ts - a.ts)[0];
        if (!newest) {
          add('backups.freshness', 'backups', 'not_tested', 'info',
            'Backup timestamps could not be interpreted.');
          notTested('backups.manifest', 'Backup validation could not run because the newest snapshot could not be identified.');
          notTested('backups.integrity', 'Backup validation could not run because the newest snapshot could not be identified.');
        } else {
          const ageMs = Math.max(0, now() - newest.ts);
          const old = ageMs > BACKUP_WARNING_AGE_MS;
          add('backups.freshness', 'backups', old ? 'warning' : 'pass',
            old ? 'medium' : 'info',
            old ? 'The newest backup is more than seven days old.' : 'A recent backup snapshot is available.',
            { count: backups.length, ageHours: Math.floor(ageMs / 3_600_000) });
          validateNewestBackup(newest.backup);
        }
      }
    }
    // Never claim restoreability: no destructive or isolated restore runs in
    // production diagnostics, so this finding is always 'not tested'.
    add('backups.restore', 'backups', 'not_tested', 'info',
      'Restore validation has not been performed — no isolated restore test ran; restoreability is not claimed.');

    const counts = { pass: 0, warning: 0, failure: 0, not_tested: 0 };
    for (const finding of findings) counts[finding.status] += 1;
    return {
      generatedAt,
      status: counts.failure ? 'failure' : counts.warning ? 'warning' : 'pass',
      summary: counts,
      findings
    };
  }

  return { run };
}

module.exports = { createSelfTest, BACKUP_WARNING_AGE_MS };
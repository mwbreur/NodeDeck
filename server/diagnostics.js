'use strict';

// Deterministic, read-only diagnostics. This module deliberately has no LLM,
// network-probing, mutation, or provider dependency: it remains useful when
// every optional assistant/provider feature is disabled or unavailable.

const fs = require('node:fs');

const BACKUP_WARNING_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function createDiagnostics(options = {}) {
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
    now = () => Date.now()
  } = options;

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

    try {
      const current = Number(getSchemaVersion());
      const expected = Number(expectedSchemaVersion);
      const currentValid = Number.isInteger(current) && Number.isInteger(expected) && current >= expected;
      add('database.schema', 'database', currentValid ? 'pass' : 'warning',
        currentValid ? 'info' : 'high',
        currentValid ? 'Database schema is current.' : 'Database schema is older than the application expects.',
        { currentVersion: Number.isFinite(current) ? current : null, expectedVersion: Number.isFinite(expected) ? expected : null });
    } catch {
      add('database.schema', 'database', 'failure', 'high',
        'Database schema version could not be read.');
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

    let services = [];
    try {
      services = getServices();
      if (!Array.isArray(services)) throw new Error('Service list is not an array');
      // Reuse the production validator through the caller-supplied list. The
      // check below is intentionally structural and never returns target URLs.
      const ids = new Set();
      for (const service of services) {
        if (!service || typeof service.id !== 'string' || !service.id ||
            typeof service.name !== 'string' || !service.name ||
            typeof service.url !== 'string' || !Number.isFinite(Number(service.intervalMs))) {
          throw new Error('Invalid service configuration');
        }
        if (ids.has(service.id)) throw new Error('Duplicate service identifier');
        ids.add(service.id);
      }
      add('services.configuration', 'services', 'pass', 'info',
        'Configured services passed the diagnostics structure check.',
        { configured: services.length });
    } catch {
      add('services.configuration', 'services', 'failure', 'high',
        'One or more configured services have invalid or duplicate fields.');
      services = [];
    }

    let metrics = {};
    try {
      metrics = getSchedulingMetrics() || {};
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

    if (typeof listBackups === 'function') {
      try {
        const backups = listBackups();
        if (!Array.isArray(backups) || backups.length === 0) {
          add('backups.availability', 'backups', 'warning', 'medium',
            'No backup snapshots are currently available.');
        } else {
          const latest = backups
            .map((backup) => Date.parse(backup.createdAt))
            .filter(Number.isFinite)
            .sort((a, b) => b - a)[0];
          if (!Number.isFinite(latest)) {
            add('backups.freshness', 'backups', 'not_tested', 'info',
              'Backup timestamps could not be interpreted.');
          } else {
            const ageMs = Math.max(0, now() - latest);
            const old = ageMs > BACKUP_WARNING_AGE_MS;
            add('backups.freshness', 'backups', old ? 'warning' : 'pass',
              old ? 'medium' : 'info',
              old ? 'The newest backup is more than seven days old.' : 'A recent backup snapshot is available.',
              { count: backups.length, ageHours: Math.floor(ageMs / 3_600_000) });
          }
        }
      } catch {
        add('backups.availability', 'backups', 'not_tested', 'info',
          'Backup availability could not be checked.');
      }
    } else {
      add('backups.availability', 'backups', 'not_tested', 'info',
        'Backup diagnostics are not available.');
    }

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

module.exports = { createDiagnostics, BACKUP_WARNING_AGE_MS };

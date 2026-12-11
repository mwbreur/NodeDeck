// Issue #30: outbox/dispatch queue. Rule side effects (notification delivery)
// are separated from condition evaluation: a firing enqueues delivery rows
// here, and a dispatcher drains them with bounded attempts, exponential
// backoff and dead-letter visibility. Enqueue is idempotent per
// (firing, channel) via the unique index, so retries and repeated evaluations
// never duplicate deliveries. Persisted next_attempt_at means dispatch
// resumes correctly after a restart — no in-memory state is required.

const BACKOFF_BASE_MS = 1000;
const BACKOFF_CAP_MS = 60000;
const MAX_ATTEMPTS = 5;

function isoTime(ms) {
  return new Date(ms).toISOString();
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function createOutbox(deps = {}) {
  const { db, now = () => Date.now(), maxAttempts = MAX_ATTEMPTS } = deps;

  // Idempotent enqueue: the UNIQUE (firing_id, channel) index makes a repeat
  // a no-op, reported as queued:false instead of a duplicate row.
  function enqueue({ firingId = null, ruleId, serviceId = null, channel, payload }) {
    const ts = isoTime(now());
    const res = db.prepare(
      'INSERT OR IGNORE INTO rule_outbox ' +
      '(firing_id, rule_id, service_id, channel, payload, status, attempts, next_attempt_at, created_at) ' +
      'VALUES (?, ?, ?, ?, ?, \'pending\', 0, ?, ?)'
    ).run(firingId, ruleId, serviceId, channel, JSON.stringify(payload), ts, ts);
    if (res.changes === 0) return { queued: false, id: null };
    const id = Number(db.prepare('SELECT last_insert_rowid() AS id').get().id);
    return { queued: true, id };
  }

  // Rows whose backoff window has elapsed, oldest-due first, bounded.
  function dueRows(limit = 10) {
    return db.prepare(
      'SELECT * FROM rule_outbox WHERE status = \'pending\' AND next_attempt_at <= ? ' +
      'ORDER BY next_attempt_at, id LIMIT ?'
    ).all(isoTime(now()), limit);
  }

  function markDelivered(id) {
    db.prepare('UPDATE rule_outbox SET status = \'delivered\', delivered_at = ?, last_error = NULL WHERE id = ?')
      .run(isoTime(now()), id);
  }

  // Failure path: bump attempts, schedule the next try with exponential
  // backoff, or move to dead-letter once the attempt budget is exhausted.
  function markFailure(id, error) {
    const row = db.prepare('SELECT * FROM rule_outbox WHERE id = ?').get(id);
    if (!row || row.status !== 'pending') return null;
    const attempts = row.attempts + 1;
    const reason = errorMessage(error);
    if (attempts >= maxAttempts) {
      db.prepare('UPDATE rule_outbox SET status = \'dead\', attempts = ?, last_error = ? WHERE id = ?')
        .run(attempts, reason, id);
      return { status: 'dead', attempts };
    }
    const delayMs = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * Math.pow(2, attempts - 1));
    db.prepare('UPDATE rule_outbox SET attempts = ?, next_attempt_at = ?, last_error = ? WHERE id = ?')
      .run(attempts, isoTime(now() + delayMs), reason, id);
    return { status: 'pending', attempts, retryAtMs: now() + delayMs };
  }

  // Dead-letter recovery: manually requeue a dead row (visibility endpoint).
  function requeue(id) {
    const row = db.prepare('SELECT * FROM rule_outbox WHERE id = ?').get(id);
    if (!row) return null;
    if (row.status !== 'dead') return { status: row.status };
    db.prepare('UPDATE rule_outbox SET status = \'pending\', attempts = 0, next_attempt_at = ?, last_error = NULL WHERE id = ?')
      .run(isoTime(now()), id);
    return { status: 'pending' };
  }

  // Dead-letter visibility: counts per status for the admin surface.
  function stats() {
    const counts = { pending: 0, delivered: 0, dead: 0 };
    for (const row of db.prepare('SELECT status, COUNT(*) AS count FROM rule_outbox GROUP BY status').all()) {
      counts[row.status] = row.count;
    }
    return counts;
  }

  function listRecent(limit = 50) {
    return db.prepare('SELECT * FROM rule_outbox ORDER BY id DESC LIMIT ?').all(limit);
  }

  return {
    enqueue, dueRows, markDelivered, markFailure, requeue, stats, listRecent,
    MAX_ATTEMPTS, BACKOFF_BASE_MS, BACKOFF_CAP_MS
  };
}

module.exports = { createOutbox };
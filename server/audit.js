'use strict';

// Append-only audit log for NodeDeck (issue #16). Details are redacted before
// storage so credentials can never leak into the log, and serialized details
// are capped so one noisy event cannot bloat the table.
//
// Persistence contract (issue #28): record() throws when the INSERT fails.
// Consumers (the action registry and the rule engine) treat that as an
// explicit failure rather than silently pretending logging succeeded:
// security-sensitive operations fail closed, and subsystems that were not
// injected with this service at startup report an observable degraded state
// instead of dropping events quietly. Redaction and the detail-size cap below
// are shared by every subsystem so secret values and oversized payloads can
// never leak into or bloat the log.

const SENSITIVE_KEY_PATTERN = /pass|secret|token|key|credential|auth/i;
const DETAIL_MAX_CHARS = 2000;
const LIST_DEFAULT_LIMIT = 100;
const LIST_MAX_LIMIT = 500;
const REDACTED = '[redacted]';

// Recursively walks objects/arrays; any key matching the sensitive pattern is
// replaced regardless of type. Primitives pass through untouched.
function redactDetail(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(redactDetail);
  const out = {};
  for (const [key, child] of Object.entries(value)) {
    out[key] = SENSITIVE_KEY_PATTERN.test(key) ? REDACTED : redactDetail(child);
  }
  return out;
}

function serializeDetail(detail) {
  if (detail === undefined || detail === null) return null;
  let text;
  try {
    text = JSON.stringify(redactDetail(detail));
  } catch {
    text = String(detail);
  }
  if (text.length > DETAIL_MAX_CHARS) return text.slice(0, DETAIL_MAX_CHARS);
  return text;
}

function createAudit({ db, now = () => Date.now() }) {
  function record({ actor, action, target = null, detail = null, ip = null }) {
    const at = new Date(now()).toISOString();
    const storedDetail = serializeDetail(detail);
    const info = db.prepare(
      'INSERT INTO audit_log (at, actor, action, target, detail, ip) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(at, actor ?? null, action, target ?? null, storedDetail, ip ?? null);
    return {
      id: Number(info.lastInsertRowid),
      at,
      actor: actor ?? null,
      action,
      target: target ?? null,
      detail: storedDetail,
      ip: ip ?? null
    };
  }

  function list({ limit = LIST_DEFAULT_LIMIT, beforeId = null } = {}) {
    let n = Number(limit);
    if (!Number.isFinite(n)) n = LIST_DEFAULT_LIMIT;
    const clamped = Math.min(LIST_MAX_LIMIT, Math.max(1, n));
    if (beforeId != null) {
      return db.prepare(
        'SELECT id, at, actor, action, target, detail, ip FROM audit_log ' +
        'WHERE id < ? ORDER BY id DESC LIMIT ?'
      ).all(beforeId, clamped);
    }
    return db.prepare(
      'SELECT id, at, actor, action, target, detail, ip FROM audit_log ' +
      'ORDER BY id DESC LIMIT ?'
    ).all(clamped);
  }

  function count() {
    const row = db.prepare('SELECT COUNT(*) AS total FROM audit_log').get();
    return Number(row.total);
  }

  return { record, list, count };
}

module.exports = { createAudit, redactDetail, DETAIL_MAX_CHARS };
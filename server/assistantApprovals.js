'use strict';

// Issue #64: server-verified approval flow for privileged assistant tools.
//
// The agent must never take an approval flag from model arguments. Instead a
// privileged action (today: run_selftest) is approved out-of-band by an
// authenticated admin through the API, which mints a binding stored server-side
// in the `meta` table. The agent resolves approval at tool time by asking this
// store whether a live, matching approval exists for {action, actor, role}.
//
// Design mirrors server/assistantProposals.js confirmation tokens:
//  - approve() mints a random hex token bound to {action, actor, role} with a
//    TTL; re-approving the same action overwrites the previous record.
//  - isApproved() verifies the record exists, is unexpired, AND the actor and
//    role match the caller — so an approval minted for one admin cannot be
//    replayed by a different user or role.
//  - Tokens are never logged; audits carry bindings only.
//
// Persistence in `meta` (key TEXT PRIMARY KEY) means approvals survive a
// restart and are verified by the server process, not by the model.

const crypto = require('node:crypto');

const APPROVAL_TTL_MS = 15 * 60 * 1000; // 15 minutes
const TOKEN_BYTES = 32;
const META_KEY_PREFIX = 'assistant.approval.';

// Actions that may be approved out-of-band. Extending this list is deliberate;
// unknown actions are rejected at approve() time.
const APPROVABLE_ACTIONS = Object.freeze(['run_selftest']);

class AssistantApprovalError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'AssistantApprovalError';
    this.code = code;
    this.status = status;
  }
}

function isoTime(ms) {
  return new Date(ms).toISOString();
}

function createAssistantApprovals(options = {}) {
  const {
    db,
    randomBytes = crypto.randomBytes,
    now = () => Date.now(),
    ttlMs = APPROVAL_TTL_MS
  } = options;

  if (!db || typeof db.prepare !== 'function') {
    throw new AssistantApprovalError('INVALID_DEPENDENCIES', 'A database handle is required.', 500);
  }
  const effectiveTtl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : APPROVAL_TTL_MS;

  function getRecord(action) {
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(META_KEY_PREFIX + action);
    if (!row || typeof row.value !== 'string') return null;
    try {
      return JSON.parse(row.value);
    } catch {
      return null;
    }
  }

  // Mint a server-side approval bound to {action, actor, role}. Any previous
  // record for the same action is replaced, so only the newest approval counts.
  function approve({ action, actor, role } = {}) {
    if (typeof action !== 'string' || action.trim() === '') {
      throw new AssistantApprovalError('INVALID_ACTION', 'action must be a non-empty string.');
    }
    if (!APPROVABLE_ACTIONS.includes(action)) {
      throw new AssistantApprovalError('INVALID_ACTION',
        `action must be one of: ${APPROVABLE_ACTIONS.join(', ')}.`);
    }
    if (typeof actor !== 'string' || actor.trim() === '') {
      throw new AssistantApprovalError('INVALID_ACTOR', 'actor must be a non-empty string.');
    }
    const timestamp = now();
    const token = randomBytes(TOKEN_BYTES).toString('hex');
    const expiresAt = timestamp + effectiveTtl;
    const record = { action, actor, role: role || null, token, createdAt: timestamp, expiresAt };
    db.prepare(
      'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    ).run(META_KEY_PREFIX + action, JSON.stringify(record));
    return { action, actor, role: role || null, token, expiresAt: isoTime(expiresAt) };
  }

  // Server-side verification: a live approval bound to this exact actor+role.
  // Returns a boolean; never surfaces the token or raw record to callers.
  function isApproved({ action, actor, role } = {}) {
    const record = getRecord(action);
    if (!record) return false;
    const timestamp = now();
    if (!Number.isFinite(record.expiresAt) || record.expiresAt <= timestamp) return false;
    if (record.actor !== actor) return false;
    if ((record.role || null) !== (role || null)) return false;
    return true;
  }

  // Explicitly drop the approval for an action (kill switch).
  function revoke({ action } = {}) {
    if (typeof action !== 'string' || action.trim() === '') {
      throw new AssistantApprovalError('INVALID_ACTION', 'action must be a non-empty string.');
    }
    db.prepare('DELETE FROM meta WHERE key = ?').run(META_KEY_PREFIX + action);
    return { action, revoked: true };
  }

  // Masked status for the API/UI — never includes the token.
  function status(action) {
    const record = getRecord(action);
    if (!record) return { action, approved: false, expired: false };
    const timestamp = now();
    const expired = !Number.isFinite(record.expiresAt) || record.expiresAt <= timestamp;
    return {
      action,
      approved: !expired,
      expired,
      actor: record.actor,
      role: record.role,
      expiresAt: isoTime(record.expiresAt)
    };
  }

  return { approve, isApproved, revoke, status, APPROVABLE_ACTIONS, APPROVAL_TTL_MS };
}

module.exports = {
  createAssistantApprovals,
  AssistantApprovalError,
  APPROVABLE_ACTIONS,
  APPROVAL_TTL_MS,
  TOKEN_BYTES,
  META_KEY_PREFIX
};
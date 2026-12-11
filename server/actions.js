'use strict';

// Action registry for NodeDeck (issue #19, hardened by issue #27). The registry
// declares action metadata (capability, allowed roles, destructive flag) but
// owns no dangerous capability itself: real behaviour is supplied by the caller
// as handlers (index.js wires things like trigger-probe / dry-run evaluation).
// Destructive actions require a one-time confirmation record minted by prepare()
// binding the exact canonicalized parameter payload (via its SHA-256 digest),
// the initiating account identity and its authorization context, plus creation
// time and expiry. execute() recomputes the digest and verifies actor + action
// BEFORE invoking the handler, then consumes the record atomically so concurrent
// or replayed requests cannot execute twice. Expired, mismatched, already-used
// and unknown confirmations are rejected with explicit safe errors. Secret
// parameter values are never logged: audits carry a redacted summary built with
// the shared redaction helper from server/audit.js.
//
// Issue #28: every event class is written to the shared audit service injected
// at construction - action requested (prepare), confirmation required
// (destructive prepare), confirmation rejected / execution succeeded / failed
// (execute). The failure policy is explicit: when the service is wired, a
// persistence failure fails closed (AUDIT_WRITE_FAILED, 503) instead of
// silently pretending logging succeeded; when no service was injected,
// destructive operations refuse outright (AUDIT_UNAVAILABLE, 503) and
// non-destructive events are skipped but counted, surfacing an observable
// degraded state via auditStatus().

const crypto = require('node:crypto');
const { redactDetail } = require('./audit');

const DEFAULT_CONFIRM_TTL_MS = 120000; // 120 seconds
const TOKEN_BYTES = 32;

class ActionError extends Error {
  constructor(code, message, status = 500) {
    super(message);
    this.name = 'ActionError';
    this.code = code;
    this.status = status;
  }
}

// Metadata only — declaring an action never grants it dangerous capability.
const DECLARED_ACTIONS = [
  {
    id: 'probe.now',
    capability: 'monitoring',
    roles: ['admin', 'operator'],
    destructive: false,
    description: 'Trigger an immediate probe round.'
  },
  {
    id: 'rules.evaluate',
    capability: 'automation',
    roles: ['admin', 'operator'],
    destructive: false,
    description: 'Evaluate event rules against the latest samples.'
  },
  {
    id: 'topology.purge_discovered',
    capability: 'topology',
    roles: ['admin'],
    destructive: true,
    description: 'Remove discovered topology nodes and their edges.'
  },
  {
    id: 'vault.revoke',
    capability: 'vault',
    roles: ['admin'],
    destructive: true,
    description: 'Revoke a credential vault entry.'
  }
];

// Canonical JSON form: object keys sorted, undefined members dropped, arrays
// keep order. Payloads that mean the same thing digest identically regardless
// of key insertion order, so reordering alone never invalidates a confirmation.
function canonicalize(value) {
  if (value === undefined) return null;
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const out = {};
  for (const key of Object.keys(value).sort()) {
    const child = value[key];
    if (child !== undefined) out[key] = canonicalize(child);
  }
  return out;
}

function paramsDigest(params) {
  return crypto.createHash('sha256')
    .update(JSON.stringify(canonicalize(params)))
    .digest('hex');
}

// Stable identity for the initiating account: prefer the database id, fall back
// to the username for account objects minted without one.
function actorKey(account) {
  if (!account) return null;
  if (account.id != null) return 'acct:' + account.id;
  return 'user:' + String(account.username);
}

function createActionRegistry(deps) {
  const {
    audit,
    handlers = {},
    declared = {},
    now = () => Date.now(),
    confirmTtlMs = DEFAULT_CONFIRM_TTL_MS
  } = deps;

  const metadata = new Map();
  for (const action of DECLARED_ACTIONS) {
    metadata.set(action.id, { ...action, roles: [...action.roles] });
  }
  // Optional caller-declared metadata overrides/merges onto the defaults.
  for (const [id, extra] of Object.entries(declared)) {
    const base = metadata.get(id) || {
      id,
      capability: 'custom',
      roles: ['admin'],
      destructive: false,
      description: 'Caller-supplied action.'
    };
    metadata.set(id, { ...base, ...extra, roles: extra.roles ? [...extra.roles] : [...base.roles] });
  }
  // Handler ids without declared metadata get conservative defaults.
  for (const id of Object.keys(handlers)) {
    if (!metadata.has(id)) {
      metadata.set(id, {
        id,
        capability: 'custom',
        roles: ['admin'],
        destructive: false,
        description: 'Caller-supplied handler.'
      });
    }
  }

  // token -> confirmation record (issue #27 shape):
  //   { actionId, paramsDigest, actor, role, capability,
  //     createdAt, expiresAt, status: 'pending'|'consumed', consumedAt }
  // Pruned lazily on prepare(); consumed atomically on execute.
  const pendingConfirmations = new Map();

  // Issue #28 bookkeeping: writes skipped while no audit service is injected.
  let degradedWrites = 0;

  function auditStatus() {
    return { mode: audit ? 'ok' : 'unavailable', degradedWrites };
  }

  function isoTime(ms) {
    return new Date(ms).toISOString();
  }

  function pruneExpired(timestamp) {
    for (const [token, entry] of pendingConfirmations) {
      if (entry.expiresAt <= timestamp) pendingConfirmations.delete(token);
    }
  }

  // Issue #28: single choke point for audit writes. With the service wired, a
  // persistence failure is explicit and fail-closed (never silent). Without it,
  // security-sensitive callers have already refused via requireAuditForSensitive,
  // so any remaining skip belongs to a non-sensitive event and is counted so
  // auditStatus() surfaces the degraded state.
  function auditEvent(actionId, account, detail, ip) {
    if (!audit) {
      degradedWrites += 1;
      return null;
    }
    try {
      return audit.record({
        actor: account && account.username ? account.username : null,
        action: 'action.' + actionId,
        target: actionId,
        detail,
        ip: ip != null ? ip : null
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new ActionError('AUDIT_WRITE_FAILED',
        'Audit persistence failed for action ' + actionId + ': ' + reason, 503);
    }
  }

  // Fail-closed gate (issue #28): destructive actions are security-sensitive;
  // they must not run unless their outcomes can be recorded.
  function requireAuditForSensitive(meta) {
    if (meta.destructive && !audit) {
      throw new ActionError('AUDIT_UNAVAILABLE',
        'Audit service is not wired; destructive action ' + meta.id + ' fails closed.', 503);
    }
  }

  function requireRole(account, meta, ip) {
    const role = account ? account.role : null;
    if (!meta.roles.includes(role)) {
      auditEvent(meta.id, account, { outcome: 'denied', reason: 'PERMISSION_DENIED', role }, ip);
      throw new ActionError('PERMISSION_DENIED',
        'Account role "' + role + '" may not run action ' + meta.id + '.', 403);
    }
  }

  // Public metadata view: capabilities, allowed roles, destructive flag.
  // Never exposes handler functions, credentials or secrets.
  function list() {
    return [...metadata.values()].map((meta) => ({
      id: meta.id,
      capability: meta.capability,
      roles: [...meta.roles],
      destructive: meta.destructive,
      description: meta.description
    }));
  }

  function get(id) {
    const meta = metadata.get(id);
    return meta ? { ...meta, roles: [...meta.roles] } : null;
  }

  // Mint a one-time confirmation record for destructive actions. The record
  // binds the canonicalized parameter payload (as a digest — raw values are not
  // retained), the initiating account and its authorization context, plus
  // creation time and expiry. Non-destructive actions need no confirmation.
  function prepare(account, id, params = {}, options = {}) {
    const meta = metadata.get(id);
    if (!meta) {
      auditEvent(String(id), account, { outcome: 'denied', reason: 'NOT_FOUND' }, options.ip);
      throw new ActionError('NOT_FOUND', 'Unknown action: ' + id, 404);
    }
    requireRole(account, meta, options.ip);
    requireAuditForSensitive(meta);
    const paramsSummary = redactDetail(params);
    if (!meta.destructive) {
      // Event class "action requested" (issue #28), recorded before serving.
      auditEvent(id, account, {
        outcome: 'requested',
        actionId: id,
        capability: meta.capability,
        destructive: false,
        requiresConfirmation: false,
        paramsSummary
      }, options.ip);
      return { actionId: id, requiresConfirmation: false, token: null, paramsDigest: null, expiresAt: null };
    }
    const timestamp = now();
    pruneExpired(timestamp);
    const token = crypto.randomBytes(TOKEN_BYTES).toString('hex');
    const expiresAt = timestamp + confirmTtlMs;
    const digest = paramsDigest(params);
    pendingConfirmations.set(token, {
      actionId: id,
      paramsDigest: digest,
      actor: actorKey(account),
      role: account ? account.role : null,
      capability: meta.capability,
      createdAt: timestamp,
      expiresAt,
      status: 'pending',
      consumedAt: null
    });
    // Event class "confirmation required" (issue #28): the record was minted.
    // The token itself is never logged - only its binding digest and expiry.
    auditEvent(id, account, {
      outcome: 'confirmation_required',
      actionId: id,
      capability: meta.capability,
      destructive: true,
      requiresConfirmation: true,
      paramsDigest: digest,
      expiresAt: isoTime(expiresAt),
      paramsSummary
    }, options.ip);
    return {
      actionId: id,
      requiresConfirmation: true,
      token,
      paramsDigest: digest,
      expiresAt: isoTime(expiresAt)
    };
  }

  // Validates AND atomically consumes the confirmation record. Every check runs
  // synchronously before any await, so concurrent requests cannot both pass:
  // the first marks the record consumed and later arrivals see CONFIRMATION_USED.
  // Identity/payload/expiry refusals do NOT consume the record, so the legitimate
  // owner can still retry with their own untouched token.
  function verifyAndConsume(id, account, params, confirmToken, ip) {
    const timestamp = now();
    if (typeof confirmToken !== 'string' || confirmToken.length === 0) {
      auditEvent(id, account, { outcome: 'denied', reason: 'CONFIRMATION_REQUIRED' }, ip);
      throw new ActionError('CONFIRMATION_REQUIRED',
        'A fresh confirmation token is required for destructive action ' + id + '.', 409);
    }
    const entry = pendingConfirmations.get(confirmToken);
    if (!entry) {
      auditEvent(id, account, { outcome: 'denied', reason: 'CONFIRMATION_UNKNOWN' }, ip);
      throw new ActionError('CONFIRMATION_UNKNOWN',
        'Unknown confirmation token for ' + id + '; prepare again.', 409);
    }
    if (entry.status === 'consumed') {
      auditEvent(id, account, { outcome: 'denied', reason: 'CONFIRMATION_USED' }, ip);
      throw new ActionError('CONFIRMATION_USED',
        'Confirmation token for ' + id + ' was already used.', 409);
    }
    if (entry.actionId !== id) {
      auditEvent(id, account, { outcome: 'denied', reason: 'CONFIRMATION_MISMATCH' }, ip);
      throw new ActionError('CONFIRMATION_MISMATCH',
        'Confirmation token belongs to a different action.', 409);
    }
    if (entry.expiresAt <= timestamp) {
      auditEvent(id, account, { outcome: 'denied', reason: 'CONFIRMATION_EXPIRED' }, ip);
      throw new ActionError('CONFIRMATION_EXPIRED',
        'Confirmation token for ' + id + ' has expired; prepare again.', 409);
    }
    if (entry.actor !== actorKey(account) || entry.role !== (account ? account.role : null)) {
      auditEvent(id, account, { outcome: 'denied', reason: 'CONFIRMATION_ACTOR_MISMATCH' }, ip);
      throw new ActionError('CONFIRMATION_ACTOR_MISMATCH',
        'Confirmation token was issued to a different account.', 409);
    }
    if (entry.paramsDigest !== paramsDigest(params)) {
      auditEvent(id, account, { outcome: 'denied', reason: 'CONFIRMATION_PARAM_MISMATCH' }, ip);
      throw new ActionError('CONFIRMATION_PARAM_MISMATCH',
        'Parameters differ from those confirmed for ' + id + '; prepare again.', 409);
    }
    // Atomic single-use consumption: marked synchronously before the handler
    // runs, so replays/concurrent calls can never execute the action twice.
    entry.status = 'consumed';
    entry.consumedAt = timestamp;
    return entry;
  }

  // Runs the wired handler. Destructive actions must pass verifyAndConsume()
  // first; success and every refusal path is audited with a redacted summary.
  async function execute(account, id, params = {}, confirmToken = null, options = {}) {
    const meta = metadata.get(id);
    if (!meta) {
      auditEvent(String(id), account, { outcome: 'denied', reason: 'NOT_FOUND' }, options.ip);
      throw new ActionError('NOT_FOUND', 'Unknown action: ' + id, 404);
    }
    requireRole(account, meta, options.ip);
    requireAuditForSensitive(meta);

    let confirmation = null;
    if (meta.destructive) {
      confirmation = verifyAndConsume(id, account, params, confirmToken, options.ip);
    }

    const handler = handlers[id];
    if (typeof handler !== 'function') {
      auditEvent(id, account, { outcome: 'denied', reason: 'NO_HANDLER' }, options.ip);
      throw new ActionError('NO_HANDLER', 'No handler is wired for action ' + id + '.', 500);
    }

    // Redacted summary of the exact payload that ran; secret-looking values are
    // masked by the shared helper and never reach the audit log.
    const paramsSummary = redactDetail(params);

    try {
      const result = await handler(params, account);
      const detail = {
        outcome: 'ok',
        actionId: id,
        capability: meta.capability,
        destructive: meta.destructive,
        paramsSummary
      };
      if (confirmation) {
        detail.confirmationDigest = confirmation.paramsDigest;
        detail.confirmedAt = isoTime(confirmation.createdAt);
        detail.consumedAt = isoTime(confirmation.consumedAt);
      }
      auditEvent(id, account, detail, options.ip);
      return result;
    } catch (error) {
      auditEvent(id, account, {
        outcome: 'error',
        reason: error instanceof Error ? error.message : String(error),
        paramsSummary
      }, options.ip);
      throw error;
    }
  }

  return { list, get, prepare, execute, auditStatus };
}

module.exports = { createActionRegistry, ActionError, DECLARED_ACTIONS, DEFAULT_CONFIRM_TTL_MS };

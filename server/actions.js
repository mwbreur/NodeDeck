'use strict';

// Action registry for NodeDeck (issue #19). The registry declares action
// metadata (capability, allowed roles, destructive flag) but owns no dangerous
// capability itself: real behaviour is supplied by the caller as handlers
// (index.js wires things like trigger-probe / dry-run evaluation).
// Destructive actions require a single-use confirmation token minted by
// prepare() (crypto random hex, in-memory Map, ~120s TTL) and consumed by
// execute(). Role checks happen server-side here, and every successful
// execution AND every refusal is written to the audit log.

const crypto = require('node:crypto');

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

  // token -> { actionId, expiresAt } ; pruned lazily, consumed on execute.
  const pendingConfirmations = new Map();

  function isoTime(ms) {
    return new Date(ms).toISOString();
  }

  function pruneExpired(timestamp) {
    for (const [token, entry] of pendingConfirmations) {
      if (entry.expiresAt <= timestamp) pendingConfirmations.delete(token);
    }
  }

  function auditEvent(actionId, account, detail, ip) {
    if (!audit) return;
    audit.record({
      actor: account && account.username ? account.username : null,
      action: 'action.' + actionId,
      target: actionId,
      detail,
      ip: ip != null ? ip : null
    });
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

  // Mint a confirmation token for destructive actions. Non-destructive
  // actions return requiresConfirmation:false with no token.
  function prepare(account, id, params = {}, options = {}) {
    const meta = metadata.get(id);
    if (!meta) {
      auditEvent(String(id), account, { outcome: 'denied', reason: 'NOT_FOUND' }, options.ip);
      throw new ActionError('NOT_FOUND', 'Unknown action: ' + id, 404);
    }
    requireRole(account, meta, options.ip);
    if (!meta.destructive) {
      return { actionId: id, requiresConfirmation: false, token: null, expiresAt: null };
    }
    const timestamp = now();
    pruneExpired(timestamp);
    const token = crypto.randomBytes(TOKEN_BYTES).toString('hex');
    const expiresAt = timestamp + confirmTtlMs;
    // The token binds the exact params the operator confirmed, so the audit
    // trail can prove what was approved versus what later ran.
    pendingConfirmations.set(token, { actionId: id, expiresAt, params });
    return { actionId: id, requiresConfirmation: true, token, expiresAt: isoTime(expiresAt) };
  }

  // Runs the wired handler. Destructive actions consume their confirmation
  // token (single use). Success and every refusal path is audited.
  async function execute(account, id, params = {}, confirmToken = null, options = {}) {
    const meta = metadata.get(id);
    if (!meta) {
      auditEvent(String(id), account, { outcome: 'denied', reason: 'NOT_FOUND' }, options.ip);
      throw new ActionError('NOT_FOUND', 'Unknown action: ' + id, 404);
    }
    requireRole(account, meta, options.ip);

    if (meta.destructive) {
      const entry = typeof confirmToken === 'string' ? pendingConfirmations.get(confirmToken) : undefined;
      if (!entry || entry.actionId !== id) {
        auditEvent(id, account, { outcome: 'denied', reason: 'CONFIRMATION_REQUIRED' }, options.ip);
        throw new ActionError('CONFIRMATION_REQUIRED',
          'A fresh confirmation token is required for destructive action ' + id + '.', 409);
      }
      // Consume immediately: single use even if the handler later fails.
      pendingConfirmations.delete(confirmToken);
      if (entry.expiresAt <= now()) {
        auditEvent(id, account, { outcome: 'denied', reason: 'CONFIRMATION_EXPIRED' }, options.ip);
        throw new ActionError('CONFIRMATION_REQUIRED',
          'Confirmation token for ' + id + ' has expired; prepare again.', 409);
      }
    }

    const handler = handlers[id];
    if (typeof handler !== 'function') {
      auditEvent(id, account, { outcome: 'denied', reason: 'NO_HANDLER' }, options.ip);
      throw new ActionError('NO_HANDLER', 'No handler is wired for action ' + id + '.', 500);
    }

    try {
      const result = await handler(params, account);
      auditEvent(id, account, {
        outcome: 'ok',
        actionId: id,
        capability: meta.capability,
        destructive: meta.destructive
      }, options.ip);
      return result;
    } catch (error) {
      auditEvent(id, account, {
        outcome: 'error',
        reason: error instanceof Error ? error.message : String(error)
      }, options.ip);
      throw error;
    }
  }

  return { list, get, prepare, execute };
}

module.exports = { createActionRegistry, ActionError, DECLARED_ACTIONS, DEFAULT_CONFIRM_TTL_MS };

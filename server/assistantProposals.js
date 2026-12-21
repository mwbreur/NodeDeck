'use strict';

// Assistant proposal workflow for NodeDeck (issue #52).
//
// The assistant may suggest NEW monitoring services discovered on the network,
// but nothing is applied until a human confirms it. Safety constraints:
//  - preview() refuses any CIDR that is not fully contained by an existing
//    discovery allowlist entry (scan ranges are never broadened), and every
//    discovered host must sit inside both the requested CIDR and the allowlist.
//  - Proposed entries are deterministic: sanitized ids, inferred probeType
//    (80/443 -> http, 53 -> dns, else tcp), intervalMs bounded to
//    [10s, 1h] with a 60s default. Duplicates and invalid intervals are moved
//    to rejected[] with reasons instead of failing the whole preview.
//  - Every proposal entry is validated through the injected validator; invalid
//    entries never reach the diff. At most MAX_PROPOSALS proposals per preview.
//  - proposalHash is a SHA-256 digest of the canonically key-sorted payload,
//    so equivalent payloads digest identically regardless of key order.
//  - approve() mints a one-time confirmation token (mirroring server/actions.js:
//    randomBytes hex, pending map, TTL, lazy pruning) bound to {proposalHash,
//    actor}; re-approving the same pair invalidates the previous token.
//  - apply() verifies the token (exists, unexpired, hash AND actor match),
//    consumes it atomically, RE-validates every proposed service, persists via
//    the injected persister and rolls back to the prior snapshot on failure.
//    Confirmation tokens are never logged; audits carry bindings only.
//
// Injected persister contract: persistServices(entries) replaces the full
// service configuration and returns the snapshot that was persisted BEFORE the
// call. A persister that fails mid-write may attach the pre-write snapshot to
// the thrown error (error.previousSnapshot) so the workflow can roll back;
// otherwise the last snapshot captured from a successful call is reused.
//
// Injected validator contract: validateServiceConfig(entry) validates ONE
// proposed service entry and returns its normalized form (or throws). Callers
// wiring server/services.js should wrap it per entry, e.g.
//   (entry) => validateServices([entry])[0]

const crypto = require('node:crypto');
const { parseCidr, cidrContains, parseIpv4 } = require('./discovery');

const DEFAULT_INTERVAL_MS = 60_000;
const MIN_INTERVAL_MS = 10_000;
const MAX_INTERVAL_MS = 3_600_000;
const CONFIRM_TTL_MS = 300_000; // 300 seconds
const TOKEN_BYTES = 32;
const MAX_PROPOSALS = 25;

class AssistantProposalError extends Error {
  constructor(code, message, status = 500) {
    super(message);
    this.name = 'AssistantProposalError';
    this.code = code;
    this.status = status;
  }
}

// Canonical JSON form (same discipline as server/actions.js): object keys sorted,
// undefined members dropped, arrays keep order. Equivalent payloads digest
// identically regardless of key insertion order.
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

function digest(value) {
  return crypto.createHash('sha256')
    .update(JSON.stringify(canonicalize(value)))
    .digest('hex');
}

function isoTime(ms) {
  return new Date(ms).toISOString();
}

// Probe type inferred from the open ports of a discovered host.
function inferProbeType(ports) {
  if (ports.includes(443) || ports.includes(80)) return 'http';
  if (ports.includes(53)) return 'dns';
  return 'tcp';
}

// Deterministic primary port: 443 > 80 > 53, otherwise the lowest open port.
function primaryPort(ports) {
  for (const candidate of [443, 80, 53]) {
    if (ports.includes(candidate)) return candidate;
  }
  return Math.min(...ports);
}

// Sanitized deterministic slug for a discovered host, e.g. 192.168.1.5 -> disc-192-168-1-5.
function serviceIdForIp(ip) {
  return 'disc-' + ip.split('.').join('-');
}

// True when every address of `range` falls inside allowlist entry `entry`.
function subnetContained(range, entry) {
  return entry.prefix <= range.prefix && (((range.network & entry.mask) >>> 0) === entry.network);
}

function createAssistantProposals(deps) {
  const {
    discovery,
    validateServiceConfig,
    persistServices,
    audit = null,
    randomBytes = crypto.randomBytes,
    now = () => Date.now()
  } = deps;

  if (!discovery || typeof discovery.allowlist !== 'function') {
    throw new AssistantProposalError('INVALID_DEPENDENCIES', 'discovery with allowlist() is required.', 500);
  }
  if (typeof validateServiceConfig !== 'function') {
    throw new AssistantProposalError('INVALID_DEPENDENCIES', 'validateServiceConfig is required.', 500);
  }
  if (typeof persistServices !== 'function') {
    throw new AssistantProposalError('INVALID_DEPENDENCIES', 'persistServices is required.', 500);
  }

  // proposalHash -> { cidr, diff, warnings, rejected, createdAt }
  const proposals = new Map();
  // token -> { proposalHash, actor, createdAt, expiresAt, status, consumedAt }
  const pendingTokens = new Map();
  // Last snapshot returned by a successful persistServices call, used for rollback.
  let lastKnownPrevious = null;

  function fail(code, message, status) {
    return new AssistantProposalError(code, message, status);
  }

  function emit(action, actor, detail) {
    if (!audit) return null;
    return audit.record({
      actor: actor != null ? actor : null,
      action,
      target: detail.proposalHash != null ? detail.proposalHash : null,
      detail
    });
  }

  function pruneExpired(timestamp) {
    for (const [token, entry] of pendingTokens) {
      if (entry.expiresAt <= timestamp) pendingTokens.delete(token);
    }
  }

  // Build a deterministic preview of proposed service additions from discovery
  // results. Nothing is persisted here; the proposal is identified by its
  // canonical digest so approval binds the exact payload.
  function preview(input = {}) {
    const { cidr, found } = input;
    if (typeof cidr !== 'string' || cidr.trim().length === 0) {
      throw fail('INVALID_INPUT', 'cidr must be a non-empty string.', 400);
    }
    if (!Array.isArray(found)) {
      throw fail('INVALID_INPUT', 'found must be an array of discovered hosts.', 400);
    }
    const entries = discovery.allowlist();
    if (!Array.isArray(entries) || entries.length === 0) {
      throw fail('OUT_OF_ALLOWLIST',
        'Discovery allowlist is empty; proposals cannot broaden scan ranges.', 403);
    }
    let range;
    try {
      range = parseCidr(cidr);
    } catch (error) {
      throw fail('INVALID_CIDR', error instanceof Error ? error.message : String(error), 400);
    }
    // The requested range must sit entirely inside an allowlist entry.
    if (!entries.some((entry) => subnetContained(range, entry))) {
      emit('proposal_failed', null, {
        outcome: 'rejected', reason: 'OUT_OF_ALLOWLIST', cidr: range.cidr
      });
      throw fail('OUT_OF_ALLOWLIST',
        'CIDR ' + range.cidr + ' is outside NODEDECK_DISCOVERY_ALLOWLIST; scan ranges are never broadened.', 403);
    }

    const diff = [];
    const rejected = [];
    const warnings = [];
    const seenIds = new Set();
    const seenTargets = new Set();

    for (const host of found) {
      if (!host || typeof host !== 'object') {
        rejected.push({ source: host === undefined ? null : host, reason: 'malformed host entry' });
        continue;
      }
      const ip = typeof host.ip === 'string' ? host.ip.trim() : '';
      if (parseIpv4(ip) == null) {
        rejected.push({ source: { ip: host.ip }, reason: 'invalid IPv4 address' });
        continue;
      }
      // Defense in depth: every discovered host must sit inside the requested
      // CIDR AND inside the allowlist, otherwise refuse the whole preview.
      if (!cidrContains(ip, range) || !entries.some((entry) => cidrContains(ip, entry))) {
        emit('proposal_failed', null, {
          outcome: 'rejected', reason: 'OUT_OF_ALLOWLIST', cidr: range.cidr, host: ip
        });
        throw fail('OUT_OF_ALLOWLIST',
          'Discovered host ' + ip + ' is outside the requested CIDR or allowlist.', 403);
      }
      const ports = Array.isArray(host.ports)
        ? host.ports.filter((port) => Number.isInteger(port) && port >= 1 && port <= 65535)
        : [];
      if (ports.length === 0) {
        warnings.push('Host ' + ip + ' has no usable open ports; skipped.');
        continue;
      }

      let intervalMs = DEFAULT_INTERVAL_MS;
      if (host.intervalMs !== undefined && host.intervalMs !== null) {
        const parsed = Number(host.intervalMs);
        if (!Number.isFinite(parsed)) {
          rejected.push({ source: { ip }, reason: 'invalid intervalMs: ' + String(host.intervalMs) });
          continue;
        }
        if (parsed < MIN_INTERVAL_MS || parsed > MAX_INTERVAL_MS) {
          warnings.push('intervalMs for ' + ip + ' clamped into [' + MIN_INTERVAL_MS + ', ' + MAX_INTERVAL_MS + '].');
          intervalMs = Math.max(MIN_INTERVAL_MS, Math.min(MAX_INTERVAL_MS, parsed));
        } else {
          intervalMs = parsed;
        }
      }

      const id = serviceIdForIp(ip);
      if (seenIds.has(id)) {
        rejected.push({ source: { ip }, reason: 'duplicate service id: ' + id });
        continue;
      }
      const probeType = inferProbeType(ports);
      const port = primaryPort(ports);
      const url = (port === 443 ? 'https' : 'http') + '://' + ip + ':' + port;
      if (seenTargets.has(url)) {
        rejected.push({ source: { ip }, reason: 'duplicate target url: ' + url });
        continue;
      }

      const entry = { id, name: ip, url, intervalMs, tags: ['discovered'], probeType };
      let validated;
      try {
        validated = validateServiceConfig(entry);
      } catch (error) {
        rejected.push({ entry, reason: error instanceof Error ? error.message : String(error) });
        continue;
      }
      seenIds.add(id);
      seenTargets.add(url);
      diff.push({ op: 'add', service: { ...validated, tags: ['discovered'], probeType } });
    }

    if (diff.length > MAX_PROPOSALS) {
      throw fail('PROPOSAL_LIMIT',
        'Proposal contains ' + diff.length + ' services; the cap is ' + MAX_PROPOSALS + '.', 400);
    }

    const proposalHash = digest({ cidr: range.cidr, diff, warnings, rejected });
    proposals.set(proposalHash, {
      cidr: range.cidr, diff, warnings, rejected, createdAt: now()
    });
    emit('proposal_previewed', null, {
      outcome: 'previewed',
      proposalHash,
      cidr: range.cidr,
      proposed: diff.length,
      rejected: rejected.length,
      warnings: warnings.length
    });
    return { proposalHash, diff, warnings, rejected };
  }

  // Mint a one-time confirmation token bound to {proposalHash, actor}. The
  // previous token for the same pair is invalidated, so only the newest
  // confirmation can ever be applied. Tokens are never logged.
  function approve(input = {}) {
    const { proposalHash, actor } = input;
    if (typeof proposalHash !== 'string' || !/^[0-9a-f]{64}$/.test(proposalHash)) {
      throw fail('INVALID_INPUT', 'proposalHash must be a 64-character hex digest.', 400);
    }
    if (typeof actor !== 'string' || actor.trim().length === 0) {
      throw fail('INVALID_INPUT', 'actor must be a non-empty string.', 400);
    }
    if (!proposals.has(proposalHash)) {
      throw fail('UNKNOWN_PROPOSAL', 'Unknown proposal: ' + proposalHash + '.', 404);
    }
    const timestamp = now();
    pruneExpired(timestamp);
    for (const [token, entry] of pendingTokens) {
      if (entry.proposalHash === proposalHash && entry.actor === actor) {
        pendingTokens.delete(token);
      }
    }
    const token = randomBytes(TOKEN_BYTES).toString('hex');
    const expiresAt = timestamp + CONFIRM_TTL_MS;
    pendingTokens.set(token, {
      proposalHash,
      actor,
      createdAt: timestamp,
      expiresAt,
      status: 'pending',
      consumedAt: null
    });
    emit('confirmation_minted', actor, {
      outcome: 'confirmation_minted',
      proposalHash,
      actor,
      expiresAt: isoTime(expiresAt)
    });
    return { token, expiresAt: isoTime(expiresAt) };
  }

  // Verifies AND atomically consumes the confirmation record, re-validates the
  // proposed services, then persists them. A mid-write failure restores the
  // prior snapshot through the injected persister (rollback) before reporting
  // APPLY_FAILED.
  // Issue #78: applying writes service configuration, so the HTTP layer gates
  // approve/apply to admins. Defense in depth: when a caller supplies `role`,
  // non-admin callers are rejected here too (the API route passes account.role).
  async function apply(input = {}) {
    const { proposalHash, confirmToken, actor, role } = input;
    if (typeof proposalHash !== 'string' || !/^[0-9a-f]{64}$/.test(proposalHash)) {
      throw fail('INVALID_INPUT', 'proposalHash must be a 64-character hex digest.', 400);
    }
    if (typeof actor !== 'string' || actor.trim().length === 0) {
      throw fail('INVALID_INPUT', 'actor must be a non-empty string.', 400);
    }
    if (role !== undefined && role !== 'admin') {
      emit('proposal_failed', actor, {
        outcome: 'rejected', reason: 'ADMIN_REQUIRED', proposalHash, actor
      });
      throw fail('ADMIN_REQUIRED', 'Proposal apply requires the admin role.', 403);
    }

    const reject = (reason, message) => {
      emit('proposal_failed', actor, {
        outcome: 'rejected', reason, proposalHash, actor
      });
      throw fail('CONFIRMATION_REJECTED', message, 409);
    };

    if (typeof confirmToken !== 'string' || confirmToken.length === 0) {
      reject('CONFIRMATION_REQUIRED', 'A fresh confirmation token is required; approve first.');
    }
    const timestamp = now();
    const entry = pendingTokens.get(confirmToken);
    if (!entry) reject('CONFIRMATION_UNKNOWN', 'Unknown confirmation token; approve again.');
    if (entry.status === 'consumed') reject('CONFIRMATION_USED', 'Confirmation token was already used.');
    if (entry.expiresAt <= timestamp) reject('CONFIRMATION_EXPIRED', 'Confirmation token has expired; approve again.');
    if (entry.proposalHash !== proposalHash) reject('CONFIRMATION_HASH_MISMATCH', 'Confirmation token belongs to a different proposal.');
    if (entry.actor !== actor) reject('CONFIRMATION_ACTOR_MISMATCH', 'Confirmation token was issued to a different actor.');

    const proposal = proposals.get(proposalHash);
    if (!proposal) reject('UNKNOWN_PROPOSAL', 'Unknown proposal; preview again.');
    const recomputed = digest({
      cidr: proposal.cidr, diff: proposal.diff, warnings: proposal.warnings, rejected: proposal.rejected
    });
    if (recomputed !== proposalHash) {
      reject('PROPOSAL_TAMPERED', 'Proposal content changed since approval; preview again.');
    }

    // Atomic single-use consumption, synchronous before any await.
    entry.status = 'consumed';
    entry.consumedAt = timestamp;

    // Re-validate every proposed service at apply time.
    const services = [];
    for (const item of proposal.diff) {
      try {
        services.push(validateServiceConfig(item.service));
      } catch (error) {
        emit('proposal_failed', actor, {
          outcome: 'failed', reason: 'REVALIDATION_FAILED', proposalHash, actor,
          detail: error instanceof Error ? error.message : String(error)
        });
        throw fail('APPLY_FAILED',
          'Re-validation failed for the confirmed proposal: ' +
          (error instanceof Error ? error.message : String(error)), 500);
      }
    }

    // Persist atomically; roll back to the prior snapshot if the write fails.
    try {
      const result = await persistServices(services);
      if (Array.isArray(result)) {
        lastKnownPrevious = result;
      }
    } catch (error) {
      const snapshot = Array.isArray(error && error.previousSnapshot)
        ? error.previousSnapshot
        : lastKnownPrevious;
      let rolledBack = false;
      if (Array.isArray(snapshot)) {
        try {
          await persistServices(snapshot);
          rolledBack = true;
        } catch {
          /* rollback itself failed; surfaced in the audit detail below */
        }
      }
      emit('proposal_failed', actor, {
        outcome: 'failed',
        reason: 'APPLY_FAILED',
        proposalHash,
        actor,
        rolledBack,
        detail: error instanceof Error ? error.message : String(error)
      });
      throw fail('APPLY_FAILED',
        'Apply failed' + (rolledBack ? '; previous configuration was restored.' : '.') +
        ' ' + (error instanceof Error ? error.message : String(error)), 500);
    }

    emit('proposal_applied', actor, {
      outcome: 'applied',
      proposalHash,
      actor,
      added: services.length
    });
    return { applied: true, added: services.length, proposalHash };
  }

  return { preview, approve, apply };
}

module.exports = {
  createAssistantProposals,
  AssistantProposalError,
  inferProbeType,
  canonicalize,
  DEFAULT_INTERVAL_MS,
  MIN_INTERVAL_MS,
  MAX_INTERVAL_MS,
  CONFIRM_TTL_MS,
  TOKEN_BYTES,
  MAX_PROPOSALS
};
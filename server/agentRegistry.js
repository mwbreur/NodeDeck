'use strict';

// Issue #95: NodeDeck Remote Agent — controller side of the poll-based
// protocol. Agents initiate outbound authenticated polls (no inbound
// listener); enrollment hands out a token ONCE and only its SHA-256 hash is
// stored. Controller approval gates every privileged action, capabilities are
// explicitly granted from a fixed allowlist (no shell, no Docker socket),
// jobs form a bounded queue with deadlines claimed exactly once, and revoked
// or version-incompatible agents fail closed.

const crypto = require('crypto');

const AGENT_PROTOCOL_VERSION = 1;
const CAPABILITY_ALLOWLIST = ['probe', 'metrics', 'discovery'];
const MAX_QUEUE_PER_AGENT = 50;
const MAX_JOB_PAYLOAD_BYTES = 4096;
const MAX_RESULT_BYTES = 2048;
const ONLINE_WINDOW_MS = 90 * 1000;
const NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

class AgentError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.name = 'AgentError';
  }
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function createAgentRegistry({ db, audit, approvedCidrs = [] }) {
  const emitAudit = typeof audit === 'function' ? audit : () => {};

  const selectByName = db.prepare('SELECT * FROM remote_agents WHERE name = ?');
  const selectByHash = db.prepare('SELECT * FROM remote_agents WHERE token_hash = ?');
  const insertAgent = db.prepare(
    'INSERT INTO remote_agents (name, token_hash, status, capabilities, protocol_version, created_at) ' +
    'VALUES (?, ?, \'pending\', \'[]\', ?, ?)'
  );
  const reEnroll = db.prepare(
    'UPDATE remote_agents SET token_hash = ?, status = \'pending\', capabilities = \'[]\', ' +
    'protocol_version = ?, approved_at = NULL, revoked_at = NULL, last_seen_at = NULL WHERE name = ?'
  );
  const approveStmt = db.prepare(
    'UPDATE remote_agents SET status = \'approved\', approved_at = ? WHERE name = ? AND status = \'pending\''
  );
  const revokeStmt = db.prepare(
    'UPDATE remote_agents SET status = \'revoked\', revoked_at = ? WHERE name = ?'
  );
  const grantStmt = db.prepare('UPDATE remote_agents SET capabilities = ? WHERE name = ?');
  const touchSeen = db.prepare('UPDATE remote_agents SET last_seen_at = ? WHERE id = ?');
  const listAll = db.prepare('SELECT * FROM remote_agents ORDER BY name');

  const insertJob = db.prepare(
    'INSERT INTO agent_jobs (agent_id, kind, payload, expires_at, created_at) VALUES (?, ?, ?, ?, ?)'
  );
  const queuedFor = db.prepare(
    'SELECT id, kind, payload, expires_at FROM agent_jobs WHERE agent_id = ? AND status = \'queued\' ORDER BY id'
  );
  const claimJob = db.prepare(
    'UPDATE agent_jobs SET status = \'claimed\', nonce = ?, issued_at = ? ' +
    'WHERE id = ? AND status = \'queued\''
  );
  const expireJob = db.prepare(
    'UPDATE agent_jobs SET status = \'expired\' WHERE id = ? AND status = \'queued\''
  );
  const countQueued = db.prepare(
    'SELECT COUNT(*) AS n FROM agent_jobs WHERE agent_id = ? AND status = \'queued\''
  );
  const selectJob = db.prepare('SELECT * FROM agent_jobs WHERE id = ?');
  const finishJob = db.prepare(
    'UPDATE agent_jobs SET status = ?, finished_at = ?, result = ? WHERE id = ? AND status = \'claimed\''
  );

  function newToken() {
    return crypto.randomBytes(24).toString('hex');
  }

  function capsOf(row) {
    try {
      const parsed = JSON.parse(row.capabilities);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function enroll(name) {
    const clean = String(name || '').trim();
    if (!NAME_RE.test(clean)) {
      throw new AgentError('INVALID_NAME', 'Agent name must be 1-64 chars of [A-Za-z0-9_-]');
    }
    const existing = selectByName.get(clean);
    if (existing && existing.status === 'revoked') {
      // Re-enrolment of a revoked agent: fresh token, back to pending, grants reset.
      const token = newToken();
      reEnroll.run(hashToken(token), AGENT_PROTOCOL_VERSION, clean);
      emitAudit('agent.reenroll', clean, {});
      return { name: clean, token, status: 'pending', protocolVersion: AGENT_PROTOCOL_VERSION };
    }
    if (existing) {
      throw new AgentError('ALREADY_ENROLLED', `Agent "${clean}" is already ${existing.status}`);
    }
    const token = newToken();
    insertAgent.run(clean, hashToken(token), AGENT_PROTOCOL_VERSION, new Date().toISOString());
    emitAudit('agent.enroll', clean, {});
    return { name: clean, token, status: 'pending', protocolVersion: AGENT_PROTOCOL_VERSION };
  }

  function approve(name) {
    const row = selectByName.get(String(name || '').trim());
    if (!row) throw new AgentError('UNKNOWN_AGENT', 'Unknown agent');
    if (row.status === 'revoked') {
      throw new AgentError('REVOKED_REENROLL_REQUIRED', 'Revoked agents must re-enroll before approval');
    }
    if (row.status === 'approved') return { ok: true, name: row.name, status: 'approved' };
    approveStmt.run(new Date().toISOString(), row.name);
    emitAudit('agent.approve', row.name, {});
    return { ok: true, name: row.name, status: 'approved' };
  }

  function revoke(name) {
    const row = selectByName.get(String(name || '').trim());
    if (!row) throw new AgentError('UNKNOWN_AGENT', 'Unknown agent');
    revokeStmt.run(new Date().toISOString(), row.name);
    emitAudit('agent.revoke', row.name, {});
    return { ok: true, name: row.name, status: 'revoked' };
  }

  function grantCapabilities(name, caps) {
    const row = selectByName.get(String(name || '').trim());
    if (!row) throw new AgentError('UNKNOWN_AGENT', 'Unknown agent');
    if (!Array.isArray(caps)) {
      throw new AgentError('INVALID_CAPABILITIES', 'Capabilities must be an array');
    }
    const clean = [];
    for (const cap of caps) {
      if (typeof cap !== 'string' || !CAPABILITY_ALLOWLIST.includes(cap)) {
        throw new AgentError('INVALID_CAPABILITY', `Capability "${cap}" is not in the allowlist`);
      }
      if (!clean.includes(cap)) clean.push(cap);
    }
    if (clean.includes('discovery') && approvedCidrs.length === 0) {
      // Fail closed: discovery needs a controller-approved CIDR allowlist
      // (NODEDECK_AGENT_DISCOVERY_CIDRS) before it can be granted.
      throw new AgentError('DISCOVERY_NOT_APPROVED', 'Discovery requires a controller-approved CIDR allowlist');
    }
    grantStmt.run(JSON.stringify(clean), row.name);
    emitAudit('agent.grant', row.name, { capabilities: clean });
    return { ok: true, name: row.name, capabilities: clean };
  }

  function list() {
    const now = Date.now();
    return listAll.all().map((row) => ({
      name: row.name,
      status: row.status,
      online: row.last_seen_at != null && now - Date.parse(row.last_seen_at) <= ONLINE_WINDOW_MS,
      capabilities: capsOf(row),
      protocolVersion: row.protocol_version,
      lastSeenAt: row.last_seen_at
    }));
  }

  function enqueue(agentName, kind, payload, { ttlMs = 60 * 1000 } = {}) {
    const row = selectByName.get(String(agentName || '').trim());
    if (!row) throw new AgentError('UNKNOWN_AGENT', 'Unknown agent');
    if (row.status !== 'approved') {
      throw new AgentError('NOT_APPROVED', 'Agent must be approved before jobs are queued');
    }
    if (typeof kind !== 'string' || !CAPABILITY_ALLOWLIST.includes(kind)) {
      throw new AgentError('INVALID_CAPABILITY', `Job kind "${kind}" is not a known capability`);
    }
    if (!capsOf(row).includes(kind)) {
      // Least privilege: a job's kind must match an explicitly granted capability.
      throw new AgentError('CAPABILITY_NOT_GRANTED', `Agent lacks the "${kind}" capability grant`);
    }
    const body = typeof payload === 'string' ? payload : JSON.stringify(payload == null ? {} : payload);
    if (Buffer.byteLength(body, 'utf8') > MAX_JOB_PAYLOAD_BYTES) {
      throw new AgentError('PAYLOAD_TOO_LARGE', `Job payload exceeds ${MAX_JOB_PAYLOAD_BYTES} bytes`);
    }
    if (countQueued.get(row.id).n >= MAX_QUEUE_PER_AGENT) {
      throw new AgentError('QUEUE_FULL', `Agent queue is capped at ${MAX_QUEUE_PER_AGENT} jobs`);
    }
    const now = Date.now();
    insertJob.run(row.id, kind, body, new Date(now + ttlMs).toISOString(), new Date(now).toISOString());
    emitAudit('agent.enqueue', row.name, { kind });
    return { ok: true, agent: row.name, kind };
  }

  function authenticate(token) {
    const raw = String(token || '');
    if (!raw) throw new AgentError('UNKNOWN_TOKEN', 'Agent token is required');
    const row = selectByHash.get(hashToken(raw));
    if (!row) throw new AgentError('UNKNOWN_TOKEN', 'Unknown agent token');
    if (row.status === 'revoked') {
      throw new AgentError('REVOKED', 'Agent credential has been revoked');
    }
    if (row.status === 'pending') {
      throw new AgentError('NOT_APPROVED', 'Agent awaits controller approval');
    }
    return row;
  }

  function poll(token, body) {
    const row = authenticate(token);
    const version = body && body.protocolVersion != null ? Number(body.protocolVersion) : NaN;
    if (version !== AGENT_PROTOCOL_VERSION) {
      // Fail closed on incompatible protocol versions (agent upgrade safety).
      throw new AgentError('PROTOCOL_INCOMPATIBLE',
        `Agent speaks protocol ${body && body.protocolVersion}; controller requires ${AGENT_PROTOCOL_VERSION}`);
    }
    const now = Date.now();
    touchSeen.run(new Date(now).toISOString(), row.id);

    const jobs = [];
    for (const job of queuedFor.all(row.id)) {
      if (Date.parse(job.expires_at) <= now) {
        expireJob.run(job.id); // deadline passed: never deliver stale work
        continue;
      }
      const nonce = crypto.randomBytes(12).toString('hex');
      const issuedAt = new Date(now).toISOString();
      const changed = claimJob.run(nonce, issuedAt, job.id).changes;
      if (changed === 1) { // claimed exactly once — replay protection
        let payload = job.payload;
        try { payload = JSON.parse(job.payload); } catch { /* keep the raw string */ }
        jobs.push({ jobId: job.id, kind: job.kind, payload, issuedAt, expiresAt: job.expires_at, nonce });
      }
    }
    return {
      agentName: row.name,
      agent: { name: row.name, capabilities: capsOf(row), protocolVersion: row.protocol_version },
      serverTime: new Date(now).toISOString(),
      protocolVersion: AGENT_PROTOCOL_VERSION,
      jobs
    };
  }

  function report(token, body) {
    const row = authenticate(token);
    const jobId = body && body.jobId != null ? Number(body.jobId) : NaN;
    if (!Number.isFinite(jobId)) throw new AgentError('INVALID_JOB', 'jobId is required');
    const job = selectJob.get(jobId);
    if (!job || job.agent_id !== row.id) {
      throw new AgentError('JOB_NOT_OWNED', 'Unknown job for this agent');
    }
    const outcome = body.status === 'failed' ? 'failed' : 'done';
    let result = body.result == null ? '' : String(body.result);
    if (Buffer.byteLength(result, 'utf8') > MAX_RESULT_BYTES) {
      result = result.slice(0, MAX_RESULT_BYTES);
    }
    const changed = finishJob.run(outcome, new Date().toISOString(), result, jobId).changes;
    if (changed === 0) {
      // Second report for the same job: replay/state violation, fail closed.
      throw new AgentError('JOB_REPLAY', `Job ${jobId} is already ${job.status}`);
    }
    emitAudit('agent.report', row.name, { jobId, status: outcome });
    return { ok: true, jobId, status: outcome, agentName: row.name };
  }

  return {
    AGENT_PROTOCOL_VERSION,
    CAPABILITY_ALLOWLIST,
    MAX_QUEUE_PER_AGENT,
    enroll,
    approve,
    revoke,
    grantCapabilities,
    list,
    enqueue,
    poll,
    report
  };
}

module.exports = { createAgentRegistry, AgentError, AGENT_PROTOCOL_VERSION, CAPABILITY_ALLOWLIST };
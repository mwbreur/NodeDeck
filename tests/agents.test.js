import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, runMigrations, MIGRATIONS, getSchemaVersion } from '../server/db';
import { createAgentRegistry, AgentError, AGENT_PROTOCOL_VERSION } from '../server/agentRegistry';

// Issue #95 regression: the full agent lifecycle — enrolled, approved, used,
// revoked and re-enrolled — plus fail-closed gating on revoked credentials,
// protocol mismatch, capability allowlists, bounded queues, deadlines and
// replay protection. Secrets are never persisted or audited in plaintext.

let dir;
let db;
let registry;
let audits;

function makeRegistry(opts = {}) {
  audits = [];
  return createAgentRegistry({
    db,
    audit: (action, target, detail) => audits.push({ action, target, detail }),
    approvedCidrs: opts.approvedCidrs || []
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nd-agents-'));
  db = openDatabase(dir);
  runMigrations(db, MIGRATIONS);
  registry = makeRegistry();
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const POLL_BODY = { protocolVersion: AGENT_PROTOCOL_VERSION };

function enrolledApproved(name, caps) {
  const { token } = registry.enroll(name);
  registry.approve(name);
  if (caps) registry.grantCapabilities(name, caps);
  return token;
}

describe('migration v12', () => {
  it('schema version is 13 and both agent tables exist', () => {
    expect(getSchemaVersion(db)).toBe(13);
    for (const table of ['remote_agents', 'agent_jobs']) {
      const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table);
      expect(row, `missing table ${table}`).toBeTruthy();
    }
  });
});

describe('enrolment lifecycle', () => {
  it('enrol returns the token once and stores only its hash', () => {
    const res = registry.enroll('iot-probe');
    expect(res.status).toBe('pending');
    expect(res.protocolVersion).toBe(AGENT_PROTOCOL_VERSION);
    const row = db.prepare('SELECT token_hash FROM remote_agents WHERE name = ?').get(res.name);
    expect(row.token_hash).not.toBe(res.token);
  });

  it('rejects invalid names', () => {
    expect(() => registry.enroll('has space')).toThrow(AgentError);
    expect(() => registry.enroll('')).toThrow(/name/i);
  });

  it('duplicate enrol fails; a revoked agent re-enrolls with a fresh token', () => {
    const first = registry.enroll('site-1');
    expect(() => registry.enroll('site-1')).toThrow(/already/);
    registry.approve('site-1');
    registry.revoke('site-1');

    const again = registry.enroll('site-1');
    expect(again.token).not.toBe(first.token);
    expect(registry.approve('site-1').status).toBe('approved');

    // Fail closed: the OLD token no longer authenticates (hash was replaced).
    let err;
    try { registry.poll(first.token, POLL_BODY); } catch (e) { err = e; }
    expect(err.code).toBe('UNKNOWN_TOKEN');
  });
});

describe('poll gating (fail closed)', () => {
  it('a pending agent cannot poll', () => {
    const { token } = registry.enroll(' waiting ');
    let err;
    try { registry.poll(token.trim(), POLL_BODY); } catch (e) { err = e; }
    expect(err.code).toBe('NOT_APPROVED');
  });

  it('an unknown or empty token fails', () => {
    expect(() => registry.poll('nope', POLL_BODY)).toThrow(/Unknown agent token/);
    expect(() => registry.poll('', POLL_BODY)).toThrow(AgentError);
  });

  it('protocol mismatch fails closed', () => {
    const token = enrolledApproved('gate', ['probe']);
    let err;
    try { registry.poll(token, { protocolVersion: AGENT_PROTOCOL_VERSION + 1 }); } catch (e) { err = e; }
    expect(err.code).toBe('PROTOCOL_INCOMPATIBLE');
  });

  it('an approved poll reports identity, grants and server time; last_seen recorded', () => {
    const token = enrolledApproved('gate', ['probe', 'metrics']);
    const res = registry.poll(token, POLL_BODY);
    expect(res.agentName).toBe('gate');
    expect(res.agent.capabilities).toEqual(['probe', 'metrics']);
    expect(res.serverTime).toBeTruthy();
    expect(registry.list()[0]).toMatchObject({ name: 'gate', status: 'approved', online: true });
  });

  it('revocation blocks polls immediately', () => {
    const token = enrolledApproved('gone', ['probe']);
    registry.revoke('gone');
    let err;
    try { registry.poll(token, POLL_BODY); } catch (e) { err = e; }
    expect(err.code).toBe('REVOKED');
  });
});

describe('capability grants', () => {
  it('the allowlist rejects shell/docker-style capabilities', () => {
    const { token } = registry.enroll('caps');
    registry.approve('caps');
    expect(() => registry.grantCapabilities('caps', ['shell'])).toThrow(/allowlist/);
    expect(() => registry.grantCapabilities('caps', 'probe')).toThrow(AgentError);
    expect(registry.grantCapabilities('caps', ['probe', 'probe']).capabilities).toEqual(['probe']);
    void token;
  });

  it('discovery requires a controller-approved CIDR allowlist', () => {
    registry.enroll('scanner');
    registry.approve('scanner');
    expect(() => registry.grantCapabilities('scanner', ['discovery'])).toThrow(/CIDR/);
    const withCidrs = makeRegistry({ approvedCidrs: ['10.0.0.0/8'] });
    withCidrs.grantCapabilities('scanner', ['discovery']);
    expect(withCidrs.list()[0].capabilities).toContain('discovery');
  });
});

describe('jobs: grants, bounded queue, deadlines, replay protection', () => {
  it('enqueue needs approval and a matching capability grant', () => {
    const { token } = registry.enroll('jobs-1');
    expect(() => registry.enqueue('jobs-1', 'probe', {})).toThrow(/approved/);
    registry.approve('jobs-1');
    expect(() => registry.enqueue('jobs-1', 'metrics', {})).toThrow(/capability grant/);
    registry.grantCapabilities('jobs-1', ['probe']);
    expect(registry.enqueue('jobs-1', 'probe', { target: '10.0.0.5' }).ok).toBe(true);
    void token;
  });

  it('poll claims each job exactly once; a second poll gets nothing', () => {
    const token = enrolledApproved('jobs-2', ['probe']);
    registry.enqueue('jobs-2', 'probe', { target: '10.0.0.6' });
    const first = registry.poll(token, POLL_BODY);
    expect(first.jobs).toHaveLength(1);
    const job = first.jobs[0];
    expect(job.kind).toBe('probe');
    expect(job.nonce).toMatch(/^[0-9a-f]{24}$/);
    expect(job.issuedAt).toBeTruthy();
    expect(registry.poll(token, POLL_BODY).jobs).toHaveLength(0); // claimed — not re-delivered
  });

  it('report closes a claimed job; a re-report is a replay violation', () => {
    const token = enrolledApproved('jobs-3', ['probe']);
    registry.enqueue('jobs-3', 'probe', {});
    const { jobId } = registry.poll(token, POLL_BODY).jobs[0];
    expect(registry.report(token, { jobId, status: 'done', result: 'up' }).status).toBe('done');
    let err;
    try { registry.report(token, { jobId, status: 'done' }); } catch (e) { err = e; }
    expect(err.code).toBe('JOB_REPLAY');
  });

  it('a job for another agent is never reportable', () => {
    const a = enrolledApproved('agent-a', ['probe']);
    const b = enrolledApproved('agent-b', ['probe']);
    registry.enqueue('agent-a', 'probe', {});
    const { jobId } = registry.poll(a, POLL_BODY).jobs[0];
    expect(() => registry.report(b, { jobId, status: 'done' })).toThrow(/Unknown job for this agent/);
  });

  it('expired jobs are marked expired and never delivered', () => {
    const token = enrolledApproved('jobs-4', ['probe']);
    registry.enqueue('jobs-4', 'probe', {}, { ttlMs: -1000 }); // deadline already past
    const res = registry.poll(token, POLL_BODY);
    expect(res.jobs).toHaveLength(0);
    const row = db.prepare("SELECT status FROM agent_jobs WHERE agent_id = (SELECT id FROM remote_agents WHERE name='jobs-4')").get();
    expect(row.status).toBe('expired');
  });

  it('the queue is bounded per agent', () => {
    enrolledApproved('jobs-5', ['probe']);
    for (let i = 0; i < registry.MAX_QUEUE_PER_AGENT; i++) {
      registry.enqueue('jobs-5', 'probe', { i });
    }
    let err;
    try { registry.enqueue('jobs-5', 'probe', { overflow: true }); } catch (e) { err = e; }
    expect(err.code).toBe('QUEUE_FULL');
  });

  it('oversized payloads are refused', () => {
    enrolledApproved('jobs-6', ['probe']);
    expect(() => registry.enqueue('jobs-6', 'probe', 'x'.repeat(5000))).toThrow(/exceeds 4096 bytes/);
  });
});

describe('secret handling', () => {
  it('audit events never contain the plaintext token', () => {
    const res = registry.enroll('secretive');
    registry.approve('secretive');
    registry.grantCapabilities('secretive', ['probe']);
    registry.enqueue('secretive', 'probe', {});
    registry.poll(res.token, POLL_BODY);
    expect(JSON.stringify(audits)).not.toContain(res.token);
    const row = db.prepare('SELECT * FROM remote_agents WHERE name = ?').get('secretive');
    expect(JSON.stringify(row)).not.toContain(res.token);
  });
});

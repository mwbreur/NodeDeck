import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, runMigrations, MIGRATIONS } from '../server/db';
import { createAudit } from '../server/audit';
import { parseCidr } from '../server/discovery';
import { validateServices } from '../server/services';
import {
  createAssistantProposals,
  inferProbeType,
  MAX_PROPOSALS,
  CONFIRM_TTL_MS
} from '../server/assistantProposals';

// Issue #52 acceptance: deterministic proposal preview inside the discovery
// allowlist (never broadened), duplicate/invalid-entry rejection, stable
// proposalHash across key order, one-time confirmation tokens bound to
// {proposalHash, actor} with TTL, atomic apply with rollback, and audit events
// on preview / mint / applied / failed.

const BASE_MS = 1_700_000_000_000;
const ALLOWLIST_CIDR = '192.168.1.0/24';
const ACTOR = 'alice';

// Per-entry wrapper around the real services validator (it validates arrays).
function entryValidator(entry) {
  return validateServices([entry])[0];
}

const cleanup = [];
afterEach(() => {
  while (cleanup.length) {
    const { db, dir } = cleanup.pop();
    try { db.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

// Stateful mock persister: persistServices(entries) replaces the configuration
// and returns the prior snapshot. failNextWrite() simulates a mid-write failure
// that leaves partial garbage behind but reports the pre-write snapshot on the
// thrown error so the workflow can roll back.
function makePersister(initial = []) {
  let current = initial.map((s) => ({ ...s }));
  let failNext = false;
  const calls = [];
  return {
    calls,
    current: () => current,
    failNextWrite() { failNext = true; },
    async persist(entries) {
      calls.push(entries.map((e) => ({ ...e })));
      if (failNext) {
        failNext = false;
        const previous = current;
        current = entries.slice(0, 1).map((e) => ({ ...e })); // partial write
        const error = new Error('simulated mid-write failure');
        error.previousSnapshot = previous;
        throw error;
      }
      const previous = current;
      current = entries.map((e) => ({ ...e }));
      return previous;
    }
  };
}

function makeEnv(options = {}) {
  let clock = BASE_MS;
  const events = [];
  const audit = options.audit || {
    record(event) { events.push(event); return { ...event }; }
  };
  const persister = options.persister || makePersister(options.initialServices || []);
  // Default to the test allowlist; pass null explicitly for the empty case.
  const allowlistCidr = options.allowlistCidr === undefined ? ALLOWLIST_CIDR : options.allowlistCidr;
  const discovery = {
    allowlist: () => (allowlistCidr ? [parseCidr(allowlistCidr)] : [])
  };
  const proposals = createAssistantProposals({
    discovery,
    validateServiceConfig: options.validateServiceConfig || entryValidator,
    persistServices: persister.persist,
    audit,
    now: () => clock
  });
  return { proposals, persister, events, advance: (ms) => { clock += ms; } };
}

function host(ip, ports, extra = {}) {
  return { ip, ports, ...extra };
}

function expectProposalError(fn, code, status) {
  try {
    fn();
    expect.unreachable('should have thrown');
  } catch (error) {
    expect(error.name).toBe('AssistantProposalError');
    expect(error.code).toBe(code);
    if (status != null) expect(error.status).toBe(status);
  }
}

describe('preview allowlist enforcement', () => {
  it('rejects a cidr outside the discovery allowlist with OUT_OF_ALLOWLIST', () => {
    const env = makeEnv();
    expectProposalError(() => env.proposals.preview({ cidr: '10.0.0.0/24', found: [] }), 'OUT_OF_ALLOWLIST', 403);
  });

  it('rejects discovered hosts outside the allowlist', () => {
    const env = makeEnv();
    expectProposalError(
      () => env.proposals.preview({ cidr: ALLOWLIST_CIDR, found: [host('10.1.1.1', [80])] }),
      'OUT_OF_ALLOWLIST', 403
    );
  });

  it('rejects hosts inside the allowlist but outside the requested cidr', () => {
    const env = makeEnv();
    expectProposalError(
      () => env.proposals.preview({ cidr: '192.168.1.0/25', found: [host('192.168.1.200', [80])] }),
      'OUT_OF_ALLOWLIST', 403
    );
  });

  it('refuses when the allowlist is empty', () => {
    const env = makeEnv({ allowlistCidr: null });
    expectProposalError(() => env.proposals.preview({ cidr: ALLOWLIST_CIDR, found: [] }), 'OUT_OF_ALLOWLIST', 403);
  });
});

describe('proposal building', () => {
  it('builds deterministic service entries with tags and inferred probeType', () => {
    const env = makeEnv();
    const result = env.proposals.preview({ cidr: ALLOWLIST_CIDR, found: [host('192.168.1.5', [80])] });
    expect(result.diff).toHaveLength(1);
    expect(result.diff[0].op).toBe('add');
    expect(result.diff[0].service).toMatchObject({
      id: 'disc-192-168-1-5',
      name: '192.168.1.5',
      // The injected validator normalizes via new URL().toString(), which
      // drops default ports (80/443).
      url: 'http://192.168.1.5/',
      intervalMs: 60_000,
      tags: ['discovered'],
      probeType: 'http'
    });
    expect(result.warnings).toEqual([]);
    expect(result.rejected).toEqual([]);
    expect(result.proposalHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('infers probeType correctly for 80/443 -> http, 53 -> dns, else tcp', () => {
    expect(inferProbeType([80])).toBe('http');
    expect(inferProbeType([443])).toBe('http');
    expect(inferProbeType([443, 22])).toBe('http');
    expect(inferProbeType([53])).toBe('dns');
    expect(inferProbeType([53, 80])).toBe('http');
    expect(inferProbeType([22])).toBe('tcp');
    expect(inferProbeType([8080])).toBe('tcp');
  });

  it('uses https for 443 hosts and http URLs for dns/tcp probes', () => {
    const env = makeEnv();
    const result = env.proposals.preview({
      cidr: ALLOWLIST_CIDR,
      found: [host('192.168.1.10', [443]), host('192.168.1.11', [53]), host('192.168.1.12', [22])]
    });
    const byId = Object.fromEntries(result.diff.map((d) => [d.service.id, d.service]));
    expect(byId['disc-192-168-1-10']).toMatchObject({ url: 'https://192.168.1.10/', probeType: 'http' });
    expect(byId['disc-192-168-1-11']).toMatchObject({ url: 'http://192.168.1.11:53/', probeType: 'dns' });
    expect(byId['disc-192-168-1-12']).toMatchObject({ url: 'http://192.168.1.12:22/', probeType: 'tcp' });
  });

  it('detects duplicate ids and moves the second entry to rejected[]', () => {
    const env = makeEnv();
    const result = env.proposals.preview({
      cidr: ALLOWLIST_CIDR,
      found: [host('192.168.1.5', [80]), host('192.168.1.5', [80])]
    });
    expect(result.diff).toHaveLength(1);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0].reason).toMatch(/duplicate/);
  });

  it('rejects invalid intervals instead of failing the whole preview', () => {
    const env = makeEnv();
    const result = env.proposals.preview({
      cidr: ALLOWLIST_CIDR,
      found: [host('192.168.1.9', [80], { intervalMs: 'soon' })]
    });
    expect(result.diff).toEqual([]);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0].reason).toMatch(/interval/i);
  });

  it('clamps out-of-range intervals into [10000, 3600000] with a warning', () => {
    const env = makeEnv({ validateServiceConfig: (entry) => entry });
    const result = env.proposals.preview({
      cidr: ALLOWLIST_CIDR,
      found: [host('192.168.1.9', [80], { intervalMs: 500 })]
    });
    expect(result.diff[0].service.intervalMs).toBe(10_000);
    expect(result.warnings.join(' ')).toMatch(/clamp/i);
  });

  it('skips hosts without usable ports with a warning', () => {
    const env = makeEnv();
    const result = env.proposals.preview({ cidr: ALLOWLIST_CIDR, found: [host('192.168.1.6', [])] });
    expect(result.diff).toEqual([]);
    expect(result.warnings.join(' ')).toMatch(/no usable open ports/);
  });

  it('produces a stable proposalHash regardless of JSON key order', () => {
    const env = makeEnv();
    const base = { ip: '192.168.1.7', ports: [80], intervalMs: 60_000 };
    const reordered = Object.fromEntries(Object.entries(base).reverse());
    const a = env.proposals.preview({ cidr: ALLOWLIST_CIDR, found: [base] });
    const b = env.proposals.preview({ cidr: ALLOWLIST_CIDR, found: [reordered] });
    expect(a.proposalHash).toBe(b.proposalHash);
    expect(a.diff).toEqual(b.diff);
  });

  it('enforces the cap of 25 proposals', () => {
    const env = makeEnv();
    const ips = Array.from({ length: MAX_PROPOSALS }, (_, i) => '192.168.1.' + (i + 1));
    const ok = env.proposals.preview({ cidr: ALLOWLIST_CIDR, found: ips.map((ip) => host(ip, [80])) });
    expect(ok.diff).toHaveLength(MAX_PROPOSALS);

    const tooMany = [...ips, '192.168.1.26'];
    expectProposalError(
      () => env.proposals.preview({ cidr: ALLOWLIST_CIDR, found: tooMany.map((ip) => host(ip, [80])) }),
      'PROPOSAL_LIMIT', 400
    );
  });
});

describe('approve: one-time confirmation tokens', () => {
  it('mints a token bound to the proposal with a 300s expiry', () => {
    const env = makeEnv();
    const p = env.proposals.preview({ cidr: ALLOWLIST_CIDR, found: [host('192.168.1.5', [80])] });
    const approval = env.proposals.approve({ proposalHash: p.proposalHash, actor: ACTOR });
    expect(approval.token).toMatch(/^[0-9a-f]{64}$/);
    expect(approval.expiresAt).toBe(new Date(BASE_MS + CONFIRM_TTL_MS).toISOString());
  });

  it('invalidates the previous token when re-approving the same hash+actor', async () => {
    const env = makeEnv();
    const p = env.proposals.preview({ cidr: ALLOWLIST_CIDR, found: [host('192.168.1.5', [80])] });
    const first = env.proposals.approve({ proposalHash: p.proposalHash, actor: ACTOR });
    const second = env.proposals.approve({ proposalHash: p.proposalHash, actor: ACTOR });
    await expect(env.proposals.apply({
      proposalHash: p.proposalHash, confirmToken: first.token, actor: ACTOR
    })).rejects.toMatchObject({ code: 'CONFIRMATION_REJECTED' });
    const result = await env.proposals.apply({
      proposalHash: p.proposalHash, confirmToken: second.token, actor: ACTOR
    });
    expect(result.applied).toBe(true);
  });

  it('rejects approving an unknown proposal', () => {
    const env = makeEnv();
    expectProposalError(
      () => env.proposals.approve({ proposalHash: 'a'.repeat(64), actor: ACTOR }),
      'UNKNOWN_PROPOSAL', 404
    );
  });
});

describe('apply: confirmation-gated persistence', () => {
  it('applies confirmed proposals atomically and reports added count', async () => {
    const env = makeEnv();
    const p = env.proposals.preview({
      cidr: ALLOWLIST_CIDR,
      found: [host('192.168.1.5', [80]), host('192.168.1.6', [443])]
    });
    const approval = env.proposals.approve({ proposalHash: p.proposalHash, actor: ACTOR });
    const result = await env.proposals.apply({
      proposalHash: p.proposalHash, confirmToken: approval.token, actor: ACTOR
    });
    expect(result).toMatchObject({ applied: true, added: 2, proposalHash: p.proposalHash });
    expect(env.persister.current()).toHaveLength(2);
  });

  it('rejects a tampered diff at apply time with CONFIRMATION_REJECTED', async () => {
    const env = makeEnv();
    const p = env.proposals.preview({ cidr: ALLOWLIST_CIDR, found: [host('192.168.1.5', [80])] });
    const approval = env.proposals.approve({ proposalHash: p.proposalHash, actor: ACTOR });
    p.diff[0].service.url = 'http://evil.example/admin';
    await expect(env.proposals.apply({
      proposalHash: p.proposalHash, confirmToken: approval.token, actor: ACTOR
    })).rejects.toMatchObject({ code: 'CONFIRMATION_REJECTED', status: 409 });
    expect(env.persister.calls).toHaveLength(0);
  });

  it('rejects a token presented by the wrong actor', async () => {
    const env = makeEnv();
    const p = env.proposals.preview({ cidr: ALLOWLIST_CIDR, found: [host('192.168.1.5', [80])] });
    const approval = env.proposals.approve({ proposalHash: p.proposalHash, actor: ACTOR });
    await expect(env.proposals.apply({
      proposalHash: p.proposalHash, confirmToken: approval.token, actor: 'bob'
    })).rejects.toMatchObject({ code: 'CONFIRMATION_REJECTED' });
  });

  it('rejects an expired token', async () => {
    const env = makeEnv();
    const p = env.proposals.preview({ cidr: ALLOWLIST_CIDR, found: [host('192.168.1.5', [80])] });
    const approval = env.proposals.approve({ proposalHash: p.proposalHash, actor: ACTOR });
    env.advance(CONFIRM_TTL_MS + 1);
    await expect(env.proposals.apply({
      proposalHash: p.proposalHash, confirmToken: approval.token, actor: ACTOR
    })).rejects.toMatchObject({ code: 'CONFIRMATION_REJECTED' });
  });

  it('consumes the token so it cannot be replayed', async () => {
    const env = makeEnv();
    const p = env.proposals.preview({ cidr: ALLOWLIST_CIDR, found: [host('192.168.1.5', [80])] });
    const approval = env.proposals.approve({ proposalHash: p.proposalHash, actor: ACTOR });
    await env.proposals.apply({
      proposalHash: p.proposalHash, confirmToken: approval.token, actor: ACTOR
    });
    await expect(env.proposals.apply({
      proposalHash: p.proposalHash, confirmToken: approval.token, actor: ACTOR
    })).rejects.toMatchObject({ code: 'CONFIRMATION_REJECTED' });
  });

  it('rolls back to the prior services when persistServices throws mid-write', async () => {
    const initial = [{ id: 'existing', name: 'Existing service', url: 'http://existing.local:8080', intervalMs: 60_000 }];
    const persister = makePersister(initial);
    const env = makeEnv({ persister });
    persister.failNextWrite();
    const p = env.proposals.preview({ cidr: ALLOWLIST_CIDR, found: [host('192.168.1.5', [80])] });
    const approval = env.proposals.approve({ proposalHash: p.proposalHash, actor: ACTOR });
    await expect(env.proposals.apply({
      proposalHash: p.proposalHash, confirmToken: approval.token, actor: ACTOR
    })).rejects.toMatchObject({ code: 'APPLY_FAILED' });
    // Prior configuration intact: the failed write was followed by a restore call.
    expect(env.persister.current()).toEqual(initial);
    expect(env.persister.calls).toHaveLength(2);
    expect(env.persister.calls[1]).toEqual(initial);
    const failed = env.events.find((e) => e.action === 'proposal_failed');
    expect(failed.detail.rolledBack).toBe(true);
  });

  it('fails with APPLY_FAILED when re-validation fails at apply time', async () => {
    let calls = 0;
    const env = makeEnv({
      validateServiceConfig: (entry) => {
        calls += 1;
        if (calls > 1) throw new Error('validator tightened after approval');
        return entry;
      }
    });
    const p = env.proposals.preview({ cidr: ALLOWLIST_CIDR, found: [host('192.168.1.5', [80])] });
    const approval = env.proposals.approve({ proposalHash: p.proposalHash, actor: ACTOR });
    await expect(env.proposals.apply({
      proposalHash: p.proposalHash, confirmToken: approval.token, actor: ACTOR
    })).rejects.toMatchObject({ code: 'APPLY_FAILED' });
  });
});

describe('audit events', () => {
  it('emits proposal_previewed and confirmation_minted with bindings only', () => {
    const env = makeEnv();
    const p = env.proposals.preview({ cidr: ALLOWLIST_CIDR, found: [host('192.168.1.5', [80])] });
    const approval = env.proposals.approve({ proposalHash: p.proposalHash, actor: ACTOR });
    expect(env.events.map((e) => e.action)).toEqual(['proposal_previewed', 'confirmation_minted']);
    expect(env.events[0].detail.proposalHash).toBe(p.proposalHash);
    expect(env.events[1].detail.actor).toBe(ACTOR);
    expect(env.events[1].detail.expiresAt).toBeDefined();
    // Tokens are never logged.
    expect(JSON.stringify(env.events)).not.toContain(approval.token);
  });

  it('emits proposal_failed on confirmation denials', async () => {
    const env = makeEnv();
    const p = env.proposals.preview({ cidr: ALLOWLIST_CIDR, found: [host('192.168.1.5', [80])] });
    const approval = env.proposals.approve({ proposalHash: p.proposalHash, actor: ACTOR });
    await expect(env.proposals.apply({
      proposalHash: p.proposalHash, confirmToken: approval.token, actor: 'bob'
    })).rejects.toMatchObject({ code: 'CONFIRMATION_REJECTED' });
    const failed = env.events.filter((e) => e.action === 'proposal_failed');
    expect(failed.length).toBeGreaterThan(0);
    expect(failed[0].detail.reason).toMatch(/ACTOR/);
  });

  it('writes every event class to the real audit log and never logs the token', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nodedeck-proposals-'));
    const db = openDatabase(dir);
    runMigrations(db, MIGRATIONS);
    cleanup.push({ db, dir });
    let clock = BASE_MS;
    const audit = createAudit({ db, now: () => clock });
    const persister = makePersister([]);
    const proposals = createAssistantProposals({
      discovery: { allowlist: () => [parseCidr(ALLOWLIST_CIDR)] },
      validateServiceConfig: entryValidator,
      persistServices: persister.persist,
      audit,
      now: () => clock
    });
    const p = proposals.preview({ cidr: ALLOWLIST_CIDR, found: [host('192.168.1.5', [80])] });
    const approval = proposals.approve({ proposalHash: p.proposalHash, actor: ACTOR });
    await proposals.apply({ proposalHash: p.proposalHash, confirmToken: approval.token, actor: ACTOR });

    const rows = db.prepare('SELECT action, detail FROM audit_log ORDER BY id').all();
    const actions = rows.map((row) => row.action);
    expect(actions).toContain('proposal_previewed');
    expect(actions).toContain('confirmation_minted');
    expect(actions).toContain('proposal_applied');
    const serialized = rows.map((row) => String(row.detail)).join('\\n');
    expect(serialized).not.toContain(approval.token);
  });
});

describe('issue #78: apply is admin-gated (defense in depth)', () => {
  it('rejects a non-admin caller when role is supplied, leaving the token usable for admin', async () => {
    const env = makeEnv();
    const p = env.proposals.preview({ cidr: ALLOWLIST_CIDR, found: [host('192.168.1.5', [80])] });
    const approval = env.proposals.approve({ proposalHash: p.proposalHash, actor: ACTOR });
    await expect(env.proposals.apply({
      proposalHash: p.proposalHash, confirmToken: approval.token, actor: ACTOR, role: 'operator'
    })).rejects.toMatchObject({ code: 'ADMIN_REQUIRED', status: 403 });
    // The rejected attempt must not consume the confirmation token.
    expect(env.persister.calls).toHaveLength(0);
    const result = await env.proposals.apply({
      proposalHash: p.proposalHash, confirmToken: approval.token, actor: ACTOR, role: 'admin'
    });
    expect(result.applied).toBe(true);
  });

  it('omitting role keeps legacy callers working (API layer enforces admin)', async () => {
    const env = makeEnv();
    const p = env.proposals.preview({ cidr: ALLOWLIST_CIDR, found: [host('192.168.1.5', [80])] });
    const approval = env.proposals.approve({ proposalHash: p.proposalHash, actor: ACTOR });
    const result = await env.proposals.apply({
      proposalHash: p.proposalHash, confirmToken: approval.token, actor: ACTOR
    });
    expect(result.applied).toBe(true);
  });
});
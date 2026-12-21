/**
 * Issue #78 — proposal approve/apply RBAC and rate-limit coverage, exercised
 * through the real API router (createApiRouter): operators may preview but
 * never authorize or perform the config write (admin-only approve+apply), and
 * the per-username limiter covers proposals/* and capacity, not just ask.
 */
import { describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';

const require = createRequire(import.meta.url);
const { createApiRouter } = require('../server/api.js');
const { createAssistantRateLimit } = require('../server/assistantRateLimit.js');

function setup(role, maxRequests = 50) {
  let clock = 1_000_000;
  const rateLimit = createAssistantRateLimit({ now: () => clock, maxRequests });
  const proposals = {
    preview: vi.fn(() => ({ proposalHash: 'a'.repeat(64), diff: [] })),
    approve: vi.fn(() => ({ token: 't'.repeat(16), expiresAt: new Date(clock + 300000).toISOString() })),
    apply: vi.fn(async (input) => ({ applied: true, added: 1, proposalHash: input.proposalHash }))
  };
  const capacity = {
    buildCapacityReport: vi.fn(async () => ({ report: { ok: true, services: [] } }))
  };
  const providers = {
    getSettings: () => ({ mode: 'disabled', baseUrl: '', model: '', apiKeyConfigured: false })
  };
  const router = createApiRouter({
    version: 'test',
    auth: { resolveSession: () => ({ account: { id: 1, username: 'tester', role } }) },
    audit: { record: vi.fn() },
    assistant: { providers, proposals, capacity, rateLimit }
  });
  return { router, proposals, capacity, tick: (ms) => { clock += ms; } };
}

function invoke(router, method, pathname, body) {
  const payload = body == null ? '' : JSON.stringify(body);
  const req = Readable.from(payload ? [Buffer.from(payload)] : []);
  req.method = method;
  req.headers = {
    cookie: 'nodedeck_session=' + 'a'.repeat(64),
    host: 'localhost',
    'content-length': String(Buffer.byteLength(payload))
  };
  req.socket = { remoteAddress: '127.0.0.1' };
  const response = {
    statusCode: null,
    headers: {},
    body: '',
    writeHead(status) { this.statusCode = status; },
    end(body = '') { this.body = body; }
  };
  return router.handle(req, response, new URL('http://localhost' + pathname))
    .then(() => response);
}

const HASH = 'a'.repeat(64);

describe('issue #78: proposal approve/apply is admin-only', () => {
  it('operators are refused on approve and apply without touching the proposals module', async () => {
    const env = setup('operator');
    const approve = await invoke(env.router, 'POST', '/api/v1/assistant/proposals/approve', { proposalHash: HASH });
    expect(approve.statusCode).toBe(403);
    expect(env.proposals.approve).not.toHaveBeenCalled();
    const apply = await invoke(env.router, 'POST', '/api/v1/assistant/proposals/apply', { proposalHash: HASH, confirmToken: 'tok' });
    expect(apply.statusCode).toBe(403);
    expect(env.proposals.apply).not.toHaveBeenCalled();
  });

  it('admins pass both gates and the apply carries their role through to the module', async () => {
    const env = setup('admin');
    const approve = await invoke(env.router, 'POST', '/api/v1/assistant/proposals/approve', { proposalHash: HASH });
    expect(approve.statusCode).toBe(200);
    expect(JSON.parse(approve.body).token).toBeTruthy();
    const apply = await invoke(env.router, 'POST', '/api/v1/assistant/proposals/apply', { proposalHash: HASH, confirmToken: 'tok' });
    expect(apply.statusCode).toBe(200);
    expect(env.proposals.apply).toHaveBeenCalledTimes(1);
    expect(env.proposals.apply.mock.calls[0][0]).toMatchObject({ actor: 'tester', role: 'admin' });
  });

  it('preview stays operator-accessible', async () => {
    const env = setup('operator');
    const preview = await invoke(env.router, 'POST', '/api/v1/assistant/proposals/preview', { cidr: '192.168.1.0/24', found: [] });
    expect(preview.statusCode).toBe(200);
    expect(env.proposals.preview).toHaveBeenCalledTimes(1);
  });
});

describe('issue #78: per-username limiter covers proposals/* and capacity', () => {
  it('proposal calls exhaust the shared window, then capacity is refused too', async () => {
    const env = setup('operator', 2);
    const first = await invoke(env.router, 'POST', '/api/v1/assistant/proposals/preview', { cidr: '192.168.1.0/24', found: [] });
    const second = await invoke(env.router, 'POST', '/api/v1/assistant/proposals/preview', { cidr: '192.168.1.0/24', found: [] });
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);

    const third = await invoke(env.router, 'POST', '/api/v1/assistant/proposals/preview', { cidr: '192.168.1.0/24', found: [] });
    expect(third.statusCode).toBe(429);
    expect(JSON.parse(third.body).error).toBe('RATE_LIMITED');

    // Same username key: the capacity fan-out route is refused with the window
    // still exhausted, proving the limiter applies beyond /assistant/ask.
    const capacity = await invoke(env.router, 'GET', '/api/v1/assistant/capacity');
    expect(capacity.statusCode).toBe(429);
    expect(env.capacity.buildCapacityReport).not.toHaveBeenCalled();

    // After the window slides, the username is allowed again on both routes.
    env.tick(60000);
    const later = await invoke(env.router, 'GET', '/api/v1/assistant/capacity');
    expect(later.statusCode).toBe(200);
    expect(env.capacity.buildCapacityReport).toHaveBeenCalledTimes(1);
  });

  it('an exhausted window refuses apply before the module write runs', async () => {
    const env = setup('admin', 1);
    const preview = await invoke(env.router, 'POST', '/api/v1/assistant/proposals/preview', { cidr: '192.168.1.0/24', found: [] });
    expect(preview.statusCode).toBe(200); // spends the single allowed request
    const apply = await invoke(env.router, 'POST', '/api/v1/assistant/proposals/apply', { proposalHash: HASH, confirmToken: 'tok' });
    expect(apply.statusCode).toBe(429);
    expect(env.proposals.apply).not.toHaveBeenCalled();
  });
});

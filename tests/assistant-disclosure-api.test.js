/**
 * Issue #66 — revocable remote-assistant disclosure consent, exercised through
 * the real API router (createApiRouter) so the endpoint wiring, admin gate and
 * audit trail are covered end-to-end against a temporary SQLite database.
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { openDatabase, runMigrations, MIGRATIONS } = require('../server/db.js');
const { createVault } = require('../server/vault.js');
const { createAssistantProviders, AssistantProviderError } = require('../server/assistantProviders.js');
const { createApiRouter } = require('../server/api.js');

const cleanup = [];
afterEach(() => {
  while (cleanup.length > 0) {
    const entry = cleanup.pop();
    try { entry.db.close(); } catch { /* already closed */ }
    try { rmSync(entry.dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

function jsonResponse(payload, status = 200) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(payload) };
}

function setup(role = 'admin') {
  const dir = mkdtempSync(join(tmpdir(), 'nodedeck-disclosure-'));
  const db = openDatabase(dir);
  runMigrations(db, MIGRATIONS);
  const vault = createVault({ db, secretKey: 'test-secret-key-for-vault' });
  const fetchCalls = [];
  const fetchImpl = vi.fn(async () => {
    fetchCalls.push(1);
    return jsonResponse({ choices: [{ message: { content: 'ok' } }] });
  });
  const providers = createAssistantProviders({ db, vault, fetchImpl });
  cleanup.push({ db, dir });
  const audit = { record: vi.fn() };
  const router = createApiRouter({
    version: 'test',
    auth: { resolveSession: () => ({ account: { id: 1, username: 'tester', role } }) },
    audit,
    assistant: { providers }
  });
  return { db, vault, providers, audit, router, fetchCalls };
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

const SETTINGS_PATH = '/api/v1/assistant/settings';
const REMOTE_INPUT = {
  mode: 'openai', baseUrl: 'https://provider.example/v1', model: 'gpt-x', apiKey: 'sk-1'
};

function disclosureRow(db) {
  return db.prepare('SELECT value FROM meta WHERE key = ?').get('assistant_remote_disclosure');
}

describe('assistant settings API: disclosure accept/revoke (#66)', () => {
  it('accepts then revokes disclosure; requests fail closed until re-accepted', async () => {
    const env = setup();

    const accepted = await invoke(env.router, 'PUT', SETTINGS_PATH,
      Object.assign({ acceptRemoteDisclosure: true }, REMOTE_INPUT));
    expect(accepted.statusCode).toBe(200);
    const acceptedBody = JSON.parse(accepted.body);
    expect(acceptedBody.disclosure.accepted).toBe(true);
    expect(env.audit.record.mock.calls.some((c) => c[0].action === 'assistant.disclosure.accepted')).toBe(true);
    expect(() => env.providers.buildAgent({ registry: () => [], run: () => ({}) })).not.toThrow();

    const revoked = await invoke(env.router, 'PUT', SETTINGS_PATH, { revokeRemoteDisclosure: true });
    expect(revoked.statusCode).toBe(200);
    const revokedBody = JSON.parse(revoked.body);
    expect(revokedBody.revoked).toBe(true);
    expect(revokedBody.disclosure.accepted).toBe(false);
    expect(disclosureRow(env.db)).toBeUndefined();
    expect(env.audit.record.mock.calls.some((c) => c[0].action === 'assistant.disclosure.revoked')).toBe(true);

    // Fail closed: no agent can be built and nothing left the machine.
    let err;
    try { env.providers.buildAgent({ registry: () => [], run: () => ({}) }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(AssistantProviderError);
    expect(err.code).toBe('REMOTE_DISCLOSURE_REQUIRED');
    expect(env.fetchCalls.length).toBe(0);

    // Re-acceptance required again restores operation.
    const readmitted = await invoke(env.router, 'PUT', SETTINGS_PATH, { acceptRemoteDisclosure: true });
    expect(JSON.parse(readmitted.body).disclosure.accepted).toBe(true);
    expect(() => env.providers.buildAgent({ registry: () => [], run: () => ({}) })).not.toThrow();
  });

  it('acceptRemoteDisclosure === false clears the persisted record via the API', async () => {
    const env = setup();
    await invoke(env.router, 'PUT', SETTINGS_PATH,
      Object.assign({ acceptRemoteDisclosure: true }, REMOTE_INPUT));
    const cleared = await invoke(env.router, 'PUT', SETTINGS_PATH, { acceptRemoteDisclosure: false });
    expect(cleared.statusCode).toBe(200);
    expect(disclosureRow(env.db)).toBeUndefined();
    expect(env.audit.record.mock.calls.some((c) => c[0].action === 'assistant.disclosure.revoked')).toBe(true);
  });

  it('revocation survives restart and blocks remote builds', async () => {
    const env = setup();
    await invoke(env.router, 'PUT', SETTINGS_PATH,
      Object.assign({ acceptRemoteDisclosure: true }, REMOTE_INPUT));
    await invoke(env.router, 'PUT', SETTINGS_PATH, { revokeRemoteDisclosure: true });

    const reopened = createAssistantProviders({ db: env.db, vault: env.vault, fetchImpl: async () => jsonResponse({}) });
    expect(reopened.remoteDisclosure().accepted).toBe(false);
    expect(reopened.status().remoteDisclosureAccepted).toBe(false);
  });

  it('rejects non-admin roles on the revoke path', async () => {
    const env = setup('viewer');
    const res = await invoke(env.router, 'PUT', SETTINGS_PATH, { revokeRemoteDisclosure: true });
    expect(res.statusCode).toBe(403);
  });

  it('GET settings stays readable and unchanged after revocation', async () => {
    const env = setup();
    await invoke(env.router, 'PUT', SETTINGS_PATH,
      Object.assign({ acceptRemoteDisclosure: true }, REMOTE_INPUT));
    await invoke(env.router, 'PUT', SETTINGS_PATH, { revokeRemoteDisclosure: true });
    const got = await invoke(env.router, 'GET', SETTINGS_PATH);
    expect(got.statusCode).toBe(200);
    const body = JSON.parse(got.body);
    expect(body.mode).toBe('openai');
    expect(body.apiKeyConfigured).toBe(true);
    // Secrets never round-trip through the masked settings view.
    expect(JSON.stringify(body)).not.toContain('sk-1');
  });
});
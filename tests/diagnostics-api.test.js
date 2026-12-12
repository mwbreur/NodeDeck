import { describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createApiRouter } = require('../server/api.js');

function invoke(role, method = 'GET') {
  const report = { status: 'pass', summary: { pass: 1 }, findings: [] };
  const token = 'a'.repeat(64);
  const router = createApiRouter({
    version: 'test',
    auth: { resolveSession: () => ({ account: { id: 1, username: 'tester', role } }) },
    diagnostics: { run: vi.fn(() => report) }
  });
  const response = {
    statusCode: null,
    headers: {},
    body: '',
    writeHead(status, headers) { this.statusCode = status; this.headers = headers; },
    end(body = '') { this.body = body; }
  };
  const request = {
    method,
    headers: { cookie: 'nodedeck_session=' + token, host: 'localhost' },
    socket: { remoteAddress: '127.0.0.1' }
  };
  return router.handle(request, response, new URL('http://localhost/api/v1/diagnostics'))
    .then(() => ({ response, report }));
}

describe('diagnostics API authorization', () => {
  it('returns a diagnostics report to an operator', async () => {
    const { response, report } = await invoke('operator');
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body)).toEqual(report);
  });

  it('returns a diagnostics report to an admin', async () => {
    const { response } = await invoke('admin');
    expect(response.statusCode).toBe(200);
  });

  it('does not expose diagnostics to a viewer', async () => {
    const { response } = await invoke('viewer');
    expect(response.statusCode).toBe(403);
  });

  it('does not allow state-changing methods', async () => {
    const { response } = await invoke('admin', 'POST');
    expect(response.statusCode).toBe(405);
  });
});

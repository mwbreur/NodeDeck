import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { sendJson } = require('../agent/http.js');

function responseStub() {
  return {
    statusCode: 200,
    headers: {},
    body: '',
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    end(value) { this.body = value || ''; },
  };
}

describe('agent HTTP helpers', () => {
  it('sets the requested HTTP status instead of silently returning 200', () => {
    const res = responseStub();
    sendJson(res, 401, { error: 'unauthorized' });
    expect(res.statusCode).toBe(401);
    expect(res.headers['content-type']).toBe('application/json');
    expect(JSON.parse(res.body)).toEqual({ error: 'unauthorized' });
  });

  it('preserves success and client/server error status codes', () => {
    for (const status of [200, 400, 404, 502]) {
      const res = responseStub();
      sendJson(res, status, { status });
      expect(res.statusCode).toBe(status);
    }
  });
});

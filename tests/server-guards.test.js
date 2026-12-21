import { describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

// Issue #76 regression: the async request handler must contain every throw
// (router DB access, static serving) as a 500 INTERNAL instead of letting an
// unhandled rejection kill the monitor; listen failures and stray rejections
// get loud guards. The handler factory is imported without booting main(), so
// these tests run in-process against a real HTTP server on an ephemeral port.
const require = createRequire(import.meta.url);
const { createRequestHandler } = require('../server/index.js');
const { serveStatic } = require('../server/static.js');

async function listen(handler) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server;
}

describe('issue #76 server guards', () => {
  it('a throwing API handler yields 500 INTERNAL and the server keeps serving', async () => {
    let calls = 0;
    const api = {
      handle: async (req, res) => {
        calls += 1;
        if (calls === 1) throw new Error('boom');
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
        return true;
      }
    };
    const server = await listen(createRequestHandler(api, serveStatic));
    try {
      const base = `http://127.0.0.1:${server.address().port}`;
      const failed = await fetch(base + '/api/v1/health');
      expect(failed.status).toBe(500);
      expect((await failed.json()).error).toBe('INTERNAL');
      // The guard must not take the monitor down: a later request still answers.
      const survived = await fetch(base + '/api/v1/services');
      expect(survived.status).toBe(200);
      expect(await survived.json()).toEqual({ ok: true });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('a throwing static fallback is contained the same way', async () => {
    const server = await listen(createRequestHandler(
      { handle: async () => false },
      async () => { throw new Error('static boom'); }
    ));
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/missing`);
      expect(res.status).toBe(500);
      expect((await res.json()).error).toBe('INTERNAL');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('wires listen-error and process-level guards into the bootstrap', async () => {
    const source = await readFile(fileURLToPath(new URL('../server/index.js', import.meta.url)), 'utf8');
    expect(source).toContain("server.on('error'");
    expect(source).toContain("process.on('unhandledRejection'");
  });
});
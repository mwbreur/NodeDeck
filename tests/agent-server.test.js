import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import { createRequire } from 'node:module';

// Issues #24/#25 acceptance: exercise the REAL agent server over real HTTP
// sockets against a mock upstream — not only pure helpers.
const require = createRequire(import.meta.url);
const { createAgentServer } = require('../agent/agent.js');

const openServers = [];
afterEach(async () => {
  // Close everything each test opened so vitest can exit cleanly; idle
  // keep-alive sockets from fetch are destroyed first.
  await Promise.all(
    openServers.splice(0).map(
      (s) =>
        new Promise((resolve) => {
          s.closeAllConnections();
          s.close(() => resolve());
        })
    )
  );
});

function listen(server) {
  openServers.push(server);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
  });
}

async function startUpstream(handler) {
  const srv = http.createServer(handler);
  return { url: await listen(srv), srv };
}

async function startAgent(config) {
  const srv = createAgentServer(config);
  return { url: await listen(srv), srv };
}

function agentConfig(upstreamUrl, topExtra, integExtra) {
  return Object.assign(
    {
      integrations: {
        docker: Object.assign({ baseUrl: upstreamUrl, statusPath: '/containers/json' }, integExtra || {})
      }
    },
    topExtra || {}
  );
}

/* The mock upstream observes the agent's abort asynchronously (socket close
 * events land after the 502 reaches the client). Poll within a bounded grace
 * window instead of racing the event loop — verified empirically that the
 * close always arrives, just not synchronously with the rejection. */
async function waitFlag(get, ms = 1500) {
  const start = Date.now();
  while (!get() && Date.now() - start < ms) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return get();
}

describe('agent HTTP integration (issues #24/#25)', () => {
  it('passes upstream status and content-type through unchanged', async () => {
    const up = await startUpstream((req, res) => {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, containers: [] }));
    });
    const agent = await startAgent(agentConfig(up.url));
    const res = await fetch(`${agent.url}/status/docker`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/application\/json/);
    expect(await res.json()).toEqual({ ok: true, containers: [] });
  });

  it('preserves upstream 4xx so the classifier can tell auth failures from outages', async () => {
    const up = await startUpstream((req, res) => {
      res.statusCode = 401;
      res.end('{"error":"unauthorized"}');
    });
    const agent = await startAgent(agentConfig(up.url));
    const res = await fetch(`${agent.url}/status/docker`);
    expect(res.status).toBe(401);
    expect(await res.text()).toContain('unauthorized');
  });

  it('passes non-JSON bodies through untouched (the browser parses them)', async () => {
    const up = await startUpstream((req, res) => {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/html');
      res.end('<html>login page</html>');
    });
    const agent = await startAgent(agentConfig(up.url));
    const res = await fetch(`${agent.url}/status/docker`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/text\/html/);
    expect(await res.text()).toBe('<html>login page</html>');
  });

  it('bounds chunked responses while streaming and cancels the upstream early', async () => {
    const CHUNK = 64 * 1024;
    const TOTAL_CHUNKS = 20; // 1.25 MB total, dribbled out slowly
    let writesDone = 0;
    let closedEarly = false;
    const up = await startUpstream((req, res) => {
      let timer = null;
      req.on('error', () => {});
      res.on('error', () => {});
      req.on('close', () => {
        if (timer) clearInterval(timer);
        if (writesDone < TOTAL_CHUNKS) closedEarly = true;
      });
      res.statusCode = 200; // no Content-Length -> chunked transfer
      timer = setInterval(() => {
        if (writesDone >= TOTAL_CHUNKS) {
          clearInterval(timer);
          res.end();
          return;
        }
        res.write(Buffer.alloc(CHUNK));
        writesDone += 1;
      }, 25);
    });
    const agent = await startAgent(agentConfig(up.url, { maxResponseBytes: 128 * 1024 }));
    const startedAt = Date.now();
    const res = await fetch(`${agent.url}/status/docker`);
    const elapsed = Date.now() - startedAt;
    expect(res.status).toBe(502);
    expect((await res.json()).error).toMatch(/too large/);
    // Rejected after ~2 chunks, long before the full stream could finish.
    expect(elapsed).toBeLessThan(400);
    expect(await waitFlag(() => closedEarly)).toBe(true);
  });

  it('rejects an oversized Content-Length before reading the body', async () => {
    let closedEarly = false;
    const up = await startUpstream((req, res) => {
      let timer = null;
      req.on('error', () => {});
      res.on('error', () => {});
      req.on('close', () => {
        if (timer) clearInterval(timer);
        if (!res.writableEnded) closedEarly = true;
      });
      res.statusCode = 200;
      res.setHeader('Content-Length', String(5 * 1024 * 1024));
      timer = setInterval(() => {
        res.write(Buffer.alloc(64 * 1024));
      }, 25);
    });
    const agent = await startAgent(agentConfig(up.url, { maxResponseBytes: 128 * 1024 }));
    const res = await fetch(`${agent.url}/status/docker`);
    expect(res.status).toBe(502);
    expect((await res.json()).error).toMatch(/too large/);
    expect(await waitFlag(() => closedEarly)).toBe(true);
  });

  it('times out a stalled upstream and releases the connection', async () => {
    let closedEarly = false;
    const up = await startUpstream((req, res) => {
      req.on('error', () => {});
      res.on('error', () => {});
      req.on('close', () => {
        closedEarly = true; // the request never ends; close means the agent aborted
      });
    });
    const agent = await startAgent(agentConfig(up.url, null, { timeoutMs: 250 }));
    const res = await fetch(`${agent.url}/status/docker`);
    expect(res.status).toBe(502);
    expect((await res.json()).error).toMatch(/upstream request failed/);
    expect(await waitFlag(() => closedEarly)).toBe(true);
  });

  it('the timeout also covers a stalled response body', async () => {
    let closedEarly = false;
    const up = await startUpstream((req, res) => {
      req.on('error', () => {});
      res.on('error', () => {});
      req.on('close', () => {
        closedEarly = true;
      });
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.write('{"partial":'); // headers plus a partial body, then hang forever
    });
    const agent = await startAgent(agentConfig(up.url, null, { timeoutMs: 250 }));
    const res = await fetch(`${agent.url}/status/docker`);
    expect(res.status).toBe(502);
    expect(await waitFlag(() => closedEarly)).toBe(true);
  });

  it('shutdown closes the server and refuses further connections', async () => {
    const up = await startUpstream((req, res) => {
      res.end('{}');
    });
    const agent = await startAgent(agentConfig(up.url));
    expect(await fetch(`${agent.url}/health`).then((r) => r.status)).toBe(200);
    await new Promise((resolve) => {
      agent.srv.closeAllConnections();
      agent.srv.close(() => resolve());
    });
    await expect(fetch(`${agent.url}/health`)).rejects.toThrow();
  });
});

describe('origin allowlist over real HTTP (issue #24)', () => {
  it('echoes an allowed origin and sets Vary', async () => {
    const up = await startUpstream((req, res) => res.end('{}'));
    const agent = await startAgent(agentConfig(up.url, { allowedOrigins: ['http://deck.example:5173'] }));
    const res = await fetch(`${agent.url}/health`, { headers: { Origin: 'http://deck.example:5173' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe('http://deck.example:5173');
    expect(res.headers.get('vary')).toMatch(/Origin/i);
  });

  it('rejects a foreign origin without reflecting it back', async () => {
    const up = await startUpstream((req, res) => res.end('{}'));
    const agent = await startAgent(agentConfig(up.url, { allowedOrigins: ['http://deck.example:5173'] }));
    const res = await fetch(`${agent.url}/health`, { headers: { Origin: 'http://evil.example' } });
    expect(res.status).toBe(403);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    expect((await res.json()).error).toMatch(/origin not allowed/);
  });

  it('lets header-less callers through and advertises no ACAO', async () => {
    const up = await startUpstream((req, res) => res.end('{}'));
    const agent = await startAgent(agentConfig(up.url, { allowedOrigins: ['http://deck.example:5173'] }));
    const res = await fetch(`${agent.url}/health`); // node fetch sends no Origin
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('keeps the wildcard when no allowlist is configured (compat)', async () => {
    const up = await startUpstream((req, res) => res.end('{}'));
    const agent = await startAgent(agentConfig(up.url));
    const res = await fetch(`${agent.url}/health`, { headers: { Origin: 'http://anything.example' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('treats opaque null origins as opt-in', async () => {
    const up = await startUpstream((req, res) => res.end('{}'));
    const strict = await startAgent(agentConfig(up.url, { allowedOrigins: ['http://deck.example:5173'] }));
    const denied = await fetch(`${strict.url}/health`, { headers: { Origin: 'null' } });
    expect(denied.status).toBe(403);
    const withNull = await startAgent(agentConfig(up.url, { allowedOrigins: ['null'] }));
    const allowed = await fetch(`${withNull.url}/health`, { headers: { Origin: 'null' } });
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get('access-control-allow-origin')).toBe('null');
  });

  it('answers preflights narrowly, and only for allowed origins', async () => {
    const up = await startUpstream((req, res) => res.end('{}'));
    const agent = await startAgent(agentConfig(up.url, { allowedOrigins: ['http://deck.example:5173'] }));
    const ok = await fetch(`${agent.url}/status/docker`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://deck.example:5173',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'authorization'
      }
    });
    expect(ok.status).toBe(204);
    expect(ok.headers.get('access-control-allow-origin')).toBe('http://deck.example:5173');
    expect(ok.headers.get('access-control-allow-methods')).toBe('GET');
    expect(ok.headers.get('access-control-allow-headers')).toBe('Authorization');
    const bad = await fetch(`${agent.url}/status/docker`, {
      method: 'OPTIONS',
      headers: { Origin: 'http://evil.example', 'Access-Control-Request-Method': 'GET' }
    });
    expect(bad.status).toBe(403);
  });
});

describe('pairing token over real HTTP (issues #18/#24)', () => {
  it('rejects missing and wrong tokens, accepts the right Bearer, keeps /health open', async () => {
    const up = await startUpstream((req, res) => {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end('{"ok":true}');
    });
    const agent = await startAgent(agentConfig(up.url, { pairingToken: 'sekret' }));
    const anon = await fetch(`${agent.url}/status/docker`);
    expect(anon.status).toBe(401);
    const wrong = await fetch(`${agent.url}/status/docker`, { headers: { Authorization: 'Bearer nope' } });
    expect(wrong.status).toBe(401);
    const good = await fetch(`${agent.url}/status/docker`, { headers: { Authorization: 'Bearer sekret' } });
    expect(good.status).toBe(200);
    expect(await good.json()).toEqual({ ok: true });
    const health = await fetch(`${agent.url}/health`);
    expect(health.status).toBe(200);
  });
});
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { openDatabase, runMigrations, MIGRATIONS } from '../server/db';
import { createOutbox } from '../server/outbox';
import { createNotifier } from '../server/notifier';
import { createAudit } from '../server/audit';

// Issue #97 acceptance: ntfy / Gotify / SMTP adapters with contract coverage
// for success, timeout, auth failure and retry; credentials stay server-side
// (admin config via injected getter) and never leak into errors or audits.
// Delivery targets ride the proven #44/#78 recipe: an allowlisted fake
// hostname whose lookup pins to 127.0.0.1, served by a local mock.

const BASE_MS = 1_700_000_000_000;
const cleanup = [];
let openServers = [];
afterEach(() => {
  while (openServers.length) {
    const server = openServers.pop();
    try { server.closeAllConnections?.(); } catch { /* already gone */ }
    try { server.close(); } catch { /* already gone */ }
  }
  while (cleanup.length) {
    const { db, dir } = cleanup.pop();
    try { db.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

let ruleSeq = 0;

function withNotifier(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'nodedeck-adapters-'));
  const db = openDatabase(dir);
  runMigrations(db, MIGRATIONS);
  let clock = BASE_MS;
  const audit = createAudit({ db, now: () => clock });
  const outbox = createOutbox({ db, audit, now: () => clock });
  const logger = { info: () => {} };
  const notifier = createNotifier({
    outbox, audit, logger,
    dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
    webhookAllowlist: ['notify.example.test'],
    ...overrides
  });
  cleanup.push({ db, dir });

  const ruleId = `rule-${++ruleSeq}`;
  const iso = new Date(clock).toISOString();
  db.prepare(
    'INSERT INTO event_rules (id, name, metric, operator, threshold, action, params, enabled, created_at, updated_at) ' +
    "VALUES (?, ?, 'latency_ms', 'gt', 500, 'notify', '{}', 1, ?, ?)"
  ).run(ruleId, `${ruleId}-name`, iso, iso);
  const firingId = Number(
    db.prepare('INSERT INTO rule_firings (rule_id, fired_at, sample_id, detail) VALUES (?, ?, 1, ?)')
      .run(ruleId, iso, '{}').lastInsertRowid
  );
  return { db, outbox, notifier, ruleId, firingId, advance: (ms) => { clock += ms; }, rowById: (id) => db.prepare('SELECT * FROM rule_outbox WHERE id = ?').get(id) };
}

function startHttp(handler) {
  const server = createHttpServer((req, res) => {
    let buf = '';
    req.on('data', (chunk) => { buf += chunk; });
    req.on('end', () => {
      const reply = handler({ method: req.method, url: req.url, headers: req.headers, body: buf }) || {};
      if (reply.hang) return; // never respond — timeout contract
      if (reply.status) res.writeHead(reply.status);
      res.end(reply.body != null ? String(reply.body) : 'ok');
    });
  });
  openServers.push(server);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function startSmtp({ authReply = '230 authenticated', silent = false } = {}) {
  const received = [];
  const server = createNetServer((socket) => {
    if (silent) return; // accept but never speak — timeout contract
    socket.write('220 mock ESMTP ready\r\n');
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      while (buf.includes('\r\n')) {
        const idx = buf.indexOf('\r\n');
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        received.push(line);
        if (line.startsWith('EHLO')) socket.write('250-mock\r\n250 HELP\r\n');
        else if (line === 'STARTTLS') socket.write('220 proceed\r\n');
        else if (line.startsWith('AUTH')) socket.write(authReply + '\r\n');
        else if (line.startsWith('MAIL FROM')) socket.write('250 accepted\r\n');
        else if (line.startsWith('RCPT TO')) socket.write('250 accepted\r\n');
        else if (line === 'DATA') socket.write('354 send it\r\n');
        else if (line === '.') socket.write('250 queued\r\n');
        else if (line === 'QUIT') { socket.write('221 bye\r\n'); socket.end(); }
      }
    });
  });
  openServers.push(server);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, received })));
}

describe('ntfy adapter (#97)', () => {
  it('publishes to <base>/<topic> with the right path, headers and body; success', async () => {
    const seen = [];
    const server = await startHttp((reqInfo) => { seen.push(reqInfo); return { status: 200 }; });
    const env = withNotifier({
      channelConfig: () => ({ ntfy: { url: `http://notify.example.test:${server.address().port}`, topic: 'alerts', token: 'ntfy-token', priority: 3, tags: ['warn', 'disk'] } })
    });
    const result = await env.notifier.testDelivery('ntfy', { title: 'API slow', body: { message: 'latency 900ms' } });
    expect(result.ok).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe('/alerts');
    expect(seen[0].headers['title']).toBe('API slow');
    expect(seen[0].headers['priority']).toBe('3');
    expect(seen[0].headers['tags']).toBe('warn,disk');
    expect(seen[0].headers['authorization']).toBe('Bearer ntfy-token');
    expect(seen[0].body).toBe('latency 900ms');
  });

  it('401 fails the delivery and the error never carries the token', async () => {
    const server = await startHttp(() => ({ status: 401, body: 'unauthorized' }));
    const env = withNotifier({
      channelConfig: () => ({ ntfy: { url: `http://notify.example.test:${server.address().port}`, topic: 'alerts', token: 'ntfy-token' } })
    });
    const result = await env.notifier.testDelivery('ntfy', { body: { message: 'x' } });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('401');
    expect(result.error).not.toContain('ntfy-token');
  });

  it('a hanging destination trips the hard timeout instead of blocking dispatch', async () => {
    const server = await startHttp(() => ({ hang: true })); // accepts, never replies
    const env = withNotifier({
      deliveryTimeoutMs: 80,
      channelConfig: () => ({ ntfy: { url: `http://notify.example.test:${server.address().port}`, topic: 'alerts' } })
    });
    const result = await env.notifier.testDelivery('ntfy', { body: { message: 'x' } });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/timed out/i);
  });

  it('topic sanitisation strips traversal characters', async () => {
    const seen = [];
    const server = await startHttp((reqInfo) => { seen.push(reqInfo); return { status: 200 }; });
    const env = withNotifier({ channelConfig: () => ({ ntfy: { url: `http://notify.example.test:${server.address().port}` } }) });
    await env.notifier.testDelivery('ntfy', { topic: '../etc/passwd', body: { message: 'x' } });
    expect(seen[0].url).toBe('/etc/passwd'); // dots stripped, slashes trimmed: hierarchy stays under base
  });

  it('caps payload size at 4096 chars', async () => {
    const seen = [];
    const server = await startHttp((reqInfo) => { seen.push(reqInfo); return { status: 200 }; });
    const env = withNotifier({ channelConfig: () => ({ ntfy: { url: `http://notify.example.test:${server.address().port}` } }) });
    await env.notifier.testDelivery('ntfy', { body: { message: 'a'.repeat(5000) } });
    expect(seen[0].body.length).toBe(4096);
  });

  it('retries through the outbox: failure backs off, requeue then delivers', async () => {
    let failing = true;
    const server = await startHttp(() => (failing ? { status: 503 } : { status: 200 }));
    const env = withNotifier({ channelConfig: () => ({ ntfy: { url: `http://notify.example.test:${server.address().port}`, topic: 'alerts' } }) });
    const { id } = env.outbox.enqueue({
      firingId: env.firingId, ruleId: env.ruleId, channel: 'ntfy',
      payload: { title: 'slow', body: { message: 'x' } }
    });
    const first = await env.notifier.dispatchOnce();
    expect(first).toMatchObject({ scanned: 1, delivered: 0, failed: 1 });
    const row = env.rowById(id);
    expect(row.status).toBe('pending'); // backoff, not dead — retry budget intact
    expect(row.attempts).toBe(1);
    // Inside the backoff window the row is NOT due: an immediate re-dispatch scans nothing.
    const blocked = await env.notifier.dispatchOnce();
    expect(blocked).toMatchObject({ scanned: 0, delivered: 0, failed: 0 });
    failing = false;
    env.advance(2000); // past BACKOFF_BASE_MS (1s) — indeterminate-response retry contract (#97)
    const second = await env.notifier.dispatchOnce();
    expect(second).toMatchObject({ scanned: 1, delivered: 1, failed: 0 });
    expect(env.rowById(id).status).toBe('delivered');
  });
});

describe('gotify adapter (#97)', () => {
  it('POSTs /message with the app token header and JSON payload', async () => {
    const seen = [];
    const server = await startHttp((reqInfo) => { seen.push(reqInfo); return { status: 200 }; });
    const env = withNotifier({ channelConfig: () => ({ gotify: { url: `http://notify.example.test:${server.address().port}`, token: 'gotify-token' } }) });
    const result = await env.notifier.testDelivery('gotify', { title: 'API slow', body: { message: 'latency 900ms' } });
    expect(result.ok).toBe(true);
    expect(seen[0].url).toBe('/message');
    expect(seen[0].headers['x-gotify-token']).toBe('gotify-token');
    const payload = JSON.parse(seen[0].body);
    expect(payload).toMatchObject({ title: 'API slow', message: 'latency 900ms', priority: 5 });
  });

  it('missing app token fails the row with a credential-free message', async () => {
    const env = withNotifier({ channelConfig: () => ({ gotify: { url: 'http://notify.example.test:9' } }) });
    const result = await env.notifier.testDelivery('gotify', { body: { message: 'x' } });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/app token/i);
  });

  it('401 fails and redacts the token', async () => {
    const server = await startHttp(() => ({ status: 401 }));
    const env = withNotifier({ channelConfig: () => ({ gotify: { url: `http://notify.example.test:${server.address().port}`, token: 'gotify-token' } }) });
    const result = await env.notifier.testDelivery('gotify', { body: { message: 'x' } });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('401');
    expect(result.error).not.toContain('gotify-token');
  });
});

describe('email adapter (#97)', () => {
  const smtpConfig = (port) => ({ email: { host: '127.0.0.1', port, startTLS: false, user: 'ops', pass: 'hunter2', from: 'alerts@nodedeck.local', to: ['oncall@nodedeck.local'] } });

  it('delivers via the SMTP conversation; success', async () => {
    const smtp = await startSmtp();
    const env = withNotifier({ channelConfig: () => smtpConfig(smtp.port) });
    const result = await env.notifier.testDelivery('email', { title: 'API slow', body: { message: 'latency 900ms' } });
    expect(result.ok).toBe(true);
    expect(smtp.received).toContain('MAIL FROM:<alerts@nodedeck.local>');
    expect(smtp.received).toContain('RCPT TO:<oncall@nodedeck.local>');
    expect(smtp.received.some((line) => line.startsWith('Subject: API slow'))).toBe(true);
    expect(smtp.received.some((line) => line.includes('latency 900ms'))).toBe(true);
  });

  it('AUTH failure surfaces as a reply-code error without credentials', async () => {
    const smtp = await startSmtp({ authReply: '535 username/password invalid' });
    const env = withNotifier({ channelConfig: () => smtpConfig(smtp.port) });
    const result = await env.notifier.testDelivery('email', { body: { message: 'x' } });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('535');
    expect(result.error).not.toContain('hunter2');
  });

  it('silent server trips the per-step timeout (injected)', async () => {
    const smtp = await startSmtp({ silent: true });
    const env = withNotifier({ emailTimeoutMs: 80, channelConfig: () => smtpConfig(smtp.port) });
    const result = await env.notifier.testDelivery('email', { body: { message: 'x' } });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/timed out/i);
  });

  it('missing admin config fails closed', async () => {
    const env = withNotifier({ channelConfig: () => ({}) });
    const result = await env.notifier.testDelivery('email', { body: { message: 'x' } });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/SMTP host/i);
  });
});

describe('channel registry (#97)', () => {
  it('registers log, webhook, ntfy, gotify and email', () => {
    const env = withNotifier();
    expect(env.notifier.channelNames()).toEqual(expect.arrayContaining(['log', 'webhook', 'ntfy', 'gotify', 'email']));
  });

  it('unknown channel test-delivery reports failure without throwing', async () => {
    const env = withNotifier();
    const result = await env.notifier.testDelivery('pager-dance', {});
    expect(result).toEqual({ ok: false, error: 'Unknown channel' });
  });
});

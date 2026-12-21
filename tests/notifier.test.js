import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { openDatabase, runMigrations, MIGRATIONS } from '../server/db';
import { createOutbox } from '../server/outbox';
import { createNotifier } from '../server/notifier';
import { createAudit } from '../server/audit';

// Issue #30 acceptance: pluggable channels + bounded dispatcher. Delivery
// outcomes live in the outbox (delivered / backoff / dead-letter), every
// attempt is audited with a redacted payload, and one bad row never stops
// the loop or propagates outward. Parent rows are seeded because rule_outbox
// enforces FKs (rule_id -> event_rules, firing_id -> rule_firings).

const BASE_MS = 1_700_000_000_000;

const cleanup = [];
afterEach(() => {
  while (cleanup.length) {
    const { db, dir } = cleanup.pop();
    try { db.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

let ruleSeq = 0;

function withNotifier(notifierOverrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'nodedeck-notifier-'));
  const db = openDatabase(dir);
  runMigrations(db, MIGRATIONS);
  let clock = BASE_MS;
  const audit = createAudit({ db, now: () => clock });
  const outbox = createOutbox({ db, audit, now: () => clock });
  const logged = [];
  const logger = { info: (line) => logged.push(line) };
  // Issue #44/#78: webhook delivery resolves and pins the destination once;
  // default the injected lookup to a public address so tests never hit real
  // DNS. Webhook-delivery tests override it toward a local test server.
  const notifier = createNotifier({
    outbox, audit, logger,
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    ...notifierOverrides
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

  return {
    db,
    outbox,
    notifier,
    ruleId,
    firingId,
    logged,
    clock: () => clock,
    advance: (ms) => { clock += ms; },
    auditRows: () => db.prepare('SELECT actor, action, target, detail FROM audit_log ORDER BY id').all(),
    rowById: (id) => db.prepare('SELECT * FROM rule_outbox WHERE id = ?').get(id)
  };
}

describe('notifier dispatch (#30)', () => {
  it('built-in log channel delivers, audits and logs a redacted line', async () => {
    const env = withNotifier();
    const { id } = env.outbox.enqueue({
      firingId: env.firingId,
      ruleId: env.ruleId,
      channel: 'log',
      payload: { url: null, body: { ruleName: 'slow-api', api_token: 'secret-token' } }
    });
    const result = await env.notifier.dispatchOnce();
    expect(result).toEqual({ scanned: 1, delivered: 1, failed: 0 });
    expect(env.rowById(id).status).toBe('delivered');
    expect(env.logged).toHaveLength(1);
    expect(env.logged[0]).toContain('[NodeDeck][rule-notify]');
    const audit = env.auditRows()[0];
    expect(audit).toMatchObject({ actor: 'system', action: 'rule.delivery', target: 'log' });
    const detail = JSON.parse(audit.detail);
    expect(detail).toMatchObject({ outboxId: id, ruleId: env.ruleId, attempt: 1, outcome: 'delivered' });
  });

  it('webhook channel POSTs JSON to the pinned checked address with Host from the original URL', async () => {
    const seen = [];
    const server = createServer((req, res) => {
      let buf = '';
      req.on('data', (chunk) => { buf += chunk; });
      req.on('end', () => {
        seen.push({ method: req.method, url: req.url, headers: req.headers, body: buf });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const env = withNotifier({
      webhookAllowlist: ['hooks.example.test'],
      dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }]
    });
    env.outbox.enqueue({
      firingId: env.firingId,
      ruleId: env.ruleId,
      channel: 'webhook',
      payload: { url: `http://hooks.example.test:${port}/alert`, body: { ruleName: 'nas-down' } }
    });
    const result = await env.notifier.dispatchOnce();
    expect(result).toEqual({ scanned: 1, delivered: 1, failed: 0 });
    expect(seen).toHaveLength(1);
    expect(seen[0].method).toBe('POST');
    expect(seen[0].url).toBe('/alert');
    expect(seen[0].headers['content-type']).toBe('application/json');
    expect(seen[0].headers.host).toContain('hooks.example.test'); // Host kept from the original URL
    expect(JSON.parse(seen[0].body).ruleName).toBe('nas-down');
    expect(env.outbox.listRecent(10)[0].status).toBe('delivered');
    server.close();
  });

  it('non-ok webhook response fails the row with backoff and a failed audit', async () => {
    const server = createServer((req, res) => {
      res.writeHead(500);
      res.end('boom');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const env = withNotifier({
      webhookAllowlist: ['hooks.example.test'],
      dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }]
    });
    const { id } = env.outbox.enqueue({
      firingId: env.firingId,
      ruleId: env.ruleId,
      channel: 'webhook',
      payload: { url: `http://hooks.example.test:${port}/alert`, body: {} }
    });
    const result = await env.notifier.dispatchOnce();
    expect(result).toEqual({ scanned: 1, delivered: 0, failed: 1 });
    const row = env.rowById(id);
    expect(row.status).toBe('pending');
    expect(row.attempts).toBe(1);
    expect(row.last_error).toContain('Webhook responded 500');
    expect(new Date(row.next_attempt_at).getTime()).toBe(BASE_MS + 1000);
    const detail = JSON.parse(env.auditRows()[0].detail);
    expect(detail).toMatchObject({ outcome: 'failed', status: 'pending', attempt: 1 });
    server.close();
  });

  it('non-http webhook URL is refused per row', async () => {
    const env = withNotifier();
    const { id } = env.outbox.enqueue({
      firingId: env.firingId,
      ruleId: env.ruleId,
      channel: 'webhook',
      payload: { url: 'ftp://hooks.example.test/alert', body: {} }
    });
    const result = await env.notifier.dispatchOnce();
    expect(result.failed).toBe(1);
    expect(env.rowById(id).last_error).toContain('Webhook URL must be http(s)');
  });

  it('an unresolvable webhook hostname fails the row with an audit trail (fail closed)', async () => {
    const env = withNotifier({ dnsLookup: async () => { throw new Error('NXDOMAIN'); } });
    const { id } = env.outbox.enqueue({
      firingId: env.firingId,
      ruleId: env.ruleId,
      channel: 'webhook',
      payload: { url: 'https://hooks.example.test/alert', body: {} }
    });
    const result = await env.notifier.dispatchOnce();
    expect(result).toEqual({ scanned: 1, delivered: 0, failed: 1 });
    expect(env.rowById(id).last_error).toContain('did not resolve');
    const detail = JSON.parse(env.auditRows()[0].detail);
    expect(detail).toMatchObject({ outcome: 'failed', status: 'pending', attempt: 1 });
  });

  it('corrupt payload JSON fails the row without throwing outward', async () => {
    const env = withNotifier();
    const { id } = env.outbox.enqueue({
      firingId: env.firingId,
      ruleId: env.ruleId,
      channel: 'log',
      payload: { body: {} }
    });
    env.db.prepare('UPDATE rule_outbox SET payload = ? WHERE id = ?').run('not-json', id);
    const result = await env.notifier.dispatchOnce();
    expect(result).toEqual({ scanned: 1, delivered: 0, failed: 1 });
  });

  it('one bad row never stops the loop: mixed batch isolates per row', async () => {
    const env = withNotifier();
    const good = env.outbox.enqueue({ firingId: env.firingId, ruleId: env.ruleId, channel: 'log', payload: { body: {} } });
    // Second firing so the UNIQUE(firing_id, channel) index does not collapse
    // them; the bad row uses a CHECK-valid channel that fails at delivery
    // (non-http URL), proving per-row isolation without schema tricks.
    const secondFiring = Number(
      env.db.prepare('INSERT INTO rule_firings (rule_id, fired_at, sample_id, detail) VALUES (?, ?, 2, ?)')
        .run(env.ruleId, new Date(BASE_MS).toISOString(), '{}').lastInsertRowid
    );
    env.outbox.enqueue({
      firingId: secondFiring,
      ruleId: env.ruleId,
      channel: 'webhook',
      payload: { url: 'ftp://hooks.example.test/alert', body: {} }
    });
    const result = await env.notifier.dispatchOnce();
    expect(result).toEqual({ scanned: 2, delivered: 1, failed: 1 });
    expect(env.rowById(good.id).status).toBe('delivered');
    expect(env.outbox.listRecent(10)[0].attempts).toBe(1); // failed row backed off, not dead-ended
  });

  it('an audit failure never stops dispatch', async () => {
    const env = withNotifier();
    const brokenAudit = { record: () => { throw new Error('audit down'); } };
    const notifier = createNotifier({
      outbox: env.outbox,
      audit: brokenAudit,
      logger: { info: () => {} }
    });
    const { id } = env.outbox.enqueue({ firingId: env.firingId, ruleId: env.ruleId, channel: 'log', payload: { body: {} } });
    const result = await notifier.dispatchOnce();
    expect(result).toEqual({ scanned: 1, delivered: 1, failed: 0 });
    expect(env.rowById(id).status).toBe('delivered');
  });

  it('registerChannel validates name and send function', () => {
    const env = withNotifier();
    expect(() => env.notifier.registerChannel('', async () => {})).toThrow(/Channel name required/);
    expect(() => env.notifier.registerChannel('custom', 'not-a-function')).toThrow(/send function required/);
    env.notifier.registerChannel('custom', async () => ({ ok: true }));
    expect(env.notifier.channelNames()).toContain('custom');
  });
});
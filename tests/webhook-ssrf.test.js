import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { openDatabase, runMigrations, MIGRATIONS } from '../server/db';
import { createOutbox } from '../server/outbox';
import { createNotifier } from '../server/notifier';
import { createAudit } from '../server/audit';
import { createRuleEngine, RuleError } from '../server/rules';
import { validateWebhookUrl, resolveAndCheckDestination, isPrivateAddress } from '../server/webhookPolicy';

// Issue #44 acceptance: webhook destinations are restricted against
// authenticated SSRF. Save time: WHATWG parsing, no embedded credentials,
// literal internal addresses need an admin allowlist entry. Delivery time:
// hostnames are resolved and internal addresses rejected unless allowlisted,
// redirects are not followed, and the hard timeout remains.

const BASE_MS = 1_700_000_000_000;
const PUBLIC_IP = { address: '93.184.216.34', family: 4 };

const cleanup = [];
afterEach(() => {
  while (cleanup.length) {
    const { db, dir } = cleanup.pop();
    try { db.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('save-time destination validation (#44)', () => {
  it('accepts plain http(s) URLs and rejects schemes, credentials and malformed hosts', () => {
    expect(validateWebhookUrl('https://hooks.example.org/alert')).toBe('https://hooks.example.org/alert');
    expect(() => validateWebhookUrl('ftp://hooks.example.org/x')).toThrow(/http\(s\)/);
    expect(() => validateWebhookUrl('https://user:pass@hooks.example.org/x')).toThrow(/credentials/i);
    expect(() => validateWebhookUrl('not a url')).toThrow();
  });

  it('blocks literal internal addresses unless an admin allowlists them', () => {
    for (const bad of ['http://127.0.0.1:8080/hook', 'http://[::1]/x', 'http://169.254.169.254/latest/meta-data', 'http://10.1.2.3/hook', 'http://192.168.1.9/x']) {
      expect(() => validateWebhookUrl(bad), bad).toThrow(/internal address/i);
    }
    // Explicit administrator approval re-opens the internal endpoint.
    expect(validateWebhookUrl('http://10.1.2.3:8080/hook', ['10.1.2.3'])).toBe('http://10.1.2.3:8080/hook');
  });

  it('classifies internal vs public addresses correctly', () => {
    expect(isPrivateAddress('127.0.0.1')).toBe(true);
    expect(isPrivateAddress('10.0.0.1')).toBe(true);
    expect(isPrivateAddress('172.16.5.5')).toBe(true);
    expect(isPrivateAddress('192.168.0.1')).toBe(true);
    expect(isPrivateAddress('169.254.169.254')).toBe(true);
    expect(isPrivateAddress('100.64.0.1')).toBe(true);
    expect(isPrivateAddress('::1')).toBe(true);
    expect(isPrivateAddress('fd00::1')).toBe(true);
    expect(isPrivateAddress('fe80::1')).toBe(true);
    expect(isPrivateAddress('8.8.8.8')).toBe(false);
    expect(isPrivateAddress('2001:4860:4860::8888')).toBe(false);
    expect(isPrivateAddress('garbage')).toBe(true); // fail closed
  });

  it('the rule engine refuses SSRF-shaped webhook URLs at save time', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nodedeck-ssrf-'));
    const db = openDatabase(dir);
    runMigrations(db, MIGRATIONS);
    cleanup.push({ db, dir });
    const engine = createRuleEngine({ db, now: () => BASE_MS, listServices: () => [] });
    const base = { metric: 'state', operator: 'eq', threshold: 'down' };
    expect(() => engine.createRule({ ...base, name: 'meta', params: { channel: 'webhook', url: 'http://169.254.169.254/latest/meta-data' } })).toThrow(RuleError);
    expect(() => engine.createRule({ ...base, name: 'creds', params: { channel: 'webhook', url: 'https://u:p@hooks.example.org/x' } })).toThrow(RuleError);
    const ok = engine.createRule({ ...base, name: 'good', params: { channel: 'webhook', url: 'https://hooks.example.org/x' } });
    expect(ok.name).toBe('good');
  });
});

describe('delivery-time destination checks (#44)', () => {
  it('resolves hostnames and rejects internal resolved addresses before any socket is opened', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nodedeck-ssrf-'));
    const db = openDatabase(dir);
    runMigrations(db, MIGRATIONS);
    cleanup.push({ db, dir });
    const audit = createAudit({ db, now: () => BASE_MS });
    const outbox = createOutbox({ db, now: () => BASE_MS });
    let lookups = 0;
    const notifier = createNotifier({
      outbox, audit,
      logger: { info: () => {} },
      dnsLookup: async () => { lookups += 1; return [{ address: '127.0.0.1', family: 4 }]; }
    });
    const iso = new Date(BASE_MS).toISOString();
    db.prepare('INSERT INTO event_rules (id, name, metric, operator, threshold, action, params, enabled, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run('r1', 'r1', 'latency_ms', 'gt', 500, 'notify', '{}', 1, iso, iso);
    const firingId = Number(db.prepare('INSERT INTO rule_firings (rule_id, fired_at, sample_id, detail) VALUES (?, ?, 1, ?)').run('r1', iso, '{}').lastInsertRowid);
    const { id } = outbox.enqueue({ firingId, ruleId: 'r1', channel: 'webhook', payload: { url: 'https://evil.example.org/hook', body: { ruleName: 'x' } } });
    const result = await notifier.dispatchOnce();
    expect(result).toMatchObject({ scanned: 1, delivered: 0, failed: 1 });
    expect(lookups).toBe(1); // checked once, rejected — no delivery path ran
    const row = db.prepare('SELECT status, attempts FROM rule_outbox WHERE id = ?').get(id);
    expect(row.status).toBe('pending'); // backoff, not delivered
    expect(row.attempts).toBe(1);
  });

  it('an allowlisted hostname may resolve to an internal address; the socket is pinned to it and redirects are not followed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nodedeck-ssrf-'));
    const db = openDatabase(dir);
    runMigrations(db, MIGRATIONS);
    cleanup.push({ db, dir });
    const audit = createAudit({ db, now: () => BASE_MS });
    const outbox = createOutbox({ db, now: () => BASE_MS });
    const seenPaths = [];
    const server = createServer((req, res) => {
      seenPaths.push(req.url);
      res.writeHead(302, { location: '/second' });
      res.end('redirect');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    let lookups = 0;
    const notifier = createNotifier({
      outbox, audit,
      logger: { info: () => {} },
      webhookAllowlist: ['internal.wiki.local'],
      // Deliberately points at the test server: delivery succeeding proves the
      // socket used the pre-checked address instead of re-resolving DNS.
      dnsLookup: async () => { lookups += 1; return [{ address: '127.0.0.1', family: 4 }]; }
    });
    const iso = new Date(BASE_MS).toISOString();
    db.prepare('INSERT INTO event_rules (id, name, metric, operator, threshold, action, params, enabled, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run('r2', 'r2', 'latency_ms', 'gt', 500, 'notify', '{}', 1, iso, iso);
    const firingId = Number(db.prepare('INSERT INTO rule_firings (rule_id, fired_at, sample_id, detail) VALUES (?, ?, 1, ?)').run('r2', iso, '{}').lastInsertRowid);
    outbox.enqueue({ firingId, ruleId: 'r2', channel: 'webhook', payload: { url: `http://internal.wiki.local:${port}/hook`, body: { ruleName: 'y' } } });
    const result = await notifier.dispatchOnce();
    // The 3xx fails the row instead of being followed to an unvalidated URL.
    expect(result).toMatchObject({ scanned: 1, delivered: 0, failed: 1 });
    expect(seenPaths).toEqual(['/hook']); // redirect target never requested
    expect(lookups).toBe(1); // DNS consulted once; the socket was pinned to it
    server.close();
  });

  it('resolveAndCheckDestination fails closed on unresolvable hostnames and returns the checked address', async () => {
    await expect(resolveAndCheckDestination('https://nx.example.org/hook', { lookup: async () => { throw new Error('NXDOMAIN'); } }))
      .rejects.toThrow(/resolve/i);
    const result = await resolveAndCheckDestination('https://ok.example.org/hook', { lookup: async () => [PUBLIC_IP] });
    expect(result.url.toString()).toBe('https://ok.example.org/hook');
    expect(result.address).toBe('93.184.216.34'); // the address delivery must pin to
  });

  it('issue #78 rebinding stub: DNS answers change between checks, yet the socket lands on the checked IP exactly once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nodedeck-ssrf-'));
    const db = openDatabase(dir);
    runMigrations(db, MIGRATIONS);
    cleanup.push({ db, dir });
    const audit = createAudit({ db, now: () => BASE_MS });
    const outbox = createOutbox({ db, now: () => BASE_MS });
    const seen = [];
    const server = createServer((req, res) => {
      seen.push({ url: req.url, host: req.headers.host });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    let lookups = 0;
    const notifier = createNotifier({
      outbox, audit,
      logger: { info: () => {} },
      webhookAllowlist: ['rebind.example.test'],
      // A hostile resolver would swap answers between check and connect; the
      // pinning hook ignores every later resolution and returns only this IP.
      dnsLookup: async () => {
        lookups += 1;
        return [{ address: '127.0.0.1', family: 4 }, PUBLIC_IP];
      }
    });
    const iso = new Date(BASE_MS).toISOString();
    db.prepare('INSERT INTO event_rules (id, name, metric, operator, threshold, action, params, enabled, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run('r3', 'r3', 'latency_ms', 'gt', 500, 'notify', '{}', 1, iso, iso);
    const firingId = Number(db.prepare('INSERT INTO rule_firings (rule_id, fired_at, sample_id, detail) VALUES (?, ?, 1, ?)').run('r3', iso, '{}').lastInsertRowid);
    outbox.enqueue({ firingId, ruleId: 'r3', channel: 'webhook', payload: { url: `http://rebind.example.test:${port}/hook`, body: { ruleName: 'z' } } });
    const result = await notifier.dispatchOnce();
    expect(result).toMatchObject({ scanned: 1, delivered: 1, failed: 0 });
    // Delivery reached the test server — real DNS for this hostname could never
    // point there, proving the connection used the pre-checked address.
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe(`/hook`);
    expect(seen[0].host).toContain('rebind.example.test'); // Host header kept from the original URL
    expect(lookups).toBe(1); // never re-resolved at connect time
    server.close();
  });
});

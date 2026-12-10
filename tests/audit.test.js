import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

// Issue #16 acceptance: audit log — newest-first listing, bounded pagination,
// sensitive-key redaction at any depth and a serialized-detail length cap.
const require = createRequire(import.meta.url);
const { openDatabase, runMigrations, MIGRATIONS } = require('../server/db.js');
const { createAudit, redactDetail, DETAIL_MAX_CHARS } = require('../server/audit.js');

const cleanup = [];

afterEach(() => {
  while (cleanup.length) {
    const { db, dir } = cleanup.pop();
    try { db.close(); } catch { /* already closed */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

function openTemp() {
  const dir = mkdtempSync(join(tmpdir(), 'nodedeck-audit-'));
  const db = openDatabase(dir);
  runMigrations(db, MIGRATIONS);
  cleanup.push({ db, dir });
  return { db, dir };
}

const BASE_MS = 1_700_000_000_000;
let clockMs = BASE_MS;
const fixedNow = () => clockMs;
function advance(ms) { clockMs += ms; }

describe('audit record and listing', () => {
  it('records events and lists them newest-first', () => {
    const { db } = openTemp();
    const audit = createAudit({ db, now: fixedNow });
    const first = audit.record({ actor: 'admin', action: 'login', ip: '10.0.0.1' });
    advance(1000);
    const second = audit.record({ actor: 'admin', action: 'vault.set', target: 'db_password' });
    advance(1000);
    const third = audit.record({ actor: 'operator', action: 'vault.revoke', target: 'db_password' });

    expect(first.at).toBe(new Date(BASE_MS).toISOString());
    expect(second.at).toBe(new Date(BASE_MS + 1000).toISOString());
    expect(third.ip).toBeNull();
    expect(third.target).toBe('db_password');

    const rows = audit.list();
    expect(rows.map((row) => row.id)).toEqual([third.id, second.id, first.id]);
    expect(rows[0].action).toBe('vault.revoke');
    expect(rows[2].actor).toBe('admin');
  });

  it('clamps limit to 1..500', () => {
    const { db } = openTemp();
    const audit = createAudit({ db, now: fixedNow });
    for (let i = 0; i < 502; i += 1) {
      advance(1);
      audit.record({ actor: 'admin', action: `event_${i}` });
    }
    expect(audit.count()).toBe(502);
    expect(audit.list({ limit: 0 })).toHaveLength(1);
    expect(audit.list({ limit: -5 })).toHaveLength(1);
    expect(audit.list({ limit: 10_000 })).toHaveLength(500);
    expect(audit.list({ limit: 10 })[0].action).toBe('event_501');
    expect(audit.list()[0].id).toBe(502);
  });

  it('beforeId paginates strictly older ids', () => {
    const { db } = openTemp();
    const audit = createAudit({ db, now: fixedNow });
    const ids = [];
    for (let i = 0; i < 5; i += 1) {
      advance(1);
      ids.push(audit.record({ actor: 'admin', action: `event_${i}` }).id);
    }
    const page = audit.list({ beforeId: ids[2] });
    expect(page.map((row) => row.id)).toEqual([ids[1], ids[0]]);
    expect(audit.list({ beforeId: ids[0] })).toHaveLength(0);
  });

  it('count() tracks total rows', () => {
    const { db } = openTemp();
    const audit = createAudit({ db, now: fixedNow });
    expect(audit.count()).toBe(0);
    audit.record({ actor: 'admin', action: 'login' });
    audit.record({ actor: 'admin', action: 'logout' });
    audit.record({ actor: 'operator', action: 'vault.set' });
    expect(audit.count()).toBe(3);
    expect(audit.list()).toHaveLength(3);
  });
});

describe('redactDetail', () => {
  it('masks sensitive keys at any depth, regardless of type', () => {
    const detail = {
      user: 'alice',
      password: 'hunter2',
      api_token: 'tok_live_abc',
      nested: {
        client_secret: 'shhh',
        auth_header: 'Bearer x',
        deep: [{ password: 12345, port: 5432 }]
      },
      count: 7
    };
    const redacted = redactDetail(detail);
    expect(redacted.user).toBe('alice');
    expect(redacted.password).toBe('[redacted]');
    expect(redacted.api_token).toBe('[redacted]');
    expect(redacted.nested.client_secret).toBe('[redacted]');
    expect(redacted.nested.auth_header).toBe('[redacted]');
    expect(redacted.nested.deep[0].password).toBe('[redacted]');
    expect(redacted.nested.deep[0].port).toBe(5432);
    expect(redacted.count).toBe(7);
  });

  it('keeps primitives and arrays untouched otherwise', () => {
    expect(redactDetail('plain')).toBe('plain');
    expect(redactDetail(42)).toBe(42);
    expect(redactDetail(null)).toBeNull();
    expect(redactDetail([1, 'two', { keep: true, token: 'nope' }])).toEqual([1, 'two', { keep: true, token: '[redacted]' }]);
  });

  it('record() stores the redacted detail and caps it at 2000 chars', () => {
    const { db } = openTemp();
    const audit = createAudit({ db, now: fixedNow });

    const row = audit.record({
      actor: 'admin',
      action: 'vault.set',
      target: 'db_password',
      detail: { user: 'alice', password: 'hunter2', nested: { api_token: 'tok' } }
    });
    expect(JSON.parse(row.detail)).toEqual({
      user: 'alice',
      password: '[redacted]',
      nested: { api_token: '[redacted]' }
    });

    const capped = audit.record({ actor: 'admin', action: 'noisy', detail: 'x'.repeat(5000) });
    expect(capped.detail).toHaveLength(DETAIL_MAX_CHARS);
    const listed = audit.list({ limit: 1 })[0];
    expect(listed.detail).toHaveLength(DETAIL_MAX_CHARS);
  });

  it('null detail stays null', () => {
    const { db } = openTemp();
    const audit = createAudit({ db, now: fixedNow });
    const row = audit.record({ actor: 'admin', action: 'login' });
    expect(row.detail).toBeNull();
  });
});
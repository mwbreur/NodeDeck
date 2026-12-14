import { describe, expect, it, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { openDatabase, runMigrations, MIGRATIONS } = require('../server/db.js');
const {
  createAssistantApprovals,
  AssistantApprovalError,
  APPROVABLE_ACTIONS
} = require('../server/assistantApprovals.js');

const cleanup = [];
afterEach(() => {
  while (cleanup.length > 0) {
    const entry = cleanup.pop();
    try { entry.db.close(); } catch { /* already closed */ }
    try { rmSync(entry.dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

// A controllable clock so expiry can be tested without waiting.
function withApprovals() {
  const dir = mkdtempSync(join(tmpdir(), 'nodedeck-approvals-'));
  const db = openDatabase(dir);
  runMigrations(db, MIGRATIONS);
  let clock = 1_000_000;
  const approvals = createAssistantApprovals({ db, now: () => clock });
  cleanup.push({ db, dir });
  return { db, approvals, advance: (ms) => { clock += ms; }, clock: () => clock };
}

describe('assistant approvals store (issue #64)', () => {
  it('approve() mints a binding for {action, actor, role} with an expiry', () => {
    const { approvals } = withApprovals();
    const result = approvals.approve({ action: 'run_selftest', actor: 'michiel', role: 'admin' });
    expect(result.action).toBe('run_selftest');
    expect(result.actor).toBe('michiel');
    expect(result.role).toBe('admin');
    expect(typeof result.token).toBe('string');
    expect(result.token.length).toBeGreaterThan(0);
    expect(result.expiresAt).toBeDefined();
    expect(approvals.isApproved({ action: 'run_selftest', actor: 'michiel', role: 'admin' })).toBe(true);
  });

  it('isApproved() is false for a different actor', () => {
    const { approvals } = withApprovals();
    approvals.approve({ action: 'run_selftest', actor: 'michiel', role: 'admin' });
    expect(approvals.isApproved({ action: 'run_selftest', actor: 'someone-else', role: 'admin' })).toBe(false);
  });

  it('isApproved() is false for a different role', () => {
    const { approvals } = withApprovals();
    approvals.approve({ action: 'run_selftest', actor: 'michiel', role: 'admin' });
    expect(approvals.isApproved({ action: 'run_selftest', actor: 'michiel', role: 'operator' })).toBe(false);
  });

  it('isApproved() is false once the approval expires', () => {
    const { approvals, advance } = withApprovals();
    approvals.approve({ action: 'run_selftest', actor: 'michiel', role: 'admin' });
    advance(16 * 60 * 1000); // past the 15-minute TTL
    expect(approvals.isApproved({ action: 'run_selftest', actor: 'michiel', role: 'admin' })).toBe(false);
  });

  it('re-approving replaces the previous binding so only the newest counts', () => {
    const { approvals } = withApprovals();
    approvals.approve({ action: 'run_selftest', actor: 'alice', role: 'admin' });
    approvals.approve({ action: 'run_selftest', actor: 'bob', role: 'admin' });
    expect(approvals.isApproved({ action: 'run_selftest', actor: 'alice', role: 'admin' })).toBe(false);
    expect(approvals.isApproved({ action: 'run_selftest', actor: 'bob', role: 'admin' })).toBe(true);
  });

  it('revoke() drops the approval (kill switch)', () => {
    const { approvals } = withApprovals();
    approvals.approve({ action: 'run_selftest', actor: 'michiel', role: 'admin' });
    approvals.revoke({ action: 'run_selftest' });
    expect(approvals.isApproved({ action: 'run_selftest', actor: 'michiel', role: 'admin' })).toBe(false);
    expect(approvals.status('run_selftest').approved).toBe(false);
  });

  it('status() is masked and never includes the token', () => {
    const { approvals } = withApprovals();
    approvals.approve({ action: 'run_selftest', actor: 'michiel', role: 'admin' });
    const status = approvals.status('run_selftest');
    expect(status.approved).toBe(true);
    expect(status.expired).toBe(false);
    expect(status.actor).toBe('michiel');
    expect(status.role).toBe('admin');
    expect(status.token).toBeUndefined();
  });

  it('status() for an unapproved action reports approved=false', () => {
    const { approvals } = withApprovals();
    const status = approvals.status('run_selftest');
    expect(status.approved).toBe(false);
    expect(status.expired).toBe(false);
  });

  it('rejects unknown actions at approve() time', () => {
    const { approvals } = withApprovals();
    expect(() => approvals.approve({ action: 'drop_database', actor: 'michiel', role: 'admin' }))
      .toThrow(AssistantApprovalError);
    try {
      approvals.approve({ action: 'drop_database', actor: 'michiel', role: 'admin' });
    } catch (error) {
      expect(error.code).toBe('INVALID_ACTION');
    }
  });

  it('rejects a missing actor', () => {
    const { approvals } = withApprovals();
    expect(() => approvals.approve({ action: 'run_selftest', actor: '', role: 'admin' }))
      .toThrow(AssistantApprovalError);
  });

  it('approvals survive a database reopen (server-verified across restart)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nodedeck-approvals-persist-'));
    const db = openDatabase(dir);
    runMigrations(db, MIGRATIONS);
    const first = createAssistantApprovals({ db });
    first.approve({ action: 'run_selftest', actor: 'michiel', role: 'admin' });
    db.close();
    cleanup.push({ db, dir });

    const reopened = openDatabase(dir);
    const second = createAssistantApprovals({ db: reopened });
    expect(second.isApproved({ action: 'run_selftest', actor: 'michiel', role: 'admin' })).toBe(true);
    reopened.close();
  });

  it('requires a database handle', () => {
    expect(() => createAssistantApprovals({})).toThrow(AssistantApprovalError);
  });

  it('exposes the approvable action list', () => {
    expect(APPROVABLE_ACTIONS).toContain('run_selftest');
  });
});
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createDiagnostics } = require('../server/diagnostics.js');
const cleanup = [];

afterEach(() => {
  while (cleanup.length) rmSync(cleanup.pop(), { recursive: true, force: true });
});

function fixture(overrides = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'nodedeck-diagnostics-'));
  cleanup.push(dataDir);
  const now = Date.parse('2026-12-12T12:00:00.000Z');
  const defaults = {
    db: { prepare: vi.fn(() => ({ all: () => [{ integrity_check: 'ok' }] })) },
    dataDir,
    getServices: () => [{ id: 'router', name: 'Router', url: 'http://192.0.2.1/', intervalMs: 60_000 }],
    getLatestSamples: () => ({ router: { checkedAt: new Date(now - 30_000).toISOString() } }),
    getSchedulingMetrics: () => ({ ready: true, cycles: 4, inFlight: 0, failures: 0, postCycleFailures: 0 }),
    getSchemaVersion: () => 6,
    expectedSchemaVersion: 6,
    getOutboxStats: () => ({ pending: 0, dead: 0 }),
    listBackups: () => [{ createdAt: new Date(now - 60_000).toISOString() }],
    now: () => now
  };
  return createDiagnostics({ ...defaults, ...overrides });
}

describe('deterministic diagnostics', () => {
  it('returns a passing, evidence-backed report for a healthy installation', () => {
    const report = fixture().run();
    expect(report.status).toBe('pass');
    expect(report.summary.failure).toBe(0);
    expect(report.findings.find((finding) => finding.id === 'database.integrity').status).toBe('pass');
    expect(report.findings.find((finding) => finding.id === 'scheduler.readiness').status).toBe('pass');
    expect(report.findings.find((finding) => finding.id === 'probes.sample-freshness').status).toBe('pass');
  });

  it('reports database integrity failures without leaking database output', () => {
    const report = fixture({
      db: { prepare: () => ({ all: () => [{ integrity_check: 'corrupt SECRET_TOKEN' }] }) }
    }).run();
    const finding = report.findings.find((entry) => entry.id === 'database.integrity');
    expect(finding.status).toBe('failure');
    expect(JSON.stringify(finding)).not.toContain('SECRET_TOKEN');
  });

  it('reports scheduler, missing probe and notification delivery warnings', () => {
    const report = fixture({
      getSchedulingMetrics: () => ({ ready: false, failures: 2, postCycleFailures: 1 }),
      getLatestSamples: () => ({}),
      getOutboxStats: () => ({ pending: 80, dead: 2 })
    }).run();
    expect(report.status).toBe('warning');
    expect(report.findings.find((entry) => entry.id === 'scheduler.readiness').status).toBe('warning');
    expect(report.findings.find((entry) => entry.id === 'probes.initial-coverage').evidence.count).toBe(1);
    expect(report.findings.find((entry) => entry.id === 'notifications.outbox').status).toBe('warning');
  });

  it('does not expose service URLs or names in diagnostic evidence', () => {
    const report = fixture().run();
    const serialised = JSON.stringify(report);
    expect(serialised).not.toContain('192.0.2.1');
    expect(serialised).not.toContain('Router');
  });

  it('marks unavailable backup checks as not tested instead of claiming success', () => {
    const report = fixture({ listBackups: null }).run();
    expect(report.findings.find((entry) => entry.id === 'backups.availability').status).toBe('not_tested');
  });

  it('reports old backups and invalid service configuration', () => {
    const report = fixture({
      listBackups: () => [{ createdAt: '2026-11-01T00:00:00.000Z' }],
      getServices: () => [{ id: 'bad', name: '', url: 'not-a-url', intervalMs: 1000 }]
    }).run();
    expect(report.findings.find((entry) => entry.id === 'services.configuration').status).toBe('failure');
    expect(report.findings.find((entry) => entry.id === 'backups.freshness').status).toBe('warning');
  });
});

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runInThisContext } from 'node:vm';

// Issue #18 contract tests: the adapter SDK must enforce its acceptance
// criteria. integrations.js is a browser IIFE; load it into this context and
// test the contract without a browser.
const src = readFileSync(fileURLToPath(new URL('../integrations.js', import.meta.url)), 'utf8');
runInThisContext(src);
const I = globalThis.NodeDeckIntegrations;

describe('adapter contract (issue #18)', () => {
  it('exposes a versioned contract', () => {
    expect(I.VERSION).toBe(1);
  });

  it('every adapter declares capabilities and permissions', () => {
    for (const x of I.INTEGRATIONS) {
      expect(x.capabilities).toBeTruthy();
      expect(typeof x.capabilities.status).toBe('boolean');
      expect(typeof x.capabilities.metrics).toBe('boolean');
      expect(Array.isArray(x.capabilities.actions)).toBe(true);
      expect(Array.isArray(x.permissions)).toBe(true);
    }
  });

  it('an adapter cannot invoke an undeclared capability', () => {
    // All built-in adapters are read-only: they declare no actions.
    for (const x of I.INTEGRATIONS) {
      expect(I.canDo(x.id, 'action')).toBe(false);
      expect(() => I.requireCapability(x.id, 'action')).toThrow(/does not declare capability/);
    }
    // Declared capabilities are allowed.
    expect(I.canDo('docker', 'status')).toBe(true);
    expect(() => I.requireCapability('docker', 'status')).not.toThrow();
  });

  it('an unknown integration has no capabilities', () => {
    expect(I.canDo('nope', 'status')).toBe(false);
    expect(() => I.requireCapability('nope', 'status')).toThrow();
  });

  it('credentials are never part of settings or the manifest', () => {
    const s = I.emptySettings();
    expect(Object.keys(s)).toEqual(['agentUrl', 'enabled', 'baseUrls']);
    // migrateSettings keeps only known non-secret fields and drops secrets.
    const migrated = I.migrateSettings({
      agentUrl: 'http://x',
      token: 'secret',
      password: 'p',
      enabled: { docker: true },
      baseUrls: { docker: 'http://d' },
    });
    expect(migrated.token).toBeUndefined();
    expect(migrated.password).toBeUndefined();
    expect(migrated.enabled.docker).toBe(true);
    // The manifest carries no credentials.
    for (const x of I.INTEGRATIONS) {
      expect(x.token).toBeUndefined();
      expect(x.password).toBeUndefined();
    }
  });

  it('adapter failures and timeouts never block other integrations', async () => {
    // One integration's fetch fails; another succeeds. probeAll must still
    // resolve (never reject) so a single bad adapter cannot block the rest.
    const fetchImpl = (url) => {
      if (url.includes('bad')) return Promise.reject(new Error('network'));
      return Promise.resolve({
        status: 200,
        json: () => Promise.resolve({ status: 'up', summary: 'ok', details: [] }),
      });
    };
    const settings = I.emptySettings();
    settings.enabled = { docker: true, generic: true };
    settings.baseUrls = { docker: 'http://bad.example', generic: 'http://good.example' };
    const results = await I.probeAll(settings, fetchImpl);
    expect(results.length).toBe(2);
    const docker = results.find((r) => r.id === 'docker');
    const generic = results.find((r) => r.id === 'generic');
    expect(docker.state).toBe('blocked'); // failure isolated to this adapter
    expect(generic.state).toBe('up');     // other integration unaffected
  });
});
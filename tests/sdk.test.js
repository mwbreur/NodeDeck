import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sdk from '../sdk/sdk.js';

// Issue #37 acceptance: the SDK must fail safely — unsupported SDK versions,
// capability denials, oversized responses, timeouts and cancellation all throw
// stable SdkError codes instead of leaking raw failures into the dashboard.

const dirs = [];
function tempDir() {
  const d = mkdtempSync(join(tmpdir(), 'sdk-test-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function baseManifest(overrides) {
  return Object.assign({
    sdkVersion: 1,
    id: 'tiny',
    version: '1.0.0',
    capabilities: [],
  }, overrides);
}

function fakeFetch(res) {
  return async () => ({
    ok: res.ok !== false,
    status: res.status != null ? res.status : 200,
    headers: {
      get: (h) => (String(h).toLowerCase() === 'content-length' && res.contentLength != null)
        ? String(res.contentLength) : null,
    },
    text: async () => (res.text != null ? res.text : ''),
    body: null,
  });
}

describe('manifest validation', () => {
  it('accepts a minimal valid manifest', () => {
    const m = sdk.validateManifest(baseManifest());
    expect(m.id).toBe('tiny');
    expect(m.widgets).toEqual([]);
  });

  it('refuses unsupported SDK versions instead of guessing compatibility', () => {
    expect(() => sdk.validateManifest(baseManifest({ sdkVersion: 2 })))
      .toThrow(expect.objectContaining({ code: 'SDK_VERSION_UNSUPPORTED' }));
    expect(() => sdk.validateManifest(baseManifest({ sdkVersion: '1' })))
      .toThrow(expect.objectContaining({ code: 'SDK_VERSION_UNSUPPORTED' }));
  });

  it('rejects bad ids and versions', () => {
    expect(() => sdk.validateManifest(baseManifest({ id: 'Bad ID' })))
      .toThrow(expect.objectContaining({ code: 'INVALID_MANIFEST' }));
    expect(() => sdk.validateManifest(baseManifest({ version: '1.0' })))
      .toThrow(expect.objectContaining({ code: 'INVALID_MANIFEST' }));
  });

  it('rejects unknown capabilities and de-duplicates known ones', () => {
    expect(() => sdk.validateManifest(baseManifest({ capabilities: ['net.exec'] })))
      .toThrow(expect.objectContaining({ code: 'INVALID_CAPABILITY' }));
    const m = sdk.validateManifest(baseManifest({ capabilities: ['net.http.get', 'net.http.get'] }));
    expect(m.capabilities).toEqual(['net.http.get']);
  });

  it('rejects malformed config schemas and health checks', () => {
    expect(() => sdk.validateManifest(baseManifest({ configSchema: { x: { type: 'file' } } })))
      .toThrow(expect.objectContaining({ code: 'INVALID_CONFIG_SCHEMA' }));
    expect(() => sdk.validateManifest(baseManifest({ healthCheck: { timeoutMs: 0 } })))
      .toThrow(expect.objectContaining({ code: 'INVALID_HEALTHCHECK' }));
  });
});

describe('widget schema', () => {
  it('rejects unknown widget types and extra fields', () => {
    expect(() => sdk.validateManifest(baseManifest({
      capabilities: ['ui.widget.status'],
      widgets: [{ type: 'video-player', title: 'x' }],
    }))).toThrow(expect.objectContaining({ code: 'INVALID_WIDGET' }));
    expect(() => sdk.validateManifest(baseManifest({
      capabilities: ['ui.widget.status'],
      widgets: [{ type: 'status-card', title: 'x', onclick: 'alert(1)' }],
    }))).toThrow(expect.objectContaining({ code: 'INVALID_WIDGET' }));
  });

  it('requires the matching capability per widget kind', () => {
    expect(() => sdk.validateManifest(baseManifest({
      widgets: [{ type: 'status-card', title: 'x' }],
    }))).toThrow(expect.objectContaining({ code: 'WIDGET_CAPABILITY_REQUIRED' }));
    expect(() => sdk.validateManifest(baseManifest({
      capabilities: ['ui.widget.action'],
      widgets: [{ type: 'action', label: 'Restart', actionId: 'restart-x' }],
    }))).not.toThrow();
  });

  it('restricts link URLs to http(s)', () => {
    expect(() => sdk.validateManifest(baseManifest({
      capabilities: ['ui.widget.link'],
      widgets: [{ type: 'link', label: 'Docs', url: 'ftp://example.invalid/' }],
    }))).toThrow(expect.objectContaining({ code: 'INVALID_WIDGET' }));
  });
});

describe('config sanitisation', () => {
  const schema = {
    baseUrl: { type: 'string', required: true },
    port: { type: 'number', required: false, default: 8080 },
  };
  it('enforces required keys and types', () => {
    expect(() => sdk.validateConfig({}, schema))
      .toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));
    expect(() => sdk.validateConfig({ baseUrl: 5 }, schema))
      .toThrow(expect.objectContaining({ code: 'CONFIG_INVALID' }));
  });
  it('applies defaults and strips undeclared keys', () => {
    const out = sdk.validateConfig({ baseUrl: 'https://x.invalid/', evil: 'x' }, schema);
    expect(out).toEqual({ baseUrl: 'https://x.invalid/', port: 8080 });
  });
});

describe('capability-gated context', () => {
  const m = sdk.validateManifest(baseManifest({
    capabilities: ['net.http.get'],
    configSchema: { baseUrl: { type: 'string', required: true } },
  }));

  it('denies http when the capability was not granted, and logs the denial', () => {
    const events = [];
    const denied = sdk.validateManifest(baseManifest()); // no capabilities
    const ctx = sdk.createContext(denied, { log: (e) => events.push(e) });
    return ctx.httpGet('https://example.invalid/').then(
      () => { throw new Error('should have been denied'); },
      (err) => {
        expect(err.code).toBe('CAPABILITY_DENIED');
        expect(events.some((e) => e.event === 'capability.denied')).toBe(true);
      }
    );
  });

  it('rejects non-http schemes', async () => {
    const ctx = sdk.createContext(m, { config: { baseUrl: 'x' }, fetchImpl: fakeFetch({}) });
    await expect(ctx.httpGet('file:///etc/passwd')).rejects.toMatchObject({ code: 'INVALID_URL' });
  });

  it('returns parsed json and structured log events on success', async () => {
    const events = [];
    const ctx = sdk.createContext(m, {
      config: { baseUrl: 'x' },
      fetchImpl: fakeFetch({ text: '{"status":"ok"}' }),
      log: (e) => events.push(e),
    });
    const res = await ctx.httpGet('https://example.invalid/status');
    expect(res.ok).toBe(true);
    expect(res.json).toEqual({ status: 'ok' });
    expect(events.some((e) => e.event === 'http.get' && e.ok === true)).toBe(true);
  });

  it('reports non-2xx as ok:false instead of throwing', async () => {
    const ctx = sdk.createContext(m, {
      config: { baseUrl: 'x' },
      fetchImpl: fakeFetch({ ok: false, status: 503 }),
    });
    const res = await ctx.httpGet('https://example.invalid/status');
    expect(res).toMatchObject({ ok: false, status: 503 });
  });

  it('enforces the response-size limit (header and body paths)', async () => {
    const ctx = sdk.createContext(m, {
      config: { baseUrl: 'x' },
      maxResponseBytes: 10,
      fetchImpl: fakeFetch({ contentLength: 999 }),
    });
    await expect(ctx.httpGet('https://example.invalid/big')).rejects.toMatchObject({ code: 'RESPONSE_TOO_LARGE' });
    const ctx2 = sdk.createContext(m, {
      config: { baseUrl: 'x' },
      maxResponseBytes: 10,
      fetchImpl: fakeFetch({ text: '0123456789abcde' }),
    });
    await expect(ctx2.httpGet('https://example.invalid/big')).rejects.toMatchObject({ code: 'RESPONSE_TOO_LARGE' });
  });

  it('times out slow requests with HTTP_TIMEOUT', async () => {
    const ctx = sdk.createContext(m, {
      config: { baseUrl: 'x' },
      fetchImpl: () => new Promise(() => {}), // never settles
    });
    await expect(ctx.httpGet('https://example.invalid/slow', { timeoutMs: 20 }))
      .rejects.toMatchObject({ code: 'HTTP_TIMEOUT' });
  });

  it('cancels in-flight requests and pre-aborted signals with CANCELLED', async () => {
    const slowFetch = (url, opts) => new Promise((resolve, reject) => {
      void url;
      opts.signal.addEventListener('abort', () =>
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    });
    const ac = new AbortController();
    const ctx = sdk.createContext(m, { config: { baseUrl: 'x' }, fetchImpl: slowFetch, signal: ac.signal });
    const pending = ctx.httpGet('https://example.invalid/slow');
    ac.abort();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });

    const ac2 = new AbortController();
    ac2.abort();
    const ctx2 = sdk.createContext(m, { config: { baseUrl: 'x' }, fetchImpl: fakeFetch({}), signal: ac2.signal });
    await expect(ctx2.httpGet('https://example.invalid/x')).rejects.toMatchObject({ code: 'CANCELLED' });
  });
});

describe('probe runner', () => {
  it('rejects adapters without a probe function', async () => {
    await sdk.runProbe(baseManifest(), {}).catch((err) => {
      expect(err.code).toBe('INVALID_ADAPTER');
    });
    await expect(sdk.runProbe(baseManifest(), {})).rejects.toMatchObject({ code: 'INVALID_ADAPTER' });
  });

  it('enforces the health-check timeout as PROBE_TIMEOUT', async () => {
    const m = baseManifest({ healthCheck: { timeoutMs: 20 } });
    await expect(sdk.runProbe(m, { probe: () => new Promise(() => {}) }))
      .rejects.toMatchObject({ code: 'PROBE_TIMEOUT' });
  });

  it('validates the returned state against the dashboard taxonomy', async () => {
    await expect(sdk.runProbe(baseManifest(), { probe: async () => ({ state: 'exploded' }) }))
      .rejects.toMatchObject({ code: 'INVALID_PROBE_RESULT' });
  });

  it('caps details at MAX_DETAILS and coerces summaries', async () => {
    const many = Array.from({ length: 8 }, (_, i) => ({ label: 'd' + i, value: 'v' + i }));
    const result = await sdk.runProbe(baseManifest(), {
      probe: async () => ({ state: 'up', summary: 42, details: many }),
    });
    expect(result.summary).toBe('');
    expect(result.details).toHaveLength(sdk.MAX_DETAILS);
  });
});

describe('registry: approve / verify / uninstall', () => {
  const adapterCode = "'use strict';\nmodule.exports = { probe: async () => ({ state: 'up', summary: 'ok', details: [] }) };\n";

  it('installs with a recorded checksum and loads verified packages', async () => {
    const dir = tempDir();
    const installed = await sdk.installIntegration(dir, { manifest: baseManifest(), adapterCode });
    expect(installed.id).toBe('tiny');
    const { entries, rejected } = await sdk.loadInstalled(dir);
    expect(rejected).toEqual([]);
    expect(entries).toHaveLength(1);
    expect(entries[0].record.version).toBe('1.0.0');
  });

  it('rejects a tampered adapter with CHECKSUM_MISMATCH', async () => {
    const dir = tempDir();
    const installed = await sdk.installIntegration(dir, { manifest: baseManifest(), adapterCode });
    appendFileSync(installed.adapterPath, '\n// tampered after approval\n');
    const { entries, rejected } = await sdk.loadInstalled(dir);
    expect(entries).toEqual([]);
    expect(rejected).toEqual([{ id: 'tiny', reason: 'CHECKSUM_MISMATCH' }]);
  });

  it('refuses manifests targeting a newer SDK at load time', async () => {
    const dir = tempDir();
    await sdk.installIntegration(dir, { manifest: baseManifest(), adapterCode });
    writeFileSync(join(dir, 'tiny.manifest.json'), JSON.stringify(baseManifest({ sdkVersion: 2 })));
    const { entries, rejected } = await sdk.loadInstalled(dir);
    expect(entries).toEqual([]);
    expect(rejected[0].reason).toBe('SDK_VERSION_UNSUPPORTED');
  });

  it('uninstall removes files and the lock entry', async () => {
    const dir = tempDir();
    await sdk.installIntegration(dir, { manifest: baseManifest(), adapterCode });
    const { removed } = await sdk.uninstallIntegration(dir, 'tiny');
    expect(removed).toContain('tiny.manifest.json');
    expect(removed).toContain('tiny.adapter.js');
    const { entries } = await sdk.loadInstalled(dir);
    expect(entries).toEqual([]);
  });

  it('fails safe on a corrupt lock file', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'lock.json'), '{ not json');
    await expect(sdk.loadInstalled(dir)).rejects.toMatchObject({ code: 'LOCK_CORRUPT' });
  });
});
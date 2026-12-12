import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import sdk from '../sdk/sdk.js';

// Issue #37 contract harness: the shipped sample integration must pass the
// full adapter contract WITHOUT any core file being edited, unsupported SDK
// versions must fail safely through the same harness, and an integration
// without granted capabilities must not reach the network.

const require = createRequire(import.meta.url);
const exampleDir = fileURLToPath(new URL('../examples/sample-integration/', import.meta.url));
const manifest = JSON.parse(fs.readFileSync(path.join(exampleDir, 'sample.manifest.json'), 'utf8'));
const adapterCode = fs.readFileSync(path.join(exampleDir, 'sample.adapter.js'), 'utf8');
const adapter = require(path.join(exampleDir, 'sample.adapter.js'));

const dirs = [];
function tempDir() {
  const d = mkdtempSync(join(tmpdir(), 'sdk-contract-'));
  dirs.push(d);
  return d;
}
function join(a, b) { return path.join(a, b); }
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function fakeFetch(text, status) {
  return async () => ({
    ok: status == null || status < 400,
    status: status != null ? status : 200,
    headers: { get: () => null },
    text: async () => text,
    body: null,
  });
}

describe('sample integration contract', () => {
  it('the shipped manifest validates against SDK v1', () => {
    const m = sdk.validateManifest(manifest);
    expect(m.id).toBe('sample-echo');
    expect(m.sdkVersion).toBe(sdk.SDK_VERSION);
    expect(m.widgets[0]).toMatchObject({ type: 'status-card' });
  });

  it('probes a healthy endpoint to state "up" through the gated context', async () => {
    const result = await sdk.runProbe(manifest, adapter, {
      config: { baseUrl: 'https://svc.invalid/' },
      fetchImpl: fakeFetch(JSON.stringify({ status: 'ok', message: 'all good' })),
    });
    expect(result.state).toBe('up');
    expect(result.details).toContainEqual({ label: 'message', value: 'all good' });
  });

  it('degrades odd payloads to "unsupported" instead of throwing', async () => {
    const result = await sdk.runProbe(manifest, adapter, {
      config: { baseUrl: 'https://svc.invalid' },
      fetchImpl: fakeFetch('<html>not json</html>'),
    });
    expect(result.state).toBe('unsupported');
  });

  it('maps HTTP failure to state "down"', async () => {
    const result = await sdk.runProbe(manifest, adapter, {
      config: { baseUrl: 'https://svc.invalid' },
      fetchImpl: fakeFetch('', 500),
    });
    expect(result.state).toBe('down');
    expect(result.summary).toContain('500');
  });

  it('fails safely when the SDK version is unsupported', async () => {
    await expect(sdk.runProbe(Object.assign({}, manifest, { sdkVersion: 2 }), adapter, {
      config: { baseUrl: 'https://svc.invalid' },
      fetchImpl: fakeFetch('{}'),
    })).rejects.toMatchObject({ code: 'SDK_VERSION_UNSUPPORTED' });
  });

  it('cannot reach the network without the net.http.get grant', async () => {
    const stripped = Object.assign({}, manifest, { capabilities: [], widgets: [] });
    await expect(sdk.runProbe(stripped, adapter, {
      config: { baseUrl: 'https://svc.invalid' },
      fetchImpl: fakeFetch('{}'),
    })).rejects.toMatchObject({ code: 'CAPABILITY_DENIED' });
  });

  it('installs from the examples folder without touching core files, then verifies and probes', async () => {
    const dir = tempDir();
    const installed = await sdk.installIntegration(dir, { manifest, adapterCode });
    expect(installed.id).toBe('sample-echo');
    const { entries, rejected } = await sdk.loadInstalled(dir);
    expect(rejected).toEqual([]);
    expect(entries).toHaveLength(1);
    const result = await sdk.runProbe(entries[0].manifest, entries[0].adapter, {
      config: { baseUrl: 'https://svc.invalid' },
      fetchImpl: fakeFetch(JSON.stringify({ status: 'ok' })),
    });
    expect(result.state).toBe('up');
    await sdk.uninstallIntegration(dir, 'sample-echo');
    const after = await sdk.loadInstalled(dir);
    expect(after.entries).toEqual([]);
  });
});
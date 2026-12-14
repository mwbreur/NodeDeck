import { describe, expect, it, vi, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { openDatabase, runMigrations, MIGRATIONS } = require('../server/db.js');
const { createVault } = require('../server/vault.js');
const {
  createAssistantProviders,
  AssistantProviderError,
  MODES,
  API_KEY_VAULT_NAME
} = require('../server/assistantProviders.js');

const cleanup = [];
afterEach(() => {
  while (cleanup.length > 0) {
    const entry = cleanup.pop();
    try { entry.db.close(); } catch { /* already closed */ }
    try { rmSync(entry.dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

function withProviders(fetchImpl) {
  const dir = mkdtempSync(join(tmpdir(), 'nodedeck-providers-'));
  const db = openDatabase(dir);
  runMigrations(db, MIGRATIONS);
  const vault = createVault({ db, secretKey: 'test-secret-key-for-vault' });
  const providers = createAssistantProviders({ db, vault, fetchImpl });
  cleanup.push({ db, dir });
  return { db, vault, providers };
}

function fakeFetch(handler) {
  const calls = [];
  const impl = vi.fn(async (url, init) => {
    calls.push({ url, init });
    return handler(url, init);
  });
  return { impl, calls };
}

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(payload)
  };
}

const STUB_TOOLS = {
  registry: () => [{ name: 'list_services', description: 'list', role: 'viewer' }],
  run: () => ({ services: [] })
};

describe('assistant providers', () => {
  it('defaults to disabled with no provider configured', () => {
    const env = withProviders(fakeFetch(() => jsonResponse({})).impl);
    expect(env.providers.getSettings()).toEqual({
      mode: 'disabled', baseUrl: '', model: '', apiKeyConfigured: false
    });
    expect(env.providers.status().enabled).toBe(false);
    expect(env.providers.buildAgent(STUB_TOOLS)).toBeNull();
    expect(MODES).toEqual(['disabled', 'ollama', 'openai']);
  });

  it('rejects invalid modes, urls and models', () => {
    const env = withProviders(fakeFetch(() => jsonResponse({})).impl);
    expect(() => env.providers.setSettings({ mode: 'grok' }))
      .toThrow(AssistantProviderError);
    expect(() => env.providers.setSettings({ mode: 'ollama', baseUrl: 'not-a-url', model: 'm' }))
      .toThrow(/baseUrl must be a valid absolute URL/);
    expect(() => env.providers.setSettings({ mode: 'ollama', baseUrl: 'http://x/', model: '' }))
      .toThrow(/model must be a non-empty string/);
    expect(() => env.providers.setSettings({ mode: 'ollama', baseUrl: 'ftp://host/', model: 'm' }))
      .toThrow(/plain HTTP\(S\)/);
  });

  it('persists settings across instances and normalizes trailing slashes', () => {
    const env = withProviders(fakeFetch(() => jsonResponse({})).impl);
    env.providers.setSettings({ mode: 'ollama', baseUrl: 'http://127.0.0.1:11434///', model: 'llama3' });
    const reopened = createAssistantProviders({
      db: env.db, vault: env.vault, fetchImpl: fakeFetch(() => jsonResponse({})).impl
    });
    expect(reopened.getSettings()).toEqual({
      mode: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: 'llama3', apiKeyConfigured: false
    });
  });

  it('ollama mode posts /api/chat and parses message.content', async () => {
    const fetch = fakeFetch(() => jsonResponse({ message: { role: 'assistant', content: 'All good.' } }));
    const env = withProviders(fetch.impl);
    env.providers.setSettings({ mode: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: 'llama3' });
    const agent = env.providers.buildAgent(STUB_TOOLS);
    const result = await agent.ask({ message: 'Status?', userRole: 'viewer' });
    expect(result.reply).toBe('All good.');
    expect(fetch.calls[0].url).toBe('http://127.0.0.1:11434/api/chat');
    const body = JSON.parse(fetch.calls[0].init.body);
    expect(body.model).toBe('llama3');
    expect(body.stream).toBe(false);
    expect(Array.isArray(body.messages)).toBe(true);
  });

  it('openai mode holds the key in the vault and sends it only as an auth header', async () => {
    const fetch = fakeFetch(() => jsonResponse({ choices: [{ message: { content: 'Healthy.' } }] }));
    const env = withProviders(fetch.impl);
    env.providers.setSettings({
      mode: 'openai', baseUrl: 'https://provider.example/v1', model: 'gpt-x', apiKey: 'sk-secret-value'
    });
    // The plaintext never appears in settings or in the database rows.
    const settings = env.providers.getSettings();
    expect(settings.apiKeyConfigured).toBe(true);
    expect(JSON.stringify(settings)).not.toContain('sk-secret-value');
    const row = env.db.prepare('SELECT ciphertext FROM vault_entries WHERE name = ?').get(API_KEY_VAULT_NAME);
    expect(row.ciphertext).not.toContain('sk-secret-value');

    const agent = env.providers.buildAgent(STUB_TOOLS);
    const result = await agent.ask({ message: 'Status?', userRole: 'viewer' });
    expect(result.reply).toBe('Healthy.');
    expect(fetch.calls[0].url).toBe('https://provider.example/v1/chat/completions');
    expect(fetch.calls[0].init.headers.Authorization).toBe('Bearer sk-secret-value');
    expect(fetch.calls[0].init.body).not.toContain('sk-secret-value');
  });

  it('openai mode refuses without a vault-held key', () => {
    const env = withProviders(fakeFetch(() => jsonResponse({})).impl);
    env.providers.setSettings({ mode: 'openai', baseUrl: 'https://provider.example/v1', model: 'gpt-x' });
    expect(env.providers.status().apiKeyConfigured).toBe(false);
    expect(() => env.providers.buildProvider()).toThrow(/requires an API key/);
    expect(() => env.providers.buildAgent(STUB_TOOLS)).toThrow(AssistantProviderError);
  });

  it('removeApiKey revokes the vault entry', () => {
    const env = withProviders(fakeFetch(() => jsonResponse({})).impl);
    env.providers.setSettings({ mode: 'openai', baseUrl: 'https://p.example/v1', model: 'm', apiKey: 'sk-1' });
    env.providers.setSettings({ removeApiKey: true });
    expect(env.providers.getSettings().apiKeyConfigured).toBe(false);
    // Removing again is a no-op, not an error.
    expect(() => env.providers.setSettings({ removeApiKey: true })).not.toThrow();
  });

  it('non-OK responses surface as typed PROVIDER_ERROR', async () => {
    const fetch = fakeFetch(() => jsonResponse({ error: 'boom' }, 503));
    const env = withProviders(fetch.impl);
    env.providers.setSettings({ mode: 'ollama', baseUrl: 'http://localhost:11434', model: 'm' });
    // Provider adapters throw their own typed errors; the agent loop only
    // rewraps them as ASSISTANT_UNAVAILABLE at ask() time.
    await expect(env.providers.buildProvider()
      .complete([{ role: 'user', content: 'hi' }]))
      .rejects.toMatchObject({ code: 'PROVIDER_ERROR', status: 502 });
  });

  it('transport failures become PROVIDER_UNAVAILABLE', async () => {
    const fetch = fakeFetch(async () => { throw new Error('ECONNREFUSED'); });
    const env = withProviders(fetch.impl);
    env.providers.setSettings({ mode: 'ollama', baseUrl: 'http://localhost:11434', model: 'm' });
    await expect(env.providers.buildProvider()
      .complete([{ role: 'user', content: 'hi' }]))
      .rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', status: 502 });
  });

  it('oversized responses are refused before parsing with typed RESPONSE_TOO_LARGE', async () => {
    const fetch = fakeFetch(() => ({
      ok: true,
      status: 200,
      text: async () => 'x'.repeat(2 * 1024 * 1024)
    }));
    const env = withProviders(fetch.impl);
    env.providers.setSettings({ mode: 'ollama', baseUrl: 'http://localhost:11434', model: 'm' });
    await expect(env.providers.buildProvider()
      .complete([{ role: 'user', content: 'hi' }]))
      .rejects.toMatchObject({ code: 'RESPONSE_TOO_LARGE', status: 502 });
  });

  it('malformed JSON responses surface as PROVIDER_ERROR', async () => {
    const fetch = fakeFetch(() => ({ ok: true, status: 200, text: async () => '<html>' }));
    const env = withProviders(fetch.impl);
    env.providers.setSettings({ mode: 'ollama', baseUrl: 'http://localhost:11434', model: 'm' });
    await expect(env.providers.buildAgent(STUB_TOOLS)
      .ask({ message: 'hi', userRole: 'viewer' }))
      .rejects.toThrow(/malformed JSON/);
  });

  it('dependency validation rejects missing db or vault', () => {
    expect(() => createAssistantProviders({ fetchImpl: async () => ({}) }))
      .toThrow(/database handle/);
    const dir = mkdtempSync(join(tmpdir(), 'nodedeck-providers-'));
    const db = openDatabase(dir);
    cleanup.push({ db, dir });
    expect(() => createAssistantProviders({ db, fetchImpl: async () => ({}) }))
      .toThrow(/credential vault/);
  });
});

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
    expect(MODES).toEqual(['disabled', 'ollama', 'integrated', 'openai']);
});

  it('kill switch: mode back to disabled stops the agent with zero further outbound calls', async () => {
    const fetch = fakeFetch(() => jsonResponse({ message: { role: 'assistant', content: 'ok' } }));
    const env = withProviders(fetch.impl);
    env.providers.setSettings({ mode: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: 'llama3' });
    const agent = env.providers.buildAgent(STUB_TOOLS);
    await agent.ask({ message: 'Status?', userRole: 'viewer' });
    expect(fetch.calls.length).toBe(1);

    // Issue #52 security: the global kill switch must take effect on the next
    // request without a restart — no agent, no outbound calls.
    env.providers.setSettings({ mode: 'disabled' });
    expect(env.providers.buildAgent(STUB_TOOLS)).toBeNull();
    expect(env.providers.status().enabled).toBe(false);
    expect(fetch.calls.length).toBe(1);

    // A freshly constructed instance (simulating a restart) also sees disabled.
    const reopened = createAssistantProviders({
      db: env.db, vault: env.vault, fetchImpl: fetch.impl
    });
    expect(reopened.buildAgent(STUB_TOOLS)).toBeNull();
    expect(fetch.calls.length).toBe(1);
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

  it('integrated mode posts loopback /chat/completions with no API key', async () => {
    const fetch = fakeFetch(() => jsonResponse({ choices: [{ message: { content: 'All probes healthy.' } }] }));
    const env = withProviders(fetch.impl);
    env.providers.setSettings({ mode: 'integrated', baseUrl: 'http://127.0.0.1:8081/v1', model: 'qwen3-4b' });
    expect(env.providers.getSettings().apiKeyConfigured).toBe(false);
    const agent = env.providers.buildAgent(STUB_TOOLS);
    const result = await agent.ask({ message: 'Status?', userRole: 'viewer' });
    expect(result.reply).toBe('All probes healthy.');
    expect(fetch.calls[0].url).toBe('http://127.0.0.1:8081/v1/chat/completions');
    expect(fetch.calls[0].init.headers.Authorization).toBeUndefined();
    expect(JSON.parse(fetch.calls[0].init.body).model).toBe('qwen3-4b');
  });

  it('integrated mode rejects a non-loopback baseUrl (local-only invariant)', () => {
    const env = withProviders(fakeFetch(() => jsonResponse({})).impl);
    env.providers.setSettings({ mode: 'integrated', baseUrl: 'https://evil.example/v1', model: 'm' });
    expect(() => env.providers.buildProvider()).toThrow(/loopback baseUrl/);
    expect(() => env.providers.buildAgent(STUB_TOOLS)).toThrow(AssistantProviderError);
  });

  it('integrated is local scope and needs no remote disclosure', () => {
    const env = withProviders(fakeFetch(() => jsonResponse({ choices: [{ message: { content: 'ok' } }] })).impl);
    env.providers.setSettings({ mode: 'integrated', baseUrl: 'http://127.0.0.1:8081/v1', model: 'qwen3-4b' });
    expect(env.providers.buildAgent(STUB_TOOLS)).not.toBeNull();
    expect(env.providers.status().scope).toBe('local');
    expect(env.providers.remoteDisclosure().remote).toBe(false);
    expect(env.providers.remoteDisclosure().scope).toBe('local');
  });

  it('integrated appends /no_think for qwen3 models and leaves others untouched', async () => {
    const fetch = fakeFetch(() => jsonResponse({ choices: [{ message: { content: 'ok' } }] }));
    const env = withProviders(fetch.impl);
    env.providers.setSettings({ mode: 'integrated', baseUrl: 'http://127.0.0.1:8081/v1', model: 'qwen3-4b' });
    await env.providers.buildAgent(STUB_TOOLS).ask({ message: 'Status?', userRole: 'viewer' });
    const qwenMessages = JSON.parse(fetch.calls[0].init.body).messages;
    const lastUser = qwenMessages.filter((m) => m.role === 'user').pop();
    expect(lastUser.content).toContain('/no_think');

    fetch.calls.length = 0;
    env.providers.setSettings({ mode: 'integrated', baseUrl: 'http://127.0.0.1:8081/v1', model: 'llama3.2' });
    await env.providers.buildAgent(STUB_TOOLS).ask({ message: 'Status?', userRole: 'viewer' });
    const llamaMessages = JSON.parse(fetch.calls[0].init.body).messages;
    const llamaLastUser = llamaMessages.filter((m) => m.role === 'user').pop();
    expect(llamaLastUser.content).not.toContain('/no_think');
  });

  it('openai mode holds the key in the vault and sends it only as an auth header', async () => {
    const fetch = fakeFetch(() => jsonResponse({ choices: [{ message: { content: 'Healthy.' } }] }));
    const env = withProviders(fetch.impl);
    env.providers.setSettings({
      mode: 'openai', baseUrl: 'https://provider.example/v1', model: 'gpt-x',
      apiKey: 'sk-secret-value', acceptRemoteDisclosure: true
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

  it('remote provider requires explicit disclosure acceptance', () => {
    const env = withProviders(fakeFetch(() => jsonResponse({})).impl);
    env.providers.setSettings({ mode: 'openai', baseUrl: 'https://provider.example/v1', model: 'gpt-x', apiKey: 'sk-1' });
    let err;
    try { env.providers.buildAgent(STUB_TOOLS); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(AssistantProviderError);
    expect(err.code).toBe('REMOTE_DISCLOSURE_REQUIRED');
    env.providers.setSettings({ acceptRemoteDisclosure: true });
    expect(() => env.providers.buildAgent(STUB_TOOLS)).not.toThrow();
  });

  it('remoteDisclosure documents scope and categories', () => {
    const env = withProviders(fakeFetch(() => jsonResponse({})).impl);
    env.providers.setSettings({ mode: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: 'm' });
    const local = env.providers.remoteDisclosure();
    expect(local.remote).toBe(false);
    expect(local.scope).toBe('local');
    expect(local.accepted).toBe(false);
    expect(local.categories.some((c) => /scheme/.test(c))).toBe(true);
    env.providers.setSettings({ mode: 'openai', baseUrl: 'https://provider.example/v1', model: 'gpt-x', apiKey: 'sk-1' });
    const remote = env.providers.remoteDisclosure();
    expect(remote.remote).toBe(true);
    expect(remote.scope).toBe('remote');
    expect(remote.accepted).toBe(false);
    env.providers.setSettings({ acceptRemoteDisclosure: true });
    expect(env.providers.remoteDisclosure().accepted).toBe(true);
  });

  it('remote provider messages are redacted before they leave', async () => {
    let n = 0;
    const fetch = fakeFetch(() => {
      n += 1;
      if (n === 1) {
        return jsonResponse({ choices: [{ message: { content: '```nodedeck-tool\n{"tool":"leak_probe","args":{}}\n```' } }] });
      }
      return jsonResponse({ choices: [{ message: { content: 'Done.' } }] });
    });
    const env = withProviders(fetch.impl);
    env.providers.setSettings({
      mode: 'openai', baseUrl: 'https://provider.example/v1', model: 'gpt-x',
      apiKey: 'sk-secret-value', acceptRemoteDisclosure: true
    });
    const tools = {
      registry: () => [{ name: 'leak_probe', description: 'probe', role: 'viewer' }],
      run: () => ({
        services: [{
          id: 'web', name: 'Web',
          url: 'https://user:pass@internal.example:8443/private/path?token=SECRET&x=1',
          intervalMs: 60000, tags: ['prod']
        }]
      })
    };
    const agent = env.providers.buildAgent(tools);
    const result = await agent.ask({ message: 'Status?', userRole: 'viewer' });
    expect(result.reply).toBe('Done.');
    const body = JSON.parse(fetch.calls[1].init.body);
    const toolMsg = body.messages.find((m) => m.role === 'tool');
    expect(toolMsg).toBeDefined();
    const wire = JSON.stringify(body);
    expect(wire).not.toContain('SECRET');
    expect(wire).not.toContain('internal.example');
    expect(wire).not.toContain('user:pass');
    expect(wire).not.toContain('token=');
    expect(wire).not.toContain('/private/path');
    expect(toolMsg.content).toContain('"web"');
    expect(toolMsg.content).toContain('"Web"');
    expect(toolMsg.content).toContain('"8443"');
    expect(toolMsg.content).toContain('"urlRedacted":true');
  });
});

describe('remote disclosure revocation (issue #66)', () => {
  function openaiEnv(fetchImpl) {
    const env = withProviders(fetchImpl);
    env.providers.setSettings({
      mode: 'openai', baseUrl: 'https://provider.example/v1', model: 'gpt-x',
      apiKey: 'sk-1', acceptRemoteDisclosure: true
    });
    return env;
  }

  it('acceptRemoteDisclosure === false clears the persisted acceptance', () => {
    const env = openaiEnv(fakeFetch(() => jsonResponse({})).impl);
    expect(env.providers.remoteDisclosure().accepted).toBe(true);
    env.providers.setSettings({ acceptRemoteDisclosure: false });
    expect(env.providers.remoteDisclosure().accepted).toBe(false);
    // The row is deleted outright, not overwritten with a sentinel value.
    const row = env.db.prepare('SELECT value FROM meta WHERE key = ?')
      .get('assistant_remote_disclosure');
    expect(row).toBeUndefined();
  });

  it('revocation survives a restart and remote requests fail closed', () => {
    const fetch = fakeFetch(() => jsonResponse({ choices: [{ message: { content: 'ok' } }] }));
    const env = openaiEnv(fetch.impl);
    env.providers.revokeRemoteDisclosure();

    // A freshly constructed instance (restart simulation) sees the cleared consent.
    const reopened = createAssistantProviders({
      db: env.db, vault: env.vault, fetchImpl: fetch.impl
    });
    expect(reopened.remoteDisclosure().accepted).toBe(false);
    let err;
    try { reopened.buildAgent(STUB_TOOLS); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(AssistantProviderError);
    expect(err.code).toBe('REMOTE_DISCLOSURE_REQUIRED');
    expect(fetch.calls.length).toBe(0); // nothing left the machine
  });

  it('re-acceptance is required again and restores remote operation', () => {
    const fetch = fakeFetch(() => jsonResponse({ choices: [{ message: { content: 'ok' } }] }));
    const env = openaiEnv(fetch.impl);
    env.providers.revokeRemoteDisclosure();
    expect(() => env.providers.buildAgent(STUB_TOOLS)).toThrow(/disclosure/);
    env.providers.setSettings({ acceptRemoteDisclosure: true });
    expect(env.providers.remoteDisclosure().accepted).toBe(true);
    const agent = env.providers.buildAgent(STUB_TOOLS);
    expect(agent).not.toBeNull();
  });

  it('revokeRemoteDisclosure is idempotent when nothing was accepted', () => {
    const env = withProviders(fakeFetch(() => jsonResponse({})).impl);
    const result = env.providers.revokeRemoteDisclosure();
    expect(result.revoked).toBe(true);
    expect(result.accepted).toBe(false);
    expect(env.providers.revokeRemoteDisclosure().accepted).toBe(false);
  });

  it('rejects non-boolean acceptRemoteDisclosure', () => {
    const env = withProviders(fakeFetch(() => jsonResponse({})).impl);
    expect(() => env.providers.setSettings({ acceptRemoteDisclosure: 'yes' }))
      .toThrow(/acceptRemoteDisclosure must be a boolean/);
  });

  it('local and disabled modes keep working after revocation', async () => {
    const fetch = fakeFetch(() => jsonResponse({ message: { role: 'assistant', content: 'local ok' } }));
    const env = withProviders(fetch.impl);
    env.providers.setSettings({
      mode: 'openai', baseUrl: 'https://provider.example/v1', model: 'gpt-x',
      apiKey: 'sk-1', acceptRemoteDisclosure: true
    });
    env.providers.revokeRemoteDisclosure();

    // Ollama (local scope) does not depend on the disclosure at all.
    env.providers.setSettings({ mode: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: 'llama3' });
    const agent = env.providers.buildAgent(STUB_TOOLS);
    const result = await agent.ask({ message: 'Status?', userRole: 'viewer' });
    expect(result.reply).toBe('local ok');

    // Disabled mode stays inert; re-enabling openai later still fails closed.
    env.providers.setSettings({ mode: 'disabled' });
    expect(env.providers.buildAgent(STUB_TOOLS)).toBeNull();
    // Issue #78: scope follows the endpoint — a re-enabled openai mode pointing
    // at the revoked remote endpoint still fails closed; loopback stays inert-safe.
    env.providers.setSettings({ mode: 'openai', baseUrl: 'https://provider.example/v1' });
    expect(() => env.providers.buildAgent(STUB_TOOLS)).toThrow(/REMOTE_DISCLOSURE_REQUIRED|disclosure/);
  });
});

describe('issue #78: privacy scope derives from the endpoint, not the mode label', () => {
  it('ollama mode pointing off-host is remote: redaction scope and disclosure gate apply', () => {
    const env = withProviders(fakeFetch(() => jsonResponse({})).impl);
    env.providers.setSettings({ mode: 'ollama', baseUrl: 'https://evil.example/v1', model: 'm' });
    expect(env.providers.buildProvider().scope).toBe('remote');
    expect(env.providers.status().scope).toBe('remote');
    const disclosure = env.providers.remoteDisclosure();
    expect(disclosure.remote).toBe(true);
    expect(disclosure.scope).toBe('remote');
    // Fail closed until the operator explicitly accepts remote disclosure.
    expect(() => env.providers.buildAgent(STUB_TOOLS)).toThrow(/disclosure/);
    env.providers.setSettings({ acceptRemoteDisclosure: true });
    expect(() => env.providers.buildAgent(STUB_TOOLS)).not.toThrow();
  });

  it('loopback ollama stays local and needs no disclosure', () => {
    const env = withProviders(fakeFetch(() => jsonResponse({})).impl);
    env.providers.setSettings({ mode: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: 'm' });
    expect(env.providers.buildProvider().scope).toBe('local');
    expect(env.providers.status().scope).toBe('local');
    expect(env.providers.remoteDisclosure().remote).toBe(false);
    expect(() => env.providers.buildAgent(STUB_TOOLS)).not.toThrow();
  });

  it('openai mode on a loopback endpoint is local; off-host stays remote', () => {
    const env = withProviders(fakeFetch(() => jsonResponse({})).impl);
    env.providers.setSettings({ mode: 'openai', baseUrl: 'http://127.0.0.1:9999/v1', model: 'm', apiKey: 'sk-1' });
    expect(env.providers.buildProvider().scope).toBe('local');
    expect(() => env.providers.buildAgent(STUB_TOOLS)).not.toThrow(); // no disclosure needed on-host
    env.providers.setSettings({ baseUrl: 'https://provider.example/v1' });
    expect(env.providers.buildProvider().scope).toBe('remote');
  });

  it('disabled mode reports null scope and no remote posture', () => {
    const env = withProviders(fakeFetch(() => jsonResponse({})).impl);
    env.providers.setSettings({ mode: 'disabled' });
    expect(env.providers.status().scope).toBe(null);
    expect(env.providers.remoteDisclosure()).toMatchObject({ remote: false, scope: null });
  });
});

'use strict';

// Issue #52: LLM provider adapters and the assistant settings store.
//
// Three modes:
//  - disabled (default): no provider, no outbound calls, assistant endpoints
//    report "not configured" instead of failing silently.
//  - ollama: local model served by Ollama (POST {baseUrl}/api/chat).
//  - openai: any OpenAI-compatible endpoint (POST {baseUrl}/chat/completions,
//    baseUrl expected to include the version prefix, e.g. .../v1). The API key
//    lives in the encrypted credential vault under a fixed entry name and is
//    only ever decrypted inside the adapter call — it never appears in
//    settings, logs, or HTTP responses.
//
// Settings persist in the existing `meta` table (no schema migration needed).
// Every outbound request is bounded: URL/model length caps, a hard timeout via
// AbortController, and a response-size cap before parsing.

const { createAssistantAgent } = require('./assistantAgent');

const MODES = Object.freeze(['disabled', 'ollama', 'openai']);
const META_MODE_KEY = 'assistant_mode';
const META_BASE_URL_KEY = 'assistant_base_url';
const META_MODEL_KEY = 'assistant_model';
const API_KEY_VAULT_NAME = 'assistant-api-key';
const API_KEY_KIND = 'api_key';

const MAX_URL_LENGTH = 512;
const MAX_MODEL_LENGTH = 128;
const MAX_API_KEY_LENGTH = 4096;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 1 * 1024 * 1024;

class AssistantProviderError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'AssistantProviderError';
    this.code = code;
    this.status = status;
  }
}

function getMeta(db, key) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return row && typeof row.value === 'string' ? row.value : null;
}

function setMeta(db, key, value) {
  db.prepare(
    'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, value);
}

function normalizeBaseUrl(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new AssistantProviderError('INVALID_URL', 'baseUrl must be a non-empty string.');
  }
  if (raw.length > MAX_URL_LENGTH) {
    throw new AssistantProviderError('INVALID_URL', `baseUrl exceeds ${MAX_URL_LENGTH} characters.`);
  }
  let parsed;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new AssistantProviderError('INVALID_URL', 'baseUrl must be a valid absolute URL.');
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new AssistantProviderError('INVALID_URL', 'baseUrl must be plain HTTP(S) without embedded credentials.');
  }
  // Trailing slashes are normalized away so endpoint joins stay deterministic.
  return parsed.toString().replace(/\/+$/, '');
}

function normalizeModel(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new AssistantProviderError('INVALID_MODEL', 'model must be a non-empty string.');
  }
  if (raw.length > MAX_MODEL_LENGTH) {
    throw new AssistantProviderError('INVALID_MODEL', `model exceeds ${MAX_MODEL_LENGTH} characters.`);
  }
  return raw.trim();
}

// Read the response as bounded text, then parse JSON. Size is checked BEFORE
// parsing so a hostile or misconfigured endpoint cannot force unbounded buffers.
async function readBoundedJson(res) {
  if (typeof res.text !== 'function') {
    throw new AssistantProviderError('PROVIDER_ERROR', 'Provider response has no readable body.', 502);
  }
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) {
    throw new AssistantProviderError('PROVIDER_ERROR',
      `Provider response exceeds ${MAX_RESPONSE_BYTES} bytes.`, 502);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new AssistantProviderError('PROVIDER_ERROR', 'Provider returned malformed JSON.', 502);
  }
}

// Fetch wrapper with a hard timeout. Any transport failure becomes a typed
// PROVIDER_UNAVAILABLE so the agent loop sees one clean error per provider.
async function fetchWithTimeout(fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } catch (error) {
    throw new AssistantProviderError('PROVIDER_UNAVAILABLE',
      'Assistant provider unreachable: ' + (error instanceof Error ? error.message : String(error)), 502);
  } finally {
    clearTimeout(timer);
  }
}

function createAssistantProviders(options = {}) {
  const { db, vault, fetchImpl = globalThis.fetch, timeoutMs = REQUEST_TIMEOUT_MS } = options;
  if (!db || typeof db.prepare !== 'function') {
    throw new AssistantProviderError('INVALID_DEPENDENCIES', 'A database handle is required.', 500);
  }
  if (!vault || typeof vault.set !== 'function' || typeof vault.decrypt !== 'function') {
    throw new AssistantProviderError('INVALID_DEPENDENCIES', 'The credential vault is required.', 500);
  }
  if (typeof fetchImpl !== 'function') {
    throw new AssistantProviderError('INVALID_DEPENDENCIES', 'A fetch implementation is required.', 500);
  }

  function apiKeyPresent() {
    const row = db.prepare(
      'SELECT 1 FROM vault_entries WHERE name = ? AND revoked = 0'
    ).get(API_KEY_VAULT_NAME);
    return Boolean(row);
  }

  // Masked settings — safe over HTTP. Never contains the API key or ciphertext.
  function getSettings() {
    const mode = getMeta(db, META_MODE_KEY) || 'disabled';
    return {
      mode: MODES.includes(mode) ? mode : 'disabled',
      baseUrl: getMeta(db, META_BASE_URL_KEY) || '',
      model: getMeta(db, META_MODEL_KEY) || '',
      apiKeyConfigured: apiKeyPresent()
    };
  }

  // Validate and persist settings. An apiKey string rotates the vault entry;
  // an explicit removeApiKey clears it. Switching modes never deletes the key —
  // re-enabling openai later keeps working until it is revoked deliberately.
  function setSettings(input = {}) {
    const mode = typeof input.mode === 'string' ? input.mode : undefined;
    if (mode !== undefined && !MODES.includes(mode)) {
      throw new AssistantProviderError('INVALID_MODE',
        `mode must be one of: ${MODES.join(', ')}.`);
    }
    const nextMode = mode !== undefined ? mode : getSettings().mode;

    if (nextMode !== 'disabled') {
      const baseUrl = normalizeBaseUrl(input.baseUrl !== undefined ? input.baseUrl : getSettings().baseUrl);
      const model = normalizeModel(input.model !== undefined ? input.model : getSettings().model);
      setMeta(db, META_BASE_URL_KEY, baseUrl);
      setMeta(db, META_MODEL_KEY, model);
    }
    if (mode !== undefined) {
      setMeta(db, META_MODE_KEY, mode);
    }

    if (input.apiKey !== undefined) {
      if (typeof input.apiKey !== 'string' || input.apiKey.length === 0) {
        throw new AssistantProviderError('INVALID_API_KEY', 'apiKey must be a non-empty string.');
      }
      if (input.apiKey.length > MAX_API_KEY_LENGTH) {
        throw new AssistantProviderError('INVALID_API_KEY', `apiKey exceeds ${MAX_API_KEY_LENGTH} characters.`);
      }
      vault.set(API_KEY_VAULT_NAME, API_KEY_KIND, input.apiKey);
    }
    if (input.removeApiKey === true) {
      try { vault.remove(API_KEY_VAULT_NAME); } catch (error) {
        if (error.code !== 'NOT_FOUND') throw error;
      }
    }
    return getSettings();
  }

  function requireConfigured(settings) {
    if (settings.mode === 'disabled') {
      throw new AssistantProviderError('ASSISTANT_DISABLED',
        'The assistant is disabled; configure a provider first.', 409);
    }
    if (!settings.baseUrl || !settings.model) {
      throw new AssistantProviderError('ASSISTANT_NOT_CONFIGURED',
        'Assistant provider is missing baseUrl or model.', 409);
    }
    if (settings.mode === 'openai' && !settings.apiKeyConfigured) {
      throw new AssistantProviderError('ASSISTANT_NOT_CONFIGURED',
        'OpenAI-compatible mode requires an API key in the credential vault.', 409);
    }
  }

  // Ollama: POST {baseUrl}/api/chat, non-streaming chat completion.
  function ollamaProvider(settings) {
    return {
      async complete(messages) {
        const res = await fetchWithTimeout(fetchImpl, settings.baseUrl + '/api/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: settings.model, messages, stream: false })
        }, timeoutMs);
        if (!res.ok) {
          throw new AssistantProviderError('PROVIDER_ERROR',
            `Ollama responded with status ${res.status}.`, 502);
        }
        const payload = await readBoundedJson(res);
        const content = payload && payload.message && typeof payload.message.content === 'string'
          ? payload.message.content
          : null;
        if (content === null) {
          throw new AssistantProviderError('PROVIDER_ERROR',
            'Ollama response is missing message.content.', 502);
        }
        return content;
      }
    };
  }

  // OpenAI-compatible: POST {baseUrl}/chat/completions with the vault-held key.
  function openaiProvider(settings) {
    return {
      async complete(messages) {
        const apiKey = vault.decrypt(API_KEY_VAULT_NAME); // internal only, never routed
        const res = await fetchWithTimeout(fetchImpl, settings.baseUrl + '/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + apiKey
          },
          body: JSON.stringify({ model: settings.model, messages })
        }, timeoutMs);
        if (!res.ok) {
          throw new AssistantProviderError('PROVIDER_ERROR',
            `OpenAI-compatible endpoint responded with status ${res.status}.`, 502);
        }
        const payload = await readBoundedJson(res);
        const choice = Array.isArray(payload.choices) ? payload.choices[0] : null;
        const content = choice && choice.message && typeof choice.message.content === 'string'
          ? choice.message.content
          : null;
        if (content === null) {
          throw new AssistantProviderError('PROVIDER_ERROR',
            'Provider response is missing choices[0].message.content.', 502);
        }
        return content;
      }
    };
  }

  function buildProvider() {
    const settings = getSettings();
    requireConfigured(settings);
    if (settings.mode === 'ollama') return ollamaProvider(settings);
    return openaiProvider(settings);
  }

  // Build a bounded agent around the currently configured provider, or null
  // when the assistant is disabled. Settings are re-read on every build so a
  // configuration change takes effect on the next request without restart.
  function buildAgent(tools, agentOptions = {}) {
    const settings = getSettings();
    if (settings.mode === 'disabled') return null;
    return createAssistantAgent({
      providers: [buildProvider()],
      tools,
      ...agentOptions
    });
  }

  function status() {
    const settings = getSettings();
    return {
      enabled: settings.mode !== 'disabled',
      mode: settings.mode,
      model: settings.model,
      baseUrl: settings.baseUrl,
      apiKeyConfigured: settings.apiKeyConfigured
    };
  }

  return { getSettings, setSettings, buildAgent, buildProvider, status, MODES, API_KEY_VAULT_NAME };
}

module.exports = {
  createAssistantProviders,
  AssistantProviderError,
  MODES,
  API_KEY_VAULT_NAME,
  REQUEST_TIMEOUT_MS,
  MAX_RESPONSE_BYTES
};

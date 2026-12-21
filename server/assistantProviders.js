'use strict';

// Issue #52: LLM provider adapters and the assistant settings store.
//
// Four modes:
//  - disabled (default): no provider, no outbound calls, assistant endpoints
//    report "not configured" instead of failing silently.
//  - ollama: local model served by Ollama (POST {baseUrl}/api/chat).
//  - integrated: the NodeDeck-managed llama-server on loopback (POST
//    {baseUrl}/chat/completions, baseUrl includes /v1). Keyless, scope local,
//    baseUrl must be loopback — an integrated provider can never become remote.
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

const MODES = Object.freeze(['disabled', 'ollama', 'integrated', 'openai']);
const META_MODE_KEY = 'assistant_mode';
const META_BASE_URL_KEY = 'assistant_base_url';
const META_MODEL_KEY = 'assistant_model';
const API_KEY_VAULT_NAME = 'assistant-api-key';
const API_KEY_KIND = 'api_key';
const META_DISCLOSURE_KEY = 'assistant_remote_disclosure';

// Issue #63: categories of data that can leave the installation when a remote
// provider is enabled. Shown to the operator before acceptance.
const REMOTE_DISCLOSURE_CATEGORIES = Object.freeze([
  'service id and name',
  'URL scheme and port only — host, path, query, fragment and credentials are redacted',
  'probe status and latency counters',
  'incident summaries and scheduler counters',
  'self-test findings (redacted)'
]);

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

// Issue #62: recognise abort errors across runtimes so a cancelled request is
// reported as an abort, not mislabelled as a transport failure.
function isAbortError(error) {
  return Boolean(error) && (error.name === 'AbortError' || error.code === 'ABORT_ERR');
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

// Issue #66: removal path for a persisted setting so consent can be revoked
// instead of only written. Deleting a missing row is a no-op.
function deleteMeta(db, key) {
  db.prepare('DELETE FROM meta WHERE key = ?').run(key);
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

// Integrated mode invariant: the managed llama-server only ever listens on
// loopback, so an "integrated" baseUrl pointing anywhere else is a
// misconfiguration (or an attempt to smuggle remote traffic past the local
// scope). Checked at provider build time, not just at settings time.
const LOOPBACK_HOSTS = Object.freeze(['127.0.0.1', 'localhost', '[::1]']);

function isLoopbackBaseUrl(raw) {
  try {
    const parsed = new URL(raw);
    return LOOPBACK_HOSTS.includes(parsed.hostname);
  } catch {
    return false;
  }
}

// Issue #78: privacy scope must reflect where data ACTUALLY goes, not which
// mode label the operator picked. A mode-based scope let Ollama mode claim
// 'local' (redaction bypassed) even when baseUrl points off-host. Scope is
// therefore derived from the endpoint itself: loopback literals stay local;
// anything else — including private-range or hostname targets — is remote
// (redacted, disclosure-gated). Fail closed on unparseable URLs.
function endpointScope(rawBaseUrl) {
  try {
    const parsed = new URL(rawBaseUrl);
    return LOOPBACK_HOSTS.includes(parsed.hostname) ? 'local' : 'remote';
  } catch {
    return 'remote'; // fail closed
  }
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

function parseJsonOrThrow(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw new AssistantProviderError('PROVIDER_ERROR', 'Provider returned malformed JSON.', 502);
  }
}

// Issue #62: read the response bounded. When the body is a real stream we read
// incrementally and cancel as soon as the cap is crossed, so a hostile or
// misconfigured endpoint cannot force unbounded buffering; exceeding it is a
// typed RESPONSE_TOO_LARGE. Adapters/doubles without a stream body fall back to
// a buffered read that still enforces the same cap before parsing.
async function readBoundedJson(res, maxBytes = MAX_RESPONSE_BYTES) {
  if (res && res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch { /* best effort */ }
          throw new AssistantProviderError('RESPONSE_TOO_LARGE',
            `Provider response exceeds ${maxBytes} bytes.`, 502);
        }
        chunks.push(value);
      }
    } catch (error) {
      if (error instanceof AssistantProviderError) throw error;
      if (isAbortError(error)) {
        throw Object.assign(new Error('Provider response stream aborted.'), { name: 'AbortError' });
      }
      throw new AssistantProviderError('PROVIDER_ERROR', 'Provider response stream failed.', 502);
    }
    return parseJsonOrThrow(Buffer.concat(chunks).toString('utf8'));
  }
  if (typeof res.text !== 'function') {
    throw new AssistantProviderError('PROVIDER_ERROR', 'Provider response has no readable body.', 502);
  }
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new AssistantProviderError('RESPONSE_TOO_LARGE',
      `Provider response exceeds ${maxBytes} bytes.`, 502);
  }
  return parseJsonOrThrow(text);
}

// Fetch wrapper with a hard timeout, optionally linked to an external signal so
// a client disconnect or agent deadline actually cancels the in-flight request.
// Transport failures become a typed PROVIDER_UNAVAILABLE; a cancelled request
// becomes an AbortError so the agent loop reports TIMEOUT rather than a hang.
async function fetchWithTimeout(fetchImpl, url, init, timeoutMs, externalSignal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onExternal = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener('abort', onExternal, { once: true });
  }
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } catch (error) {
    if (isAbortError(error)) {
      throw Object.assign(new Error('Assistant provider request aborted.'), { name: 'AbortError' });
    }
    throw new AssistantProviderError('PROVIDER_UNAVAILABLE',
      'Assistant provider unreachable: ' + (error instanceof Error ? error.message : String(error)), 502);
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener('abort', onExternal);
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
  // Issue #66: acceptRemoteDisclosure is now tri-state — true records the
  // acceptance timestamp, false deletes any persisted acceptance (explicit
  // revocation; remote requests fail closed until accepted again), undefined
  // leaves the stored state untouched. Mode switches alone never clear it,
  // so revocation stays an explicit administrator action.
  function setSettings(input = {}) {
    const mode = typeof input.mode === 'string' ? input.mode : undefined;
    if (mode !== undefined && !MODES.includes(mode)) {
      throw new AssistantProviderError('INVALID_MODE',
        `mode must be one of: ${MODES.join(', ')}.`);
    }
    if (input.acceptRemoteDisclosure !== undefined
      && typeof input.acceptRemoteDisclosure !== 'boolean') {
      throw new AssistantProviderError('INVALID_DISCLOSURE',
        'acceptRemoteDisclosure must be a boolean.');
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
    // Issue #63: explicit acceptance of the remote-data disclosure, recorded so
    // buildAgent refuses any remote request until it is set. Issue #66: an
    // explicit false clears the persisted record so a stale acceptance cannot
    // silently re-authorize later remote use.
    if (input.acceptRemoteDisclosure === true) {
      setMeta(db, META_DISCLOSURE_KEY, new Date().toISOString());
    } else if (input.acceptRemoteDisclosure === false) {
      deleteMeta(db, META_DISCLOSURE_KEY);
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
      // Issue #78: scope from the endpoint, not the mode label — an off-host
      // "ollama" baseUrl is remote traffic and gets redaction + disclosure gate.
      scope: endpointScope(settings.baseUrl),
      async complete(messages, options = {}) {
        const res = await fetchWithTimeout(fetchImpl, settings.baseUrl + '/api/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: settings.model, messages, stream: false })
        }, timeoutMs, options.signal);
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
      // Issue #78: same endpoint-derived rule; a loopback target is local.
      scope: endpointScope(settings.baseUrl),
      async complete(messages, options = {}) {
        const apiKey = vault.decrypt(API_KEY_VAULT_NAME); // internal only, never routed
        const res = await fetchWithTimeout(fetchImpl, settings.baseUrl + '/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + apiKey
          },
          body: JSON.stringify({ model: settings.model, messages })
        }, timeoutMs, options.signal);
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

  // Qwen3 hybrid models think by default. Measured on .15 (llama-server CPU,
  // 4K ctx, real agent prompt + real parser): default thinking exceeded the
  // 30 s provider timeout (35.7 s per answer) while appending the /no_think
  // soft switch kept answers at 2.6-6.6 s with clean ```nodedeck-tool fences
  // (2/2 tool match). The switch is a no-op for chat templates that do not
  // define it, so appending it to the last user turn is safe for any managed
  // local model. Integrated mode is loopback-only, so this never changes what
  // leaves the machine.
  function applyNoThink(model, messages) {
    if (!/qwen3/i.test(String(model))) return messages;
    const out = Array.isArray(messages) ? messages.slice() : [];
    for (let i = out.length - 1; i >= 0; i--) {
      const msg = out[i];
      if (msg && msg.role === 'user' && typeof msg.content === 'string') {
        out[i] = { ...msg, content: msg.content + ' /no_think' };
        break;
      }
    }
    return out;
  }

  // Integrated: the NodeDeck-managed local llama-server. No API key, no
  // outbound traffic; loopback-only by invariant (see LOOPBACK_HOSTS).
  function integratedProvider(settings) {
    if (!isLoopbackBaseUrl(settings.baseUrl)) {
      throw new AssistantProviderError('INVALID_URL',
        'Integrated mode requires a loopback baseUrl (127.0.0.1, localhost or [::1]).', 400);
    }
    return {
      scope: 'local',
      async complete(messages, options = {}) {
        const res = await fetchWithTimeout(fetchImpl, settings.baseUrl + '/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: settings.model, messages: applyNoThink(settings.model, messages) })
        }, timeoutMs, options.signal);
        if (!res.ok) {
          throw new AssistantProviderError('PROVIDER_ERROR',
            `Integrated LLM endpoint responded with status ${res.status}.`, 502);
        }
        const payload = await readBoundedJson(res);
        const choice = Array.isArray(payload.choices) ? payload.choices[0] : null;
        const content = choice && choice.message && typeof choice.message.content === 'string'
          ? choice.message.content
          : null;
        if (content === null) {
          throw new AssistantProviderError('PROVIDER_ERROR',
            'Integrated LLM response is missing choices[0].message.content.', 502);
        }
        return content;
      }
    };
  }

  // Issue #63: whether the operator accepted the remote-data disclosure.
  function disclosureAccepted() {
    return getMeta(db, META_DISCLOSURE_KEY) !== null;
  }

  // Issue #66: explicit revocation of the remote-data disclosure. Deletes the
  // persisted acceptance record; buildAgent then fails closed (REMOTE_DISCLOSURE_REQUIRED)
  // for every remote provider until the disclosure is accepted again. Idempotent.
  function revokeRemoteDisclosure() {
    deleteMeta(db, META_DISCLOSURE_KEY);
    return Object.assign({ revoked: true }, remoteDisclosure());
  }

  function buildProvider() {
    const settings = getSettings();
    requireConfigured(settings);
    if (settings.mode === 'ollama') return ollamaProvider(settings);
    if (settings.mode === 'integrated') return integratedProvider(settings);
    return openaiProvider(settings);
  }

  // Build a bounded agent around the currently configured provider, or null
  // when the assistant is disabled. Settings are re-read on every build so a
  // configuration change takes effect on the next request without restart.
  function buildAgent(tools, agentOptions = {}) {
    const settings = getSettings();
    if (settings.mode === 'disabled') return null;
    const provider = buildProvider(); // validates config + API key first
    // Issue #63: no remote request is sent until the operator has explicitly
    // accepted the remote-data disclosure.
    if (provider.scope === 'remote' && !disclosureAccepted()) {
      throw new AssistantProviderError('REMOTE_DISCLOSURE_REQUIRED',
        'A remote provider requires explicit disclosure acceptance before any request is sent.',
        409);
    }
    return createAssistantAgent({
      providers: [provider],
      providerScope: provider.scope,
      tools,
      ...agentOptions
    });
  }

  // Issue #63: describe the remote-disclosure posture for the operator/UI.
  function remoteDisclosure() {
    const settings = getSettings();
    if (settings.mode === 'disabled') {
      return { remote: false, scope: null, accepted: disclosureAccepted(), categories: REMOTE_DISCLOSURE_CATEGORIES };
    }
    // Issue #78: disclosure posture follows the endpoint, not the mode.
    const local = endpointScope(settings.baseUrl) === 'local';
    return {
      remote: !local,
      scope: local ? 'local' : 'remote',
      accepted: disclosureAccepted(),
      categories: REMOTE_DISCLOSURE_CATEGORIES
    };
  }

  function status() {
    const settings = getSettings();
    return {
      enabled: settings.mode !== 'disabled',
      mode: settings.mode,
      model: settings.model,
      baseUrl: settings.baseUrl,
      apiKeyConfigured: settings.apiKeyConfigured,
      // Issue #78: endpoint-derived scope; null only when disabled.
      scope: settings.mode === 'disabled' ? null : endpointScope(settings.baseUrl),
      remoteDisclosureAccepted: disclosureAccepted()
    };
  }

  return { getSettings, setSettings, buildAgent, buildProvider, status, remoteDisclosure, revokeRemoteDisclosure, MODES, API_KEY_VAULT_NAME };
}

module.exports = {
  createAssistantProviders,
  AssistantProviderError,
  MODES,
  API_KEY_VAULT_NAME,
  REQUEST_TIMEOUT_MS,
  MAX_RESPONSE_BYTES
};

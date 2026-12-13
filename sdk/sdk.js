'use strict';

// sdk/sdk.js — NodeDeck community integration & widget SDK (issue #37).
//
// Trust model: only locally installed, explicitly approved packages run.
// Installation goes through installIntegration() which validates the manifest,
// writes the files into a registry directory and records a SHA-256 checksum of
// the adapter in lock.json. loadInstalled() re-verifies every checksum before
// an adapter is allowed to run; a mismatch rejects the package (fail-safe).
// There is no remote-code loading anywhere: adapters are local files on disk.
//
// Adapter contract: module.exports = { probe(ctx) } returning
//   { state, summary, details: [{ label, value }] }
// where state uses the dashboard taxonomy from integrations.js:
//   up | degraded | down | unsupported | blocked | disabled
// The context is default-deny: ctx.httpGet exists only when the manifest was
// granted the 'net.http.get' capability, and secrets never reach the adapter
// unless the operator supplied them as declared config values.
//
// Every failure throws SdkError with a stable code so callers can react
// without parsing messages. Unsupported SDK versions fail safely: the runner
// refuses rather than guessing at compatibility.

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const SDK_VERSION = 1;

const CAPABILITIES = [
  'net.http.get',        // outbound GET through the size/timeout-limited runner
  'ui.widget.status',    // may contribute status-card widgets
  'ui.widget.metric',    // may contribute metric widgets
  'ui.widget.link',      // may contribute link widgets
  'ui.widget.action',    // may contribute action widgets (operator-reviewed)
];

// Dashboard state taxonomy — mirrors integrations.js so widgets never confuse
// "can't see it" with "it is broken".
const STATES = ['up', 'degraded', 'down', 'unsupported', 'blocked', 'disabled'];

const DEFAULT_TIMEOUT_MS = 6000;
const MAX_TIMEOUT_MS = 60000;
const DEFAULT_MAX_RESPONSE_BYTES = 262144; // 256 KiB per response
const MAX_DETAILS = 6;
const MAX_SUMMARY_CHARS = 200;
const ID_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,40}$/;
const LOCK_FILE = 'lock.json';

class SdkError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SdkError';
    this.code = code;
  }
}

/* ---------- manifest validation ------------------------------------------ */

function validateWidgets(manifest) {
  const widgets = manifest.widgets;
  if (widgets === undefined) return [];
  if (!Array.isArray(widgets)) throw new SdkError('INVALID_WIDGET', 'widgets must be an array');
  const caps = new Set(manifest.capabilities || []);
  return widgets.map((w, i) => {
    if (!w || typeof w !== 'object' || Array.isArray(w)) {
      throw new SdkError('INVALID_WIDGET', `widgets[${i}] must be an object`);
    }
    const keys = Object.keys(w);
    switch (w.type) {
      case 'status-card': {
        for (const k of keys) {
          if (!['type', 'title', 'description'].includes(k)) {
            throw new SdkError('INVALID_WIDGET', `widgets[${i}] has unknown field "${k}"`);
          }
        }
        if (typeof w.title !== 'string' || !w.title.trim() || w.title.length > 80) {
          throw new SdkError('INVALID_WIDGET', `widgets[${i}] title must be a non-empty string <= 80 chars`);
        }
        if (w.description !== undefined && (typeof w.description !== 'string' || w.description.length > 200)) {
          throw new SdkError('INVALID_WIDGET', `widgets[${i}] description must be a string <= 200 chars`);
        }
        if (!caps.has('ui.widget.status')) {
          throw new SdkError('WIDGET_CAPABILITY_REQUIRED', `widgets[${i}] needs capability ui.widget.status`);
        }
        return { type: 'status-card', title: w.title.trim(), description: w.description };
      }
      case 'metric': {
        for (const k of keys) {
          if (!['type', 'name', 'label', 'unit'].includes(k)) {
            throw new SdkError('INVALID_WIDGET', `widgets[${i}] has unknown field "${k}"`);
          }
        }
        if (typeof w.name !== 'string' || !SLUG_RE.test(w.name)) {
          throw new SdkError('INVALID_WIDGET', `widgets[${i}] name must match ${SLUG_RE}`);
        }
        if (w.label !== undefined && (typeof w.label !== 'string' || w.label.length > 60)) {
          throw new SdkError('INVALID_WIDGET', `widgets[${i}] label must be a string <= 60 chars`);
        }
        if (w.unit !== undefined && (typeof w.unit !== 'string' || w.unit.length > 16)) {
          throw new SdkError('INVALID_WIDGET', `widgets[${i}] unit must be a string <= 16 chars`);
        }
        if (!caps.has('ui.widget.metric')) {
          throw new SdkError('WIDGET_CAPABILITY_REQUIRED', `widgets[${i}] needs capability ui.widget.metric`);
        }
        return { type: 'metric', name: w.name, label: w.label, unit: w.unit };
      }
      case 'link': {
        for (const k of keys) {
          if (!['type', 'label', 'url'].includes(k)) {
            throw new SdkError('INVALID_WIDGET', `widgets[${i}] has unknown field "${k}"`);
          }
        }
        if (typeof w.label !== 'string' || !w.label.trim() || w.label.length > 60) {
          throw new SdkError('INVALID_WIDGET', `widgets[${i}] label must be a non-empty string <= 60 chars`);
        }
        if (typeof w.url !== 'string' || w.url.length > 500) {
          throw new SdkError('INVALID_WIDGET', `widgets[${i}] url must be a string <= 500 chars`);
        }
        let parsed;
        try { parsed = new URL(w.url); } catch { parsed = null; }
        if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
          throw new SdkError('INVALID_WIDGET', `widgets[${i}] url must be http(s)`);
        }
        if (!caps.has('ui.widget.link')) {
          throw new SdkError('WIDGET_CAPABILITY_REQUIRED', `widgets[${i}] needs capability ui.widget.link`);
        }
        return { type: 'link', label: w.label.trim(), url: w.url };
      }
      case 'action': {
        for (const k of keys) {
          if (!['type', 'label', 'actionId'].includes(k)) {
            throw new SdkError('INVALID_WIDGET', `widgets[${i}] has unknown field "${k}"`);
          }
        }
        if (typeof w.label !== 'string' || !w.label.trim() || w.label.length > 60) {
          throw new SdkError('INVALID_WIDGET', `widgets[${i}] label must be a non-empty string <= 60 chars`);
        }
        if (typeof w.actionId !== 'string' || !SLUG_RE.test(w.actionId)) {
          throw new SdkError('INVALID_WIDGET', `widgets[${i}] actionId must match ${SLUG_RE}`);
        }
        if (!caps.has('ui.widget.action')) {
          throw new SdkError('WIDGET_CAPABILITY_REQUIRED', `widgets[${i}] needs capability ui.widget.action`);
        }
        return { type: 'action', label: w.label.trim(), actionId: w.actionId };
      }
      default:
        throw new SdkError('INVALID_WIDGET', `widgets[${i}] has unknown type "${String(w.type)}"`);
    }
  });
}

function validateManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new SdkError('INVALID_MANIFEST', 'manifest must be an object');
  }
  if (manifest.sdkVersion !== SDK_VERSION) {
    throw new SdkError(
      'SDK_VERSION_UNSUPPORTED',
      `integration targets SDK v${String(manifest.sdkVersion)}; this build provides v${SDK_VERSION}`
    );
  }
  if (typeof manifest.id !== 'string' || !ID_RE.test(manifest.id)) {
    throw new SdkError('INVALID_MANIFEST', `id must match ${ID_RE}`);
  }
  if (typeof manifest.version !== 'string' || !VERSION_RE.test(manifest.version)) {
    throw new SdkError('INVALID_MANIFEST', 'version must be x.y.z');
  }
  let capabilities = [];
  if (manifest.capabilities !== undefined) {
    if (!Array.isArray(manifest.capabilities)) {
      throw new SdkError('INVALID_CAPABILITY', 'capabilities must be an array');
    }
    for (const c of manifest.capabilities) {
      if (!CAPABILITIES.includes(c)) {
        throw new SdkError('INVALID_CAPABILITY', `unknown capability "${String(c)}"`);
      }
      if (!capabilities.includes(c)) capabilities.push(c);
    }
  }
  let configSchema = {};
  if (manifest.configSchema !== undefined) {
    if (!manifest.configSchema || typeof manifest.configSchema !== 'object' || Array.isArray(manifest.configSchema)) {
      throw new SdkError('INVALID_CONFIG_SCHEMA', 'configSchema must be an object');
    }
    for (const [key, spec] of Object.entries(manifest.configSchema)) {
      if (!spec || typeof spec !== 'object') {
        throw new SdkError('INVALID_CONFIG_SCHEMA', `configSchema.${key} must be an object`);
      }
      if (!['string', 'number', 'boolean'].includes(spec.type)) {
        throw new SdkError('INVALID_CONFIG_SCHEMA', `configSchema.${key}.type must be string|number|boolean`);
      }
      if (spec.required !== undefined && typeof spec.required !== 'boolean') {
        throw new SdkError('INVALID_CONFIG_SCHEMA', `configSchema.${key}.required must be boolean`);
      }
      if (spec.default !== undefined && typeof spec.default !== spec.type) {
        throw new SdkError('INVALID_CONFIG_SCHEMA', `configSchema.${key}.default must match its type`);
      }
      configSchema[key] = { type: spec.type, required: !!spec.required, default: spec.default };
    }
  }
  let healthCheck = null;
  if (manifest.healthCheck != null) {
    if (!manifest.healthCheck || typeof manifest.healthCheck !== 'object') {
      throw new SdkError('INVALID_HEALTHCHECK', 'healthCheck must be an object');
    }
    const timeoutMs = manifest.healthCheck.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : manifest.healthCheck.timeoutMs;
    if (typeof timeoutMs !== 'number' || !isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
      throw new SdkError('INVALID_HEALTHCHECK', `healthCheck.timeoutMs must be 1..${MAX_TIMEOUT_MS}`);
    }
    healthCheck = { timeoutMs };
  }
  return {
    sdkVersion: SDK_VERSION,
    id: manifest.id,
    version: manifest.version,
    description: typeof manifest.description === 'string' ? manifest.description.slice(0, 300) : '',
    capabilities,
    configSchema,
    healthCheck,
    widgets: validateWidgets({ ...manifest, capabilities }),
  };
}

/* ---------- config sanitisation ------------------------------------------- */

function validateConfig(config, schema) {
  const src = config === undefined || config === null ? {} : config;
  if (typeof src !== 'object' || Array.isArray(src)) {
    throw new SdkError('CONFIG_INVALID', 'config must be an object');
  }
  const out = {};
  for (const [key, spec] of Object.entries(schema)) {
    const value = src[key];
    if (value === undefined) {
      if (spec.required) throw new SdkError('CONFIG_INVALID', `missing required config "${key}"`);
      if (spec.default !== undefined) out[key] = spec.default;
      continue;
    }
    if (typeof value !== spec.type) {
      throw new SdkError('CONFIG_INVALID', `config "${key}" must be a ${spec.type}`);
    }
    if (spec.type === 'number' && !isFinite(value)) {
      throw new SdkError('CONFIG_INVALID', `config "${key}" must be finite`);
    }
    out[key] = value;
  }
  return out;
}

/* ---------- scoped adapter context ---------------------------------------- */

function createContext(manifest, options = {}) {
  const m = manifest; // already validated by the caller
  const capabilities = new Set(m.capabilities);
  const config = validateConfig(options.config, m.configSchema);
  const maxBytes = Number.isFinite(options.maxResponseBytes) && options.maxResponseBytes > 0
    ? options.maxResponseBytes
    : DEFAULT_MAX_RESPONSE_BYTES;
  const log = typeof options.log === 'function' ? options.log : null;

  function emit(event, fields) {
    if (log) log(Object.assign({ event, integration: m.id }, fields));
  }

  async function readCapped(res) {
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += typeof value === 'string' ? value.length : value.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch { /* best effort */ }
          throw new SdkError('RESPONSE_TOO_LARGE', `response exceeds ${maxBytes} bytes`);
        }
        chunks.push(typeof value === 'string' ? Buffer.from(value) : Buffer.from(value));
      }
      return Buffer.concat(chunks).toString('utf8');
    }
    const text = await res.text();
    if (text.length > maxBytes) {
      throw new SdkError('RESPONSE_TOO_LARGE', `response exceeds ${maxBytes} bytes`);
    }
    return text;
  }

  async function httpGet(url, opts = {}) {
    if (!capabilities.has('net.http.get')) {
      emit('capability.denied', { capability: 'net.http.get', url: String(url).slice(0, 120) });
      throw new SdkError('CAPABILITY_DENIED', 'integration was not granted net.http.get');
    }
    let parsed;
    try { parsed = new URL(String(url)); } catch { parsed = null; }
    if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
      throw new SdkError('INVALID_URL', 'only http(s) URLs may be requested');
    }
    const fetchImpl = options.fetchImpl || (typeof globalThis.fetch === 'function' ? globalThis.fetch : null);
    if (!fetchImpl) throw new SdkError('NO_FETCH_IMPL', 'no fetch implementation available');
    const timeoutMs = Math.min(
      Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS,
      MAX_TIMEOUT_MS
    );
    const controller = new AbortController();
    let timeoutReject;
    const timeoutPromise = new Promise((_, reject) => { timeoutReject = reject; });
    const timer = setTimeout(() => {
      controller.abort();
      timeoutReject(new SdkError('HTTP_TIMEOUT', `request timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    const onExternalAbort = () => controller.abort();
    if (options.signal) {
      if (options.signal.aborted) {
        clearTimeout(timer);
        throw new SdkError('CANCELLED', 'operation cancelled');
      }
      options.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    const started = Date.now();
    try {
      const res = await Promise.race([fetchImpl(parsed.href, { signal: controller.signal }), timeoutPromise]);
      const contentLength = res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : null;
      if (contentLength != null && Number(contentLength) > maxBytes) {
        emit('http.rejected', { url: parsed.origin + parsed.pathname, reason: 'RESPONSE_TOO_LARGE', status: res.status });
        throw new SdkError('RESPONSE_TOO_LARGE', `response declares ${contentLength} bytes (> ${maxBytes})`);
      }
      if (!res.ok) {
        emit('http.get', { url: parsed.origin + parsed.pathname, ok: false, status: res.status, ms: Date.now() - started });
        return { ok: false, status: res.status, json: null, text: '', bytes: 0 };
      }
      const text = await readCapped(res);
      let json = null;
      try { json = JSON.parse(text); } catch { json = null; }
      emit('http.get', { url: parsed.origin + parsed.pathname, ok: true, status: res.status, bytes: text.length, ms: Date.now() - started });
      return { ok: true, status: res.status, json, text, bytes: text.length };
    } catch (err) {
      if (err instanceof SdkError) throw err;
      if (options.signal && options.signal.aborted) {
        emit('http.cancelled', { url: parsed.origin + parsed.pathname });
        throw new SdkError('CANCELLED', 'operation cancelled');
      }
      emit('http.timeout', { url: parsed.origin + parsed.pathname, timeoutMs });
      throw new SdkError('HTTP_TIMEOUT', `request timed out after ${timeoutMs} ms`);
    } finally {
      clearTimeout(timer);
      if (options.signal) options.signal.removeEventListener('abort', onExternalAbort);
    }
  }

  return {
    id: m.id,
    version: m.version,
    config,
    capabilities: m.capabilities.slice(),
    has(capability) { return capabilities.has(capability); },
    httpGet,
    log: emit,
  };
}

/* ---------- probe runner --------------------------------------------------- */

function withTimeout(run, timeoutMs, signal, code) {
  return new Promise((resolve, reject) => {
    const task = (async () => run())();
    const timer = setTimeout(() => reject(new SdkError(code, `timed out after ${timeoutMs} ms`)), timeoutMs);
    const onAbort = () => reject(new SdkError('CANCELLED', 'operation cancelled'));
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer);
        reject(new SdkError('CANCELLED', 'operation cancelled'));
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    task.then(resolve, reject).finally(() => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    });
  });
}

function validateProbeResult(result) {
  if (!result || typeof result !== 'object') {
    throw new SdkError('INVALID_PROBE_RESULT', 'probe must return an object');
  }
  if (!STATES.includes(result.state)) {
    throw new SdkError('INVALID_PROBE_RESULT', `state must be one of: ${STATES.join(', ')}`);
  }
  const summary = typeof result.summary === 'string' ? result.summary.slice(0, MAX_SUMMARY_CHARS) : '';
  const details = [];
  if (Array.isArray(result.details)) {
    for (const d of result.details) {
      if (details.length >= MAX_DETAILS) break;
      if (d && typeof d === 'object' && typeof d.label === 'string' && typeof d.value === 'string') {
        details.push({ label: d.label.slice(0, 40), value: d.value.slice(0, 120) });
      }
    }
  }
  return { state: result.state, summary, details };
}

async function runProbe(manifest, adapter, options = {}) {
  const m = validateManifest(manifest);
  if (!adapter || typeof adapter.probe !== 'function') {
    throw new SdkError('INVALID_ADAPTER', 'adapter must export probe(ctx)');
  }
  const ctx = createContext(m, options);
  const timeoutMs = m.healthCheck ? m.healthCheck.timeoutMs : DEFAULT_TIMEOUT_MS;
  const result = await withTimeout(() => adapter.probe(ctx), timeoutMs, options.signal, 'PROBE_TIMEOUT');
  return validateProbeResult(result);
}

/* ---------- registry: approve / verify / uninstall ------------------------- */

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

async function readLock(registryDir) {
  const lockPath = path.join(registryDir, LOCK_FILE);
  let raw;
  try {
    raw = await fs.readFile(lockPath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { integrations: {} };
    throw err;
  }
  let lock;
  try {
    lock = JSON.parse(raw);
  } catch {
    throw new SdkError('LOCK_CORRUPT', `${LOCK_FILE} is not valid JSON`);
  }
  if (!lock || typeof lock !== 'object' || !lock.integrations || typeof lock.integrations !== 'object') {
    throw new SdkError('LOCK_CORRUPT', `${LOCK_FILE} must hold an integrations object`);
  }
  return lock;
}

async function writeLock(registryDir, lock) {
  await fs.writeFile(path.join(registryDir, LOCK_FILE), JSON.stringify(lock, null, 2) + '\n', 'utf8');
}

// Explicit approval step: validates, installs files, records the checksum.
async function installIntegration(registryDir, input) {
  const manifest = typeof input.manifest === 'string' ? JSON.parse(input.manifest) : input.manifest;
  const m = validateManifest(manifest);
  if (typeof input.adapterCode !== 'string' || !input.adapterCode.trim()) {
    throw new SdkError('INVALID_ADAPTER', 'adapterCode must be a non-empty string');
  }
  await fs.mkdir(registryDir, { recursive: true });
  const manifestPath = path.join(registryDir, `${m.id}.manifest.json`);
  const adapterPath = path.join(registryDir, `${m.id}.adapter.js`);
  await fs.writeFile(manifestPath, JSON.stringify(m, null, 2) + '\n', 'utf8');
  await fs.writeFile(adapterPath, input.adapterCode, 'utf8');
  const lock = await readLock(registryDir);
  lock.integrations[m.id] = {
    version: m.version,
    adapterSha256: sha256Hex(Buffer.from(input.adapterCode, 'utf8')),
    approvedAt: new Date().toISOString(),
  };
  await writeLock(registryDir, lock);
  return { id: m.id, version: m.version, manifestPath, adapterPath };
}

// Fail-safe loader: checksum mismatch or invalid manifests are rejected, not run.
async function loadInstalled(registryDir) {
  const lock = await readLock(registryDir);
  const entries = [];
  const rejected = [];
  for (const [id, rec] of Object.entries(lock.integrations)) {
    try {
      if (!ID_RE.test(id)) {
        rejected.push({ id, reason: 'PATH_ESCAPE' });
        continue;
      }
      const manifestPath = path.join(registryDir, `${id}.manifest.json`);
      const adapterPath = path.join(registryDir, `${id}.adapter.js`);
      const adapterBytes = await fs.readFile(adapterPath);
      if (sha256Hex(adapterBytes) !== rec.adapterSha256) {
        rejected.push({ id, reason: 'CHECKSUM_MISMATCH' });
        continue;
      }
      const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
      validateManifest(manifest); // refuse unsupported SDK versions here too
      const adapter = require(adapterPath);
      if (!adapter || typeof adapter.probe !== 'function') {
        rejected.push({ id, reason: 'INVALID_ADAPTER' });
        continue;
      }
      entries.push({ manifest, adapter, record: rec });
    } catch (err) {
      rejected.push({ id, reason: err instanceof SdkError ? err.code : 'LOAD_FAILED' });
    }
  }
  return { entries, rejected };
}

// Uninstall cleanup: remove files and the lock entry.
async function uninstallIntegration(registryDir, id) {
  if (!ID_RE.test(String(id))) throw new SdkError('INVALID_ID', `id must match ${ID_RE}`);
  const removed = [];
  for (const name of [`${id}.manifest.json`, `${id}.adapter.js`]) {
    try {
      await fs.unlink(path.join(registryDir, name));
      removed.push(name);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  const lock = await readLock(registryDir);
  if (lock.integrations[id]) {
    delete lock.integrations[id];
    await writeLock(registryDir, lock);
    removed.push(LOCK_FILE + ':' + id);
  }
  return { removed };
}

module.exports = {
  SDK_VERSION,
  CAPABILITIES,
  STATES,
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  DEFAULT_MAX_RESPONSE_BYTES,
  MAX_DETAILS,
  SdkError,
  validateManifest,
  validateConfig,
  createContext,
  runProbe,
  validateProbeResult,
  sha256Hex,
  installIntegration,
  loadInstalled,
  uninstallIntegration,
};
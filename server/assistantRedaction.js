'use strict';

// Issue #63: the central, provider-aware redaction layer for the assistant.
//
// The installation must never leak sensitive network details to a REMOTE model
// provider. This module is the single chokepoint every tool observation passes
// through before it is serialized into provider messages, so a future tool
// cannot accidentally bypass the policy.
//
// Scope rules:
//  - 'local'  (e.g. Ollama on the same host): the value is returned unchanged,
//    so local diagnostics keep full detail.
//  - 'remote' (any OpenAI-compatible endpoint): targets are redacted. Full URLs
//    collapse to a scheme+port descriptor (host, path, query, fragment and
//    userinfo are dropped), secret-looking fields are masked, and URLs embedded
//    in free text are scrubbed. Service rows keep id/name/scheme/port so the
//    assistant stays usable for diagnostics without exposing the host.

const SENSITIVE_KEY_PATTERN =
  /(authorization|proxy-authorization|cookie|set-cookie|api[-_]?key|x-api-key|token|secret|password|passwd|credential|bearer|session)/i;
const EMBEDDED_URL_RE = /https?:\/\/[^\s'"<>]+/gi;

const REDACTED = '[redacted]';
const REDACTED_URL = '[redacted-url]';
const MAX_TAGS = 20;

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function parseHttpUrl(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) return null;
  try {
    const parsed = new URL(raw.trim());
    return ['http:', 'https:'].includes(parsed.protocol) ? parsed : null;
  } catch {
    return null;
  }
}

// A URL collapses to scheme + (actual or default) port. Host, path, query,
// fragment and userinfo are never carried across the provider boundary.
function redactUrl(raw) {
  const parsed = parseHttpUrl(raw);
  if (!parsed) return null;
  const scheme = parsed.protocol.replace(':', '');
  const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
  return { scheme, port };
}

function redactString(value) {
  if (parseHttpUrl(value) !== null) return REDACTED_URL;
  return String(value).replace(EMBEDDED_URL_RE, REDACTED_URL);
}

// Service-shaped row -> privacy-safe projection. Keeps id/name/scheme/port and
// bounded tags so diagnostics remain meaningful; the URL itself is dropped.
function redactServiceRow(row) {
  const src = isPlainObject(row) ? row : {};
  const desc = redactUrl(src.url);
  const interval = Number(src.intervalMs);
  return {
    id: typeof src.id === 'string' ? src.id : null,
    name: typeof src.name === 'string' ? src.name : null,
    scheme: desc ? desc.scheme : null,
    port: desc ? desc.port : null,
    intervalMs: Number.isFinite(interval) ? interval : null,
    tags: Array.isArray(src.tags) ? src.tags.slice(0, MAX_TAGS).map((t) => (typeof t === 'string' ? redactString(t) : t)) : [],
    url: null,
    urlRedacted: true
  };
}

function looksLikeServiceRow(value) {
  return isPlainObject(value)
    && typeof value.url === 'string'
    && parseHttpUrl(value.url) !== null
    && (typeof value.id === 'string' || typeof value.name === 'string');
}

function redactDeep(value) {
  if (typeof value === 'string') return redactString(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (isPlainObject(value)) {
    if (looksLikeServiceRow(value)) return redactServiceRow(value);
    const out = {};
    for (const [key, child] of Object.entries(value)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) { out[key] = REDACTED; continue; }
      out[key] = redactDeep(child);
    }
    return out;
  }
  return value;
}

// Central entry point. scope 'remote' redacts; anything else (local / unknown)
// returns the value untouched so local diagnostics keep full detail.
function redactObservation(value, scope) {
  if (scope !== 'remote') return value;
  return redactDeep(value);
}

module.exports = {
  redactObservation,
  redactUrl,
  redactServiceRow,
  redactString,
  REDACTED,
  REDACTED_URL
};
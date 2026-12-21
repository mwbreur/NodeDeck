'use strict';

// Service configuration: validation rules (unchanged from the bootstrap API)
// plus seeding of the file-based config into the SQLite volume.

const fs = require('node:fs/promises');
const { PROBE_TYPES, normalizeProbeType } = require('../shared/probe-types.js');

const DEFAULT_INTERVAL_MS = 60_000;
const MIN_INTERVAL_MS = 15_000;
const MAX_INTERVAL_MS = 300_000;

const SEED_MTIME_META_KEY = 'services_seed_mtime';

const SERVICE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

// Issue #81: canonical rules live in shared/probe-types.js (DEFAULT_PROBE_TYPE
// is used by the shared normalizer); this wrapper keeps the strict, id-bearing
// error contract required by validateServices.
function normalizeProbeTypeForService(id, raw) {
  try {
    return normalizeProbeType(raw);
  } catch {
    const value = String(raw === undefined || raw === null ? '' : raw).trim().toLowerCase();
    throw new Error('Service ' + id + ' has an unsupported probe type: ' + value);
  }
}

function validateServices(value) {
  if (!Array.isArray(value)) throw new Error('services.json must contain an array');
  const ids = new Set();
  return value.map((item) => {
    if (!item || typeof item !== 'object') throw new Error('Each service must be an object');
    const id = String(item.id || '').trim();
    const name = String(item.name || '').trim();
    if (!SERVICE_ID_PATTERN.test(id)) throw new Error('Invalid service id: ' + id);
    if (!name || name.length > 100) throw new Error('Service ' + id + ' needs a name (max 100 characters)');
    if (ids.has(id)) throw new Error('Duplicate service id: ' + id);
    ids.add(id);
    let parsed;
    try { parsed = new URL(item.url); } catch { throw new Error('Service ' + id + ' has an invalid URL'); }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
      throw new Error('Service ' + id + ' URL must be HTTP(S) and must not contain credentials');
    }
    const requested = Number(item.intervalMs || DEFAULT_INTERVAL_MS);
    const intervalMs = Math.max(MIN_INTERVAL_MS, Math.min(MAX_INTERVAL_MS, Number.isFinite(requested) ? requested : DEFAULT_INTERVAL_MS));
    const probeType = normalizeProbeTypeForService(id, item.probeType);
    return { id, name, url: parsed.toString(), intervalMs, probeType };
  });
}

// Non-mutating diagnostic validation (issue #61). Applies the same rules as
// validateServices() to already-persisted records but never trims, clamps or
// rewrites values — diagnostics must not silently normalize stored state.
// Returns { valid, issues } where each issue is { index, code }. Codes are
// fixed reason strings; they never carry URLs, hostnames or credentials.
function inspectServices(value) {
  if (!Array.isArray(value)) return { valid: false, issues: [{ code: 'NOT_ARRAY' }] };
  const issues = [];
  const seenIds = new Set();
  value.forEach((item, index) => {
    if (!item || typeof item !== 'object') {
      issues.push({ index, code: 'NOT_OBJECT' });
      return;
    }
    const id = String(item.id || '').trim();
    if (!SERVICE_ID_PATTERN.test(id)) issues.push({ index, code: 'INVALID_ID' });
    else if (seenIds.has(id)) issues.push({ index, code: 'DUPLICATE_ID' });
    else seenIds.add(id);
    const name = String(item.name || '').trim();
    if (!name) issues.push({ index, code: 'MISSING_NAME' });
    else if (name.length > 100) issues.push({ index, code: 'NAME_TOO_LONG' });
    let parsed = null;
    try { parsed = new URL(item.url); } catch { /* reported below */ }
    if (!parsed) issues.push({ index, code: 'INVALID_URL' });
    else if (!['http:', 'https:'].includes(parsed.protocol)) issues.push({ index, code: 'UNSUPPORTED_SCHEME' });
    else if (parsed.username || parsed.password) issues.push({ index, code: 'EMBEDDED_CREDENTIALS' });
    const intervalMs = Number(item.intervalMs);
    if (!Number.isFinite(intervalMs)) issues.push({ index, code: 'INVALID_INTERVAL' });
    else if (intervalMs < MIN_INTERVAL_MS || intervalMs > MAX_INTERVAL_MS) issues.push({ index, code: 'INTERVAL_OUT_OF_RANGE' });
    if (item.probeType !== undefined && item.probeType !== null && String(item.probeType).trim() !== '') {
      if (!PROBE_TYPES.includes(String(item.probeType).trim().toLowerCase())) {
        issues.push({ index, code: 'INVALID_PROBE_TYPE' });
      }
    }
  });
  return { valid: issues.length === 0, issues };
}

// Seed the configured services into the database from the mounted services
// file. Re-seeding happens when the file's mtime differs from the recorded
// meta value, so editing the file updates the running configuration. When no
// file exists (nothing mounted), the database is authoritative and the
// previously persisted configuration is kept as-is.
async function seedConfig(store, servicesFile) {
  let stat = null;
  try {
    stat = await fs.stat(servicesFile);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (!stat) return store.listServices();
  // Millisecond granularity keeps the comparison stable even when the
  // filesystem reports sub-millisecond mtime fractions.
  const stamp = String(Math.trunc(stat.mtimeMs));
  if (store.getMeta(SEED_MTIME_META_KEY) === stamp) return store.listServices();
  const raw = JSON.parse(await fs.readFile(servicesFile, 'utf8'));
  const validated = validateServices(raw);
  store.replaceServices(validated);
  store.setMeta(SEED_MTIME_META_KEY, stamp);
  return validated;
}

module.exports = { validateServices, inspectServices, seedConfig, SEED_MTIME_META_KEY, PROBE_TYPES, DEFAULT_INTERVAL_MS, MIN_INTERVAL_MS, MAX_INTERVAL_MS };
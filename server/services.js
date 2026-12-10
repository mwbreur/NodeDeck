'use strict';

// Service configuration: validation rules (unchanged from the bootstrap API)
// plus seeding of the file-based config into the SQLite volume.

const fs = require('node:fs/promises');

const DEFAULT_INTERVAL_MS = 60_000;
const MIN_INTERVAL_MS = 15_000;
const MAX_INTERVAL_MS = 300_000;

const SEED_MTIME_META_KEY = 'services_seed_mtime';

function validateServices(value) {
  if (!Array.isArray(value)) throw new Error('services.json must contain an array');
  const ids = new Set();
  return value.map((item) => {
    if (!item || typeof item !== 'object') throw new Error('Each service must be an object');
    const id = String(item.id || '').trim();
    const name = String(item.name || '').trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(id)) throw new Error('Invalid service id: ' + id);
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
    return { id, name, url: parsed.toString(), intervalMs };
  });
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

module.exports = { validateServices, seedConfig, SEED_MTIME_META_KEY, DEFAULT_INTERVAL_MS, MIN_INTERVAL_MS, MAX_INTERVAL_MS };
'use strict';

const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { URL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = process.env.NODEDECK_DATA_DIR || path.join(ROOT, 'data');
const SERVICES_FILE = process.env.NODEDECK_SERVICES_FILE || path.join(DATA_DIR, 'services.json');
const HISTORY_FILE = path.join(DATA_DIR, 'history.json');
const PORT = Number(process.env.PORT || 8097);
const HOST = process.env.HOST || '127.0.0.1';
const VERSION = process.env.npm_package_version || require('../package.json').version;
const DEFAULT_INTERVAL_MS = 60_000;
const MIN_INTERVAL_MS = 15_000;
const MAX_INTERVAL_MS = 300_000;
const MAX_HISTORY_PER_SERVICE = 300;
const PROBE_TIMEOUT_MS = 4_000;
const MAX_PARALLEL_PROBES = 8;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon'
};

let services = [];
let latest = Object.create(null);
let history = Object.create(null);
let probeInProgress = false;

async function readJson(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

async function writeJsonAtomic(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = file + '.tmp';
  await fs.writeFile(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  await fs.rename(temp, file);
}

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

async function loadConfiguration() {
  const configured = await readJson(SERVICES_FILE, []);
  services = validateServices(configured);
  history = await readJson(HISTORY_FILE, {});
  if (!history || typeof history !== 'object' || Array.isArray(history)) history = {};
  for (const service of services) {
    if (!Array.isArray(history[service.id])) history[service.id] = [];
    const samples = history[service.id].slice(-MAX_HISTORY_PER_SERVICE);
    history[service.id] = samples;
    if (samples.length) latest[service.id] = samples[samples.length - 1];
  }
}

async function probe(service) {
  const started = Date.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  let sample;
  try {
    const response = await fetch(service.url, {
      method: 'GET',
      redirect: 'manual',
      cache: 'no-store',
      signal: controller.signal,
      headers: { 'User-Agent': 'NodeDeck-Monitor/0.1' }
    });
    sample = {
      id: service.id,
      state: response.status >= 200 && response.status < 400 ? 'up' : 'down',
      statusCode: response.status,
      latencyMs: Date.now() - started,
      checkedAt: new Date().toISOString()
    };
    if (response.body) await response.body.cancel().catch(() => {});
  } catch (error) {
    sample = {
      id: service.id,
      state: 'unreachable',
      statusCode: null,
      latencyMs: Date.now() - started,
      error: error.name === 'AbortError' ? 'timeout' : 'connection-failed',
      checkedAt: new Date().toISOString()
    };
  } finally {
    clearTimeout(timeout);
  }

  latest[service.id] = sample;
  const samples = history[service.id] || (history[service.id] = []);
  samples.push(sample);
  if (samples.length > MAX_HISTORY_PER_SERVICE) samples.splice(0, samples.length - MAX_HISTORY_PER_SERVICE);
  return sample;
}

async function runProbeCycle() {
  if (probeInProgress || !services.length) return;
  probeInProgress = true;
  try {
    const due = services.filter((service) => {
      const previous = latest[service.id];
      const checkedAt = previous ? Date.parse(previous.checkedAt) : NaN;
      return !Number.isFinite(checkedAt) || Date.now() - checkedAt >= service.intervalMs;
    });
    // Keep probes concurrent enough for larger dashboards without allowing an unbounded
    // fan-out against the monitored network.
    for (let i = 0; i < due.length; i += MAX_PARALLEL_PROBES) {
      await Promise.all(due.slice(i, i + MAX_PARALLEL_PROBES).map(probe));
    }
    await writeJsonAtomic(HISTORY_FILE, history);
  } catch (error) {
    console.error('[NodeDeck] probe cycle failed:', error.message);
  } finally {
    probeInProgress = false;
  }
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
}

const PUBLIC_ROOT_FILES = new Set([
  'index.html', 'app.js', 'style.css', 'tokens.css', 'favicon.js',
  'history.js', 'kiosk.js', 'palette-upgrade.js', 'probe.js', 'sparkline.js',
  'alerts.js', 'reports.js', 'sw.js', 'manifest.webmanifest'
]);

function isPublicAsset(relativePath) {
  const parts = relativePath.split(path.sep);
  if (parts.length === 1) return PUBLIC_ROOT_FILES.has(parts[0]);
  return parts[0] === 'icons' && parts.slice(1).every((part) => part && !part.startsWith('.'));
}

async function serveStatic(pathname, res, method = 'GET') {
  const requested = pathname === '/' ? '/index.html' : pathname;
  let decoded;
  try { decoded = decodeURIComponent(requested); } catch { res.writeHead(400).end('Bad request'); return; }
  const file = path.resolve(ROOT, '.' + decoded);
  if (file !== ROOT && !file.startsWith(ROOT + path.sep)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  try {
    // Serve only the dashboard's public assets. Never expose the repository tree (config,
    // data, source, tests, package metadata, dotfiles) through the static file handler.
    const real = await fs.realpath(file);
    const relative = path.relative(ROOT, real);
    if (!isPublicAsset(relative)) {
      res.writeHead(404).end('Not found');
      return;
    }
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      res.writeHead(404).end('Not found');
      return;
    }
    const data = await fs.readFile(file);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': data.length,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin'
    });
    if (method === 'HEAD') res.end();
    else res.end(data);
  } catch (error) {
    res.writeHead(error.code === 'ENOENT' ? 404 : 500).end(error.code === 'ENOENT' ? 'Not found' : 'Server error');
  }
}

const server = http.createServer(async (req, res) => {
  let parsed;
  try { parsed = new URL(req.url, 'http://localhost'); } catch { res.writeHead(400).end('Bad request'); return; }
  if (req.method === 'GET' && parsed.pathname === '/api/v1/health') {
    sendJson(res, 200, { status: 'ok', version: VERSION, servicesConfigured: services.length, probeInProgress });
    return;
  }
  if (req.method === 'GET' && parsed.pathname === '/api/v1/services') {
    sendJson(res, 200, { services: services.map(({ id, name, url, intervalMs }) => ({ id, name, url, intervalMs })) });
    return;
  }
  if (req.method === 'GET' && parsed.pathname === '/api/v1/status') {
    sendJson(res, 200, { checkedAt: new Date().toISOString(), status: latest });
    return;
  }
  if (req.method !== 'GET' && parsed.pathname.startsWith('/api/')) {
    sendJson(res, 405, { error: 'This bootstrap API is read-only. Configure services in the mounted services.json file.' });
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' }).end('Method not allowed');
    return;
  }
  await serveStatic(parsed.pathname, res, req.method);
});

async function start() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await loadConfiguration();
  server.listen(PORT, HOST, () => {
    console.log('[NodeDeck] listening on ' + HOST + ':' + PORT);
    console.log('[NodeDeck] loaded ' + services.length + ' configured services');
  });
  await runProbeCycle();
  const scheduler = setInterval(runProbeCycle, 5_000);
  scheduler.unref();
}

function shutdown(signal) {
  console.log('[NodeDeck] received ' + signal + ', shutting down');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

start().catch((error) => {
  console.error('[NodeDeck] startup failed:', error);
  process.exit(1);
});

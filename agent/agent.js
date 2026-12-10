#!/usr/bin/env node
/* NodeDeck local integration agent. See docs/INTEGRATIONS.md. */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const security = require('./security.js');
const { sendJson } = require('./http.js');

const CONFIG_PATH = path.join(__dirname, 'config.json');
let config;
try {
  config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
} catch {
  config = {};
}

const PORT = Number(config.port) || 8792;
const HOST = config.host || '127.0.0.1';
const integrations = config.integrations && typeof config.integrations === 'object' ? config.integrations : {};

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, `http://${HOST}:${PORT}`);
  } catch {
    sendJson(res, 400, { error: 'bad request' });
    return;
  }

  // The agent currently supports browser GET probes only. Explicitly answer
  // preflights so callers receive a useful response instead of a misleading 404.
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET, OPTIONS');
    sendJson(res, 405, { error: 'method not allowed' });
    return;
  }

  if (url.pathname === '/health') {
    sendJson(res, 200, { ok: true, integrations: Object.keys(integrations) });
    return;
  }

  const m = url.pathname.match(/^\/status\/([a-z0-9-]+)$/);
  if (!m) {
    sendJson(res, 404, { error: 'not found' });
    return;
  }
  const id = m[1];
  const cfg = integrations[id];
  if (!cfg || !cfg.baseUrl) {
    sendJson(res, 404, { error: 'integration not configured: ' + id });
    return;
  }
  /* Pairing token (issue #18): when config.pairingToken is set, every caller
   * must present it as "Authorization: Bearer <token>". */
  const pairingToken = config.pairingToken || '';
  const auth = String(req.headers['authorization'] || '');
  if (!security.validatePairingToken(auth, pairingToken)) {
    sendJson(res, 401, { error: 'unauthorized: missing or invalid pairing token' });
    return;
  }

  const headers = { Accept: 'application/json' };
  if (cfg.token) {
    headers.Authorization = /^Bearer\s/i.test(cfg.token) ? cfg.token : 'Bearer ' + cfg.token;
  }
  if (cfg.authHeader && cfg.authHeader.name && cfg.authHeader.value) {
    headers[cfg.authHeader.name] = cfg.authHeader.value;
  }

  try {
    const base = String(cfg.baseUrl).replace(/\/+$/, '');
    const statusPath = cfg.statusPath || '';
    const upstream = await fetch(base + statusPath, {
      headers,
      signal: AbortSignal.timeout(Number(cfg.timeoutMs) || 8000),
    });
    const body = await upstream.text();
    // Preserve upstream status: the browser's classifier relies on 401/403,
    // 404 and 5xx to distinguish auth/configuration failures from outages.
    res.statusCode = upstream.status;
    res.setHeader('Content-Type', upstream.headers.get('content-type') || 'application/json');
    res.end(body);
  } catch {
    sendJson(res, 502, { error: 'upstream request failed' });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`NodeDeck agent listening on http://${HOST}:${PORT} (${Object.keys(integrations).length} integrations configured)`);
});

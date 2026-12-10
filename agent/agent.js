#!/usr/bin/env node
/* agent/agent.js — NodeDeck local integration agent (issue #7).
 *
 * Holds credentials LOCALLY (agent/config.json, gitignored) and proxies vendor
 * APIs so the browser never sees tokens and never hits CORS walls.
 *
 * Endpoints:
 *   GET /health         -> { ok: true, integrations: [ids] }
 *   GET /status/:id     -> vendor JSON passthrough for the configured integration
 *
 * Start:  node agent/agent.js        (port from config.json, default 8792)
 * Config: agent/config.example.json -> copy to agent/config.json and fill in.
 *
 * Security notes:
 *   - config.json is gitignored; never commit tokens.
 *   - Tokens are injected server-side and never logged.
 *   - The agent binds to 127.0.0.1 by default; expose it only deliberately.
 */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const security = require('./security.js');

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
function json(res, status, body) {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(body));
}


const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  res.setHeader('Access-Control-Allow-Origin', '*');

  if (url.pathname === '/health') {
    json(res, 200, { ok: true, integrations: Object.keys(integrations) });
    return;
  }

  const m = url.pathname.match(/^\/status\/([a-z0-9-]+)$/);
  if (!m) {
    json(res, 404, { error: 'not found' });
    return;
  }
  const id = m[1];
  const cfg = integrations[id];
  if (!cfg || !cfg.baseUrl) {
    json(res, 404, { error: 'integration not configured: ' + id });
    return;
  }
  /* Pairing token (issue #18): when config.pairingToken is set, every caller
   * must present it as "Authorization: Bearer <token>". Revocation = remove or
   * rotate the token in config.json and restart. /health stays open for liveness. */
  const pairingToken = config.pairingToken || '';
  const auth = String(req.headers['authorization'] || '');
  if (!security.validatePairingToken(auth, pairingToken)) {
    json(res, 401, { error: 'unauthorized: missing or invalid pairing token' });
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
    res.setHeader('Content-Type', upstream.headers.get('content-type') || 'application/json');
    res.end(body); /* status passthrough: browser-side classify() maps 401/403/404/5xx */
  } catch (err) {
    json(res, 502, { error: 'upstream failed: ' + String((err && err.message) || err) });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`NodeDeck agent listening on http://${HOST}:${PORT} (${Object.keys(integrations).length} integrations configured)`);
});
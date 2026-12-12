#!/usr/bin/env node
/* NodeDeck local integration agent. See docs/INTEGRATIONS.md. */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const security = require('./security.js');
const { sendJson } = require('./http.js');
const { createCollector, PROTOCOL_VERSION } = require('./metrics.js');

/* Issue #25: conservative default bound for proxied upstream bodies. A faulty
 * or compromised upstream must never be able to make the agent buffer
 * unbounded memory. Override globally via config.maxResponseBytes or per
 * integration via integrations.<id>.maxResponseBytes. */
const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024;

const CONFIG_PATH = path.join(__dirname, 'config.json');

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch {
    return {};
  }
}

/* Best-effort release of the upstream body when the size limit trips or the
 * request aborts; never throws into the caller's error path. */
async function cancelBody(upstream, reader) {
  try {
    if (reader) await reader.cancel();
    else if (upstream.body) await upstream.body.cancel();
  } catch { /* stream already gone — nothing left to release */ }
}

/* Build the agent HTTP server from a plain config object. Exported so the
 * test-suite can run the REAL server against a mock upstream (issue #25)
 * instead of exercising only pure helpers. The CLI entry at the bottom keeps
 * the original standalone behaviour. */
function createAgentServer(config) {
  const cfg = config && typeof config === 'object' ? config : {};
  const integrations = cfg.integrations && typeof cfg.integrations === 'object' ? cfg.integrations : {};
  const pairingToken = cfg.pairingToken || '';
  /* Issue #24: exact-origin allowlist. Empty/absent keeps the wildcard for
   * compatibility (interim policy from PR #23); a configured list is enforced
   * with exact matching and arbitrary Origin values are never reflected. */
  const allowedOrigins = Array.isArray(cfg.allowedOrigins)
    ? cfg.allowedOrigins.map((o) => String(o).trim().replace(/\/+$/, '')).filter(Boolean)
    : [];
  const globalMaxBytes = Number(cfg.maxResponseBytes) > 0 ? Number(cfg.maxResponseBytes) : DEFAULT_MAX_RESPONSE_BYTES;

  /* Issue #33: opt-in host metrics endpoints. The collector is built lazily so
   * a misconfigured names/paths list cannot crash boot; disabled by default. */
  const metricsCfg = cfg.metrics && typeof cfg.metrics === 'object' ? cfg.metrics : {};
  const metricsEnabled = metricsCfg.enabled === true;
  let metricsCollector = null;
  function getMetricsCollector() {
    if (!metricsCollector) {
      metricsCollector = createCollector({ names: metricsCfg.names, paths: metricsCfg.paths });
    }
    return metricsCollector;
  }

  return http.createServer(async (req, res) => {
    let url;
    try {
      url = new URL(req.url, 'http://local-agent');
    } catch {
      sendJson(res, 400, { error: 'bad request' });
      return;
    }

    const cors = security.resolveCorsOrigin(req.headers.origin, allowedOrigins);
    res.setHeader('Vary', 'Origin');
    if (!cors.allowed) {
      // Reject without reflecting the caller's Origin back at them.
      sendJson(res, 403, { error: 'origin not allowed' });
      return;
    }
    if (cors.acao) res.setHeader('Access-Control-Allow-Origin', cors.acao);
    // Preflights advertise only what the browser client actually needs.
    res.setHeader('Access-Control-Allow-Methods', 'GET');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization');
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

    /* Issue #33: host metrics wire contract v1. Mounted only when
     * config.metrics.enabled === true; otherwise these paths fall through to
     * the normal 404 below. Pairing-token gated exactly like /status/* —
     * metrics describe the host, never the configured integrations. */
    if (metricsEnabled && (url.pathname === '/metrics/capabilities' || url.pathname === '/metrics/sample')) {
      const auth = String(req.headers['authorization'] || '');
      if (!security.validatePairingToken(auth, pairingToken)) {
        sendJson(res, 401, { error: 'unauthorized: missing or invalid pairing token' });
        return;
      }
      try {
        const collector = getMetricsCollector();
        if (url.pathname === '/metrics/capabilities') {
          sendJson(res, 200, { protocolVersion: PROTOCOL_VERSION, enabled: true, capabilities: collector.capabilities() });
        } else {
          sendJson(res, 200, collector.collect());
        }
      } catch {
        sendJson(res, 500, { error: 'metrics collection failed' });
      }
      return;
    }

    const m = url.pathname.match(/^\/status\/([a-z0-9-]+)$/);
    if (!m) {
      sendJson(res, 404, { error: 'not found' });
      return;
    }
    const id = m[1];
    const integ = integrations[id];
    if (!integ || !integ.baseUrl) {
      sendJson(res, 404, { error: 'integration not configured: ' + id });
      return;
    }
    /* Pairing token (issue #18): when config.pairingToken is set, every caller
     * must present it as "Authorization: Bearer <token>". */
    const auth = String(req.headers['authorization'] || '');
    if (!security.validatePairingToken(auth, pairingToken)) {
      sendJson(res, 401, { error: 'unauthorized: missing or invalid pairing token' });
      return;
    }

    const headers = { Accept: 'application/json' };
    if (integ.token) {
      headers.Authorization = /^Bearer\s/i.test(integ.token) ? integ.token : 'Bearer ' + integ.token;
    }
    if (integ.authHeader && integ.authHeader.name && integ.authHeader.value) {
      headers[integ.authHeader.name] = integ.authHeader.value;
    }

    const limit = Number(integ.maxResponseBytes) > 0 ? Number(integ.maxResponseBytes) : globalMaxBytes;

    try {
      const base = String(integ.baseUrl).replace(/\/+$/, '');
      const statusPath = integ.statusPath || '';
      const upstream = await fetch(base + statusPath, {
        headers,
        // The signal covers header AND body reads, so a stalled body aborts too.
        signal: AbortSignal.timeout(Number(integ.timeoutMs) || 8000),
      });
      /* Issue #25: enforce the bound WHILE STREAMING — trusting Content-Length
       * alone is not enough for chunked responses. */
      const declared = Number(upstream.headers.get('content-length')) || 0;
      if (declared > limit) {
        await cancelBody(upstream);
        sendJson(res, 502, { error: 'upstream response too large (limit ' + limit + ' bytes)' });
        return;
      }
      const chunks = [];
      let size = 0;
      let overflow = false;
      if (upstream.body && typeof upstream.body.getReader === 'function') {
        const reader = upstream.body.getReader();
        for (;;) {
          const read = await reader.read();
          if (read.done) break;
          size += read.value.length;
          if (size > limit) {
            overflow = true;
            await cancelBody(upstream, reader);
            break;
          }
          chunks.push(read.value);
        }
      } else {
        const buf = Buffer.from(await upstream.arrayBuffer());
        if (buf.length > limit) overflow = true;
        else chunks.push(buf);
      }
      if (overflow) {
        sendJson(res, 502, { error: 'upstream response too large (limit ' + limit + ' bytes)' });
        return;
      }
      // Preserve upstream status: the browser's classifier relies on 401/403,
      // 404 and 5xx to distinguish auth/configuration failures from outages.
      res.statusCode = upstream.status;
      res.setHeader('Content-Type', upstream.headers.get('content-type') || 'application/json');
      res.end(Buffer.concat(chunks));
    } catch {
      sendJson(res, 502, { error: 'upstream request failed' });
    }
  });
}

if (require.main === module) {
  const config = loadConfig();
  const PORT = Number(config.port) || 8792;
  const HOST = config.host || '127.0.0.1';
  const integrations = config.integrations && typeof config.integrations === 'object' ? config.integrations : {};
  const server = createAgentServer(config);
  server.listen(PORT, HOST, () => {
    console.log(`NodeDeck agent listening on http://${HOST}:${PORT} (${Object.keys(integrations).length} integrations configured)`);
  });
}

module.exports = { createAgentServer, loadConfig, DEFAULT_MAX_RESPONSE_BYTES, CONFIG_PATH };
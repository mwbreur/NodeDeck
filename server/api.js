'use strict';

// Bootstrap API router. Health/services/status stay read-only; issue #17 adds
// backup/restore operations (list, create, import upload, download, restore).
// Service configuration remains file-based until authentication lands. All
// request bodies are bounded; uploads stream with an early cut past the cap.

const fs = require('node:fs');

const MAX_JSON_BODY_BYTES = 4096;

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

// Map typed BackupError codes to HTTP statuses. Unknown codes -> 400.
function backupErrorStatus(error) {
  if (!error) return 400;
  switch (error.code) {
    case 'NOT_FOUND': return 404;
    case 'SECRET_KEY_REQUIRED': return 409;
    case 'SCHEMA_TOO_NEW': return 409;
    case 'UPLOAD_TOO_LARGE': return 413;
    default: return 400;
  }
}

// Bounded JSON body reader: rejects declared Content-Length above the cap and
// cuts the stream early once accumulated bytes exceed it.
async function readJsonBody(req, maxBytes) {
  const declared = Number(req.headers['content-length'] || 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    const error = new Error('Request body too large (limit ' + maxBytes + ' bytes)');
    error.code = 'REQUEST_TOO_LARGE';
    throw error;
  }
  const chunks = [];
  let total = 0;
  await new Promise((resolve, reject) => {
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        const error = new Error('Request body too large (limit ' + maxBytes + ' bytes)');
        error.code = 'REQUEST_TOO_LARGE';
        reject(error);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', resolve);
    req.on('error', reject);
  });
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    const error = new Error('Body must be valid JSON');
    error.code = 'BAD_JSON';
    throw error;
  }
}

// deps: { version, getServices(), getSchedulingMetrics(), getSchemaVersion(),
//         getLatestSamples(), listBackups(), createBackup(), importBackup(req),
//         getBackupFile(name), restoreByName(name) }
function createApiRouter(deps) {
  async function handle(req, res, parsed) {
    if (req.method === 'GET' && parsed.pathname === '/api/v1/health') {
      const metrics = deps.getSchedulingMetrics();
      sendJson(res, 200, {
        status: 'ok',
        version: deps.version,
        servicesConfigured: deps.getServices().length,
        probeInProgress: metrics.inFlight > 0,
        workerReady: metrics.ready,
        lastCycleAt: metrics.lastCycleAt,
        cycles: metrics.cycles,
        schemaVersion: deps.getSchemaVersion()
      });
      return true;
    }
    if (req.method === 'GET' && parsed.pathname === '/api/v1/services') {
      sendJson(res, 200, { services: deps.getServices() });
      return true;
    }
    if (req.method === 'GET' && parsed.pathname === '/api/v1/status') {
      sendJson(res, 200, { checkedAt: new Date().toISOString(), status: deps.getLatestSamples() });
      return true;
    }

    // --- Backup operations (issue #17) ---
    if (parsed.pathname === '/api/v1/backups') {
      if (req.method === 'GET') {
        sendJson(res, 200, { backups: deps.listBackups() });
        return true;
      }
      if (req.method === 'POST') {
        try {
          // Empty body -> fresh snapshot now. Any raw .db body -> import.
          const declared = Number(req.headers['content-length'] || 0);
          const chunked = req.headers['transfer-encoding'] != null;
          const manifest = (declared === 0 && !chunked)
            ? deps.createBackup()
            : await deps.importBackup(req);
          sendJson(res, 201, manifest);
        } catch (error) {
          sendJson(res, backupErrorStatus(error), { error: error.message });
        }
        return true;
      }
    }
    const backupMatch = /^\/api\/v1\/backups\/([^/]+)$/.exec(parsed.pathname);
    if (backupMatch && req.method === 'GET') {
      // Name must match a listed backup exactly — no path traversal possible.
      try {
        const file = deps.getBackupFile(backupMatch[1]);
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': 'attachment; filename="' + file.filename + '"',
          'Content-Length': String(file.sizeBytes),
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff'
        });
        const stream = fs.createReadStream(file.filePath);
        stream.on('error', () => res.destroy());
        stream.pipe(res);
      } catch (error) {
        sendJson(res, backupErrorStatus(error), { error: error.message });
      }
      return true;
    }
    if (parsed.pathname === '/api/v1/restore' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
        const summary = await deps.restoreByName(String(body.name || ''));
        sendJson(res, 200, summary);
      } catch (error) {
        sendJson(res, backupErrorStatus(error), { error: error.message });
      }
      return true;
    }

    if (req.method !== 'GET' && parsed.pathname.startsWith('/api/')) {
      sendJson(res, 405, { error: 'This bootstrap API supports read endpoints and backup/restore operations only. Configure services in the mounted services.json file.' });
      return true;
    }
    return false;
  }

  return { handle };
}

module.exports = { createApiRouter, sendJson };
'use strict';

// Bootstrap API router. Issue #16 turns this into an authenticated surface:
// health/services/status stay public read-only endpoints (the Docker health
// check and CI depend on them), while every operation that changes state or
// touches secrets requires a session and a server-side role check. Backup and
// restore operations (issue #17) sit behind operator/admin roles; the credential
// vault and audit log are admin-only. Kiosk mode (NODEDECK_KIOSK) makes the
// whole API read-only. CSRF posture: SameSite=Strict session cookie plus an
// Origin check on every state-changing request. All request bodies are bounded.

const fs = require('node:fs');

const MAX_JSON_BODY_BYTES = 4096;
const SESSION_COOKIE = 'nodedeck_session';
const SESSION_TOKEN_RE = /^[a-f0-9]{64}$/;
const VAULT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

const ROLES = {
  VIEWER: ['viewer', 'operator', 'admin'],
  OPERATOR: ['operator', 'admin'],
  ADMIN: ['admin']
};

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY'
  });
  res.end(body);
}

// Map typed error codes (backup / auth / vault) to HTTP statuses. Unknown -> 400.
function errorStatus(error) {
  if (!error) return 400;
  switch (error.code) {
    case 'NOT_FOUND': return 404;
    case 'AUTH_FAILED': return 401;
    case 'RATE_LIMITED': return 429;
    case 'SETUP_CLOSED': return 409;
    case 'SECRET_KEY_REQUIRED': return 409;
    case 'SCHEMA_TOO_NEW': return 409;
    case 'REVOKED': return 409;
    case 'DECRYPT_FAILED': return 409;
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

function parseSessionToken(req) {
  const header = req.headers.cookie;
  if (typeof header !== 'string') return null;
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    const name = part.slice(0, separator).trim();
    if (name !== SESSION_COOKIE) continue;
    const value = part.slice(separator + 1).trim();
    return SESSION_TOKEN_RE.test(value) ? value : null;
  }
  return null;
}

function clientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

// CSRF guard for state-changing requests: SameSite=Strict cookies stop most
// cross-site sends outright; this rejects any request whose Origin header does
// not belong to this deployment. Non-browser clients (curl, tests) send no
// Origin and pass — the cookie policy still protects them.
function originAllowed(req) {
  const origin = req.headers.origin;
  if (origin == null) return true;
  const host = String(req.headers.host || '');
  const allowed = new Set(['http://' + host, 'https://' + host]);
  for (const extra of String(process.env.NODEDECK_TRUSTED_ORIGINS || '').split(',')) {
    const trimmed = extra.trim();
    if (trimmed) allowed.add(trimmed);
  }
  return allowed.has(origin);
}

function sessionCookieOptions(req, maxAgeMs, token) {
  const secure = process.env.NODEDECK_SECURE_COOKIES === '1'
    || req.headers['x-forwarded-proto'] === 'https';
  const parts = [
    SESSION_COOKIE + '=' + token,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    'Max-Age=' + Math.max(1, Math.floor(maxAgeMs / 1000))
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

// deps: { version, getServices(), getSchedulingMetrics(), getSchemaVersion(),
//         getLatestSamples(), listBackups(), createBackup(), importBackup(req),
//         getBackupFile(name), restoreByName(name), auth, vault, audit, kiosk }
function createApiRouter(deps) {
  const kioskEnabled = deps.kiosk === true;

  async function handle(req, res, parsed) {
    const sessionToken = parseSessionToken(req);
    const session = sessionToken ? deps.auth.resolveSession(sessionToken) : null;
    const account = session ? session.account : null;
    const mutating = !['GET', 'HEAD'].includes(req.method) && parsed.pathname.startsWith('/api/');

    if (mutating && !originAllowed(req)) {
      sendJson(res, 403, { error: 'Cross-origin request rejected' });
      return true;
    }

    // --- Public read-only endpoints (health check, dashboard, CI) ---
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

    // --- Authentication endpoints (issue #16) ---
    if (parsed.pathname === '/api/v1/session' && req.method === 'GET') {
      sendJson(res, 200, {
        authenticated: Boolean(account),
        account: account ? { id: account.id, username: account.username, role: account.role } : null
      });
      return true;
    }
    if (parsed.pathname === '/api/v1/setup' && req.method === 'POST') {
      if (kioskEnabled) {
        sendJson(res, 403, { error: 'Kiosk mode is read-only; setup is disabled.' });
        return true;
      }
      try {
        const body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
        const created = deps.auth.setupAdmin(String(body.username || ''), String(body.password || ''));
        deps.audit.record({
          actor: created.username, action: 'setup.admin', target: created.id,
          detail: { role: created.role }, ip: clientIp(req)
        });
        sendJson(res, 201, { account: { id: created.id, username: created.username, role: created.role } });
      } catch (error) {
        sendJson(res, errorStatus(error), { error: error.message });
      }
      return true;
    }
    if (parsed.pathname === '/api/v1/login' && req.method === 'POST') {
      const ip = clientIp(req);
      try {
        const body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
        const result = deps.auth.login(String(body.username || ''), String(body.password || ''), ip);
        deps.audit.record({
          actor: result.account.username, action: 'login.success',
          target: result.account.id, ip
        });
        res.setHeader('Set-Cookie', sessionCookieOptions(req, deps.sessionTtlMs, result.token));
        sendJson(res, 200, { account: result.account });
      } catch (error) {
        if (error.code === 'AUTH_FAILED') {
          deps.audit.record({ actor: 'anonymous', action: 'login.failed', ip });
        }
        sendJson(res, errorStatus(error), { error: error.message });
      }
      return true;
    }
    if (parsed.pathname === '/api/v1/logout' && req.method === 'POST') {
      if (sessionToken) {
        deps.auth.logout(sessionToken);
        deps.audit.record({
          actor: account ? account.username : 'anonymous', action: 'logout', ip: clientIp(req)
        });
      }
      res.setHeader('Set-Cookie', SESSION_COOKIE + '=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0');
      sendJson(res, 200, { ok: true });
      return true;
    }

    // --- Everything below requires an authenticated session ---
    if (parsed.pathname.startsWith('/api/')) {
      if (!account) {
        sendJson(res, 401, { error: 'Authentication required' });
        return true;
      }
      if (kioskEnabled && mutating && parsed.pathname !== '/api/v1/logout') {
        sendJson(res, 403, { error: 'Kiosk mode is read-only.' });
        return true;
      }

      // --- Backup operations (issue #17), now role-gated ---
      if (parsed.pathname === '/api/v1/backups') {
        if (!ROLES.OPERATOR.includes(account.role)) {
          sendJson(res, 403, { error: 'Operator or admin role required for backup operations' });
          return true;
        }
        if (req.method === 'GET') {
          sendJson(res, 200, { backups: deps.listBackups() });
          return true;
        }
        if (req.method === 'POST') {
          try {
            // Empty body -> fresh snapshot now. Any raw .db body -> import.
            const declared = Number(req.headers['content-length'] || 0);
            const chunked = req.headers['transfer-encoding'] != null;
            if ((declared === 0 && !chunked)) {
              const manifest = deps.createBackup();
              deps.audit.record({
                actor: account.username, action: 'backup.create',
                target: manifest.dbFile, ip: clientIp(req)
              });
              sendJson(res, 201, manifest);
            } else {
              const manifest = await deps.importBackup(req);
              deps.audit.record({
                actor: account.username, action: 'backup.import',
                target: manifest.dbFile, ip: clientIp(req)
              });
              sendJson(res, 201, manifest);
            }
          } catch (error) {
            sendJson(res, errorStatus(error), { error: error.message });
          }
          return true;
        }
      }
      const backupMatch = /^\/api\/v1\/backups\/([^/]+)$/.exec(parsed.pathname);
      if (backupMatch && req.method === 'GET') {
        if (!ROLES.OPERATOR.includes(account.role)) {
          sendJson(res, 403, { error: 'Operator or admin role required for backup operations' });
          return true;
        }
        // Name must match a listed backup exactly — no path traversal possible.
        try {
          const file = deps.getBackupFile(backupMatch[1]);
          deps.audit.record({
            actor: account.username, action: 'backup.download',
            target: file.filename, ip: clientIp(req)
          });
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
          sendJson(res, errorStatus(error), { error: error.message });
        }
        return true;
      }
      if (parsed.pathname === '/api/v1/restore' && req.method === 'POST') {
        if (!ROLES.ADMIN.includes(account.role)) {
          sendJson(res, 403, { error: 'Admin role required for restore' });
          return true;
        }
        try {
          const body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
          const name = String(body.name || '');
          // Destructive action: the caller must echo the exact backup name back.
          if (body.confirm !== name) {
            sendJson(res, 400, { error: 'Confirmation required: send confirm equal to the backup name' });
            return true;
          }
          const summary = await deps.restoreByName(name);
          deps.audit.record({
            actor: account.username, action: 'restore', target: name, ip: clientIp(req)
          });
          sendJson(res, 200, summary);
        } catch (error) {
          sendJson(res, errorStatus(error), { error: error.message });
        }
        return true;
      }

      // --- Credential vault (issue #16), admin-only ---
      const vaultMatch = /^\/api\/v1\/vault\/([^/]+)$/.exec(parsed.pathname);
      const vaultTestMatch = /^\/api\/v1\/vault\/([^/]+)\/test$/.exec(parsed.pathname);
      if (parsed.pathname === '/api/v1/vault' || vaultMatch) {
        if (!ROLES.ADMIN.includes(account.role)) {
          sendJson(res, 403, { error: 'Admin role required for the credential vault' });
          return true;
        }
        try {
          if (parsed.pathname === '/api/v1/vault' && req.method === 'GET') {
            sendJson(res, 200, { entries: deps.vault.list() });
            return true;
          }
          if (vaultTestMatch && req.method === 'POST') {
            const name = vaultTestMatch[1];
            if (!VAULT_NAME_RE.test(name)) {
              sendJson(res, 400, { error: 'Invalid vault entry name' });
              return true;
            }
            deps.vault.decrypt(name);
            deps.audit.record({
              actor: account.username, action: 'vault.test', target: name, ip: clientIp(req)
            });
            sendJson(res, 200, { ok: true, checkedAt: new Date().toISOString() });
            return true;
          }
          if (vaultMatch) {
            const name = vaultMatch[1];
            if (!VAULT_NAME_RE.test(name)) {
              sendJson(res, 400, { error: 'Invalid vault entry name' });
              return true;
            }
            if (req.method === 'PUT') {
              const body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
              const entry = deps.vault.set(name, String(body.kind || 'generic'), String(body.value || ''));
              deps.audit.record({
                actor: account.username, action: 'vault.set', target: name,
                detail: { kind: entry.kind }, ip: clientIp(req)
              });
              sendJson(res, 200, entry);
              return true;
            }
            if (req.method === 'DELETE') {
              const entry = deps.vault.revoke(name);
              deps.audit.record({
                actor: account.username, action: 'vault.revoke', target: name, ip: clientIp(req)
              });
              sendJson(res, 200, entry);
              return true;
            }
            sendJson(res, 405, { error: 'Unsupported vault operation' });
            return true;
          }
          sendJson(res, 405, { error: 'Unsupported vault operation' });
          return true;
        } catch (error) {
          sendJson(res, errorStatus(error), { error: error.message });
        }
      }

      // --- Audit log (issue #16), admin-only ---
      if (parsed.pathname === '/api/v1/audit' && req.method === 'GET') {
        if (!ROLES.ADMIN.includes(account.role)) {
          sendJson(res, 403, { error: 'Admin role required for the audit log' });
          return true;
        }
        const limit = Number(parsed.searchParams.get('limit') || 100);
        const beforeRaw = parsed.searchParams.get('before');
        const beforeId = beforeRaw != null && /^\d+$/.test(beforeRaw) ? Number(beforeRaw) : null;
        sendJson(res, 200, { entries: deps.audit.list({ limit, beforeId }), total: deps.audit.count() });
        return true;
      }

      if (mutating) {
        sendJson(res, 405, { error: 'This API supports authenticated session, backup/restore operations, vault and audit endpoints only.' });
        return true;
      }
    }
    return false;
  }

  return { handle };
}

module.exports = { createApiRouter, sendJson, SESSION_COOKIE, ROLES };
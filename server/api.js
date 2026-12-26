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
const { redactObservation } = require('./assistantRedaction');
const { sanitizeCspReport } = require('./static');

const MAX_JSON_BODY_BYTES = 4096;
const SESSION_COOKIE = 'nodedeck_session';
const SESSION_TOKEN_RE = /^[a-f0-9]{64}$/;
const VAULT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

// Issue #98: CSP violation-report collection (report-only rollout). Bounded
// body, per-IP rate limit; sanitized reports carry only the directive and a
// query-free source URL — sensitive URIs are never logged.
const CSP_REPORT_MAX_BYTES = 8192;
const CSP_REPORT_WINDOW_MS = 60_000;
const CSP_REPORT_MAX_PER_WINDOW = 10;
const cspReportHits = new Map();

function cspReportAllow(ip, now = Date.now()) {
  const entry = cspReportHits.get(ip);
  if (!entry || now - entry.start >= CSP_REPORT_WINDOW_MS) {
    cspReportHits.set(ip, { start: now, count: 1 });
    return true;
  }
  if (entry.count >= CSP_REPORT_MAX_PER_WINDOW) return false;
  entry.count += 1;
  return true;
}

const ROLES = {
  VIEWER: ['viewer', 'operator', 'admin'],
  OPERATOR: ['operator', 'admin'],
  ADMIN: ['admin']
};

// Issue #19 API namespaces routed by routeIssue19 below; issue #35 adds the
// incidents namespace (lifecycle ops, uptime report, export, retention prune).
const MODULE_NAMESPACES = new Set(['topology', 'discovery', 'actions', 'rules', 'incidents', 'metrics', 'assistant', 'boards', 'agents']);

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

// Typed errors from the issue #19 modules (topology / discovery / actions /
// rules) carry their own HTTP status; anything else falls back to errorStatus.
function moduleStatus(error) {
  if (error && Number.isInteger(error.status)) return error.status;
  return errorStatus(error);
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

// Issue #41: only trust X-Forwarded-For when the immediate peer is a
// configured trusted proxy. On direct connections (or when a client forges
// the header through an untrusted path) we use the socket address, so a
// caller cannot rotate the apparent IP to evade per-IP login throttling.
// Configure with NODEDECK_TRUSTED_PROXIES=ip1,ip2 (exact match on the peer
// socket address; CIDRs are not parsed here).
function trustedProxyPeers() {
  return String(process.env.NODEDECK_TRUSTED_PROXIES || '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function clientIp(req) {
  const peer = req.socket.remoteAddress || 'unknown';
  const trusted = trustedProxyPeers();
  if (trusted.length > 0 && trusted.includes(peer)) {
    const forwarded = req.headers['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.trim()) {
      return forwarded.split(',')[0].trim();
    }
  }
  return peer;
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
//         getBackupFile(name), restoreByName(name), auth, vault, audit, kiosk,
//         topology, discovery, actions, rules }  // issue #19 namespaces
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
        const ip = clientIp(req);
        // Issue #42: the account insert and its audit record share one
        // transaction — an audit failure rolls the admin creation back so
        // first-run setup can simply be retried instead of hitting
        // SETUP_CLOSED with no account.
        const created = deps.auth.withTransaction(() => {
          const createdAccount = deps.auth.setupAdmin(String(body.username || ''), String(body.password || ''));
          deps.audit.record({
            actor: createdAccount.username, action: 'setup.admin', target: createdAccount.id,
            detail: { role: createdAccount.role }, ip
          });
          return createdAccount;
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
        // Issue #42: session creation and its success audit live in one
        // transaction; the cookie is only emitted after the commit succeeds,
        // so an audit failure cannot leave an orphaned session row plus a
        // misleading error response.
        const result = deps.auth.withTransaction(() => {
          // Issue #94: forward the optional second factor (TOTP code or a
          // one-time recovery code) so MFA-enrolled accounts can complete.
          const loginResult = deps.auth.login(String(body.username || ''), String(body.password || ''), ip, {
            totpCode: body.totpCode, recoveryCode: body.recoveryCode
          });
          deps.audit.record({
            actor: loginResult.account.username, action: 'login.success',
            target: loginResult.account.id, ip
          });
          return loginResult;
        });
        res.setHeader('Set-Cookie', sessionCookieOptions(req, deps.sessionTtlMs, result.token));
        sendJson(res, 200, { account: result.account });
      } catch (error) {
        if (error.code === 'AUTH_FAILED') {
          // Failed-login auditing is best-effort (issue #42): an audit write
          // failure must not mask the authentication outcome.
          try { deps.audit.record({ actor: 'anonymous', action: 'login.failed', ip }); }
          catch { /* contain audit failure */ }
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

    // --- Issue #98: CSP violation reports. Unauthenticated by necessity (the
    // browser posts violations while the page loads), but size-capped and
    // rate-limited per client IP; only sanitized directive + origin/path are
    // audited, never full document URIs with query tokens.
    if (parsed.pathname === '/api/v1/csp-report' && req.method === 'POST') {
      const ip = clientIp(req);
      if (!cspReportAllow(ip)) {
        sendJson(res, 429, { error: 'Too many CSP reports' });
        return true;
      }
      let body = null;
      try { body = await readJsonBody(req, CSP_REPORT_MAX_BYTES); } catch { /* oversized/malformed: ack silently */ }
      const clean = sanitizeCspReport(body);
      if (clean && clean.directive) {
        deps.audit.record({ actor: 'anonymous', action: 'csp.report', ip });
      }
      res.writeHead(204).end();
      return true;
    }

    // --- Remote agent protocol (issue #95) ---------------------------------
    // Agents initiate outbound polls; there is no inbound listener. These two
    // endpoints authenticate with the agent's enrollment token instead of a
    // browser session, so they run before the session gate below. Kiosk mode
    // and revoked/incompatible credentials fail closed inside the registry.
    if (parsed.pathname === '/api/v1/agent/poll' || parsed.pathname === '/api/v1/agent/report') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'Agent endpoints support POST only' });
        return true;
      }
      if (kioskEnabled) {
        sendJson(res, 403, { error: 'Kiosk mode is read-only; remote agents are disabled.' });
        return true;
      }
      if (!deps.agentRegistry) {
        sendJson(res, 501, { error: 'Remote agent protocol is not wired' });
        return true;
      }
      let body;
      try {
        body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
      } catch {
        sendJson(res, 400, { error: 'Malformed agent request' });
        return true;
      }
      const token = String(body.token || req.headers['x-agent-token'] || '');
      const isPoll = parsed.pathname === '/api/v1/agent/poll';
      try {
        const result = isPoll
          ? deps.agentRegistry.poll(token, body)
          : deps.agentRegistry.report(token, body);
        deps.audit.record({
          actor: 'remote-agent',
          action: isPoll ? 'agent.poll' : 'agent.report',
          target: result.agentName || null,
          detail: { ok: true },
          ip: clientIp(req)
        });
        sendJson(res, 200, result);
      } catch (error) {
        const status = error.code === 'UNKNOWN_TOKEN' || error.code === 'REVOKED' ? 401
          : error.code === 'PROTOCOL_INCOMPATIBLE' ? 409
          : 400;
        sendJson(res, status, { error: error.code || 'AGENT_ERROR', message: error.message });
      }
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

      // --- Account MFA enrolment (issue #94) ---
      if (parsed.pathname === '/api/v1/account/mfa') {
        if (req.method === 'GET') {
          sendJson(res, 200, { mfaEnabled: deps.auth.mfaEnabled(account.id) });
          return true;
        }
        if (req.method === 'POST') {
          const result = deps.auth.enableTotp(account.id);
          deps.audit.record({
            actor: account.username, action: 'account.mfa.enable',
            target: account.id, ip: clientIp(req)
          });
          // The secret and recovery codes are shown exactly once in this
          // response; the database only stores the secret plus code hashes.
          sendJson(res, 200, result);
          return true;
        }
        sendJson(res, 405, { error: 'Method not allowed.' });
        return true;
      }

      // --- Read-only deterministic self-test (issue #52 foundation) ---
      if (parsed.pathname === '/api/v1/selftest') {
        if (req.method !== 'GET') {
          sendJson(res, 405, { error: 'Self-test endpoint supports GET only' });
          return true;
        }
        if (!ROLES.OPERATOR.includes(account.role)) {
          sendJson(res, 403, { error: 'Operator or admin role required for self-test' });
          return true;
        }
        if (!deps.selftest) {
          sendJson(res, 503, { error: 'Self-test is not available' });
          return true;
        }
        try {
          sendJson(res, 200, deps.selftest.run());
        } catch {
          sendJson(res, 503, { error: 'Self-test could not be completed' });
        }
        return true;
      }
      // --- Issue #52: copyable/exportable self-test report, always redacted ---
      // The export is shareable by design, so it always passes through the
      // central redaction layer with 'remote' scope regardless of provider.
      if (parsed.pathname === '/api/v1/selftest/export') {
        if (req.method !== 'GET') {
          sendJson(res, 405, { error: 'Self-test export supports GET only' });
          return true;
        }
        if (!ROLES.OPERATOR.includes(account.role)) {
          sendJson(res, 403, { error: 'Operator or admin role required for self-test export' });
          return true;
        }
        if (!deps.selftest) {
          sendJson(res, 503, { error: 'Self-test is not available' });
         return true;
        }
        try {
          const report = deps.selftest.run();
          sendJson(res, 200, redactObservation(report, 'remote'));
        } catch {
          sendJson(res, 503, { error: 'Self-test export could not be completed' });
        }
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

      // --- Notification test delivery (issue #97), admin-only ---
      if (parsed.pathname === '/api/v1/notify/test' && req.method === 'POST') {
        if (!ROLES.ADMIN.includes(account.role)) {
          sendJson(res, 403, { error: 'Admin role required for notification testing' });
          return true;
        }
        let raw = '';
        let overflow = false;
        req.on('data', (chunk) => {
          raw += chunk;
          if (raw.length > 4096) { overflow = true; req.destroy(); }
        });
        req.on('end', () => {
          if (overflow) return;
          let body;
          try { body = JSON.parse(raw || '{}'); } catch { body = {}; }
          const channel = typeof body.channel === 'string' ? body.channel.trim() : '';
          if (!deps.notifier || !deps.notifier.channelNames().includes(channel)) {
            sendJson(res, 400, { error: 'Unknown notification channel', channels: deps.notifier ? deps.notifier.channelNames() : [] });
            return;
          }
          const entry = { title: 'NodeDeck test delivery', body: { message: 'Test delivery from NodeDeck — safe to ignore.' } };
          deps.notifier.testDelivery(channel, entry).then((result) => {
            deps.audit.record({ actor: account.username, action: 'notify.test', target: channel, ip: clientIp(req) });
            sendJson(res, 200, result); // success/failure in redacted form (#97)
          });
        });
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

      // --- Bounded runtime diagnostics (issue #39), admin-only ---
      if (parsed.pathname === '/api/v1/diagnostics' && req.method === 'GET') {
        if (!ROLES.ADMIN.includes(account.role)) {
          sendJson(res, 403, { error: 'Admin role required for diagnostics' });
          return true;
        }
        if (!deps.diagnostics) {
          sendJson(res, 503, { error: 'Diagnostics not wired' });
          return true;
        }
        sendJson(res, 200, deps.diagnostics.snapshot());
        return true;
      }

      // --- Topology / discovery / actions / rules (issue #19) ---
      if (MODULE_NAMESPACES.has(parsed.pathname.split('/')[3])) {
        try {
          await routeIssue19(req, res, parsed, account);
        } catch (error) {
          sendJson(res, moduleStatus(error), { error: error.code || 'ERROR', message: error.message });
        }
        return true;
      }

      if (mutating) {
        sendJson(res, 405, { error: 'This API supports authenticated session, backup/restore operations, vault, audit, topology, discovery, actions, rules, incidents and metrics endpoints only.' });
        return true;
      }
    }
    return false;
  }

  // Issue #19 namespaces. Reads need any authenticated session; mutations need
  // operator/admin (discovery runs are admin-only). The action registry enforces
  // its own per-action roles during prepare/execute. Kiosk mutations never reach
  // here: the global gate above rejects them first, and the Origin guard covers
  // every state-changing request.
  // Issue #82: per-namespace router modules replace the old inline if-chain.
  // The gate above still funnels every MODULE_NAMESPACES hit through here, and
  // the try/catch + moduleStatus mapping around routeIssue19 is unchanged.
  // Each module receives one context object ({deps, account, role guards,
  // audit, sendJson, bounded body reader}) and owns its namespace's segment
  // indexing — no more scattered segments[3]/[4]/[5] in api.js itself.
  const ROUTERS = {
    assistant: require('./routers/assistant').routeAssistant,
    topology: require('./routers/topology').routeTopology,
    discovery: require('./routers/discovery').routeDiscovery,
    actions: require('./routers/actions').routeActions,
    rules: require('./routers/rules').routeRules,
    incidents: require('./routers/incidents').routeIncidents,
      metrics: require('./routers/metrics').routeMetrics
      ,
      // Issue #96: per-user saved board layouts (/api/v1/boards).
      boards: require('./routers/boards').routeBoard
      ,
      // Issue #95: controller-side agent administration (/api/v1/agents).
      agents: require('./routers/agents').routeAgents
  };

  async function routeIssue19(req, res, parsed, account) {
    const segments = parsed.pathname.split('/');
    const namespace = segments[3];
    const router = ROUTERS[namespace];
    if (!router) {
      sendJson(res, 404, { error: 'Unknown API endpoint' });
      return;
    }
    const method = req.method;
    const readOnly = method === 'GET' || method === 'HEAD';
    const ip = clientIp(req);

    // Issue #19 namespaces. Reads need any authenticated session; mutations
    // need operator/admin (discovery runs are admin-only). The action registry
    // enforces its own per-action roles during prepare/execute. Kiosk
    // mutations never reach here: the global gate above rejects them first,
    // and the Origin guard covers every state-changing request.
    const allowOperator = () => {
      if (!ROLES.OPERATOR.includes(account.role)) {
        sendJson(res, 403, { error: 'Operator or admin role required for this operation' });
        return false;
      }
      return true;
    };
    const allowAdmin = () => {
      if (!ROLES.ADMIN.includes(account.role)) {
        sendJson(res, 403, { error: 'Admin role required for this operation' });
        return false;
      }
      return true;
    };
    const audit = (action, target, detail) => {
      deps.audit.record({ actor: account.username, action, target: target ?? null, detail: detail ?? null, ip });
    };

    await router({
      req, res, parsed, deps, account, method, readOnly, ip,
      segments, sub: segments[4] || null,
      allowOperator, allowAdmin, audit,
      sendJson, readJsonBody, maxBytes: MAX_JSON_BODY_BYTES
    });
  }

  return { handle };
}

module.exports = { createApiRouter, sendJson, SESSION_COOKIE, ROLES, clientIp };
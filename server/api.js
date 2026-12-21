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

const MAX_JSON_BODY_BYTES = 4096;
const SESSION_COOKIE = 'nodedeck_session';
const SESSION_TOKEN_RE = /^[a-f0-9]{64}$/;
const VAULT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

const ROLES = {
  VIEWER: ['viewer', 'operator', 'admin'],
  OPERATOR: ['operator', 'admin'],
  ADMIN: ['admin']
};

// Issue #19 API namespaces routed by routeIssue19 below; issue #35 adds the
// incidents namespace (lifecycle ops, uptime report, export, retention prune).
const MODULE_NAMESPACES = new Set(['topology', 'discovery', 'actions', 'rules', 'incidents', 'metrics', 'assistant']);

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
          const loginResult = deps.auth.login(String(body.username || ''), String(body.password || ''), ip);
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
  async function routeIssue19(req, res, parsed, account) {
    const segments = parsed.pathname.split('/');
    const namespace = segments[3];
    const sub = segments[4] || null;
    const method = req.method;
    const readOnly = method === 'GET' || method === 'HEAD';
    const ip = clientIp(req);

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

    // --- Assistant (issue #52): status / settings / ask / capacity / proposals ---
    if (namespace === 'assistant') {
      if (!deps.assistant) {
        sendJson(res, 404, { error: 'Assistant endpoints are not wired' });
        return;
      }
      const { providers, tools, proposals, capacity, approvals, rateLimit, feedback } = deps.assistant;

      // Issue #78: the per-username sliding-window limiter must cover every
      // assistant surface that does real work or fans out requests — ask,
      // capacity (fans out HTTP per invocation) and proposals/* (apply writes
      // service config). One shared key per username across all of them.
      const rateGate = () => {
        if (!rateLimit) return true;
        const rl = rateLimit.consume(account.username);
        if (!rl.allowed) {
          sendJson(res, 429, { error: 'RATE_LIMITED', retryAfterMs: rl.retryAfterMs });
          return false;
        }
        return true;
      };

      if (sub === 'status' && readOnly) {
        const status = providers.status();
        sendJson(res, 200, {
          enabled: status.enabled,
          mode: status.mode,
          model: status.model,
          baseUrl: status.baseUrl,
          apiKeyConfigured: status.apiKeyConfigured,
          provider: status.mode === 'ollama' ? 'ollama' : status.mode === 'openai' ? 'openai-compatible' : null,
          scope: status.scope,
          remoteDisclosureAccepted: status.remoteDisclosureAccepted,
          disclosure: providers.remoteDisclosure(),
          diagnosticsEnabled: true
        });
        return;
      }

      if (sub === 'settings') {
        if (readOnly) {
          sendJson(res, 200, providers.getSettings());
          return;
        }
        if (!allowAdmin()) return;
        const body = await readJsonBody(req, 8192);
        // Issue #66: revocable remote-disclosure consent. revokeRemoteDisclosure
        // deletes the persisted acceptance outright; acceptRemoteDisclosure=false
        // inside setSettings clears it the same way. Remote requests then fail
        // closed until the disclosure is accepted again. Consent changes are
        // audited separately from generic settings updates.
        const settings = providers.setSettings(body);
        if (body.revokeRemoteDisclosure === true) {
          const disclosure = providers.revokeRemoteDisclosure();
          audit('assistant.disclosure.revoked', null, { mode: settings.mode });
          sendJson(res, 200, { settings, revoked: true, disclosure });
          return;
        }
        audit('assistant.settings.updated', null, { mode: settings.mode });
        if (body.acceptRemoteDisclosure === true) {
          audit('assistant.disclosure.accepted', null, { mode: settings.mode });
        } else if (body.acceptRemoteDisclosure === false) {
          audit('assistant.disclosure.revoked', null, { mode: settings.mode });
        }
        const reply = Object.assign({}, settings);
        if (body.acceptRemoteDisclosure !== undefined || body.revokeRemoteDisclosure !== undefined) {
          reply.disclosure = providers.remoteDisclosure();
        }
        sendJson(res, 200, reply);
        return;
      }

      if (sub === 'ask' && !readOnly) {
        if (!allowOperator()) return;
        if (!rateGate()) return;
        const body = await readJsonBody(req, 4096);
        const message = typeof body.message === 'string' ? body.message.trim() : '';
        if (!message) {
          sendJson(res, 400, { error: 'INVALID_INPUT', message: 'message must be a non-empty string.' });
          return;
        }
        try {
          const agent = providers.buildAgent(tools, { approvals });
          if (!agent) {
            sendJson(res, 409, { error: 'ASSISTANT_DISABLED', message: 'The assistant is disabled; configure a provider first.' });
            return;
          }
          const answer = await agent.ask({ message, userRole: account.role, actor: account.username });
          audit('assistant.ask', null, { mode: providers.getSettings().mode, toolCallsUsed: answer.toolCallsUsed });
          sendJson(res, 200, answer);
        } catch (error) {
          sendJson(res, error && error.status ? error.status : 500, {
            error: error && error.code ? error.code : 'ASSISTANT_ERROR',
            message: error && error.message ? error.message : 'Assistant request failed.'
          });
        }
        return;
      }

      if (sub === 'capacity' && readOnly) {
        if (!allowOperator()) return;
        if (!rateGate()) return; // Issue #78: capacity fans out HTTP per invocation.
        const settings = providers.getSettings();
        let apiKey = null;
        if (settings.apiKeyConfigured && deps.vault) {
          try { apiKey = deps.vault.decrypt(providers.API_KEY_VAULT_NAME); } catch { apiKey = null; }
        }
        // Issue #81: one shared flow (profile -> assign -> provider check ->
        // installed-model probes -> report) so API and CLI reports agree.
        const result = await capacity.buildCapacityReport({
          mode: settings.mode === 'openai' ? 'openai' : 'ollama',
          baseUrl: settings.baseUrl,
          apiKey
        });
        sendJson(res, 200, result.report);
        return;
      }

      if (sub === 'proposals') {
        const action = segments[5];
        if (action === 'preview' && !readOnly) {
          if (!allowOperator()) return;
          if (!rateGate()) return;
          const body = await readJsonBody(req, 16384);
          const cidr = typeof body.cidr === 'string' ? body.cidr : '';
          const found = Array.isArray(body.found) ? body.found : [];
          try {
            const result = proposals.preview({ cidr, found });
            audit('assistant.proposal.previewed', result.proposalHash, { cidr, proposed: result.diff.length });
            sendJson(res, 200, result);
          } catch (error) {
            sendJson(res, error && error.status ? error.status : 500, {
              error: error && error.code ? error.code : 'PROPOSAL_ERROR',
              message: error && error.message ? error.message : 'Proposal preview failed.'
            });
          }
          return;
        }
        if (action === 'approve' && !readOnly) {
          // Issue #78: minting a confirmation token authorizes a service-config
          // write, so approve AND apply both require admin (the safer split:
          // operators may preview but never authorize or perform the write).
          // This also keeps the token's actor binding coherent end to end.
          if (!allowAdmin()) return;
          if (!rateGate()) return;
          const body = await readJsonBody(req, 4096);
          try {
            const result = proposals.approve({ proposalHash: body.proposalHash, actor: account.username });
            audit('assistant.proposal.approved', body.proposalHash, { actor: account.username });
            sendJson(res, 200, { token: result.token, expiresAt: result.expiresAt });
          } catch (error) {
            sendJson(res, error && error.status ? error.status : 500, {
              error: error && error.code ? error.code : 'PROPOSAL_ERROR',
              message: error && error.message ? error.message : 'Proposal approve failed.'
            });
          }
          return;
        }
        if (action === 'apply' && !readOnly) {
          // Issue #78: applying writes service configuration — admin-only,
          // rate-limited like every other mutating assistant surface.
          if (!allowAdmin()) return;
          if (!rateGate()) return;
          const body = await readJsonBody(req, 4096);
          try {
            const result = await proposals.apply({
              proposalHash: body.proposalHash,
              confirmToken: body.confirmToken,
              actor: account.username,
              role: account.role // defense in depth: assistantProposals re-checks
            });
            audit('assistant.proposal.applied', result.proposalHash, { added: result.applied });
            sendJson(res, 200, result);
          } catch (error) {
            sendJson(res, error && error.status ? error.status : 500, {
              error: error && error.code ? error.code : 'PROPOSAL_ERROR',
              message: error && error.message ? error.message : 'Proposal apply failed.'
            });
          }
          return;
        }
        sendJson(res, 404, { error: 'Unknown assistant proposals action' });
        return;
      }

      // --- Issue #64: server-verified approval flow for privileged tools ---
      // Approvals are minted server-side and stored in `meta`; the agent never
      // takes an approval flag from model arguments. Admin approves, operator
      // reads status, admin can revoke (kill switch).
      if (sub === 'selftest') {
        if (!approvals) {
          sendJson(res, 503, { error: 'Approvals are not wired' });
          return;
        }
        const action = segments[5];
        if (action === 'approve' && !readOnly) {
          if (!allowAdmin()) return;
          const body = await readJsonBody(req, 4096);
          const target = typeof body.action === 'string' && body.action.trim() !== ''
            ? body.action.trim() : 'run_selftest';
          try {
            const result = approvals.approve({ action: target, actor: account.username, role: account.role });
            audit('assistant.selftest.approved', target, { actor: account.username, role: account.role });
            sendJson(res, 200, { action: result.action, expiresAt: result.expiresAt });
          } catch (error) {
            sendJson(res, error && error.status ? error.status : 500, {
              error: error && error.code ? error.code : 'APPROVAL_ERROR',
              message: error && error.message ? error.message : 'Approval failed.'
            });
          }
          return;
        }
        if (action === 'revoke' && !readOnly) {
          if (!allowAdmin()) return;
          const body = await readJsonBody(req, 4096);
          const target = typeof body.action === 'string' && body.action.trim() !== ''
            ? body.action.trim() : 'run_selftest';
          try {
            const result = approvals.revoke({ action: target });
            audit('assistant.selftest.revoked', target, { actor: account.username });
            sendJson(res, 200, result);
          } catch (error) {
            sendJson(res, error && error.status ? error.status : 500, {
              error: error && error.code ? error.code : 'APPROVAL_ERROR',
              message: error && error.message ? error.message : 'Revocation failed.'
            });
          }
          return;
        }
        if ((action === 'status' || action === null) && readOnly) {
          if (!allowOperator()) return;
          const queryAction = parsed.searchParams.get('action');
          const target = typeof queryAction === 'string' && queryAction.trim() !== ''
            ? queryAction.trim() : 'run_selftest';
          sendJson(res, 200, approvals.status(target));
          return;
        }
        sendJson(res, 404, { error: 'Unknown assistant selftest approval action' });
        return;
      }
      // --- Issue #52: report incorrect/misleading assistant suggestions ---
      if (sub === 'feedback') {
        if (!feedback) {
          sendJson(res, 503, { error: 'Feedback is not wired' });
          return;
        }
        if (req.method === 'POST' && !readOnly) {
          if (!allowOperator()) return;
          const body = await readJsonBody(req, 4096);
          try {
            const result = feedback.record({
              actor: account.username,
              verdict: body.verdict,
              message: body.message,
              context: body.context
            });
            audit('assistant.feedback.recorded', result.id, { verdict: result.verdict });
            sendJson(res, 200, result);
          } catch (error) {
            sendJson(res, error && error.status ? error.status : 500, {
              error: error && error.code ? error.code : 'FEEDBACK_ERROR',
              message: error && error.message ? error.message : 'Feedback failed.'
            });
          }
          return;
        }
        if (req.method === 'GET' && readOnly) {
          if (!allowAdmin()) return;
          const limitRaw = parsed.searchParams.get('limit');
          const limit = limitRaw !== null && limitRaw !== '' ? Number(limitRaw) : undefined;
          sendJson(res, 200, { entries: feedback.list({ limit }) });
          return;
        }
        sendJson(res, 405, { error: 'Feedback supports GET and POST only' });
        return;
      }

      sendJson(res, 404, { error: 'Unknown assistant endpoint' });
      sendJson(res, 404, { error: 'Unknown assistant endpoint' });
      return;
    }

    // --- Topology: nodes / edges / stats ---
    if (namespace === 'topology') {
      if (!deps.topology) {
        sendJson(res, 404, { error: 'Topology endpoints are not wired' });
        return;
      }
      if (sub === 'stats' && readOnly) {
        sendJson(res, 200, deps.topology.stats());
        return;
      }
      if (sub === 'nodes') {
        if (readOnly && !segments[5]) {
          const filters = {};
          for (const key of ['kind', 'source', 'q', 'tag']) {
            const value = parsed.searchParams.get(key);
            if (value !== null) filters[key] = value;
          }
          // Issue #39: bounded paging — limit/offset clamp inside the module.
          filters.limit = parsed.searchParams.get('limit');
          filters.offset = parsed.searchParams.get('offset');
          sendJson(res, 200, { nodes: deps.topology.listNodes(filters) });
          return;
        }
        if (readOnly && segments[5]) {
          sendJson(res, 200, deps.topology.getNode(segments[5]));
          return;
        }
        if (method === 'POST' && !segments[5]) {
          if (!allowOperator()) return;
          const body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
          const node = deps.topology.addNode(body);
          audit('topology.node.create', node.id, { name: node.name, kind: node.kind, source: node.source });
          sendJson(res, 201, node);
          return;
        }
        if ((method === 'PATCH' || method === 'PUT') && segments[5]) {
          if (!allowOperator()) return;
          const body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
          const node = deps.topology.updateNode(segments[5], body);
          audit('topology.node.update', segments[5]);
          sendJson(res, 200, node);
          return;
        }
        if (method === 'DELETE' && segments[5]) {
          if (!allowOperator()) return;
          deps.topology.deleteNode(segments[5]);
          audit('topology.node.delete', segments[5]);
          sendJson(res, 200, { deleted: segments[5] });
          return;
        }
        sendJson(res, 405, { error: 'Unsupported topology node operation' });
        return;
      }
      if (sub === 'edges') {
        if (readOnly && !segments[5]) {
          const filters = {};
          const nodeId = parsed.searchParams.get('nodeId');
          const relation = parsed.searchParams.get('relation');
          const verified = parsed.searchParams.get('verified');
          if (nodeId !== null) filters.nodeId = nodeId;
          if (relation !== null) filters.relation = relation;
          if (verified !== null) filters.verified = verified === 'true' || verified === '1';
          // Issue #39: bounded paging — limit/offset clamp inside the module.
          filters.limit = parsed.searchParams.get('limit');
          filters.offset = parsed.searchParams.get('offset');
          sendJson(res, 200, { edges: deps.topology.listEdges(filters) });
          return;
        }
        if (method === 'POST' && !segments[5]) {
          if (!allowOperator()) return;
          const body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
          const edge = deps.topology.addEdge(body);
          audit('topology.edge.create', edge.id, { relation: edge.relation, verified: edge.verified });
          sendJson(res, 201, edge);
          return;
        }
        if (method === 'DELETE' && segments[5]) {
          if (!allowOperator()) return;
          deps.topology.deleteEdge(segments[5]);
          audit('topology.edge.delete', segments[5]);
          sendJson(res, 200, { deleted: segments[5] });
          return;
        }
        sendJson(res, 405, { error: 'Unsupported topology edge operation' });
        return;
      }
      sendJson(res, 404, { error: 'Unknown topology endpoint' });
      return;
    }

    // --- Discovery: allowlist / preview / run ---
    if (namespace === 'discovery') {
      if (!deps.discovery) {
        sendJson(res, 404, { error: 'Discovery endpoints are not wired' });
        return;
      }
      if (sub === 'allowlist' && readOnly) {
        sendJson(res, 200, {
          enabled: deps.discovery.isEnabled(),
          allowlist: deps.discovery.allowlist(),
          ports: deps.discovery.DEFAULT_PORTS,
          maxTargets: deps.discovery.MAX_TARGETS
        });
        return;
      }
      if (sub === 'preview' && method === 'POST') {
        if (!allowOperator()) return;
        const body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
        const result = deps.discovery.preview(String(body.cidr || ''));
        audit('discovery.preview', String(body.cidr || '') || null);
        sendJson(res, 200, result);
        return;
      }
      if (sub === 'run' && method === 'POST') {
        if (!allowAdmin()) return;
        const body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
        const result = await deps.discovery.run(String(body.cidr || ''));
        audit('discovery.run', String(body.cidr || '') || null);
        sendJson(res, 200, result);
        return;
      }
      sendJson(res, 404, { error: 'Unknown discovery endpoint' });
      return;
    }

    // --- Declared actions: list / get / prepare / execute ---
    // Role enforcement lives in the registry itself (per-action roles, confirm
    // tokens). Issue #28: the registry writes every event class to the shared
    // audit service injected into it at startup; audit-persistence failures
    // surface as typed 503 errors (AUDIT_UNAVAILABLE / AUDIT_WRITE_FAILED)
    // which moduleStatus maps below, so this layer only requires a session.
    if (namespace === 'actions') {
      if (!deps.actions) {
        sendJson(res, 404, { error: 'Action endpoints are not wired' });
        return;
      }
      if (readOnly && !segments[5]) {
        sendJson(res, 200, { actions: deps.actions.list() });
        return;
      }
      if (readOnly && segments[5]) {
        sendJson(res, 200, deps.actions.get(segments[4]));
        return;
      }
      if (method === 'POST' && segments[5] === 'prepare') {
        const body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
        const prepared = deps.actions.prepare(account, segments[4], body.params || {}, { ip });
        sendJson(res, 200, prepared);
        return;
      }
      if (method === 'POST' && segments[5] === 'execute') {
        const body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
        const result = await deps.actions.execute(account, segments[4], body.params || {}, body.confirmToken, { ip });
        sendJson(res, 200, result);
        return;
      }
      sendJson(res, 404, { error: 'Unknown action endpoint' });
      return;
    }

    // --- Event rules: CRUD + evaluate ---
    if (namespace === 'rules') {
      if (!deps.rules) {
        sendJson(res, 404, { error: 'Rule endpoints are not wired' });
        return;
      }
      if (sub === 'evaluate' && method === 'POST') {
        if (!allowOperator()) return;
        const body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
        const dryRun = Boolean(body.dryRun);
        const serviceIdRaw = body.serviceId;
        const serviceId = serviceIdRaw != null && Number.isFinite(Number(serviceIdRaw)) ? Number(serviceIdRaw) : null;
        const result = deps.rules.evaluate({ dryRun, serviceId });
        audit('rule.evaluate', null, { dryRun });
        sendJson(res, 200, result);
        return;
      }
      // Issue #30: test-fire a single rule — would-fire results including
      // suppression reasons, computed WITHOUT firings or deliveries.
      if (sub === 'test-fire' && method === 'POST' && segments[5]) {
        if (!allowOperator()) return;
        const known = deps.rules.listRules().some((r) => r.id === segments[5]);
        if (!known) {
          sendJson(res, 404, { error: 'Unknown rule' });
          return;
        }
        const results = deps.rules.evaluate({ dryRun: true })
          .filter((entry) => entry.ruleId === segments[5]);
        audit('rule.test_fire', segments[5], {});
        sendJson(res, 200, { ruleId: segments[5], results });
        return;
      }
      // Issue #30: outbox dead-letter visibility + manual requeue. Placed
      // before the generic rule-list shortcut so /api/rules/outbox is not
      // swallowed by it.
      if (sub === 'outbox') {
        if (!deps.outbox) {
          sendJson(res, 404, { error: 'Outbox endpoints are not wired' });
          return;
        }
        if (method === 'GET') {
          if (!allowOperator()) return;
          sendJson(res, 200, { stats: deps.outbox.stats(), recent: deps.outbox.listRecent(50) });
          return;
        }
        if (method === 'POST' && segments[5] && segments[6] === 'requeue') {
          if (!allowOperator()) return;
          const result = deps.outbox.requeue(Number(segments[5]));
          if (!result) {
            sendJson(res, 404, { error: 'Unknown outbox row' });
            return;
          }
          audit('outbox.requeue', segments[5], result);
          sendJson(res, 200, result);
          return;
        }
        sendJson(res, 404, { error: 'Unknown outbox endpoint' });
        return;
      }
      if (readOnly && !segments[5]) {
        sendJson(res, 200, { rules: deps.rules.listRules() });
        return;
      }
      if (method === 'POST' && !segments[5]) {
        if (!allowOperator()) return;
        const body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
        const rule = deps.rules.createRule(body);
        audit('rule.create', rule.id, { name: rule.name });
        sendJson(res, 201, rule);
        return;
      }
      if ((method === 'PATCH' || method === 'PUT') && segments[5]) {
        if (!allowOperator()) return;
        const body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
        const rule = deps.rules.updateRule(segments[5], body);
        audit('rule.update', segments[5]);
        sendJson(res, 200, rule);
        return;
      }
      if (method === 'DELETE' && segments[5]) {
        if (!allowOperator()) return;
        deps.rules.deleteRule(segments[5]);
        audit('rule.delete', segments[5]);
        sendJson(res, 200, { deleted: segments[5] });
        return;
      }
      sendJson(res, 404, { error: 'Unknown rule endpoint' });
      return;
    }

    // Issue #35: incident lifecycle. Derivation runs from the scheduler hook;
    // this surface lists incidents, exposes one with events/links, runs
    // acknowledge/assign/annotate/resolve/reopen (operator+), reports uptime
    // over a window, exports CSV/JSON and prunes by retention (admin).
    if (namespace === 'incidents') {
      if (!deps.incidents) {
        sendJson(res, 404, { error: 'Incident endpoints are not wired' });
        return;
      }
      const query = parsed.searchParams;
      if (readOnly) {
        if (sub === 'report' && segments[5] === 'uptime') {
          sendJson(res, 200, deps.incidents.uptimeReport(query.get('from'), query.get('to')));
          return;
        }
        if (sub === 'export') {
          const format = query.get('format') || 'json';
          const serviceIdRaw = query.get('serviceId');
          const filters = serviceIdRaw != null && /^\d+$/.test(serviceIdRaw) ? { serviceId: Number(serviceIdRaw) } : {};
          const out = deps.incidents.exportIncidents(format, filters);
          res.writeHead(200, {
            'Content-Type': out.contentType + '; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff'
          });
          res.end(out.body);
          return;
        }
        if (!sub) {
          const filters = {};
          const serviceIdRaw = query.get('serviceId');
          if (serviceIdRaw != null && /^\d+$/.test(serviceIdRaw)) filters.serviceId = Number(serviceIdRaw);
          if (query.get('status')) filters.status = query.get('status');
          if (query.get('from')) filters.from = query.get('from');
          if (query.get('to')) filters.to = query.get('to');
          if (query.get('limit')) filters.limit = query.get('limit');
          sendJson(res, 200, { incidents: deps.incidents.listIncidents(filters) });
          return;
        }
        const found = deps.incidents.getIncident(sub);
        if (!found) {
          sendJson(res, 404, { error: 'Incident not found' });
          return;
        }
        sendJson(res, 200, found);
        return;
      }
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'Incident endpoints support GET reads and POST lifecycle operations only' });
        return;
      }
      if (!allowOperator()) return;
      if (sub === 'prune' && !segments[5]) {
        if (!allowAdmin()) return;
        const result = deps.incidents.pruneIncidents();
        audit('incident.prune', null, result);
        sendJson(res, 200, result);
        return;
      }
      if (segments[5] && segments[6]) {
        const id = segments[5];
        const action = segments[6];
        if (action === 'acknowledge' || action === 'resolve' || action === 'reopen') {
          const row = action === 'acknowledge'
            ? deps.incidents.acknowledge(id, account.username)
            : action === 'resolve'
              ? deps.incidents.resolve(id, account.username)
              : deps.incidents.reopen(id, account.username);
          sendJson(res, 200, row);
          return;
        }
        const body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
        if (action === 'assign') {
          sendJson(res, 200, deps.incidents.assign(id, account.username, body.assignee));
          return;
        }
        if (action === 'annotate') {
          sendJson(res, 200, deps.incidents.annotate(id, account.username, body.note));
          return;
        }
      }
      sendJson(res, 404, { error: 'Unknown incident endpoint' });
      return;
    }

    // Issue #33: host metrics. Reads expose latest values, tiered history and
    // cached negotiated capabilities for any authenticated session; mutations
    // (operator+) run a manual collection against an agent endpoint and the
    // aggregate/prune maintenance pass. Sensor values stay NULL when
    // unavailable — never coerced to zero.
    if (namespace === 'metrics') {
      if (!deps.metrics) {
        sendJson(res, 503, { error: 'Metrics endpoints are not wired' });
        return;
      }
      const query = parsed.searchParams;
      if (readOnly) {
        if (sub === 'latest') {
          const serviceId = query.get('service');
          sendJson(res, 200, { service: serviceId, metrics: deps.metrics.latest(serviceId) });
          return;
        }
        if (sub === 'history') {
          const tier = query.get('tier') || 'raw';
          const points = deps.metrics.history(query.get('service'), query.get('metric'), { tier, limit: query.get('limit'), sinceIso: query.get('since') });
          sendJson(res, 200, { service: query.get('service'), metric: query.get('metric'), tier, points });
          return;
        }
        if (sub === 'capabilities') {
          sendJson(res, 200, { service: query.get('service'), capabilities: deps.metrics.capabilities(query.get('service')) });
          return;
        }
        sendJson(res, 404, { error: 'Unknown metrics endpoint' });
        return;
      }
      if (method !== 'POST') {
        sendJson(res, 405, { error: 'Metrics endpoints support GET reads and POST collect/downsample only' });
        return;
      }
      if (!allowOperator()) return;
      if (sub === 'collect' && !segments[5]) {
        const body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
        const result = await deps.metrics.collect(body.serviceId, body.baseUrl);
        audit('metrics.collect', String(body.serviceId || ''), result);
        sendJson(res, 200, result);
        return;
      }
      if (sub === 'downsample' && !segments[5]) {
        const body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
        const result = deps.metrics.downsample(body.nowIso || new Date().toISOString());
        audit('metrics.downsample', null, result);
        sendJson(res, 200, result);
        return;
      }
      sendJson(res, 404, { error: 'Unknown metrics endpoint' });
      return;
    }

    sendJson(res, 404, { error: 'Unknown API endpoint' });
  }

  return { handle };
}

module.exports = { createApiRouter, sendJson, SESSION_COOKIE, ROLES, clientIp };
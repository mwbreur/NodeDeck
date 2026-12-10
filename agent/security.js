'use strict';
/* agent/security.js — pairing / revocation / transport-security helpers
 * (issue #18). Pure functions so they can be unit-tested without running the
 * agent. The agent requires this module; the browser never sees it.
 *
 * Transport security model (documented in docs/INTEGRATIONS.md):
 *   - The agent binds to 127.0.0.1 by default; expose it only deliberately.
 *   - Communication is outbound-only from the agent to vendor APIs; the agent
 *     never accepts inbound commands beyond the read-only status passthrough.
 *   - Pairing: callers present config.pairingToken as a Bearer value.
 *   - Revocation: remove/rotate the token (or list it revoked) and restart.
 */

/* Constant-time-ish comparison: avoids leaking the token via response timing. */
function safeEqual(a, b) {
  a = String(a == null ? '' : a);
  b = String(b == null ? '' : b);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/* Pairing: the caller must present the configured token. An empty expected
 * token means the agent is open (backward compatibility for existing setups). */
function validatePairingToken(provided, expected) {
  if (!expected) return true;
  const p = String(provided == null ? '' : provided).replace(/^Bearer\s+/i, '');
  return safeEqual(p, expected);
}

/* Revocation: a token listed as revoked is rejected even if it matches. */
function isRevoked(token, revokedList) {
  if (!Array.isArray(revokedList)) return false;
  return revokedList.some(function (t) { return safeEqual(String(t), String(token)); });
}

/* Issue #24: exact-origin CORS policy. Pure so it is unit-testable.
 * Returns { allowed, acao }:
 *  - No allowlist configured: wildcard kept for compatibility (PR #23 interim).
 *  - Allowlist configured:
 *      missing Origin header (non-browser callers) -> allowed, advertise nothing
 *      exact match -> allowed, acao echoes the CONFIGURED value, never the raw request
 *      opaque 'null' origin (file:// pages) -> allowed only if 'null' is explicitly listed
 *      anything else -> rejected; the request's Origin is never reflected */
function resolveCorsOrigin(origin, allowedOrigins) {
  if (!Array.isArray(allowedOrigins) || allowedOrigins.length === 0) {
    return { allowed: true, acao: '*' };
  }
  const list = allowedOrigins.map(function (o) { return String(o).trim(); });
  if (origin == null || String(origin).trim() === '') return { allowed: true, acao: null };
  const o = String(origin).trim();
  if (o.toLowerCase() === 'null') {
    return list.some(function (v) { return v.toLowerCase() === 'null'; })
      ? { allowed: true, acao: 'null' }
      : { allowed: false, acao: null };
  }
  const hit = list.find(function (v) { return v === o; });
  return hit ? { allowed: true, acao: hit } : { allowed: false, acao: null };
}

module.exports = { safeEqual, validatePairingToken, isRevoked, resolveCorsOrigin };
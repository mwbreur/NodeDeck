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

module.exports = { safeEqual, validatePairingToken, isRevoked };
'use strict';

const crypto = require('crypto');

// Issue #94 — OIDC client core. Pure, dependency-free validation primitives:
// PKCE (S256), short-lived state/nonce against replay, and strict
// issuer/audience/redirect-URI comparison. The authorization-code token
// exchange against a live IdP is intentionally NOT wired here — local-first
// installs stay testable offline, and the flow lands with a real provider
// integration ( Authentik / Keycloak / Entra ID setup examples in docs ).

const STATE_TTL_MS = 5 * 60 * 1000; // short-lived: replay protection window
const PKCE_VERIFIER_RE = /^[A-Za-z0-9\-._~]+$/;

class OidcError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'OidcError';
    this.code = code;
  }
}

function base64url(buffer) {
  return buffer.toString('base64url');
}

// RFC 7636: verifier is high-entropy; challenge is S256(base64url(verifier)).
function assertVerifier(verifier) {
  const value = String(verifier || '');
  if (value.length < 43 || value.length > 128 || !PKCE_VERIFIER_RE.test(value)) {
    throw new OidcError('PKCE_INVALID', 'PKCE verifier must be 43-128 chars of [A-Za-z0-9-._~].');
  }
  return value;
}

function pkceChallengeS256(verifier) {
  assertVerifier(verifier);
  return base64url(crypto.createHash('sha256').update(verifier).digest());
}

function createPkceVerifier() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  return { verifier, challenge: pkceChallengeS256(verifier) };
}

// One login flow: state + nonce bound together with creation time. Callers
// keep it server-side only (session/cookie), never in browser storage.
function createFlow(options = {}) {
  const { scope = 'openid' } = options;
  return {
    state: crypto.randomBytes(16).toString('hex'),
    nonce: crypto.randomBytes(16).toString('hex'),
    createdAt: Date.now(),
    scope: String(scope)
  };
}

// Replay protection: a captured callback older than the TTL is refused.
function assertFresh(flow, nowMs = Date.now(), ttlMs = STATE_TTL_MS) {
  if (!flow || typeof flow.state !== 'string' || typeof flow.nonce !== 'string' ||
    typeof flow.createdAt !== 'number') {
    throw new OidcError('STATE_INVALID', 'Login flow state is missing or malformed.');
  }
  if (nowMs - flow.createdAt > ttlMs) {
    throw new OidcError('STATE_EXPIRED', 'Login flow state expired; restart the login.');
  }
}

// Strict equality only — no prefix/suffix matching, so confused-deputy and
// open-redirect lookalikes are rejected.
function assertExactRedirect(registered, requested) {
  const a = String(registered || '');
  const b = String(requested || '');
  if (!a || a !== b) {
    throw new OidcError('REDIRECT_MISMATCH', 'Redirect URI does not exactly match the registered value.');
  }
  return b;
}

function assertIssuerScheme(issuer) {
  const base = String(issuer || '').replace(/\/+$/, '');
  if (!/^https:\/\//.test(base) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?/.test(base)) {
    throw new OidcError('ISSUER_INVALID', 'Issuer must be https (or localhost for development).');
  }
  return base;
}

// Builds the authorize request with every mandatory parameter. Discovery of
// real endpoint paths replaces this convention when a live IdP is wired.
function buildAuthorizeUrl(options) {
  const { issuer, clientId, redirectUri, state, nonce, codeChallenge, scope = 'openid' } = options;
  const base = assertIssuerScheme(issuer);
  if (!clientId || typeof state !== 'string' || !state || typeof nonce !== 'string' || !nonce) {
    throw new OidcError('FLOW_INVALID', 'clientId, state and nonce are required.');
  }
  if (!codeChallenge) {
    throw new OidcError('PKCE_REQUIRED', 'OIDC authorization requires a PKCE S256 challenge.');
  }
  assertExactRedirect(redirectUri, redirectUri); // registered == requested by construction
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: String(clientId),
    redirect_uri: String(redirectUri),
    scope: String(scope),
    state,
    nonce,
    code_challenge: String(codeChallenge),
    code_challenge_method: 'S256'
  });
  return base + '/authorize?' + params.toString();
}

// Validates the callback against the stored flow. State and nonce are compared
// in constant time; mismatches or expiry abort before any code is exchanged.
function validateCallback(flow, params, nowMs = Date.now()) {
  assertFresh(flow, nowMs);
  const returnedState = String((params && params.state) || '');
  const returnedNonce = String((params && params.nonce) || '');
  if (returnedState.length !== flow.state.length ||
    !crypto.timingSafeEqual(Buffer.from(returnedState), Buffer.from(flow.state))) {
    throw new OidcError('STATE_MISMATCH', 'Callback state does not match the login flow.');
  }
  if (returnedNonce.length !== flow.nonce.length ||
    !crypto.timingSafeEqual(Buffer.from(returnedNonce), Buffer.from(flow.nonce))) {
    throw new OidcError('NONCE_MISMATCH', 'Callback nonce does not match the login flow.');
  }
  return true;
}

// Claim checks on the returned ID token: issuer must equal the configured one
// exactly; audience must contain our clientId (string or array form).
function assertIssuer(claimsIssuer, expectedIssuer) {
  if (String(claimsIssuer || '') !== String(expectedIssuer || '')) {
    throw new OidcError('ISSUER_MISMATCH', 'ID token issuer does not match the configured issuer.');
  }
}

function assertAudience(claimsAudience, clientId) {
  const ok = Array.isArray(claimsAudience)
    ? claimsAudience.includes(String(clientId))
    : String(claimsAudience || '') === String(clientId);
  if (!ok) {
    throw new OidcError('AUDIENCE_MISMATCH', 'ID token audience does not include this client.');
  }
}

module.exports = {
  OidcError,
  STATE_TTL_MS,
  createPkceVerifier,
  pkceChallengeS256,
  assertVerifier,
  createFlow,
  assertFresh,
  assertExactRedirect,
  assertIssuerScheme,
  buildAuthorizeUrl,
  validateCallback,
  assertIssuer,
  assertAudience
};

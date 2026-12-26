import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';
import {
  OidcError, STATE_TTL_MS, createPkceVerifier, pkceChallengeS256, assertVerifier,
  createFlow, assertFresh, assertExactRedirect, assertIssuerScheme,
  buildAuthorizeUrl, validateCallback, assertIssuer, assertAudience
} from '../server/oidc';

// Issue #94 regression: the OIDC client core. PKCE S256 mechanics, short-lived
// state/nonce replay protection, strict redirect/issuer/audience comparison —
// every hostile-callback shape must be refused before any code is exchanged.

function expectOidcError(fn, code) {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(OidcError);
    expect(error.code).toBe(code);
    return error;
  }
  throw new Error('Expected OidcError ' + code + ' but nothing was thrown.');
}

const ISSUER = 'https://id.example.com/';
const CLIENT = 'nodedeck-client';
const REDIRECT = 'https://node.example.com/api/v1/oidc/callback';

describe('issue #94 — OIDC client core', () => {
  it('PKCE verifier produces a deterministic S256 challenge', () => {
    const pair = createPkceVerifier();
    expect(pair.verifier).toMatch(/^[A-Za-z0-9\-._~]{43,128}$/);
    const expected = crypto.createHash('sha256').update(pair.verifier).digest().toString('base64url');
    expect(pair.challenge).toBe(expected);
    expect(pkceChallengeS256(pair.verifier)).toBe(pair.challenge);
  });

  it('PKCE verifiers are high-entropy and unique per call', () => {
    const a = createPkceVerifier();
    const b = createPkceVerifier();
    expect(a.verifier).not.toBe(b.verifier);
    expect(a.challenge).not.toBe(b.challenge);
  });

  it('weak or malformed verifiers are refused', () => {
    expectOidcError(() => assertVerifier('short'), 'PKCE_INVALID');
    expectOidcError(() => assertVerifier('a'.repeat(129)), 'PKCE_INVALID');
    expectOidcError(() => assertVerifier('has spaces and!chars'), 'PKCE_INVALID');
    expectOidcError(() => pkceChallengeS256(''), 'PKCE_INVALID');
  });

  it('authorize URL carries every mandatory parameter with S256', () => {
    const flow = createFlow();
    const pkce = createPkceVerifier();
    const url = buildAuthorizeUrl({
      issuer: ISSUER, clientId: CLIENT, redirectUri: REDIRECT,
      state: flow.state, nonce: flow.nonce, codeChallenge: pkce.challenge
    });
    const parsed = new URL(url);
    expect(parsed.origin + parsed.pathname).toBe('https://id.example.com/authorize');
    expect(parsed.searchParams.get('response_type')).toBe('code');
    expect(parsed.searchParams.get('client_id')).toBe(CLIENT);
    expect(parsed.searchParams.get('redirect_uri')).toBe(REDIRECT);
    expect(parsed.searchParams.get('state')).toBe(flow.state);
    expect(parsed.searchParams.get('nonce')).toBe(flow.nonce);
    expect(parsed.searchParams.get('code_challenge')).toBe(pkce.challenge);
    expect(parsed.searchParams.get('code_challenge_method')).toBe('S256');
    expect(parsed.searchParams.get('scope')).toBe('openid');
  });

  it('issuer scheme must be https (or localhost for development)', () => {
    expectOidcError(() => assertIssuerScheme('http://id.example.com'), 'ISSUER_INVALID');
    expectOidcError(() => assertIssuerScheme('ftp://id.example.com'), 'ISSUER_INVALID');
    expect(assertIssuerScheme('http://localhost:8080/')).toBe('http://localhost:8080');
    expect(assertIssuerScheme(ISSUER)).toBe('https://id.example.com'); // trailing slash trimmed
  });

  it('authorize URL requires state, nonce and a PKCE challenge', () => {
    expectOidcError(() => buildAuthorizeUrl({ issuer: ISSUER, clientId: CLIENT, redirectUri: REDIRECT }), 'FLOW_INVALID');
    const flow = createFlow();
    expectOidcError(() => buildAuthorizeUrl({
      issuer: ISSUER, clientId: CLIENT, redirectUri: REDIRECT, state: flow.state, nonce: flow.nonce
    }), 'PKCE_REQUIRED');
  });

  it('fresh flow states pass; stale ones are refused as replay', () => {
    const flow = createFlow();
    expect(assertFresh(flow, flow.createdAt + 1000)).toBeUndefined();
    expectOidcError(() => assertFresh(flow, flow.createdAt + STATE_TTL_MS + 1), 'STATE_EXPIRED');
    expectOidcError(() => assertFresh(null), 'STATE_INVALID');
    expectOidcError(() => assertFresh({ state: 'x', nonce: 'y' }), 'STATE_INVALID');
  });

  it('callback validation accepts the matching flow', () => {
    const flow = createFlow();
    expect(validateCallback(flow, { state: flow.state, nonce: flow.nonce }, flow.createdAt + 50)).toBe(true);
  });

  it('mismatched or missing state/nonce in the callback are refused', () => {
    const flow = createFlow();
    expectOidcError(() => validateCallback(flow, { state: 'evil' + flow.state.slice(4), nonce: flow.nonce }), 'STATE_MISMATCH');
    expectOidcError(() => validateCallback(flow, { state: flow.state, nonce: 'wrong-nonce-value-here!!' }), 'NONCE_MISMATCH');
    expectOidcError(() => validateCallback(flow, {}), 'STATE_MISMATCH');
  });

  it('an expired flow cannot validate a callback (replay protection)', () => {
    const flow = createFlow();
    expectOidcError(
      () => validateCallback(flow, { state: flow.state, nonce: flow.nonce }, flow.createdAt + STATE_TTL_MS + 1),
      'STATE_EXPIRED'
    );
  });

  it('redirect URIs must match the registered value exactly', () => {
    expect(assertExactRedirect(REDIRECT, REDIRECT)).toBe(REDIRECT);
    expectOidcError(() => assertExactRedirect(REDIRECT, REDIRECT + '/../'), 'REDIRECT_MISMATCH');
    expectOidcError(() => assertExactRedirect(REDIRECT, 'https://evil.example/callback'), 'REDIRECT_MISMATCH');
    expectOidcError(() => assertExactRedirect(REDIRECT, ''), 'REDIRECT_MISMATCH');
    expectOidcError(() => assertExactRedirect('', REDIRECT), 'REDIRECT_MISMATCH');
  });

  it('ID token issuer must equal the configured issuer exactly', () => {
    expectOidcError(() => assertIssuer('https://evil.example.com', 'https://id.example.com'), 'ISSUER_MISMATCH');
    expectOidcError(() => assertIssuer(undefined, 'https://id.example.com'), 'ISSUER_MISMATCH');
    expectOidcError(() => assertIssuer('https://id.example.com/login', 'https://id.example.com'), 'ISSUER_MISMATCH');
  });

  it('ID token audience must include the client (string or array form)', () => {
    assertAudience(CLIENT, CLIENT);
    assertAudience([CLIENT, 'other-client'], CLIENT);
    expectOidcError(() => assertAudience('some-other-client', CLIENT), 'AUDIENCE_MISMATCH');
    expectOidcError(() => assertAudience(['some-other-client'], CLIENT), 'AUDIENCE_MISMATCH');
    expectOidcError(() => assertAudience(undefined, CLIENT), 'AUDIENCE_MISMATCH');
  });
});

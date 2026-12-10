import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

// agent/security.js is a CommonJS module (the agent requires it). Load it with
// createRequire so the pairing/revocation helpers can be unit-tested without
// running the agent.
const require = createRequire(import.meta.url);
const sec = require('../agent/security.js');

describe('agent security (issue #18)', () => {
  it('safeEqual matches identical strings and rejects different ones', () => {
    expect(sec.safeEqual('abc', 'abc')).toBe(true);
    expect(sec.safeEqual('abc', 'abd')).toBe(false);
    expect(sec.safeEqual('abc', 'abcd')).toBe(false);
    expect(sec.safeEqual('', '')).toBe(true);
  });

  it('validatePairingToken accepts a valid Bearer token', () => {
    expect(sec.validatePairingToken('Bearer secret123', 'secret123')).toBe(true);
    expect(sec.validatePairingToken('secret123', 'secret123')).toBe(true);
  });

  it('validatePairingToken rejects a wrong or missing token', () => {
    expect(sec.validatePairingToken('Bearer wrong', 'secret123')).toBe(false);
    expect(sec.validatePairingToken('', 'secret123')).toBe(false);
  });

  it('no configured token means open (backward compatibility)', () => {
    expect(sec.validatePairingToken('', '')).toBe(true);
    expect(sec.validatePairingToken('anything', '')).toBe(true);
  });

  it('isRevoked rejects revoked tokens and allows fresh ones', () => {
    expect(sec.isRevoked('tok1', ['tok1', 'tok2'])).toBe(true);
    expect(sec.isRevoked('tok3', ['tok1', 'tok2'])).toBe(false);
    expect(sec.isRevoked('tok1', null)).toBe(false);
  });

  it('resolveCorsOrigin keeps the wildcard when no allowlist is configured', () => {
    expect(sec.resolveCorsOrigin('http://evil.example', [])).toEqual({ allowed: true, acao: '*' });
    expect(sec.resolveCorsOrigin('http://evil.example', null)).toEqual({ allowed: true, acao: '*' });
  });

  it('resolveCorsOrigin matches configured origins exactly', () => {
    const list = ['http://deck.example:5173'];
    expect(sec.resolveCorsOrigin('http://deck.example:5173', list)).toEqual({ allowed: true, acao: 'http://deck.example:5173' });
    expect(sec.resolveCorsOrigin('http://evil.example', list)).toEqual({ allowed: false, acao: null });
    expect(sec.resolveCorsOrigin('http://deck.example:5174', list)).toEqual({ allowed: false, acao: null });
  });

  it('resolveCorsOrigin lets header-less callers through without advertising ACAO', () => {
    expect(sec.resolveCorsOrigin(undefined, ['http://deck.example:5173'])).toEqual({ allowed: true, acao: null });
    expect(sec.resolveCorsOrigin('', ['http://deck.example:5173'])).toEqual({ allowed: true, acao: null });
  });

  it('resolveCorsOrigin treats opaque null origins as opt-in', () => {
    expect(sec.resolveCorsOrigin('null', ['http://deck.example:5173'])).toEqual({ allowed: false, acao: null });
    expect(sec.resolveCorsOrigin('null', ['null'])).toEqual({ allowed: true, acao: 'null' });
  });
});
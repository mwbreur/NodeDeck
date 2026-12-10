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
});
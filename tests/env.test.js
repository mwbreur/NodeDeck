import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseEnvInteger, parseEnvString } = require('../server/env.js');

describe('env validation (issue #81)', () => {
  it('parses valid integers within bounds', () => {
    expect(parseEnvInteger('PORT', '8097', { min: 1, max: 65535, fallback: 8097 })).toBe(8097);
    expect(parseEnvInteger('NODEDECK_BACKUP_INTERVAL_MS', '0', { min: 0, fallback: 0 })).toBe(0);
    expect(parseEnvInteger('NODEDECK_SESSION_TTL_MS', '60000', { min: 1, fallback: 43_200_000 })).toBe(60_000);
  });

  it('undefined/blank falls back to the default', () => {
    expect(parseEnvInteger('PORT', undefined, { min: 1, max: 65535, fallback: 8097 })).toBe(8097);
    expect(parseEnvInteger('PORT', '   ', { min: 1, max: 65535, fallback: 8097 })).toBe(8097);
    expect(parseEnvString('HOST', undefined, { fallback: '127.0.0.1' })).toBe('127.0.0.1');
  });

  it('rejects non-integer junk with a named message (old code passed NaN silently)', () => {
    expect(() => parseEnvInteger('PORT', 'abc', { min: 1, max: 65535 })).toThrow(/PORT must be an integer/);
    expect(() => parseEnvInteger('PORT', '80.5', { min: 1, max: 65535 })).toThrow(/PORT must be an integer/);
    expect(() => parseEnvInteger('NODEDECK_BACKUP_KEEP', 'many', { min: 0 })).toThrow(/NODEDECK_BACKUP_KEEP must be an integer/);
  });

  it('range-checks bounds fail-fast', () => {
    expect(() => parseEnvInteger('PORT', '0', { min: 1, max: 65535 })).toThrow(/PORT must be at least 1/);
    expect(() => parseEnvInteger('PORT', '-5', { min: 1, max: 65535 })).toThrow(/PORT must be at least 1/);
    expect(() => parseEnvInteger('PORT', '65536', { min: 1, max: 65535 })).toThrow(/PORT must be at most 65535/);
  });

  it('strings are trimmed', () => {
    expect(parseEnvString('HOST', ' 0.0.0.0 ', {})).toBe('0.0.0.0');
    expect(parseEnvString('HOST', '  ', { fallback: '127.0.0.1' })).toBe('127.0.0.1');
  });
});
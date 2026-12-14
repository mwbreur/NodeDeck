import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  redactObservation,
  redactUrl,
  REDACTED,
  REDACTED_URL
} = require('../server/assistantRedaction.js');

describe('assistant redaction layer', () => {
  it('local scope passes the value through untouched', () => {
    const value = { services: [{ id: 'a', url: 'https://user:pw@host:9/private?token=x' }] };
    expect(redactObservation(value, 'local')).toBe(value);
    expect(redactObservation(value, undefined)).toBe(value);
    expect(redactObservation('https://secret.example/x', 'local')).toBe('https://secret.example/x');
  });

  it('remote scope collapses a service URL to scheme+port and drops host/path/query', () => {
    const row = { id: 'web', name: 'Web', url: 'https://user:pass@internal.example:8443/private/path?token=SECRET&x=1', intervalMs: 60000, tags: ['prod'] };
    const out = redactObservation({ services: [row] }, 'remote');
    const safe = out.services[0];
    expect(safe.url).toBeNull();
    expect(safe.urlRedacted).toBe(true);
    expect(safe.scheme).toBe('https');
    expect(safe.port).toBe('8443');
    expect(safe.id).toBe('web');
    expect(safe.name).toBe('Web');
    expect(safe.intervalMs).toBe(60000);
    const wire = JSON.stringify(out);
    expect(wire).not.toContain('internal.example');
    expect(wire).not.toContain('SECRET');
    expect(wire).not.toContain('user:pass');
    expect(wire).not.toContain('/private/path');
    expect(wire).not.toContain('token=');
  });

  it('remote scope masks secret-looking keys', () => {
    const out = redactObservation({
      authorization: 'Bearer sk-live',
      'x-api-key': 'sk-live',
      cookie: 'session=abc',
      nested: { password: 'hunter2', port: 8080 }
    }, 'remote');
    expect(out.authorization).toBe(REDACTED);
    expect(out['x-api-key']).toBe(REDACTED);
    expect(out.cookie).toBe(REDACTED);
    expect(out.nested.password).toBe(REDACTED);
    expect(out.nested.port).toBe(8080);
  });

  it('remote scope scrubs URLs embedded in free text', () => {
    const out = redactObservation('probe failed at https://internal.example:9/health now', 'remote');
    expect(out).toBe(`probe failed at ${REDACTED_URL} now`);
    expect(out).not.toContain('internal.example');
  });

  it('a bare URL string collapses to the redacted marker', () => {
    expect(redactObservation('https://private.example:8443/x?y=1', 'remote')).toBe(REDACTED_URL);
  });

  it('redactUrl keeps scheme and default/actual port only', () => {
    expect(redactUrl('https://host.example/x')).toEqual({ scheme: 'https', port: '443' });
    expect(redactUrl('http://host.example')).toEqual({ scheme: 'http', port: '80' });
    expect(redactUrl('https://host.example:8443/x')).toEqual({ scheme: 'https', port: '8443' });
    expect(redactUrl('not a url')).toBeNull();
    expect(redactUrl('ftp://host/x')).toBeNull();
  });

  it('remote scope still walks arrays and preserves non-sensitive numbers', () => {
    const out = redactObservation({ count: 3, items: [{ url: 'https://a.example/1' }, { url: 'https://b.example/2' }] }, 'remote');
    expect(out.count).toBe(3);
    expect(out.items).toHaveLength(2);
    expect(JSON.stringify(out)).not.toContain('a.example');
    expect(JSON.stringify(out)).not.toContain('b.example');
  });
});
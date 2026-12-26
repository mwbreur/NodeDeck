/**
 * Contract tests for the issue #98 CSP hardening (server/static.js).
 * Covers: strict origin validation, directive building (script-src stays
 * 'self', configured origins land in img-src/connect-src), report-only header
 * switching, collector failure isolation, and violation-report sanitization
 * (query/credential-free source URLs only).
 */
import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  normalizeOrigin, buildCspDirectives, securityHeaders, configureCsp, sanitizeCspReport
} = require('../server/static.js');

describe('normalizeOrigin', () => {
  it('accepts plain http(s) origins with optional ports', () => {
    expect(normalizeOrigin('https://ntfy.sh')).toBe('https://ntfy.sh');
    expect(normalizeOrigin('http://192.0.2.10:8080')).toBe('http://192.0.2.10:8080');
    expect(normalizeOrigin(' https://Gotify.example:8443 ')).toBe('https://gotify.example:8443');
  });
  it('rejects paths, wildcards, queries, credentials and non-http schemes', () => {
    expect(normalizeOrigin('https://ntfy.sh/topic')).toBeNull();
    expect(normalizeOrigin('https://*.example.com')).toBeNull();
    expect(normalizeOrigin('https://x.example/?token=1')).toBeNull();
    expect(normalizeOrigin('https://user:pw@x.example')).toBeNull();
    expect(normalizeOrigin('javascript:alert(1)')).toBeNull();
    expect(normalizeOrigin('data:text/html,x')).toBeNull();
    expect(normalizeOrigin('')).toBeNull();
    expect(normalizeOrigin(null)).toBeNull();
  });
});

describe('buildCspDirectives', () => {
  it('keeps script-src self-only and never emits unsafe-eval or inline script', () => {
    const directives = buildCspDirectives(['https://ntfy.sh']);
    expect(directives).toContain("script-src 'self'");
    expect(directives.join('; ')).not.toContain('unsafe-eval');
  });
  it('lists configured origins in img-src and connect-src alongside the GitHub API', () => {
    const joined = buildCspDirectives(['https://ntfy.sh', 'http://192.0.2.10:8080']).join('; ');
    expect(joined).toContain("img-src 'self' data: https://ntfy.sh http://192.0.2.10:8080");
    expect(joined).toContain('connect-src');
    expect(joined).toContain('https://api.github.com');
    expect(joined).toContain('https://ntfy.sh');
  });
  it('drops invalid origins instead of injecting them into the policy', () => {
    const joined = buildCspDirectives(['https://ok.example', 'javascript:x', 'https://bad.example/a']).join('; ');
    expect(joined).toContain('https://ok.example');
    expect(joined).not.toContain('javascript:');
    expect(joined).not.toContain('https://bad.example');
  });
  it('never re-introduces the old blanket http:/https: allowances', () => {
    const joined = buildCspDirectives([]).join('; ');
    expect(joined).not.toMatch(/img-src[^;]*\bhttp:\b/);
    expect(joined).not.toMatch(/connect-src[^;]*\bhttps:\b/);
  });
});

describe('securityHeaders / configureCsp', () => {
  it('emits Content-Security-Policy in enforced mode', () => {
    configureCsp({ extraOrigins: [], reportOnly: false, originCollector: () => [] });
    const headers = securityHeaders();
    expect(headers['Content-Security-Policy']).toBeTruthy();
    expect(headers['Content-Security-Policy-Report-Only']).toBeUndefined();
  });
  it('switches to Report-Only with report-uri when configured', () => {
    configureCsp({ extraOrigins: ['https://ntfy.sh'], reportOnly: true, originCollector: () => [] });
    const headers = securityHeaders();
    expect(headers['Content-Security-Policy-Report-Only']).toContain('report-uri /api/v1/csp-report');
    expect(headers['Content-Security-Policy']).toBeUndefined();
    // back to enforced for later tests
    configureCsp({ extraOrigins: [], reportOnly: false, originCollector: () => [] });
  });
  it('derives origins from the configured-services collector', () => {
    configureCsp({ extraOrigins: [], reportOnly: false, originCollector: () => ['http://192.0.2.5:9000'] });
    expect(securityHeaders()['Content-Security-Policy']).toContain('http://192.0.2.5:9000');
  });
  it('isolates collector failures — a throwing collector yields the base policy', () => {
    configureCsp({ extraOrigins: ['https://ntfy.sh'], reportOnly: false, originCollector: () => { throw new Error('db down'); } });
    const joined = securityHeaders()['Content-Security-Policy'];
    expect(joined).toContain("script-src 'self'");
    expect(joined).toContain('https://ntfy.sh');
  });
});

describe('sanitizeCspReport', () => {
  it('keeps directive and a query-free, credential-free source URL', () => {
    const clean = sanitizeCspReport({
      'csp-violation': {
        directive: 'connect-src',
        sourceUrl: 'https://app.example/app.js',
        documentUri: 'https://app.example/?session=SECRET'
      }
    });
    expect(clean).toEqual({ directive: 'connect-src', source: 'https://app.example/app.js' });
  });
  it('drops query strings and hashes from the source URL', () => {
    const clean = sanitizeCspReport({
      'csp-violation': { directive: 'img-src', sourceUrl: 'https://x.example/icon.png?token=abc#frag' }
    });
    expect(clean.source).toBe('https://x.example/icon.png');
  });
  it('rejects non-http sources and malformed reports without throwing', () => {
    expect(sanitizeCspReport({ 'csp-violation': { directive: 'x', sourceUrl: 'javascript:1' } }))
      .toEqual({ directive: 'x', source: null });
    expect(sanitizeCspReport(null)).toBeNull();
    expect(sanitizeCspReport({})).toBeNull();
    expect(sanitizeCspReport({ 'csp-violation': 'not-an-object' })).toBeNull();
  });
});

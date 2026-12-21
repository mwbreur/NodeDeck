/**
 * Tests for server/static.js — the public asset allowlist (#33 smoke found
 * that admin panel scripts shipped since #34 were never added to it, so the
 * dashboard 404'd on every panel module in production).
 *
 * Invariant under test: EVERY <script src> / <link href> that index.html
 * references must be a public root asset, while the repository tree
 * (config/, data/, server/, tests/, package.json, dotfiles) stays private.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { isPublicAsset, PUBLIC_ROOT_FILES, serveStatic } from '../server/static.js';

const ROOT = path.resolve(new URL('.', import.meta.url).pathname, '..');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

describe('index.html asset references are all publicly servable', () => {
  const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)]
    .map((m) => m[1])
    .filter((p) => !p.startsWith('http') && !p.startsWith('#') && !p.startsWith('data:'));

  it('finds script/link references at all', () => {
    expect(refs.length).toBeGreaterThan(10);
  });

  it('every referenced root asset is in the allowlist (cache-busting query stripped)', () => {
    const missing = refs
      .map((p) => p.split('?')[0])
      .filter((p) => !p.startsWith('/') && !isPublicAsset(p));
    expect(missing).toEqual([]);
  });
});

describe('repository tree stays private', () => {
  it('rejects server/, tests/, config/, data/ paths', () => {
    expect(isPublicAsset('server/static.js')).toBe(false);
    expect(isPublicAsset('tests/metrics.test.js')).toBe(false);
    expect(isPublicAsset('package.json')).toBe(false);
    expect(isPublicAsset('data/nodedeck.db')).toBe(false);
  });
  it('rejects traversal and subdirectory escapes', () => {
    expect(isPublicAsset('../secret.txt')).toBe(false);
    expect(isPublicAsset('icons/../app.js')).toBe(false);
  });
  it('allows icons/ subtree but not dotfiles inside it', () => {
    expect(isPublicAsset('icons/logo.svg')).toBe(true);
    expect(isPublicAsset('icons/.hidden.svg')).toBe(false);
  });
  it('allowlist covers exactly the files index.html loads plus sw/manifest/css', () => {
    for (const f of ['app.js', 'metrics-panel.js', 'rules-panel.js', 'topology-map.js',
      'integrations.js', 'boards.js', 'theme.js', 'notify.js', 'style.css', 'sw.js']) {
      expect(PUBLIC_ROOT_FILES.has(f), `${f} missing from allowlist`).toBe(true);
    }
  });
});

/* Issue #80: every served response must carry the CSP + security headers. */
function fakeRes() {
  return {
    statusCode: 0, headers: {}, body: '',
    /* Node's ServerResponse.writeHead returns `this` — mirror that. */
    writeHead(code, h) { this.statusCode = code; Object.assign(this.headers, h || {}); return this; },
    end(b) { this.body = b == null ? '' : String(b); }
  };
}

describe('CSP and security headers on served responses (#80)', () => {
  it('200 asset responses carry a default-src self policy', async () => {
    const res = fakeRes();
    await serveStatic('/style.css', res);
    expect(res.statusCode).toBe(200);
    const csp = res.headers['Content-Security-Policy'] || '';
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self'");
    /* index.html has literal style= attributes and Google Fonts stylesheets,
       so inline styles + the font CDN must be allowed or the UI breaks. */
    expect(csp).toContain("'unsafe-inline'");
    expect(csp).toContain('https://fonts.googleapis.com');
    expect(csp).toContain('https://fonts.gstatic.com');
    /* Probes/notifications/GitHub API hit arbitrary admin-configured origins. */
    expect(csp).toMatch(/connect-src[^;]*\bself\b/);
    expect(res.headers['X-Content-Type-Options']).toBe('nosniff');
  });

  it('404 responses also carry the security headers', async () => {
    const res = fakeRes();
    await serveStatic('/server/static.js', res); /* private tree */
    expect(res.statusCode).toBe(404);
    expect(res.headers['Content-Security-Policy']).toBeTruthy();
  });
});
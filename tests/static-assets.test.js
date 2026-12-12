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
import { isPublicAsset, PUBLIC_ROOT_FILES } from '../server/static.js';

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
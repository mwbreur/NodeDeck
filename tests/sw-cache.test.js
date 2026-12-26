/**
 * Regression test for issue #75 — sw.js CORE precache must list every asset
 * index.html actually loads, WITH its exact cache-bust query string.
 *
 * Cache keys are full request URLs: precaching bare './style.css' never
 * matches the real request 'style.css?v=18', so offline misses fell back to
 * caches.match('./index.html') and served HTML as CSS/JS. CORE also used to
 * omit 10 panel/module scripts entirely. This test parses index.html's asset
 * tags and asserts each one appears verbatim in the CORE array from sw.js.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(new URL('.', import.meta.url).pathname, '..');
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const swSrc = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');

const isExternal = (u) => /^https?:\/\//.test(u) || u.startsWith('//') || u.startsWith('data:');

/* Stylesheets: any <link> carrying rel="stylesheet" with a same-origin href. */
const stylesheets = [...html.matchAll(/<link\b[^>]*>/gi)]
  .map((m) => m[0])
  .filter((tag) => /rel="stylesheet"/i.test(tag))
  .map((tag) => (tag.match(/href="([^"]+)"/) || [])[1])
  .filter(Boolean)
  .filter((u) => !isExternal(u));

/* Scripts: same-origin <script src> tags. */
const scripts = [...html.matchAll(/<script\b[^>]*src="([^"]+)"/gi)]
  .map((m) => m[1])
  .filter((u) => !isExternal(u));

/* CORE array parsed straight out of sw.js text (sw.js needs a worker `self`). */
const coreBlock = swSrc.match(/var CORE = \[([\s\S]*?)\];/);
const CORE = coreBlock ? [...coreBlock[1].matchAll(/'([^']+)'/g)].map((m) => m[1]) : [];

describe('sw.js CORE precaches every asset index.html loads', () => {
  it('index.html exposes stylesheets and scripts at all', () => {
    expect(stylesheets.length).toBe(3); /* tokens.css + style.css + layouts.css */
    expect(scripts.length).toBeGreaterThanOrEqual(18);
  });

  it('sw.js parses to a non-empty CORE array', () => {
    expect(coreBlock).not.toBeNull();
    expect(CORE.length).toBeGreaterThan(0);
  });

  it.each([...stylesheets, ...scripts])(
    'precaches %s verbatim with its exact query string',
    (u) => {
      expect(CORE.includes(u) || CORE.includes('./' + u), `${u} missing from CORE`).toBe(true);
    }
  );

  it('VERSION is a nd-vN tag bumped past nd-v2 so old caches are purged', () => {
    const v = swSrc.match(/var VERSION = '([^']+)'/);
    expect(v).not.toBeNull();
    expect(v[1]).not.toBe('nd-v2');
    expect(/^nd-v\d+$/.test(v[1])).toBe(true);
  });
});
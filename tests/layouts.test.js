/**
 * Unit tests for the layout-preset dimension in theme-picker.js — registry
 * integrity, stored-layout validation, storage round-trips, and drift guards
 * against the inline FOUC script in index.html. Pure helpers only; the picker
 * row UI is covered by the Playwright smoke (tests/smoke.py).
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

/* Minimal localStorage stub so load/save round-trips run under plain Node. */
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};
globalThis.window = globalThis;
import '../theme-picker.js';

const TP = globalThis.NodeDeckThemePicker;

describe('layout registry', () => {
  it('ships the default plus five presets in picker order', () => {
    expect(TP.LAYOUT_ORDER).toEqual(['default', 'bento', 'columns', 'multipane', 'minimal', 'terminal']);
    TP.LAYOUT_ORDER.forEach((id) => expect(TP.LAYOUTS[id], `layout ${id}`).toBeTruthy());
  });

  it('every entry carries glyph, name and blurb for the picker row', () => {
    TP.LAYOUT_ORDER.forEach((id) => {
      const lp = TP.LAYOUTS[id];
      expect(typeof lp.glyph, `${id} glyph`).toBe('string');
      expect(lp.glyph.length, `${id} glyph`).toBeGreaterThan(0);
      expect(typeof lp.name, `${id} name`).toBe('string');
      expect(lp.blurb.length, `${id} blurb`).toBeGreaterThan(0);
    });
  });
});

describe('normalizeLayout', () => {
  it('accepts registered ids only', () => {
    expect(TP.normalizeLayout('bento')).toBe('bento');
    expect(TP.normalizeLayout('default')).toBe('default');
    expect(TP.normalizeLayout('nope')).toBe(null);
    expect(TP.normalizeLayout(null)).toBe(null);
    expect(TP.normalizeLayout(42)).toBe(null);
  });

  it('prototype-pollution keys are not layouts', () => {
    expect(TP.normalizeLayout('__proto__')).toBe(null);
    expect(TP.normalizeLayout('toString')).toBe(null);
  });
});

describe('storage round-trip under nodedeck.layout', () => {
  it('persists and re-reads the stored layout', () => {
    TP.saveLayout('terminal');
    expect(TP.loadLayout()).toBe('terminal');
    expect(localStorage.getItem(TP.LAYOUT_STORE_KEY)).toBe('terminal');
  });

  it('garbage in storage reads as null so the UI falls back to default', () => {
    localStorage.setItem(TP.LAYOUT_STORE_KEY, 'garbage-value');
    expect(TP.loadLayout()).toBe(null);
  });
});

describe('theme state stays untouched by the layout dimension', () => {
  it('normalizeState still returns exactly {theme, effects}', () => {
    expect(TP.normalizeState({ theme: 'aurora' })).toEqual({ theme: 'aurora', effects: true });
    expect(TP.normalizeState({ theme: 'nope' })).toBe(null);
  });
});

describe('FOUC guard drift check', () => {
  it('layout-guard.js VALID list mirrors LAYOUT_ORDER and index.html loads it', () => {
    const root = path.resolve(new URL('.', import.meta.url).pathname, '..');
    const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
    expect(html).toContain('layout-guard.js?v=1');
    const guard = fs.readFileSync(path.join(root, 'layout-guard.js'), 'utf8');
    const m = guard.match(/var VALID = \[([^\]]+)\]/);
    expect(m, 'FOUC guard script not found in index.html').not.toBeNull();
    const valid = [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
    expect(valid).toEqual(TP.LAYOUT_ORDER);
  });
});

/* ---- Bento telemetry preset (P1) — file-level regression guards. The bento
   refinement lives entirely in scoped layouts.css rules plus the layout-guarded
   render hook in app.js; these assertions would have caught a dropped hero
   merge, lost primary-host spans, unscoped tile styles or stripped hooks. */
const ROOT = path.resolve(new URL('.', import.meta.url).pathname, '..');
const cssSrc = fs.readFileSync(path.join(ROOT, 'layouts.css'), 'utf8');
const appSrc = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
const htmlSrc = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

describe('bento hero + KPI merge', () => {
  it('hero is an asymmetric 12-column grid: scene span 7, stats cell span 5', () => {
    expect(cssSrc).toContain('[data-layout="bento"] .hero');
    expect(cssSrc).toMatch(/\[data-layout="bento"\] \.hero\s*\{[^}]*grid-template-columns: repeat\(12, 1fr\)/);
    expect(cssSrc).toMatch(/\[data-layout="bento"\] \.hero-scene\s*\{[^}]*grid-column: span 7/);
    expect(cssSrc).toMatch(/\[data-layout="bento"\] \.hero-stats\s*\{[^}]*grid-column: span 5/);
    expect(cssSrc).toContain('[data-layout="bento"] .hero-kicker { grid-column: 1 / -1; }');
  });
  it('each KPI counter renders as a bordered glass tile', () => {
    expect(cssSrc).toMatch(/\[data-layout="bento"\] \.hero-stats \.stat\s*\{[^}]*backdrop-filter: blur/);
    expect(cssSrc).toMatch(/\[data-layout="bento"\] \.hero-scene\s*\{[^}]*backdrop-filter: blur/);
  });
});

describe('bento telemetry tiles', () => {
  it('cards are span-4 glass tiles; primary hosts 192.0.2.1/.5 span 6', () => {
    expect(cssSrc).toMatch(/\[data-layout="bento"\] \.card\s*\{[^}]*grid-column: span 4/);
    expect(cssSrc).toMatch(/\[data-layout="bento"\] \.card\s*\{[^}]*backdrop-filter: blur/);
    expect(cssSrc).toContain('[data-layout="bento"] .card[data-primary="true"] { grid-column: span 6; }');
  });
  it('host-tag and metric styles stay scoped under the bento selector', () => {
    const tileLines = cssSrc.split('\n').filter((l) => l.includes('.tile-host') || l.includes('.tile-metric'));
    expect(tileLines.length, 'no bento tile rules found in layouts.css').toBeGreaterThan(0);
    tileLines.forEach((l) => {
      expect(l, `unscoped tile rule: ${l}`).toMatch(/\[data-layout="bento"\]/);
    });
  });
  it('narrow screens stack tiles instead of overflowing the 12-column plane', () => {
    expect(cssSrc).toMatch(/@media \(max-width: 900px\)[^]*\[data-layout="bento"\] \.card \{ grid-column: span 6; \}/);
    expect(cssSrc).toMatch(/@media \(max-width: 620px\)[^]*\[data-layout="bento"\] \.card \{ grid-column: 1 \/ -1; \}/);
  });
});

describe('app.js bento render hook is layout-guarded', () => {
  it('ships syncBentoTiles with primary-IP tagging and host-tag map', () => {
    expect(appSrc).toContain('function syncBentoTiles');
    expect(appSrc).toContain('function isBentoLayout');
    expect(appSrc).toMatch(/BENTO_PRIMARY_IPS = \['192\.0\.2\.1', '192\.0\.2\.5'\]/);
    expect(appSrc).toMatch(/ubuntu: 'Ubuntu \.2'/);
    expect(appSrc).toMatch(/truenas: 'TrueNAS \.5'/);
    expect(appSrc).toMatch(/lan: 'LAN \.1\/\.8\/\.9'/);
  });
  it('strips tile additions on every non-bento layout so the default DOM stays pristine', () => {
    expect(appSrc).toMatch(/if \(!bento\) \{[\s\S]*?removeAttribute\('data-primary'\)[\s\S]*?hostChip\.remove\(\)[\s\S]*?metricChip\.remove\(\)/);
  });
  it('runs the hook on every card-DOM recompute and surfaces probe metrics into .tile-metric', () => {
    expect(appSrc).toMatch(/syncBentoTiles\(\);\s*\n\s*updateServiceCount\(\);/);
    expect(appSrc).toMatch(/card\.querySelector\('\.tile-metric'\)/);
    expect(appSrc).toMatch(/data-metric-state/);
    expect(appSrc).toMatch(/data-metric-latency/);
  });
});

describe('interactive hooks survive the bento grid', () => {
  it('filter pills, quick actions, palette, board bar and topology keep their ids in index.html', () => {
    ['filter-pills', 'refresh-all', 'copy-digest', 'pal', 'board-bar', 'topology-svg', 'hero-service-count', 'card-grid']
      .forEach((id) => expect(htmlSrc, `#${id} missing`).toContain(`id="${id}"`));
  });
  it('no inline script or on* handler was introduced (server CSP is script-src self)', () => {
    expect(htmlSrc).not.toMatch(/<script[^>]*>\s*[^<\s]/); /* inline JS body */
    expect(htmlSrc).not.toMatch(/\son(click|change|input|load|keydown|error)\s*=/i);
  });
});

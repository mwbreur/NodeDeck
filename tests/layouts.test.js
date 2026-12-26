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

/**
 * Unit tests for theme-picker.js pure helpers — the five-theme registry
 * integrity and stored-selection validation. The picker UI (buildPicker)
 * needs a browser; that path is covered by the Playwright smoke instead.
 */
import { describe, it, expect } from 'vitest';

globalThis.window = globalThis;
import '../theme-picker.js';

const TP = globalThis.NodeDeckThemePicker;

describe('five-theme registry', () => {
  it('ships exactly five themes in picker order', () => {
    expect(TP.ORDER.length).toBe(5);
    TP.ORDER.forEach((id) => expect(TP.THEMES[id], `theme ${id}`).toBeTruthy());
  });

  it('every theme overrides the full token set (colour + shape + type)', () => {
    TP.ORDER.forEach((id) => {
      const t = TP.THEMES[id].tokens;
      TP.FULL_TOKENS.forEach((tok) => {
        expect(typeof t[tok], `${id} ${tok}`).toBe('string');
        expect(t[tok].length, `${id} ${tok}`).toBeGreaterThan(0);
      });
    });
  });

  it('each theme is visually distinct: unique background and accent', () => {
    const bgs = TP.ORDER.map((id) => TP.THEMES[id].tokens['--bg']);
    expect(new Set(bgs).size).toBe(5);
    const threads = TP.ORDER.map((id) => TP.THEMES[id].tokens['--thread']);
    expect(new Set(threads).size).toBe(5);
  });

  it('light and dark themes are both present (two light, three dark)', () => {
    const lum = (hex) => {
      const [r, g, b] = hex.replace('#', '').match(/.{2}/g).map((h) => parseInt(h, 16));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const light = TP.ORDER.filter((id) => lum(TP.THEMES[id].tokens['--bg']) > 128);
    expect(light.length).toBe(2); /* brutal + paper */
  });
});

describe('normalizeState', () => {
  it('passes valid selections through, defaulting effects to on', () => {
    expect(TP.normalizeState({ theme: 'aurora' })).toEqual({ theme: 'aurora', effects: true });
    expect(TP.normalizeState({ theme: 'synth', effects: false })).toEqual({ theme: 'synth', effects: false });
  });

  it('rejects unknown themes and garbage so the UI falls back to default', () => {
    expect(TP.normalizeState({ theme: 'nope' })).toBe(null);
    expect(TP.normalizeState(null)).toBe(null);
    expect(TP.normalizeState('aurora')).toBe(null);
    expect(TP.normalizeState({})).toBe(null);
    expect(TP.normalizeState({ theme: 42 })).toBe(null);
  });

  it('prototype-pollution keys are not treated as themes', () => {
    expect(TP.normalizeState({ theme: 'toString' })).toBe(null);
    expect(TP.normalizeState({ theme: '__proto__' })).toBe(null);
  });
});

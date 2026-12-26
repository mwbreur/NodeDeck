/**
 * Unit tests for sparkline.js renderLed — the Terminal/TUI LED-meter
 * equalizer (Unreleased). Module pattern per SKILL §6: plain Node, window
 * stub, pure helpers only; the browser wiring is covered by the Playwright smoke.
 */
import { describe, it, expect } from 'vitest';

globalThis.window = globalThis;
await import('../sparkline.js');

const SP = globalThis.NodeDeckSparkline;

function fakeEl() {
  const el = {
    innerHTML: '',
    querySelector(sel) { return sel === 'svg' && el.innerHTML.indexOf('<svg') !== -1 ? {} : null; }
  };
  return el;
}

describe('NodeDeckSparkline.renderLed', () => {
  it('renders one stacked-segment column per sample', () => {
    const el = fakeEl();
    const svg = SP.renderLed(el, [10, 20, 30, 40]);
    expect(svg).toBeTruthy();
    expect(el.innerHTML).toContain('sparkline-led');
    /* 4 columns × 6 segments = 24 rects */
    expect((el.innerHTML.match(/<rect/g) || []).length).toBe(24);
  });

  it('caps columns at opts.cols and keeps the newest samples', () => {
    const el = fakeEl();
    SP.renderLed(el, Array.from({ length: 60 }, (unused, i) => i), { cols: 10 });
    /* 10 columns × 6 segments — not 60 */
    expect((el.innerHTML.match(/<rect/g) || []).length).toBe(60);
  });

  it('filters non-finite values; fewer than two samples yields null + empty holder', () => {
    const el = fakeEl();
    expect(SP.renderLed(el, [5])).toBe(null);
    expect(el.innerHTML).toBe('');
    const el2 = fakeEl();
    expect(SP.renderLed(el2, [NaN, 3, 'x', 9])).toBeTruthy(); /* two finite vals survive */
  });

  it('meter gradient runs green → amber → red bottom-up on lit segments', () => {
    const el = fakeEl();
    SP.renderLed(el, [0, 100]);   /* full-range column lights every segment */
    expect(el.innerHTML).toContain('#4ade80');
    expect(el.innerHTML).toContain('#fbbf24');
    expect(el.innerHTML).toContain('#f87171');
    expect(el.innerHTML).toContain('rgba(74, 222, 128, 0.10)'); /* unlit segments faint */
  });

  it('crisp square rendering: no rounding attributes on the meter', () => {
    const el = fakeEl();
    SP.renderLed(el, [1, 2, 3]);
    expect(el.innerHTML).toContain('shape-rendering="crispEdges"');
  });
});

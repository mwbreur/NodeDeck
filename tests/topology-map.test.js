/**
 * Unit tests for topology-map.js — the interactive admin topology panel (#34).
 *
 * The file is a browser IIFE exposing `window.NodeDeckTopologyMap`. Stubbing
 * `window` to globalThis lets Node import it and exercise the pure helpers
 * that carry the acceptance criteria: discovered facts staying distinct from
 * user annotations, per-user persisted layouts, keyboard navigation,
 * incremental refresh diffs and the import/export bundle format.
 */
import { describe, it, expect } from 'vitest';

globalThis.window = globalThis;
await import('../topology-map.js');
const T = globalThis.NodeDeckTopologyMap;

describe('module surface (#34)', () => {
  it('exposes the documented API and reserved-key constants', () => {
    expect(typeof T.open).toBe('function');
    expect(typeof T.stop).toBe('function');
    expect(T.ANNOTATION_KEY).toBe('annotation');
    expect(T.MANUAL_EVIDENCE_PREFIX).toBe('manual:');
    expect(T.LAYOUT_PREFIX).toBe('nodedeck.topo.layout.v1:');
    expect(typeof T.annotationFromLabels).toBe('function');
    expect(typeof T.mergeAnnotationIntoLabels).toBe('function');
    expect(typeof T.serializeBundle).toBe('function');
    expect(typeof T.parseBundle).toBe('function');
    expect(typeof T.diffNodes).toBe('function');
  });
});

describe('discovered facts stay distinct from annotations (#34)', () => {
  it('annotationFromLabels extracts only the reserved key', () => {
    expect(T.annotationFromLabels({ [T.ANNOTATION_KEY]: { label: 'my lab' }, kind: 'host' }))
      .toEqual({ label: 'my lab' });
    expect(T.annotationFromLabels(null)).toEqual({});
    expect(T.annotationFromLabels([])).toEqual({});
    expect(T.annotationFromLabels({ kind: 'host' })).toEqual({});
    expect(T.annotationFromLabels({ [T.ANNOTATION_KEY]: 'not-an-object' })).toEqual({});
  });

  it('mergeAnnotationIntoLabels copies discovered keys verbatim and never mutates the input', () => {
    const base = { kind: 'host', source: 'discovery', status: 'up', [T.ANNOTATION_KEY]: { old: true } };
    const next = T.mergeAnnotationIntoLabels(base, { label: 'renamed', tags: ['lab'] });
    expect(next).toMatchObject({
      kind: 'host',
      source: 'discovery',
      status: 'up',
      [T.ANNOTATION_KEY]: { label: 'renamed', tags: ['lab'] }
    });
    expect(base[T.ANNOTATION_KEY]).toEqual({ old: true }); // input untouched
    expect(next).not.toBe(base);
  });

  it('a non-object annotation replaces the reserved key with an empty object', () => {
    const next = T.mergeAnnotationIntoLabels({ kind: 'host' }, null);
    expect(next.kind).toBe('host');
    expect(next[T.ANNOTATION_KEY]).toEqual({});
  });

  it('displayName prefers the annotation label, then name, then id', () => {
    expect(T.displayName({ name: 'real', id: 3 }, { label: '  my alias  ' })).toBe('my alias');
    expect(T.displayName({ name: 'real', id: 3 }, {})).toBe('real');
    expect(T.displayName({ id: 7 }, null)).toBe('7');
    expect(T.displayName(null, null)).toBe('node');
  });

  it('effectiveStatus lets the annotation override the discovered status', () => {
    expect(T.effectiveStatus({ labels: { status: 'up' } }, { status: 'degraded' })).toBe('degraded');
    expect(T.effectiveStatus({ labels: { status: 'up' } }, {})).toBe('up');
    expect(T.effectiveStatus({}, null)).toBe('unknown');
  });
});

describe('manual layout persists per user (#34)', () => {
  it('userSlug reads the stored slug, truncates, and falls back to local', () => {
    globalThis.localStorage = { getItem: () => 'alice-ops' };
    expect(T.userSlug()).toBe('alice-ops');
    globalThis.localStorage = { getItem: () => 'x'.repeat(100) };
    expect(T.userSlug()).toHaveLength(64);
    delete globalThis.localStorage;
    expect(T.userSlug()).toBe('local'); // storage unavailable -> safe fallback
  });

  it('layoutKey namespaces one bucket per user', () => {
    expect(T.layoutKey('alice')).toBe(T.LAYOUT_PREFIX + 'alice');
    expect(T.layoutKey(null)).toBe(T.LAYOUT_PREFIX + 'local');
  });

  it('defaultPositions is deterministic, order-independent and skips invalid nodes', () => {
    const shuffled = [{ id: 2 }, { id: 1 }, { id: 3 }, null, { id: null }];
    const pos = T.defaultPositions(shuffled);
    expect(Object.keys(pos)).toHaveLength(3);
    expect(pos['1']).toBeDefined();
    expect(pos['2']).toBeDefined();
    expect(pos['3']).toBeDefined();
    expect(typeof pos['1'].x).toBe('number');
    expect(T.defaultPositions([{ id: 1 }, { id: 2 }, { id: 3 }])).toEqual(pos);
  });

  it('the first sorted node lands at the top of the circle', () => {
    const pos = T.defaultPositions([{ id: 1 }, { id: 2 }]);
    expect(pos['1'].y).toBeLessThan(pos['2'].y);
  });

  it('saved positions override defaults; malformed entries are rejected', () => {
    const defaults = { '1': { x: 10, y: 10 }, '2': { x: 20, y: 20 } };
    const saved = {
      '1': { x: 99, y: 88 },
      '2': { x: NaN, y: 5 },        // non-finite -> default kept
      '3': { x: 'oops', y: 1 },     // not numeric -> ignored entirely
      '4': null                     // junk -> ignored entirely
    };
    const out = T.applyLayout(defaults, saved);
    expect(out['1']).toEqual({ x: 99, y: 88 });
    expect(out['2']).toEqual({ x: 20, y: 20 });
    expect(out['3']).toBeUndefined();
    expect(out['4']).toBeUndefined();
  });
});

describe('viewport math (#34 responsiveness)', () => {
  it('fitTransform handles the empty case and scales a known span', () => {
    expect(T.fitTransform({}, 200, 200, 0)).toEqual({ scale: 1, tx: 0, ty: 0 });
    const t = T.fitTransform({ a: { x: 0, y: 0 }, b: { x: 100, y: 0 } }, 200, 200, 0);
    expect(t.scale).toBe(1.5); // raw fit 2.0, clamped to the 1.5x max zoom
    expect(t.tx).toBe(25);     // viewW/2 - cx*scale = 100 - 50*1.5
    expect(t.ty).toBe(100);    // viewH/2 - cy*scale = 100 - 0*1.5
    // Floor clamp: a wide graph in a tiny viewport cannot shrink below 0.2.
    expect(T.fitTransform({ a: { x: 0, y: 0 }, b: { x: 100, y: 0 } }, 10, 10, 0).scale).toBe(0.2);
  });

  it('computeViewRect inverts scale and translate exactly', () => {
    expect(T.computeViewRect({ scale: 1, tx: 0, ty: 0 }, 200, 100))
      .toEqual({ x0: 0, x1: 200, y0: 0, y1: 100 });
    expect(T.computeViewRect({ scale: 2, tx: -10, ty: -4 }, 200, 100))
      .toEqual({ x0: 5, x1: 105, y0: 2, y1: 52 });
  });

  it('isInsideView honours the cull margin', () => {
    const rect = { x0: 0, x1: 10, y0: 0, y1: 10 };
    expect(T.isInsideView(5, 5, rect)).toBe(true);
    expect(T.isInsideView(11, 5, rect)).toBe(false);
    expect(T.isInsideView(11, 5, rect, 2)).toBe(true);
  });
});

describe('keyboard navigation across large graphs (#34)', () => {
  const entries = [
    { id: 'a', x: 0, y: 0 },
    { id: 'b', x: 10, y: 0 },
    { id: 'c', x: -10, y: 0 },
    { id: 'd', x: 0, y: 10 },
    { id: 'e', x: 0, y: -10 },
    { id: 'f', x: 5, y: 0 }
  ];

  it('moves to the nearest node in each half-plane', () => {
    expect(T.keyboardNeighbor(entries, 'a', 'right')).toBe('f'); // nearer than b
    expect(T.keyboardNeighbor(entries, 'a', 'left')).toBe('c');
    expect(T.keyboardNeighbor(entries, 'a', 'down')).toBe('d');
    expect(T.keyboardNeighbor(entries, 'a', 'up')).toBe('e');
  });

  it('returns null for unknown origin or empty lists', () => {
    expect(T.keyboardNeighbor(entries, 'missing', 'right')).toBeNull();
    expect(T.keyboardNeighbor([], 'a', 'right')).toBeNull();
    expect(T.keyboardNeighbor(null, 'a', 'right')).toBeNull();
  });
});

describe('search and filters (#34)', () => {
  const entry = {
    node: {
      id: 1,
      name: 'web-01',
      kind: 'host',
      source: 'discovery',
      labels: { subnet: '10.0.0.0/24', vlan: '40', group: 'edge', status: 'up' },
      tags: ['prod']
    },
    annotation: { label: 'frontend', tags: ['lab'], note: 'nginx front', group: 'front' }
  };

  it('empty filters match everything', () => {
    expect(T.matchesFilters(entry, {})).toBe(true);
    expect(T.matchesFilters(entry, null)).toBe(true);
  });

  it('q searches the display name, tags, note and group case-insensitively', () => {
    expect(T.matchesFilters(entry, { q: 'FRONTEND' })).toBe(true);
    expect(T.matchesFilters(entry, { q: 'prod' })).toBe(true);
    expect(T.matchesFilters(entry, { q: 'nginx' })).toBe(true);
    expect(T.matchesFilters(entry, { q: 'zzz' })).toBe(false);
  });

  it('kind, source, subnet and vlan filter on discovered fields', () => {
    expect(T.matchesFilters(entry, { kind: 'host' })).toBe(true);
    expect(T.matchesFilters(entry, { kind: 'container' })).toBe(false);
    expect(T.matchesFilters(entry, { source: 'discovery' })).toBe(true);
    expect(T.matchesFilters(entry, { subnet: '10.0.0.0/24' })).toBe(true);
    expect(T.matchesFilters(entry, { vlan: '40' })).toBe(true);
    expect(T.matchesFilters(entry, { vlan: '99' })).toBe(false);
  });

  it('group prefers the annotation over the discovered label', () => {
    expect(T.matchesFilters(entry, { group: 'front' })).toBe(true);
    expect(T.matchesFilters(entry, { group: 'edge' })).toBe(false);
  });

  it('status uses the effective (annotation-overridden) status', () => {
    expect(T.matchesFilters(entry, { status: 'up' })).toBe(true);
    expect(T.matchesFilters(entry, { status: 'degraded' })).toBe(false);
  });

  it('tag matches annotation or discovered tags', () => {
    expect(T.matchesFilters(entry, { tag: 'lab' })).toBe(true);
    expect(T.matchesFilters(entry, { tag: 'prod' })).toBe(true);
    expect(T.matchesFilters(entry, { tag: 'nope' })).toBe(false);
  });
});

describe('manual edge evidence (#34)', () => {
  it('recognises user-created edges by their evidence prefix', () => {
    expect(T.isManualEdge({ evidence: 'manual:drag-from-a-to-b' })).toBe(true);
    expect(T.isManualEdge({ evidence: 'discovery:arp-table' })).toBe(false);
    expect(T.isManualEdge({ evidence: null })).toBe(false);
    expect(T.isManualEdge(null)).toBe(false);
  });
});

describe('import / export bundle (#34)', () => {
  it('serializeBundle produces the versioned envelope', () => {
    const bundle = T.serializeBundle({ '1': { x: 5, y: 6 } }, { '1': { label: 'x' } });
    expect(bundle.format).toBe('nodedeck-topology');
    expect(bundle.version).toBe(1);
    expect(typeof bundle.exportedAt).toBe('string');
    expect(bundle.layout).toEqual({ '1': { x: 5, y: 6 } });
    expect(bundle.annotations).toEqual({ '1': { label: 'x' } });
  });

  it('round-trips through parseBundle, dropping malformed entries', () => {
    const text = JSON.stringify({
      format: 'nodedeck-topology',
      version: 1,
      layout: { '1': { x: 5, y: 6 }, '2': { x: 'bad', y: 1 } },
      annotations: { '1': { label: 'ok' }, '2': ['junk'] }
    });
    const parsed = T.parseBundle(text);
    expect(parsed.layout).toEqual({ '1': { x: 5, y: 6 } });
    expect(parsed.annotations).toEqual({ '1': { label: 'ok' } });
  });

  it('rejects foreign payloads', () => {
    expect(() => T.parseBundle('{"format":"something-else"}')).toThrow(/NodeDeck topology bundle/);
    expect(() => T.parseBundle('{not json')).toThrow();
  });
});

describe('incremental refresh diff (#34)', () => {
  it('classifies added, removed and changed nodes', () => {
    const prev = [{ id: 1, name: 'a' }, { id: 2, name: 'b' }];
    const next = [{ id: 1, name: 'a' }, { id: 3, name: 'c' }];
    const d = T.diffNodes(prev, next);
    expect(d.added.map((n) => n.id)).toEqual([3]);
    expect(d.removed.map((n) => n.id)).toEqual([2]);
    expect(d.changed).toEqual([]);
  });

  it('detects field changes by deep equality', () => {
    const d = T.diffNodes([{ id: 1, name: 'a' }], [{ id: 1, name: 'b' }]);
    expect(d.changed.map((n) => n.name)).toEqual(['b']);
    expect(d.added).toEqual([]);
    expect(d.removed).toEqual([]);
  });

  it('is null-safe and ignores id-less nodes', () => {
    const d = T.diffNodes(null, undefined);
    expect(d.added).toEqual([]);
    expect(d.removed).toEqual([]);
    expect(d.changed).toEqual([]);
    expect(T.diffNodes([null, { id: null }], [{ id: 9 }]).added.map((n) => n.id)).toEqual([9]);
  });
});
import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

describe('NodeDeck history', () => {
  let store;
  let api;

  beforeEach(() => {
    store = new Map();
    const context = {
      window: {},
      localStorage: {
        getItem: (key) => store.has(key) ? store.get(key) : null,
        setItem: (key, value) => store.set(key, String(value)),
        removeItem: (key) => store.delete(key),
      },
    };
    vm.runInNewContext(
      readFileSync(new URL('../history.js', import.meta.url), 'utf8'),
      context
    );
    api = context.window.NodeDeckHistory;
  });

  it('keeps the newest 300 samples independently for each service', () => {
    for (let i = 0; i < 350; i++) {
      api.record({ id: 'busy', state: 'up', latencyMs: i, ts: i + 1 });
    }
    api.record({ id: 'quiet', state: 'up', latencyMs: 7, ts: 351 });

    const busy = api.series('busy', 500);
    const quiet = api.series('quiet', 500);
    expect(busy).toHaveLength(300);
    expect(busy[0].latencyMs).toBe(50);
    expect(busy[299].latencyMs).toBe(349);
    expect(quiet).toHaveLength(1);
    expect(quiet[0].latencyMs).toBe(7);
  });

  it('returns an empty series when persisted history is malformed', () => {
    store.set('nodedeck-probe-history', '{not json');
    expect(api.series('busy')).toEqual([]);
  });
});

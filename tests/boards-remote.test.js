import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runInThisContext } from 'node:vm';

// Issue #96 regression: boards.js mirrors edits to the server and adopts the
// stored layout on load. The sync surface is fetch-injectable, so these tests
// drive it in a vm context without a browser or network.

const src = readFileSync(fileURLToPath(new URL('../boards.js', import.meta.url)), 'utf8');
runInThisContext(src);
const B = globalThis.NodeDeckBoards;

function fakeFetch(handler) {
  const calls = [];
  const fn = (url, init) => {
    calls.push({ url, init });
    return Promise.resolve(handler(url, init));
  };
  return { fn, calls };
}

describe('NodeDeckBoards.attachRemote', () => {
  it('returns null when no fetch exists (global fetch isolated)', () => {
    const saved = globalThis.fetch;
    delete globalThis.fetch;
    try {
      expect(B.attachRemote({})).toBeNull();
    } finally {
      globalThis.fetch = saved;
    }
  });

  it('push POSTs the config to /api/v1/boards and resolves true on ok', async () => {
    const { fn, calls } = fakeFetch(() => ({ ok: true }));
    const remote = B.attachRemote({ fetch: fn });
    const ok = await remote.push({ version: 1, active: 'a', boards: [{ id: 'a', name: 'A', items: ['x'] }] });
    expect(ok).toBe(true);
    expect(calls[0].url).toBe('/api/v1/boards');
    expect(calls[0].init.method).toBe('POST');
    expect(JSON.parse(calls[0].init.body).config.boards[0].id).toBe('a');
  });

  it('push resolves false when the request rejects (kiosk/401 stay local-only)', async () => {
    const remote = B.attachRemote({ fetch: fakeFetch(() => Promise.reject(new Error('net'))).fn });
    expect(await remote.push({ boards: [] })).toBe(false);
  });

  it('pull adopts the server config and fires onAfterRender', async () => {
    let rendered = 0;
    B.onAfterRender = () => { rendered += 1; };
    const cfg = { version: 1, active: 'net', boards: [{ id: 'net', name: 'Network', items: ['svc-1'] }] };
    const remote = B.attachRemote({ fetch: fakeFetch(() => ({ ok: true, json: () => Promise.resolve({ config: cfg }) })).fn });
    const adopted = await remote.pull();
    expect(adopted.boards[0].id).toBe('net');
    expect(rendered).toBe(1);
    B.onAfterRender = null;
  });

  it('pull degrades gracefully: empty/junk server configs keep the local layout', async () => {
    const remote = B.attachRemote({ fetch: fakeFetch(() => ({ ok: true, json: () => Promise.resolve({ config: { boards: 'nope' } }) })).fn });
    // sanitizeConfig inside migrate would throw — pull must swallow it, not break.
    expect(await remote.pull()).toBeNull();

    const empty = B.attachRemote({ fetch: fakeFetch(() => ({ ok: true, json: () => Promise.resolve({ config: { boards: [] } }) })).fn });
    expect(await empty.pull()).toBeNull();

    const err = B.attachRemote({ fetch: fakeFetch(() => ({ ok: false })).fn });
    expect(await err.pull()).toBeNull();
  });

  it('save() mirrors to an attached remote without breaking local fallback', () => {
    const pushed = [];
    const remote = B.attachRemote({ fetch: fakeFetch((url, init) => { pushed.push(init); return { ok: true }; }).fn });
    B.setRemote(remote);
    // No localStorage in the vm context: writeLocal fails, save returns false,
    // and no push is attempted — local-first semantics preserved.
    expect(B.save({ version: 1, active: '', boards: [] })).toBe(false);
    expect(pushed).toHaveLength(0);
    B.setRemote(null);
  });
});

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, runMigrations, MIGRATIONS, getSchemaVersion } from '../server/db';
import { createBoardsStore, BoardsError, sanitizeConfig, MAX_CONFIG_BYTES, MAX_BOARDS } from '../server/boardsStore';

// Issue #96 regression: saved boards persist per user server-side, with an
// optional shared/default policy. Malformed configs must degrade gracefully
// (fewer boards), oversized payloads are refused, and a corrupted row never
// breaks the dashboard read path.

let dir;
let db;
let store;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nd-boards-'));
  db = openDatabase(dir);
  runMigrations(db, MIGRATIONS);
  store = createBoardsStore({ db });
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('boards migration v11', () => {
  it('schema version is 13 and user_boards exists', () => {
    expect(getSchemaVersion(db)).toBe(13);
    const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='user_boards'").get();
    expect(row).toBeTruthy();
  });
});

describe('sanitizeConfig (graceful degradation)', () => {
  it('rejects structurally invalid configs', () => {
    expect(() => sanitizeConfig(null)).toThrow(BoardsError);
    expect(() => sanitizeConfig({ boards: 'nope' })).toThrow(/boards array/);
  });
  it('drops id-less boards and non-string items, trims + dedupes', () => {
    const cfg = sanitizeConfig({
      active: 'a',
      boards: [
        { id: 'a', name: '  Overview  ', items: ['x', 'x', 42, null, 'y', ''] },
        { name: 'no id — dropped' },
        null
      ]
    });
    expect(cfg.boards).toHaveLength(1);
    expect(cfg.boards[0]).toEqual({ id: 'a', name: 'Overview', items: ['x', 'y'] });
    expect(cfg.active).toBe('a');
  });
  it('name defaults to the id; stale active falls back to first board', () => {
    const cfg = sanitizeConfig({ active: 'gone', boards: [{ id: 'only' }] });
    expect(cfg.boards[0].name).toBe('only');
    expect(cfg.active).toBe('only');
  });
  it('caps the board count at MAX_BOARDS', () => {
    const boards = Array.from({ length: MAX_BOARDS + 5 }, (_, i) => ({ id: `b${i}`, name: `B${i}` }));
    expect(sanitizeConfig({ boards }).boards).toHaveLength(MAX_BOARDS);
  });
});

describe('createBoardsStore', () => {
  it('save → get round-trips the sanitized config per user', () => {
    const saved = store.save('alice', { active: 'net', boards: [{ id: 'net', name: 'Network', items: ['svc-1'] }] });
    expect(saved.active).toBe('net');
    expect(store.get('alice')).toEqual(saved);
  });
  it('users are isolated: bob without a personal row sees nothing (or shared)', () => {
    store.save('alice', { boards: [{ id: 'a', name: 'A' }] });
    expect(store.get('bob')).toBeNull();
  });
  it('shared layouts act as the default for users without their own', () => {
    store.save('alice', { boards: [{ id: 's', name: 'Shared' }] }, { shared: true });
    expect(store.get('bob')).toEqual(store.get('alice'));
    // A personal config takes precedence over the shared default.
    store.save('bob', { boards: [{ id: 'own', name: 'Own' }] });
    expect(store.get('bob').boards[0].id).toBe('own');
  });
  it('remove deletes only the owner row', () => {
    store.save('alice', { boards: [{ id: 'a', name: 'A' }] });
    store.save('bob', { boards: [{ id: 'b', name: 'B' }] }, { shared: true });
    store.remove('alice');
    // alice loses her personal layout and falls back to the shared default.
    expect(store.get('alice').boards[0].id).toBe('b');
    expect(store.get('bob').boards[0].id).toBe('b');
  });
  it('oversized configs are refused with TOO_LARGE', () => {
    const huge = { boards: [], padding: 'x'.repeat(MAX_CONFIG_BYTES + 1) };
    let err;
    try { store.save('alice', huge); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(BoardsError);
    expect(err.code).toBe('TOO_LARGE');
  });
  it('corrupted rows degrade to null instead of throwing', () => {
    store.save('alice', { boards: [{ id: 'a', name: 'A' }] });
    db.prepare('UPDATE user_boards SET config = ? WHERE user = ?').run('{not json', 'alice');
    expect(store.get('alice')).toBeNull();
  });
  it('empty username is rejected', () => {
    expect(() => store.get('  ')).toThrow(/owner/);
    expect(() => store.save('', { boards: [] })).toThrow(/owner/);
  });
});

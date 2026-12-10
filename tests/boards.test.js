import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runInThisContext } from 'node:vm';

// boards.js is a browser IIFE that attaches NodeDeckBoards to globalThis.
// The board/config core is pure (no DOM), so load the source into this context
// and unit-test it without a browser. localStorage/document are absent here,
// so load()/save() fall back to empty configs and DOM helpers stay inert.
const src = readFileSync(fileURLToPath(new URL('../boards.js', import.meta.url)), 'utf8');
runInThisContext(src);
const B = globalThis.NodeDeckBoards;

function cards(...ids) {
  return ids.map((id) => ({ id, name: id, url: 'http://x', icon: '' }));
}

describe('NodeDeckBoards.migrate', () => {
  it('collapses junk shapes to an empty config', () => {
    expect(B.migrate(null)).toEqual(B.emptyConfig());
    expect(B.migrate({ boards: 'nope', active: 5 })).toEqual(B.emptyConfig());
  });
  it('sanitises boards: trims ids/names, drops invalid items, dedupes', () => {
    const cfg = B.migrate({
      boards: [
        { id: 'a', name: '  A  ', items: ['x', 'x', 'y', 42, null, 'z'.repeat(300)] },
        { id: '', name: 'dropped' },
        null,
      ],
      active: 'a',
    });
    expect(cfg.boards.length).toBe(1);
    expect(cfg.boards[0]).toEqual({ id: 'a', name: 'A', items: ['x', 'y'] });
    expect(cfg.active).toBe('a');
  });
  it('falls back to the first board when active is missing/unknown', () => {
    const cfg = B.migrate({ boards: [{ id: 'a', name: 'A', items: [] }, { id: 'b', name: 'B', items: [] }] });
    expect(cfg.active).toBe('a');
    const cfg2 = B.migrate({ boards: [{ id: 'a', name: 'A', items: [] }], active: 'ghost' });
    expect(cfg2.active).toBe('a');
  });
});

describe('NodeDeckBoards.ensureMigrated', () => {
  it('first run builds an Overview board with every card id in order', () => {
    const cfg = B.ensureMigrated(B.emptyConfig(), cards('a', 'b', 'c'));
    expect(cfg.boards.length).toBe(1);
    expect(cfg.boards[0].id).toBe('overview');
    expect(cfg.boards[0].items).toEqual(['a', 'b', 'c']);
    expect(cfg.active).toBe('overview');
  });
  it('does not re-migrate when boards already exist', () => {
    const cfg = B.emptyConfig();
    cfg.boards.push({ id: 'x', name: 'X', items: ['a'] });
    cfg.active = 'x';
    const next = B.ensureMigrated(cfg, cards('a', 'b'));
    expect(next.boards.length).toBe(1);
    expect(next.active).toBe('x');
  });
  it('no cards -> no board created', () => {
    expect(B.ensureMigrated(B.emptyConfig(), []).boards.length).toBe(0);
  });
});

describe('NodeDeckBoards board/item ops', () => {
  it('createBoard assigns an id, sets it active, rejects blank names', () => {
    const cfg = B.emptyConfig();
    const id = B.createBoard(cfg, '  Network  ');
    expect(id).toBeTruthy();
    expect(cfg.boards[0].name).toBe('Network');
    expect(cfg.active).toBe(id);
    expect(B.createBoard(cfg, '   ')).toBe(null);
  });
  it('renameBoard trims and caps length', () => {
    const cfg = B.emptyConfig();
    const id = B.createBoard(cfg, 'Old');
    B.renameBoard(cfg, id, '  New name  ');
    expect(cfg.boards[0].name).toBe('New name');
    B.renameBoard(cfg, id, 'x'.repeat(100));
    expect(cfg.boards[0].name.length).toBe(64);
  });
  it('deleteBoard removes it and re-points active', () => {
    const cfg = B.emptyConfig();
    const a = B.createBoard(cfg, 'A');
    const b = B.createBoard(cfg, 'B');
    expect(cfg.active).toBe(b);
    expect(B.deleteBoard(cfg, b)).toBe(true);
    expect(cfg.active).toBe(a);
    expect(B.deleteBoard(cfg, 'ghost')).toBe(false);
    B.deleteBoard(cfg, a);
    expect(cfg.active).toBe('');
  });
  it('addItem dedupes and rejects invalid refs; removeItem/moveItem behave', () => {
    const cfg = B.emptyConfig();
    const id = B.createBoard(cfg, 'A');
    expect(B.addItem(cfg, id, 'svc1')).toBe(true);
    expect(B.addItem(cfg, id, 'svc1')).toBe(false); // dup
    expect(B.addItem(cfg, id, 'widget:clock')).toBe(true);
    expect(B.addItem(cfg, id, '')).toBe(false);
    expect(B.addItem(cfg, 'ghost', 'svc1')).toBe(false);
    expect(B.removeItem(cfg, id, 'svc1')).toBe(true);
    expect(B.removeItem(cfg, id, 'svc1')).toBe(false);
    expect(B.moveItem(cfg, id, 'widget:clock', 0)).toBe(true);
    expect(cfg.boards[0].items).toEqual(['widget:clock']);
    expect(B.moveItem(cfg, id, 'ghost', 0)).toBe(false);
  });
});

describe('NodeDeckBoards.orderedItems', () => {
  it('resolves cards and widgets, counts stale refs as pruned', () => {
    const cfg = B.emptyConfig();
    const id = B.createBoard(cfg, 'A');
    B.addItem(cfg, id, 'svc1');
    B.addItem(cfg, id, 'gone');
    B.addItem(cfg, id, 'widget:clock');
    B.addItem(cfg, id, 'widget:bogus');
    const res = B.orderedItems(cfg, cards('svc1', 'svc2'));
    expect(res.items.map((i) => i.kind)).toEqual(['card', 'widget']);
    expect(res.items[1].type).toBe('clock');
    expect(res.pruned).toBe(2); // 'gone' + bogus widget
  });
  it('no boards -> empty result', () => {
    const res = B.orderedItems(B.emptyConfig(), cards('a'));
    expect(res.board).toBe(null);
    expect(res.items).toEqual([]);
  });
});

describe('NodeDeckBoards.pruneStale', () => {
  it('drops stale card refs from every board, keeps widgets', () => {
    const cfg = B.emptyConfig();
    const a = B.createBoard(cfg, 'A');
    B.addItem(cfg, a, 'svc1');
    B.addItem(cfg, a, 'gone');
    B.addItem(cfg, a, 'widget:summary');
    const b = B.createBoard(cfg, 'B');
    B.addItem(cfg, b, 'svc2');
    B.addItem(cfg, b, 'gone');
    const n = B.pruneStale(cfg, cards('svc1', 'svc2'));
    expect(n).toBe(2);
    expect(cfg.boards[0].items).toEqual(['svc1', 'widget:summary']);
    expect(cfg.boards[1].items).toEqual(['svc2']);
  });
  it('empty card list is "not loaded", not "all deleted" -> prunes nothing', () => {
    const cfg = B.emptyConfig();
    const a = B.createBoard(cfg, 'A');
    B.addItem(cfg, a, 'svc1');
    expect(B.pruneStale(cfg, [])).toBe(0);
    expect(cfg.boards[0].items).toEqual(['svc1']);
  });
});

describe('NodeDeckBoards undo/redo', () => {
  beforeEach(() => B.resetHistory());
  it('round-trips a snapshot and clears redo on new push', () => {
    const cfg = B.emptyConfig();
    const id = B.createBoard(cfg, 'A');
    B.pushUndo(cfg);
    B.addItem(cfg, id, 'svc1');
    const back = B.undo(cfg);
    expect(back.boards[0].items).toEqual([]);
    const fwd = B.redo(back);
    expect(fwd.boards[0].items).toEqual(['svc1']);
    B.pushUndo(cfg);
    expect(B.redo(cfg)).toBe(null); // redo cleared by a fresh mutation
  });
  it('returns null when stacks are empty', () => {
    expect(B.undo(B.emptyConfig())).toBe(null);
    expect(B.redo(B.emptyConfig())).toBe(null);
  });
});

describe('NodeDeckBoards.widgetHTML', () => {
  it('clock and summary produce widget markup, unknown produces none', () => {
    expect(B.widgetHTML('clock')).toContain('data-widget="clock"');
    expect(B.widgetHTML('summary')).toContain('data-widget="summary"');
    expect(B.widgetHTML('bogus')).toBe('');
  });
});

describe('NodeDeckBoards.renderBoard', () => {
  const renderCard = (c) => `<a class="card" href="${c.url}">${c.name}</a>`;
  it('renders cards via the callback and widgets inline', () => {
    const cfg = B.emptyConfig();
    const id = B.createBoard(cfg, 'A');
    B.addItem(cfg, id, 'svc1');
    B.addItem(cfg, id, 'widget:clock');
    const html = B.renderBoard(cards('svc1'), renderCard, cfg);
    expect(html).toContain('class="card"');
    expect(html).toContain('data-widget="clock"');
  });
  it('empty board yields the admin-empty hint', () => {
    const cfg = B.emptyConfig();
    B.createBoard(cfg, 'A');
    expect(B.renderBoard(cards('svc1'), renderCard, cfg)).toContain('admin-empty');
  });
  it('first run auto-migrates to Overview and renders all cards', () => {
    const html = B.renderBoard(cards('a', 'b'), renderCard);
    expect(html).toContain('>a<');
    expect(html).toContain('>b<');
  });
});
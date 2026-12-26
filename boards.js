/* boards.js — named boards, visual layout editor, saved dashboard profiles
   (issue #8, roadmap Phase 2).
   Boards are stored locally (localStorage) and survive reloads. The active
   board decides which services render, in which order, plus optional widgets
   (clock, host summary). Pure core is vm-testable (no DOM); the browser layer
   is guarded. Exposed as window.NodeDeckBoards. */
(function () {
  'use strict';
  var root = (typeof window !== 'undefined') ? window : globalThis;
  var NS = root.NodeDeckBoards = root.NodeDeckBoards || {};

  var STORE_KEY = 'nodedeck-boards-v1';
  var VERSION = 1;
  var MAX_UNDO = 25;
  var WIDGETS = ['clock', 'summary'];
  var WIDGET_PREFIX = 'widget:';

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  /* ---------- pure core ---------- */

  function emptyConfig() {
    return { version: VERSION, active: '', boards: [] };
  }

  function validItem(it) {
    return typeof it === 'string' && it.length > 0 && it.length < 200;
  }

  /* migrate(raw): sanitize any stored/imported shape into v1.
     Never throws; unknown shapes collapse to an empty config. */
  function migrate(raw) {
    var cfg = emptyConfig();
    if (!raw || typeof raw !== 'object') return cfg;
    var boards = Array.isArray(raw.boards) ? raw.boards : [];
    boards.forEach(function (b) {
      if (!b || typeof b !== 'object') return;
      var id = typeof b.id === 'string' && b.id ? b.id.slice(0, 64) : '';
      if (!id) return;
      var name = typeof b.name === 'string' && b.name.trim() ? b.name.trim().slice(0, 64) : id;
      var seen = Object.create(null);
      var items = (Array.isArray(b.items) ? b.items : [])
        .filter(validItem)
        .filter(function (it) {
          if (seen[it]) return false;
          seen[it] = true;
          return true;
        })
        .slice(0, 500);
      cfg.boards.push({ id: id, name: name, items: items });
    });
    if (typeof raw.active === 'string' && raw.active &&
        cfg.boards.some(function (b) { return b.id === raw.active; })) {
      cfg.active = raw.active;
    }
    if (!cfg.active && cfg.boards.length) cfg.active = cfg.boards[0].id;
    return cfg;
  }

  function load() {
    try {
      return migrate(JSON.parse(root.localStorage.getItem(STORE_KEY)));
    } catch {
      return emptyConfig();
    }
  }

  /* Issue #96: server persistence for authenticated sessions. writeLocal is
     the storage-only path (used by pull so adoption never echoes back);
     save() mirrors every edit to an attached remote sync, fire-and-forget. */
  var remoteSync = null;

  function writeLocal(cfg) {
    try {
      root.localStorage.setItem(STORE_KEY, JSON.stringify(cfg));
      return true;
    } catch {
      return false;
    }
  }

  function save(cfg) {
    var ok = writeLocal(cfg);
    if (ok && remoteSync && typeof remoteSync.push === 'function') {
      try { remoteSync.push(cfg); } catch { /* sync errors must not break local saves */ }
    }
    return ok;
  }

  /* attachRemote({fetch, apiBase}) → {push, pull} or null when no fetch exists.
     pull() adopts the stored layout (server wins) and re-renders via the
     onAfterRender hook app.js installs; invalid/empty server configs degrade
     to "keep what is on screen". fetch is injectable so vm tests drive it
     without a browser. */
  function attachRemote(opts) {
    opts = opts || {};
    var fetchFn = typeof opts.fetch === 'function' ? opts.fetch
      : (typeof root.fetch === 'function' ? root.fetch.bind(root) : null);
    if (!fetchFn) return null;
    var apiBase = String(opts.apiBase || '/api/v1/boards');
    /* A fetch implementation may throw synchronously (stub, CSP-blocked
       request); wrap so both paths always settle as promises. */
    function safeCall(url, init) {
      try {
        return Promise.resolve(fetchFn(url, init));
      } catch (err) {
        return Promise.reject(err);
      }
    }
    function push(cfg) {
      return safeCall(apiBase, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ config: cfg })
      }).then(function (r) { return Boolean(r && r.ok); }, function () { return false; });
    }
    function pull() {
      return safeCall(apiBase).then(function (r) {
        if (!r || !r.ok) return null;
        return r.json();
      }, function () { return null; }).then(function (data) {
        if (!data || !data.config) return null;
        var cfg = migrate(data.config);
        if (!cfg.boards.length) return null;
        writeLocal(cfg);
        if (typeof NS.onAfterRender === 'function') {
          try { NS.onAfterRender(); } catch { /* render errors must not break sync */ }
        }
        return cfg;
      });
    }
    return { push: push, pull: pull };
  }

  function setRemote(remote) { remoteSync = remote || null; }

  function reset() {
    try { root.localStorage.removeItem(STORE_KEY); } catch { /* ignore */ }
  }

  /* ensureMigrated(cfg, cards): first run — build an "Overview" board holding
     every configured card in order, so existing installations migrate without
     losing anything. */
  function ensureMigrated(cfg, cards) {
    var next = cfg || emptyConfig();
    if (!next.boards.length && Array.isArray(cards) && cards.length) {
      var ids = cards
        .map(function (c) { return c && c.id != null ? String(c.id) : ''; })
        .filter(Boolean);
      if (ids.length) {
        next.boards.push({ id: 'overview', name: 'Overview', items: ids });
        next.active = 'overview';
      }
    }
    return next;
  }

  function boardById(cfg, id) {
    for (var i = 0; i < cfg.boards.length; i++) {
      if (cfg.boards[i].id === id) return cfg.boards[i];
    }
    return null;
  }

  function createBoard(cfg, name) {
    var clean = String(name || '').trim().slice(0, 64);
    if (!clean) return null;
    var id = 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    cfg.boards.push({ id: id, name: clean, items: [] });
    cfg.active = id;
    return id;
  }

  function renameBoard(cfg, id, name) {
    var b = boardById(cfg, id);
    var clean = String(name || '').trim().slice(0, 64);
    if (b && clean) b.name = clean;
  }

  function deleteBoard(cfg, id) {
    var idx = -1;
    cfg.boards.forEach(function (b, i) { if (b.id === id) idx = i; });
    if (idx === -1) return false;
    cfg.boards.splice(idx, 1);
    if (cfg.active === id) cfg.active = cfg.boards.length ? cfg.boards[0].id : '';
    return true;
  }

  function setActive(cfg, id) {
    if (boardById(cfg, id)) { cfg.active = id; return true; }
    return false;
  }

  function addItem(cfg, boardId, ref) {
    var b = boardById(cfg, boardId);
    if (!b || !validItem(ref)) return false;
    if (b.items.indexOf(ref) !== -1) return false;
    b.items.push(ref);
    return true;
  }

  function removeItem(cfg, boardId, ref) {
    var b = boardById(cfg, boardId);
    if (!b) return false;
    var i = b.items.indexOf(ref);
    if (i === -1) return false;
    b.items.splice(i, 1);
    return true;
  }

  function moveItem(cfg, boardId, ref, toIndex) {
    var b = boardById(cfg, boardId);
    if (!b) return false;
    var from = b.items.indexOf(ref);
    if (from === -1) return false;
    b.items.splice(from, 1);
    var to = Math.max(0, Math.min(toIndex, b.items.length));
    b.items.splice(to, 0, ref);
    return true;
  }

  /* orderedItems(cfg, cards): resolve the active board into renderable items.
     Card ids that no longer exist are reported as pruned (the caller persists
     the pruned board). Widgets resolve by type. */
  function orderedItems(cfg, cards) {
    var b = boardById(cfg, cfg.active) || (cfg.boards.length ? cfg.boards[0] : null);
    if (!b) return { board: null, items: [], pruned: 0 };
    var byId = Object.create(null);
    (cards || []).forEach(function (c) {
      if (c && c.id != null) byId[String(c.id)] = c;
    });
    var items = [];
    var pruned = 0;
    b.items.forEach(function (it) {
      if (it.indexOf(WIDGET_PREFIX) === 0) {
        var type = it.slice(WIDGET_PREFIX.length);
        if (WIDGETS.indexOf(type) !== -1) items.push({ kind: 'widget', type: type });
        else pruned++;
        return;
      }
      if (byId[it]) { items.push({ kind: 'card', card: byId[it] }); return; }
      pruned++;
    });
    return { board: b, items: items, pruned: pruned };
  }

  /* pruneStale(cfg, cards): drop card refs that no longer exist from every
     board. Only meaningful when the card list is non-empty (an empty list is
     "not loaded yet", not "everything deleted"). Returns the number pruned. */
  function pruneStale(cfg, cards) {
    if (!Array.isArray(cards) || !cards.length) return 0;
    var byId = Object.create(null);
    cards.forEach(function (c) {
      if (c && c.id != null) byId[String(c.id)] = c;
    });
    var n = 0;
    cfg.boards.forEach(function (b) {
      var kept = b.items.filter(function (it) {
        if (it.indexOf(WIDGET_PREFIX) === 0) return true;
        if (byId[it]) return true;
        n++;
        return false;
      });
      b.items = kept;
    });
    return n;
  }

  /* undo/redo: JSON snapshots of the whole config, capped at MAX_UNDO. */
  var undoStack = [];
  var redoStack = [];

  function pushUndo(cfg) {
    undoStack.push(JSON.stringify(cfg));
    if (undoStack.length > MAX_UNDO) undoStack.shift();
    redoStack.length = 0;
  }

  function undo(curCfg) {
    if (!undoStack.length) return null;
    redoStack.push(JSON.stringify(curCfg));
    return JSON.parse(undoStack.pop());
  }

  function redo(curCfg) {
    if (!redoStack.length) return null;
    undoStack.push(JSON.stringify(curCfg));
    return JSON.parse(redoStack.pop());
  }

  /* resetHistory(): clear the module-global undo/redo stacks (used by tests). */
  function resetHistory() {
    undoStack.length = 0;
    redoStack.length = 0;
  }

  function widgetHTML(type) {
    if (type === 'clock') {
      return '<div class="board-widget widget-clock" data-widget="clock">' +
        '<div class="card-icon"><span class="card-glyph" aria-hidden="true">🕒</span></div>' +
        '<div class="card-body">' +
        '<h3 class="card-name" data-clock-time>--:--</h3>' +
        '<p class="card-desc" data-clock-date>&nbsp;</p>' +
        '</div></div>';
    }
    if (type === 'summary') {
      return '<div class="board-widget widget-summary" data-widget="summary">' +
        '<div class="card-icon"><span class="card-glyph" aria-hidden="true">◈</span></div>' +
        '<div class="card-body">' +
        '<h3 class="card-name">Host summary</h3>' +
        '<p class="card-desc" data-summary-text>&nbsp;</p>' +
        '</div></div>';
    }
    return '';
  }

  /* renderBoard(cards, renderCardHTML, cfgOverride): HTML string for the active
     board. Cards render via the caller's renderCardHTML (keeps app.js the
     single source of card markup); widgets render here. DOM-free — testable
     in vm. cfgOverride lets tests pass a config directly (load()/save() are
     inert without localStorage). */
  function renderBoard(cards, renderCardHTML, cfgOverride) {
    var cfg = cfgOverride ? cfgOverride : ensureMigrated(load(), cards);
    if (!cfgOverride) save(cfg);
    var res = orderedItems(cfg, cards);
    if (res.pruned > 0 && Array.isArray(cards) && cards.length) {
      pruneStale(cfg, cards);
      if (!cfgOverride) save(cfg);
    }
    var html = res.items.map(function (it) {
      return it.kind === 'card' ? renderCardHTML(it.card) : widgetHTML(it.type);
    }).join('');
    if (!html) {
      html = '<p class="admin-empty">This board is empty — add services or widgets in Admin → Boards.</p>';
    }
    return html;
  }

  /* ---------- browser layer ---------- */

  var hasDom = (typeof document !== 'undefined');
  var studioPanel = null;
  var widgetTimers = [];

  function rerender() {
    if (hasDom && typeof NS.onAfterRender === 'function') {
      try { NS.onAfterRender(); } catch { /* ignore */ }
    }
  }

  function refreshStudio() {
    if (studioPanel) renderStudio();
  }

  function renderBoardBar() {
    if (!hasDom) return;
    var bar = document.getElementById('board-bar');
    if (!bar) return;
    var cfg = load();
    if (cfg.boards.length < 2) {
      bar.hidden = true;
      bar.innerHTML = '';
      return;
    }
    bar.hidden = false;
    bar.innerHTML = '<span class="board-bar-label">Board</span>' +
      cfg.boards.map(function (b) {
        return '<button class="board-chip' + (b.id === cfg.active ? ' is-active' : '') +
          '" type="button" data-board="' + esc(b.id) + '">' + esc(b.name) + '</button>';
      }).join('');
    bar.querySelectorAll('.board-chip').forEach(function (chip) {
      chip.addEventListener('click', function () {
        switchTo(chip.getAttribute('data-board'));
      });
    });
  }

  function switchTo(id) {
    var cfg = load();
    if (!boardById(cfg, id)) return;
    pushUndo(cfg);
    setActive(cfg, id);
    save(cfg);
    rerender();
    renderBoardBar();
    refreshStudio();
  }

  function startWidgets() {
    if (!hasDom) return;
    widgetTimers.forEach(function (t) { clearInterval(t); });
    widgetTimers = [];
    var grid = document.getElementById('card-grid');
    if (!grid) return;
    var clock = grid.querySelector('[data-widget="clock"]');
    if (clock) {
      var timeEl = clock.querySelector('[data-clock-time]');
      var dateEl = clock.querySelector('[data-clock-date]');
      function tick() {
        var now = new Date();
        if (timeEl) timeEl.textContent = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        if (dateEl) dateEl.textContent = now.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
      }
      tick();
      widgetTimers.push(setInterval(tick, 1000));
    }
    var summary = grid.querySelector('[data-widget="summary"]');
    if (summary) {
      var textEl = summary.querySelector('[data-summary-text]');
      function refresh() {
        var dots = grid.querySelectorAll('.card .card-status');
        var up = 0, down = 0, other = 0;
        dots.forEach(function (d) {
          var cls = d.className || '';
          if (cls.indexOf('is-up') !== -1) up++;
          else if (cls.indexOf('is-down') !== -1 || cls.indexOf('is-unreach') !== -1) down++;
          else other++;
        });
        if (textEl) {
          textEl.textContent = dots.length + ' services · ' + up + ' up · ' + down + ' down' +
            (other ? ' · ' + other + ' unknown' : '');
        }
      }
      refresh();
      widgetTimers.push(setInterval(refresh, 5000));
    }
  }

  /* ---------- layout editor (admin → Boards tab) ---------- */

  function cards() {
    return (typeof NS.getCards === 'function') ? (NS.getCards() || []) : [];
  }

  function cardName(id) {
    var list = cards();
    for (var i = 0; i < list.length; i++) {
      if (String(list[i] && list[i].id) === String(id)) return list[i].name || id;
    }
    return id;
  }

  function mutate(fn, msg) {
    var cfg = load();
    pushUndo(cfg);
    fn(cfg);
    save(cfg);
    rerender();
    renderBoardBar();
    renderStudio();
    if (studioPanel) {
      var statusEl = studioPanel.querySelector('#board-studio-status');
      if (statusEl) statusEl.textContent = msg;
    }
  }

  function renderStudio() {
    if (!studioPanel) return;
    var cfg = load();
    var list = cards();
    var html = '';
    html += '<p class="admin-hint">Create named boards, reorder services and add widgets. ' +
      'Everything is stored locally in this browser and survives reloads.</p>';
    html += '<div class="board-list">';
    cfg.boards.forEach(function (b) {
      html += '<div class="board-row' + (b.id === cfg.active ? ' is-active' : '') + '">' +
        '<span class="board-row-name">' + esc(b.name) + '</span>' +
        (b.id === cfg.active ? '<span class="board-badge">active</span>' : '') +
        '<span class="spacer"></span>' +
        (b.id !== cfg.active ? '<button class="admin-btn ghost sm" type="button" data-use="' + esc(b.id) + '">Use</button>' : '') +
        '<button class="admin-btn ghost sm" type="button" data-rename="' + esc(b.id) + '">Rename</button>' +
        '<button class="admin-btn ghost sm danger" type="button" data-delboard="' + esc(b.id) + '">Delete</button>' +
        '</div>';
    });
    html += '</div>';
    html += '<form class="board-new" id="board-new-form" novalidate>' +
      '<input id="board-new-name" type="text" placeholder="New board name (e.g. Network, Media, Wall)" maxlength="64">' +
      '<button class="admin-btn" type="submit">+ Create board</button></form>';
    var b = boardById(cfg, cfg.active);
    if (b) {
      html += '<h3 class="board-subhead">Items on “' + esc(b.name) + '”</h3>';
      html += '<div class="board-items" id="board-items">';
      b.items.forEach(function (it, i) {
        var isWidget = it.indexOf(WIDGET_PREFIX) === 0;
        var label = isWidget ? 'Widget: ' + it.slice(WIDGET_PREFIX.length) : cardName(it);
        html += '<div class="board-item" draggable="true" data-item="' + esc(it) + '" data-idx="' + i + '">' +
          '<span class="board-drag" aria-hidden="true">⣿</span>' +
          '<span class="board-item-label">' + esc(label) + '</span>' +
          '<span class="board-kind">' + (isWidget ? 'widget' : 'service') + '</span>' +
          '<button class="admin-btn ghost sm" type="button" data-up="' + esc(it) + '" aria-label="Move up">▲</button>' +
          '<button class="admin-btn ghost sm" type="button" data-down="' + esc(it) + '" aria-label="Move down">▼</button>' +
          '<button class="admin-btn ghost sm danger" type="button" data-rm="' + esc(it) + '" aria-label="Remove from board">✕</button>' +
          '</div>';
      });
      if (!b.items.length) {
        html += '<p class="admin-note">This board is empty — add services or widgets below.</p>';
      }
      html += '</div>';
      var onBoard = Object.create(null);
      b.items.forEach(function (it) { onBoard[it] = true; });
      var avail = list.filter(function (c) { return c && c.id != null && !onBoard[String(c.id)]; });
      html += '<div class="board-add">';
      if (avail.length) {
        html += '<select id="board-add-card" aria-label="Service to add">' +
          '<option value="">Add a service…</option>' +
          avail.map(function (c) {
            return '<option value="' + esc(String(c.id)) + '">' + esc(c.name || String(c.id)) + '</option>';
          }).join('') +
          '</select>' +
          '<button class="admin-btn ghost sm" type="button" id="board-add-card-btn">Add</button>';
      }
      WIDGETS.forEach(function (w) {
        if (!onBoard[WIDGET_PREFIX + w]) {
          html += '<button class="admin-btn ghost sm" type="button" data-widget="' + w + '">+ ' + w + '</button>';
        }
      });
      html += '</div>';
    }
    html += '<div class="board-actions">' +
      '<button class="admin-btn ghost sm" type="button" id="board-undo"' + (undoStack.length ? '' : ' disabled') + '>↩ Undo</button>' +
      '<button class="admin-btn ghost sm" type="button" id="board-redo"' + (redoStack.length ? '' : ' disabled') + '>↪ Redo</button>' +
      '<span class="spacer"></span>' +
      '<button class="admin-btn ghost sm" type="button" id="board-export">Export JSON</button>' +
      '<button class="admin-btn ghost sm" type="button" id="board-import">Import JSON</button>' +
      '<input type="file" id="board-import-file" accept=".json,application/json" hidden>' +
      '</div>';
    html += '<p class="admin-note" id="board-studio-status"></p>';
    studioPanel.innerHTML = html;
    wireStudio();
  }

  function wireStudio() {
    if (!studioPanel) return;
    var panel = studioPanel;

    var newForm = panel.querySelector('#board-new-form');
    if (newForm) {
      newForm.addEventListener('submit', function (e) {
        e.preventDefault();
        var inp = panel.querySelector('#board-new-name');
        var name = (inp && inp.value ? inp.value : '').trim();
        if (!name) return;
        mutate(function (c) { createBoard(c, name); }, 'Created board “' + name + '”');
      });
    }
    panel.querySelectorAll('[data-use]').forEach(function (btn) {
      btn.addEventListener('click', function () { switchTo(btn.getAttribute('data-use')); });
    });
    panel.querySelectorAll('[data-rename]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.getAttribute('data-rename');
        var b = boardById(load(), id);
        var name = root.prompt('Board name:', b ? b.name : '');
        if (name && String(name).trim()) {
          mutate(function (c) { renameBoard(c, id, String(name).trim()); }, 'Board renamed');
        }
      });
    });
    panel.querySelectorAll('[data-delboard]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.getAttribute('data-delboard');
        var b = boardById(load(), id);
        if (!root.confirm('Delete board “' + (b ? b.name : id) + '”?')) return;
        mutate(function (c) { deleteBoard(c, id); }, 'Board deleted');
      });
    });
    panel.querySelectorAll('[data-up]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var it = btn.getAttribute('data-up');
        mutate(function (c) {
          var b = boardById(c, c.active);
          if (!b) return;
          var i = b.items.indexOf(it);
          if (i > 0) moveItem(c, c.active, it, i - 1);
        }, 'Moved up');
      });
    });
    panel.querySelectorAll('[data-down]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var it = btn.getAttribute('data-down');
        mutate(function (c) {
          var b = boardById(c, c.active);
          if (!b) return;
          var i = b.items.indexOf(it);
          if (i >= 0 && i < b.items.length - 1) moveItem(c, c.active, it, i + 1);
        }, 'Moved down');
      });
    });
    panel.querySelectorAll('[data-rm]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var it = btn.getAttribute('data-rm');
        mutate(function (c) { removeItem(c, c.active, it); }, 'Removed from board');
      });
    });
    panel.querySelectorAll('[data-widget]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        mutate(function (c) { addItem(c, c.active, WIDGET_PREFIX + btn.getAttribute('data-widget')); }, 'Widget added');
      });
    });
    var addSel = panel.querySelector('#board-add-card');
    var addBtn = panel.querySelector('#board-add-card-btn');
    if (addSel && addBtn) {
      addBtn.addEventListener('click', function () {
        var id = addSel.value;
        if (!id) return;
        mutate(function (c) { addItem(c, c.active, id); }, 'Service added to board');
      });
    }

    /* Drag & drop reorder (plus the ▲▼ buttons for keyboard users). */
    var itemsEl = panel.querySelector('#board-items');
    if (itemsEl) {
      var dragRef = null;
      itemsEl.querySelectorAll('.board-item').forEach(function (row) {
        row.addEventListener('dragstart', function (e) {
          dragRef = row.getAttribute('data-item');
          row.classList.add('is-dragging');
          if (e.dataTransfer) {
            e.dataTransfer.effectAllowed = 'move';
            try { e.dataTransfer.setData('text/plain', dragRef || ''); } catch { /* ignore */ }
          }
        });
        row.addEventListener('dragend', function () { row.classList.remove('is-dragging'); });
        row.addEventListener('dragover', function (e) { e.preventDefault(); row.classList.add('is-over'); });
        row.addEventListener('dragleave', function () { row.classList.remove('is-over'); });
        row.addEventListener('drop', function (e) {
          e.preventDefault();
          row.classList.remove('is-over');
          var ref = dragRef || (e.dataTransfer ? e.dataTransfer.getData('text/plain') : '');
          if (!ref) return;
          var to = parseInt(row.getAttribute('data-idx'), 10);
          mutate(function (c) { moveItem(c, c.active, ref, to); }, 'Reordered');
        });
      });
    }

    var undoBtn = panel.querySelector('#board-undo');
    if (undoBtn) {
      undoBtn.addEventListener('click', function () {
        var prev = undo(load());
        if (!prev) return;
        save(prev);
        rerender();
        renderBoardBar();
        renderStudio();
        var statusEl = panel.querySelector('#board-studio-status');
        if (statusEl) statusEl.textContent = 'Undone';
      });
    }
    var redoBtn = panel.querySelector('#board-redo');
    if (redoBtn) {
      redoBtn.addEventListener('click', function () {
        var next = redo(load());
        if (!next) return;
        save(next);
        rerender();
        renderBoardBar();
        renderStudio();
        var statusEl = panel.querySelector('#board-studio-status');
        if (statusEl) statusEl.textContent = 'Redone';
      });
    }

    var exportBtn = panel.querySelector('#board-export');
    if (exportBtn) {
      exportBtn.addEventListener('click', function () {
        var blob = new Blob([JSON.stringify(load(), null, 2)], { type: 'application/json' });
        var url = root.URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = url;
        a.download = 'nodedeck-boards.json';
        a.click();
        setTimeout(function () { root.URL.revokeObjectURL(url); }, 1000);
        var statusEl = panel.querySelector('#board-studio-status');
        if (statusEl) statusEl.textContent = 'Exported nodedeck-boards.json';
      });
    }
    var importBtn = panel.querySelector('#board-import');
    var importFile = panel.querySelector('#board-import-file');
    if (importBtn && importFile) {
      importBtn.addEventListener('click', function () { importFile.click(); });
      importFile.addEventListener('change', function (e) {
        var file = e.target.files && e.target.files[0];
        e.target.value = '';
        if (!file) return;
        var reader = new FileReader();
        reader.onload = function () {
          var statusEl = panel.querySelector('#board-studio-status');
          try {
            var parsed = JSON.parse(String(reader.result || ''));
            var cfg = migrate(parsed);
            if (!cfg.boards.length) throw new Error('No valid boards found in file');
            pushUndo(load());
            save(cfg);
            rerender();
            renderBoardBar();
            renderStudio();
            if (statusEl) statusEl.textContent = 'Imported ' + cfg.boards.length + ' boards';
          } catch (err) {
            if (statusEl) statusEl.textContent = 'Import failed: ' + (err && err.message ? err.message : err);
          }
        };
        reader.readAsText(file);
      });
    }
  }

  function buildStudio(panel) {
    if (!panel || !hasDom) return;
    studioPanel = panel;
    renderStudio();
  }

  /* ---------- exports ---------- */
  NS.STORE_KEY = STORE_KEY;
  NS.VERSION = VERSION;
  NS.WIDGETS = WIDGETS;
  NS.WIDGET_PREFIX = WIDGET_PREFIX;
  NS.emptyConfig = emptyConfig;
  NS.migrate = migrate;
  NS.load = load;
  NS.save = save;
  NS.reset = reset;
  NS.ensureMigrated = ensureMigrated;
  NS.boardById = boardById;
  NS.createBoard = createBoard;
  NS.renameBoard = renameBoard;
  NS.deleteBoard = deleteBoard;
  NS.setActive = setActive;
  NS.addItem = addItem;
  NS.removeItem = removeItem;
  NS.moveItem = moveItem;
  NS.orderedItems = orderedItems;
  NS.pruneStale = pruneStale;
  NS.pushUndo = pushUndo;
  NS.undo = undo;
  NS.redo = redo;
  NS.resetHistory = resetHistory;
  NS.widgetHTML = widgetHTML;
  NS.renderBoard = renderBoard;
  NS.renderBoardBar = renderBoardBar;
  NS.startWidgets = startWidgets;
  NS.buildStudio = buildStudio;
  NS.getCards = null;      /* set by app.js */
  NS.onAfterRender = null; /* set by app.js */
  NS.attachRemote = attachRemote;
  NS.setRemote = setRemote;
})();
/*!
 * NodeDeckKiosk v1.0.0 — rotating full-screen status board for NodeDeck-style dashboards.
 *
 * Dependency-free vanilla ES6. No build step, no fetch, no modules:
 * include with a plain <script src="kiosk.js"></script> and it works from
 * file:// and https alike. Exposes exactly ONE global: window.NodeDeckKiosk.
 *
 * Input model: an array of { name, status } service objects, e.g.
 *   [{ name: 'API Gateway', status: 'online' }, { name: 'Postgres', status: 'degraded' }]
 *
 * API:
 *   var board = NodeDeckKiosk.create({ services: [...], container: document.body, cycleMs: 4000 });
 *   NodeDeckKiosk.mount(servicesArray, options)   // shorthand
 *   board.update({ name: 'Postgres', status: 'online' })  // live tile refresh + flash + focus
 *   board.setServices(array)   // replace the whole board
 *   board.next() / board.prev() / board.start() / board.stop() / board.destroy()
 *   board.getServices()        // snapshot [{ name, status }, ...]
 *
 * Behaviour:
 *   - Tiles are rendered as a responsive full-screen grid.
 *   - The "current" tile is auto-cycled every cycleMs (wrapped), highlighted,
 *     and jumped to whenever update() touches a service.
 *   - Cycling pauses while the pointer hovers the board; ArrowLeft/ArrowRight
 *     move manually, Space toggles play/pause; clicking a tile focuses it.
 *   - Unknown status strings fall back to a neutral tone but are shown verbatim.
 */
(function (root) {
  'use strict';

  var VERSION = '1.0.0';
  var STYLE_ID = 'ndk-styles';

  /* ------------------------------------------------------------------ *
   *  Status model                                                       *
   * ------------------------------------------------------------------ */

  var STATUS_META = {
    online:      { label: 'Online',      tone: 'ok'   },
    degraded:    { label: 'Degraded',    tone: 'warn' },
    offline:     { label: 'Offline',     tone: 'bad'  },
    maintenance: { label: 'Maintenance', tone: 'info' },
    unknown:     { label: 'Unknown',     tone: 'idle' }
  };

  var STATUS_ORDER = ['online', 'degraded', 'offline', 'maintenance', 'unknown'];

  var TONE_CLASSES = ['ndk-tone-ok', 'ndk-tone-warn', 'ndk-tone-bad', 'ndk-tone-info', 'ndk-tone-idle'];

  var STATUS_ALIASES = {
    up: 'online', ok: 'online', healthy: 'online', good: 'online',
    active: 'online', running: 'online', pass: 'online',
    warn: 'degraded', warning: 'degraded', slow: 'degraded', partial: 'degraded',
    down: 'offline', error: 'offline', fail: 'offline', failed: 'offline',
    critical: 'offline', unreachable: 'offline',
    paused: 'maintenance', standby: 'maintenance', servicing: 'maintenance',
    idle: 'unknown', pending: 'unknown'
  };

  function normalizeStatus(raw) {
    var s = (raw === null || raw === undefined) ? '' : String(raw).trim().toLowerCase();
    if (!s) { return 'unknown'; }
    if (Object.prototype.hasOwnProperty.call(STATUS_META, s)) { return s; }
    if (Object.prototype.hasOwnProperty.call(STATUS_ALIASES, s)) { return STATUS_ALIASES[s]; }
    return 'unknown';
  }

  /* ------------------------------------------------------------------ *
   *  Small helpers                                                      *
   * ------------------------------------------------------------------ */

  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  function timeString(d) {
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }

  function ensureStyles() {
    if (typeof document === 'undefined') { return; }
    if (document.getElementById(STYLE_ID)) { return; }
    var style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = CSS;
    (document.head || document.documentElement).appendChild(style);
  }

  /* ------------------------------------------------------------------ *
   *  Styles (injected once; keeps the artifact self-contained)          *
   * ------------------------------------------------------------------ */

  var CSS = [
    ".ndk-board{position:fixed;top:0;left:0;right:0;bottom:0;display:flex;flex-direction:column;",
    "background:radial-gradient(1200px 800px at 70% -10%,#16233b 0%,#0b0e14 55%) #0b0e14;color:#e8edf5;",
    "font-family:system-ui,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;padding:26px;overflow:hidden;",
    "-webkit-user-select:none;user-select:none;}",
    ".ndk-board *{box-sizing:border-box;}",
    ".ndk-header{display:flex;align-items:baseline;gap:18px;flex-wrap:wrap;margin-bottom:20px;}",
    ".ndk-title{margin:0;font-size:26px;font-weight:700;letter-spacing:2px;text-transform:uppercase;color:#9fc3ff;}",
    ".ndk-summary{flex:1;font-size:15px;color:#8a93a6;}",
    ".ndk-clock{font-size:15px;color:#8a93a6;font-variant-numeric:tabular-nums;}",
    ".ndk-grid{flex:1;display:grid;gap:18px;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));",
    "grid-auto-rows:1fr;min-height:0;}",
    ".ndk-tile{position:relative;display:flex;flex-direction:column;justify-content:center;min-height:130px;",
    "padding:22px 26px;border-radius:16px;background:#121926;border:1px solid #223047;cursor:pointer;",
    "transition:transform .35s ease,box-shadow .35s ease,border-color .35s ease,background .35s ease;}",
    ".ndk-tile--active{transform:scale(1.03);background:#152238;border-color:#4da3ff;",
    "box-shadow:0 0 0 2px rgba(77,163,255,.35),0 16px 44px rgba(0,0,0,.5);z-index:1;}",
    ".ndk-tile__name{font-size:clamp(20px,2.3vw,32px);font-weight:600;line-height:1.15;word-break:break-word;}",
    ".ndk-tile__status{display:flex;align-items:center;gap:10px;margin-top:14px;",
    "font-size:clamp(15px,1.5vw,21px);font-weight:500;}",
    ".ndk-tile__dot{flex:none;width:12px;height:12px;border-radius:50%;background:currentColor;",
    "box-shadow:0 0 10px currentColor;}",
    ".ndk-tile__meta{margin-top:10px;font-size:12.5px;color:#68758c;}",
    ".ndk-tile--flash{animation:ndk-flash 1.1s ease-out;}",
    "@keyframes ndk-flash{0%{box-shadow:0 0 0 8px rgba(255,255,255,.28);}100%{box-shadow:0 0 0 0 rgba(255,255,255,0);}}",
    ".ndk-tone-ok .ndk-tile__status{color:#3ddc84;}",
    ".ndk-tone-warn .ndk-tile__status{color:#ffb347;}",
    ".ndk-tone-bad .ndk-tile__status{color:#ff5d5d;}",
    ".ndk-tone-info .ndk-tile__status{color:#5db4ff;}",
    ".ndk-tone-idle .ndk-tile__status{color:#8a93a6;}",
    ".ndk-empty{align-self:center;margin:auto;font-size:22px;color:#68758c;}",
    "@media (prefers-reduced-motion: reduce){.ndk-tile{transition:none;}.ndk-tile--flash{animation:none;}",
    ".ndk-tile--active{transform:none;}}"
  ].join('\n');

  /* ------------------------------------------------------------------ *
   *  Board                                                              *
   * ------------------------------------------------------------------ */

  class KioskBoard {
    constructor(options) {
      options = options || {};
      this.cycleMs = (typeof options.cycleMs === 'number' && options.cycleMs >= 500)
        ? options.cycleMs : 4000;
      this.host = options.container || document.body;
      if (!this.host) { throw new Error('NodeDeckKiosk: no container to mount into'); }

      this.order = [];        // service keys in insertion order
      this.tiles = {};        // key -> tile record
      this.index = -1;
      this.timer = null;
      this.clockTimer = null;
      this.running = false;
      this.hoverPaused = false;
      this.destroyed = false;

      ensureStyles();

      this.root = document.createElement('section');
      this.root.className = 'ndk-board';
      this.root.setAttribute('aria-label', 'NodeDeck service status board');

      var header = document.createElement('header');
      header.className = 'ndk-header';
      var title = document.createElement('h1');
      title.className = 'ndk-title';
      title.textContent = 'NodeDeck';
      this.summaryEl = document.createElement('div');
      this.summaryEl.className = 'ndk-summary';
      this.clockEl = document.createElement('div');
      this.clockEl.className = 'ndk-clock';
      header.appendChild(title);
      header.appendChild(this.summaryEl);
      header.appendChild(this.clockEl);

      this.grid = document.createElement('div');
      this.grid.className = 'ndk-grid';

      this.empty = document.createElement('p');
      this.empty.className = 'ndk-empty';
      this.empty.textContent = 'No services configured.';
      this.empty.hidden = true;

      this.root.appendChild(header);
      this.root.appendChild(this.grid);
      this.root.appendChild(this.empty);
      this.host.appendChild(this.root);

      var self = this;
      this._tickClock();
      this.clockTimer = setInterval(function () { self._tickClock(); }, 1000);

      this._onKeyDown = this._onKeyDown.bind(this);
      document.addEventListener('keydown', this._onKeyDown);
      this._onMouseEnter = function () { self.hoverPaused = true; };
      this._onMouseLeave = function () { self.hoverPaused = false; };
      this.root.addEventListener('mouseenter', this._onMouseEnter);
      this.root.addEventListener('mouseleave', this._onMouseLeave);
    }

    /* ---- public API ------------------------------------------------ */

    setServices(list) {
      if (this.destroyed) { return this; }
      var arr = Array.isArray(list) ? list : [];
      this.grid.textContent = '';
      this.order = [];
      this.tiles = {};
      this.index = -1;

      var added = 0;
      for (var i = 0; i < arr.length; i++) {
        var svc = arr[i];
        if (!svc || typeof svc !== 'object') { continue; }
        var name = (svc.name === null || svc.name === undefined) ? '' : String(svc.name).trim();
        if (!name) { continue; }
        this._addTile(svc, name);
        added++;
      }

      this.empty.hidden = added > 0;
      this._renderSummary();
      if (added > 0) { this.setActive(0); this.start(); } else { this.stop(); }
      return this;
    }

    /**
     * Live-refresh (or add) one tile. Accepts { name, status }.
     * Returns true when the tile was updated, false on invalid input.
     */
    update(service) {
      if (this.destroyed || !service || typeof service !== 'object') { return false; }
      var name = (service.name === null || service.name === undefined)
        ? '' : String(service.name).trim();
      if (!name) { return false; }
      var key = name.toLowerCase();
      var rec = this.tiles[key] || this._addTile(service, name);
      this._applyStatus(rec, service.status, true);
      this.empty.hidden = true;
      var i = this.order.indexOf(key);
      if (i >= 0) {
        this.setActive(i);
        this._restartTimer(); // don't jump away immediately after a live change
      }
      return true;
    }

    next() { this.setActive(this.index + 1); this._restartTimer(); return this; }
    prev() { this.setActive(this.index - 1); this._restartTimer(); return this; }

    start() {
      if (this.destroyed || this.running) { return this; }
      this.running = true;
      var self = this;
      this.timer = setInterval(function () {
        if (!self.hoverPaused && self.order.length > 1) { self.setActive(self.index + 1); }
      }, this.cycleMs);
      return this;
    }

    stop() {
      if (this.timer) { clearInterval(this.timer); this.timer = null; }
      this.running = false;
      return this;
    }

    getServices() {
      return this.order.map(function (k) {
        var r = this.tiles[k];
        return { name: r.name, status: r.status };
      }, this);
    }

    destroy() {
      if (this.destroyed) { return; }
      this.destroyed = true;
      this.stop();
      if (this.clockTimer) { clearInterval(this.clockTimer); this.clockTimer = null; }
      document.removeEventListener('keydown', this._onKeyDown);
      this.root.removeEventListener('mouseenter', this._onMouseEnter);
      this.root.removeEventListener('mouseleave', this._onMouseLeave);
      if (this.root.parentNode) { this.root.parentNode.removeChild(this.root); }
      this.tiles = {};
      this.order = [];
    }

    /* ---- internals -------------------------------------------------- */

    _addTile(svc, name) {
      var key = name.toLowerCase();
      var rec = this.tiles[key];
      if (!rec) {
        var el = document.createElement('article');
        el.className = 'ndk-tile';

        var nameEl = document.createElement('div');
        nameEl.className = 'ndk-tile__name';

        var statusRow = document.createElement('div');
        statusRow.className = 'ndk-tile__status';
        var dot = document.createElement('span');
        dot.className = 'ndk-tile__dot';
        var label = document.createElement('span');
        label.className = 'ndk-tile__label';
        statusRow.appendChild(dot);
        statusRow.appendChild(label);

        var meta = document.createElement('div');
        meta.className = 'ndk-tile__meta';

        el.appendChild(nameEl);
        el.appendChild(statusRow);
        el.appendChild(meta);
        this.grid.appendChild(el);

        rec = { key: key, el: el, nameEl: nameEl, dot: dot, label: label, meta: meta, name: name, status: 'unknown' };
        this.tiles[key] = rec;
        this.order.push(key);

        var self = this;
        el.addEventListener('click', function () {
          var i = self.order.indexOf(key);
          if (i >= 0) { self.setActive(i); self._restartTimer(); }
        });
      }
      rec.name = name;
      rec.nameEl.textContent = name;
      this._applyStatus(rec, svc.status, false);
      return rec;
    }

    _applyStatus(rec, raw, flash) {
      var status = normalizeStatus(raw);
      var meta = STATUS_META[status];
      rec.status = status;

      rec.el.classList.remove.apply(rec.el.classList, TONE_CLASSES);
      rec.el.classList.add('ndk-tone-' + meta.tone);

      var shown = (raw === null || raw === undefined) ? '' : String(raw).trim();
      rec.label.textContent = shown ? shown : meta.label;
      rec.meta.textContent = 'updated ' + timeString(new Date());

      if (flash) {
        rec.el.classList.remove('ndk-tile--flash');
        void rec.el.offsetWidth; /* restart the CSS animation */
        rec.el.classList.add('ndk-tile--flash');
      }
      this._renderSummary();
    }

    setActive(i) {
      var n = this.order.length;
      if (this.destroyed || n === 0) { return this; }
      var idx = ((i % n) + n) % n;
      if (idx === this.index) { return this; }
      if (this.index >= 0 && this.tiles[this.order[this.index]]) {
        var prevEl = this.tiles[this.order[this.index]].el;
        prevEl.classList.remove('ndk-tile--active');
        prevEl.removeAttribute('aria-current');
      }
      this.index = idx;
      var rec = this.tiles[this.order[idx]];
      rec.el.classList.add('ndk-tile--active');
      rec.el.setAttribute('aria-current', 'true');
      return this;
    }

    _restartTimer() {
      if (this.running) { this.stop(); this.start(); }
    }

    _renderSummary() {
      var counts = {};
      for (var i = 0; i < this.order.length; i++) {
        var st = this.tiles[this.order[i]].status;
        counts[st] = (counts[st] || 0) + 1;
      }
      var parts = [];
      for (var j = 0; j < STATUS_ORDER.length; j++) {
        var s = STATUS_ORDER[j];
        if (counts[s]) { parts.push(counts[s] + ' ' + STATUS_META[s].label.toLowerCase()); }
      }
      var n = this.order.length;
      this.summaryEl.textContent = n + ' service' + (n === 1 ? '' : 's') +
        (parts.length ? '  \u00b7  ' + parts.join('  \u00b7  ') : '');
    }

    _tickClock() {
      if (this.destroyed) { return; }
      var d = new Date();
      var days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
      var months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      this.clockEl.textContent = days[d.getDay()] + ' ' + months[d.getMonth()] + ' ' +
        d.getDate() + '  ' + timeString(d);
    }

    _onKeyDown(e) {
      if (this.destroyed) { return; }
      var t = e.target;
      var focusedInside = t && t !== document.body && this.root.contains ? this.root.contains(t) : false;
      if (t !== document.body && !focusedInside) { return; }
      if (e.key === 'ArrowRight') { e.preventDefault(); this.next(); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); this.prev(); }
      else if (e.key === ' ') { e.preventDefault(); if (this.running) { this.stop(); } else { this.start(); } }
    }
  }

  /* ------------------------------------------------------------------ *
   *  Namespace                                                          *
   * ------------------------------------------------------------------ */

  function create(options) {
    if (Array.isArray(options)) { options = { services: options }; }
    var board = new KioskBoard(options);
    if (options && options.services) { board.setServices(options.services); }
    return board;
  }

  function mount(services, options) {
    var opts = {};
    if (options) {
      for (var k in options) {
        if (Object.prototype.hasOwnProperty.call(options, k)) { opts[k] = options[k]; }
      }
    }
    opts.services = services;
    return create(opts);
  }

  root.NodeDeckKiosk = {
    version: VERSION,
    create: create,
    mount: mount,
    normalizeStatus: normalizeStatus,
    STATUS_META: STATUS_META
  };

}(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this)));
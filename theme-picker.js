/* ============================================================
   NodeDeck // theme-picker.js — full-theme picker (layered on theme.js)
   Dependency-free vanilla ES6, no build step. One namespace:
   globalThis.NodeDeckThemePicker.

   Where theme.js tunes individual colour tokens, this module ships
   five complete looks: a token map (surfaces, accents, radius, type)
   plus an effect personality wired through body[data-theme] /
   body[data-fx] and the rules in style.css. Selection persists to
   localStorage ('nodedeck.preset') and re-applies on every load, so
   the dashboard opens wearing the chosen theme.

   The five themes:
     aurora   — Aurora Glass      frosted dark navy, drifting colour blobs
     brutal   — Neo-Brutalist     cream paper, ink borders, hard shadows
     phosphor — Phosphor Terminal CRT green on black, all mono, scanlines
     paper    — Editorial Paper   ivory, serif headlines, hairline grain
     synth    — Synthwave Neon    indigo night, magenta/cyan grid horizon

  Nothing leaves the browser; effects respect prefers-reduced-motion
  through CSS (animations are gated there, not here).

  A second dimension rides alongside themes: deck LAYOUT presets, persisted under
  their own key ('nodedeck.layout') and applied as data-layout on <html>. The inline
  guard script in index.html applies the saved layout pre-paint (no FOUC); layouts.css
  holds every scoped rule and this module renders the Theme-tab picker row.
  ============================================================ */
(function () {
  'use strict';

  var root = (typeof window !== 'undefined') ? window : globalThis;
  var NS = root.NodeDeckThemePicker = root.NodeDeckThemePicker || {};
  var STORE_KEY = 'nodedeck.preset';

  /* Every token a full theme may override: colours + shape + type.
     Applied as inline custom properties on <html>, mirroring theme.js. */
  var FULL_TOKENS = [
    '--bg', '--bg-2', '--panel', '--panel-solid', '--border', '--border-strong',
    '--cyan', '--cyan-bright', '--violet', '--thread', '--green', '--amber', '--red',
    '--text', '--muted', '--faint',
    '--radius', '--font-display', '--font-ui', '--font-mono'
  ];

  /* The five looks. Order here is the order shown in the admin picker. */
  var THEMES = {
    aurora: {
      name: 'Aurora Glass',
      blurb: 'Frosted panels over slowly drifting colour — the calm Linear/Vercel-style dark.',
      fx: 'aurora drift · hover glow',
      tokens: {
        '--bg': '#060b16', '--bg-2': '#0a1120',
        '--panel': 'rgba(13, 20, 34, 0.72)', '--panel-solid': '#0d1422',
        '--border': 'rgba(148, 180, 255, 0.14)', '--border-strong': 'rgba(148, 180, 255, 0.30)',
        '--cyan': '#67e8f9', '--cyan-bright': '#a5f3fc', '--violet': '#a78bfa',
        '--thread': '#38bdf8', '--green': '#34d399', '--amber': '#fbbf24', '--red': '#fb7185',
        '--text': '#e8eef8', '--muted': '#93a0b4', '--faint': '#5f6b7f',
        '--radius': '20px',
        '--font-display': "'Inter', system-ui, -apple-system, sans-serif",
        '--font-ui': "'Inter', system-ui, -apple-system, sans-serif",
        '--font-mono': "'JetBrains Mono', monospace"
      }
    },
    brutal: {
      name: 'Neo-Brutalist Press',
      blurb: 'Cream paper, 2px ink borders, hard offset shadows. Loud, tactile, zero blur.',
      fx: 'paper grain',
      tokens: {
        '--bg': '#f4efe6', '--bg-2': '#ece5d8',
        '--panel': '#fbf7ef', '--panel-solid': '#fbf7ef',
        '--border': '#171512', '--border-strong': '#171512',
        '--cyan': '#0ea5e9', '--cyan-bright': '#38bdf8', '--violet': '#7c3aed',
        '--thread': '#2563eb', '--green': '#15803d', '--amber': '#b45309', '--red': '#b91c1c',
        '--text': '#171512', '--muted': '#57534a', '--faint': '#8a857a',
        '--radius': '6px',
        '--font-display': "'Inter', system-ui, -apple-system, sans-serif",
        '--font-ui': "'Inter', system-ui, -apple-system, sans-serif",
        '--font-mono': "'JetBrains Mono', monospace"
      }
    },
    phosphor: {
      name: 'Phosphor Terminal',
      blurb: 'CRT green on near-black, everything monospace. Scanlines and soft glow.',
      fx: 'scanlines · flicker · glow',
      tokens: {
        '--bg': '#040805', '--bg-2': '#071009',
        '--panel': '#0a140c', '--panel-solid': '#0a140c',
        '--border': 'rgba(74, 222, 128, 0.18)', '--border-strong': 'rgba(74, 222, 128, 0.38)',
        '--cyan': '#2dd4bf', '--cyan-bright': '#5eead4', '--violet': '#a3e635',
        '--thread': '#4ade80', '--green': '#4ade80', '--amber': '#facc15', '--red': '#f87171',
        '--text': '#c9fdd3', '--muted': '#74c69d', '--faint': '#4d7f63',
        '--radius': '4px',
        '--font-display': "'JetBrains Mono', ui-monospace, monospace",
        '--font-ui': "'JetBrains Mono', ui-monospace, monospace",
        '--font-mono': "'JetBrains Mono', ui-monospace, monospace"
      }
    },
    paper: {
      name: 'Editorial Paper',
      blurb: 'Warm ivory, serif headlines, hairline rules — a quiet reading room for long sessions.',
      fx: 'paper grain',
      tokens: {
        '--bg': '#faf6ed', '--bg-2': '#f3ecdd',
        '--panel': '#fffdf7', '--panel-solid': '#fffdf7',
        '--border': '#e4dbc8', '--border-strong': '#c9bda2',
        '--cyan': '#0f766e', '--cyan-bright': '#14b8a6', '--violet': '#6d28d9',
        '--thread': '#b45309', '--green': '#3f6212', '--amber': '#a16207', '--red': '#b91c1c',
        '--text': '#2a251c', '--muted': '#6b6355', '--faint': '#948b7b',
        '--radius': '12px',
        '--font-display': "Georgia, 'Iowan Old Style', 'Times New Roman', serif",
        '--font-ui': "'Inter', system-ui, -apple-system, sans-serif",
        '--font-mono': "'JetBrains Mono', monospace"
      }
    },
    synth: {
      name: 'Synthwave Neon',
      blurb: 'Indigo night with magenta/cyan neon over a glowing grid horizon. Bold on purpose.',
      fx: 'neon grid · title glow',
      tokens: {
        '--bg': '#0d0221', '--bg-2': '#150b2e',
        '--panel': 'rgba(26, 11, 46, 0.80)', '--panel-solid': '#1a0b2e',
        '--border': 'rgba(255, 78, 205, 0.25)', '--border-strong': 'rgba(34, 211, 238, 0.42)',
        '--cyan': '#22d3ee', '--cyan-bright': '#67e8f9', '--violet': '#a855f7',
        '--thread': '#ff4ecd', '--green': '#4ade80', '--amber': '#fbbf24', '--red': '#fb7185',
        '--text': '#f3e8ff', '--muted': '#b8a6d9', '--faint': '#7c6a9e',
        '--radius': '18px',
        '--font-display': "'Inter', system-ui, -apple-system, sans-serif",
        '--font-ui': "'Inter', system-ui, -apple-system, sans-serif",
        '--font-mono': "'JetBrains Mono', monospace"
      }
    }
  };

  var ORDER = ['aurora', 'brutal', 'phosphor', 'paper', 'synth'];

  /* ---- layout presets — the data-layout dimension ----
     Own store key so theme state stays untouched; reads validate through
     hasOwnProperty like normalizeState (no prototype-pollution keys). */
  var LAYOUT_STORE_KEY = 'nodedeck.layout';

  /* Registry: order here is the order shown in the Theme-tab picker row. */
  var LAYOUTS = {
    default: {
      glyph: '◇', name: 'NodeDeck default',
      blurb: 'The original single-column deck flow — everything exactly as shipped.'
    },
    bento: {
      glyph: '⌗', name: 'Bento Telemetry',
      blurb: 'Asymmetric 12-column widget grid; services become glass telemetry tiles with live metrics.'
    },
    columns: {
      glyph: '☰', name: 'Categorized Columns',
      blurb: 'Kanban columns grouped by host & role — compact rows with live status dots.'
    },
    multipane: {
      glyph: '▦', name: 'Multi-Pane Info Hub',
      blurb: 'Three-pane newspaper split: health left, topology + services centre, feeds right.'
    },
    minimal: {
      glyph: '○', name: 'Minimalist Startpage',
      blurb: 'Zen above the fold — clock, instant search, icon-first tiles with hover detail.'
    },
    terminal: {
      glyph: '>_', name: 'Terminal / TUI',
      blurb: 'Phosphor monospace console — ls-style service table and an interactive CLI prompt bar.'
    }
  };
  var LAYOUT_ORDER = ['default', 'bento', 'columns', 'multipane', 'minimal', 'terminal'];

  function normalizeLayout(raw) {
    if (typeof raw !== 'string') return null;
    return Object.prototype.hasOwnProperty.call(LAYOUTS, raw) ? raw : null;
  }

  function loadLayout() {
    try { return normalizeLayout(localStorage.getItem(LAYOUT_STORE_KEY)); }
    catch { return null; }
  }

  function saveLayout(id) {
    try { localStorage.setItem(LAYOUT_STORE_KEY, id); }
    catch { /* storage unavailable — layout just won't persist */ }
  }

  /* Set data-layout on <html> (cleared for null/'default') and notify listeners
     so renderers can adapt structure. Returns the active layout id. */
  function applyLayout(id) {
    if (typeof document === 'undefined') return 'default';
    var norm = normalizeLayout(id);
    var el = document.documentElement;
    if (norm && norm !== 'default') el.setAttribute('data-layout', norm);
    else el.removeAttribute('data-layout');
    try {
      document.dispatchEvent(new CustomEvent('nodedeck:layout', { detail: { layout: norm || 'default' } }));
    } catch { /* no CustomEvent support — the attribute is already applied */ }
    return norm || 'default';
  }

  NS.LAYOUT_STORE_KEY = LAYOUT_STORE_KEY;
  NS.LAYOUTS = LAYOUTS;
  NS.LAYOUT_ORDER = LAYOUT_ORDER;
  NS.normalizeLayout = normalizeLayout;
  NS.loadLayout = loadLayout;
  NS.saveLayout = saveLayout;
  NS.applyLayout = applyLayout;

  /* Validate a stored selection. Returns {theme, effects} or null when the
     stored value is missing/garbled — callers fall back to NodeDeck default. */
  function normalizeState(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var id = raw.theme;
    if (typeof id !== 'string' || !Object.prototype.hasOwnProperty.call(THEMES, id)) return null;
    return { theme: id, effects: raw.effects !== false };
  }

  function saveState(state) {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); }
    catch { /* storage unavailable — theme just won't persist */ }
  }

  function loadState() {
    try {
      var raw = localStorage.getItem(STORE_KEY);
      if (!raw) return null;
      return normalizeState(JSON.parse(raw));
    } catch { return null; }
  }

  function clearOverrides() {
    var el = document.documentElement;
    /* Only remove tokens THIS module previously set, so theme.js studio
       overrides underneath stay untouched when no preset is active. */
    Object.keys(applied).forEach(function (t) { el.style.removeProperty(t); });
    applied = {};
  }

  /* Tokens currently written inline by the picker (for clean layering
     with theme.js's own colour overrides underneath). */
  var applied = {};

  /* Apply (or clear with null): inline tokens on <html>, data-theme/data-fx
     on <body> for the CSS personality + effect layers, meta theme-color. */
  function apply(state) {
    if (typeof document === 'undefined') return false;
    clearOverrides();
    var body = document.body;
    var norm = normalizeState(state);
    if (norm) {
      var t = THEMES[norm.theme].tokens;
      var el = document.documentElement;
      FULL_TOKENS.forEach(function (k) {
        if (Object.prototype.hasOwnProperty.call(t, k)) {
          el.style.setProperty(k, String(t[k]));
          applied[k] = true;
        }
      });
      body.setAttribute('data-theme', norm.theme);
      body.setAttribute('data-fx', norm.effects ? 'on' : 'off');
      var meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.setAttribute('content', t['--bg']);
    } else {
      if (body) {
        body.removeAttribute('data-theme');
        body.removeAttribute('data-fx');
      }
    }
    return !!norm;
  }

  NS.FULL_TOKENS = FULL_TOKENS;
  NS.THEMES = THEMES;
  NS.ORDER = ORDER;
  NS.normalizeState = normalizeState;
  NS.apply = apply;
  NS.saveState = saveState;
  NS.loadState = loadState;

  /* ---- picker UI ---- */

  function buildPicker(container) {
    if (!container || typeof document === 'undefined') return;
    container.innerHTML = '';

    var current = loadState(); // null => NodeDeck default look
    apply(current);            // restyle the page immediately on load
    var curLayout = loadLayout();

    var note = document.createElement('p');
    note.className = 'theme-picker-note';
    note.textContent = 'Pick one of five complete looks — colours, shapes, type and effects travel together. Saved to this browser only.';
    container.appendChild(note);

    var grid = document.createElement('div');
    grid.className = 'theme-picker-grid';

    function markActive() {
      Array.prototype.slice.call(grid.querySelectorAll('.theme-card')).forEach(function (card) {
        var on = current && card.getAttribute('data-theme-id') === current.theme;
        card.classList.toggle('is-active', !!on);
        card.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
    }

    ORDER.forEach(function (id) {
      var th = THEMES[id];
      var card = document.createElement('button');
      card.type = 'button';
      card.className = 'theme-card';
      card.setAttribute('data-theme-id', id);

      var sw = document.createElement('span');
      sw.className = 'tp-swatches';
      ['--bg', '--thread', '--cyan', '--green'].forEach(function (tok) {
        var dot = document.createElement('i');
        dot.className = 'tp-swatch';
        dot.style.background = th.tokens[tok];
        sw.appendChild(dot);
      });
      card.appendChild(sw);

      var name = document.createElement('span');
      name.className = 'tp-name';
      name.textContent = th.name;
      card.appendChild(name);

      var blurb = document.createElement('span');
      blurb.className = 'tp-blurb';
      blurb.textContent = th.blurb;
      card.appendChild(blurb);

      var fx = document.createElement('span');
      fx.className = 'tp-fx';
      fx.textContent = '✦ ' + th.fx;
      card.appendChild(fx);

      card.addEventListener('click', function () {
        current = { theme: id, effects: current ? current.effects : true };
        apply(current);
        saveState(current);
        markActive();
      });
      grid.appendChild(card);
    });
    container.appendChild(grid);
    markActive();

    var fxRow = document.createElement('div');
    fxRow.className = 'tp-effects-row';
    var toggle = document.createElement('input');
    toggle.type = 'checkbox';
    toggle.id = 'tp-effects-toggle';
    toggle.checked = current ? current.effects : true;
    var lab = document.createElement('label');
    lab.setAttribute('for', 'tp-effects-toggle');
    lab.textContent = 'Effects (drift, grain, scanlines, glow) — automatically quiet under reduced-motion settings';
    fxRow.appendChild(toggle);
    fxRow.appendChild(lab);
    toggle.addEventListener('change', function () {
      if (!current) return; // nothing applied yet — no effects to toggle
      current.effects = toggle.checked;
      apply(current);
      saveState(current);
    });
    container.appendChild(fxRow);

    /* ---- layout presets row (data-layout dimension) ---- */
    var layNote = document.createElement('p');
    layNote.className = 'theme-picker-note';
    layNote.textContent = 'Pick a deck layout — how the services and sections are arranged. Saved to this browser only; "Reset to NodeDeck default" restores the original flow.';
    container.appendChild(layNote);

    var layGrid = document.createElement('div');
    layGrid.className = 'layout-picker-grid';

    function markLayout() {
      Array.prototype.slice.call(layGrid.querySelectorAll('.layout-card')).forEach(function (card) {
        var on = (curLayout || 'default') === card.getAttribute('data-layout-id');
        card.classList.toggle('is-active', !!on);
        card.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
    }

    LAYOUT_ORDER.forEach(function (id) {
      var lp = LAYOUTS[id];
      var card = document.createElement('button');
      card.type = 'button';
      card.className = 'layout-card';
      card.setAttribute('data-layout-id', id);

      var glyph = document.createElement('span');
      glyph.className = 'lp-glyph';
      glyph.textContent = lp.glyph;
      card.appendChild(glyph);

      var name = document.createElement('span');
      name.className = 'lp-name';
      name.textContent = lp.name;
      card.appendChild(name);

      var blurb = document.createElement('span');
      blurb.className = 'lp-blurb';
      blurb.textContent = lp.blurb;
      card.appendChild(blurb);

      card.addEventListener('click', function () {
        curLayout = id;
        saveLayout(id);
        applyLayout(id);
        markLayout();
      });
      layGrid.appendChild(card);
    });
    container.appendChild(layGrid);
    markLayout();

    var resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'admin-btn ghost';
    resetBtn.id = 'tp-reset';
    resetBtn.textContent = 'Reset to NodeDeck default';
    resetBtn.addEventListener('click', function () {
      current = null;
      apply(null);
      curLayout = 'default';
      applyLayout(null); // clears data-layout — original flow restored
      try { localStorage.removeItem(LAYOUT_STORE_KEY); } catch { /* ignore */ }
      markLayout();
      try { localStorage.removeItem(STORE_KEY); } catch { /* ignore */ }
      markActive();
      toggle.checked = true;
    });
    container.appendChild(resetBtn);
  }

  NS.buildPicker = buildPicker;
})();

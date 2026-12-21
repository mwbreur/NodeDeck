/* ============================================================
   NodeDeck // theme.js — theme studio engine (issue #6)
   Dependency-free vanilla ES6, no build step. One namespace on
   globalThis (=== window in the browser): NodeDeckTheme.

   A theme is a set of CSS custom-property overrides applied to
   :root (document.documentElement), layered on top of tokens.css.
   Presets, per-token colour pickers, live preview, save to local
   storage, and JSON export/import. Nothing leaves the browser.
   ============================================================ */
(function () {
  'use strict';

  var root = (typeof window !== 'undefined') ? window : globalThis;
  var NS = root.NodeDeckTheme = root.NodeDeckTheme || {};
  var STORE_KEY = 'nodedeck.theme';

  /* The colour tokens a theme studio exposes (subset of tokens.css). */
  var COLOR_TOKENS = [
    '--bg', '--bg-2', '--panel', '--border', '--text', '--muted',
    '--cyan', '--violet', '--amber', '--green', '--red'
  ];

  /* Named presets: token -> value maps. 'default' clears overrides. */
  var PRESETS = {
    'default': {},
    'midnight': {
      '--bg': '#0b0f1a', '--bg-2': '#0e1420', '--panel': '#121826',
      '--border': '#1e2636', '--text': '#e6edf6', '--muted': '#8b98ab',
      '--cyan': '#38bdf8', '--violet': '#a78bfa', '--amber': '#fbbf24',
      '--green': '#34d399', '--red': '#f87171'
    },
    'high-contrast': {
      '--bg': '#000000', '--bg-2': '#0a0a0a', '--panel': '#111111',
      '--border': '#444444', '--text': '#ffffff', '--muted': '#cccccc',
      '--cyan': '#22d3ee', '--violet': '#c4b5fd', '--amber': '#fde047',
      '--green': '#4ade80', '--red': '#f87171'
    },
    'solarized': {
      '--bg': '#fdf6e3', '--bg-2': '#f4ecd8', '--panel': '#ffffff',
      '--border': '#e0d8c0', '--text': '#3b3a2f', '--muted': '#7a7563',
      '--cyan': '#268bd2', '--violet': '#6c71c4', '--amber': '#b58900',
      '--green': '#859900', '--red': '#dc322f'
    }
  };

  /* Apply a set of overrides to :root; clears any previously applied ones first
     so switching themes/presets never leaves stale inline properties behind. */
  function applyTheme(overrides) {
    var el = document.documentElement;
    COLOR_TOKENS.forEach(function (t) { el.style.removeProperty(t); });
    Object.keys(overrides || {}).forEach(function (t) {
      if (COLOR_TOKENS.indexOf(t) !== -1) el.style.setProperty(t, String(overrides[t]));
    });
  }

  function saveTheme(overrides) {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(overrides || {})); }
    catch { /* storage may be unavailable (private mode) — theme just won't persist */ }
  }

  function loadTheme() {
    try {
      var raw = localStorage.getItem(STORE_KEY);
      if (!raw) return null;
      var obj = JSON.parse(raw);
      return (obj && typeof obj === 'object') ? obj : null;
    } catch { return null; }
  }

  function exportTheme(overrides) {
    return JSON.stringify({ kind: 'nodedeck-theme', tokens: overrides || {} }, null, 2);
  }

  /* Parse + validate an imported theme file; keep only known colour tokens. */
  function importTheme(json) {
    var obj = JSON.parse(json);
    if (!obj || typeof obj !== 'object' || !obj.tokens || typeof obj.tokens !== 'object') {
      throw new Error('Not a NodeDeck theme file');
    }
    var clean = {};
    Object.keys(obj.tokens).forEach(function (t) {
      if (COLOR_TOKENS.indexOf(t) !== -1) clean[t] = obj.tokens[t];
    });
    return clean;
  }

  NS.COLOR_TOKENS = COLOR_TOKENS;
  NS.PRESETS = PRESETS;
  NS.applyTheme = applyTheme;
  NS.saveTheme = saveTheme;
  NS.loadTheme = loadTheme;
  NS.exportTheme = exportTheme;
  NS.importTheme = importTheme;

  /* ---- studio UI ---- */

  function readToken(t, overrides) {
    if (overrides && overrides[t]) return String(overrides[t]);
    var v = '';
    try { v = getComputedStyle(document.documentElement).getPropertyValue(t).trim(); } catch { /* ignore */ }
    return /^#[0-9a-fA-F]{6}$/.test(v) ? v : '#888888';
  }

  function downloadText(filename, text) {
    var blob = new Blob([text], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  /* Build the theme studio into a container: preset row, colour grid, actions. */
  function buildStudio(container) {
    if (!container) return;
    container.innerHTML = '';
    var current = loadTheme() || {};

    function syncPickers() {
      Array.prototype.slice.call(container.querySelectorAll('input[data-token]')).forEach(function (input) {
        input.value = readToken(input.getAttribute('data-token'), current);
      });
    }

    var note = document.createElement('p');
    note.className = 'theme-note';
    note.textContent = 'Pick a preset or tweak colours — changes preview live and save to this browser only.';
    container.appendChild(note);

    var presetRow = document.createElement('div');
    presetRow.className = 'theme-presets';
    Object.keys(PRESETS).forEach(function (name) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'theme-preset';
      b.textContent = name;
      b.addEventListener('click', function () {
        current = JSON.parse(JSON.stringify(PRESETS[name]));
        applyTheme(current);
        syncPickers();
      });
      presetRow.appendChild(b);
    });
    container.appendChild(presetRow);

    var grid = document.createElement('div');
    grid.className = 'theme-grid';
    COLOR_TOKENS.forEach(function (t) {
      var field = document.createElement('div');
      field.className = 'theme-field';
      var lab = document.createElement('span');
      lab.className = 'theme-label';
      lab.textContent = t;
      var input = document.createElement('input');
      input.type = 'color';
      input.setAttribute('data-token', t);
      input.value = readToken(t, current);
      input.addEventListener('input', function () {
        current[t] = input.value;
        applyTheme(current);
      });
      field.appendChild(lab);
      field.appendChild(input);
      grid.appendChild(field);
    });
    container.appendChild(grid);

    var actions = document.createElement('div');
    actions.className = 'theme-actions';

    var saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'admin-btn';
    saveBtn.textContent = 'Save theme';
    saveBtn.addEventListener('click', function () { saveTheme(current); });

    var exportBtn = document.createElement('button');
    exportBtn.type = 'button';
    exportBtn.className = 'admin-btn ghost';
    exportBtn.textContent = 'Export';
    exportBtn.addEventListener('click', function () { downloadText('nodedeck-theme.json', exportTheme(current)); });

    var importInput = document.createElement('input');
    importInput.type = 'file';
    importInput.accept = '.json,application/json';
    importInput.hidden = true; // native picker hidden — the Import button drives it
    importInput.addEventListener('change', function () {
      var f = importInput.files && importInput.files[0];
      if (!f) return;
      var reader = new FileReader();
      reader.onload = function () {
        try {
          current = importTheme(reader.result);
          applyTheme(current);
          syncPickers();
        } catch (err) {
          /* Issue #80: an invalid theme file must say so, not vanish. */
          note.textContent = 'Import failed: ' + err.message;
        }
      };
      reader.onerror = function () { note.textContent = 'Could not read the theme file.'; };
      reader.readAsText(f);
      importInput.value = ''; // allow re-importing the same file again
    });
    var importBtn = document.createElement('button');
    importBtn.type = 'button';
    importBtn.className = 'admin-btn ghost';
    importBtn.textContent = 'Import';
    importBtn.addEventListener('click', function () { importInput.click(); });

    var resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'admin-btn ghost';
    resetBtn.textContent = 'Reset';
    resetBtn.addEventListener('click', function () {
      current = {};
      applyTheme({});
      syncPickers();
      saveTheme({});
    });

    actions.appendChild(saveBtn);
    actions.appendChild(exportBtn);
    actions.appendChild(importBtn);
    actions.appendChild(importInput);
    actions.appendChild(resetBtn);
    container.appendChild(actions);

    syncPickers();
    applyTheme(current); // apply any saved theme so it persists across reloads
  }

  NS.buildStudio = buildStudio;
})();
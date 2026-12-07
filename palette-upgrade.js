/* ============================================================
   NodeDeck // palette-upgrade.js — fuzzy match + recents for the palette.
   Dependency-free, vanilla ES6, no build step. One namespace:
   window.NodeDeckPalette. fuzzy() scores palette items by subsequence
   match (typo-tolerant, word-boundary aware); recents() remembers the
   last commands run so the palette surfaces what you use most.
   ============================================================ */
(function () {
  'use strict';

  var NS = window.NodeDeckPalette = window.NodeDeckPalette || {};
  var REC_KEY = 'nodedeck-pal-recents';
  var MAX_RECENTS = 8;

  function loadRecents() {
    try {
      var raw = localStorage.getItem(REC_KEY);
      var a = raw ? JSON.parse(raw) : [];
      return Array.isArray(a) ? a : [];
    } catch (e) { return []; }
  }
  function saveRecents(a) {
    try { localStorage.setItem(REC_KEY, JSON.stringify(a.slice(0, MAX_RECENTS))); } catch (e) { /* ignore */ }
  }

  /* score(q, text): subsequence match with contiguous + word-start bonuses.
     Returns 0 when q is not a subsequence of text. */
  function score(q, text) {
    var qi = 0, s = 0, streak = 0;
    for (var ti = 0; ti < text.length && qi < q.length; ti++) {
      if (text.charAt(ti) === q.charAt(qi)) {
        qi++; streak++;
        s += 1 + streak;
        if (ti === 0 || text.charAt(ti - 1) === ' ') s += 2;
      } else {
        streak = 0;
      }
    }
    return qi < q.length ? 0 : s;
  }

  /* fuzzy(query, items): items may be strings or objects with
     { searchText | text | t }. Returns matches sorted by score (desc). */
  function fuzzy(query, items) {
    var q = (query || '').toLowerCase().trim();
    if (!q || !Array.isArray(items)) return items ? items.slice() : [];
    var scored = [];
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      var text = (typeof it === 'string' ? it : (it.searchText || it.text || it.t || '')).toLowerCase();
      var s = score(q, text);
      if (s > 0) scored.push({ item: it, score: s });
    }
    scored.sort(function (a, b) { return b.score - a.score; });
    return scored.map(function (x) { return x.item; });
  }

  function recents() {
    return {
      add: function (key) {
        if (!key) return;
        var a = loadRecents().filter(function (k) { return k !== key; });
        a.unshift(key);
        saveRecents(a);
      },
      list: function () { return loadRecents(); }
    };
  }

  NS.fuzzy = fuzzy;
  NS.recents = recents;
})();
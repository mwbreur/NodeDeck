/* layout-guard.js — NodeDeck FOUC guard for the data-layout dimension.
 *
 * Loaded synchronously in <head> BEFORE any stylesheet link so the saved deck
 * layout is on <html> before first paint — no flash of unstyled content on reload.
 * It lives in its own file (not inline) because the server CSP is script-src 'self'.
 * VALID must mirror NodeDeckThemePicker.LAYOUT_ORDER in theme-picker.js;
 * tests/layouts.test.js drift-checks both. Dependency-free, storage-guarded.
 *
 * Also flags the public GitHub Pages demo (data-demo on <html>) so style.css
 * can show the "Demo · links disabled" badge there — and only there, never in
 * a self-hosted deployment.
 */
(function () {
  'use strict';
  var VALID = ['default', 'bento', 'columns', 'multipane', 'minimal', 'terminal'];
  var saved = null;
  try { saved = localStorage.getItem('nodedeck.layout'); } catch { /* private mode */ }
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.dataset.layout = VALID.indexOf(saved) !== -1 ? saved : 'default';
    if (typeof location !== 'undefined' && /\.github\.io$/.test(location.hostname)) {
      document.documentElement.dataset.demo = 'true';
    }
  }
})();

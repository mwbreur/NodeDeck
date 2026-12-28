/* sw.js — NodeDeck service worker.
 * Strategy: network-first for same-origin static assets (always fresh online),
 * cache fallback when offline. Cross-origin requests (GitHub API, service
 * probes) and no-store requests pass through untouched, so live status is
 * never served from a stale cache. Same-origin /api/ GETs are also network-only:
 * they are never written to the cache, so stale dashboard data cannot be replayed. */
'use strict';

var VERSION = 'nd-v18';
var CORE = [
  './',
  './index.html',
  './manifest.webmanifest',
  './layout-guard.js?v=1',
  /* Every asset index.html loads, with its EXACT cache-bust query string:
   * cache keys are full request URLs, so a bare path never matches. */
  './tokens.css?v=1',
  './style.css?v=21',
  './layouts.css?v=13',
  './probe.js?v=2',
  './history.js?v=1',
  './sparkline.js?v=2',
  './favicon.js?v=1',
  './palette-upgrade.js?v=1',
  './kiosk.js?v=1',
  './alerts.js?v=1',
  './reports.js?v=1',
  './theme.js?v=2',
  './theme-picker.js?v=2',
  './notify.js?v=1',
  './boards.js?v=1',
  './integrations.js?v=2',
  './topology-map.js?v=1',
  './rule-editor.js?v=1',
  './rules-panel.js?v=1',
  './metrics-panel.js?v=1',
  './assistant-panel.js?v=3',
  /* Columns preset grouping helpers ship before app.js; cache verbatim so the
   * layout render hook works offline too (P2, SKILL §5). */
  './columns-groups.js?v=1',
  /* Discovery UI ships as lib+panel from index.html; cache both verbatim
   * (issue #68 follow-through) so the admin tab works offline too. */
  './discovery-lib.js?v=1',
  './discovery-panel.js?v=1',
  /* Minimal zen startpage hook (P4) and terminal TUI hook (P5) ride app.js +
   * layouts.css; bumped verbatim with VERSION nd-v9 so old caches purge
   * (SKILL §5). */
  /* TUI pure-ASCII topology renderer rides layouts.css; cached verbatim so
   * the terminal map works offline too. */
  './topology-ascii.js?v=1',
  './app.js?v=38'
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(VERSION).then(function (cache) {
      /* Cache each core file independently; a missing file must not brick install. */
      return Promise.all(CORE.map(function (u) {
        return cache.add(u).catch(function () { /* tolerate a 404 during precache */ });
      }));
    }).then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(
        keys.filter(function (k) { return k !== VERSION; })
          .map(function (k) { return caches.delete(k); })
      );
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (req.method !== 'GET') return;
  if (req.cache === 'no-store') return; /* respect probe no-store */
  var url;
  try { url = new URL(req.url); } catch { return; }
  if (!/^https?:$/.test(url.protocol)) return;     /* skip data:/blob: */
  if (url.origin !== self.location.origin) return; /* don't cache cross-origin (API, probes) */
  if (url.pathname.startsWith('/api/')) return;    /* network-only, honor no-stale-status header */
  event.respondWith(
    fetch(req).then(function (res) {
      if (res && res.ok) {
        var copy = res.clone();
        caches.open(VERSION).then(function (c) { c.put(req, copy); }).catch(function () { /* cache write is best-effort */ });
      }
      return res;
    }).catch(function () {
      return caches.match(req).then(function (hit) {
        return hit || caches.match('./index.html');
      });
    })
  );
});
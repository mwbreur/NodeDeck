/* sw.js — NodeDeck service worker.
 * Strategy: network-first for same-origin static assets (always fresh online),
 * cache fallback when offline. Cross-origin requests (GitHub API, service
 * probes) and no-store requests pass through untouched, so live status is
 * never served from a stale cache. */
'use strict';

var VERSION = 'nd-v2';
var CORE = [
  './',
  './index.html',
  './tokens.css',
  './style.css',
  './app.js',
  './probe.js',
  './history.js',
  './sparkline.js',
  './favicon.js',
  './palette-upgrade.js',
  './kiosk.js',
  './alerts.js',
  './manifest.webmanifest'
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
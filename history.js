/* ============================================================
   NodeDeck // history.js — probe history + sparkline / incident data
   Dependency-free, vanilla ES6, no build step. One namespace:
   window.NodeDeckHistory. Keeps the most recent probe results in
   localStorage so the UI can draw sparklines and spot incidents.
   ============================================================ */
(function () {
  'use strict';

  var NS = window.NodeDeckHistory = window.NodeDeckHistory || {};
  var KEY = 'nodedeck-probe-history';
  var MAX = 300; // cap stored samples so localStorage never balloons

  function load() {
    try {
      var raw = localStorage.getItem(KEY);
      var arr = raw ? JSON.parse(raw) : [];
     return Array.isArray(arr) ? arr : [];
    } catch {
     return [];
    }
  }

  function save(arr) {
    /* Keep a useful window for every service, not just the last 300 probes
       across the entire dashboard. A busy lab must not evict quiet services. */
    var counts = Object.create(null);
    var kept = [];
    for (var i = arr.length - 1; i >= 0; i--) {
      var id = arr[i] && arr[i].id;
      if (!id) continue;
      counts[id] = counts[id] || 0;
      if (counts[id] < MAX) {
        kept.push(arr[i]);
        counts[id]++;
      }
    }
    kept.reverse();
    try {
      localStorage.setItem(KEY, JSON.stringify(kept));
    } catch {
      /* storage full or blocked — degrade silently */
    }
  }

  /* record({ id, state, latencyMs, ts }) — append one probe sample. */
  function record(result) {
    if (!result || !result.id) return;
    var arr = load();
    arr.push({
      id: result.id,
      state: result.state,
      latencyMs: (result.latencyMs == null ? null : result.latencyMs),
      ts: result.ts || Date.now()
    });
    save(arr);
  }

  /* series(id, limit) — last N samples for one id, oldest -> newest (sparkline input). */
  function series(id, limit) {
    return load().filter(function (r) { return r.id === id; }).slice(-(limit || 60));
  }

  /* incidentCount(id) — how many down/unreach samples (a rough instability signal). */
  function incidentCount(id) {
    return load().filter(function (r) {
      return r.id === id && (r.state === 'down' || r.state === 'unreach');
    }).length;
  }

  function clear() {
    try { localStorage.removeItem(KEY); } catch { /* ignore */ }
  }

  NS.record = record;
  NS.series = series;
  NS.incidentCount = incidentCount;
  NS.clear = clear;
})();
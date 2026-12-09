/* ============================================================
   NodeDeck // reports.js — uptime %, incident timeline, export
   Dependency-free vanilla ES6, no build step. One namespace on
   globalThis (=== window in the browser): NodeDeckReports.
   Builds monitoring reports from NodeDeckHistory probe samples.

   IMPORTANT (issue #9): this is BROWSER-OBSERVED reachability only.
   Probing stops when the tab closes and can be blocked by CORS or
   mixed content, so these numbers are NOT 24/7 monitoring. The UI
   must label them as browser-observed; a CORS failure does not prove
   a service is down. Reliable background monitoring needs an optional
   self-hosted agent (future work).

   The computation functions (uptimePercent, incidents, toCSV, toJSON)
   are pure over a samples array so they are unit-testable without a
   browser; the id-based wrappers read from window.NodeDeckHistory.
   ============================================================ */
(function () {
  'use strict';

  var root = (typeof window !== 'undefined') ? window : globalThis;
  var NS = root.NodeDeckReports = root.NodeDeckReports || {};

  var HOUR = 3600000;
  var MAX_SAMPLES = 1000; // history.js caps storage; request generously

  function isBad(state) { return state === 'down' || state === 'unreach'; }
  function isUp(state) { return state === 'up'; }

  /* Pure: uptime percentage (0-100, one decimal) over samples whose ts is
     within the last windowMs. Returns null when there are no samples in the
     window (so the UI can show "no data" instead of a misleading 0%). */
  function uptimePercent(samples, windowMs, now) {
    if (!Array.isArray(samples) || samples.length === 0) return null;
    var cutoff = (now == null ? Date.now() : now) - windowMs;
    var inWindow = samples.filter(function (s) { return s && s.ts >= cutoff; });
    if (inWindow.length === 0) return null;
    var up = 0;
    for (var i = 0; i < inWindow.length; i++) { if (isUp(inWindow[i].state)) up++; }
    return Math.round((up / inWindow.length) * 1000) / 10;
  }

  /* Pure: incident timeline. A contiguous run of down/unreach samples is one
     incident; the first up sample after it is the recovery. 'unknown' is
     neutral (neither extends nor closes). Returns oldest-first:
     [{ start, recovery, durationMs, ongoing, badCount }]. */
  function incidents(samples) {
    if (!Array.isArray(samples)) return [];
    var out = [];
    var open = null;
    for (var i = 0; i < samples.length; i++) {
      var s = samples[i];
      if (!s || !s.ts) continue;
      if (isBad(s.state)) {
        if (!open) open = { start: s.ts, badCount: 0 };
        open.badCount++;
      } else if (isUp(s.state) && open) {
        out.push({
          start: open.start,
          recovery: s.ts,
          durationMs: s.ts - open.start,
          ongoing: false,
          badCount: open.badCount
        });
        open = null;
      }
    }
    if (open) {
      var last = samples[samples.length - 1];
      out.push({
        start: open.start,
        recovery: null,
        durationMs: (last && last.ts ? last.ts : Date.now()) - open.start,
        ongoing: true,
        badCount: open.badCount
      });
    }
    return out;
  }

  /* Pure serializers for export (CSV / JSON). */
  function toCSV(rows) {
    var lines = ['timestamp,iso_time,state,latency_ms'];
    (rows || []).forEach(function (r) {
      if (!r || !r.ts) return;
      lines.push([
        r.ts,
        new Date(r.ts).toISOString(),
        r.state == null ? '' : String(r.state),
        r.latencyMs == null ? '' : r.latencyMs
      ].join(','));
    });
    return lines.join('\n');
  }

  function toJSON(rows) {
    return JSON.stringify({
      source: 'nodedeck-browser-observed',
      exported: new Date().toISOString(),
      sampleCount: (rows || []).length,
      samples: rows || []
    }, null, 2);
  }

  /* ---- id-based wrappers over NodeDeckHistory (browser-observed) ---- */

  function samplesFor(id, windowMs) {
    if (!root.NodeDeckHistory || !id) return [];
    var all = root.NodeDeckHistory.series(id, MAX_SAMPLES);
    if (windowMs == null) return all;
    var cutoff = Date.now() - windowMs;
    return all.filter(function (s) { return s && s.ts >= cutoff; });
  }

  NS.uptimePercent = uptimePercent;
  NS.incidents = incidents;
  NS.toCSV = toCSV;
  NS.toJSON = toJSON;

  /* uptime(id, windowHours) — % up over the last windowHours (default 24). */
  NS.uptime = function (id, windowHours) {
    var wh = windowHours > 0 ? windowHours : 24;
    return uptimePercent(samplesFor(id, null), wh * HOUR);
  };

  /* incidentsFor(id) — full incident timeline for one service. */
  NS.incidentsFor = function (id) {
    return incidents(samplesFor(id, null));
  };

  /* exportCSV / exportJSON(id, windowHours) — serialise recent samples. */
  NS.exportCSV = function (id, windowHours) {
    var wh = windowHours > 0 ? windowHours : 24;
    return toCSV(samplesFor(id, wh * HOUR));
  };
  NS.exportJSON = function (id, windowHours) {
    var wh = windowHours > 0 ? windowHours : 24;
    return toJSON(samplesFor(id, wh * HOUR));
  };
})();
/* ============================================================
   NodeDeck // sparkline.js — inline SVG sparkline from a numeric series.
   Dependency-free, vanilla ES6, no build step. One namespace:
   window.NodeDeckSparkline. Draws a compact latency/status trend so a
   card shows its recent history at a glance (nothing free offers this).
   ============================================================ */
(function () {
  'use strict';

  var NS = window.NodeDeckSparkline = window.NodeDeckSparkline || {};

  /* renderLed(el, values, opts) -> svg element or null.
     1980s LED-meter equalizer (Terminal/TUI preset): one stacked-segment
     column per sample, lit proportionally to its value within the series
     range; classic hardware gradient green (low) -> amber (mid) -> red (top),
     unlit segments faint phosphor. Square rects, crisp edges - no rounding.
     opts: { w, h, cols } (cols caps how many history columns are drawn,
     keeping the newest ones). */
  function renderLed(el, values, opts) {
    if (!el || !Array.isArray(values)) return null;
    opts = opts || {};
    var SEGMENTS = 6;
    var GAP = 1;
    var maxCols = opts.cols || 24;
    var vals = [];
    for (var i = 0; i < values.length; i++) {
      var v = values[i];
      if (typeof v === 'number' && isFinite(v)) vals.push(v);
    }
    if (vals.length < 2) { el.innerHTML = ''; return null; }
    if (vals.length > maxCols) vals = vals.slice(vals.length - maxCols);

    var w = opts.w || 132;
    var h = opts.h || 30;
    var min = Math.min.apply(null, vals);
    var max = Math.max.apply(null, vals);
    var span = (max - min) || 1;
    var n = vals.length;
    var colW = w / n;
    var segH = (h - GAP * (SEGMENTS - 1)) / SEGMENTS;

    var svg = '<svg class="sparkline sparkline-led" viewBox="0 0 ' + w + ' ' + h + '" width="' + w + '" height="' + h + '" preserveAspectRatio="none" aria-hidden="true" shape-rendering="crispEdges">';
    for (var j = 0; j < n; j++) {
      var norm = (vals[j] - min) / span;
      var lit = Math.max(1, Math.round(norm * SEGMENTS));
      var x = (j * colW).toFixed(2);
      var bw = Math.max(1, colW - GAP).toFixed(2);
      for (var s = 0; s < SEGMENTS; s++) {   /* s=0 is the lowest segment */
        var y = h - (s + 1) * segH - s * GAP;
        var fill;
        if (s < lit) {
          fill = s <= 1 ? '#4ade80' : (s <= 3 ? '#fbbf24' : '#f87171');
        } else {
          fill = 'rgba(74, 222, 128, 0.10)';
        }
        svg += '<rect x="' + x + '" y="' + y.toFixed(2) + '" width="' + bw + '" height="' + segH.toFixed(2) + '" fill="' + fill + '"/>';
      }
    }
    svg += '</svg>';
    el.innerHTML = svg;
    return el.querySelector('svg');
  }

  /* render(el, values, opts) -> svg element or null.
     values: array of numbers (oldest -> newest).
     opts: { w, h, stroke, fill, area }. */
  function render(el, values, opts) {
    if (!el || !Array.isArray(values)) return null;
    opts = opts || {};
    var w = opts.w || 132;
    var h = opts.h || 30;
    var stroke = opts.stroke || '#a78bfa';
    var fill = opts.fill || 'rgba(167,139,250,0.16)';
    var area = opts.area !== false;

    var vals = [];
    for (var i = 0; i < values.length; i++) {
      var v = values[i];
      if (typeof v === 'number' && isFinite(v)) vals.push(v);
    }
    if (vals.length < 2) { el.innerHTML = ''; return null; }

    var min = Math.min.apply(null, vals);
    var max = Math.max.apply(null, vals);
    var span = (max - min) || 1;
    var n = vals.length;
    var pad = 3;
    var pts = [];
    for (var j = 0; j < n; j++) {
      var x = (j / (n - 1)) * w;
      var y = pad + (1 - (vals[j] - min) / span) * (h - pad * 2);
      pts.push(x.toFixed(1) + ',' + y.toFixed(1));
    }
    var last = pts[pts.length - 1].split(',');

    var svg = '<svg class="sparkline" viewBox="0 0 ' + w + ' ' + h + '" width="' + w + '" height="' + h + '" preserveAspectRatio="none" aria-hidden="true">';
    if (area) {
      svg += '<polygon points="0,' + h + ' ' + pts.join(' ') + ' ' + w + ',' + h + '" fill="' + fill + '" stroke="none"/>';
    }
    svg += '<polyline points="' + pts.join(' ') + '" fill="none" stroke="' + stroke + '" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/>';
    svg += '<circle cx="' + last[0] + '" cy="' + last[1] + '" r="2.6" fill="' + stroke + '"/>';
    svg += '</svg>';
    el.innerHTML = svg;
    return el.querySelector('svg');
  }

  NS.render = render;
  NS.renderLed = renderLed;
})();
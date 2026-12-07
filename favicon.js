/* ============================================================
   NodeDeck // favicon.js — dynamic favicon reflecting live status.
   Dependency-free, vanilla ES6, no build step. One namespace:
   window.NodeDeckFavicon. Draws a canvas favicon (dark tile + a status
   dot: green when something is up, red when nothing is) and swaps it into
   <link rel="icon">, so the browser tab itself reports fleet health.
   ============================================================ */
(function () {
  'use strict';

  var NS = window.NodeDeckFavicon = window.NodeDeckFavicon || {};
  var canvas = null;
  var link = null;
  var lastKey = '';

  function ensureLink() {
    if (link && link.parentNode) return link;
    link = document.querySelector('link[rel="icon"]');
    if (!link) {
      link = document.createElement('link');
      link.rel = 'icon';
      document.head.appendChild(link);
    }
    return link;
  }

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  /* update(up, total) — up = number of services currently up. */
  function update(up, total) {
    try {
      if (!canvas) {
        canvas = document.createElement('canvas');
        canvas.width = 64;
        canvas.height = 64;
      }
      var ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.clearRect(0, 0, 64, 64);
      ctx.fillStyle = '#05070f';
      roundRect(ctx, 4, 4, 56, 56, 14);
      ctx.fill();
      var color = up > 0 ? '#34d399' : '#f87171';
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(32, 32, 15, 0, Math.PI * 2);
      ctx.fill();
      var dataUrl = canvas.toDataURL('image/png');
      if (dataUrl === lastKey) return; /* cache: skip redundant DOM writes */
      lastKey = dataUrl;
      var l = ensureLink();
      l.type = 'image/png';
      l.href = dataUrl;
    } catch (e) { /* canvas blocked — degrade silently */ }
  }

  NS.update = update;
})();
/* topology-ascii.js — Terminal/TUI preset: pure-ASCII network map.
 *
 * When data-layout="terminal" is active, the animated SVG topology inside
 * .topology-frame is replaced (CSS hides it) by a monospace text grid built
 * from +, - and | characters: bracket node boxes for WAN / pfSense / Juniper
 * EX4200 and the four LAN hosts, with animated arrow pulses travelling the
 * pfSense → switch → hosts tree (> outbound, < inbound). A slab-font ASCII
 * banner lettering "NETWORK / TOPOLOGY" heads the section as aria-hidden
 * decoration; the real h2 stays screen-reader accessible (visually clipped
 * by terminal CSS). The map mirrors the SVG topology data in app.js.
 *
 * EVERY glyph here is plain ASCII (# - | + > < * /). Box-drawing and block
 * glyphs (─ │ ┌ █ ▒ …) carry non-canonical advances in browser monospace
 * fonts (~+0.34% in DejaVu Sans Mono vs letters/spaces), which skews grid
 * columns and makes the connector lines unclean; ASCII advances are exact
 * in every mono font, so corners meet and spines stay straight.
 *
 * Self-contained: runs once on load, listens for 'nodedeck:layout', tears
 * down cleanly when leaving the terminal preset. prefers-reduced-motion gets
 * one static frame with the pulses parked mid-edge — no animation loop. */
(function () {
  'use strict';

  var LAYOUT_EVENT = 'nodedeck:layout';
  var FRAME_MS = 130; /* ~8 fps — deliberate CRT cadence, not silky-smooth */

  /* ---------- slab font: five-row block glyphs, letters joined by one column ---------- */
  var FONT = {
    N: ['#   #', '##  #', '# # #', '#  ##', '#   #'],
    E: ['####', '#   ', '#### ', '#   ', '####'],
    T: ['#####', '  #  ', '  #  ', '  #  ', '  #  '],
    W: ['#   #', '#   #', '# # #', '## ##', '#   #'],
    O: [' ### ', '#   #', '#   #', '#   #', ' ### '],
    R: ['#### ', '#   #', '#### ', '#  # ', '#   #'],
    K: ['#  # ', '# #  ', '##   ', '# #  ', '#  # '],
    Y: ['#   #', ' # # ', '  #  ', '  #  ', '  #  '],
    P: ['#### ', '#   #', '#### ', '#    ', '#    '],
    G: [' ### ', '#    ', '#  ##', '#   #', ' ### '],
    L: ['#    ', '#    ', '#    ', '#    ', '#####']
  };

  function slabWord(word) {
    var glyphs = [];
    for (var i = 0; i < word.length; i++) glyphs.push(FONT[word[i]] || ['     ', '     ', '     ', '     ', '     ']);
    var out = ['', '', '', '', ''];
    glyphs.forEach(function (g) {
      for (var r = 0; r < 5; r++) out[r] += g[r] + ' ';
    });
    return out.join('\n');
  }

  /* ---------- grid builder ---------- */
  var COLS = 96;
  var CX = 47; /* the spine column: WAN → pfSense → switch → bus → hosts */
  var HOST_CX = [13, 35, 57, 79];
  var HOST_W = 21;

  function repeat(ch, n) { var s = ''; for (var i = 0; i < n; i++) s += ch; return s; }

  function makeGrid(rows) {
    var grid = [];
    for (var y = 0; y < rows; y++) grid.push(new Array(COLS).fill(' '));
    return grid;
  }

  function put(grid, x, y, str) {
    if (y < 0 || y >= grid.length) return;
    var row = grid[y];
    for (var i = 0; i < str.length; i++) {
      var cx2 = x + i;
      if (cx2 >= 0 && cx2 < COLS) row[cx2] = str[i];
    }
  }

  function center(str, width) {
    var pad = Math.max(0, width - str.length);
    var left = Math.floor(pad / 2);
    return repeat(' ', left) + str + repeat(' ', pad - left);
  }

  /* Box with top/bottom borders; `notch` draws + at the spine column so a
     connector can leave the bottom edge. Pure ASCII so the frame corners
     land on canonical monospace columns. */
  function box(grid, cx, y, w, lines, notch) {
    var x0 = cx - Math.floor(w / 2);
    put(grid, x0, y, '+' + repeat('-', w - 2) + '+');
    for (var i = 0; i < lines.length; i++) put(grid, x0, y + 1 + i, '|' + center(lines[i], w - 2) + '|');
    var bottom = '+' + repeat('-', w - 2) + '+';
    if (notch && notch >= x0 + 1 && notch <= x0 + w - 2) {
      bottom = bottom.substring(0, notch - x0) + '+' + bottom.substring(notch - x0 + 1);
    }
    put(grid, x0, y + lines.length + 1, bottom);
  }

  function vline(grid, x, y0, y1, ch) { for (var y = y0; y <= y1; y++) put(grid, x, y, ch); }
  function hline(grid, y, x0, x1, ch) { put(grid, x0, y, repeat(ch, x1 - x0 + 1)); }

  /* ---------- topology data (mirrors the SVG map in app.js) ---------- */
  var HOSTS = [
    { name: '[DOCKER HOST]', ip: '192.0.2.2', svc: ['AdGuard Home', 'Haven', 'Portainer', 'UniFi OS', 'Alpine Web', 'Whatsupdocker'], label: 'DNS/Docker' },
    { name: '[TRUENAS]', ip: '192.0.2.5', svc: ['Home Assistant', 'Mattermost', 'Nginx Proxy', 'OpenCloud', 'Uptime Kuma', 'Vaultwarden'], label: 'HTTPS/Apps' },
    { name: '[UNSLOTH]', ip: '192.0.2.8', svc: ['Unsloth Studio'], label: 'LAN/Studio' },
    { name: '[SYNOLOGY]', ip: '192.0.2.9', svc: ['Synology NAS'], label: 'LAN' }
  ];

  var ROWS = 38;

  function buildBase() {
    var grid = makeGrid(ROWS);
    /* outer frame + title chip — lengths computed programmatically so the
       corners always close exactly on column COLS - 1 */
    var chip = '+-[ NETMAP / TRAFFIC MONITOR ]';
    put(grid, 0, 0, chip + repeat('-', COLS - chip.length - 1) + '+');
    for (var y = 1; y < ROWS - 1; y++) { grid[y][0] = '|'; grid[y][COLS - 1] = '|'; }
    put(grid, 0, ROWS - 1, '+' + repeat('-', COLS - 2) + '+');

    /* WAN cloud */
    box(grid, CX, 2, 21, ['WAN / INTERNET'], CX);
    vline(grid, CX, 5, 8, '|');
    put(grid, CX + 2, 6, 'HTTPS');

    /* pfSense */
    box(grid, CX, 9, 29, ['pfSense Firewall', '192.0.2.1 - Router/GW'], CX);
    vline(grid, CX, 12, 15, '|');
    put(grid, CX + 2, 13, 'DHCP/NAT');

    /* Juniper switch */
    box(grid, CX, 16, 35, ['Juniper EX4200', '192.0.2.6 - LAN core'], CX);
    vline(grid, CX, 19, 21, '|');

    /* distribution bus + drops */
    hline(grid, 22, HOST_CX[0], HOST_CX[3], '-');
    grid[22][CX] = '+';
    HOST_CX.forEach(function (hx) { grid[22][hx] = '+'; });

    /* host boxes */
    var top = 24;
    HOSTS.forEach(function (host, i) {
      var lines = [host.name, host.ip];
      host.svc.forEach(function (s) { lines.push('* ' + s); });
      box(grid, HOST_CX[i], top, HOST_W, lines, 0);
      vline(grid, HOST_CX[i], 23, top - 1, '|');
      put(grid, HOST_CX[i] + 2, 23, host.label);
    });

    /* legend line inside the frame */
    put(grid, 2, ROWS - 2, '> outbound   < inbound   - verified link   [ ] node box');
    return grid.map(function (row) { return row.join(''); });
  }

  /* ---------- pulse geometry: Manhattan polylines over the grid ---------- */
  var EDGES = [
    { pts: [{ x: CX, y: 5 }, { x: CX, y: 8 }], count: 4, speed: [0.12, 0.30] },
    { pts: [{ x: CX, y: 12 }, { x: CX, y: 15 }], count: 5, speed: [0.14, 0.32] },
    { pts: [{ x: CX, y: 19 }, { x: CX, y: 22 }, { x: HOST_CX[0], y: 22 }, { x: HOST_CX[0], y: 23 }], count: 4, speed: [0.10, 0.26] },
    { pts: [{ x: CX, y: 19 }, { x: CX, y: 22 }, { x: HOST_CX[1], y: 22 }, { x: HOST_CX[1], y: 23 }], count: 5, speed: [0.10, 0.28] },
    { pts: [{ x: CX, y: 19 }, { x: CX, y: 22 }, { x: HOST_CX[2], y: 22 }, { x: HOST_CX[2], y: 23 }], count: 3, speed: [0.10, 0.24] },
    { pts: [{ x: CX, y: 19 }, { x: CX, y: 22 }, { x: HOST_CX[3], y: 22 }, { x: HOST_CX[3], y: 23 }], count: 3, speed: [0.10, 0.24] }
  ];

  function polylineLength(pts) {
    var len = 0;
    for (var i = 1; i < pts.length; i++) len += Math.abs(pts[i].x - pts[i - 1].x) + Math.abs(pts[i].y - pts[i - 1].y);
    return len;
  }

  function pointAlong(pts, t) {
    var total = polylineLength(pts);
    var target = t * total;
    for (var i = 1; i < pts.length; i++) {
      var dx = pts[i].x - pts[i - 1].x, dy = pts[i].y - pts[i - 1].y;
      var segLen = Math.abs(dx) + Math.abs(dy);
      if (target <= segLen || i === pts.length - 1) {
        var frac = segLen === 0 ? 0 : Math.min(1, target / segLen);
        return { x: pts[i - 1].x + Math.round(dx * frac), y: pts[i - 1].y + Math.round(dy * frac) };
      }
      target -= segLen;
    }
    return pts[0];
  }

  function buildPulses() {
    var pulses = [];
    EDGES.forEach(function (edge, ei) {
      for (var i = 0; i < edge.count; i++) {
        pulses.push({
          edge: ei,
          t: Math.random(),
          speed: edge.speed[0] + Math.random() * (edge.speed[1] - edge.speed[0]),
          dir: i % 2 === 0 ? 1 : -1
        });
      }
    });
    return pulses;
  }

  /* ---------- render ---------- */
  function esc(str) { return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

  function renderFrame(pre, base, pulses) {
    var rows = base.map(function (r) { return r.split(''); });
    pulses.forEach(function (p) {
      var pt = pointAlong(EDGES[p.edge].pts, p.t);
      if (pt.y >= 0 && pt.y < ROWS && pt.x >= 0 && pt.x < COLS) rows[pt.y][pt.x] = p.dir > 0 ? '>' : '<';
    });
    var html = '';
    rows.forEach(function (cells, y) {
      var baseRow = base[y];
      var runClass = null;
      var run = '';
      for (var x = 0; x < COLS; x++) {
        var ch = cells[x];
        var cls = ch !== baseRow[x] ? (ch === '>' ? 'pa-out' : 'pa-back') : null;
        if (cls !== runClass) {
          if (run) html += runClass ? '<span class="' + runClass + '">' + esc(run) + '</span>' : esc(run);
          run = '';
          runClass = cls;
        }
        run += ch;
      }
      if (run) html += runClass ? '<span class="' + runClass + '">' + esc(run) + '</span>' : esc(run);
      html += '\n';
    });
    pre.innerHTML = html;
  }

  function step(pulses, dt) {
    for (var i = 0; i < pulses.length; i++) {
      var p = pulses[i];
      p.t += p.speed * dt * p.dir;
      if (p.t > 1) p.t -= 1;
      if (p.t < 0) p.t += 1;
    }
  }

  /* ---------- hook: build / teardown on layout changes ---------- */
  var timer = null;
  var reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  function isTerminal() {
    return document.documentElement.getAttribute('data-layout') === 'terminal' ||
           document.body.getAttribute('data-layout') === 'terminal';
  }

  function teardown() {
    if (timer !== null) { clearInterval(timer); timer = null; }
    var banner = document.querySelector('.term-topo-banner');
    var map = document.querySelector('.term-topo-map');
    if (banner && banner.parentNode) banner.parentNode.removeChild(banner);
    if (map && map.parentNode) map.parentNode.removeChild(map);
  }

  function sync() {
    if (!isTerminal()) { teardown(); return; }
    var section = document.getElementById('topology');
    var frame = document.querySelector('.topology-frame');
    if (!section || !frame) return;

    /* slab banner above the section head — decorative, aria-hidden */
    var banner = section.querySelector('.term-topo-banner');
    if (!banner) {
      banner = document.createElement('pre');
      banner.className = 'term-topo-banner';
      banner.setAttribute('aria-hidden', 'true');
      banner.textContent = slabWord('NETWORK') + '\n' + slabWord('TOPOLOGY');
      section.insertBefore(banner, section.firstChild);
    }

    /* ASCII map inside the frame, ahead of the (CSS-hidden) SVG */
    var map = frame.querySelector('.term-topo-map');
    if (!map) {
      map = document.createElement('pre');
      map.className = 'term-topo-map';
      map.setAttribute('aria-label', 'Terminal ASCII network map: pfSense routes through the Juniper switch to four LAN hosts; arrow pulses show outbound and inbound traffic.');
      frame.insertBefore(map, frame.firstChild);
    }

    if (timer !== null) return; /* already running */
    var base = buildBase();
    var pulses = buildPulses();
    renderFrame(map, base, pulses);
    if (reduced) {
      /* reduced motion: one static frame, pulses parked mid-edge — no loop */
      pulses.forEach(function (p, i) { p.t = 0.25 + 0.5 * ((i % 4) / 3); });
      renderFrame(map, base, pulses);
      return;
    }
    var last = performance.now();
    timer = setInterval(function () {
      if (document.hidden) return;
      var now = performance.now();
      var dt = Math.min(0.5, (now - last) / 1000);
      last = now;
      step(pulses, dt);
      renderFrame(map, base, pulses);
    }, FRAME_MS);
  }

  document.addEventListener(LAYOUT_EVENT, sync);
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', sync);
  } else {
    sync();
  }

  window.NodeDeckAsciiTopo = { sync: sync, slabWord: slabWord };
})();
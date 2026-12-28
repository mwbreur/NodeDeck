/* ============================================================
   NodeDeck // Homelab Control Plane — app logic
   backdrop · rolling hover · filter + search · live topology
   ============================================================ */
(function () {
  'use strict';

  var reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* ---------- header service count ---------- */
  var countEl = document.getElementById('service-count');
  var gridCards = Array.prototype.slice.call(document.querySelectorAll('#card-grid .card'));
  if (countEl) countEl.textContent = gridCards.length + ' services';
  var heroCount = document.getElementById('hero-service-count');
  if (heroCount) heroCount.textContent = gridCards.length;

  /* ---------- live header status ---------- */
  var statusState = Object.create(null);
  var headerStatusEl = document.querySelector('.header-status');
  function updateServiceCount() {
    var total = gridCards.length;
    var probed = 0, up = 0, down = 0, unreach = 0, pending = false;
    gridCards.forEach(function (card, idx) {
      var s = statusState[cardKey(card, idx)] || 'unknown';
      if (s === 'checking') { pending = true; return; }
      if (s === 'up') { probed++; up++; }
      else if (s === 'down') { probed++; down++; }
      else if (s === 'unreach') { probed++; unreach++; }
      /* 'unknown' = never probed — not counted, so the header never claims "0 up" */
    });
    if (pending || !countEl) return;
    if (probed === 0) {
      countEl.textContent = total + (total === 1 ? ' service' : ' services');
      return;
    }
    countEl.textContent = total + (total === 1 ? ' service' : ' services') +
      ' · ' + up + ' up' +
      (down ? ' · ' + down + ' down' : '') +
      (unreach ? ' · ' + unreach + ' unreachable' : '');
    if (window.NodeDeckFavicon) window.NodeDeckFavicon.update(up);
    if (headerStatusEl) {
      if (up === probed && probed > 0 && !down && !unreach) headerStatusEl.classList.add('is-all-up');
      else headerStatusEl.classList.remove('is-all-up');
    }
  }

  /* ---------- filter pill counts: always derived from the cards, never hardcoded ---------- */
  var hostCounts = {};
  gridCards.forEach(function (card) {
    var h = card.getAttribute('data-host') || 'all';
    hostCounts[h] = (hostCounts[h] || 0) + 1;
  });
  Array.prototype.slice.call(document.querySelectorAll('#filter-pills .pill')).forEach(function (pill) {
    var host = pill.getAttribute('data-filter') || 'all';
    var n = host === 'all' ? gridCards.length : (hostCounts[host] || 0);
    var badge = pill.querySelector('.pill-count');
    if (badge) badge.textContent = n;
  });

  /* ---------- rolling hover (3D tilt toward cursor) ---------- */
  /* ---------- smooth 3D tilt (v4): rAF queue, smooth return, reusable ---------- */
  function attachTilt(rootEl, selector) {
    if (!rootEl) return;
    var cards = rootEl.querySelectorAll(selector);
    Array.prototype.forEach.call(cards, function (card) {
      if (card.dataset.tiltBound) return;
      card.dataset.tiltBound = '1';
      var pending = null, rafId = 0;
      function applyTilt() {
        if (!pending) { rafId = 0; return; }
        var r = card.getBoundingClientRect();
        var px = (pending.x - r.left) / r.width;
        var py = (pending.y - r.top) / r.height;
        var rotY = (px - 0.5) * 16;
        var rotX = (0.5 - py) * 14;
        card.style.transform = 'perspective(900px) rotateX(' + rotX.toFixed(2) + 'deg) rotateY(' + rotY.toFixed(2) + 'deg) translateZ(6px) scale(1.03)';
        card.style.setProperty('--mx', (px * 100).toFixed(1) + '%');
        card.style.setProperty('--my', (py * 100).toFixed(1) + '%');
        pending = null; rafId = 0;
      }
      function onLeave() {
        if (card.classList.contains('is-returning')) return;
        card.classList.add('is-returning');
        card.style.transform = '';
        card.style.setProperty('--mx', '50%');
        card.style.setProperty('--my', '50%');
      }
      function onLeaveEnd(e) { if (e.propertyName === 'transform') card.classList.remove('is-returning'); }
      card.addEventListener('mousemove', function (e) {
        pending = { x: e.clientX, y: e.clientY };
        if (!rafId) rafId = requestAnimationFrame(applyTilt);
      });
      card.addEventListener('mouseover', function () { card.classList.remove('is-returning'); });
      card.addEventListener('mouseleave', onLeave);
      card.addEventListener('transitionend', onLeaveEnd);
    });
  }
  var tiltEnabled = !reduceMotion && window.matchMedia('(pointer: fine)').matches;
  if (tiltEnabled) attachTilt(document.getElementById('card-grid'), '.card');

  /* ---------- GitHub projects: live API pull, offline fallback ---------- */
  function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function safeUrl(u) {
    var s = String(u || '').trim();
    if (!s || s === '#') return '#';
    if (/^https?:\/\//i.test(s)) return s;
    if (/^(\/|\.\.?\/|#)/.test(s)) return s;
    return '#';
  }
  function safeIconUrl(u) {
    var s = String(u || '').trim();
    if (!s) return '';
    if (/^https?:\/\//i.test(s)) return s;
    if (!s.includes('..') && !/^[a-z]+:/i.test(s)) return s;
    return '';
  }
  var GH_USER = 'mwbreur';
  var GH_FALLBACK = [
    { name: 'Limbo', lang: 'C++', desc: 'From-scratch C++20/CUDA inference engine for consumer hardware.', pushed: '2026-12', html_url: 'https://github.com/mwbreur/Limbo' },
    { name: 'Ariadne', lang: 'C++', desc: 'The pure C++ agent harness — context compression and offloading.', pushed: '2026-12', html_url: 'https://github.com/mwbreur/Ariadne' },
    { name: 'cnc-generals-html5', lang: 'JavaScript', desc: 'Command & Conquer: Generals — 3D RTS built with Three.js.', pushed: '2026-12', html_url: 'https://github.com/mwbreur/cnc-generals-html5' },
    { name: 'network-scanner-ui', lang: 'TypeScript', desc: 'Desktop network scanner built with Tauri + React.', pushed: '2026-12', html_url: 'https://github.com/mwbreur/network-scanner-ui' },
    { name: 'ValkyrieSSH', lang: 'Rust', desc: 'Native Rust + Tauri SSH dashboard, terminal, SFTP manager & live NVIDIA GPU telemetry.', pushed: '2026-12', html_url: 'https://github.com/mwbreur/ValkyrieSSH' },
    { name: 'NetPrism', lang: 'JavaScript', desc: 'Interactive cyber/glassmorphic 3D homelab network topology.', pushed: '2026-12', html_url: 'https://github.com/mwbreur/NetPrism' }
  ];
  function renderRepos(repos) {
    var grid = document.getElementById('repo-grid');
    if (!grid) return;
    repos = filterReposByAdmin(repos);
    grid.innerHTML = repos.map(function (r) {
      var stars = r.stargazers_count ? r.stargazers_count + ' star' + (r.stargazers_count > 1 ? 's' : '') : '';
      var meta = [r.pushed && ('updated ' + r.pushed), stars].filter(Boolean);
      /* safeUrl gates the protocol (issue #80): a tampered GitHub response can
         carry javascript:/data: URLs, which esc() alone would happily render. */
      return '<a class="card repo-card" href="' + esc(safeUrl(r.html_url)) + '" target="_blank" rel="noopener" aria-label="' + esc(r.name) + '">' +
        '<div class="repo-head"><h3 class="card-name">' + esc(r.name) + '</h3><span class="repo-lang">' + esc(r.lang || '—') + '</span></div>' +
        '<p class="card-desc">' + esc(r.desc || 'No description.') + '</p>' +
        '<div class="repo-meta">' + meta.map(function (m) { return '<span>' + esc(m) + '</span>'; }).join('') + '</div></a>';
    }).join('');
    if (tiltEnabled) attachTilt(grid, '.card');
  }
  /* Issue #80: surface GitHub API failures instead of silently keeping the
     fallback. Rate-limit 403s are the invisible case the issue calls out. */
  function githubNote(msg) {
    var grid = document.getElementById('repo-grid');
    if (!grid || !grid.parentNode) return;
    var note = document.getElementById('repo-note');
    if (!note) {
      note = document.createElement('p');
      note.id = 'repo-note';
      note.className = 'admin-note is-error';
      grid.parentNode.insertBefore(note, grid);
    }
    note.textContent = msg;
  }
  function loadGitHubProjects() {
    renderRepos(GH_FALLBACK);
    fetch('https://api.github.com/users/mwbreur/repos?sort=pushed&per_page=30', { headers: { Accept: 'application/vnd.github+json' } })
      .then(function (res) {
        if (res.status === 403) { githubNote('GitHub API rate limit reached — showing the built-in project list.'); return null; }
        return res.ok ? res.json() : null;
      })
      .then(function (repos) {
        if (!repos || !Array.isArray(repos) || repos.length === 0) return;
        var recent = repos.filter(function (r) { return r.pushed_at && r.name && r.name !== GH_USER && r.name !== GH_USER + '.github.io'; });
       renderRepos(recent.slice(0, 10).map(function (r) {
         return { name: r.name, lang: (r.language || ''), desc: r.description, pushed: (r.pushed_at || '').slice(0, 7), stargazers_count: r.stargazers_count, html_url: r.html_url };
       }));
      })
      .catch(function () { /* keep the GitHub fallback render */ });
  }
  loadGitHubProjects();

 /* ---------- backdrop: three-depth neon droplets over a faint grid ---------- */
  var canvas = document.getElementById('bg-canvas');
  if (canvas) {
    var ctx = canvas.getContext('2d');
    var W = 0, H = 0, dpr = 1;
    var drops = [];
    var ripples = [];
    var PX = 0, PY = 0, TX = 0, TY = 0;   // parallax: eased pointer offset for

    function resize() {
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      W = window.innerWidth; H = window.innerHeight;
      canvas.width = Math.max(1, Math.floor(W * dpr));
      canvas.height = Math.max(1, Math.floor(H * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    function makeDrop(seedAnywhere, depth) {
      return {
        x: Math.random() * W,
        y: seedAnywhere ? Math.random() * H : -80 - Math.random() * 140,
        speed: (0.4 + Math.random() * 1.1) * (depth ? 1.15 : 0.75),
        len: (depth ? 140 + Math.random() * 120 : 60 + Math.random() * 80),
        w: depth ? (1.4 + Math.random() * 1.6) : (0.7 + Math.random() * 1.0),
        alpha: depth ? (0.22 + Math.random() * 0.2) : (0.12 + Math.random() * 0.2),
        drift: (Math.random() - 0.5) * 0.45 * (depth ? 1.4 : 0.7),
        wobble: Math.random() * Math.PI * 2,
        depth: depth || 0,
        hue: Math.random() < 0.72 ? '34, 211, 238' : '167, 139, 250'
      };
    }

    function initDrops() {
      drops = [];
      var farCount = Math.floor(DROP_COUNT * 0.55);
      for (var i = 0; i < farCount; i++) drops.push(makeDrop(true, 0));
      for (var j = 0; j < DROP_COUNT - farCount; j++) drops.push(makeDrop(true, 1));
    }

    /* ---- Terminal/TUI backdrop mode: ASCII equalizer/flame field ---------
       Phosphor-green block glyphs over a monospace grid; per-column levels
       come from layered traveling sine waves (flame-graph feel) with sparse
       amber crest columns - an homage to 1980s hardware meters. Canvas text
       only, so the CSP/FOUC story is untouched; reduced motion keeps the
       existing draw-frame-once path and gets one static field. */
    function bgAsciiMode() {
      return document.documentElement && document.documentElement.dataset.layout === 'terminal';
    }
    var ASCII_FONT = '13px ui-monospace, Menlo, Consolas, monospace';
    var asciiCharW = 0;
    function drawAsciiFrame(t) {
      ctx.font = ASCII_FONT;
      if (!asciiCharW) asciiCharW = ctx.measureText('M').width || 7.8;
      var rowH = 15;
      var cols = Math.ceil(W / asciiCharW);
      var rows = Math.max(2, Math.ceil(H / rowH));
      ctx.textBaseline = 'top';
      for (var c = 0; c <= cols; c++) {
        var lvl = 0.45
          + 0.26 * Math.sin(c * 0.35 + t * 0.9)
          + 0.17 * Math.sin(c * 0.13 - t * 0.55 + 1.7)
          + 0.09 * Math.sin(c * 0.71 + t * 1.4);
        var height = Math.max(0, Math.min(rows, Math.round(lvl * rows * 0.72)));
        if (height < 1) continue;
        var amber = c % 19 === 0;   /* sparse meter-amber crest columns */
        var body = amber ? 'rgba(251, 191, 36, 0.16)' : 'rgba(74, 222, 128, 0.14)';
        var crest = amber ? 'rgba(251, 191, 36, 0.34)' : 'rgba(74, 222, 128, 0.30)';
        var x = c * asciiCharW;
        for (var r = rows - height; r < rows; r++) {
          ctx.fillStyle = body;
          ctx.fillText('\u2588', x, r * rowH);
        }
        ctx.fillStyle = crest;
        ctx.fillText('\u2580', x, (rows - height) * rowH);
      }
    }

    function drawFrame() {
      ctx.clearRect(0, 0, W, H);
      if (bgAsciiMode()) { drawAsciiFrame(performance.now() * 0.001); return; }
      var floor = H - 14 + Math.sin(performance.now() * 0.0011) * 4;
      var gradFloor = ctx.createLinearGradient(0, floor - 40, 0, H);
      gradFloor.addColorStop(0, 'rgba(167, 139, 250, 0)');
      gradFloor.addColorStop(1, 'rgba(167, 139, 250, 0.055)');
      ctx.fillStyle = gradFloor;
      ctx.fillRect(0, floor - 40, W, H);
      ctx.strokeStyle = 'rgba(167, 139, 250, 0.14)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, floor);
      ctx.quadraticCurveTo(W / 2, floor + 6, W, floor);
      ctx.stroke();
      for (var i = 0; i < ripples.length; i++) {
        var rp = ripples[i];
        rp.r += .9;
        rp.alpha *= .962;
        ctx.strokeStyle = 'rgba(167, 139, 250, ' + rp.alpha.toFixed(3) + ')';
        ctx.lineWidth = 1 + rp.r / 90;
        ctx.beginPath();
        ctx.ellipse(rp.x, rp.y, rp.r, rp.r * .36, 0, 0, Math.PI * 2);
        ctx.stroke();
        if (rp.alpha < .02 || rp.r > 150) ripples.splice(i--, 1);
        if (rp.r <= 8) {
          ctx.fillStyle = 'rgba(167, 139, 250, ' + (rp.alpha * 2.2).toFixed(3) + ')';
          ctx.beginPath();
          ctx.arc(rp.x, rp.y, rp.r + 2.5, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      for (var j = 0; j < drops.length; j++) {
        var d = drops[j];
        var pxShift = d.depth ? PX * 1.6 : PX * .55;
        pxShift = Math.max(-24, Math.min(24, pxShift));
        var dx = d.x + pxShift;
        var grad = ctx.createLinearGradient(0, d.y - d.len, 0, d.y);
        grad.addColorStop(0, 'rgba(' + d.hue + ', 0)');
        grad.addColorStop(0.7, 'rgba(' + d.hue + ', ' + (d.alpha * 0.42).toFixed(3) + ')');
        grad.addColorStop(1, 'rgba(' + d.hue + ', ' + d.alpha.toFixed(3) + ')');
        ctx.strokeStyle = grad;
        ctx.lineWidth = d.w;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(dx, d.y - d.len);
        ctx.lineTo(dx + pxShift * .04, d.y);
        ctx.stroke();
        ctx.fillStyle = 'rgba(' + d.hue + ', ' + Math.min(1, d.alpha + 0.25).toFixed(3) + ')';
        ctx.beginPath();
        ctx.arc(dx, d.y, d.w * (d.depth ? 1.3 : 1.15), 0, Math.PI * 2);
        ctx.fill();
      }
    }

    var bgRafId = 0;
    function step() {
      if (document.hidden) { bgRafId = 0; return; }
      var needW = Math.floor(window.innerWidth * dpr);
      var needH = Math.floor(window.innerHeight * dpr);
      if (canvas.width !== needW || canvas.height !== needH) { resize(); initDrops(); }
      if (!bgAsciiMode()) {
        PX += ((TX - PX) * .06);
        PY += ((TY - PY) * .06);
        var floorBase = H - 14;
        for (var i = 0; i < drops.length; i++) {
          var d = drops[i];
          d.y += d.speed;
          d.wobble += 0.012;
          d.x += Math.sin(d.wobble) * 0.18 + d.drift * 0.2;
          if (d.y - d.len > H || d.x < -40 || d.x > W + 40) {
            drops[i] = makeDrop(false, d.depth);
          } else if (d.depth && d.y > floorBase && Math.random() < 0.4 && !ripples.some(function (r) { return Math.abs(r.x - d.x) < 60; })) {
            ripples.push({ x: d.x, y: floorBase - 2 + Math.random() * 6, r: 0, alpha: .5 });
          }
        }
      }
      drawFrame();
      bgRafId = requestAnimationFrame(step);
    }

    /* W4 touch guard: parallax + hero-scene tilt only on fine pointers (desktop);
       coarse pointers (touch) leave TX/TY at 0 so the backdrop stays static. */
    if (window.matchMedia('(pointer: fine)').matches) {
      window.addEventListener('pointermove', function (e) {
        TX = (e.clientX / Math.max(W, 1) - .5) * 18;
        TY = (e.clientY / Math.max(H, 1) - .5) * 10;
        var sceneEl = window.__heroScene || (window.__heroScene = document.querySelector('.hero-scene'));
        if (sceneEl) sceneEl.style.transform = 'rotateX(' + (-TY / 2.6).toFixed(2) + 'deg) rotateY(' + (TX / 1.8).toFixed(2) + 'deg)';
      }, { passive: true });
    }
    var DROP_COUNT = 62;

    resize(); initDrops();
    window.addEventListener('resize', function () { resize(); initDrops(); if (reduceMotion) drawFrame(); });
    window.addEventListener('orientationchange', function () { resize(); initDrops(); if (reduceMotion) drawFrame(); });
    setTimeout(function () { resize(); initDrops(); if (reduceMotion) drawFrame(); }, 400);
    if (reduceMotion) {
      drawFrame();
    } else {
      bgRafId = requestAnimationFrame(step);
      document.addEventListener('visibilitychange', function () {
        if (!document.hidden && !bgRafId) bgRafId = requestAnimationFrame(step);
      });
    }
    /* Layout swaps repaint the backdrop immediately under reduced motion (no
       RAF loop runs there); the animated path re-reads the mode every frame. */
    document.addEventListener('nodedeck:layout', function () {
      if (reduceMotion) drawFrame();
    });
  }

  /* ---------- filter pills + search ---------- */
  var pills = Array.prototype.slice.call(document.querySelectorAll('#filter-pills .pill'));
  var searchInput = document.getElementById('search-input');
  var currentFilter = 'all';
  var currentQuery = '';

  function applyFilters() {
    gridCards.forEach(function (card) {
      var host = card.getAttribute('data-host') || 'all';
      var name = (card.querySelector('.card-name') || {}).textContent || '';
      var desc = (card.querySelector('.card-desc') || {}).textContent || '';
      var ip = (card.querySelector('.ip-chip') || {}).textContent || '';
      var hostOk = currentFilter === 'all' || host === currentFilter;
      var q = currentQuery.toLowerCase();
      var queryOk = !q || name.toLowerCase().indexOf(q) !== -1 || desc.toLowerCase().indexOf(q) !== -1 || ip.toLowerCase().indexOf(q) !== -1;
      card.classList.toggle('is-hidden', !(hostOk && queryOk));
    });
  }

  pills.forEach(function (pill) {
    pill.addEventListener('click', function () {
      currentFilter = pill.getAttribute('data-filter') || 'all';
      pills.forEach(function (p) { p.classList.toggle('is-active', p === pill); });
      applyFilters();
    });
  });

  if (searchInput) {
    searchInput.addEventListener('input', function () {
      currentQuery = searchInput.value.trim();
      applyFilters();
    });
    // Esc clears the search box
    searchInput.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { searchInput.value = ''; currentQuery = ''; applyFilters(); }
    });
  }

  /* ---------- per-card status dots ---------- */
  assignCardIds();
  gridCards.forEach(function (card, idx) {
    var meta = card.querySelector('.card-meta');
    if (!meta || meta.querySelector('.card-status')) return;
    var dot = document.createElement('span');
    dot.className = 'card-status is-unknown';
    dot.setAttribute('title', 'Status not probed — no reachability data in this client');
    dot.setAttribute('aria-label', 'Status unknown');
    statusState[cardKey(card, idx)] = 'unknown';
    meta.insertBefore(dot, meta.firstChild);
  });
  updateServiceCount();

  /* ---------- live probing (W1): real reachability, honest states ---------- */
  var PROBE_FOCUSED_MS = 60000;   /* re-probe every 60s while the tab is focused */
  var PROBE_HIDDEN_MS = 300000;   /* every 300s while hidden — be gentle on the LAN */
  var PROBE_CONCURRENCY = 6;      /* issue #26: bound simultaneous probes so bursts stay gentle */
  var PROBE_JITTER_FRACTION = 0.2;/* issue #26: ±20% jitter spreads scheduled cycles apart */
  var STALE_AFTER_MS = 600000;    /* issue #26: lastGood older than 10 min gets an honest stale hint */
  var probeTimer = null;
  var streakTracker = (window.NodeDeckProbe && window.NodeDeckProbe.createStreakTracker)
    ? window.NodeDeckProbe.createStreakTracker() : null;
  if (streakTracker) {
    /* Additional exposure for diagnostics/tests — delegates to this app's tracker. */
    window.NodeDeckProbe.streakInfo = function (id) { return streakTracker.info(id); };
  }

  var STATE_LABEL = {
    up: 'Reachable',
    down: 'Down (error response)',
    unreach: 'Unreachable from this browser',
    unknown: 'Not probed',
    checking: 'Checking…'
  };

  function agoText(ts) {
    if (!ts) return '';
    var s = Math.max(0, Math.round((Date.now() - ts) / 1000));
    if (s < 60) return s + 's ago';
    var m = Math.round(s / 60);
    if (m < 60) return m + 'm ago';
    return Math.round(m / 60) + 'h ago';
  }

  function applyDot(card, state, latencyMs, ts) {
    var meta = card.querySelector('.card-meta');
    var dot = meta && meta.querySelector('.card-status');
    if (!dot) return;
    dot.className = 'card-status is-' + (state === 'unreach' ? 'unreach' : state);
    var label = STATE_LABEL[state] || STATE_LABEL.unknown;
    var tip = label;
    if (latencyMs != null) tip += ' · ' + latencyMs + ' ms';
    if (ts) tip += ' · checked ' + agoText(ts);
    dot.setAttribute('title', tip);
    dot.setAttribute('aria-label', label);
    /* Bento telemetry tiles surface sampled metrics (state · latency_ms) from
       the probe engine that feeds the History/Rules sampling. The tile element
       only exists while data-layout="bento" is active, so every other layout
       is untouched. status_code is server-only (SKILL §2): if a server-mode
       enrichment ever sets data-status-code on the card the tile surfaces it —
       client probes never produce one. */
    var tile = card.querySelector('.tile-metric');
    if (tile) {
      var txt = STATE_LABEL[state] || STATE_LABEL.unknown;
      if (latencyMs != null) txt += ' · ' + latencyMs + ' ms';
      var code = card.getAttribute('data-status-code');
      if (code) txt += ' · HTTP ' + code;
      tile.textContent = txt;
      card.setAttribute('data-metric-state', state);
      if (latencyMs != null) card.setAttribute('data-metric-latency', String(latencyMs));
    }
  }

  /* Stable per-service key for probe history (issue #12): data-svc is set by
     assignCardIds() and survives card reorder/add/remove; fall back to index. */
  function cardKey(card, idx) {
    return card.getAttribute('data-svc') || ('card-' + idx);
  }

  /* Issue #26: preserve the last known good result with an explicit stale hint.
     When the current state is not 'up' and lastGood is older than
     STALE_AFTER_MS, append an honest age note to the dot title/aria-label —
     never fake green, never remove the existing dot behaviour. */
  function markStaleHint(card, id, state) {
    if (state === 'up' || !streakTracker) return;
    var info = streakTracker.info(id);
    if (!info || !info.lastGood) return;
    if (Date.now() - info.lastGood.ts <= STALE_AFTER_MS) return;
    var meta = card.querySelector('.card-meta');
    var dot = meta && meta.querySelector('.card-status');
    if (!dot) return;
    var hint = 'last confirmed up ' + agoText(info.lastGood.ts);
    var title = dot.getAttribute('title') || '';
    if (title.indexOf(hint) === -1) dot.setAttribute('title', title ? title + ' · ' + hint : hint);
    var aria = dot.getAttribute('aria-label') || '';
    if (aria.indexOf(hint) === -1) dot.setAttribute('aria-label', aria ? aria + ' — ' + hint : hint);
  }

  function probeCard(card, idx) {
    if (!window.NodeDeckProbe || typeof window.NodeDeckProbe.probeOne !== 'function') return Promise.resolve();
    var id = cardKey(card, idx);
    var url = card.getAttribute('href') || '';
    var meta = card.querySelector('.card-meta');
    var dot = meta && meta.querySelector('.card-status');
    if (dot) { dot.className = 'card-status is-checking'; dot.setAttribute('aria-label', 'Checking…'); }
    statusState[id] = 'checking';
    var t = parseInt(card.getAttribute('data-timeout'), 10);
    return new Promise(function (resolve) {
      window.NodeDeckProbe.probeOne({ id: id, url: url, timeout: (t > 0 ? t : undefined) }, function (res) {
        statusState[id] = res.state;
        applyDot(card, res.state, res.latencyMs, res.ts);
        if (isMultipaneLayout()) {
          multipaneProbeMap[id] = { state: res.state, latencyMs: res.latencyMs };
          refreshLaunchList(); /* keep the left-pane launch list sorted by live latency */
        }
        if (streakTracker) streakTracker.record(id, res.state, res.ts, res.latencyMs);
        markStaleHint(card, id, res.state);
        if (window.NodeDeckHistory) window.NodeDeckHistory.record(res);
        drawCardSparkline(card, idx);
        updateServiceCount();
        var kioskName = ((card.querySelector('.card-name') || {}).textContent || '').trim();
        syncKiosk(kioskName, kioskStatusFor(res.state));
        if (window.NodeDeckAlerts) window.NodeDeckAlerts.check(kioskName, res.state);
        if (window.NodeDeckNotify) window.NodeDeckNotify.onStatusChange(id, kioskName, res.state, res.latencyMs);
        resolve();
      });
    });
  }

  function probeAll() {
    if (!window.NodeDeckProbe || typeof window.NodeDeckProbe.runPool !== 'function') {
      gridCards.forEach(function (card, idx) { probeCard(card, idx); });
      return Promise.resolve();
    }
    /* Issue #26: bounded concurrency instead of firing every card at once,
       plus cycle timing fed into probe metrics for diagnosing slow cycles. */
    var t0 = Date.now();
    var jobs = gridCards.map(function (card, idx) { return { card: card, idx: idx }; });
    return window.NodeDeckProbe.runPool(jobs, function (job) { return probeCard(job.card, job.idx); }, PROBE_CONCURRENCY)
      .then(function () {
        if (window.NodeDeckProbe.noteCycle) window.NodeDeckProbe.noteCycle(Date.now() - t0);
      });
  }

  function drawCardSparkline(card, idx) {
    if (!window.NodeDeckSparkline || !window.NodeDeckHistory || !card) return;
    var holder = card.querySelector('.card-spark');
    if (!holder) {
      holder = document.createElement('div');
      holder.className = 'card-spark';
      holder.setAttribute('aria-hidden', 'true');
      var body = card.querySelector('.card-body');
      if (body) body.appendChild(holder); else card.appendChild(holder);
    }
    var series = window.NodeDeckHistory.series(cardKey(card, idx), 40);
    var vals = [];
    for (var i = 0; i < series.length; i++) {
      if (series[i].latencyMs != null) vals.push(series[i].latencyMs);
    }
    var lastState = series.length ? series[series.length - 1].state : 'unknown';
    var stroke = lastState === 'up' ? '#34d399' : (lastState === 'down' ? '#f87171' : '#a78bfa');
    /* Terminal/TUI preset draws the uptime/latency trend as a 1980s LED-segment
       equalizer instead of the polyline sparkline; other layouts unchanged. */
    if (document.documentElement.dataset.layout === 'terminal' && window.NodeDeckSparkline.renderLed) {
      window.NodeDeckSparkline.renderLed(holder, vals, { stroke: stroke });
    } else {
      window.NodeDeckSparkline.render(holder, vals, { stroke: stroke });
    }
  }
  function scheduleProbe() {
    if (probeTimer) { clearTimeout(probeTimer); probeTimer = null; }
    if (!window.NodeDeckProbe) return;
    var base = document.hidden ? PROBE_HIDDEN_MS : PROBE_FOCUSED_MS;
    var jitter = window.NodeDeckProbe.boundedJitter ? window.NodeDeckProbe.boundedJitter(base, PROBE_JITTER_FRACTION) : 0;
    /* Issue #26: self-rescheduling timeout with bounded jitter — cycles drift
       apart instead of synchronizing into request bursts. */
    probeTimer = setTimeout(function () { probeAll(); scheduleProbe(); }, Math.max(1000, base + jitter));
  }

  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) probeAll();
    scheduleProbe();
  });

  /* Issue #26: clean shutdown — cancel the pending cycle and abort/drain
     in-flight probes when the page goes away. Idempotent inside probe.js. */
  window.addEventListener('pagehide', function () {
    if (probeTimer) { clearTimeout(probeTimer); probeTimer = null; }
    if (window.NodeDeckProbe && window.NodeDeckProbe.shutdown) window.NodeDeckProbe.shutdown();
  });

  assignCardIds();
  probeAll();
  scheduleProbe();

  /* ---------- one-click copy buttons (curl commands) ---------- */
  Array.prototype.slice.call(document.querySelectorAll('.copy-btn')).forEach(function (btn) {
    btn.addEventListener('click', function () {
      var text = btn.getAttribute('data-copy') || '';
      var label = btn.querySelector('.copy-btn-label');
      function done() {
        btn.classList.add('is-copied');
        if (label) label.textContent = '✓ copied';
        setTimeout(function () {
          btn.classList.remove('is-copied');
          if (label) label.textContent = 'Copy curl';
        }, 1800);
      }
      function fallback() {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed'; ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        try { document.execCommand('copy'); done(); } catch { /* ignore */ }
        document.body.removeChild(ta);
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done, fallback);
      } else { fallback(); }
    });
  });

  /* ---------- W2: quick actions (digest, refresh-all) + deep links (#svc-<id>) ---------- */
  function slugify(s) {
    return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'svc';
  }
  function assignCardIds() {
    var used = Object.create(null);
    gridCards.forEach(function (card) {
      var name = ((card.querySelector('.card-name') || {}).textContent || '').trim();
      var base = slugify(name);
      var slug = base, n = 2;
      while (used[slug]) { slug = base + '-' + n; n++; }
      used[slug] = true;
      card.id = 'svc-' + slug;
      card.setAttribute('data-svc', slug);
    });
  }
  assignCardIds();

  function pulseCard(card) {
    card.classList.add('is-pulse');
    setTimeout(function () { card.classList.remove('is-pulse'); }, 2400);
  }
  function goToSvc(hash) {
    var el = document.getElementById(String(hash).replace(/^#/, ''));
    if (!el) return false;
    el.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'center' });
    pulseCard(el);
    return true;
  }
  function handleHash() {
    if (/^#svc-/.test(location.hash)) goToSvc(location.hash);
  }
  window.addEventListener('hashchange', handleHash);

  function copyText(text, btn, original, copied) {
    function done() {
      if (btn) {
        btn.classList.add('is-copied');
        var l = btn.querySelector('.qa-label');
        if (l) l.textContent = copied;
      }
      setTimeout(function () {
        if (btn) {
          btn.classList.remove('is-copied');
          var l = btn.querySelector('.qa-label');
          if (l) l.textContent = original;
        }
      }, 1800);
    }
    function fallback() {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); done(); } catch { /* ignore */ }
      document.body.removeChild(ta);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, fallback);
    } else { fallback(); }
  }

  function buildDigest() {
    var up = 0, down = 0, unreach = 0, unknown = 0;
    var lines = [];
    gridCards.forEach(function (card, idx) {
      var name = ((card.querySelector('.card-name') || {}).textContent || '').trim() || 'service';
      var ip = ((card.querySelector('.ip-chip') || {}).textContent || '').trim();
      var dot = card.querySelector('.card-status');
      var state = statusState[cardKey(card, idx)] || 'unknown';
      if (state === 'up') up++;
      else if (state === 'down') down++;
      else if (state === 'unreach') unreach++;
      else unknown++;
      var detail = (dot && dot.getAttribute('title')) ? dot.getAttribute('title') : (STATE_LABEL[state] || state);
      lines.push(name + (ip ? ' · ' + ip : '') + ' — ' + detail);
    });
    var head = 'NodeDeck status — ' + gridCards.length + ' services · ' + up + ' up' +
      (down ? ' · ' + down + ' down' : '') +
      (unreach ? ' · ' + unreach + ' unreachable' : '') +
      (unknown ? ' · ' + unknown + ' unprobed' : '');
    return head + '\n' + lines.join('\n');
  }

  var refreshBtn = document.getElementById('refresh-all');
  if (refreshBtn) refreshBtn.addEventListener('click', function () {
    probeAll();
    refreshBtn.classList.add('is-busy');
    setTimeout(function () { refreshBtn.classList.remove('is-busy'); }, 1500);
  });

  var digestBtn = document.getElementById('copy-digest');
  if (digestBtn) digestBtn.addEventListener('click', function () {
    copyText(buildDigest(), digestBtn, 'Digest', '✓ copied');
  });

  /* ---------- live header clock ---------- */
  (function () {
    var clock = document.getElementById('hdr-clock');
    if (!clock) return;
    function pad(n) { return n < 10 ? '0' + n : String(n); }
    function tick() {
      var now = new Date();
      clock.innerHTML = pad(now.getHours()) + '<span class="clock-colon">:</span>' +
                        pad(now.getMinutes()) + '<span class="clock-colon">:</span>' +
                        pad(now.getSeconds());
    }
    tick();
    setInterval(tick, 1000);
  })();

  /* ---------- scroll-reveal animations (must run even if the topology SVG is absent) ---------- */
  if (!reduceMotion && 'IntersectionObserver' in window) {
    var revealElements = document.querySelectorAll('.reveal');
    var observer = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (entry.isIntersecting) {
          entry.target.classList.add('is-visible');
          observer.unobserve(entry.target);
        }
      });
    }, { threshold: 0.1, rootMargin: '0px 0px -50px 0px' });
    revealElements.forEach(function (el) { observer.observe(el); });
  } else {
    var revealList = document.querySelectorAll('.reveal');
    revealList.forEach(function (el) { el.classList.add('is-visible'); });
  }

  /* ---------- live network topology ---------- */
  var svg = document.getElementById('topology-svg');
  if (svg) {
    var NS = 'http://www.w3.org/2000/svg';
    var nodesLayer = document.getElementById('nodes-layer');
    var particlesLayer = document.getElementById('particles-layer');

    function el(tag, attrs, parent) {
      var node = document.createElementNS(NS, tag);
      for (var k in attrs) node.setAttribute(k, attrs[k]);
      if (parent) parent.appendChild(node);
      return node;
    }

    function text(x, y, str, cls, anchor, size) {
      var t = el('text', { x: x, y: y, 'text-anchor': anchor || 'middle', 'class': cls }, nodesLayer);
      if (size) t.setAttribute('font-size', size);
      t.textContent = str;
      return t;
    }

    function iconImg(cx, cy, size, src) {
      return el('image', { x: cx - size / 2, y: cy - size / 2, width: size, height: size, href: src, 'preserveAspectRatio': 'xMidYMid meet' }, nodesLayer);
    }

    function drawNode(cx, topY, w, h, icon, name, sub, accent) {
      var g = el('g', { 'class': 'topo-node' }, nodesLayer);
      el('rect', { x: cx - w / 2, y: topY, width: w, height: h, rx: 14, 'class': 'topo-node-rect' + (accent ? ' topo-wan-rect' : '') }, g);
      iconImg(cx - w / 2 + 24, topY + h / 2, 22, icon);
      text(cx + 12, topY + h / 2 - 4, name, 'topo-name', 'middle', 13);
      text(cx + 12, topY + h / 2 + 13, sub, 'topo-ip', 'middle', 10);
    }

    /* WAN cloud */
    (function () {
      var g = el('g', { 'class': 'topo-node topo-wan' }, nodesLayer);
      el('rect', { x: 480, y: 22, width: 240, height: 44, rx: 22, 'class': 'topo-node-rect topo-wan-rect' }, g);
      iconImg(512, 44, 20, 'icons/globe.svg');
      var t = el('text', { x: 616, y: 49, 'text-anchor': 'middle', 'class': 'topo-name', 'font-size': 13 }, g);
      t.textContent = 'WAN / INTERNET';
    })();

    


      /* pfSense */
    drawNode(600, 118, 250, 58, 'icons/pfsense.svg', 'pfSense Firewall', '192.0.2.1 · Router / Gateway', true);

    /* Switch */
    drawNode(600, 246, 300, 66, 'icons/juniper.svg', 'Juniper EX4200', 'switch.nodedeck.test · 192.0.2.6 · LAN core', false);

    /* Hosts */
    var hosts = [
      { x: 165, name: 'Ubuntu Server 26.04', ip: '192.0.2.2 · Docker host', icon: 'icons/docker.svg', services: ['AdGuard Home', 'Haven', 'Portainer', 'UniFi OS Console', 'Alpine WebServer', 'Whatsupdocker'] },
      { x: 455, name: 'TrueNAS',   ip: '192.0.2.5 · NAS + apps', icon: 'icons/truenas.svg', services: ['Home Assistant', 'Mattermost', 'Nginx Proxy Manager', 'OpenCloud', 'Uptime Kuma', 'Vaultwarden'] },
      { x: 745, name: 'Ubuntu Server 26.04', ip: '192.0.2.8 · Unsloth Studio', icon: 'icons/unsloth.svg', services: ['Unsloth Studio'] },
      { x: 1035, name: 'Synology',   ip: '192.0.2.9', icon: 'icons/synology.svg', services: ['Synology NAS'] }
    ];

    var HOST_TOP = 400;
    hosts.forEach(function (host) {
      var chipH = 19, gap = 5, headH = 44, subH = 26;
      var lines = host.services.length;
      var h = headH + lines * (chipH + gap) + subH + 14;
      var g = el('g', { 'class': 'topo-node' }, nodesLayer);
      el('rect', { x: host.x - 125, y: HOST_TOP, width: 250, height: h, rx: 14, 'class': 'topo-node-rect' }, g);
      iconImg(host.x - 101, HOST_TOP + 27, 22, host.icon);
      text(host.x + 10, HOST_TOP + 26, host.name, 'topo-name', 'middle', 13);
      text(host.x, HOST_TOP + 42, host.ip, 'topo-ip', 'middle', 10);
      var y = HOST_TOP + headH + 8;
      host.services.forEach(function (svc) {
        el('circle', { cx: host.x - 105, cy: y + chipH / 2 - 1, r: 2.4, 'class': 'topo-dot' }, g);
        var t = text(host.x - 96, y + chipH - 5, svc, 'topo-svc', 'start', 10.5);
        t.setAttribute('x', host.x - 96);
        y += chipH + gap;
      });
    });

    /* edge labels at each path midpoint */
    var edgeLabels = [
      { id: 'edge-wan',   text: 'WAN · HTTPS', off: 0 },
      { id: 'edge-pf-sw', text: 'DHCP · NAT', off: 0 },
      { id: 'edge-h0',    text: 'DNS · Docker', off: -8 },
      { id: 'edge-h1',    text: 'HTTPS · Apps', off: -8 },
      { id: 'edge-h2',    text: 'LAN · Unsloth', off: -8 },
      { id: 'edge-h3',    text: 'LAN', off: -8 }
    ];
    edgeLabels.forEach(function (lbl) {
      var path = document.getElementById(lbl.id);
      if (!path) return;
      var len = path.getTotalLength();
      var pt = path.getPointAtLength(len / 2);
      var t = el('text', { x: pt.x, y: pt.y + lbl.off, 'text-anchor': 'middle', 'class': 'topo-edge-label' }, nodesLayer);
      t.textContent = lbl.text;
    });

    /* traffic particles along the edges (bidirectional) */
    var edgeDefs = [
      { id: 'edge-wan',  count: 4, speed: [0.10, 0.22], dirs: [1, -1] },
      { id: 'edge-pf-sw', count: 5, speed: [0.12, 0.26], dirs: [1, -1] },
      { id: 'edge-h0',   count: 4, speed: [0.10, 0.24], dirs: [1, -1] },
      { id: 'edge-h1',   count: 5, speed: [0.10, 0.26], dirs: [1, -1] },
      { id: 'edge-h2',   count: 3, speed: [0.10, 0.24], dirs: [1, -1] },
      { id: 'edge-h3',   count: 3, speed: [0.10, 0.24], dirs: [1, -1] }
    ];

    var particles = [];
    edgeDefs.forEach(function (def) {
      var path = document.getElementById(def.id);
      if (!path) return;
      var len = path.getTotalLength();
      for (var i = 0; i < def.count; i++) {
        var dir = def.dirs[i % def.dirs.length];
        var outer = el('circle', { r: 5.5, 'class': 'topo-particle-outer ' + (dir > 0 ? 'topo-particle-out' : 'topo-particle-back') }, particlesLayer);
        var inner = el('circle', { r: 2.4, 'class': 'topo-particle-inner ' + (dir > 0 ? 'topo-particle-out' : 'topo-particle-back') }, particlesLayer);
        particles.push({ path: path, len: len, outer: outer, inner: inner, t: Math.random(), speed: def.speed[0] + Math.random() * (def.speed[1] - def.speed[0]), dir: dir });
      }
    });

    function placeParticles() {
      for (var i = 0; i < particles.length; i++) {
        var p = particles[i];
        var pt = p.path.getPointAtLength(p.t * p.len);
        p.outer.setAttribute('cx', pt.x); p.outer.setAttribute('cy', pt.y);
        p.inner.setAttribute('cx', pt.x); p.inner.setAttribute('cy', pt.y);
      }
    }

    var last = performance.now();
    var topoRafId = 0;
    function tick(now) {
      if (document.hidden) { topoRafId = 0; return; }
      var dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      for (var i = 0; i < particles.length; i++) {
        var p = particles[i];
        p.t += p.speed * dt * p.dir;
        if (p.t > 1) p.t -= 1;
        if (p.t < 0) p.t += 1;
      }
      placeParticles();
      topoRafId = requestAnimationFrame(tick);
    }
    if (reduceMotion) {
      placeParticles();
    } else {
      topoRafId = requestAnimationFrame(tick);
      document.addEventListener('visibilitychange', function () {
        if (!document.hidden && !topoRafId) { last = performance.now(); topoRafId = requestAnimationFrame(tick); }
      });
    }
  }

/* ============================================================
   NodeDeck console layer — boot · scramble · hud · palette · spy
   ============================================================ */
  function $(sel, root) { return root ? root.querySelector(sel) : document.querySelector(sel); }

  /* ---------- console boot ---------- */
  var bootEl = document.getElementById('boot');
  var logEl = document.getElementById('boot-log');
  var reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var bootTimers = [];
  var bootDone = false;

  var BOOT_LINES = [
    ['[0.01] nodedeck-core · mesh uplink handshake .......... ', 'ok'],
    ['[0.11] mounting /srv/rootfs ....................... ', 'ok'],
    ['[0.24] routing 192.0.2.0/24 → pfSense ........... ', 'ok'],
    ['[0.38] dns · adguard split-horizon ................ ', 'ok'],
    ['[0.51] tls certs · 4 rotations verified ........... ', 'ok'],
    ['[0.68] resolving 14 service endpoints ............. ', 'ok'],
    ['[0.92] github feed · cold sync scheduled ....... ', 'warn'],
    ['[1.07] uplink to the lab: established ............. ', 'ok'],
    ['                                    prompt ready — welcome back, operator.']
  ];

  function bootLine(mark, text, style) {
    if (!logEl) return;
    var line = document.createElement('div');
    line.textContent = mark;
    if (text) {
      var body = document.createElement('span');
      body.textContent = text;
      if (style) body.className = style;
      line.appendChild(body);
    }
    logEl.appendChild(line);
  }

  function hideBoot() {
    if (!bootEl || bootDone) return;
    bootDone = true;
    for (var i = 0; i < bootTimers.length; i++) clearTimeout(bootTimers[i]);
    bootEl.classList.add('is-done');
    setTimeout(function () {
      if (bootEl && bootEl.parentNode) bootEl.parentNode.removeChild(bootEl);
    }, 650);
  }

  if (bootEl && !reduce) {
    var blank = document.createElement('div');
    blank.innerHTML = '&nbsp;';
    logEl.appendChild(blank);
    BOOT_LINES.forEach(function (row, i) {
      bootTimers.push(setTimeout(function () {
        bootLine('' + row[0], row[1], row[1] || '');
      }, 130 + i * 105 + Math.random() * 40));
    });
    bootTimers.push(setTimeout(hideBoot, 130 + BOOT_LINES.length * 105 + 390));
    bootEl.addEventListener('click', hideBoot);
    document.addEventListener('keydown', function (ev) {
      if (!bootDone && (ev.key === 'Escape' || ev.key === ' ' || ev.key === 'Enter')) hideBoot();
    });
  } else if (bootEl) {
    hideBoot();
  }

  /* ---------- scramble-decode ---------- */
  var GLYPHS = '!|/><#&@?$%*+=_:;~░▒▓│┼┤<Class x=[yu]>';
  function decode(el) {
    if (!el || el.dataset.scrambled === '1' || reduce) return;
    var target = el.textContent;
    el.dataset.scrambled = '1';
    el.setAttribute('data-scrambling', '');
    var chars = target || '';
    var n = chars.length;
    var frame = 0;
    function step() {
      frame++;
      var out = '';
      var progress = Math.floor(n - frame / 4);
      for (var i = 0; i < n; i++) {
        out += i < progress ? chars.charAt(i) : GLYPHS.charAt((Math.random() * GLYPHS.length) | 0);
      }
      el.textContent = out;
      if (frame < n * 4 + 6) {
        requestAnimationFrame(step);
      } else {
        el.textContent = target;
        el.removeAttribute('data-scrambling');
      }
    }
    step();
  }
  function decodeWhenVisible(el) {
    if (!el || reduce || typeof IntersectionObserver === 'undefined') return;
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) {
        if (e.isIntersecting) { io.unobserve(e.target); decode(e.target); }
      });
    }, { rootMargin: '0px 0px -10% 0px' });
    io.observe(el);
  }

  Array.prototype.forEach.call(document.querySelectorAll('.section-eyebrow'), decodeWhenVisible);

  var gradText = $('#hero-title .grad-text') || $('.hero-title .grad-text');
  function startTitle() {
    var settle = (bootEl && !bootDone) ? 520 : 0;
    setTimeout(function () { decode(gradText); }, settle);
  }
  startTitle();

  /* ---------- HUD: uptime + link ---------- */
  var hudUpEl = document.getElementById('hud-up');
  var hudLatEl = document.getElementById('hud-lat');
  var hudPipEl = document.getElementById('hud-ping-pip');
  var start = Date.now();

  function pad2(v) { return v < 10 ? '0' + v : v; }

  function tickHud() {
    if (!hudUpEl) return;
    var s = ((Date.now() - start) / 1000) | 0;
    var h = (s / 3600) | 0;
    var m = ((s - h * 3600) / 60) | 0;
    hudUpEl.textContent = pad2(h) + ':' + pad2(m);
  }

  function ping() {
    if (!hudLatEl) return;
    var t0 = performance.now();
    fetch('./?ping=' + Date.now(), { method: 'GET', cache: 'no-store' })
      .then(function () {
        var ms = Math.max(1, Math.round(performance.now() - t0));
        hudLatEl.textContent = ms + ' ms';
        if (hudPipEl) hudPipEl.classList.add('hud-pip-ok');
      })
      .catch(function () {
        hudLatEl.textContent = 'offline';
        if (hudPipEl) hudPipEl.classList.remove('hud-pip-ok');
      });
  }

  setInterval(function () { tickHud(); ping(); }, 5000);
  ping();
  tickHud();

  /* ---------- command palette ---------- */
  var pal = document.getElementById('pal');
  var palScrim = document.getElementById('pal-scrim');
  var palInput = document.getElementById('pal-input');
  var palList = document.getElementById('pal-list');
  var palOpenBtn = document.getElementById('pal-open');
  var CMDS = [
    { t: 'top',      sub: 'back to the console top', go: '#top' },
    { t: 'services', sub: 'filter by host · search', go: '#services' },
    { t: 'network',  sub: 'live topology', go: '#topology' },
    { t: 'github',   sub: "what he's building", go: '#projects' },
    { t: 'tools',    sub: 'installs & downloads', go: '#downloads' }
  ];
  function getAllPalCmds() {
    var svcCmds = Array.prototype.slice.call(document.querySelectorAll('#card-grid .card')).map(function (card) {
      var name = ((card.querySelector('.card-name') || {}).textContent || '').trim();
      var ip = ((card.querySelector('.ip-chip') || {}).textContent || '').trim();
      var host = card.getAttribute('data-host') || '';
      var href = card.getAttribute('href') || '';
      var slug = card.getAttribute('data-svc') || slugify(name);
      return {
        t: name || href,
        sub: [ip, host].filter(Boolean).join(' · ') || 'service',
        go: '#svc-' + slug,
        searchText: [name, ip, host, ((card.querySelector('.card-desc') || {}).textContent || '')].join(' ').toLowerCase()
      };
    });
    return svcCmds.concat(CMDS);
  }
  var palIndex = 0;
  var palFiltered = CMDS.slice();
  var palOpenState = false;
  var palHideTimer = null; /* pending "hide after fade" timeout from closePal — cancelled on re-open */

  function renderPal() {
    if (!palList) return;
    palList.innerHTML = '';
    palFiltered.forEach(function (c, i) {
      var li = document.createElement('li');
      li.className = 'pal-item' + (i === palIndex ? ' is-active' : '');
      li.setAttribute('role', 'option');
      li.setAttribute('aria-selected', i === palIndex ? 'true' : 'false');
      var label = document.createElement('span');
      label.textContent = (c.href ? '◈ ' : '› ') + c.t;
      var sub = document.createElement('span');
      sub.textContent = c.sub;
      sub.style.opacity = '.55';
      sub.style.fontSize = '11px';
      sub.style.marginLeft = 'auto';
      var go = document.createElement('span');
      go.className = 'go';
      go.textContent = '↗';
      li.appendChild(label);
      li.appendChild(sub);
      li.appendChild(go);
      li.addEventListener('click', function () { runPal(i); });
      palList.appendChild(li);
    });
  }

  function runPal(i) {
    var c = palFiltered[i];
    if (!c) return;
    if (window.NodeDeckPalette) window.NodeDeckPalette.recents().add(c.t || c.label || '');
    closePal();
    if (c.href && /^https?:\/\//i.test(c.href)) {
      window.open(c.href, '_blank', 'noopener,noreferrer');
      return;
    }
    if (c.go) {
      if (/^#svc-/.test(c.go)) { goToSvc(c.go); return; }
      var sec = document.getElementById(c.go.slice(1));
      if (sec) sec.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' });
    }
  }

  function openPal() {
    if (!pal || palOpenState) return;
    /* Race fix: a closePal() may have scheduled a 240 ms hide. If we re-open
       before it fires, that timer would hide the freshly-opened palette. */
    if (palHideTimer) { clearTimeout(palHideTimer); palHideTimer = null; }
    palOpenState = true;
    pal.hidden = false;
    pal.classList.add('is-open');
    if (palScrim) { palScrim.hidden = false; palScrim.classList.add('is-open'); }
    if (palInput) palInput.value = '';
    var all = getAllPalCmds();
    if (window.NodeDeckPalette) {
      var rec = window.NodeDeckPalette.recents().list();
      if (rec.length) {
        var recItems = all.filter(function (c) { return rec.indexOf(c.t) >= 0; });
        var rest = all.filter(function (c) { return rec.indexOf(c.t) < 0; });
        all = recItems.concat(rest);
      }
    }
    palFiltered = all;
    palIndex = 0;
    renderPal();
    if (palInput) palInput.focus();
  }

  function closePal() {
    if (!pal || !palOpenState) return;
    palOpenState = false;
    pal.classList.remove('is-open');
    if (palScrim) palScrim.classList.remove('is-open');
    palHideTimer = setTimeout(function () {
      palHideTimer = null;
      if (pal) pal.hidden = true;
      if (palScrim) palScrim.hidden = true;
    }, 240);
  }

  if (palInput) palInput.addEventListener('input', function () {
    var q = palInput.value.toLowerCase().trim();
    palFiltered = window.NodeDeckPalette
      ? window.NodeDeckPalette.fuzzy(q, getAllPalCmds())
      : getAllPalCmds().filter(function (c) {
          if (!q) return true;
          return (c.searchText || (c.t + ' ' + c.sub).toLowerCase()).indexOf(q) >= 0;
        });
    palIndex = 0;
    renderPal();
  });

  if (palScrim) palScrim.addEventListener('click', closePal);
  if (palOpenBtn) palOpenBtn.addEventListener('click', function () {
    if (palOpenState) closePal(); else openPal();
  });

  document.addEventListener('keydown', function (ev) {
    var mod = ev.metaKey || ev.ctrlKey;
    if (mod && (ev.key === 'k' || ev.key === 'K')) {
      ev.preventDefault();
      if (palOpenState) closePal(); else openPal();
      return;
    }
    if (!palOpenState) return;
    if (ev.key === 'Escape') { closePal(); return; }
    if (ev.key === 'ArrowDown') { ev.preventDefault(); palIndex = Math.min(palIndex + 1, palFiltered.length - 1); renderPal(); return; }
    if (ev.key === 'ArrowUp') { ev.preventDefault(); palIndex = Math.max(palIndex - 1, 0); renderPal(); return; }
    if (ev.key === 'Enter') { ev.preventDefault(); runPal(palIndex); return; }
  });

  /* ---------- scroll spy ---------- */
  var SECTIONS = [
    ['services', '.section-eyebrow'],
    ['topology', '.section-eyebrow'],
    ['projects', '.section-eyebrow'],
    ['downloads', '.section-eyebrow']
  ];
  var spyTicking = false;

  function spy() {
    var chosen = null;
    var limit = window.innerHeight * 0.3;
    SECTIONS.forEach(function (row) {
      var sec = document.getElementById(row[0]);
      if (!sec) return;
      var r = sec.getBoundingClientRect();
      if (r.top <= limit && r.bottom > 0) chosen = sec;
    });
    if (chosen) {
      var eb = chosen.querySelector('.section-eyebrow');
      document.querySelectorAll('.section-eyebrow.is-now').forEach(function (e) {
        if (e !== eb) e.classList.remove('is-now');
      });
      if (eb) eb.classList.add('is-now');
    }
  }

  function onScroll() {
    if (!spyTicking) {
      spyTicking = true;
      requestAnimationFrame(function () { spy(); spyTicking = false; });
    }
  }

  /* ═══════════════ Admin panel ═══════════════ */
  var ADMIN_KEY = 'nodedeck-admin-v1';

  function loadAdminConfig() {
    try { return JSON.parse(localStorage.getItem(ADMIN_KEY)) || null; } catch { return null; }
  }
  function saveAdminConfig(cfg) {
    try { localStorage.setItem(ADMIN_KEY, JSON.stringify(cfg)); return true; } catch { return false; }
  }

  /* Build one service card from data — mirrors the hardcoded markup in index.html */
  function renderCardHTML(c) {
    if (!c || typeof c !== 'object') return ''; /* guard: a null/bad card must never brick the grid */
    var iconSrc = safeIconUrl(c.icon);
    var icon = iconSrc
      ? '<div class="card-icon"><img src="' + esc(iconSrc) + '" alt="' + esc(c.name || '') + ' icon" loading="lazy"></div>'
      : '<div class="card-icon"><span class="card-glyph" aria-hidden="true">◈</span></div>';
    var meta = [];
    if (c.ip) meta.push('<span class="ip-chip">' + esc(c.ip) + '</span>');
    meta.push('<span class="ext-arrow" aria-hidden="true">↗</span>');
    return '<a class="card" data-host="' + esc(c.host || 'all') + '" data-status="unknown" href="' + esc(safeUrl(c.url)) + '" target="_blank" rel="noopener noreferrer" aria-label="' + esc(c.name || '') + ' — ' + esc(c.desc || '') + '">' +
      icon +
      '<div class="card-body"><h3 class="card-name">' + esc(c.name || '') + '</h3><p class="card-desc">' + esc(c.desc || '') + '</p><div class="card-spark" aria-hidden="true"></div></div>' +
      '<div class="card-meta">' + meta.join('') + '</div></a>';
  }

  /* ---------- Bento telemetry tiles (P1): layout-guarded render hook ----------
     While data-layout="bento" is active, service cards carry a host filter tag
     chip and a sampled-metric row, and primary hosts (192.0.2.1 / 192.0.2.5)
     are tagged data-primary="true" so layouts.css can span them wider (span 6
     vs the default span 4). Every other layout strips these additions again —
     the default DOM stays byte-pristine and the picker swap is reversible. */
  var BENTO_PRIMARY_IPS = ['192.0.2.1', '192.0.2.5'];
  var BENTO_HOST_TAGS = {
    ubuntu: 'Ubuntu .2', truenas: 'TrueNAS .5', lan: 'LAN .1/.8/.9', tooling: 'Portal Tooling'
  };
  function isBentoLayout() {
    return document.documentElement && document.documentElement.getAttribute('data-layout') === 'bento';
  }
  function syncBentoTiles() {
    var bento = isBentoLayout();
    gridCards.forEach(function (card, idx) {
      var hostChip = card.querySelector('.tile-host');
      var metricChip = card.querySelector('.tile-metric');
      if (!bento) {
        if (card.hasAttribute('data-primary')) card.removeAttribute('data-primary');
        if (hostChip) hostChip.remove();
        if (metricChip) metricChip.remove();
        return;
      }
      var ipEl = card.querySelector('.ip-chip');
      var ip = ipEl ? (ipEl.textContent || '').trim() : '';
      if (BENTO_PRIMARY_IPS.indexOf(ip) !== -1) card.setAttribute('data-primary', 'true');
      else card.removeAttribute('data-primary');
      if (!hostChip) {
        var host = card.getAttribute('data-host') || '';
        var tag = Object.prototype.hasOwnProperty.call(BENTO_HOST_TAGS, host) ? BENTO_HOST_TAGS[host] : '';
        if (tag) {
          hostChip = document.createElement('span');
          hostChip.className = 'tile-host';
          hostChip.textContent = tag;
          var body = card.querySelector('.card-body');
          if (body) body.appendChild(hostChip); else card.appendChild(hostChip);
        }
      }
      if (!metricChip) {
        metricChip = document.createElement('span');
        metricChip.className = 'tile-metric';
        var st = statusState[cardKey(card, idx)] || 'unknown';
        metricChip.textContent = STATE_LABEL[st] || STATE_LABEL.unknown;
        var metaEl = card.querySelector('.card-meta');
        if (metaEl) metaEl.appendChild(metricChip); else card.appendChild(metricChip);
      }
    });
  }

  /* ---------- Columns preset (P2): layout-guarded grouping hook ----------
     While data-layout="columns" is active, the flat #card-grid flow is reshaped
     into host/role columns ("Gateway & Network", "Ubuntu .2 & Compute",
     "TrueNAS .5 & Storage", "Monitoring & Tooling", plus an "Other Services"
     fallback). The grouping itself is pure (columns-groups.js → NodeDeckColumns)
     so admin saves, edits and re-hosts re-slot cards on the next render. Card
     elements are MOVED into .column-group containers — never duplicated or
     rebuilt — so href, data-host, data-timeout, .card-status and data-svc all
     survive for the probe/poller pipeline (SKILL §4 rule 7). Every other layout
     strips the wrappers again and restores the pristine card order, keeping the
     default DOM byte-clean; if columns-groups.js is unavailable the hook simply
     no-ops and the compact flat flow stays intact. */
  function isColumnsLayout() {
    return document.documentElement && document.documentElement.getAttribute('data-layout') === 'columns';
  }
  /* Pristine card order captured while the grid holds bare cards only, so the
     strip path can restore the default DOM ordering exactly. */
  var columnsBaseOrder = null;

  function syncColumnsGroups() {
    var grid = document.getElementById('card-grid');
    if (!grid) return;
    var wrappers = Array.prototype.slice.call(grid.children).filter(function (el) {
      return el.classList && el.classList.contains('column-group');
    });
    if (!isColumnsLayout()) {
      if (!wrappers.length) { columnsBaseOrder = null; return; }
      var cards = Array.prototype.slice.call(grid.querySelectorAll('.card'));
      /* Unwrap: move every card back onto the grid, then drop the containers. */
      wrappers.forEach(function (g) {
        Array.prototype.slice.call(g.children).forEach(function (child) {
          if (child.classList && child.classList.contains('card')) grid.appendChild(child);
        });
        g.remove();
      });
      /* Restore the pristine ordering captured before the first wrap. */
      if (columnsBaseOrder) {
        columnsBaseOrder.forEach(function (c) { if (grid.contains(c)) grid.appendChild(c); });
      }
      cards.forEach(function (c) { c.removeAttribute('data-column-group'); });
      columnsBaseOrder = null;
      return;
    }
    var ND = window.NodeDeckColumns;
    if (!ND || typeof ND.columnsGroupFor !== 'function' || !Array.isArray(ND.GROUPS)) return; /* degrade: flat flow */
    var gridCardsNow = Array.prototype.slice.call(grid.querySelectorAll('.card'));
    if (!gridCardsNow.length) { columnsBaseOrder = null; return; }
    /* Capture the bare-grid order only when nothing is wrapped yet (fresh
       render, admin innerHTML swap, or first activation of this layout). */
    if (!wrappers.length) columnsBaseOrder = gridCardsNow.slice();
    /* Bucket the CURRENT cards by group — recomputed from name/host every call,
       so a saved admin edit moves a card into its new column on re-render. */
    var buckets = Object.create(null);
    gridCardsNow.forEach(function (card) {
      var nameEl = card.querySelector('.card-name');
      var gid = ND.columnsGroupFor(nameEl ? (nameEl.textContent || '') : '', card.getAttribute('data-host') || '');
      card.setAttribute('data-column-group', gid);
      if (!buckets[gid]) buckets[gid] = [];
      buckets[gid].push(card);
    });
    /* Rebuild the column containers in registry order; appendChild MOVES the
       existing card elements (poller attributes stay intact). */
    ND.GROUPS.forEach(function (g) {
      var list = buckets[g.id];
      if (!list || !list.length) return;
      var col = document.createElement('div');
      col.className = 'column-group';
      col.setAttribute('data-group-id', g.id);
      var head = document.createElement('span');
      head.className = 'column-head';
      head.textContent = g.label;
      col.appendChild(head);
      list.forEach(function (card) { col.appendChild(card); });
      grid.appendChild(col);
    });
  }

  /* ---------- Multipane info hub (P3): layout-guarded pane scaffold hook ----
     While data-layout="multipane" is active, main.page below the sticky top nav
     becomes a dense 3-column newspaper grid (280px / 1fr / 320px) of .pane
     containers that scroll independently — the page itself stays put. Real
     section elements are MOVED into the panes, never duplicated or cloned, so
     every id (#hero-service-count, #topology-svg, #filter-pills, #card-grid and
     the ⌘K/▦/🔔 triggers) and every poller attribute (href, data-host, data-svc,
     data-timeout, .card-status) survive the swap. Generated extras (.pane-head
     pinned headers, the left-pane latency launch list, the right-pane alerts/
     rules digest) exist only while this layout is active; every other layout
     strips the wrappers, restores the pristine .page child order and puts
     #filter-pills back into its recorded slot inside .controls, so the default
     DOM stays byte-pristine. The alerts/rules panels themselves stay in the
     ⚙ Admin tabs (moving them out of admin-body would break tab switching) —
     the right pane surfaces a read-only digest instead. */
  var MULTIPANE_PANES = [
    { id: 'left', label: 'Health · Launch' },
    { id: 'center', label: 'Topology · Services' },
    { id: 'right', label: 'Feed · Tools' }
  ];
  /* Section → pane assignment map (append order = slot order inside each pane). */
  var MULTIPANE_ASSIGN = [
    { sel: '.hero', pane: 'left' },          /* health/KPI summary strip */
    { sel: '#filter-pills', pane: 'left' },  /* host filter pills lifted out of .controls */
    { sel: '#topology', pane: 'center' },    /* pinned network topology canvas first */
    { sel: '#services', pane: 'center' },    /* categorized service cards below it */
    { sel: '#projects', pane: 'right' },     /* GitHub/repos feed */
    { sel: '#downloads', pane: 'right' }     /* tools & curl section */
  ];
  /* Pristine .page child order captured while nothing is wrapped yet, so the
     strip path can restore the default DOM ordering exactly (columns pattern). */
  var multipaneBaseOrder = null;
  /* Recorded home slot of #filter-pills inside its .controls row. */
  var pillHome = null;
  /* cardKey → {state, latencyMs} fed by the probe poller while the launch list
     is on screen — keeps the left-pane list sorted by live latency. */
  var multipaneProbeMap = Object.create(null);

  function isMultipaneLayout() {
    return document.documentElement && document.documentElement.getAttribute('data-layout') === 'multipane';
  }

  /* Left-pane launch list: every service as a link, sorted by sampled latency
     (unprobed services trail, keeping their base order). Rebuilt from the real
     card elements' href/name — summary markup only, cards themselves untouched. */
  function refreshLaunchList() {
    var page = document.querySelector('main.page');
    if (!page) return;
    var left = page.querySelector('.pane[data-pane="left"]');
    if (!left) return;
    var old = left.querySelector('.launch-list');
    if (old) old.remove();
    var list = document.createElement('div');
    list.className = 'launch-list';
    var head = document.createElement('span');
    head.className = 'launch-head';
    head.textContent = 'Launch · by latency';
    list.appendChild(head);
    var items = gridCards.map(function (card, idx) {
      var probe = multipaneProbeMap[cardKey(card, idx)] || null;
      return { card: card, latency: probe && probe.latencyMs != null ? probe.latencyMs : null, state: probe ? probe.state : null };
    });
    items.sort(function (a, b) {
      if (a.latency == null && b.latency == null) return 0;
      if (a.latency == null) return 1; /* unprobed services trail the list */
      if (b.latency == null) return -1;
      return a.latency - b.latency;
    });
    items.forEach(function (item) {
      var card = item.card;
      var nameEl = card.querySelector('.card-name');
      var link = document.createElement('a');
      link.className = 'launch-item';
      link.setAttribute('href', card.getAttribute('href') || '#');
      link.textContent = nameEl ? (nameEl.textContent || '').trim() : 'Service';
      var lat = document.createElement('span');
      lat.className = 'launch-lat';
      if (item.latency != null) lat.textContent = item.latency + ' ms';
      else lat.textContent = STATE_LABEL[item.state] || STATE_LABEL.unknown;
      link.appendChild(lat);
      list.appendChild(link);
    });
    left.appendChild(list);
  }

  /* Right-pane alerts & rules digest: read-only status line fed by the existing
     alerts module; the editable panels stay in the ⚙ Admin tabs. */
  function syncPaneDigest() {
    var page = document.querySelector('main.page');
    if (!page) return;
    var right = page.querySelector('.pane[data-pane="right"]');
    if (!right) return;
    var old = right.querySelector('.pane-digest');
    if (old) old.remove();
    var box = document.createElement('div');
    box.className = 'pane-digest';
    var alertsOn = window.NodeDeckAlerts && typeof window.NodeDeckAlerts.isEnabled === 'function' && window.NodeDeckAlerts.isEnabled();
    var rowA = document.createElement('p');
    rowA.className = 'digest-row';
    rowA.textContent = '🔔 Alerts — ' + (alertsOn ? 'on' : 'off') + ' · toggle via the header 🔔';
    var rowR = document.createElement('p');
    rowR.className = 'digest-row';
    rowR.textContent = '⚖ Rules & alert settings live in ⚙ Admin → Alerts / Rules tabs.';
    box.appendChild(rowA);
    box.appendChild(rowR);
    right.appendChild(box);
  }

  function syncMultipanePanes() {
    var page = document.querySelector('main.page');
    if (!page) return;
    var wrappers = Array.prototype.slice.call(page.children).filter(function (el) {
      return el.classList && el.classList.contains('pane');
    });
    if (!isMultipaneLayout()) {
      if (!wrappers.length && !pillHome) return; /* DOM already pristine */
      wrappers.forEach(function (pane) {
        Array.prototype.slice.call(pane.children).forEach(function (child) {
          if (child.id === 'filter-pills') return; /* restored into .controls below */
          var real = false;
          for (var i = 0; i < MULTIPANE_ASSIGN.length; i++) {
            if (child.matches(MULTIPANE_ASSIGN[i].sel)) { real = true; break; } /* sel strings are fixed constants */
          }
          if (real) page.appendChild(child); else child.remove(); /* generated extras dropped */
        });
        pane.remove();
      });
      /* Restore the pristine ordering captured before the first wrap. */
      if (multipaneBaseOrder) {
        multipaneBaseOrder.forEach(function (el) { if (page.contains(el)) page.appendChild(el); });
      }
      var pillsEl = document.getElementById('filter-pills');
      if (pillsEl && pillHome && pillHome.parent && pillsEl.parentNode !== pillHome.parent) {
        pillHome.parent.insertBefore(pillsEl, pillHome.parent.children[pillHome.index] || null);
      }
      multipaneBaseOrder = null;
      pillHome = null;
      multipaneProbeMap = Object.create(null);
      return;
    }
    /* Capture the pristine .page order + pill home only while nothing is wrapped yet. */
    if (!wrappers.length) {
      multipaneBaseOrder = Array.prototype.slice.call(page.children);
      var pillsEl0 = document.getElementById('filter-pills');
      if (pillsEl0 && pillsEl0.parentNode) {
        pillHome = { parent: pillsEl0.parentNode, index: Array.prototype.slice.call(pillsEl0.parentNode.children).indexOf(pillsEl0) };
      }
    }
    /* Build the pane scaffolding once; re-populated by MOVING real sections. */
    var paneById = Object.create(null);
    MULTIPANE_PANES.forEach(function (p) {
      var pane = page.querySelector('.pane[data-pane="' + p.id + '"]');
      if (!pane) {
        pane = document.createElement('div');
        pane.className = 'pane';
        pane.setAttribute('data-pane', p.id);
        var head = document.createElement('span');
        head.className = 'pane-head';
        head.textContent = p.label;
        pane.appendChild(head);
        page.appendChild(pane);
      }
      paneById[p.id] = pane;
    });
    MULTIPANE_ASSIGN.forEach(function (a) {
      var el = page.querySelector(a.sel); /* finds sections wherever they sit (page or pane) */
      var pane = paneById[a.pane];
      if (el && pane) pane.appendChild(el); /* appendChild MOVES — poller attrs survive */
    });
    refreshLaunchList();
    syncPaneDigest();
  }

  /* ---------- Minimal zen startpage (P4): layout-guarded zen/clock/tile hooks ----
     While data-layout="minimal" is active:
     - A slim .zenbar directly below the hero carries a centered live clock plus
       the REAL #search-input (.search label) and #filter-pills elements MOVED into
       it — never rebuilt — so instant search dispatches through the existing input
       listener → currentQuery → applyFilters() and pills keep their click →
       currentFilter path (SKILL §4 rule 6: no parallel filter implementation).
       The ⌘K palette, ⟳ Refresh and ⧉ Digest stay untouched in their own slots.
     - Secondary sections (#topology, #projects, #downloads) collapse into native
       <details class="zen-drawer"> fallbacks — real children MOVED in, every id
       survives, summary label generated (no-JS toggle safety, SKILL §4 rule 8).
     - Service cards are stamped data-min-tip (description · IP read from the card's
       own DOM) which layouts.css surfaces as a hover tooltip; the live status dot
       rides the existing .card-status + probe poller machinery unchanged.
     Every other layout strips all of it: the clock interval is cleared, .zenbar and
     the drawers are removed, search + pills return to their recorded .controls slots
     and the pristine main.page child order is restored — no timer or DOM leaks
     across layout swaps. */
  var ZEN_DRAWER_SECTIONS = [
    { sel: '#topology', label: 'Network topology' },
    { sel: '#projects', label: 'GitHub feed' },
    { sel: '#downloads', label: 'Tools & downloads' }
  ];
  /* Pristine main.page child order captured while nothing is generated yet, so the
     strip path can restore the default DOM ordering exactly (columns pattern). */
  var minimalBaseOrder = null;
  /* Recorded home slots of the .search label and #filter-pills inside their
     .controls row, restored verbatim on teardown. */
  var minimalSearchHome = null;
  var minimalPillHome = null;
  /* setInterval handle for the centered clock — assigned only while null and
     cleared on every non-minimal pass, so no timer leaks across swaps. */
  var minimalClockTimer = null;

  function isMinimalLayout() {
    return document.documentElement && document.documentElement.getAttribute('data-layout') === 'minimal';
  }

  function padZen(n) { return n < 10 ? '0' + n : String(n); }
  function tickZenClock(el) {
    var now = new Date();
    el.textContent = padZen(now.getHours()) + ':' + padZen(now.getMinutes()) + ':' + padZen(now.getSeconds());
  }

  /* Full teardown: interval cleared, generated bar/drawers dropped, real elements
     MOVED back to their recorded slots — runs on every non-minimal layout. */
  function teardownMinimalZen() {
    if (minimalClockTimer !== null) { clearInterval(minimalClockTimer); minimalClockTimer = null; }
    var page = document.querySelector('main.page');
    if (!page) { minimalBaseOrder = null; minimalSearchHome = null; minimalPillHome = null; return; }
    /* Drop the generated zen bars (their clock elements go with them). */
    Array.prototype.slice.call(page.querySelectorAll('.zenbar')).forEach(function (bar) { bar.remove(); });
    /* Restore the search label + host pills into their recorded .controls slots. */
    var searchEl = page.querySelector('.search');
    if (searchEl && minimalSearchHome && searchEl.parentNode !== minimalSearchHome.parent) {
      minimalSearchHome.parent.insertBefore(searchEl, minimalSearchHome.parent.children[minimalSearchHome.index] || null);
    }
    var pillsEl = document.getElementById('filter-pills');
    if (pillsEl && minimalPillHome && pillsEl.parentNode !== minimalPillHome.parent) {
      minimalPillHome.parent.insertBefore(pillsEl, minimalPillHome.parent.children[minimalPillHome.index] || null);
    }
    /* Unwrap the drawers: move every real child back into its section, drop summary. */
    Array.prototype.slice.call(page.querySelectorAll('.zen-drawer')).forEach(function (drawer) {
      var sec = page.querySelector(drawer.getAttribute('data-min-target')) || page; /* sel strings are fixed constants */
      var summary = drawer.querySelector('summary');
      Array.prototype.slice.call(drawer.children).forEach(function (child) {
        if (child !== summary) sec.appendChild(child); /* MOVES — ids/attrs survive */
      });
      if (summary) summary.remove();
      drawer.remove();
    });
    /* Restore the pristine ordering captured before the first wrap. */
    if (minimalBaseOrder) {
      minimalBaseOrder.forEach(function (el) { if (page.contains(el)) page.appendChild(el); });
    }
    minimalBaseOrder = null;
    minimalSearchHome = null;
    minimalPillHome = null;
  }

  function syncMinimalZen() {
    var page = document.querySelector('main.page');
    if (!page) return;
    var bars = Array.prototype.slice.call(page.querySelectorAll('.zenbar'));
    var drawers = Array.prototype.slice.call(page.querySelectorAll('.zen-drawer'));
    if (!isMinimalLayout()) {
      if (!bars.length && !drawers.length && minimalClockTimer === null && !minimalSearchHome && !minimalPillHome) return; /* DOM already pristine */
      teardownMinimalZen();
      return;
    }
    /* Capture the pristine page order + control home slots only while nothing is
       generated yet (fresh render, admin innerHTML swap, first activation). */
    if (!bars.length && !drawers.length) {
      minimalBaseOrder = Array.prototype.slice.call(page.children);
      var searchEl0 = page.querySelector('.search');
      if (searchEl0 && searchEl0.parentNode) {
        minimalSearchHome = { parent: searchEl0.parentNode, index: Array.prototype.slice.call(searchEl0.parentNode.children).indexOf(searchEl0) };
      }
      var pillsEl0 = document.getElementById('filter-pills');
      if (pillsEl0 && pillsEl0.parentNode) {
        minimalPillHome = { parent: pillsEl0.parentNode, index: Array.prototype.slice.call(pillsEl0.parentNode.children).indexOf(pillsEl0) };
      }
    }
    /* Build the slim zen bar once; it sits directly below the hero, above the fold. */
    var bar = bars.length ? bars[0] : null;
    if (!bar) {
      bar = document.createElement('div');
      bar.className = 'zenbar';
      var servicesEl = document.getElementById('services');
      if (servicesEl && servicesEl.parentNode === page) page.insertBefore(bar, servicesEl);
      else page.appendChild(bar);
    }
    /* Centered live clock — setInterval created once per activation, torn down above. */
    var clock = bar.querySelector('.minimal-clock');
    if (!clock) {
      clock = document.createElement('span');
      clock.className = 'minimal-clock';
      clock.setAttribute('role', 'timer');
      clock.setAttribute('aria-label', 'Local time');
      bar.insertBefore(clock, bar.firstChild);
      tickZenClock(clock);
    }
    if (minimalClockTimer === null) {
      var liveClock = clock;
      minimalClockTimer = setInterval(function () { tickZenClock(liveClock); }, 1000);
    }
    /* MOVE the real search field + host pills into the bar — same elements with the
       same listeners: input → currentQuery → applyFilters(), pill → currentFilter. */
    var searchEl = page.querySelector('.search');
    if (searchEl && searchEl.parentNode !== bar) bar.appendChild(searchEl);
    var pillsEl = document.getElementById('filter-pills');
    if (pillsEl && pillsEl.parentNode !== bar) bar.appendChild(pillsEl);
    /* Collapse secondary sections into native <details> drawers — children MOVED,
       never duplicated; the summary label is the only generated markup inside. */
    ZEN_DRAWER_SECTIONS.forEach(function (row) {
      var sec = page.querySelector(row.sel);
      if (!sec) return;
      if (sec.querySelector('.zen-drawer')) return; /* already collapsed */
      var drawer = document.createElement('details');
      drawer.className = 'zen-drawer';
      drawer.setAttribute('data-min-target', row.sel); /* sel strings are fixed constants */
      var summary = document.createElement('summary');
      summary.textContent = row.label;
      drawer.appendChild(summary);
      Array.prototype.slice.call(sec.children).forEach(function (child) { drawer.appendChild(child); }); /* MOVES — ids survive */
      sec.appendChild(drawer);
    });
  }

  /* ---------- Minimal icon tiles (P4): layout-guarded tooltip stamping ----------
     Stamps data-min-tip (description · IP, read from the card's own DOM) on every
     card while minimal is active; layouts.css turns it into a hover/focus tooltip
     and reshapes cards into 64px icon-first squares. The live status dot is NOT
     rebuilt — the existing .card-status element and probe poller keep driving it
     (applyDot machinery). Every other layout strips the attribute again so the
     default DOM stays pristine. */
  function syncMinimalTiles() {
    var minimal = isMinimalLayout();
    gridCards.forEach(function (card) {
      if (!minimal) {
        if (card.hasAttribute('data-min-tip')) card.removeAttribute('data-min-tip');
        return;
      }
      var parts = [];
      var descEl = card.querySelector('.card-desc');
      var ipEl = card.querySelector('.ip-chip');
      var nameEl = card.querySelector('.card-name');
      if (descEl) { var d = (descEl.textContent || '').trim(); if (d) parts.push(d); }
      if (ipEl) { var i = (ipEl.textContent || '').trim(); if (i) parts.push(i); }
      if (!parts.length && nameEl) { var n = (nameEl.textContent || '').trim(); if (n) parts.push(n); }
      card.setAttribute('data-min-tip', parts.join(' · '));
    });
  }

  /* ---------- Terminal TUI preset (P5): ASCII header, CONSOLE bar, CLI bar ----------
     Everything generated here is ADDITIVE — real cards, pills, search, the ⌘K
     palette, the probe poller and the admin modal keep their ids and listeners.
     The CLI dispatches through the EXISTING machinery only: pill .click() →
     currentFilter → applyFilters(), goToSvc('#svc-…') for service jumps (the same
     target the palette/hash navigation uses), probeAll() for pings, #admin-open
     click for the panel (Assistant tab lives inside it). On every non-terminal
     pass the generated furniture is removed and the console interval cleared —
     no timer or DOM leaks across layout swaps (minimal-zen pattern). */
  var TERM_CLI_COMMANDS = ['open', 'filter', 'ping', 'topology', 'admin', 'help'];
  /* setInterval handle for the CONSOLE status bar tick — assigned only while null
     and cleared on every non-terminal pass, so no timer leaks across swaps. */
  var terminalTimer = null;
  var TERM_TITLE = 'NODEDECK · HOME LAB CONSOLE';
  /* Banner geometry is computed, not hand-padded: the frame hugs the title
     with two spaces either side, so no row can drift in length and there is
     no trailing whitespace void inside the box. Borders are pure ASCII —
     box-drawing glyphs measure wider than letters under some mono faces
     (DejaVu Sans Mono: 9.031 vs 9.0px at 15px), which tilts the right edge;
     ASCII advances are canonical in every monospace font, so edges align
     on any machine. */
  var TERM_BANNER = (function () {
    var inner = TERM_TITLE.length + 4; /* title + two spaces either side */
    var edge = '+' + '='.repeat(inner) + '+';
    return [
      edge,
      '|' + '  ' + TERM_TITLE + '  |',
      edge
    ];
  })();

  function isTerminalLayout() {
    return document.documentElement && document.documentElement.getAttribute('data-layout') === 'terminal';
  }

  function termPrompt() { return 'nodedeck@192.0.2.0:~$ '; }

  /* Full teardown: interval cleared, generated header/bar/thead/CLI dropped. */
  function teardownTerminal() {
    if (terminalTimer !== null) { clearInterval(terminalTimer); terminalTimer = null; }
    var page = document.querySelector('main.page');
    if (!page) return;
    ['.term-header', '.console-bar', '.term-thead', '.term-cli'].forEach(function (sel) {
      Array.prototype.slice.call(page.querySelectorAll(sel)).forEach(function (el) { el.remove(); });
    });
  }

  function tickTermConsole(bar) {
    var up = 0, down = 0, other = 0;
    Object.keys(statusState).forEach(function (k) {
      var s = statusState[k];
      if (s === 'up') up++; else if (s === 'down') down++; else other++;
    });
    var countsEl = bar.querySelector('.term-counts');
    /* ASCII [+]/[-]/[?] markers replace the ●/○/? glyphs (pure-ASCII house rule);
       counts are integers derived from statusState keys, so innerHTML is safe
       here and lets the TUI skin state-color each segment via .tc-* spans. */
    if (countsEl) countsEl.innerHTML =
      '<span class="tc tc-up">[+] ' + up + ' up</span>' +
      '<span class="tc tc-down">[-] ' + down + ' down</span>' +
      '<span class="tc tc-unk">[?] ' + other + ' unknown</span>';
    var clockEl = bar.querySelector('.term-clock');
    if (clockEl) {
      var now = new Date();
      clockEl.textContent = padZen(now.getHours()) + ':' + padZen(now.getMinutes()) + ':' + padZen(now.getSeconds());
    }
  }

  function termLog(logEl, text) {
    var line = document.createElement('div');
    line.className = 'term-log-line';
    line.textContent = text; /* textContent only — user input never becomes HTML */
    logEl.appendChild(line);
    while (logEl.children.length > 12) logEl.removeChild(logEl.firstChild);
    logEl.scrollTop = logEl.scrollHeight;
  }

  /* One CLI line per Enter. Unknown commands answer with help; every action rides
     an existing listener/function, so there is no parallel implementation. */
  function runTermCommand(cli) {
    var input = cli.querySelector('.term-input');
    var logEl = cli.querySelector('.term-log');
    var raw = (input.value || '').trim();
    if (!raw) return;
    termLog(logEl, termPrompt() + raw);
    input.value = '';
    var parts = raw.split(/\s+/);
    var cmd = parts[0].toLowerCase();
    var arg = parts.slice(1).join(' ').trim().toLowerCase();
    if (cmd === 'help') {
      termLog(logEl, 'commands: ' + TERM_CLI_COMMANDS.join(' · ') + ' — the ⌘K palette works here too');
      termLog(logEl, 'open <name|ip> jumps to a service · filter <host|all> re-filters via the pills · ping re-probes all services · topology scrolls the live map · admin opens the panel (Assistant tab inside)');
      return;
    }
    if (cmd === 'open') {
      if (!arg) { termLog(logEl, 'usage: open <service name or IP>'); return; }
      var match = null;
      gridCards.forEach(function (card) {
        if (match) return;
        var name = ((card.querySelector('.card-name') || {}).textContent || '').trim().toLowerCase();
        var ip = ((card.querySelector('.ip-chip') || {}).textContent || '').trim();
        if (name.indexOf(arg) !== -1 || (ip && ip.toLowerCase() === arg)) match = card;
      });
      if (!match) { termLog(logEl, 'open: no service matching \u0027' + arg + '\u0027'); return; }
      var slug = match.getAttribute('data-svc') || '';
      var nameOut = ((match.querySelector('.card-name') || {}).textContent || '').trim();
      if (slug && goToSvc('#svc-' + slug)) termLog(logEl, 'open: ' + nameOut + ' → jumped & pulsed');
      else termLog(logEl, 'open: target not found');
      return;
    }
    if (cmd === 'filter') {
      var host = arg || 'all';
      /* Only simple host slugs may reach the attribute selector — anything else is
         refused before querySelector ever sees it. */
      if (!/^[a-z0-9-]+$/.test(host)) { termLog(logEl, 'filter: invalid host \u0027' + arg + '\u0027'); return; }
      var pill = document.querySelector('#filter-pills .pill[data-filter="' + host + '"]');
      if (!pill) {
        var known = pills.map(function (p) { return p.getAttribute('data-filter') || 'all'; }).join(', ');
        termLog(logEl, 'filter: unknown host \u0027' + host + '\u0027 — known: ' + known);
        return;
      }
      pill.click(); /* the real pill listener sets currentFilter → applyFilters() */
      termLog(logEl, 'filter: ' + host);
      return;
    }
    if (cmd === 'ping') {
      probeAll();
      termLog(logEl, 'ping: re-probing ' + gridCards.length + ' services — the CONSOLE bar updates live');
      return;
    }
    if (cmd === 'topology') {
      var sec = document.getElementById('topology');
      if (sec) {
        sec.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' });
        termLog(logEl, 'topology: scrolled to the live map');
      } else {
        termLog(logEl, 'topology: section not found');
      }
      return;
    }
    if (cmd === 'admin') {
      var btn = document.getElementById('admin-open');
      if (btn) {
        btn.click(); /* opens the admin modal through its own listener */
        termLog(logEl, 'admin: panel open — the Assistant tab lives inside it');
      } else {
        termLog(logEl, 'admin: opener not found');
      }
      return;
    }
    termLog(logEl, 'unknown command \u0027' + cmd + '\u0027 — try: help');
  }

  function syncTerminal() {
    var page = document.querySelector('main.page');
    if (!page) return;
    if (!isTerminalLayout()) {
      if (terminalTimer === null && !page.querySelector('.term-header') && !page.querySelector('.console-bar') &&
          !page.querySelector('.term-thead') && !page.querySelector('.term-cli')) return; /* DOM already pristine */
      teardownTerminal();
      return;
    }
    var servicesEl = document.getElementById('services');
    /* ASCII header once, directly below the hero. Decorative only — aria-hidden so
       screen readers keep the real h1/sections; nothing real is moved or hidden. */
    var header = page.querySelector('.term-header');
    if (!header) {
      header = document.createElement('div');
      header.className = 'term-header';
      header.setAttribute('aria-hidden', 'true');
      header.textContent = TERM_BANNER.join('\n');
      if (servicesEl && servicesEl.parentNode === page) page.insertBefore(header, servicesEl);
      else page.appendChild(header);
    }
    /* CONSOLE status bar: live counts read from the existing statusState + clock. */
    var bar = page.querySelector('.console-bar');
    if (!bar) {
      bar = document.createElement('div');
      bar.className = 'console-bar';
      var counts = document.createElement('span');
      counts.className = 'term-counts';
      bar.appendChild(counts);
      var clock = document.createElement('span');
      clock.className = 'term-clock';
      clock.setAttribute('role', 'timer');
      clock.setAttribute('aria-label', 'Local time');
      bar.appendChild(clock);
      if (servicesEl && servicesEl.parentNode === page) page.insertBefore(bar, servicesEl);
      else page.appendChild(bar);
      tickTermConsole(bar);
    }
    if (terminalTimer === null) {
      var liveBar = bar;
      terminalTimer = setInterval(function () { tickTermConsole(liveBar); }, 1000);
    }
    /* ls -la style column captions above the card rows. */
    var grid = document.getElementById('card-grid');
    if (grid && grid.parentNode && !page.querySelector('.term-thead')) {
      var thead = document.createElement('div');
      thead.className = 'term-thead';
      ['SERVICE', 'IP · STATE'].forEach(function (label) {
        var span = document.createElement('span');
        span.textContent = label;
        thead.appendChild(span);
      });
      grid.parentNode.insertBefore(thead, grid);
    }
    /* Sticky CLI bar. The scaffold is a static innerHTML template (no user data
       ever enters it); the prompt input is a COMMAND line, not a search field —
       the real #search-input keeps its own listener → currentQuery → applyFilters()
       path untouched (SKILL §4 rule 6). */
    var cli = page.querySelector('.term-cli');
    if (!cli) {
      cli = document.createElement('div');
      cli.className = 'term-cli';
      cli.innerHTML = '<div class="term-log" role="log" aria-label="CLI output"></div>' +
        '<div class="term-line"><span class="term-prompt"></span>' +
        '<input class="term-input" type="text" autocomplete="off" spellcheck="false" aria-label="NodeDeck CLI command"></div>';
      cli.querySelector('.term-prompt').textContent = termPrompt();
      page.appendChild(cli);
      var cliInput = cli.querySelector('.term-input');
      cliInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); runTermCommand(cli); }
      });
    }
  }

  /* ↑↓ roving focus across the VISIBLE cards (⏎ follows the focused card's own
     href natively — the anchors are real links), Esc blurs. Gated on the terminal
     layout so every other DOM stays untouched; one listener for the app lifetime,
     nothing per-swap to leak. The search box keeps its own Esc behaviour. */
  document.addEventListener('keydown', function (e) {
    if (!isTerminalLayout()) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      var visible = gridCards.filter(function (card) { return !card.classList.contains('is-hidden'); });
      if (!visible.length) return;
      var idx = visible.indexOf(document.activeElement);
      var next = e.key === 'ArrowDown' ? (idx + 1) % visible.length : (idx <= 0 ? visible.length - 1 : idx - 1);
      visible[next].focus();
      e.preventDefault();
      return;
    }
    if (e.key === 'Escape') {
      var act = document.activeElement;
      if (!act || act === searchInput) return; /* the search field owns its own Esc */
      if (act.classList && act.classList.contains('term-input')) act.value = '';
      if (act.blur) act.blur();
    }
  });

  /* Recompute everything that depends on the current card DOM (counts, pills, tilt, status dots) */
  function refreshCards() {
    var grid = document.getElementById('card-grid');
    if (!grid) return;
    gridCards = Array.prototype.slice.call(grid.querySelectorAll('.card'));
    assignCardIds();
    Object.keys(statusState).forEach(function (k) { delete statusState[k]; });
    if (countEl) countEl.textContent = gridCards.length + (gridCards.length === 1 ? ' service' : ' services');
    if (heroCount) heroCount.textContent = gridCards.length;
    var hostCounts = {};
    gridCards.forEach(function (card) { var h = card.getAttribute('data-host') || 'all'; hostCounts[h] = (hostCounts[h] || 0) + 1; });
    pills.forEach(function (pill) {
      var host = pill.getAttribute('data-filter') || 'all';
      var n = host === 'all' ? gridCards.length : (hostCounts[host] || 0);
      var badge = pill.querySelector('.pill-count');
      if (badge) badge.textContent = n;
    });
    if (tiltEnabled) attachTilt(grid, '.card');
    gridCards.forEach(function (card, idx) {
      var meta = card.querySelector('.card-meta');
      if (!meta) return;
      if (!meta.querySelector('.card-status')) {
        var dot = document.createElement('span');
        dot.className = 'card-status is-unknown';
        dot.setAttribute('title', 'Status not probed — no reachability data in this client');
        dot.setAttribute('aria-label', 'Status unknown');
        meta.insertBefore(dot, meta.firstChild);
      }
      statusState[cardKey(card, idx)] = 'unknown';
    });
    syncBentoTiles();
    syncColumnsGroups();
    syncMultipanePanes();
    syncMinimalZen();
    syncMinimalTiles();
    syncTerminal();
    updateServiceCount();
    probeAll();
    applyFilters();
  }
  function applyAdminOverrides() {
    var cfg = loadAdminConfig();
    /* Apply the saved overrides: replace the hardcoded cards with the
       admin-defined set, ordered by the active board (#8). */
    if ((!cfg || !Array.isArray(cfg.cards)) && window.NodeDeckBoards) {
      /* Boards need stable card ids: materialise the built-in cards once so
         existing installations migrate without losing configured services. */
      var snapshot = domSnapshot || (domSnapshot = collectDomCards());
      if (snapshot.length) {
        saveAdminConfig({ cards: snapshot });
        cfg = loadAdminConfig();
      }
    }
    if (!cfg || !Array.isArray(cfg.cards)) return;
    var grid = document.getElementById('card-grid');
    if (!grid) return;
    domSnapshot = null; /* grid content changed — any DOM snapshot is stale */
    var html;
    if (window.NodeDeckBoards && window.NodeDeckBoards.renderBoard) {
      html = window.NodeDeckBoards.renderBoard(cfg.cards, renderCardHTML);
    } else {
      html = cfg.cards.length
        ? cfg.cards.map(renderCardHTML).join('')
        : '<p class="admin-empty">No services yet — add one in the Admin panel.</p>';
    }
    grid.innerHTML = html;
    if (window.NodeDeckBoards) {
      window.NodeDeckBoards.renderBoardBar();
      window.NodeDeckBoards.startWidgets();
    }
    refreshCards();
  }

  /* Filter the repo list down to the chosen subset (no saved selection = show all) */
  function filterReposByAdmin(repos) {
    var cfg = loadAdminConfig();
    if (!cfg || !Array.isArray(cfg.repos)) return repos;
    return repos.filter(function (r) { return cfg.repos.indexOf(r.name) !== -1; });
  }

  /* ─── Admin UI ─── */
  var adminModal = document.getElementById('admin-modal');
  var adminScrim = document.getElementById('admin-scrim');
  var adminCardsEl = document.getElementById('admin-cards');
  var adminReposEl = document.getElementById('admin-repos');
  var adminStatusEl = document.getElementById('admin-status');
  var adminEdits = {};
  var adminReposLoaded = false;
  /* Cached snapshot of the built-in cards so ids stay stable while editing */
  var domSnapshot = null;

  /* The cards the admin panel edits: saved config when there is one, otherwise
     a snapshot of the built-in cards, so they are editable from the first open */
  function editableCards() {
    var cfg = loadAdminConfig();
    if (cfg && Array.isArray(cfg.cards)) return cfg.cards;
    if (!domSnapshot) domSnapshot = collectDomCards();
    return domSnapshot;
  }

  function openAdmin() {
    if (!adminModal) return;
    adminScrim.hidden = false;
    adminModal.hidden = false;
    requestAnimationFrame(function () { adminScrim.classList.add('is-open'); adminModal.classList.add('is-open'); });
    document.body.style.overflow = 'hidden';
    renderAdminServices();
    loadAdminRepos();
  }
  function closeAdmin() {
    if (!adminModal) return;
    adminScrim.classList.remove('is-open');
    adminModal.classList.remove('is-open');
    setTimeout(function () { adminScrim.hidden = true; adminModal.hidden = true; }, 260);
    document.body.style.overflow = '';
    /* Issue #80: stop the topology auto-refresh timer when the admin panel
       closes — polling a hidden panel forever is wasted traffic. */
    if (window.NodeDeckTopologyMap && window.NodeDeckTopologyMap.stop) window.NodeDeckTopologyMap.stop();
  }

  function renderAdminServices() {
    if (!adminCardsEl) return;
    var cfg0 = loadAdminConfig();
    var saved = cfg0 && Array.isArray(cfg0.cards);
    var cards = saved ? cfg0.cards : (domSnapshot || (domSnapshot = collectDomCards()));
    var html = saved
      ? ''
      : '<p class="admin-note" style="margin:0 0 12px">This is a copy of the built-in cards — edit or remove any of them below, then press <strong>Save changes</strong> to keep it.</p>';
    if (!cards.length) {
      adminCardsEl.innerHTML = html + '<p class="admin-note" style="margin:0 0 12px">No services yet — add one below.</p>';
      return;
    }
    html += cards.map(function (c, i) {
      var id = c.id || 'c' + i;
      return '<div class="admin-card" data-card-id="' + esc(id) + '">' +
        '<div class="admin-card-row">' +
          '<div class="admin-field"><label>Name</label><input data-f="name" value="' + esc(c.name || '') + '"></div>' +
          '<div class="admin-field"><label>Host</label><input data-f="host" value="' + esc(c.host || '') + '" placeholder="ubuntu / truenas / lan"></div>' +
          '<div class="admin-field" style="grid-column:1 / -1"><label>Description</label><input data-f="desc" value="' + esc(c.desc || '') + '"></div>' +
          '<div class="admin-field"><label>URL</label><input data-f="url" value="' + esc(c.url || '') + '" placeholder="https://…"></div>' +
          '<div class="admin-field"><label>IP / address</label><input data-f="ip" value="' + esc(c.ip || '') + '" placeholder="192.0.2.x"></div>' +
          '<div class="admin-field" style="grid-column:1 / -1"><label>Icon path (icons/…) or blank for a glyph</label><input data-f="icon" value="' + esc(c.icon || '') + '" placeholder="icons/name.svg"></div>' +
        '</div>' +
        '<div class="admin-card-foot"><span class="admin-note">id: ' + esc(id) + '</span><button class="admin-del" type="button" data-del="' + esc(id) + '">Remove</button></div>' +
      '</div>';
    }).join('');
    adminCardsEl.innerHTML = html;
    adminCardsEl.querySelectorAll('[data-f]').forEach(function (inp) {
      inp.addEventListener('input', function () {
        var row = inp.closest('[data-card-id]');
        if (!row) return;
        var id = row.getAttribute('data-card-id');
        adminEdits[id] = adminEdits[id] || {};
        adminEdits[id][inp.getAttribute('data-f')] = inp.value;
      });
    });
    adminCardsEl.querySelectorAll('[data-del]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.getAttribute('data-del');
        if (!window.confirm('Remove this service from your portal?')) return;
        var cfg = loadAdminConfig();
        var removedName = '';
        /* Merge in-progress edits into the base so deleting one card does not revert edits on the others */
        var base = (cfg && Array.isArray(cfg.cards)) ? cfg.cards : editableCards();
        var merged = base.map(function (c, i) {
          var cid = (c && c.id) || 'c' + i;
          return Object.assign({}, c || {}, adminEdits[cid] || {}, { id: cid });
        });
        cfg = { cards: merged.filter(function (c) {
          if (c.id === id) { removedName = c.name || id; return false; }
          return true;
        }) };
        saveAdminConfig(cfg);
        delete adminEdits[id];
        applyAdminOverrides();
        renderAdminServices();
        if (adminStatusEl) adminStatusEl.textContent = removedName ? 'Removed “' + removedName + '”' : 'Removed service';
      });
    });
  }

  function collectAdminCards() {
    var base = editableCards();
    return base.map(function (c, i) {
      var id = c.id || 'c' + i;
      var edits = adminEdits[id] || {};
      var merged = Object.assign({}, c, edits);
      merged.id = id;
      return merged;
    }).filter(function (c) { return (c.name || '').trim() !== ''; });
  }

  function loadAdminRepos() {
    if (!adminReposEl) return;
    adminReposLoaded = false;
    var cfg = loadAdminConfig();
    var chosen = (cfg && Array.isArray(cfg.repos)) ? cfg.repos : null;
    adminReposEl.innerHTML = '<p class="admin-note">Loading repositories…</p>';
    fetch('https://api.github.com/users/mwbreur/repos?sort=pushed&per_page=30', { headers: { Accept: 'application/vnd.github+json' } })
      .then(function (res) {
        /* Issue #80: a rate-limit 403 must be visible, not a silent fallback. */
        if (res.status === 403) return 'RATE_LIMITED';
        return res.ok ? res.json() : null;
      })
      .then(function (repos) {
        var rateLimited = repos === 'RATE_LIMITED';
        var list = !rateLimited && Array.isArray(repos) && repos.length
          ? repos.filter(function (r) { return r.pushed_at && r.name && r.name !== GH_USER && r.name !== GH_USER + '.github.io'; })
          : GH_FALLBACK.map(function (r) { return { name: r.name, language: r.lang, description: r.desc }; });
        var html = list.map(function (r) {
          var checked = chosen === null ? true : chosen.indexOf(r.name) !== -1;
          return '<label class="admin-repo"><input type="checkbox" data-repo="' + esc(r.name) + '"' + (checked ? ' checked' : '') + '>' +
            '<span class="repo-name">' + esc(r.name) + '</span>' +
            '<span class="repo-lang">' + esc(r.language || r.lang || '') + '</span></label>';
        }).join('');
        adminReposEl.innerHTML = (rateLimited
          ? '<p class="admin-note is-error">GitHub API rate limit reached — showing the built-in list; live tick state may be stale.</p>'
          : '') + (html || '<p class="admin-note">No repositories found.</p>');
        adminReposLoaded = true;
      })
      .catch(function () {
        adminReposEl.innerHTML = GH_FALLBACK.map(function (r) {
          var checked = chosen === null ? true : chosen.indexOf(r.name) !== -1;
          return '<label class="admin-repo"><input type="checkbox" data-repo="' + esc(r.name) + '"' + (checked ? ' checked' : '') + '>' +
            '<span class="repo-name">' + esc(r.name) + '</span><span class="repo-lang">' + esc(r.lang || '') + '</span></label>';
        }).join('');
        adminReposLoaded = true;
      });
  }

  /* Snapshot the currently shown (built-in) cards into config shape so the first
     "Add service" keeps them instead of wiping the list down to one card */
  function collectDomCards() {
    var grid = document.getElementById('card-grid');
    if (!grid) return [];
    return Array.prototype.slice.call(grid.querySelectorAll('.card')).map(function (card, i) {
      var img = card.querySelector('.card-icon img');
      var nameEl = card.querySelector('.card-name');
      var descEl = card.querySelector('.card-desc');
      var ipEl = card.querySelector('.ip-chip');
      var src = img ? (img.getAttribute('src') || '') : '';
      var iconIdx = src.indexOf('icons/');
      return {
        id: 'b' + Date.now() + '-' + i,
        name: (nameEl ? nameEl.textContent : '').trim(),
        host: card.getAttribute('data-host') || '',
        desc: (descEl ? descEl.textContent : '').trim(),
        url: (card.getAttribute('href') || '').trim(),
        ip: (ipEl ? ipEl.textContent : '').trim(),
        icon: iconIdx > -1 ? src.slice(iconIdx) : ''
      };
    });
  }

  function saveAdmin() {
    var prev = loadAdminConfig() || {};
    var cards = collectAdminCards();
    var repos = adminReposLoaded
      ? Array.prototype.slice.call(adminReposEl.querySelectorAll('input[type=checkbox]:checked')).map(function (cb) { return cb.getAttribute('data-repo'); })
      : (Array.isArray(prev.repos) ? prev.repos : undefined);
    var cfg = { cards: cards };
    if (Array.isArray(repos)) cfg.repos = repos;
    if (!saveAdminConfig(cfg)) { adminStatusEl.textContent = 'Could not save — storage unavailable'; return; }
    adminEdits = {};
    applyAdminOverrides();
    loadGitHubProjects();
    renderAdminServices();
    var repoSummary = Array.isArray(repos) ? (', ' + repos.length + (repos.length === 1 ? ' repo' : ' repos')) : '';
    adminStatusEl.textContent = 'Saved · ' + cards.length + (cards.length === 1 ? ' service' : ' services') + repoSummary;
  }

  function resetAdmin() {
    if (!window.confirm('Reset services and repo choices to the defaults? This clears your saved changes.')) return;
    try { localStorage.removeItem(ADMIN_KEY); } catch { /* ignore */ }
    if (window.NodeDeckBoards && window.NodeDeckBoards.reset) window.NodeDeckBoards.reset();
    adminEdits = {};
    var grid = document.getElementById('card-grid');
    if (grid) {
      // restore the hardcoded cards: reload the page so the original markup is back
      location.reload();
      return;
    }
  }

  /* Wire up */
  var adminOpen = document.getElementById('admin-open');
  if (adminOpen) adminOpen.addEventListener('click', openAdmin);
  var adminClose = document.getElementById('admin-close');
  if (adminClose) adminClose.addEventListener('click', closeAdmin);
  if (adminScrim) adminScrim.addEventListener('click', closeAdmin);
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && adminModal && !adminModal.hidden) closeAdmin(); });
  Array.prototype.slice.call(document.querySelectorAll('.admin-tab')).forEach(function (tab) {
    tab.addEventListener('click', function () {
      document.querySelectorAll('.admin-tab').forEach(function (t) { t.classList.toggle('is-active', t === tab); });
      var which = tab.getAttribute('data-tab');
      document.getElementById('admin-panel-services').hidden = which !== 'services';
      document.getElementById('admin-panel-repos').hidden = which !== 'repos';
      var themePanel = document.getElementById('admin-panel-theme');
      if (themePanel) themePanel.hidden = which !== 'theme';
      var alertsPanel = document.getElementById('admin-panel-alerts');
      if (alertsPanel) alertsPanel.hidden = which !== 'alerts';
      var boardsPanel = document.getElementById('admin-panel-boards');
      if (boardsPanel) boardsPanel.hidden = which !== 'boards';
      var intPanel = document.getElementById('admin-panel-integrations');
      if (intPanel) intPanel.hidden = which !== 'integrations';
      var topoPanel = document.getElementById('admin-panel-topology');
      if (topoPanel) {
        topoPanel.hidden = which !== 'topology';
        if (which === 'topology') openAdminTopology();
      }
      var rulesPanel = document.getElementById('admin-panel-rules');
      if (rulesPanel) {
        rulesPanel.hidden = which !== 'rules';
        if (which === 'rules') openAdminRules();
      }
      var metricsPanel = document.getElementById('admin-panel-metrics');
      if (metricsPanel) {
        metricsPanel.hidden = which !== 'metrics';
        if (which === 'metrics') openAdminMetrics();
      }
      var discoveryPanel = document.getElementById('admin-panel-discovery');
      if (discoveryPanel) {
        discoveryPanel.hidden = which !== 'discovery';
        if (which === 'discovery') openAdminDiscovery();
      }
      var assistantPanel = document.getElementById('admin-panel-assistant');
      if (assistantPanel) {
        assistantPanel.hidden = which !== 'assistant';
        if (which === 'assistant') openAdminAssistant();
      }
    });
  });
  /* ---------- admin: interactive topology map (issue #34) ----------
     The graph itself lives in topology-map.js (pan/zoom/fit, search,
     keyboard navigation, manual layout, annotations, filters, drawer,
     import/export, incremental updates). Discovery stays read-only here. */
  function openAdminTopology() {
    if (!window.NodeDeckTopologyMap || !window.NodeDeckTopologyMap.open) return;
    var panel = document.getElementById('admin-panel-topology');
    if (panel) window.NodeDeckTopologyMap.open(panel);
  }
  /* ---------- admin: visual IF/THEN rule editor (issue #36) ----------
     Pure logic lives in rule-editor.js; this panel wires list/edit/save/
     delete/test-fire against the /api/rules namespace. Validation mirrors
     the server's INVALID_RULE wordings before save. */
  function openAdminRules() {
    if (!window.NodeDeckRulePanel || !window.NodeDeckRulePanel.open) return;
    var panel = document.getElementById('admin-panel-rules');
    if (panel) window.NodeDeckRulePanel.open(panel);
  }
  /* ---------- admin: host metrics panel (issue #33) ----------
     Pure helpers live in metrics-panel.js; this panel wires latest
     values, tiered history sparklines and operator-only collect /
     downsample against the /api/metrics namespace. */
  function openAdminMetrics() {
    if (!window.NodeDeckMetricsPanel || !window.NodeDeckMetricsPanel.open) return;
    var panel = document.getElementById('admin-panel-metrics');
    if (panel) window.NodeDeckMetricsPanel.open(panel);
  }
  /* ---------- admin: read-only mDNS + SSDP discovery panel ----------
     Pure helpers live in discovery-lib.js; this panel wires the toggle, the
     announcement list (with provenance) and the propose flow against the
     /api/v1/discovery namespace. Discovery is strictly read-only until the
     operator explicitly proposes a service. */
  function openAdminDiscovery() {
    if (!window.NodeDeckDiscoveryPanel || !window.NodeDeckDiscoveryPanel.open) return;
    var panel = document.getElementById('admin-panel-discovery');
    if (panel) window.NodeDeckDiscoveryPanel.open(panel);
  }

  /* ---------- admin: AI assistant panel (issue #52) ----------
     Pure helpers live in assistant-panel.js; this panel wires provider
     settings, ask, capacity and the proposal workflow against the
     /api/v1/assistant namespace. */
  function openAdminAssistant() {
    if (!window.NodeDeckAssistantPanel || !window.NodeDeckAssistantPanel.open) return;
    var panel = document.getElementById('admin-panel-assistant');
    if (panel) window.NodeDeckAssistantPanel.open(panel);
  }

  /* Studio first (its colour tweaks layer underneath), picker last so the
     chosen full theme rides on top and re-applies cleanly on every load. */
  /* Layout presets: any data-layout swap re-renders through the admin override
     path so card ids, status dots and probe wiring stay current. */
  document.addEventListener('nodedeck:layout', function () {
    applyAdminOverrides();
    /* Swap sparkline renderers (LED meter <-> polyline) immediately on layout
       change instead of waiting for the next probe cycle to refill history. */
    Array.prototype.forEach.call(document.querySelectorAll('#card-grid .card'), function (card, idx) {
      drawCardSparkline(card, idx);
    });
  });

  if (window.NodeDeckTheme && window.NodeDeckTheme.buildStudio) {
    window.NodeDeckTheme.buildStudio(document.getElementById('theme-studio-host'));
  }
  if (window.NodeDeckThemePicker && window.NodeDeckThemePicker.buildPicker) {
    window.NodeDeckThemePicker.buildPicker(document.getElementById('theme-picker-host'));
  }
  if (window.NodeDeckNotify && window.NodeDeckNotify.buildSettings) {
    window.NodeDeckNotify.buildSettings(document.getElementById('admin-panel-alerts'));
  }
  if (window.NodeDeckBoards) {
    window.NodeDeckBoards.getCards = editableCards;
    window.NodeDeckBoards.onAfterRender = function () { applyAdminOverrides(); };
    if (window.NodeDeckBoards.buildStudio) {
      window.NodeDeckBoards.buildStudio(document.getElementById('admin-panel-boards'));
    }
    /* Issue #96: mirror board edits to the server for signed-in sessions and
       adopt the stored layout on load (pull re-renders via onAfterRender). */
    if (window.NodeDeckBoards.attachRemote && typeof window.fetch === 'function') {
      var remote = window.NodeDeckBoards.attachRemote({ fetch: window.fetch.bind(window) });
      if (remote) {
        window.NodeDeckBoards.setRemote(remote);
        remote.pull();
      }
    }
  }
  if (window.NodeDeckIntegrations && window.NodeDeckIntegrations.buildSettings) {
    window.NodeDeckIntegrations.buildSettings(document.getElementById('admin-panel-integrations'));
  }
  if (window.NodeDeckRulePanel && window.NodeDeckRulePanel.buildSettings) {
    window.NodeDeckRulePanel.buildSettings(document.getElementById('admin-panel-rules'));
  }
  if (window.NodeDeckMetricsPanel && window.NodeDeckMetricsPanel.buildSettings) {
    window.NodeDeckMetricsPanel.buildSettings(document.getElementById('admin-panel-metrics'));
  }
  if (window.NodeDeckDiscoveryPanel && window.NodeDeckDiscoveryPanel.buildSettings) {
    window.NodeDeckDiscoveryPanel.buildSettings(document.getElementById('admin-panel-discovery'));
  }
  if (window.NodeDeckAssistantPanel && window.NodeDeckAssistantPanel.buildSettings) {
    window.NodeDeckAssistantPanel.buildSettings(document.getElementById('admin-panel-assistant'));
  }
  var adminAddForm = document.getElementById('admin-add-form');
  if (adminAddForm) {
    adminAddForm.addEventListener('submit', function (e) {
      e.preventDefault();
      var name = document.getElementById('new-name').value.trim();
      if (!name) return;
      var cfg = loadAdminConfig() || {};
      /* collectAdminCards() merges any in-progress edits to existing cards */
      var cards = collectAdminCards();
      var id = 'c' + Date.now();
      cards.push({
        id: id,
        name: name,
        desc: document.getElementById('new-desc').value.trim(),
        url: document.getElementById('new-url').value.trim(),
        host: document.getElementById('new-host').value.trim(),
        ip: document.getElementById('new-ip').value.trim(),
        icon: document.getElementById('new-icon').value.trim()
      });
      /* keep the repos key absent unless a real selection exists, so an absent
         selection keeps meaning "show all" instead of "show none" */
      /* Issue #80: don't pretend the service was added when storage refused
         the write (private mode / quota) — mirror the save-button wording. */
      if (!saveAdminConfig({ cards: cards, repos: Array.isArray(cfg.repos) ? cfg.repos : undefined })) {
        adminStatusEl.textContent = 'Could not add — storage unavailable';
        return;
      }
      adminEdits = {};
      applyAdminOverrides();
      renderAdminServices();
      document.getElementById('new-name').value = '';
      document.getElementById('new-desc').value = '';
      document.getElementById('new-url').value = '';
      document.getElementById('new-ip').value = '';
      document.getElementById('new-icon').value = '';
      adminStatusEl.textContent = 'Added “' + name + '” — press Save to apply';
    });
  }
  var adminSaveBtn = document.getElementById('admin-save');
  if (adminSaveBtn) adminSaveBtn.addEventListener('click', saveAdmin);
  var adminResetBtn = document.getElementById('admin-reset');
  if (adminResetBtn) adminResetBtn.addEventListener('click', resetAdmin);

  var adminExportBtn = document.getElementById('admin-export');
  if (adminExportBtn) adminExportBtn.addEventListener('click', function () {
    var cfg = loadAdminConfig() || { cards: collectAdminCards() };
    /* Visual setup travels with the backup: active theme preset + deck layout. */
    var out = Object.assign({}, cfg);
    if (window.NodeDeckThemePicker) {
      var preset = window.NodeDeckThemePicker.loadState();
      if (preset) out.preset = preset;
      var layout = window.NodeDeckThemePicker.loadLayout();
      if (layout) out.layout = layout;
    }
    var blob = new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = 'nodedeck-config.json';
    a.click();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    if (adminStatusEl) adminStatusEl.textContent = 'Exported nodedeck-config.json';
  });

  var adminImportBtn = document.getElementById('admin-import');
  var adminImportFile = document.getElementById('admin-import-file');
  if (adminImportBtn && adminImportFile) {
    adminImportBtn.addEventListener('click', function () { adminImportFile.click(); });
    adminImportFile.addEventListener('change', function (e) {
      var file = e.target.files && e.target.files[0];
      e.target.value = '';
      if (!file) return;
      var reader = new FileReader();
      reader.onload = function () {
        try {
          var parsed = JSON.parse(String(reader.result || ''));
          if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.cards)) {
            throw new Error('Expected a JSON object with a "cards" array');
          }
          /* Validate each card is a non-null plain object — {cards:[null]} must not brick the page */
          var validCards = parsed.cards.filter(function (c) {
            return c && typeof c === 'object' && !Array.isArray(c);
          });
          var skipped = parsed.cards.length - validCards.length;
          var nextCfg = { cards: validCards };
          if (Array.isArray(parsed.repos)) nextCfg.repos = parsed.repos;
          if (!saveAdminConfig(nextCfg)) throw new Error('Storage unavailable');
          adminEdits = {};
          applyAdminOverrides();
          loadGitHubProjects();
          renderAdminServices();
          loadAdminRepos();
          /* Visual setup from backups: restore the theme preset + deck layout. */
          if (window.NodeDeckThemePicker) {
            var tp = window.NodeDeckThemePicker;
            var lay = tp.normalizeLayout(parsed.layout);
            if (lay) { tp.saveLayout(lay); tp.applyLayout(lay); }
            var ps = parsed.preset ? tp.normalizeState(parsed.preset) : null;
            if (ps) { tp.saveState(ps); tp.apply(ps); }
            var host = document.getElementById('theme-picker-host');
            if (host && tp.buildPicker) tp.buildPicker(host); /* refresh active marks */
          }
          if (adminStatusEl) adminStatusEl.textContent = 'Imported ' + validCards.length + ' services from ' + file.name + (skipped ? ' (' + skipped + ' invalid skipped)' : '');
        } catch (err) {
          if (adminStatusEl) adminStatusEl.textContent = 'Import failed: ' + (err.message || err);
        }
      };
      reader.readAsText(file);
    });
  }

  /* Apply saved overrides on boot */
  applyAdminOverrides();

  /* Deep-link on load (after overrides may have re-rendered cards) */
  handleHash();
  /* ---------- kiosk service board ---------- */
  var kioskBoard = null;
  var kioskOpenBtn = document.getElementById('kiosk-open');
  function kioskStatusFor(state) {
    if (state === 'up') return 'online';
    if (state === 'down') return 'offline';
    if (state === 'unreach') return 'offline';
    return 'unknown';
  }
  function buildKioskServices() {
    var services = [];
    gridCards.forEach(function (card, idx) {
      var name = ((card.querySelector('.card-name') || {}).textContent || '').trim() || 'service';
      services.push({ name: name, status: kioskStatusFor(statusState[cardKey(card, idx)] || 'unknown') });
    });
    return services;
  }
  function closeKiosk() {
    if (!kioskBoard) return;
    try { kioskBoard.destroy(); } catch { /* ignore */ }
    kioskBoard = null;
  }
  function toggleKiosk() {
    if (!window.NodeDeckKiosk) return;
    if (kioskBoard) { closeKiosk(); return; }
    kioskBoard = window.NodeDeckKiosk.mount(buildKioskServices(), { cycleMs: 4000 });
    kioskBoard.start();
  }
  function syncKiosk(name, status) {
    if (!kioskBoard || !name) return;
    try { kioskBoard.update({ name: name, status: status }); } catch { /* ignore */ }
  }
  if (kioskOpenBtn) kioskOpenBtn.addEventListener('click', toggleKiosk);
  document.addEventListener('keydown', function (ev) {
    if (ev.key === 'Escape' && kioskBoard) closeKiosk();
  });

  /* ---------- status-change alerts (browser notifications) ---------- */
  var alertsOpenBtn = document.getElementById('alerts-open');
  function updateAlertsBtn() {
    if (!alertsOpenBtn || !window.NodeDeckAlerts) return;
    var on = window.NodeDeckAlerts.isEnabled();
    alertsOpenBtn.classList.toggle('is-on', on);
    alertsOpenBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    alertsOpenBtn.title = on
      ? 'Alerts on — click to disable status notifications'
      : 'Alerts off — click to enable status notifications';
  }
  function toggleAlerts() {
    if (!window.NodeDeckAlerts || !window.NodeDeckAlerts.supported()) return;
    if (window.NodeDeckAlerts.isEnabled()) {
      window.NodeDeckAlerts.disable();
      updateAlertsBtn();
    } else {
      window.NodeDeckAlerts.enable().then(updateAlertsBtn);
    }
  }
  if (alertsOpenBtn) alertsOpenBtn.addEventListener('click', toggleAlerts);
  updateAlertsBtn(); /* reflect any persisted enabled state */

  /* ---------- PWA: register the service worker (offline + installable) ---------- */
  if ('serviceWorker' in navigator &&
      (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    window.addEventListener('load', function () {
      navigator.serviceWorker.register('sw.js').catch(function () { /* degrade silently if SW unavailable */ });
    });
  }

  window.addEventListener('scroll', onScroll, { passive: true });
})();

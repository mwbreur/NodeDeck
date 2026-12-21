/* notify.js — notification delivery + policy (issue #9, roadmap Phase 4).
 *
 * Sends status-change alerts to self-hosted webhook targets — ntfy, Gotify and
 * a generic JSON webhook — with quiet hours, per-service mute, a latency
 * threshold and a consecutive-failure threshold, plus a "test" button.
 * Dependency-free vanilla ES6, one namespace on globalThis: NodeDeckNotify.
 *
 * Browser-only mode caveat: webhook credentials live in this browser's
 * localStorage only (there is no server to encrypt them). Use low-privilege
 * tokens. Delivery is best-effort — a failed send never breaks the dashboard.
 *
 * The policy and payload functions are pure and unit-testable without a
 * browser (tests/notify.test.js loads this file into node via vm).
 */
(function () {
  'use strict';
  var root = (typeof window !== 'undefined') ? window : globalThis;
  var NS = root.NodeDeckNotify = root.NodeDeckNotify || {};

  var STORE_KEY = 'nodedeck-notify-v1';
  var LATENCY_DEDUPE_MS = 3600000; /* don't re-alert a slow service hourly */

  var DEFAULT_CFG = {
    ntfy: { enabled: false, url: '', topic: '', priority: 3 },
    gotify: { enabled: false, url: '', token: '', priority: 3 },
    generic: { enabled: false, url: '' },
    quiet: { enabled: false, startHour: 22, endHour: 7 },
    latencyThresholdMs: 0,
    failThreshold: 0,
    mute: []
  };

  /* runtime state (not persisted): last observed state + consecutive failures */
  var lastStates = {};
  var failCounts = {};
  var lastLatencyAlert = {};

  function isBad(s) { return s === 'down' || s === 'unreach'; }
  function isUp(s) { return s === 'up'; }
  function clampInt(v, lo, hi, dflt) {
    var n = parseInt(v, 10);
    if (isNaN(n)) return dflt;
    return Math.max(lo, Math.min(hi, n));
  }

  /* ---------------------------------------------------------------- policy */

  /* Quiet hours in LOCAL time. start===end means disabled. start>end wraps
   * overnight (e.g. 22 -> 7 is quiet from 22:00 to 07:00). */
  function isQuietHours(nowMs, quiet) {
    if (!quiet || !quiet.enabled) return false;
    var start = parseInt(quiet.startHour, 10);
    var end = parseInt(quiet.endHour, 10);
    if (isNaN(start) || isNaN(end) || start === end) return false;
    var hour = new Date(nowMs).getHours();
    if (start < end) return hour >= start && hour < end;
    return hour >= start || hour < end; /* overnight wrap */
  }

  /* Decide whether a status transition should be delivered. Pure. */
  function decide(ctx) {
    var cfg = ctx.cfg || {};
    if (!ctx.transitioned) return { deliver: false, reason: 'no-transition' };
    if (ctx.muted) return { deliver: false, reason: 'muted' };
    if (ctx.quiet) return { deliver: false, reason: 'quiet-hours' };
    if (ctx.recovered) return { deliver: true, reason: 'recovered' };
    if (ctx.toBad) {
      var ft = parseInt(cfg.failThreshold, 10) || 0;
      if (ft > 0 && (ctx.failCount || 0) < ft) return { deliver: false, reason: 'below-fail-threshold' };
      return { deliver: true, reason: 'status-bad' };
    }
    return { deliver: false, reason: 'no-transition' };
  }

  /* A service that is up but slow deserves its own alert. Pure. */
  function latencyAlert(latencyMs, cfg) {
    var t = parseInt(cfg && cfg.latencyThresholdMs, 10) || 0;
    return t > 0 && latencyMs != null && latencyMs >= t;
  }

  /* --------------------------------------------------------------- payloads */

  function trimSlash(s) { return String(s || '').replace(/\/+$/, ''); }

  function buildNtfy(baseUrl, topic, title, message, priority) {
    return {
      method: 'POST',
      url: trimSlash(baseUrl) + '/' + String(topic || '').replace(/^\/+/, ''),
      headers: {
        'Title': String(title || ''),
        'Priority': String(clampInt(priority, 1, 5, 3)),
        'Content-Type': 'text/plain'
      },
      body: String(message || '')
    };
  }

  function buildGotify(baseUrl, token, title, message, priority) {
    return {
      method: 'POST',
      url: trimSlash(baseUrl) + '/message',
      headers: {
        'X-Gotify-Token': String(token || ''),
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        title: String(title || ''),
        message: String(message || ''),
        priority: clampInt(priority, 1, 10, 5)
      })
    };
  }

  function buildGeneric(baseUrl, title, message) {
    return {
      method: 'POST',
      url: String(baseUrl || ''),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: String(title || ''), message: String(message || ''), source: 'nodedeck' })
    };
  }

  /* ----------------------------------------------------------------- config */

  function getConfig() {
    var cfg = JSON.parse(JSON.stringify(DEFAULT_CFG));
    try {
      var raw = root.localStorage && root.localStorage.getItem(STORE_KEY);
      if (!raw) return cfg;
      var p = JSON.parse(raw);
      if (p && typeof p === 'object') {
        if (p.ntfy) cfg.ntfy = Object.assign({}, DEFAULT_CFG.ntfy, p.ntfy);
        if (p.gotify) cfg.gotify = Object.assign({}, DEFAULT_CFG.gotify, p.gotify);
        if (p.generic) cfg.generic = Object.assign({}, DEFAULT_CFG.generic, p.generic);
        if (p.quiet) cfg.quiet = Object.assign({}, DEFAULT_CFG.quiet, p.quiet);
        cfg.latencyThresholdMs = clampInt(p.latencyThresholdMs, 0, 600000, 0);
        cfg.failThreshold = clampInt(p.failThreshold, 0, 50, 0);
        if (Array.isArray(p.mute)) cfg.mute = p.mute.slice(0, 200);
      }
    } catch { /* corrupt storage -> defaults */ }
    return cfg;
  }

  function setConfig(cfg) {
    try { root.localStorage.setItem(STORE_KEY, JSON.stringify(cfg)); } catch { /* storage full/blocked */ }
  }

  function isQuietNow() { return isQuietHours(Date.now(), getConfig().quiet); }

  /* ---------------------------------------------------------------- delivery */

  var SEND_TIMEOUT_MS = 5000; /* issue #80: no send may hang forever */

  function send(req) {
    if (!req || !req.url) return Promise.resolve(false);
    var ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, SEND_TIMEOUT_MS) : null;
    return fetch(req.url, {
      method: req.method, headers: req.headers, body: req.body,
      signal: ctrl ? ctrl.signal : undefined
    })
      .then(function (r) { return r.ok; })
      .catch(function () { return false; })
      .then(function (ok) { if (timer) clearTimeout(timer); return ok; });
  }

  function requestsFor(cfg, title, message) {
    var reqs = [];
    if (cfg.ntfy.enabled && cfg.ntfy.url && cfg.ntfy.topic) {
      reqs.push(buildNtfy(cfg.ntfy.url, cfg.ntfy.topic, title, message, cfg.ntfy.priority));
    }
    if (cfg.gotify.enabled && cfg.gotify.url && cfg.gotify.token) {
      reqs.push(buildGotify(cfg.gotify.url, cfg.gotify.token, title, message, cfg.gotify.priority));
    }
    if (cfg.generic.enabled && cfg.generic.url) {
      reqs.push(buildGeneric(cfg.generic.url, title, message));
    }
    return reqs;
  }

  function deliverToTargets(title, message) {
    var reqs = requestsFor(getConfig(), title, message);
    /* Issue #80: count actually-ok sends, not requested targets. */
    return Promise.all(reqs.map(send)).then(function (results) {
      return results.filter(Boolean).length;
    });
  }

  /* Called from the probe path on every observation. Tracks transitions and
   * consecutive failures, applies policy, then delivers. */
  function onStatusChange(id, name, state, latencyMs) {
    if (!id || !state) return 0;
    var cfg = getConfig();
    var prev = lastStates[id];
    lastStates[id] = state;
    if (isBad(state)) failCounts[id] = (failCounts[id] || 0) + 1;
    else if (isUp(state)) failCounts[id] = 0;

    var transitioned = prev !== undefined && prev !== state;
    var toBad = transitioned && isBad(state) && !isBad(prev);
    var recovered = transitioned && isUp(state) && isBad(prev);
    var muted = (cfg.mute || []).indexOf(id) !== -1 || (cfg.mute || []).indexOf(name) !== -1;
    var quiet = isQuietHours(Date.now(), cfg.quiet);

    var d = decide({
      transitioned: transitioned, toBad: toBad, recovered: recovered,
      muted: muted, quiet: quiet, failCount: failCounts[id] || 0, cfg: cfg
    });

    var pending = [];
    if (d.deliver) {
      var label = name || id;
      var title = (toBad ? 'NodeDeck: ' + label + ' is ' + state : 'NodeDeck: ' + label + ' recovered');
      var message = label + ' ' + (toBad ? 'went ' + state : 'is back up') +
        (latencyMs != null ? ' (latency ' + Math.round(latencyMs) + 'ms)' : '');
      pending.push(deliverToTargets(title, message));
    }

    /* slow-but-up alert, deduped per service */
    if (isUp(state) && latencyAlert(latencyMs, cfg)) {
      var last = lastLatencyAlert[id] || 0;
      if (Date.now() - last > LATENCY_DEDUPE_MS) {
        lastLatencyAlert[id] = Date.now();
        pending.push(deliverToTargets('NodeDeck: ' + (name || id) + ' is slow',
          (name || id) + ' responded in ' + Math.round(latencyMs) + 'ms (threshold ' + cfg.latencyThresholdMs + 'ms'));
      }
    }
    if (!pending.length) return 0;
    /* Issue #80: resolves with the number of successful sends. */
    return Promise.all(pending).then(function (counts) {
      return counts.reduce(function (a, b) { return a + b; }, 0);
    });
  }

  /* Send a test notification to every enabled target, ignoring quiet/mute. */
  function test() {
    var reqs = requestsFor(getConfig(), 'NodeDeck test', 'This is a test notification from NodeDeck.');
    if (!reqs.length) return Promise.resolve({ requested: 0, ok: 0 });
    return Promise.all(reqs.map(send)).then(function (results) {
      return { requested: reqs.length, ok: results.filter(Boolean).length };
    });
  }

  /* ------------------------------------------------------------------ UI */

  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) { node.setAttribute(k, attrs[k]); });
    (children || []).forEach(function (c) { node.appendChild(c); });
    return node;
  }
  function text(t) { return document.createTextNode(t); }

  function field(label, input) {
    var wrap = el('div', { 'class': 'admin-field' });
    wrap.appendChild(el('label', {}, [text(label)]));
    wrap.appendChild(input);
    return wrap;
  }
  function input(type, value, placeholder) {
    var i = el('input', { type: type });
    if (value != null && value !== '') i.value = String(value);
    if (placeholder) i.setAttribute('placeholder', placeholder);
    return i;
  }

  /* Build the Alerts settings panel. Services for the mute list come from the
   * live card grid (data-svc ids). */
  function buildSettings(panel) {
    if (!panel) return;
    var cfg = getConfig();
    panel.textContent = '';

    panel.appendChild(el('p', { 'class': 'admin-hint' }, [text(
      'Push status changes to your own notification targets. Credentials stay in this browser only — use low-privilege tokens. Delivery is best-effort.'
    )]));

    /* ntfy */
    var ntfyOn = el('input', { type: 'checkbox', id: 'ntf-on' }); ntfyOn.checked = !!cfg.ntfy.enabled;
    var ntfyUrl = input('text', cfg.ntfy.url, 'https://ntfy.sh');
    var ntfyTopic = input('text', cfg.ntfy.topic, 'my-secret-topic');
    var ntfyPrio = input('number', cfg.ntfy.priority, '1-5');
    panel.appendChild(el('p', { 'class': 'admin-note' }, [text('ntfy.sh')]));
    panel.appendChild(field('Enabled', ntfyOn));
    panel.appendChild(field('Server URL', ntfyUrl));
    panel.appendChild(field('Topic', ntfyTopic));
    panel.appendChild(field('Priority (1-5)', ntfyPrio));

    /* Gotify */
    var gOn = el('input', { type: 'checkbox', id: 'gotify-on' }); gOn.checked = !!cfg.gotify.enabled;
    var gUrl = input('text', cfg.gotify.url, 'https://gotify.example');
    var gToken = input('text', cfg.gotify.token, 'app token');
    var gPrio = input('number', cfg.gotify.priority, '1-10');
    panel.appendChild(el('p', { 'class': 'admin-note' }, [text('Gotify')]));
    panel.appendChild(field('Enabled', gOn));
    panel.appendChild(field('Server URL', gUrl));
    panel.appendChild(field('Token', gToken));
    panel.appendChild(field('Priority (1-10)', gPrio));

    /* generic webhook */
    var wOn = el('input', { type: 'checkbox', id: 'webhook-on' }); wOn.checked = !!cfg.generic.enabled;
    var wUrl = input('text', cfg.generic.url, 'https://hook.example/notify');
    panel.appendChild(el('p', { 'class': 'admin-note' }, [text('Generic webhook (JSON POST)')]));
    panel.appendChild(field('Enabled', wOn));
    panel.appendChild(field('URL', wUrl));

    /* quiet hours */
    var qOn = el('input', { type: 'checkbox', id: 'quiet-on' }); qOn.checked = !!cfg.quiet.enabled;
    var qStart = input('number', cfg.quiet.startHour, '0-23');
    var qEnd = input('number', cfg.quiet.endHour, '0-23');
    panel.appendChild(el('p', { 'class': 'admin-note' }, [text('Quiet hours (local time) — suppress alerts')]));
    panel.appendChild(field('Enabled', qOn));
    panel.appendChild(field('Start hour', qStart));
    panel.appendChild(field('End hour', qEnd));

    /* thresholds */
    var lat = input('number', cfg.latencyThresholdMs, '0 = off');
    var fail = input('number', cfg.failThreshold, '0 = off');
    panel.appendChild(el('p', { 'class': 'admin-note' }, [text('Thresholds')]));
    panel.appendChild(field('Latency alert (ms, 0=off)', lat));
    panel.appendChild(field('Consecutive failures before alerting (0=off)', fail));

    /* mute list from live cards */
    var muteWrap = el('div', { 'class': 'admin-field', style: 'grid-column: 1 / -1' });
    muteWrap.appendChild(el('label', {}, [text('Muted services')]));
    var cards = document.querySelectorAll('.card[data-svc]');
    if (!cards.length) {
      muteWrap.appendChild(el('p', { 'class': 'admin-note' }, [text('No services loaded.')]));
    } else {
      cards.forEach(function (card) {
        var id = card.getAttribute('data-svc');
        var name = ((card.querySelector('.card-name') || {}).textContent || id).trim();
        var row = el('label', { 'class': 'admin-note', style: 'display:block;margin:2px 0' });
        var cb = el('input', { type: 'checkbox', 'data-mute-id': id });
        cb.checked = (cfg.mute || []).indexOf(id) !== -1 || (cfg.mute || []).indexOf(name) !== -1;
        row.appendChild(cb);
        row.appendChild(text(' ' + name));
        muteWrap.appendChild(row);
      });
    }
    panel.appendChild(muteWrap);

    /* actions */
    var actions = el('div', { style: 'display:flex;gap:8px;margin-top:12px' });
    var testBtn = el('button', { 'class': 'admin-btn ghost', type: 'button', id: 'notify-test' }, [text('Send test')]);
    var saveBtn = el('button', { 'class': 'admin-btn', type: 'button', id: 'notify-save' }, [text('Save notification settings')]);
    actions.appendChild(testBtn);
    actions.appendChild(saveBtn);
    panel.appendChild(actions);

    testBtn.addEventListener('click', function () {
      /* Issue #80: report actually-delivered sends, and never leave the
         button stuck while requests are in flight. */
      testBtn.disabled = true;
      test().then(function (r) {
        testBtn.textContent = r.ok > 0
          ? 'Sent to ' + r.ok + ' of ' + r.requested + ' target(s)'
          : 'No delivery — check target URLs and tokens';
        testBtn.disabled = false;
      });
    });
    saveBtn.addEventListener('click', function () {
      var next = {
        ntfy: { enabled: ntfyOn.checked, url: ntfyUrl.value.trim(), topic: ntfyTopic.value.trim(), priority: clampInt(ntfyPrio.value, 1, 5, 3) },
        gotify: { enabled: gOn.checked, url: gUrl.value.trim(), token: gToken.value.trim(), priority: clampInt(gPrio.value, 1, 10, 5) },
        generic: { enabled: wOn.checked, url: wUrl.value.trim() },
        quiet: { enabled: qOn.checked, startHour: clampInt(qStart.value, 0, 23, 22), endHour: clampInt(qEnd.value, 0, 23, 7) },
        latencyThresholdMs: clampInt(lat.value, 0, 600000, 0),
        failThreshold: clampInt(fail.value, 0, 50, 0),
        mute: Array.prototype.map.call(panel.querySelectorAll('input[data-mute-id]:checked'), function (cb) { return cb.getAttribute('data-mute-id'); })
      };
      setConfig(next);
      saveBtn.textContent = 'Saved';
    });
  }

  NS.getConfig = getConfig;
  NS.setConfig = setConfig;
  NS.isQuietHours = isQuietHours;
  NS.isQuietNow = isQuietNow;
  NS.decide = decide;
  NS.latencyAlert = latencyAlert;
  NS.buildNtfy = buildNtfy;
  NS.buildGotify = buildGotify;
  NS.buildGeneric = buildGeneric;
  NS.requestsFor = requestsFor;
  NS.send = send;
  NS.deliverToTargets = deliverToTargets;
  NS.SEND_TIMEOUT_MS = SEND_TIMEOUT_MS;
  NS.onStatusChange = onStatusChange;
  NS.test = test;
  NS.buildSettings = buildSettings;
})();
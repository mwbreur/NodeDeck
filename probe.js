/* ============================================================
   NodeDeck // probe.js — honest service reachability probing
   Dependency-free, vanilla ES6, no build step. One namespace:
   window.NodeDeckProbe. Works from file:// and https.

   States (honest 4-state model):
     'up'      — endpoint answered with an OK status
     'down'    — endpoint answered but with an error status
     'unreach' — unreachable FROM THIS BROWSER (CORS / mixed-content /
                 network / timeout). We cannot confirm up or down, so we
                 never claim a service is "down" when the browser simply
                 could not see it.
     'unknown' — no URL to probe
   ============================================================ */
(function () {
  'use strict';

  var NS = window.NodeDeckProbe = window.NodeDeckProbe || {};
  var DEFAULT_TIMEOUT = 5000;
  var DEFAULT_CONCURRENCY = 6; /* bounded pool default — gentle for small single-node homelabs */

  function nowTs() { return Date.now(); }
  function perfNow() {
    return (window.performance && performance.now) ? performance.now() : Date.now();
  }

  /* Why did a fetch fail? Be honest about what the browser can and cannot see. */
  function classifyFailure(url, err) {
    // Mixed content: an https page probing an http:// target is blocked by the
    // browser before the request ever leaves — we genuinely cannot reach it.
    if (window.location && location.protocol === 'https:' && /^http:\/\//i.test(url || '')) return 'unreach';
    if (err && err.name === 'AbortError') return 'unreach'; // timed out
    // CORS / network refusal: the request may have succeeded server-side but the
    // browser cannot read the response, so we cannot confirm up OR down.
    return 'unreach';
  }

  /* ============================================================
     Issue #26 — monitoring hardening: bounded probe concurrency,
     jittered scheduling, failure-streak/recovery tracking, metrics
     and clean shutdown. All additive; probeOne/classifyFailure
     signatures are unchanged.
     ============================================================ */

  /* Scheduler/probe diagnostics: expose queue occupancy and cycle timing so
     slow cycles can be diagnosed rather than guessed at. */
  var counters = { inFlight: 0, queued: 0, cycles: 0, lastCycleMs: null, failures: 0, recoveries: 0 };

  function metrics() {
    return {
      inFlight: counters.inFlight,
      queued: counters.queued,
      cycles: counters.cycles,
      lastCycleMs: counters.lastCycleMs,
      failures: counters.failures,
      recoveries: counters.recoveries
    };
  }

  /* noteCycle(durationMs): the caller (app.js) measures one full probe cycle
     and feeds it here. cycles counts completed cycles, lastCycleMs the latest. */
  function noteCycle(durationMs) {
    counters.cycles++;
    counters.lastCycleMs = (typeof durationMs === 'number' && isFinite(durationMs)) ? Math.round(durationMs) : null;
  }

  /* runPool(items, worker, concurrency) -> Promise resolving when every item
     has run. At most `concurrency` workers run simultaneously; a slow item
     holds its slot only until its own probe timeout fires, so one slow
     service cannot starve the rest of the fleet. worker(item) may return a
     Promise or nothing. */
  function runPool(items, worker, concurrency) {
    var list = Array.isArray(items) ? items.slice() : [];
    var limit = (typeof concurrency === 'number' && concurrency > 0) ? Math.floor(concurrency) : DEFAULT_CONCURRENCY;
    var index = 0;
    var running = 0;
    return new Promise(function (resolve) {
      function pumpCounters() {
        counters.inFlight = running;
        counters.queued = Math.max(0, list.length - index);
      }
      function finish() {
        counters.inFlight = 0;
        counters.queued = 0;
        resolve(list);
      }
      function launch() {
        while (running < limit && index < list.length) {
          var item = list[index];
          index++;
          running++;
          pumpCounters();
          var result;
          try { result = worker(item); } catch (err) { result = Promise.reject(err); }
          Promise.resolve(result).then(settle, settle);
        }
        if (running === 0 && index >= list.length) finish();
      }
      function settle() {
        running--;
        pumpCounters();
        if (running === 0 && index >= list.length) finish();
        else launch();
      }
      if (!list.length) { finish(); return; }
      launch();
    });
  }

  /* createStreakTracker() -> { record(id, state, ts?, latencyMs?), info(id), snapshot() }
     Per-service consecutive-failure streaks plus last-known-good preservation.
     'up' resets the streak and stores lastGood; 'down'/'unreach' extend the
     streak (the states themselves stay distinct — never merged into one bucket).
     'recovered' flips true on the first 'up' after a streak: an explicit
     recovery transition, not inferred from colour. 'unknown' changes nothing. */
  function createStreakTracker() {
    var map = Object.create(null);
    function entryFor(id) {
      if (!map[id]) map[id] = { consecutiveFailures: 0, lastGood: null, recovered: false };
      return map[id];
    }
    function record(id, state, ts, latencyMs) {
      var e = entryFor(id);
      if (state === 'up') {
        if (e.consecutiveFailures > 0) { e.recovered = true; counters.recoveries++; }
        e.consecutiveFailures = 0;
        e.lastGood = { state: 'up', ts: (typeof ts === 'number' ? ts : nowTs()), latencyMs: (latencyMs == null ? null : latencyMs) };
      } else if (state === 'down' || state === 'unreach') {
        e.consecutiveFailures++;
        e.recovered = false;
        counters.failures++;
      }
      return e;
    }
    function info(id) { return map[id] || null; }
    function snapshot() {
      var out = Object.create(null);
      Object.keys(map).forEach(function (k) {
        var e = map[k];
        out[k] = {
          consecutiveFailures: e.consecutiveFailures,
          lastGood: e.lastGood ? { state: e.lastGood.state, ts: e.lastGood.ts, latencyMs: e.lastGood.latencyMs } : null,
          recovered: e.recovered
        };
      });
      return out;
    }
    return { record: record, info: info, snapshot: snapshot };
  }

  /* boundedJitter(baseMs, fraction, rng?) -> integer ms offset within
     ±fraction*baseMs. Spreads scheduled cycles so many services do not fire
     in synchronized bursts. rng is injectable for deterministic tests
     (defaults to Math.random). */
  function boundedJitter(baseMs, fraction, rng) {
    var base = Number(baseMs);
    if (!isFinite(base) || base <= 0) return 0;
    var frac = (typeof fraction === 'number' && isFinite(fraction)) ? Math.min(Math.abs(fraction), 1) : 0;
    var rand = (typeof rng === 'function') ? rng : Math.random;
    var u = Number(rand());
    if (!isFinite(u)) u = 0.5;
    u = Math.min(Math.max(u, 0), 1);
    return Math.round((u * 2 - 1) * frac * base);
  }

  /* shutdown(): idempotent. Aborts every in-flight probe (AbortControllers and
     timeout timers are tracked here) and stops further probing. probeOne calls
     after shutdown report 'unreach' with mode 'shutdown' — honest: we
     deliberately stopped, so we cannot confirm reachability either way, and
     the cb-exactly-once contract still holds. */
  var shutDown = false;
  var activeCtrls = [];
  var activeTimers = [];

  function dropActive(ctrl, timer) {
    var i = activeCtrls.indexOf(ctrl);
    if (i !== -1) activeCtrls.splice(i, 1);
    var j = activeTimers.indexOf(timer);
    if (j !== -1) activeTimers.splice(j, 1);
  }

  function shutdown() {
    if (shutDown) return;
    shutDown = true;
    for (var i = 0; i < activeTimers.length; i++) clearTimeout(activeTimers[i]);
    for (var j = 0; j < activeCtrls.length; j++) {
      try { activeCtrls[j].abort(); } catch { /* already aborted */ }
    }
    activeCtrls = [];
    activeTimers = [];
    counters.inFlight = 0;
    counters.queued = 0;
  }

  /* probeOne(svc, cb)
     svc   = { id, url, timeout? }   timeout in ms (default 5000)
     cb    = function ({ id, state, latencyMs, mode, ts })
     Always calls cb exactly once. */
  function probeOne(svc, cb) {
    svc = svc || {};
    var id = svc.id;
    var url = svc.url;

    if (!url || typeof url !== 'string') {
      if (cb) cb({ id: id, state: 'unknown', latencyMs: null, mode: 'none', ts: nowTs() });
      return;
    }

    if (shutDown) {
      // Probing was deliberately stopped (page teardown). Report honestly
      // instead of silently skipping; cb still fires exactly once.
      if (cb) cb({ id: id, state: 'unreach', latencyMs: null, mode: 'shutdown', ts: nowTs() });
      return;
    }

    var timeout = (typeof svc.timeout === 'number' && svc.timeout > 0) ? svc.timeout : DEFAULT_TIMEOUT;
    var start = perfNow();
    var ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, timeout);
    if (ctrl) activeCtrls.push(ctrl);
    activeTimers.push(timer);
    var done = false;

    function finish(state, latencyMs) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      dropActive(ctrl, timer);
      if (cb) cb({ id: id, state: state, latencyMs: latencyMs, mode: 'fetch', ts: nowTs() });
    }

    try {
      fetch(url, ctrl
        ? { signal: ctrl.signal, cache: 'no-store', mode: 'cors' }
        : { cache: 'no-store' })
        .then(function (res) {
          // Any HTTP response means the endpoint answered: ok -> up, error status -> down.
          finish(res.ok ? 'up' : 'down', Math.round(perfNow() - start));
        })
        .catch(function (err) {
          finish(classifyFailure(url, err), Math.round(perfNow() - start));
        });
    } catch {
     finish('unreach', null);
    }
  }

  NS.probeOne = probeOne;
  NS.classifyFailure = classifyFailure;
  NS.runPool = runPool;
  NS.createStreakTracker = createStreakTracker;
  NS.boundedJitter = boundedJitter;
  NS.metrics = metrics;
  NS.noteCycle = noteCycle;
  NS.shutdown = shutdown;
  NS.DEFAULT_CONCURRENCY = DEFAULT_CONCURRENCY;
})();
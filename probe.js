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

    var timeout = (typeof svc.timeout === 'number' && svc.timeout > 0) ? svc.timeout : DEFAULT_TIMEOUT;
    var start = perfNow();
    var ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, timeout);
    var done = false;

    function finish(state, latencyMs) {
      if (done) return;
      done = true;
      clearTimeout(timer);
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
    } catch (e) {
      finish('unreach', null);
    }
  }

  NS.probeOne = probeOne;
  NS.classifyFailure = classifyFailure;
})();
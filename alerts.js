/* alerts.js — status-change notifications (mirrors Uptime Kuma's alerting).
 * Fires a browser Notification when a service transitions INTO a bad state
 * (down / unreach) or RECOVERS to up from a bad state. Opt-in via the header
 * bell toggle; permission is requested on first enable. Everything is
 * defensive — a missing or blocked Notification API degrades to a no-op so the
 * dashboard never breaks because alerts are unavailable. */
(function () {
  'use strict';

  var ENABLE_KEY = 'nodedeck-alerts-v1';
  var lastStates = {}; /* in-memory: name -> last observed state (resets per page load, so no spurious "recovery" on reload) */
  var BAD = { down: true, unreach: true };

  function supported() {
    return typeof window !== 'undefined' && 'Notification' in window;
  }

  function isEnabled() {
    try { return localStorage.getItem(ENABLE_KEY) === '1'; } catch { return false; }
  }

  function setEnabled(on) {
    try { localStorage.setItem(ENABLE_KEY, on ? '1' : '0'); } catch { /* storage may be unavailable (private mode) */ }
  }

  function permission() {
    return supported() ? Notification.permission : 'denied';
  }

  /* Ask for permission (must be called from a user gesture). Resolves to
   * true only when permission is actually granted. */
  function enable() {
    return new Promise(function (resolve) {
      if (!supported()) { resolve(false); return; }
      if (Notification.permission === 'granted') { setEnabled(true); resolve(true); return; }
      if (Notification.permission === 'denied') { resolve(false); return; }
      var p;
      try { p = Notification.requestPermission(); } catch { resolve(false); return; }
      var done = function (res) {
        var perm = res || Notification.permission;
        var ok = perm === 'granted';
        setEnabled(ok);
        resolve(ok);
      };
      if (p && typeof p.then === 'function') p.then(done, function () { done(Notification.permission); });
      else done(p || Notification.permission);
    });
  }

  function disable() {
    setEnabled(false);
  }

  function notify(title, body) {
    if (!supported() || Notification.permission !== 'granted') return;
    try {
      var n = new Notification(title, {
        body: body,
        tag: 'nodedeck-status',
        icon: 'icons/nodedeck-icon-192.png'
      });
      /* Auto-close so alerts don't pile up in the notification tray. */
      setTimeout(function () { try { n.close(); } catch { /* ignore close failure */ } }, 6000);
    } catch { /* Notification construction can throw in some contexts */ }
  }

  /* Called from the probe callback with the service name and its new state.
   * Only notifies on real transitions; the first observation is skipped. */
  function check(name, state) {
    if (!name || !state) return;
    if (!isEnabled()) return;
    var prev = lastStates[name];
    lastStates[name] = state;
    if (prev === undefined || prev === state) return; /* nothing changed yet */
    /* Quiet hours (configured in the Alerts admin tab) suppress browser alerts too. */
    if (window.NodeDeckNotify && window.NodeDeckNotify.isQuietNow()) return;
    if (BAD[state] && !BAD[prev]) {
      notify('\u26a0 ' + name + ' is ' + (state === 'down' ? 'down' : 'unreachable'),
        'NodeDeck probe reported a status change.');
    } else if (state === 'up' && BAD[prev]) {
      notify('\u2713 ' + name + ' is back up', 'NodeDeck probe reported recovery.');
    }
  }

  window.NodeDeckAlerts = {
    supported: supported,
    isEnabled: isEnabled,
    enable: enable,
    disable: disable,
    permission: permission,
    check: check
  };
})();
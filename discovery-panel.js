/* Issue #46 — read-only mDNS + SSDP discovery (UI layer, DOM wiring).
 *
 * Pure parsing/formatting helpers live in discovery-lib.js (unit-tested under
 * tests/discovery-panel.test.js). This file only wires DOM, mirroring the
 * assistant-panel.js conventions: buildSettings(panel) renders once, open(panel)
 * builds + refreshes. Every server value is inserted with textContent — never
 * innerHTML. Discovery is read-only: announcements are listed with provenance
 * (source badge, device name, host:port, service type, last seen) and only become
 * services after the operator clicks "Propose as service" and then confirms.
 *
 * Backend endpoints consumed (issue #46, owned by the backend half):
 *   GET  /api/v1/discovery/announcements  -> { enabled, entries: [announcement] }
 *   PUT  /api/v1/discovery/settings       -> { enabled }  (toggle persistence)
 *   POST /api/v1/discovery/propose        -> { proposalId, service }
 *   POST /api/v1/discovery/enable         -> { ok, service }  (user confirmation)
 */
(function () {
  'use strict';

  var NS = {};
  var POLL_INTERVAL_MS = 15000;
  var pollTimer = null;

  /* ---------- DOM wiring (browser only) ---------- */

  if (typeof document === 'undefined') return;

  var LIB = (typeof window !== 'undefined' && window.NodeDeckDiscoveryLib) ? window.NodeDeckDiscoveryLib : null;

  function make(tag, attrs, text) {
    var el = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (key) { el.setAttribute(key, attrs[key]); });
    if (text != null) el.textContent = text;
    return el;
  }

  async function api(method, path, body) {
    var init = { method: method, headers: {} };
    if (body != null) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    var res = await fetch(path, init);
    var json = null;
    try {
      json = await res.json();
    } catch {
      // Non-JSON body (e.g. empty 204): stays null.
    }
    if (!res.ok) {
      throw new Error((json && (json.message || json.error)) || ('HTTP ' + res.status));
    }
    return json;
  }

  function setStatus(el, text, isError) {
    if (!el) return;
    el.textContent = text;
    el.classList.toggle('is-error', Boolean(isError));
  }

  function errorText(error) {
    if (!error) return 'Unknown error';
    if (error.message) return String(error.message);
    return String(error);
  }

  function buildSettings(panel) {
    if (!panel || panel.getAttribute('data-discovery-built') === '1') return;
    panel.setAttribute('data-discovery-built', '1');

    panel.appendChild(make('p', { 'class': 'admin-note' },
      'Read-only device discovery (issue #46). The server listens for mDNS and SSDP ' +
      'announcements on the local network and lists what it hears — it never connects to, ' +
      'probes or changes anything. Every host below carries its provenance (source, device ' +
      'name, address); a discovered host only becomes a service after you propose it and ' +
      'confirm it.'));

    /* --- toggle (persisted server-side via the settings mechanism) --- */
    var toggleRow = make('label', { 'class': 'disc-toggle' });
    var toggle = make('input', { id: 'discovery-enabled', type: 'checkbox' });
    toggleRow.appendChild(toggle);
    toggleRow.appendChild(make('span', {}, 'Discovery (mDNS + SSDP, read-only)'));
    panel.appendChild(toggleRow);

    var controls = make('div', { 'class': 'rule-form-actions' });
    var refreshBtn = make('button', { id: 'discovery-refresh', type: 'button', 'class': 'admin-btn sm ghost' }, 'Refresh');
    controls.appendChild(refreshBtn);
    panel.appendChild(controls);

    panel.appendChild(make('p', { 'class': 'admin-note', id: 'discovery-status', role: 'status' }, 'Loading announcements…'));
    panel.appendChild(make('div', { id: 'discovery-list', 'class': 'disc-list' }));

    toggle.addEventListener('change', async function () {
      try {
        await api('PUT', '/api/v1/discovery/settings', { enabled: toggle.checked });
        setStatus(document.getElementById('discovery-status'),
          toggle.checked ? 'Discovery enabled — listening for mDNS + SSDP announcements.'
                         : 'Discovery disabled.');
        refresh();
      } catch (err) {
        setStatus(document.getElementById('discovery-status'), errorText(err), true);
      }
    });

    refreshBtn.addEventListener('click', function () { refresh(); });
  }

  function renderList(entries) {
    var list = document.getElementById('discovery-list');
    if (!list || !LIB) return;
    var deduped = LIB.dedupeEntries(entries);
    var counts = LIB.summarizeEntries(entries);
    setStatus(document.getElementById('discovery-status'),
      counts.total === 0
        ? 'No announcements heard yet. Discovery is passive — devices announce on their own schedule.'
        : counts.total + ' host(s) · ' + counts.mdns + ' via mDNS · ' + counts.ssdp + ' via SSDP · '
          + counts.proposed + ' proposed');

    list.textContent = '';
    deduped.forEach(function (entry) {
      var row = make('div', { 'class': 'disc-row' });

      entry.sources.forEach(function (source) {
        row.appendChild(make('span', { 'class': 'disc-badge disc-badge-' + source }, LIB.sourceLabel(source)));
      });

      row.appendChild(make('span', { 'class': 'disc-name' }, entry.name));
      row.appendChild(make('span', { 'class': 'disc-addr' }, LIB.hostPortLabel(entry)));
      if (entry.serviceType) row.appendChild(make('span', { 'class': 'disc-svc' }, entry.serviceType));
      row.appendChild(make('span', { 'class': 'disc-last' }, LIB.formatLastSeen(entry.lastSeen)));

      var action = make('button', { 'class': 'admin-btn sm disc-propose', type: 'button' },
        entry.proposed ? 'Proposed — awaiting confirmation' : 'Propose as service');
      if (entry.proposed) {
        row.classList.add('is-proposed');
        action.disabled = true;
      } else {
        action.addEventListener('click', function () { propose(entry, action); });
      }
      row.appendChild(action);
      list.appendChild(row);
    });
  }

  async function propose(entry, button) {
    if (!LIB) return;
    button.disabled = true;
    try {
      await api('POST', '/api/v1/discovery/propose', LIB.proposalPayload(entry));
      button.textContent = 'Proposed — awaiting confirmation';
      button.disabled = true;
      var row = button.closest('.disc-row');
      if (row) row.classList.add('is-proposed');
      setStatus(document.getElementById('discovery-status'),
        'Proposed "' + entry.name + '" as a service — it stays marked as discovered until you confirm it.');
    } catch (err) {
      setStatus(document.getElementById('discovery-status'), errorText(err), true);
      button.disabled = false;
    }
  }

  async function refresh() {
    var status = document.getElementById('discovery-status');
    try {
      var result = await api('GET', '/api/v1/discovery/announcements');
      var toggle = document.getElementById('discovery-enabled');
      if (toggle && result && typeof result.enabled === 'boolean') toggle.checked = result.enabled;
      renderList((result && Array.isArray(result.entries)) ? result.entries : []);
    } catch (err) {
      setStatus(status, errorText(err), true);
    }
  }

  function startPolling() {
    if (pollTimer) return;
    pollTimer = setInterval(refresh, POLL_INTERVAL_MS);
  }

  NS.buildSettings = buildSettings;
  NS.open = function (panel) {
    buildSettings(panel);
    refresh();
    startPolling();
  };

  var root = (typeof window !== 'undefined') ? window : globalThis;
  root.NodeDeckDiscoveryPanel = NS;
})();

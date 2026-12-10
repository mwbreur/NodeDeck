/* integrations.js — NodeDeck widget & integration system (issue #7).
 * The contract is documented in docs/INTEGRATIONS.md.
 *
 * Widget state taxonomy — the dashboard must never confuse "can't see it"
 * with "it is broken":
 *   'up'          integration reachable and healthy
 *   'degraded'    reachable, but something is off (some containers down, etc.)
 *   'down'        reachable, service reports failure or timed out
 *   'unsupported' endpoint/shape not usable (auth required, wrong URL, unknown shape)
 *   'blocked'     unreachable from the browser (CORS or network) — use the local agent
 *   'disabled'    not enabled by the user
 *
* Security: credentials never appear in page source, URLs or localStorage.
* Tokens live only in *** (gitignored); the browser talks to the
* local agent, which injects them server-side. Base URLs are not secrets and
* may be stored in localStorage.
 *
 * Issue #24: a pairing token typed into the admin panel stays in this page's
 * memory only (never localStorage, never settings) and is sent to the local
 * agent as "Authorization: Bearer <token>" on agent-routed probes.
*/
(function () {
  'use strict';
  var root = typeof window !== 'undefined' ? window : globalThis;
  var NS = root.NodeDeckIntegrations = root.NodeDeckIntegrations || {};
  var STORE_KEY = 'nodedeck.integrations.v1';
  var PROBE_TIMEOUT_MS = 6000;
  var MAX_DETAILS = 6;
  /* Issue #24: session pairing token — memory only, discarded on reload. */
  var sessionPairingToken = '';

  function num(v) { return typeof v === 'number' && isFinite(v) ? v : null; }
  function str(v) { return v == null ? null : String(v); }
  function trimSlash(s) { return String(s || '').replace(/\/+$/, ''); }

  /* ---------- parsers (pure; fixtures live in tests/integrations.test.js) ----------
   * Each parser takes the raw vendor JSON and returns
   * { state, summary, details: [{label, value}] } or null when the shape is
   * unrecognised (-> 'unsupported'). Parsing is defensive: unknown fields are
   * ignored, missing fields degrade the summary, never throw. */

  /* Docker Engine API: GET /containers/json -> [{ Names, State, Status, Health }] */
  function parseDocker(json) {
    if (!Array.isArray(json)) return null;
    var running = 0, stopped = 0, unhealthy = 0, attention = [];
    for (var i = 0; i < json.length; i++) {
      var c = json[i];
      if (!c || typeof c !== 'object') continue;
      var name = (Array.isArray(c.Names) && c.Names[0]) ? String(c.Names[0]).replace(/^\//, '')
        : (c.Id ? String(c.Id).slice(0, 12) : '?');
      if (c.State === 'running') {
        running++;
        if (c.Health && c.Health.Status === 'unhealthy') { unhealthy++; attention.push(name + ' (unhealthy)'); }
      } else {
        stopped++;
        attention.push(name + ' (' + (str(c.State) || 'unknown') + ')');
      }
    }
    if (!json.length) return { state: 'up', summary: 'no containers', details: [] };
    var state = unhealthy ? 'degraded' : (stopped === 0 ? 'up' : (running > 0 ? 'degraded' : 'down'));
    var details = [
      { label: 'running', value: String(running) },
      { label: 'stopped', value: String(stopped) },
      { label: 'unhealthy', value: String(unhealthy) },
    ];
    if (attention.length) details.push({ label: 'attention', value: attention.slice(0, MAX_DETAILS).join(', ') });
    return { state: state, summary: running + '/' + json.length + ' containers running', details: details };
  }

  /* Proxmox VE API: GET /api2/json/cluster/status -> { data: [{ type, node, status }] } */
  function parseProxmox(json) {
    var data = (json && Array.isArray(json.data)) ? json.data : (Array.isArray(json) ? json : null);
    if (!data) return null;
    var nodes = data.filter(function (m) { return m && m.type === 'node'; });
    if (!nodes.length) return null;
    var online = nodes.filter(function (m) { return m.status === 'online'; });
    var state = online.length === nodes.length ? 'up' : (online.length > 0 ? 'degraded' : 'down');
    var details = nodes.slice(0, MAX_DETAILS).map(function (m) {
      return { label: str(m.node) || '?', value: str(m.status) || 'unknown' };
    });
    return { state: state, summary: online.length + '/' + nodes.length + ' nodes online', details: details };
  }

  /* TrueNAS API v2: GET /api/v2.0/system/general -> { hostname, version, ... } */
  function parseTrueNAS(json) {
    if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
    var hostname = str(json.hostname), version = str(json.version);
    if (!hostname && !version) return null; /* unrecognised shape */
    var details = [];
    if (hostname) details.push({ label: 'host', value: hostname });
    if (version) details.push({ label: 'version', value: version });
    return { state: 'up', summary: (hostname || 'TrueNAS') + (version ? ' · ' + version : ''), details: details };
  }

  /* Home Assistant: GET /api/ -> { message, version } */
  function parseHomeAssistant(json) {
    if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
    var version = str(json.version), message = str(json.message);
    if (!version && message !== 'Server running') return null;
    return {
      state: 'up',
      summary: 'HA ' + (version || '?') + (message ? ' — ' + message : ''),
      details: version ? [{ label: 'version', value: version }] : [],
    };
  }

  /* AdGuard Home: GET /control/stats -> { num_domains_blocked, num_domains_allowed, num_queries, ... } */
  function parseAdGuard(json) {
    if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
    var blocked = num(json.num_domains_blocked), allowed = num(json.num_domains_allowed), queries = num(json.num_queries);
    if (blocked == null && allowed == null && queries == null) return null;
    var details = [];
    if (blocked != null) details.push({ label: 'blocked', value: String(blocked) });
    if (allowed != null) details.push({ label: 'allowed', value: String(allowed) });
    if (queries != null) details.push({ label: 'queries', value: String(queries) });
    return { state: 'up', summary: (blocked != null ? blocked + ' domains blocked' : 'stats available'), details: details };
  }

  /* Pi-hole: v5 GET /api.php?summaryRaw -> { domains_blocked, queries_recent, ... }
   * (v6 stats shapes are accepted defensively via the same field names.) */
  function parsePihole(json) {
    if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
    var blocked = num(json.domains_blocked), queries = num(json.queries_recent) != null ? num(json.queries_recent) : num(json.queries_total);
    if (blocked == null && queries == null) return null;
    var details = [];
    if (blocked != null) details.push({ label: 'blocked', value: String(blocked) });
    if (queries != null) details.push({ label: 'queries', value: String(queries) });
    return { state: 'up', summary: (blocked != null ? blocked + ' domains blocked' : 'stats available'), details: details };
  }

  /* Jellyfin: GET /System/Info -> { ServerName, Version, ... } */
  function parseJellyfin(json) {
    if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
    var name = str(json.ServerName), version = str(json.Version);
    if (!name && !version) return null;
    var details = [];
    if (name) details.push({ label: 'server', value: name });
    if (version) details.push({ label: 'version', value: version });
    return { state: 'up', summary: (name || 'Jellyfin') + (version ? ' · ' + version : ''), details: details };
  }

  /* Generic contract (documented in docs/INTEGRATIONS.md §Generic widget):
   * { status: 'up'|'degraded'|'down', summary?: string, details?: [{label, value}] }
   * Used for the built-in generic adapter and as the normalised payload the
   * local agent returns for session-auth vendors (Synology, Uptime Kuma). */
  function parseGeneric(json) {
    if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
    if (json.status !== 'up' && json.status !== 'degraded' && json.status !== 'down') return null;
    var summary = str(json.summary) || json.status;
    var details = Array.isArray(json.details) ? json.details.filter(function (d) {
      return d && typeof d === 'object' && d.label != null;
    }).slice(0, MAX_DETAILS).map(function (d) { return { label: String(d.label), value: str(d.value) || '' }; }) : [];
    return { state: json.status, summary: summary, details: details };
  }

  /* ---------- integration manifest ----------
   * statusPath is appended to the base URL (direct mode) or to the agent's
   * per-integration baseUrl. requiresAgent: the vendor API needs session auth
   * or a websocket the browser cannot use — route it through the local agent. */
  var INTEGRATIONS = [
    { id: 'docker', name: 'Docker / Compose', docsUrl: 'https://docs.docker.com/engine/api/', statusPath: '/containers/json', parse: parseDocker },
    { id: 'proxmox', name: 'Proxmox VE', docsUrl: 'https://pve.proxmox.com/pve-docs/api-viewer/', statusPath: '/api2/json/cluster/status', parse: parseProxmox },
    { id: 'truenas', name: 'TrueNAS', docsUrl: 'https://www.truenas.com/docs/scale/scaleapi/', statusPath: '/api/v2.0/system/general', parse: parseTrueNAS },
    { id: 'homeassistant', name: 'Home Assistant', docsUrl: 'https://developers.home-assistant.io/docs/api/', statusPath: '/api/', parse: parseHomeAssistant },
    { id: 'adguard', name: 'AdGuard Home', docsUrl: 'https://github.com/AdguardTeam/AdGuardHome/wiki/API', statusPath: '/control/stats', parse: parseAdGuard },
    { id: 'pihole', name: 'Pi-hole', docsUrl: 'https://docs.pi-hole.net/api/', statusPath: '/api.php?summaryRaw', parse: parsePihole },
    { id: 'jellyfin', name: 'Jellyfin', docsUrl: '', statusPath: '/System/Info', parse: parseJellyfin },
    { id: 'synology', name: 'Synology (via agent)', docsUrl: 'https://github.com/synology/synology-api', statusPath: '', parse: parseGeneric, requiresAgent: true },
    { id: 'uptimekuma', name: 'Uptime Kuma (via agent)', docsUrl: 'https://github.com/louislam/uptime-kuma', statusPath: '', parse: parseGeneric, requiresAgent: true },
   { id: 'generic', name: 'Generic JSON widget', docsUrl: '', statusPath: '', parse: parseGeneric },
 ];
  /* ---------- capability / permission declarations (issue #18) ----------
   * Every adapter declares what it may do. Adapters are read-only by default
   * (status + metrics); an adapter that implements an action declares it in
   * `actions`. The SDK refuses any capability an adapter has not declared, so
   * an adapter can never invoke an undeclared capability. */
  INTEGRATIONS.forEach(function (i) {
    if (!i.capabilities) i.capabilities = { status: true, metrics: true, actions: [] };
    if (!i.permissions) i.permissions = ['read-status', 'read-metrics'];
  });

  function byId(id) {
    for (var i = 0; i < INTEGRATIONS.length; i++) if (INTEGRATIONS[i].id === id) return INTEGRATIONS[i];
    return null;
  }
  function capabilitiesOf(id) {
    var a = byId(id);
    return a && a.capabilities ? a.capabilities : null;
  }
  function canDo(id, capability) {
    var caps = capabilitiesOf(id);
    if (!caps) return false;
    if (capability === 'status') return !!caps.status;
    if (capability === 'metrics') return !!caps.metrics;
    if (capability === 'action') return Array.isArray(caps.actions) && caps.actions.length > 0;
    return false;
  }
  /* Throws for anything the adapter has not declared — the enforcement point. */
  function requireCapability(id, capability) {
    if (!canDo(id, capability)) {
      throw new Error('integration "' + id + '" does not declare capability "' + capability + '"');
    }
    return true;
  }
  function permissionsOf(id) {
    var a = byId(id);
    return a && a.permissions ? a.permissions.slice() : [];
  }

  /* ---------- failure classification (pure, testable) ----------
   * The distinction the issue demands: unsupported/CORS-blocked vs unhealthy. */
  function classify(status, err, timedOut) {
    if (timedOut) return { state: 'down', message: 'timed out after ' + PROBE_TIMEOUT_MS + ' ms' };
    if (status === 401 || status === 403) return { state: 'unsupported', message: 'credentials required — configure the local agent' };
    if (status === 404) return { state: 'unsupported', message: 'endpoint not found — check base URL / API version' };
    if (status === 502) return { state: 'down', message: 'agent could not reach the service' };
    if (status >= 500) return { state: 'down', message: 'server error HTTP ' + status };
    if (err) return { state: 'blocked', message: 'unreachable from the browser (CORS or network) — use the local agent' };
    return null;
  }

  /* ---------- probing (each integration fails independently) ---------- */
  function probe(id, settings, fetchImpl) {
    var integ = byId(id);
    var result = { id: id, state: 'unsupported', summary: '', details: [], message: '', updatedAt: null };
    if (!integ) { result.message = 'unknown integration'; return Promise.resolve(result); }
    var f = fetchImpl || (typeof fetch === 'function' ? fetch : null);
    if (!f) { result.message = 'no fetch available in this environment'; return Promise.resolve(result); }
    var s = settings || emptySettings();
    var url;
    if (s.agentUrl) {
      url = trimSlash(s.agentUrl) + '/status/' + id;
    } else {
      if (integ.requiresAgent) { result.message = integ.name + ' requires the local agent (session auth)'; return Promise.resolve(result); }
      var base = s.baseUrls && s.baseUrls[id];
      if (!base) { result.message = 'no base URL configured'; return Promise.resolve(result); }
      url = trimSlash(base) + integ.statusPath;
    }
    var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, PROBE_TIMEOUT_MS) : null;
    /* Pairing: present the session token only when routing through the agent. */
    var opts = {};
    if (ctrl) opts.signal = ctrl.signal;
    if (s.agentUrl && sessionPairingToken) opts.headers = { Authorization: 'Bearer ' + sessionPairingToken };
    return new Promise(function (resolve) {
      f(url, opts).then(function (res) {
        if (timer) clearTimeout(timer);
        var bad = classify(res.status, null, false);
        if (bad) { result.state = bad.state; result.message = bad.message; resolve(result); return; }
        res.json().then(function (json) {
          var parsed = integ.parse(json);
          if (!parsed) { result.state = 'unsupported'; result.message = 'unexpected response shape'; resolve(result); return; }
          result.state = parsed.state;
          result.summary = parsed.summary || '';
          result.details = parsed.details || [];
          result.updatedAt = Date.now();
          resolve(result);
        }, function () {
          result.state = 'unsupported';
          result.message = 'response is not JSON';
          resolve(result);
        });
      }, function (err) {
        if (timer) clearTimeout(timer);
        var timedOut = !!(err && (err.name === 'AbortError' || (ctrl && ctrl.signal && ctrl.signal.aborted)));
        var bad = classify(null, err, timedOut);
        result.state = bad ? bad.state : 'blocked';
        result.message = bad ? bad.message : 'probe failed';
        resolve(result);
      });
    });
  }

  /* probeAll: every enabled integration independently; one failure never
   * breaks the others (Promise.all over probes that never reject). */
  function probeAll(settings, fetchImpl) {
    var s = settings || emptySettings();
    var enabled = INTEGRATIONS.filter(function (i) { return s.enabled && s.enabled[i.id] === true; });
    return Promise.all(enabled.map(function (i) {
      return probe(i.id, s, fetchImpl).catch(function (err) {
        return { id: i.id, state: 'blocked', summary: '', details: [], message: String((err && err.message) || err), updatedAt: null };
      });
    }));
  }

  /* ---------- settings (no secrets — base URLs and toggles only) ---------- */
  function emptySettings() { return { agentUrl: '', enabled: {}, baseUrls: {} }; }

  function migrateSettings(raw) {
    if (!raw || typeof raw !== 'object') return emptySettings();
    var s = emptySettings();
    s.agentUrl = typeof raw.agentUrl === 'string' ? raw.agentUrl.trim() : '';
    if (raw.enabled && typeof raw.enabled === 'object') {
      INTEGRATIONS.forEach(function (i) { if (raw.enabled[i.id] === true) s.enabled[i.id] = true; });
    }
    if (raw.baseUrls && typeof raw.baseUrls === 'object') {
      INTEGRATIONS.forEach(function (i) {
        if (typeof raw.baseUrls[i.id] === 'string') s.baseUrls[i.id] = raw.baseUrls[i.id].trim();
      });
    }
    return s;
  }

  function loadSettings() {
    try { return migrateSettings(JSON.parse(root.localStorage.getItem(STORE_KEY))); } catch { return emptySettings(); }
  }

  function saveSettings(s) {
    try { root.localStorage.setItem(STORE_KEY, JSON.stringify(s)); return true; } catch { return false; }
  }

  /* ---------- admin UI ---------- */
  var STATE_CLASS = { up: 'st-up', degraded: 'st-degraded', down: 'st-down', unsupported: 'st-unsupported', blocked: 'st-blocked', disabled: 'st-disabled' };

  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function resultHTML(r) {
    var cls = STATE_CLASS[r.state] || 'st-disabled';
    var when = r.updatedAt ? ' · updated ' + new Date(r.updatedAt).toLocaleTimeString() : '';
    var summary = r.summary ? '<div class="int-summary">' + esc(r.summary) + '</div>' : '';
    var details = (r.details || []).map(function (d) {
      return '<span class="int-detail">' + esc(d.label) + ': ' + esc(d.value) + '</span>';
    }).join(' ');
    var msg = r.message ? '<div class="int-message">' + esc(r.message) + '</div>' : '';
    return '<span class="int-state ' + cls + '">' + esc(r.state) + when + '</span>' + summary +
      (details ? '<div class="int-details">' + details + '</div>' : '') + msg;
  }

  function buildSettings(panel) {
    if (!panel) return;
    var settings = loadSettings();
    var rows = INTEGRATIONS.map(function (i) {
      var enabled = settings.enabled[i.id] === true;
      var base = settings.baseUrls[i.id] || '';
      return '<div class="int-row" data-int="' + esc(i.id) + '">' +
        '<label class="int-enable"><input type="checkbox" data-role="enable"' + (enabled ? ' checked' : '') + '> ' +
        '<strong>' + esc(i.name) + '</strong></label>' +
        (i.docsUrl ? ' <a class="int-docs" href="' + esc(i.docsUrl) + '" target="_blank" rel="noopener">docs</a>' : '') +
        (i.requiresAgent ? ' <span class="int-badge">agent</span>' : '') +
        '<input class="int-base" type="text" data-role="base" placeholder="base URL, e.g. http://host:8006" value="' + esc(base) + '"' + (i.requiresAgent ? ' disabled' : '') + '>' +
        '<button class="admin-btn ghost sm" type="button" data-role="test">Test</button>' +
        '<div class="int-result" data-role="result"></div>' +
        '</div>';
    }).join('');
    panel.innerHTML =
      '<p>Credentials are never stored here: tokens live only in the local agent\'s config (gitignored). Base URLs are not secrets. ' +
      'The pairing token you type below lives only in this page\'s memory and is discarded on reload.</p>' +
      '<div class="int-agent">' +
      '<label>Local agent URL <input type="text" data-role="agent" placeholder="http://127.0.0.1:8792" value="' + esc(settings.agentUrl) + '"></label>' +
      '<label>Pairing token <input type="password" data-role="pairing" placeholder="session only — not saved" autocomplete="off"></label>' +
      '<span class="admin-note">Run <code>node agent/agent.js</code> on a host that can reach your services; the browser then never hits CORS walls or holds tokens.</span>' +
      '</div>' +
      '<div class="int-list">' + rows + '</div>';

    var agentInput = panel.querySelector('[data-role="agent"]');
    if (agentInput) agentInput.addEventListener('change', function () {
      settings.agentUrl = agentInput.value.trim();
      saveSettings(settings);
    });
    var pairingInput = panel.querySelector('[data-role="pairing"]');
    if (pairingInput) pairingInput.addEventListener('change', function () {
      sessionPairingToken = pairingInput.value.trim(); // memory only — never persisted
    });
    Array.prototype.slice.call(panel.querySelectorAll('.int-row')).forEach(function (row) {
      var id = row.getAttribute('data-int');
      var enable = row.querySelector('[data-role="enable"]');
      var base = row.querySelector('[data-role="base"]');
      var testBtn = row.querySelector('[data-role="test"]');
      var resultEl = row.querySelector('[data-role="result"]');
      if (enable) enable.addEventListener('change', function () {
        if (enable.checked) settings.enabled[id] = true; else delete settings.enabled[id];
        saveSettings(settings);
      });
      if (base) base.addEventListener('change', function () {
        var v = base.value.trim();
        if (v) settings.baseUrls[id] = v; else delete settings.baseUrls[id];
        saveSettings(settings);
      });
      if (testBtn) testBtn.addEventListener('click', function () {
        resultEl.innerHTML = '<span class="int-state st-disabled">probing…</span>';
        probe(id, settings).then(function (r) { resultEl.innerHTML = resultHTML(r); });
      });
    });
  }

  NS.VERSION = 1;
  NS.INTEGRATIONS = INTEGRATIONS;
  NS.byId = byId;
  NS.parseDocker = parseDocker;
  NS.parseProxmox = parseProxmox;
  NS.parseTrueNAS = parseTrueNAS;
  NS.parseHomeAssistant = parseHomeAssistant;
  NS.parseAdGuard = parseAdGuard;
  NS.parsePihole = parsePihole;
  NS.parseJellyfin = parseJellyfin;
  NS.parseGeneric = parseGeneric;
  NS.classify = classify;
  NS.probe = probe;
  NS.probeAll = probeAll;
  NS.emptySettings = emptySettings;
  NS.migrateSettings = migrateSettings;
  NS.loadSettings = loadSettings;
  NS.saveSettings = saveSettings;
  NS.buildSettings = buildSettings;
  NS.capabilitiesOf = capabilitiesOf;
  NS.canDo = canDo;
  NS.requireCapability = requireCapability;
  NS.permissionsOf = permissionsOf;
  NS.setSessionPairingToken = function (t) { sessionPairingToken = String(t == null ? '' : t).trim(); };
})();
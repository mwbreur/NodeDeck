/* Issue #46 — read-only mDNS + SSDP discovery (UI layer, pure helpers).
 *
 * Pure functions at the top are unit-tested under vitest (tests/discovery-panel.test.js);
 * the DOM wiring lives in discovery-panel.js and only runs in a real browser, mirroring
 * the assistant-panel.js conventions. Every value coming from the server is inserted
 * with textContent — never innerHTML — so announcements cannot inject markup.
 *
 * Discovery is strictly READ-ONLY: this module only parses/formats announcements the
 * backend collected. Nothing here enables anything; a discovered host only becomes a
 * service after the operator explicitly proposes and enables it (provenance kept).
 */
(function () {
  'use strict';

  var NS = {};
  var VALID_SOURCES = ['mdns', 'ssdp'];
  var MAX_NAME_LEN = 128;
  var MAX_SERVICE_LEN = 64;

  /* ---------- pure helpers ---------- */

  function isPlainObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value);
  }

  function toInt(value) {
    if (typeof value === 'number' && Number.isInteger(value)) return value;
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) return parseInt(value, 10);
    return null;
  }

  function toTimestamp(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim()) {
      var parsed = Date.parse(value);
      if (!Number.isNaN(parsed)) return parsed;
    }
    return null;
  }

  function isAddress(value) {
    if (typeof value !== 'string') return false;
    var trimmed = value.trim();
    if (!trimmed || /\s/.test(trimmed)) return false;
    // IPv4, or a hostname-ish label set (letters, digits, dots, hyphens).
    return /^[0-9a-zA-Z.-]+$/.test(trimmed) && trimmed.length <= 253;
  }

  // Normalize one raw announcement from GET /api/v1/discovery/announcements.
  // Returns { key, source, name, address, port, serviceType, lastSeen, proposed }
  // or null when the entry is malformed (bad source, bad address, bad port).
  // A MISSING port (undefined/null/'') is allowed — announcements need not carry
  // one — but a PRESENT-but-invalid port ('abc', -5, 80.5, 70000) is rejected
  // outright; it must never silently degrade into "no port".
  function normalizeEntry(raw) {
    if (!isPlainObject(raw)) return null;
    var source = String(raw.source || '').trim().toLowerCase();
    if (VALID_SOURCES.indexOf(source) === -1) return null;
    if (!isAddress(raw.address)) return null;
    var address = String(raw.address).trim();
    var hasPort = raw.port !== undefined && raw.port !== null && raw.port !== '';
    var port = toInt(raw.port);
    if (hasPort && (port === null || port < 1 || port > 65535)) return null;
    var name = typeof raw.name === 'string' ? raw.name.trim().slice(0, MAX_NAME_LEN) : '';
    var serviceType = typeof raw.serviceType === 'string' ? raw.serviceType.trim().slice(0, MAX_SERVICE_LEN) : '';
    var lastSeen = toTimestamp(raw.lastSeen);
    var key = source + ':' + address + ':' + (port == null ? '0' : port);
    return {
      key: key,
      source: source,
      name: name || address,
      address: address,
      port: port,
      serviceType: serviceType,
      lastSeen: lastSeen,
      proposed: Boolean(raw.proposed)
    };
  }

  // Dedupe announcements for DISPLAY: same address+port collapses into one row
  // even when both mDNS and SSDP announce it. Sources merge; lastSeen keeps the
  // newest; name/serviceType keep the most recently seen non-empty values.
  function dedupeEntries(entries) {
    var list = (Array.isArray(entries) ? entries : [])
      .map(normalizeEntry)
      .filter(Boolean);
    var byHost = {};
    var order = [];
    list.forEach(function (entry) {
      var hostKey = entry.address.toLowerCase() + ':' + (entry.port == null ? '0' : entry.port);
      if (!byHost[hostKey]) {
        byHost[hostKey] = {
          address: entry.address,
          port: entry.port,
          name: entry.name,
          serviceType: entry.serviceType,
          sources: [entry.source],
          lastSeen: entry.lastSeen,
          proposed: entry.proposed,
          primary: entry
        };
        order.push(hostKey);
        return;
      }
      var merged = byHost[hostKey];
      if (merged.sources.indexOf(entry.source) === -1) merged.sources.push(entry.source);
      if (entry.lastSeen != null && (merged.lastSeen == null || entry.lastSeen > merged.lastSeen)) {
        merged.lastSeen = entry.lastSeen;
        merged.primary = entry; // newest observation wins for name/service type
      }
      if (entry.name && entry.name !== entry.address) merged.name = entry.name;
      if (entry.serviceType) merged.serviceType = entry.serviceType;
      if (entry.proposed) merged.proposed = true;
    });
    return order.map(function (key) { return byHost[key]; })
      .sort(function (a, b) { return (b.lastSeen || 0) - (a.lastSeen || 0); });
  }

  // "192.0.2.10:8080" — or just the address when no port was announced.
  function hostPortLabel(entry) {
    if (!isPlainObject(entry)) return '';
    if (entry.port == null) return String(entry.address || '');
    return String(entry.address || '') + ':' + entry.port;
  }

  // Human "last seen" text: relative for fresh announcements, date for stale ones.
  function formatLastSeen(lastSeen, now) {
    if (lastSeen == null) return 'last seen unknown';
    var base = (now == null) ? Date.now() : now;
    var delta = base - lastSeen;
    if (delta < 0) return 'just now';
    if (delta < 60000) return Math.max(1, Math.floor(delta / 1000)) + 's ago';
    if (delta < 3600000) return Math.floor(delta / 60000) + 'm ago';
    if (delta < 86400000) return Math.floor(delta / 3600000) + 'h ago';
    var days = Math.floor(delta / 86400000);
    return days + 'd ago';
  }

  function sourceLabel(source) {
    var s = String(source || '').toLowerCase();
    if (s === 'mdns') return 'mDNS';
    if (s === 'ssdp') return 'SSDP';
    return s || 'unknown';
  }

  // Counts for the panel status line: total hosts, per-source, proposed.
  // Channel counters describe CONFIRMED (non-proposed) discoveries; proposed
  // rows are tallied separately so a discovered-but-not-yet-enabled host never
  // inflates the mDNS/SSDP channel numbers. Dual-source hosts count in both.
  function summarizeEntries(entries) {
    var deduped = dedupeEntries(entries);
    var counts = { total: deduped.length, mdns: 0, ssdp: 0, proposed: 0 };
    deduped.forEach(function (entry) {
      if (entry.proposed) { counts.proposed += 1; return; }
      entry.sources.forEach(function (source) { counts[source] = (counts[source] || 0) + 1; });
    });
    return counts;
  }

  // Payload for POST /api/v1/discovery/propose — carries provenance so the
  // proposed service stays visibly discovered until the operator enables it.
  function proposalPayload(entry) {
    if (!isPlainObject(entry)) return null;
    var primary = isPlainObject(entry.primary) ? entry.primary : entry;
    return {
      key: primary.key || '',
      name: primary.name || primary.address || '',
      address: primary.address || '',
      port: primary.port == null ? null : primary.port,
      serviceType: primary.serviceType || '',
      sources: Array.isArray(entry.sources) ? entry.sources.slice() : [primary.source],
      lastSeen: primary.lastSeen == null ? null : primary.lastSeen
    };
  }

  NS.normalizeEntry = normalizeEntry;
  NS.dedupeEntries = dedupeEntries;
  NS.hostPortLabel = hostPortLabel;
  NS.formatLastSeen = formatLastSeen;
  NS.sourceLabel = sourceLabel;
  NS.summarizeEntries = summarizeEntries;
  NS.proposalPayload = proposalPayload;

  var root = (typeof window !== 'undefined') ? window : globalThis;
  root.NodeDeckDiscoveryLib = NS;
})();

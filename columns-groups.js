/* columns-groups.js — pure grouping helpers for the "columns" layout preset (P2).
 * Loaded before app.js so the layout-guarded render hook in app.js can re-flow
 * service cards into host/role columns at render time. Dependency-free vanilla
 * ES6, one namespace on globalThis (NodeDeckColumns), no DOM access — every
 * function here is pure so vitest covers it directly (SKILL §6). CSP-safe: the
 * server ships this as an external same-origin script; no inline JS anywhere. */
(function () {
  'use strict';

  /* Column order + labels for the grouped Kanban flow. 'other' is the explicit
     fallback bucket for services whose host metadata matches nothing known —
     added/edited services never vanish, they land here until re-hosted. */
  var GROUPS = [
    { id: 'gateway', label: 'Gateway & Network' },
    { id: 'compute', label: 'Ubuntu .2 & Compute' },
    { id: 'storage', label: 'TrueNAS .5 & Storage' },
    { id: 'tooling', label: 'Monitoring & Tooling' },
    { id: 'other', label: 'Other Services' }
  ];

  /* Role assignments for the built-in services (name → group + canonical host).
     The role wins while the card keeps its canonical data-host; when a service
     is re-hosted in ⚙ Admin it follows its new host instead, so saves re-slot
     dynamically. Keys are normalized (trim + lowercase) at lookup time. */
  var ROLE_SERVICES = {
    'pfsense firewall': { group: 'gateway', host: 'lan' },
    'adguard home': { group: 'gateway', host: 'ubuntu' },
    'nginx proxy manager': { group: 'gateway', host: 'truenas' },
    'unifi os console': { group: 'gateway', host: 'ubuntu' },
    'haven': { group: 'compute', host: 'ubuntu' },
    'portainer': { group: 'compute', host: 'ubuntu' },
    'unsloth host': { group: 'compute', host: 'lan' },
    'truenas host': { group: 'storage', host: 'truenas' },
    'synology': { group: 'storage', host: 'lan' },
    'opencloud': { group: 'storage', host: 'truenas' },
    'home assistant': { group: 'storage', host: 'truenas' },
    'mattermost': { group: 'storage', host: 'truenas' },
    'uptime kuma': { group: 'tooling', host: 'truenas' },
    'portal editor': { group: 'tooling', host: 'tooling' }
  };

  /* Fallback bucket per data-host token for services without a role entry. */
  var HOST_GROUPS = {
    lan: 'gateway',
    ubuntu: 'compute',
    truenas: 'storage',
    tooling: 'tooling'
  };

  function norm(s) {
    return String(s == null ? '' : s).trim().toLowerCase().replace(/\s+/g, ' ');
  }

  /* Pure grouping function: (name, host) → group id. Unknown names/hosts fall
     to HOST_GROUPS by host, and anything unmatched lands in 'other' — a card
     never disappears from the columns flow. Prototype-safe: every lookup goes
     through hasOwnProperty so '__proto__'/'toString' style keys cannot leak. */
  function columnsGroupFor(name, host) {
    var n = norm(name);
    var h = norm(host);
    if (n && Object.prototype.hasOwnProperty.call(ROLE_SERVICES, n)) {
      var role = ROLE_SERVICES[n];
      /* No host on the card (or the neutral 'all'): keep the built-in role. */
      if (!h || h === 'all') return role.group;
      /* Still on its canonical host: role wins; re-hosted services follow host. */
      if (h === norm(role.host)) return role.group;
      return Object.prototype.hasOwnProperty.call(HOST_GROUPS, h) ? HOST_GROUPS[h] : 'other';
    }
    if (Object.prototype.hasOwnProperty.call(HOST_GROUPS, h)) return HOST_GROUPS[h];
    return 'other';
  }

  globalThis.NodeDeckColumns = {
    GROUPS: GROUPS,
    columnsGroupFor: columnsGroupFor
  };
})();
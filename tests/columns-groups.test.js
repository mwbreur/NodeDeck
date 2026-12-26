/**
 * Unit tests for the "columns" layout preset grouping helpers (P2) — pure
 * Node, no jsdom (SKILL §6): columns-groups.js ships as a dependency-free IIFE
 * attaching NodeDeckColumns to globalThis, so these tests cover the full
 * name→group mapping, host fallbacks, re-host re-slot behaviour after admin
 * edits, and prototype-pollution safety. The DOM reshaping hook in app.js is
 * covered by file-level guards in tests/layouts.test.js and the Playwright smoke.
 */
import { describe, it, expect } from 'vitest';

globalThis.window = globalThis;
import '../columns-groups.js';

const ND = globalThis.NodeDeckColumns;

/* The four spec columns plus the explicit fallback bucket. */
const LABELS = {
  gateway: 'Gateway & Network',
  compute: 'Ubuntu .2 & Compute',
  storage: 'TrueNAS .5 & Storage',
  tooling: 'Monitoring & Tooling',
  other: 'Other Services'
};

describe('NodeDeckColumns registry', () => {
  it('ships the four spec columns in display order plus the fallback bucket', () => {
    expect(ND.GROUPS.map((g) => g.id)).toEqual(['gateway', 'compute', 'storage', 'tooling', 'other']);
    ND.GROUPS.forEach((g) => expect(LABELS[g.id], `${g.id} label`).toBe(g.label));
  });
});

describe('columnsGroupFor — built-in services slot into their spec column', () => {
  const BUILTINS = [
    ['pfSense Firewall', 'lan', 'gateway'],
    ['AdGuard Home', 'ubuntu', 'gateway'],
    ['Nginx Proxy Manager', 'truenas', 'gateway'],
    ['UniFi OS Console', 'ubuntu', 'gateway'],
    ['Haven', 'ubuntu', 'compute'],
    ['Portainer', 'ubuntu', 'compute'],
    ['Unsloth Host', 'lan', 'compute'],
    ['TrueNAS Host', 'truenas', 'storage'],
    ['Synology', 'lan', 'storage'],
    ['OpenCloud', 'truenas', 'storage'],
    ['Home Assistant', 'truenas', 'storage'],
    ['Mattermost', 'truenas', 'storage'],
    ['Uptime Kuma', 'truenas', 'tooling'],
    ['Portal Editor', 'tooling', 'tooling']
  ];
  it.each(BUILTINS)('%s (host %s) → %s', (name, host, group) => {
    expect(ND.columnsGroupFor(name, host)).toBe(group);
  });

  it('normalizes case and surrounding whitespace before lookup', () => {
    expect(ND.columnsGroupFor('  PORTAINER  ', ' Ubuntu ')).toBe('compute');
    expect(ND.columnsGroupFor('Pfsense Firewall', 'LAN')).toBe('gateway');
  });
});

describe('columnsGroupFor — re-slot after ⚙ Admin edits (simulated saves)', () => {
  it('a re-hosted built-in service follows its new host column', () => {
    // Simulates an admin save: Portainer moved ubuntu → truenas.
    expect(ND.columnsGroupFor('Portainer', 'truenas')).toBe('storage');
    // pfSense re-hosted lan → ubuntu leaves the gateway column for compute.
    expect(ND.columnsGroupFor('pfSense Firewall', 'ubuntu')).toBe('compute');
    // Synology re-hosted lan → truenas joins the storage column.
    expect(ND.columnsGroupFor('Synology', 'truenas')).toBe('storage');
    // Uptime Kuma re-hosted truenas → lan lands back in gateway & network.
    expect(ND.columnsGroupFor('Uptime Kuma', 'lan')).toBe('gateway');
  });

  it('an edited name that no longer matches a role falls to its host column', () => {
    expect(ND.columnsGroupFor('Portainer Renamed', 'ubuntu')).toBe('compute');
    expect(ND.columnsGroupFor('Totally Different Service', 'truenas')).toBe('storage');
  });

  it('a newly added service with a known host slots into that column on save', () => {
    expect(ND.columnsGroupFor('Some New Stack', 'ubuntu')).toBe('compute');
    expect(ND.columnsGroupFor('Backup Agent', 'tooling')).toBe('tooling');
  });
});

describe('columnsGroupFor — fallbacks never drop a card', () => {
  it('unknown host with unknown name lands in the Other Services bucket', () => {
    expect(ND.columnsGroupFor('Mystery Box', 'zzz')).toBe('other');
    expect(ND.columnsGroupFor('Mystery Box', '')).toBe('other');
    expect(ND.columnsGroupFor('', 'nope')).toBe('other');
  });

  it('a known service without host metadata keeps its role column', () => {
    expect(ND.columnsGroupFor('Portainer', '')).toBe('compute');
    expect(ND.columnsGroupFor('Portainer', 'all')).toBe('compute'); // renderCardHTML default
  });

  it('every returned group id exists in the registry', () => {
    const ids = ND.GROUPS.map((g) => g.id);
    const samples = [
      ['pfSense Firewall', 'lan'], ['Portainer', 'ubuntu'], ['Weird', 'truenas'],
      ['X', 'unknown-host'], [null, null], ['', '']
    ];
    samples.forEach(([n, h]) => expect(ids).toContain(ND.columnsGroupFor(n, h)));
  });
});

describe('columnsGroupFor — prototype-pollution safety', () => {
  it('prototype keys are not services or hosts', () => {
    expect(ND.columnsGroupFor('__proto__', '__proto__')).toBe('other');
    expect(ND.columnsGroupFor('toString', 'constructor')).toBe('other');
    expect(ND.columnsGroupFor('hasOwnProperty', 'valueOf')).toBe('other');
  });
});
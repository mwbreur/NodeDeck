/**
 * Unit tests for discovery-lib.js pure helpers (#46 UI layer).
 * DOM wiring (buildSettings/open/propose) needs a browser; these tests cover
 * the transforms the acceptance criteria ride on: announcement normalization
 * with provenance validation, display dedupe across mDNS + SSDP, last-seen
 * formatting, host:port labels and the propose payload shape.
 */
import { describe, it, expect } from 'vitest';

globalThis.window = globalThis;
import '../discovery-lib.js';

const DL = globalThis.NodeDeckDiscoveryLib;

const NOW = 1_700_000_000_000;

function entry(overrides) {
  return Object.assign({
    source: 'mdns',
    name: 'printer.local',
    address: '192.0.2.10',
    port: 8080,
    serviceType: '_printer._tcp',
    lastSeen: NOW - 30_000
  }, overrides);
}

describe('normalizeEntry', () => {
  it('normalizes a well-formed announcement and derives the key', () => {
    const e = DL.normalizeEntry(entry());
    expect(e).toMatchObject({
      source: 'mdns',
      name: 'printer.local',
      address: '192.0.2.10',
      port: 8080,
      serviceType: '_printer._tcp',
      proposed: false
    });
    expect(e.key).toBe('mdns:192.0.2.10:8080');
  });
  it('rejects unknown sources (provenance must be mDNS or SSDP only)', () => {
    expect(DL.normalizeEntry(entry({ source: 'bone-mdns' }))).toBeNull();
    expect(DL.normalizeEntry(entry({ source: '' }))).toBeNull();
  });
  it('accepts uppercase source casing and lowercases it', () => {
    expect(DL.normalizeEntry(entry({ source: 'SSDP' })).source).toBe('ssdp');
  });
  it('rejects malformed addresses', () => {
    expect(DL.normalizeEntry(entry({ address: '' }))).toBeNull();
    expect(DL.normalizeEntry(entry({ address: '192.0.2.10 evil' }))).toBeNull();
    expect(DL.normalizeEntry(entry({ address: null }))).toBeNull();
  });
  it('rejects out-of-range or non-numeric ports', () => {
    expect(DL.normalizeEntry(entry({ port: 0 }))).toBeNull();
    expect(DL.normalizeEntry(entry({ port: 70000 }))).toBeNull();
    expect(DL.normalizeEntry(entry({ port: 'abc' }))).toBeNull();
  });
  it('allows announcements without a port', () => {
    const e = DL.normalizeEntry(entry({ port: null }));
    expect(e.port).toBeNull();
    expect(e.key).toBe('mdns:192.0.2.10:0');
  });
  it('parses ISO lastSeen timestamps', () => {
    const e = DL.normalizeEntry(entry({ lastSeen: new Date(NOW).toISOString() }));
    expect(e.lastSeen).toBe(NOW);
  });
  it('defaults missing name to the address and truncates overlong values', () => {
    const e = DL.normalizeEntry(entry({ name: '' }));
    expect(e.name).toBe('192.0.2.10');
    const long = DL.normalizeEntry(entry({ name: 'x'.repeat(300) }));
    expect(long.name.length).toBe(128);
  });
  it('rejects non-objects', () => {
    expect(DL.normalizeEntry(null)).toBeNull();
    expect(DL.normalizeEntry('mdns')).toBeNull();
  });
});

describe('dedupeEntries', () => {
  it('collapses mDNS + SSDP announcements of the same host:port into one row', () => {
    const rows = DL.dedupeEntries([
      entry({ source: 'mdns', lastSeen: NOW - 60_000 }),
      entry({ source: 'ssdp', lastSeen: NOW - 10_000 })
    ]);
    expect(rows.length).toBe(1);
    expect(rows[0].sources).toEqual(['mdns', 'ssdp']);
    expect(rows[0].lastSeen).toBe(NOW - 10_000);
  });
  it('keeps different ports on the same address as separate rows', () => {
    const rows = DL.dedupeEntries([
      entry({ port: 80 }),
      entry({ port: 443 })
    ]);
    expect(rows.length).toBe(2);
  });
  it('sorts rows newest-last-seen first', () => {
    const rows = DL.dedupeEntries([
      entry({ address: '192.0.2.10', lastSeen: NOW - 3600_000 }),
      entry({ address: '192.0.2.11', lastSeen: NOW - 5_000 })
    ]);
    expect(rows[0].address).toBe('192.0.2.11');
    expect(rows[1].address).toBe('192.0.2.10');
  });
  it('propagates the proposed flag when any source row was proposed', () => {
    const rows = DL.dedupeEntries([
      entry({ source: 'mdns', proposed: true }),
      entry({ source: 'ssdp', proposed: false })
    ]);
    expect(rows[0].proposed).toBe(true);
  });
  it('drops malformed entries instead of rendering them', () => {
    const rows = DL.dedupeEntries([entry(), entry({ source: 'bogus' }), null]);
    expect(rows.length).toBe(1);
  });
  it('handles empty / non-array input', () => {
    expect(DL.dedupeEntries([])).toEqual([]);
    expect(DL.dedupeEntries(null)).toEqual([]);
  });
});

describe('hostPortLabel', () => {
  it('renders address:port', () => {
    expect(DL.hostPortLabel(entry())).toBe('192.0.2.10:8080');
  });
  it('renders address alone when no port was announced', () => {
    expect(DL.hostPortLabel(entry({ port: null }))).toBe('192.0.2.10');
  });
  it('is defensive about junk input', () => {
    expect(DL.hostPortLabel(null)).toBe('');
  });
});

describe('formatLastSeen', () => {
  it('formats relative freshness', () => {
    expect(DL.formatLastSeen(NOW - 5_000, NOW)).toBe('5s ago');
    expect(DL.formatLastSeen(NOW - 120_000, NOW)).toBe('2m ago');
    expect(DL.formatLastSeen(NOW - 7200_000, NOW)).toBe('2h ago');
    expect(DL.formatLastSeen(NOW - 3 * 86400_000, NOW)).toBe('3d ago');
  });
  it('clamps sub-second and future timestamps to "just now"', () => {
    expect(DL.formatLastSeen(NOW - 200, NOW)).toBe('1s ago');
    expect(DL.formatLastSeen(NOW + 5_000, NOW)).toBe('just now');
  });
  it('marks unknown last-seen explicitly', () => {
    expect(DL.formatLastSeen(null, NOW)).toBe('last seen unknown');
  });
});

describe('sourceLabel', () => {
  it('renders human-readable provenance badges', () => {
    expect(DL.sourceLabel('mdns')).toBe('mDNS');
    expect(DL.sourceLabel('ssdp')).toBe('SSDP');
    expect(DL.sourceLabel('')).toBe('unknown');
  });
});

describe('summarizeEntries', () => {
  it('counts hosts per source and proposed rows (deduped)', () => {
    const counts = DL.summarizeEntries([
      entry({ source: 'mdns' }),
      entry({ source: 'ssdp' }),
      entry({ address: '192.0.2.11', proposed: true })
    ]);
    expect(counts).toEqual({ total: 2, mdns: 1, ssdp: 1, proposed: 1 });
  });
  it('counts a dual-source host in both channels', () => {
    const counts = DL.summarizeEntries([
      entry({ source: 'mdns' }),
      entry({ source: 'ssdp' })
    ]);
    expect(counts).toEqual({ total: 1, mdns: 1, ssdp: 1, proposed: 0 });
  });
});

describe('proposalPayload', () => {
  it('carries provenance so the proposal stays visibly discovered', () => {
    const rows = DL.dedupeEntries([
      entry({ source: 'mdns', name: 'printer.local' }),
      entry({ source: 'ssdp', name: 'printer.local', lastSeen: NOW })
    ]);
    const payload = DL.proposalPayload(rows[0]);
    expect(payload.sources).toEqual(['mdns', 'ssdp']);
    expect(payload.name).toBe('printer.local');
    expect(payload.address).toBe('192.0.2.10');
    expect(payload.port).toBe(8080);
    expect(payload.serviceType).toBe('_printer._tcp');
    expect(payload.key).toBe('ssdp:192.0.2.10:8080'); // newest observation wins
  });
  it('is defensive about junk input', () => {
    expect(DL.proposalPayload(null)).toBeNull();
  });
});

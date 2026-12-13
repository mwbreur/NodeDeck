import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import net from 'node:net';

// Issue #19 acceptance: discovery safety gates (off by default, allowlist,
// CIDR containment, rate limiting), preview-without-probing, and run creating
// discovery-sourced topology nodes. ALL network activity here stays inside
// 127.0.0.0/24 loopback — no external address is ever scanned or connected.
const require = createRequire(import.meta.url);
const { openDatabase, runMigrations, MIGRATIONS } = require('../server/db.js');
const { createTopologyStore } = require('../server/topology.js');
const {
  createDiscovery, DiscoveryError, parseIpv4, parseCidr, cidrContains,
  enumerateTargets, MAX_TARGETS
} = require('../server/discovery.js');

const ENV_KEYS = [
  'NODEDECK_DISCOVERY_ENABLED',
  'NODEDECK_DISCOVERY_ALLOWLIST',
  'NODEDECK_DISCOVERY_MIN_INTERVAL_MS'
];
const SAVED_ENV = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
const BASE_MS = 1_700_000_000_000;

const cleanup = [];

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (SAVED_ENV[key] === undefined) delete process.env[key];
    else process.env[key] = SAVED_ENV[key];
  }
  while (cleanup.length) {
    const state = cleanup.pop();
    for (const server of state.servers) {
      try { server.close(); } catch { /* already closed */ }
    }
    try { state.db.close(); } catch { /* already closed */ }
    rmSync(state.dir, { recursive: true, force: true });
  }
});

function setEnv({ enabled, allowlist, minIntervalMs }) {
  if (enabled === undefined) delete process.env.NODEDECK_DISCOVERY_ENABLED;
  else process.env.NODEDECK_DISCOVERY_ENABLED = enabled;
  if (allowlist === undefined) delete process.env.NODEDECK_DISCOVERY_ALLOWLIST;
  else process.env.NODEDECK_DISCOVERY_ALLOWLIST = allowlist;
  if (minIntervalMs === undefined) delete process.env.NODEDECK_DISCOVERY_MIN_INTERVAL_MS;
  else process.env.NODEDECK_DISCOVERY_MIN_INTERVAL_MS = minIntervalMs;
}

// Reserve an ephemeral loopback port, then release it so probes hit a closed
// port (instant ECONNREFUSED) unless a test explicitly listens on it.
async function reservePort() {
  return new Promise((resolve) => {
    const server = net.createServer(() => {});
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function withDiscovery(env = {}, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'nodedeck-discovery-'));
  const db = openDatabase(dir);
  runMigrations(db, MIGRATIONS);
  const topology = createTopologyStore(db);
  const state = { db, dir, topology, servers: [], clock: BASE_MS };
  cleanup.push(state);
  setEnv(env);
  const ports = options.ports || [await reservePort()];
  const discovery = createDiscovery({
    db,
    topology,
    now: () => state.clock,
    ports,
    hostTimeoutMs: options.hostTimeoutMs ?? 500
  });
  return {
    ...state,
    discovery,
    advance(ms) { state.clock += ms; },
    listen(port) {
      return new Promise((resolve) => {
        const server = net.createServer((socket) => socket.end());
        server.listen(port, '127.0.0.1', () => {
          state.servers.push(server);
          resolve(server);
        });
      });
    }
  };
}

function expectThrows(fn, code, status) {
  try {
    fn();
    expect.unreachable('expected a DiscoveryError');
  } catch (error) {
    expect(error).toBeInstanceOf(DiscoveryError);
    expect(error.code).toBe(code);
    if (status !== undefined) expect(error.status).toBe(status);
  }
}

async function expectRejects(promise, code, status) {
  try {
    await promise;
    expect.unreachable('expected a rejection');
  } catch (error) {
    expect(error).toBeInstanceOf(DiscoveryError);
    expect(error.code).toBe(code);
    if (status !== undefined) expect(error.status).toBe(status);
  }
}

describe('discovery gating', () => {
  it('is off by default and refuses both preview and run', async () => {
    const env = await withDiscovery({}); // no env vars set at all
    expect(env.discovery.isEnabled()).toBe(false);
    expectThrows(() => env.discovery.preview('127.0.0.0/24'), 'DISABLED', 403);
    await expectRejects(env.discovery.run('127.0.0.0/24'), 'DISABLED', 403);
    expect(env.db.prepare('SELECT COUNT(*) AS count FROM discovery_runs').get().count).toBe(0);
  });

  it('enables only when NODEDECK_DISCOVERY_ENABLED is exactly "1"', async () => {
    const env = await withDiscovery({ enabled: '0' });
    expect(env.discovery.isEnabled()).toBe(false);
    process.env.NODEDECK_DISCOVERY_ENABLED = 'true';
    expect(env.discovery.isEnabled()).toBe(false);
    process.env.NODEDECK_DISCOVERY_ENABLED = '1';
    expect(env.discovery.isEnabled()).toBe(true);
  });

  it('run refuses when the allowlist is empty or malformed', async () => {
    const env = await withDiscovery({ enabled: '1' }); // allowlist unset
    await expectRejects(env.discovery.run('127.0.0.0/24'), 'ALLOWLIST_REQUIRED', 403);
    expect(env.discovery.allowlist()).toEqual([]);

    process.env.NODEDECK_DISCOVERY_ALLOWLIST = 'definitely-not-a-cidr';
    await expectRejects(env.discovery.run('127.0.0.0/24'), 'INVALID_ALLOWLIST', 400);
    expect(env.db.prepare('SELECT COUNT(*) AS count FROM discovery_runs').get().count).toBe(0);
  });

  it('refuses targets outside the allowlist outright, before probing anything', async () => {
    const env = await withDiscovery({ enabled: '1', allowlist: '127.0.0.0/24' });
    await expectRejects(env.discovery.run('10.0.0.0/24'), 'TARGET_NOT_ALLOWED', 403);
    await expectRejects(env.discovery.run('10.1.0.0/24'), 'TARGET_NOT_ALLOWED', 403);
    // Nothing was recorded and nothing probed.
    expect(env.db.prepare('SELECT COUNT(*) AS count FROM discovery_runs').get().count).toBe(0);
    expect(env.topology.listNodes({ source: 'discovery' })).toHaveLength(0);
  });
});

describe('CIDR math', () => {
  it('parses IPv4 addresses strictly and rejects malformed input', () => {
    expect(parseIpv4('10.0.0.5')).toBe((10 << 24) | 5);
    expect(parseIpv4('127.0.0.1')).toBe((127 << 24) | 1);
    expect(parseIpv4('255.255.255.255')).toBe(0xFFFFFFFF >>> 0);
    expect(parseIpv4('256.0.0.1')).toBeNull();
    expect(parseIpv4('10.0.0')).toBeNull();
    expect(parseIpv4('10.0.0.1.5')).toBeNull();
    expect(parseIpv4('')).toBeNull();
    expect(parseIpv4(null)).toBeNull();
  });

  it('contains addresses correctly across CIDR boundaries', () => {
    const eight = parseCidr('10.0.0.0/8');
    expect(cidrContains('10.0.0.5', eight)).toBe(true);
    expect(cidrContains('10.255.255.255', eight)).toBe(true);
    expect(cidrContains('11.0.0.0', eight)).toBe(false);
    expect(cidrContains('9.255.255.255', eight)).toBe(false);

    const sixteen = parseCidr('10.0.0.0/16');
    expect(cidrContains('10.0.0.255', sixteen)).toBe(true);
    expect(cidrContains('10.0.1.0', sixteen)).toBe(true); // third octet is free under /16
    expect(cidrContains('10.1.0.0', sixteen)).toBe(false);

    const twentyFour = parseCidr('192.168.1.0/24');
    expect(cidrContains('192.168.1.7', twentyFour)).toBe(true);
    expect(cidrContains('192.168.2.7', twentyFour)).toBe(false);

    // Bare IP means /32: exact match only.
    const host = parseCidr('127.0.0.1');
    expect(host.prefix).toBe(32);
    expect(cidrContains('127.0.0.1', host)).toBe(true);
    expect(cidrContains('127.0.0.2', host)).toBe(false);

    // A /32 allowlist entry does not cover neighbours.
    expect(cidrContains('127.0.0.1', parseCidr('127.0.0.0/24'))).toBe(true);
  });

  it('rejects invalid CIDRs with INVALID_CIDR (400)', () => {
    expectThrows(() => parseCidr('10.0.0.0/33'), 'INVALID_CIDR', 400);
    expectThrows(() => parseCidr('999.0.0.1/24'), 'INVALID_CIDR', 400);
    expectThrows(() => parseCidr('10.0.0.0/-1'), 'INVALID_CIDR', 400);
    expectThrows(() => parseCidr('not-an-ip'), 'INVALID_CIDR', 400);
    expectThrows(() => parseCidr(42), 'INVALID_CIDR', 400);
  });

  it('enumerates usable hosts, excluding network/broadcast and capping at MAX_TARGETS', () => {
    // /30 -> 127.0.0.1 and 127.0.0.2 only (.0 network, .3 broadcast excluded).
    const thirty = parseCidr('127.0.0.0/30');
    expect(enumerateTargets(thirty, MAX_TARGETS).ips).toEqual(['127.0.0.1', '127.0.0.2']);
    // /32 keeps its single address.
    expect(enumerateTargets(parseCidr('127.0.0.1'), MAX_TARGETS).ips).toEqual(['127.0.0.1']);
    // Huge ranges truncate to the hard cap.
    const big = enumerateTargets(parseCidr('10.0.0.0/8'), MAX_TARGETS);
    expect(big.ips).toHaveLength(MAX_TARGETS);
    expect(big.truncated).toBe(true);
    expect(big.ips[0]).toBe('10.0.0.1');
  });
});

describe('preview mode', () => {
  it('enumerates candidates without probing and records a preview row', async () => {
    const env = await withDiscovery({ enabled: '1' });
    const summary = env.discovery.preview('127.0.0.0/30');
    expect(summary.mode).toBe('preview');
    expect(summary.status).toBe('ok');
    expect(summary.targetsScanned).toBe(0); // never probed
    expect(summary.found).toEqual([]);
    expect(summary.candidates).toBe(2);
    expect(summary.runId).toMatch(/^[0-9a-f-]{36}$/);

    const row = env.db.prepare(
      'SELECT mode, status, targets_scanned, found_json, finished_at FROM discovery_runs WHERE id = ?'
    ).get(summary.runId);
    expect(row.mode).toBe('preview');
    expect(row.status).toBe('ok');
    expect(row.targets_scanned).toBe(0);
    expect(row.found_json).toBe('[]');
    expect(row.finished_at).toBeTruthy();
    expect(env.topology.listNodes()).toHaveLength(0); // preview creates no nodes
  });

  it('notes truncation when the CIDR exceeds the target cap', async () => {
    const env = await withDiscovery({ enabled: '1' });
    const summary = env.discovery.preview('10.0.0.0/8');
    expect(summary.candidates).toBe(MAX_TARGETS);
    expect(summary.truncated).toBe(true);
  });
});

describe('run mode', () => {
  it('probes loopback hosts, records found_json and upserts discovery nodes', async () => {
    const port = await reservePort();
    const env = await withDiscovery({ enabled: '1', allowlist: '127.0.0.0/24' }, { ports: [port] });
    await env.listen(port); // only 127.0.0.1 answers; 127.0.0.2 stays closed

    const summary = await env.discovery.run('127.0.0.0/30');
    expect(summary.mode).toBe('run');
    expect(summary.status).toBe('ok');
    expect(summary.cidr).toBe('127.0.0.0/30');
    expect(summary.targetsScanned).toBe(2);
    expect(summary.found).toEqual([{ ip: '127.0.0.1', ports: [port] }]);

    const nodes = env.topology.listNodes({ source: 'discovery' });
    expect(nodes).toHaveLength(1); // the silent host produces no node
    expect(nodes[0].name).toBe('127.0.0.1');
    expect(nodes[0].kind).toBe('host');
    expect(nodes[0].source).toBe('discovery');
    expect(nodes[0].labels.openPorts).toEqual([port]);
    expect(nodes[0].labels.discoveredAt).toBe(new Date(BASE_MS).toISOString());

    const row = env.db.prepare(
      'SELECT mode, status, targets_scanned, found_json, finished_at FROM discovery_runs WHERE id = ?'
    ).get(summary.runId);
    expect(row.mode).toBe('run');
    expect(row.status).toBe('ok');
    expect(row.targets_scanned).toBe(2);
    expect(JSON.parse(row.found_json)).toEqual(summary.found);
    expect(row.finished_at).toBeTruthy();
  });

  it('marks a scan failed and finished when topology persistence fails', async () => {
    const port = await reservePort();
    const env = await withDiscovery({ enabled: '1', allowlist: '127.0.0.0/24' }, { ports: [port] });
    await env.listen(port);
    env.topology.addNode = () => { throw new Error('simulated topology write failure'); };

    await expect(env.discovery.run('127.0.0.1/32')).rejects.toThrow('simulated topology write failure');

    const row = env.db.prepare(
      'SELECT status, finished_at FROM discovery_runs WHERE mode = ? ORDER BY started_at DESC LIMIT 1'
    ).get('run');
    expect(row.status).toBe('failed');
    expect(row.finished_at).toBeTruthy();
  });

  it('re-running updates the existing discovery node instead of conflicting', async () => {
    const port = await reservePort();
    const env = await withDiscovery(
      { enabled: '1', allowlist: '127.0.0.0/24', minIntervalMs: '60000' },
      { ports: [port] }
    );
    await env.listen(port);
    await env.discovery.run('127.0.0.1/32');
    env.advance(60001);
    const second = await env.discovery.run('127.0.0.1/32');
    expect(second.status).toBe('ok');
    const nodes = env.topology.listNodes({ source: 'discovery' });
    expect(nodes).toHaveLength(1); // upsert, not duplicate
    expect(nodes[0].labels.discoveredAt).toBe(new Date(BASE_MS + 60001).toISOString());
  });

  it('does not allow overlapping discovery scans in one process', async () => {
    const env = await withDiscovery(
      { enabled: '1', allowlist: '127.0.0.0/24', minIntervalMs: '60000' },
      { ports: [await reservePort()] }
    );
    const firstPromise = env.discovery.run('127.0.0.0/24');
    const second = await env.discovery.run('127.0.0.0/24');
    expect(second.status).toBe('rate_limited');
    await firstPromise;
    const rows = env.db.prepare(
      "SELECT status FROM discovery_runs WHERE mode = 'run' ORDER BY rowid"
    ).all().map((row) => row.status);
    expect(rows).toEqual(['ok', 'rate_limited']);
  });

  it('refuses a second run inside the minimum interval and records rate_limited', async () => {
    const env = await withDiscovery(
      { enabled: '1', allowlist: '127.0.0.0/24', minIntervalMs: '60000' }
    );
    const first = await env.discovery.run('127.0.0.0/30');
    expect(first.status).toBe('ok');

    const second = await env.discovery.run('127.0.0.0/30');
    expect(second.status).toBe('rate_limited');
    expect(second.targetsScanned).toBe(0);
    expect(second.found).toEqual([]);

    const statuses = env.db.prepare("SELECT status FROM discovery_runs WHERE mode = 'run' ORDER BY started_at")
      .all().map((row) => row.status);
    expect(statuses).toEqual(['ok', 'rate_limited']);

    // Once the interval elapses, runs are accepted again.
    env.advance(60001);
    const third = await env.discovery.run('127.0.0.0/30');
    expect(third.status).toBe('ok');
  });

  it('defaults the minimum interval to 60000ms when the env var is absent', async () => {
    const env = await withDiscovery({ enabled: '1', allowlist: '127.0.0.0/24' });
    expect((await env.discovery.run('127.0.0.1/32')).status).toBe('ok');
    env.advance(59999);
    expect((await env.discovery.run('127.0.0.1/32')).status).toBe('rate_limited');
    env.advance(2); // total elapsed 60001 >= default 60000
    expect((await env.discovery.run('127.0.0.1/32')).status).toBe('ok');
  });
});
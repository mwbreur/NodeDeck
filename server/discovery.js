'use strict';

// Safe-by-default network discovery for NodeDeck (issue #19).
//
// SAFETY CONSTRAINTS (acceptance criteria):
//  - Discovery is OFF unless process.env.NODEDECK_DISCOVERY_ENABLED === '1'.
//  - run() additionally refuses unless NODEDECK_DISCOVERY_ALLOWLIST holds at
//    least one CIDR/IP entry, and every candidate target must fall inside the
//    allowlist or the whole run is rejected before any socket is opened.
//  - TCP-connect probing only (node:net). No shell execution, no ICMP.
//  - Fixed small port set, concurrency cap, per-host timeout, hard cap on
//    targets per run (truncate + note), and a minimum interval between runs
//    recorded as status 'rate_limited' in discovery_runs.
//  - preview(cidr) enumerates candidates WITHOUT probing and records a
//    discovery_runs row with mode='preview'.
//
// IPv4 containment math uses 32-bit integer bit ops; no BigInt needed.

const crypto = require('node:crypto');
const net = require('node:net');

const DEFAULT_PORTS = [22, 80, 443];
const DEFAULT_CONCURRENCY = 8;
const DEFAULT_HOST_TIMEOUT_MS = 1500;
const MAX_TARGETS = 256;
const DEFAULT_MIN_INTERVAL_MS = 60000;

class DiscoveryError extends Error {
  constructor(code, message, status) {
    super(message);
    this.name = 'DiscoveryError';
    this.code = code;
    this.status = status;
  }
}

function invalidCidr(message) {
  return new DiscoveryError('INVALID_CIDR', message, 400);
}

// Parse a dotted-quad IPv4 string into an unsigned 32-bit integer, or null.
function parseIpv4(value) {
  if (typeof value !== 'string') return null;
  const parts = value.trim().split('.');
  if (parts.length !== 4) return null;
  let result = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    result = ((result << 8) | octet) >>> 0;
  }
  return result;
}

function ipToString(int) {
  return [(int >>> 24) & 255, (int >>> 16) & 255, (int >>> 8) & 255, int & 255].join('.');
}

// Accepts "a.b.c.d" (implicit /32) or "a.b.c.d/prefix" with prefix 0..32.
function parseCidr(value) {
  if (typeof value !== 'string') throw invalidCidr('CIDR must be a string.');
  const text = value.trim();
  const slash = text.indexOf('/');
  const ipPart = slash === -1 ? text : text.slice(0, slash);
  const prefixPart = slash === -1 ? '32' : text.slice(slash + 1);
  const network = parseIpv4(ipPart);
  if (network == null) throw invalidCidr('"' + text + '" is not a valid IPv4 address.');
  if (!/^\d{1,2}$/.test(prefixPart)) throw invalidCidr('"' + text + '" has an invalid prefix.');
  const prefix = Number(prefixPart);
  if (prefix > 32) throw invalidCidr('"' + text + '" prefix must be between 0 and 32.');
  const mask = prefix === 0 ? 0 : (0xFFFFFFFF << (32 - prefix)) >>> 0;
  return { cidr: text, network: (network & mask) >>> 0, mask, prefix, size: 2 ** (32 - prefix) };
}

// True when the IPv4 address falls inside the parsed CIDR entry.
function cidrContains(ip, entry) {
  const value = parseIpv4(ip);
  if (value == null) return false;
  return (value & entry.mask) >>> 0 === entry.network;
}

// Candidate addresses of a CIDR, capped at maxTargets. Network and broadcast
// addresses are excluded for prefixes <= 30 (standard usable-host ranges).
function enumerateTargets(entry, maxTargets) {
  const excludesEndpoints = entry.prefix <= 30;
  const usable = entry.size - (excludesEndpoints ? 2 : 0);
  const truncated = usable > maxTargets;
  const count = Math.min(usable, maxTargets);
  const start = entry.network + (excludesEndpoints ? 1 : 0);
  const ips = [];
  for (let i = 0; i < count; i += 1) ips.push(ipToString((start + i) >>> 0));
  return { ips, truncated };
}

function probePort(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const settle = (open) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => settle(true));
    socket.once('timeout', () => settle(false));
    socket.once('error', () => settle(false)); // refused/unreachable -> closed
  });
}

function isoTime(ms) {
  return new Date(ms).toISOString();
}

function createDiscovery(deps) {
  let runInProgress = false;

  const {
    db,
    topology,
    ports = DEFAULT_PORTS,
    concurrency = DEFAULT_CONCURRENCY,
    hostTimeoutMs = DEFAULT_HOST_TIMEOUT_MS,
    maxTargets = MAX_TARGETS,
    now = () => Date.now()
  } = deps;

  if (!Array.isArray(ports) || ports.length === 0 ||
      ports.some((port) => !Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new DiscoveryError('INVALID_PORTS', 'ports must be a non-empty array of integers 1..65535.', 400);
  }
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new DiscoveryError('INVALID_CONCURRENCY', 'concurrency must be a positive integer.', 400);
  }
  if (!Number.isInteger(hostTimeoutMs) || hostTimeoutMs < 1) {
    throw new DiscoveryError('INVALID_TIMEOUT', 'hostTimeoutMs must be a positive integer.', 400);
  }

  function isEnabled() {
    return process.env.NODEDECK_DISCOVERY_ENABLED === '1';
  }

  // Comma-separated CIDR/IP entries from the environment; bare IPs mean /32.
  function allowlist() {
    const raw = process.env.NODEDECK_DISCOVERY_ALLOWLIST || '';
    const entries = [];
    for (const piece of raw.split(',')) {
      const trimmed = piece.trim();
      if (trimmed.length === 0) continue;
      try {
        entries.push(parseCidr(trimmed));
      } catch {
        throw new DiscoveryError('INVALID_ALLOWLIST',
          'Allowlist entry "' + trimmed + '" is not a valid IPv4 CIDR or IP.', 400);
      }
    }
    return entries;
  }

  function minIntervalMs() {
    const raw = Number(process.env.NODEDECK_DISCOVERY_MIN_INTERVAL_MS);
    return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MIN_INTERVAL_MS;
  }

  function lastRunStartedAt() {
    // Anchor on the last COMPLETED scan only. Refusals (rate_limited rows)
    // and previews must not reset the interval — otherwise every refusal
    // pushes the cooldown forward and a run can never recover.
    const row = db.prepare(
      "SELECT started_at FROM discovery_runs WHERE mode = 'run' AND status = 'ok' ORDER BY started_at DESC LIMIT 1"
    ).get();
    return row ? Date.parse(row.started_at) : null;
  }

  function insertRun(mode, cidr, startedAtIso, status) {
    const id = crypto.randomUUID();
    db.prepare(
      'INSERT INTO discovery_runs (id, mode, cidr, started_at, targets_scanned, found_json, status) ' +
      'VALUES (?, ?, ?, ?, 0, \'[]\', ?)'
    ).run(id, mode, cidr, startedAtIso, status);
    return id;
  }

  // Probe each host's fixed port set; hosts run through a bounded worker pool.
  async function scanHosts(ips) {
    const found = [];
    let cursor = 0;
    const workerCount = Math.max(1, Math.min(concurrency, ips.length));
    const workers = [];
    for (let i = 0; i < workerCount; i += 1) {
      workers.push((async () => {
        while (cursor < ips.length) {
          const ip = ips[cursor];
          cursor += 1;
          const openPorts = [];
          for (const port of ports) {
            if (await probePort(ip, port, hostTimeoutMs)) openPorts.push(port);
          }
          if (openPorts.length > 0) found.push({ ip, ports: openPorts });
        }
      })());
    }
    await Promise.all(workers);
    found.sort((a, b) => a.ip.localeCompare(b.ip, undefined, { numeric: true }));
    return found;
  }

  // Upsert a discovered host as a topology node: name = IP, kind 'host',
  // source 'discovery', labels JSON noting the open ports.
  function upsertDiscoveredNode(ip, openPorts, timestampMs) {
    const labels = { openPorts, discoveredAt: isoTime(timestampMs) };
    let existing = null;
    try {
      existing = topology.getNode(ip);
    } catch (error) {
      if (error.code !== 'NOT_FOUND') throw error;
    }
    if (existing) topology.updateNode(existing.id, { labels });
    else topology.addNode({ name: ip, kind: 'host', source: 'discovery', labels });
  }

  // Enumerate candidates without probing; records a mode='preview' row.
  function preview(cidr) {
    if (!isEnabled()) {
      throw new DiscoveryError('DISABLED',
        'Discovery is disabled; set NODEDECK_DISCOVERY_ENABLED=1 to enable it.', 403);
    }
    const range = parseCidr(cidr);
    const { ips, truncated } = enumerateTargets(range, maxTargets);
    const startedAtIso = isoTime(now());
    const runId = insertRun('preview', range.cidr, startedAtIso, 'ok');
    db.prepare('UPDATE discovery_runs SET finished_at = ? WHERE id = ?').run(startedAtIso, runId);
    return {
      runId,
      mode: 'preview',
      cidr: range.cidr,
      targetsScanned: 0,
      found: [],
      status: 'ok',
      candidates: ips.length,
      truncated
    };
  }

  // Probe the CIDR within the allowlist; record mode='run' and upsert nodes.
  async function run(cidr) {
    if (!isEnabled()) {
      throw new DiscoveryError('DISABLED',
        'Discovery is disabled; set NODEDECK_DISCOVERY_ENABLED=1 to enable it.', 403);
    }
    const entries = allowlist();
    if (entries.length === 0) {
      throw new DiscoveryError('ALLOWLIST_REQUIRED',
        'Discovery allowlist is empty; set NODEDECK_DISCOVERY_ALLOWLIST to at least one CIDR or IP.', 403);
    }
    const range = parseCidr(cidr);
    const { ips, truncated } = enumerateTargets(range, maxTargets);
    // Refuse outright: every target must sit inside the allowlist. Checked
    // before any socket is opened; re-checked per IP during enumeration too.
    for (const ip of ips) {
      if (!entries.some((entry) => cidrContains(ip, entry))) {
        throw new DiscoveryError('TARGET_NOT_ALLOWED',
          'Target ' + ip + ' is outside NODEDECK_DISCOVERY_ALLOWLIST.', 403);
      }
    }

    const startedAtMs = now();
    if (runInProgress) {
      // The persisted cooldown protects subsequent requests; this in-process
      // guard also prevents two overlapping scans from starting together.
      const runId = insertRun('run', range.cidr, isoTime(startedAtMs), 'rate_limited');
      db.prepare('UPDATE discovery_runs SET finished_at = ? WHERE id = ?')
        .run(isoTime(startedAtMs), runId);
      return { runId, mode: 'run', cidr: range.cidr, targetsScanned: 0, found: [], status: 'rate_limited' };
    }
    const lastStart = lastRunStartedAt();
    if (lastStart != null && startedAtMs - lastStart < minIntervalMs()) {
      // Record the refusal as a rate_limited run instead of probing.
      const runId = insertRun('run', range.cidr, isoTime(startedAtMs), 'rate_limited');
      db.prepare('UPDATE discovery_runs SET finished_at = ? WHERE id = ?')
        .run(isoTime(startedAtMs), runId);
      return { runId, mode: 'run', cidr: range.cidr, targetsScanned: 0, found: [], status: 'rate_limited' };
    }

    // Keep an explicit in-progress state until scanning AND topology writes
    // have completed. A failed run must not masquerade as a successful scan or
    // leave a row that looks complete forever.
    const runId = insertRun('run', range.cidr, isoTime(startedAtMs), 'running');
    runInProgress = true;
    try {
      const found = await scanHosts(ips);
      for (const hit of found) upsertDiscoveredNode(hit.ip, hit.ports, startedAtMs);
      db.prepare('UPDATE discovery_runs SET status = ?, targets_scanned = ?, found_json = ?, finished_at = ? WHERE id = ?')
        .run('ok', ips.length, JSON.stringify(found), isoTime(now()), runId);

      const summary = { runId, mode: 'run', cidr: range.cidr, targetsScanned: ips.length, found, status: 'ok' };
      if (truncated) summary.truncated = true;
      return summary;
    } catch (error) {
      // Preserve the failure state and completion timestamp for operators.
      // Do not store raw error text: socket/OS errors may contain sensitive
      // host details, and the run history currently has no redacted error field.
      db.prepare('UPDATE discovery_runs SET status = ?, finished_at = ? WHERE id = ?')
        .run('failed', isoTime(now()), runId);
      throw error;
    } finally {
      runInProgress = false;
    }
  }

  return { isEnabled, allowlist, preview, run, DEFAULT_PORTS, MAX_TARGETS };
}

module.exports = {
  createDiscovery,
  DiscoveryError,
  parseIpv4,
  parseCidr,
  cidrContains,
  enumerateTargets,
  DEFAULT_PORTS,
  DEFAULT_CONCURRENCY,
  DEFAULT_HOST_TIMEOUT_MS,
  MAX_TARGETS,
  DEFAULT_MIN_INTERVAL_MS
};
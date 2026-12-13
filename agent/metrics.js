'use strict';
/* agent/metrics.js — opt-in host metrics for NodeDeck (issue #33).
 *
 * Wire contract v1 produced here:
 *   GET /metrics/capabilities -> { protocolVersion: 1, enabled: true,
 *                                  capabilities: [{ name, unit, elevated }] }
 *   GET /metrics/sample       -> { protocolVersion: 1, collectedAt: ISO-8601,
 *                                  metrics: { <name>: { value, unit, unavailable } } }
 *
 * HARD RULE: value === null exactly when unavailable === true. A sensor that
 * cannot be read is reported unavailable — NEVER as 0.
 *
 * Collection is synchronous, cheap, fully guarded and never spawns processes.
 * Sensor readers are injectable (options.readers) and sysfs paths are
 * overridable (options.paths) so the test-suite can force unavailable cases
 * deterministically on any host.
 */

const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const PROTOCOL_VERSION = 1;

/* Allowed capability names. `elevated` marks sensors that may need extra read
 * permission on some setups (temperature via sysfs); everything else is
 * readable without privilege. */
const CAPABILITIES = Object.freeze([
  Object.freeze({ name: 'cpu_load', unit: 'ratio', elevated: false }),
  Object.freeze({ name: 'memory', unit: 'bytes', elevated: false }),
  Object.freeze({ name: 'filesystem', unit: 'bytes', elevated: false }),
  Object.freeze({ name: 'network', unit: 'bytes-per-s', elevated: false }),
  Object.freeze({ name: 'uptime', unit: 'seconds', elevated: false }),
  Object.freeze({ name: 'temperature', unit: 'celsius', elevated: true }),
]);

const ALLOWED_NAMES = CAPABILITIES.map((c) => c.name);
const UNIT_BY_NAME = Object.fromEntries(CAPABILITIES.map((c) => [c.name, c.unit]));

/* Rounding keeps the sample payload tiny and stable across polls. */
const ROUNDERS = {
  cpu_load: (v) => Math.round(v * 1000) / 1000,
  network: (v) => Math.round(v * 10) / 10,
  temperature: (v) => Math.round(v * 10) / 10,
};

const DEFAULT_PATHS = {
  filesystemPath: '/',
  thermalDir: '/sys/class/thermal',
  hwmonDir: '/sys/class/hwmon',
  procNetDev: '/proc/net/dev',
};

function capabilities() {
  return CAPABILITIES.map((c) => ({ name: c.name, unit: c.unit, elevated: c.elevated }));
}

/* Normalize an admin-supplied metric list (config.metrics.metrics).
 * Empty/omitted/non-array means ALL capabilities are attempted best-effort.
 * Unknown names are dropped with one warning line — never a crash. */
function normalizeNames(list) {
  if (!Array.isArray(list) || list.length === 0) return ALLOWED_NAMES.slice();
  const kept = [];
  const unknown = [];
  for (const raw of list) {
    const name = String(raw).trim();
    if (!name) continue;
    if (ALLOWED_NAMES.includes(name)) {
      if (!kept.includes(name)) kept.push(name);
    } else {
      unknown.push(name);
    }
  }
  if (unknown.length > 0) {
    console.warn('metrics: ignoring unknown metric name(s): ' + unknown.join(', '));
  }
  return kept;
}

/* The HARD RULE lives in one place: anything non-finite becomes
 * { value: null, unavailable: true }. NaN/Infinity would serialize to null in
 * JSON while claiming availability, so they are rejected here. */
function entry(name, value) {
  const unit = UNIT_BY_NAME[name];
  if (typeof value === 'number' && Number.isFinite(value)) {
    const rounder = ROUNDERS[name];
    return { value: rounder ? rounder(value) : value, unit, unavailable: false };
  }
  return { value: null, unit, unavailable: true };
}

function tryRead(fn) {
  try {
    return fn();
  } catch {
    return null;
  }
}

/* --- default sensor implementations ------------------------------------ */

function readCpuLoad() {
  // Windows fabricates zeros for loadavg; reporting them would violate the
  // "never fake 0" rule, so mark the sensor unavailable there instead.
  if (process.platform === 'win32') return null;
  const avg = os.loadavg()[0];
  return typeof avg === 'number' && Number.isFinite(avg) ? avg : null;
}

function readMemoryUsed() {
  const total = os.totalmem();
  const free = os.freemem();
  if (!Number.isFinite(total) || !Number.isFinite(free)) return null;
  return Math.max(0, total - free);
}

function readFilesystem(paths) {
  // Guard: fs.statfs only exists on Node >= 18.15.
  if (typeof fs.statfs !== 'function') return null;
  return tryRead(() => {
    const st = fs.statfs(paths.filesystemPath);
    if (!st || !Number.isFinite(st.blocks) || !Number.isFinite(st.bsize)) return null;
    return st.blocks * st.bsize; // total capacity in bytes
  });
}

function readUptime() {
  const up = os.uptime();
  return Number.isFinite(up) ? up : null;
}

function readMillidegrees(file) {
  const milli = Number(fs.readFileSync(file, 'utf8').trim());
  return Number.isFinite(milli) ? milli / 1000 : null;
}

function listDir(dir) {
  return tryRead(() => fs.readdirSync(dir)) || [];
}

/* Best-effort sysfs temperature: thermal zones first, hwmon fallback.
 * Reports the highest readable sensor (worst case is what alerts care about).
 * Unreadable on this host -> null -> unavailable. */
function readTemperature(paths) {
  const readings = [];
  for (const zone of listDir(paths.thermalDir)) {
    const v = tryRead(() => readMillidegrees(path.join(paths.thermalDir, zone, 'temp')));
    if (v !== null) readings.push(v);
  }
  for (const hw of listDir(paths.hwmonDir)) {
    const dir = path.join(paths.hwmonDir, hw);
    for (const file of listDir(dir)) {
      if (!/^temp\d+_input$/.test(file)) continue;
      const v = tryRead(() => readMillidegrees(path.join(dir, file)));
      if (v !== null) readings.push(v);
    }
  }
  return readings.length > 0 ? Math.max(...readings) : null;
}

/* Parse /proc/net/dev into summed rx/tx byte counters over all non-loopback
 * interfaces. Pure and exported so it is unit-testable without Linux files. */
function parseNetDev(text) {
  let rx = 0;
  let tx = 0;
  let sawInterface = false;
  for (const line of String(text).split('\n')) {
    const idx = line.indexOf(':');
    if (idx < 0) continue; // header lines ("Inter-| Receive | Transmit")
    const iface = line.slice(0, idx).trim();
    if (iface === 'lo') continue;
    const fields = line.slice(idx + 1).trim().split(/\s+/);
    if (fields.length < 7) continue; // need rx bytes (0) .. tx bytes (6)
    const r = Number(fields[0]);
    const t = Number(fields[6]);
    if (!Number.isFinite(r) || !Number.isFinite(t)) continue;
    rx += r;
    tx += t;
    sawInterface = true;
  }
  return sawInterface ? { rx, tx } : null;
}

/* Network rate needs two polls to form a baseline; the first sample reports
 * unavailable rather than a fabricated number. Counters that go backwards
 * (interface flap / reboot) also report unavailable instead of negatives. */
function createNetworkReader(paths) {
  let prev = null; // { atMs, bytes }
  return function readNetworkRate() {
    if (process.platform !== 'linux') return null;
    const parsed = tryRead(() => parseNetDev(fs.readFileSync(paths.procNetDev, 'utf8')));
    if (!parsed) return null;
    const now = Date.now();
    const bytes = parsed.rx + parsed.tx;
    const last = prev;
    prev = { atMs: now, bytes };
    if (!last) return null; // no baseline yet
    const dtSec = (now - last.atMs) / 1000;
    if (dtSec <= 0) return null;
    const delta = bytes - last.bytes;
    if (delta < 0) return null; // counter reset
    return delta / dtSec;
  };
}

/* Build a collector. options:
 *   - names:   admin-restricted metric list (config.metrics.metrics)
 *   - paths:   sysfs/statfs overrides (config.metrics.paths)
 *   - readers: injected per-metric reader functions (tests)
 * collect() returns the wire-contract sample object. */
function createCollector(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const names = normalizeNames(opts.names);
  const paths = Object.assign({}, DEFAULT_PATHS, opts.paths && typeof opts.paths === 'object' ? opts.paths : {});
  const injected = opts.readers && typeof opts.readers === 'object' ? opts.readers : {};
  const networkReader = createNetworkReader(paths);

  const defaults = {
    cpu_load: readCpuLoad,
    memory: readMemoryUsed,
    filesystem: () => readFilesystem(paths),
    network: networkReader,
    uptime: readUptime,
    temperature: () => readTemperature(paths),
  };

  function collect() {
    const metrics = {};
    for (const name of names) {
      const reader = typeof injected[name] === 'function' ? injected[name] : defaults[name];
      let value;
      try {
        value = reader();
      } catch {
        value = null; // a throwing reader degrades to unavailable, never crashes
      }
      metrics[name] = entry(name, value);
    }
    return {
      protocolVersion: PROTOCOL_VERSION,
      collectedAt: new Date().toISOString(),
      metrics,
    };
  }

  return { collect, capabilities };
}

module.exports = {
  PROTOCOL_VERSION,
  CAPABILITIES,
  ALLOWED_NAMES,
  capabilities,
  createCollector,
  parseNetDev,
};
'use strict';

// Reproducible scale benchmark for NodeDeck (issue #39).
//
// Seeds ephemeral temp SQLite volumes at three tiers, measures ingest and
// read timings against the real modules, boots the actual HTTP server with
// a seeded services file and records p95 latencies over public endpoints,
// samples event-loop lag and peak RSS throughout, asserts every metric
// against the published budgets (docs/PERFORMANCE.md), and writes a JSON
// baseline report. Usage:
//   node scripts/bench.js [--tiers=small,large]
// Env: NODEDECK_BENCH_TIERS (comma-separated, default "small,medium,large"),
//      NODEDECK_BENCH_OUT (report path, default reports/baseline.json).
// Exit code 1 when any budget is exceeded.

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, execSync } = require('node:child_process');
const { openDatabase, runMigrations, MIGRATIONS } = require('../server/db.js');
const { createStore } = require('../server/store.js');
const { createTopologyStore } = require('../server/topology.js');

const TIERS = {
  small: { services: 100, samplesPerService: 50, nodes: 100, edgesPerNode: 1 },
  medium: { services: 500, samplesPerService: 100, nodes: 500, edgesPerNode: 1 },
  large: { services: 1000, samplesPerService: 200, nodes: 1000, edgesPerNode: 2 }
};

// Budgets in ms / MB — the contract published in docs/PERFORMANCE.md.
const BUDGETS = {
  small: { ingestMs: 3000, latestMs: 500, edgeQueryMs: 200, p95ServicesMs: 25, p95HealthMs: 15, peakRssMB: 200 },
  medium: { ingestMs: 12000, latestMs: 1500, edgeQueryMs: 400, p95ServicesMs: 40, p95HealthMs: 25, peakRssMB: 350 },
  large: { ingestMs: 25000, latestMs: 3000, edgeQueryMs: 800, p95ServicesMs: 60, p95HealthMs: 40, peakRssMB: 500 }
};

function p95(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1);
  return sorted[idx];
}

// Pure budget check — exported so tests/perf.test.js can exercise it.
function evaluate(results, budgets) {
  const failures = [];
  for (const [key, budget] of Object.entries(budgets)) {
    const value = results[key];
    if (typeof value !== 'number' || value > budget) {
      failures.push(`${key}: ${value} > budget ${budget}`);
    }
  }
  return failures;
}

function seedTier(tierName, port) {
  const spec = TIERS[tierName];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nodedeck-bench-${tierName}-`));
  const db = openDatabase(dir);
  runMigrations(db, MIGRATIONS);
  const store = createStore(db);
  const topology = createTopologyStore(db);

  const services = [];
  for (let i = 0; i < spec.services; i += 1) {
    // Probe target points at the bench server's own health endpoint so the
    // scheduler's probes stay cheap and deterministic.
    services.push({ id: `svc-${i}`, name: `Service ${i}`, url: `http://127.0.0.1:${port}/api/v1/health`, intervalMs: 60000 });
  }
  store.replaceServices(services);

  // History ingest timed as one transaction — the scheduler write path shape.
  const insertSample = db.prepare(
    'INSERT INTO history_samples (service_id, state, status_code, latency_ms, error, checked_at) VALUES (?, ?, ?, ?, NULL, ?)'
  );
  const ingestStart = Date.now();
  db.exec('BEGIN');
  for (const svc of services) {
    for (let j = 0; j < spec.samplesPerService; j += 1) {
      insertSample.run(svc.id, 'up', 200, 5 + (j % 40), new Date(ingestStart - (spec.samplesPerService - j) * 60000).toISOString());
    }
  }
  db.exec('COMMIT');
  const ingestMs = Date.now() - ingestStart;

  // Topology graph via direct inserts (fast, deterministic, CHECK-valid).
  const insertNode = db.prepare(
    'INSERT INTO topology_nodes (id, name, kind, source, labels, tags, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  );
  const insertEdge = db.prepare(
    'INSERT INTO topology_edges (id, source_node_id, target_node_id, relation, verified, evidence, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?)'
  );
  const now = new Date().toISOString();
  const nodeIds = [];
  db.exec('BEGIN');
  for (let i = 0; i < spec.nodes; i += 1) {
    const id = `node-${i}`;
    nodeIds.push(id);
    insertNode.run(id, `Node ${i}`, i % 2 === 0 ? 'service' : 'host', 'manual', '{}', '[]', now, now);
  }
  for (let i = 0; i < nodeIds.length; i += 1) {
    for (let k = 1; k <= spec.edgesPerNode; k += 1) {
      const target = nodeIds[(i + k) % nodeIds.length];
      const relation = k % 2 === 1 ? 'depends_on' : 'connects_to';
      insertEdge.run(`edge-${i}-${k}`, nodeIds[i], target, relation, 0, now);
    }
  }
  db.exec('COMMIT');

  const latestStart = Date.now();
  store.latestSamples();
  const latestMs = Date.now() - latestStart;

  // Filtered edge queries through the indexed path (migration v8 indexes).
  const edgeTimes = [];
  for (let i = 0; i < 20; i += 1) {
    const nodeId = nodeIds[(i * 7) % nodeIds.length];
    const t0 = process.hrtime.bigint();
    topology.listEdges({ nodeId });
    edgeTimes.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  const edgeQueryMs = Math.max(...edgeTimes);

  db.close();
  return { dir, services, ingestMs, latestMs, edgeQueryMs };
}

async function waitForHealth(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/v1/health`);
      if (res.ok) return;
    } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error('bench server did not become healthy within ' + timeoutMs + 'ms');
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

async function measureHttp(seeded) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const servicesFile = path.join(seeded.dir, 'services.json');
  // Rewrite URLs so scheduler probes hit the spawned server's health route.
  const services = seeded.services.map((svc) => ({ ...svc, url: `http://127.0.0.1:${port}/api/v1/health` }));
  fs.writeFileSync(servicesFile, JSON.stringify(services));

  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js')], {
    env: {
      ...process.env,
      NODEDECK_DATA_DIR: seeded.dir,
      NODEDECK_SERVICES_FILE: servicesFile,
      PORT: String(port)
    },
    stdio: 'ignore'
  });

  try {
    await waitForHealth(port, 15000);
    const serviceTimes = [];
    const healthTimes = [];
    for (let i = 0; i < 30; i += 1) {
      let t0 = process.hrtime.bigint();
      await fetch(`http://127.0.0.1:${port}/api/v1/services`);
      serviceTimes.push(Number(process.hrtime.bigint() - t0) / 1e6);
      t0 = process.hrtime.bigint();
      await fetch(`http://127.0.0.1:${port}/api/v1/health`);
      healthTimes.push(Number(process.hrtime.bigint() - t0) / 1e6);
    }
    return { p95ServicesMs: p95(serviceTimes), p95HealthMs: p95(healthTimes) };
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
  }
}

function startSampler() {
  let last = Date.now();
  let worstLagMs = 0;
  let peakRssBytes = 0;
  const timer = setInterval(() => {
    const now = Date.now();
    worstLagMs = Math.max(worstLagMs, now - last - 1000);
    last = now;
    peakRssBytes = Math.max(peakRssBytes, process.memoryUsage().rss);
  }, 200);
  return function stop() {
    clearInterval(timer);
    peakRssBytes = Math.max(peakRssBytes, process.memoryUsage().rss);
    return { eventLoopLagMs: worstLagMs, peakRssMB: Math.round(peakRssBytes / 1048576) };
  };
}

function safeGitHead() {
  try {
    return execSync('git rev-parse --short HEAD', { cwd: path.join(__dirname, '..'), encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

async function main() {
  const args = process.argv.slice(2);
  const tiersArg = (args.find((a) => a.startsWith('--tiers=')) || '').slice('--tiers='.length)
    || process.env.NODEDECK_BENCH_TIERS
    || 'small,medium,large';
  const outPath = process.env.NODEDECK_BENCH_OUT || path.join(__dirname, '..', 'reports', 'baseline.json');
  const tierNames = tiersArg.split(',').map((s) => s.trim()).filter(Boolean);
  for (const name of tierNames) {
    if (!TIERS[name]) throw new Error('Unknown tier: ' + name + ' (known: ' + Object.keys(TIERS).join(', ') + ')');
  }

  console.log('NodeDeck scale benchmark (issue #39)');
  const stopSampler = startSampler();
  const tierResults = {};
  let overallPass = true;

  for (const name of tierNames) {
    const spec = TIERS[name];
    console.log(`\n== tier ${name}: ${spec.services} services x ${spec.samplesPerService} samples, ${spec.nodes} nodes ==`);
    const seeded = seedTier(name, 0);
    const http = await measureHttp(seeded);
    fs.rmSync(seeded.dir, { recursive: true, force: true });

    const results = {
      ingestMs: seeded.ingestMs,
      latestMs: seeded.latestMs,
      edgeQueryMs: seeded.edgeQueryMs,
      p95ServicesMs: Math.round(http.p95ServicesMs * 10) / 10,
      p95HealthMs: Math.round(http.p95HealthMs * 10) / 10
    };
    const failures = evaluate(results, BUDGETS[name]);
    tierResults[name] = { results, budgets: BUDGETS[name], failures };
    if (failures.length > 0) overallPass = false;
    for (const [key, value] of Object.entries(results)) {
      const mark = value <= BUDGETS[name][key] ? 'PASS' : 'FAIL';
      console.log(`   ${key}: ${value} (budget ${BUDGETS[name][key]}) ${mark}`);
    }
  }

  const global = stopSampler();
  const largest = tierNames.reduce((a, b) => (TIERS[a].services >= TIERS[b].services ? a : b));
  const globalFailures = evaluate(global, { peakRssMB: BUDGETS[largest].peakRssMB });
  if (globalFailures.length > 0) overallPass = false;
  console.log(`\n== global (evaluated against tier ${largest}) ==`);
  console.log(`   eventLoopLagMs: ${global.eventLoopLagMs}`);
  console.log(`   peakRssMB: ${global.peakRssMB} (budget ${BUDGETS[largest].peakRssMB}) ${global.peakRssMB <= BUDGETS[largest].peakRssMB ? 'PASS' : 'FAIL'}`);

  const report = {
    generatedAt: new Date().toISOString(),
    gitHead: safeGitHead(),
    tiers: tierResults,
    global,
    budgets: BUDGETS,
    pass: overallPass
  };
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n');
  console.log(`\nbaseline written to ${outPath}`);
  console.log(overallPass ? 'ALL BUDGETS MET' : 'BUDGET REGRESSION DETECTED');
  process.exitCode = overallPass ? 0 : 1;
}

if (require.main === module) {
  main().catch((error) => {
    console.error('bench failed:', error.message);
    process.exit(1);
  });
}

module.exports = { TIERS, BUDGETS, evaluate, p95 };
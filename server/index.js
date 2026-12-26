'use strict';

// NodeDeck bootstrap runtime entry point. Thin wiring: open the SQLite
// database, apply migrations, seed configuration, start the probe scheduler
// and serve the dashboard + API. Issue #17 adds backup/restore operations and
// optional scheduled backups into the backup directory (default <DATA_DIR>/backups,
// which persists inside the mounted /data volume under Docker). Logic lives in
// server/db.js, store.js, services.js, probe.js, scheduler.js, api.js, backup.js
// and static.js.

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { URL } = require('node:url');

const { openDatabase, runMigrations, getSchemaVersion, MIGRATIONS } = require('./db');
const { createStore } = require('./store');
const { seedConfig, validateServices } = require('./services');
const { probe } = require('./probe');
const { createScheduler } = require('./scheduler');
const { createApiRouter, sendJson } = require('./api');
const { createDiagnostics } = require('./diagnostics');
const { createMetrics } = require('./metrics');
const { createAuth } = require('./auth');
const { createVault } = require('./vault');
const { createAudit } = require('./audit');
const { createTopologyStore } = require('./topology');
const { createDiscovery } = require('./discovery');
const { createRuleEngine } = require('./rules');
const { createActionRegistry } = require('./actions');
const { createOutbox } = require('./outbox');
const { createNotifier } = require('./notifier');
const { createPostCyclePipeline } = require('./postCycle');
const { createIncidents } = require('./incidents');
const { createAssistantProviders } = require('./assistantProviders');
const { createAssistantTools } = require('./assistantTools');
const { createAssistantProposals } = require('./assistantProposals');
const { createAssistantApprovals } = require('./assistantApprovals');
const { createAssistantRateLimit } = require('./assistantRateLimit');
const { createAssistantFeedback } = require('./assistantFeedback');
const { createAssistantCapacity } = require('./assistantCapacity');
const { parseEnvInteger, parseEnvString } = require('./env');
const { createSelfTest } = require('./selftest');
const { serveStatic, configureCsp } = require('./static');
const {
  BackupError,
  MAX_IMPORT_BYTES,
  createBackup,
  importBackupFile,
  listBackups,
  pruneBackups,
  validateBackup,
  assertSecretsAvailable,
  restoreBackup,
  createScheduledBackups
} = require('./backup');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = process.env.NODEDECK_DATA_DIR || path.join(ROOT, 'data');
const SERVICES_FILE = process.env.NODEDECK_SERVICES_FILE || path.join(DATA_DIR, 'services.json');
// Issue #81: fail-fast env parsing — invalid values stop startup with a clear
// message instead of passing NaN through silently.
const PORT = parseEnvInteger('PORT', process.env.PORT, { min: 1, max: 65535, fallback: 8097 });
const HOST = parseEnvString('HOST', process.env.HOST, { fallback: '127.0.0.1' });
const VERSION = process.env.npm_package_version || require('../package.json').version;
const BACKUP_DIR = process.env.NODEDECK_BACKUP_DIR || path.join(DATA_DIR, 'backups');
// Issue #81 fail-fast parsing (also issue #79: an invalid NODEDECK_BACKUP_KEEP
// refuses startup here; runtime pruneBackups keep<1 guard stays in backup.js).
const BACKUP_KEEP = parseEnvInteger('NODEDECK_BACKUP_KEEP', process.env.NODEDECK_BACKUP_KEEP, { min: 0, max: 365, fallback: 7 });
const BACKUP_INTERVAL_MS = parseEnvInteger('NODEDECK_BACKUP_INTERVAL_MS', process.env.NODEDECK_BACKUP_INTERVAL_MS, { min: 0, fallback: 0 });
// Issue #16: session lifetime, kiosk (read-only) mode, vault encryption key.
const SESSION_TTL_MS = parseEnvInteger('NODEDECK_SESSION_TTL_MS', process.env.NODEDECK_SESSION_TTL_MS, { min: 1, fallback: 43_200_000 });
const KIOSK_MODE = process.env.NODEDECK_KIOSK === '1' || process.env.NODEDECK_KIOSK === 'true';
// Issue #98: administrator-managed CSP origin allowlist and report-only rollout.
const CSP_EXTRA_ORIGINS = (process.env.NODEDECK_CSP_EXTRA_ORIGINS || '')
  .split(',').map((value) => value.trim()).filter(Boolean);
const CSP_REPORT_ONLY = process.env.NODEDECK_CSP_REPORT_ONLY === '1' || process.env.NODEDECK_CSP_REPORT_ONLY === 'true';
const SECRET_KEY = process.env.NODEDECK_SECRET_KEY || '';

// Issue #33: host metrics polling of the integration agent (opt-in, off by
// default). NODEDECK_METRICS_ENABLED=true turns collection on; the agent base
// URL and target id below point at its /metrics endpoints.
const METRICS_ENABLED = process.env.NODEDECK_METRICS_ENABLED === 'true' || process.env.NODEDECK_METRICS_ENABLED === '1';
const METRICS_AGENT_URL = process.env.NODEDECK_METRICS_AGENT_URL || 'http://127.0.0.1:8792';
const METRICS_TARGET_ID = process.env.NODEDECK_METRICS_SERVICE_ID || 'host-agent';

let shuttingDown = false;

// Issue #76: the request handler is a pure factory so the guard path can be
// unit-tested without booting the whole monitor. Every await inside it is
// contained: a throw becomes a 500 INTERNAL instead of an unhandled rejection.
function createRequestHandler(api, staticFn) {
  return async (req, res) => {
    let parsed;
    try { parsed = new URL(req.url, 'http://localhost'); } catch { res.writeHead(400).end('Bad request'); return; }
    try {
      if (await api.handle(req, res, parsed)) return;
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { Allow: 'GET, HEAD' }).end('Method not allowed');
        return;
      }
      await staticFn(parsed.pathname, res, req.method);
    } catch (error) {
      console.error('[NodeDeck] request handler failed:', error.message);
      if (res.headersSent) {
        res.end();
        return;
      }
      sendJson(res, 500, { error: 'INTERNAL', message: 'Internal server error' });
    }
  };
}

// Stream an uploaded .db body to a temp file, bounded at MAX_IMPORT_BYTES.
// Declared Content-Length above the cap is rejected before reading anything;
// chunked bodies are cut early once the accumulated bytes pass the cap.
function saveUploadToTempFile(req) {
  const declared = Number(req.headers['content-length'] || 0);
  if (Number.isFinite(declared) && declared > MAX_IMPORT_BYTES) {
    return Promise.reject(new BackupError('UPLOAD_TOO_LARGE',
      'Upload too large (limit ' + MAX_IMPORT_BYTES + ' bytes)'));
  }
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const tmpPath = path.join(BACKUP_DIR, '.upload-' + Date.now() + '-' + process.pid + '.db');
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(tmpPath);
    let total = 0;
    let failed = false;
    const fail = (error) => {
      if (failed) return;
      failed = true;
      req.destroy();
      out.destroy();
      try { fs.unlinkSync(tmpPath); } catch { /* best effort */ }
      reject(error);
    };
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_IMPORT_BYTES) {
        fail(new BackupError('UPLOAD_TOO_LARGE',
          'Upload too large (limit ' + MAX_IMPORT_BYTES + ' bytes)'));
        return;
      }
      // The byte cap bounds the stream buffer, so plain writes without
      // drain handling cannot grow unbounded.
      out.write(chunk);
    });
    req.on('end', () => {
      if (!failed) out.end(() => resolve(tmpPath));
    });
    req.on('error', fail);
    out.on('error', fail);
  });
}

async function main() {
  // Issue #76: last-resort process guards so a stray throw or rejection never
  // kills the monitor silently. Once graceful shutdown has begun we only log —
  // forcing an exit here would turn a clean SIGTERM drain into a non-zero exit.
  process.on('unhandledRejection', (reason) => {
    console.error('[NodeDeck] unhandled rejection:', (reason && reason.stack) || reason);
    if (!shuttingDown) process.exit(1);
  });
  process.on('uncaughtException', (error) => {
    console.error('[NodeDeck] uncaught exception:', error.stack || error.message);
    if (!shuttingDown) process.exit(1);
  });
  await fsp.mkdir(DATA_DIR, { recursive: true });
  const db = openDatabase(DATA_DIR);
  runMigrations(db, MIGRATIONS);
  const store = createStore(db);
  // File-based config workflow: services.json is seeded/re-seeded into the
  // volume by mtime; when no file is mounted the database is authoritative.
  const services = await seedConfig(store, SERVICES_FILE);

  // Issue #30: shared audit instance reused by the rule engine, the API and
  // the notifier; the outbox queue separates side effects from evaluation.
  const auditInstance = createAudit({ db });
  const outboxInstance = createOutbox({ db });
  // Issue #97: admin channel config for ntfy/Gotify/email. Non-secret settings
  // ride env; secrets are read from the encrypted vault first (names below),
  // falling back to env so compose deployments keep working. The getter is
  // lazy — it runs at dispatch time, after the vault instance exists.
  const vaultSecret = (name) => {
    try { return vaultInstance.decrypt(name); } catch { return null; }
  };
  const channelConfig = () => ({
    ntfy: {
      url: process.env.NODEDECK_NTFY_URL || '',
      topic: process.env.NODEDECK_NTFY_TOPIC || 'nodedeck',
      priority: Number(process.env.NODEDECK_NTFY_PRIORITY) || undefined,
      token: vaultSecret('notify-ntfy-token') || process.env.NODEDECK_NTFY_TOKEN || null
    },
    gotify: {
      url: process.env.NODEDECK_GOTIFY_URL || '',
      priority: Number(process.env.NODEDECK_GOTIFY_PRIORITY) || undefined,
      token: vaultSecret('notify-gotify-token') || process.env.NODEDECK_GOTIFY_TOKEN || null
    },
    email: {
      host: process.env.NODEDECK_SMTP_HOST || '',
      port: Number(process.env.NODEDECK_SMTP_PORT) || 587,
      startTLS: process.env.NODEDECK_SMTP_STARTTLS !== 'false',
      user: process.env.NODEDECK_SMTP_USER || null,
      pass: vaultSecret('notify-smtp-password') || process.env.NODEDECK_SMTP_PASS || null,
      from: process.env.NODEDECK_SMTP_FROM || '',
      to: (process.env.NODEDECK_SMTP_TO || '').split(',').map((s) => s.trim()).filter(Boolean)
    }
  });
  const notifier = createNotifier({ outbox: outboxInstance, audit: auditInstance, channelConfig });

  // Issue #35: incident lifecycle derived from sustained failure/recovery
  // transitions of persisted samples; lifecycle ops audit through the shared
  // audit instance.
  const incidentsInstance = createIncidents({ db, audit: auditInstance });

  // Issue #33: opt-in host metrics. Disabled unless NODEDECK_METRICS_ENABLED
  // is true; collection rides the probe-cycle hook, aggregation+pruning at most
  // hourly. Manual collect/downsample reach the same instance via the API.
  const metricsInstance = createMetrics({
    db,
    audit: auditInstance,
    config: { metrics: { enabled: METRICS_ENABLED } }
  });
  let lastMetricsDownsampleMs = 0;

  // Issue #47: runPostProbePipeline (shared post-probe pipeline from
  // server/postCycle.js, wired below once the rule engine exists) is used by
  // both the scheduler hook and the manual probe.now action.

  // Issue #30/#35: after each probe cycle, derive incidents for ONLY the
  // services whose samples were persisted this cycle, evaluate rules for them,
  // then drain the notification outbox. The scheduler contains hook failures
  // so scheduling never dies.
  const scheduler = createScheduler({
    store,
    probeFn: probe,
    onCycleComplete: async (serviceIds) => {
      await runPostProbePipeline.run(serviceIds);
      // Issue #33: poll the agent's metrics endpoints, then run the hourly
      // aggregate+prune pass. Telemetry is best-effort: an unreachable agent
      // or a metrics failure never breaks the cycle or starves alerting.
      if (METRICS_ENABLED) {
        try {
          await metricsInstance.collect(METRICS_TARGET_ID, METRICS_AGENT_URL);
        } catch {
          // Contained: scheduling and alerting continue regardless.
        }
        if (Date.now() - lastMetricsDownsampleMs >= 3_600_000) {
          lastMetricsDownsampleMs = Date.now();
          try {
            metricsInstance.downsample(new Date().toISOString());
          } catch {
            // Contained likewise.
          }
        }
      }
    }
  });
  scheduler.setServices(services);

  // --- Issue #19 modules: topology store, discovery scanner, event-rule engine
  // and the declared-action registry. Registry handlers close over these.
  const topologyStore = createTopologyStore(db);
  const discovery = createDiscovery({ db, topology: topologyStore });
  const vaultInstance = createVault({ db, secretKey: SECRET_KEY });
  const ruleEngine = createRuleEngine({
    db,
    audit: auditInstance,
    outbox: outboxInstance,
    listServices: () => store.listServices(),
    getLatestSample: (serviceId) => db.prepare(
      'SELECT id, state, status_code AS statusCode, latency_ms AS latencyMs, error, checked_at ' +
      'FROM history_samples WHERE service_id = ? ORDER BY id DESC LIMIT 1'
    ).get(serviceId) || null,
    getLastTwoSamples: (serviceId) => db.prepare(
      'SELECT id, state, status_code AS statusCode, latency_ms AS latencyMs, error, checked_at ' +
      'FROM history_samples WHERE service_id = ? ORDER BY id DESC LIMIT 2'
    ).all(serviceId)
  });
  // Issue #47: shared post-probe pipeline (server/postCycle.js) so manual
  // probe actions and scheduled cycles behave identically. Created after the
  // rule engine exists; the scheduler closure above only calls it at runtime.
  const runPostProbePipeline = createPostCyclePipeline({
    incidents: incidentsInstance,
    ruleEngine,
    notifier
  });

  const actionRegistry = createActionRegistry({
    handlers: {
      // Issue #47: a manual probe runs the SAME post-probe pipeline as a
      // scheduled cycle — incidents, rules and notification dispatch fire
      // immediately for the services whose samples were actually persisted.
      'probe.now': async () => {
        const targets = store.listServices();
        let probed = 0;
        let failed = 0;
        const persistedIds = [];
        for (const service of targets) {
          try {
            store.recordSample(service.id, await probe(service));
            probed += 1;
            persistedIds.push(service.id);
          } catch {
            failed += 1;
          }
        }
        await runPostProbePipeline.run(persistedIds);
        return { probed, failed, total: targets.length };
      },
      'rules.evaluate': () => ruleEngine.evaluate({ dryRun: false }),
      'topology.purge_discovered': () => {
        const nodes = topologyStore.listNodes({ source: 'discovered' });
        for (const node of nodes) topologyStore.deleteNode(node.id);
        return { purged: nodes.length };
      },
      'vault.revoke': (params) => vaultInstance.revoke((params || {}).name)
    }
  });

  // --- Backup operations (issue #17) ---
  function createBackupNow() {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const manifest = createBackup(db, { destDir: BACKUP_DIR, appVersion: VERSION });
    pruneBackups(BACKUP_DIR, BACKUP_KEEP);
    return manifest;
  }

  async function importBackup(req) {
    const tmpPath = await saveUploadToTempFile(req);
    try {
      return importBackupFile({
        sourcePath: tmpPath,
        destDir: BACKUP_DIR,
        appVersion: VERSION,
        currentSchemaVersion: getSchemaVersion(db)
      });
    } finally {
      try { fs.unlinkSync(tmpPath); } catch { /* best effort */ }
    }
  }

  function getBackupFile(name) {
    // Exact match against the listing — traversal names can never resolve.
    const manifest = listBackups(BACKUP_DIR).find((backup) => backup.dbFile === name);
    if (!manifest) throw new BackupError('NOT_FOUND', 'Unknown backup: ' + name);
    const filePath = path.join(BACKUP_DIR, manifest.dbFile);
    return { filename: manifest.dbFile, filePath, sizeBytes: fs.statSync(filePath).size };
  }

  async function restoreByName(name) {
    const manifest = listBackups(BACKUP_DIR).find((backup) => backup.dbFile === name);
    if (!manifest) throw new BackupError('NOT_FOUND', 'Unknown backup: ' + name);
    // Secrets-bearing restores need the external encryption key explicitly;
    // refusing loudly here keeps secrets from being silently lost.
    assertSecretsAvailable(manifest);
    validateBackup(path.join(BACKUP_DIR, manifest.dbFile), manifest, { currentSchemaVersion: getSchemaVersion(db) });
    // Pause writers for the atomic swap, then resume ticking. The running
    // process keeps its original file handle until restarted — restart after
    // an in-place restore to load the restored data.
    await scheduler.stop();
    try {
      return restoreBackup({ dbPath: path.join(BACKUP_DIR, manifest.dbFile), manifest, dataDir: DATA_DIR });
    } finally {
      scheduler.start();
    }
  }

  // Issue #39 bounded metrics snapshot served at /api/v1/diagnostics (admin-only).
  const diagnosticsInstance = createDiagnostics({ db, getSchemaVersion: () => getSchemaVersion(db) });

  // Issue #52 first milestone: deterministic self-test checks are always available
  // without an LLM, provider, model download, or additional runtime dependency.
  const selftestInstance = createSelfTest({
    db,
    dataDir: DATA_DIR,
    getServices: () => store.listServices(),
    getLatestSamples: () => store.latestSamples(),
    getSchedulingMetrics: () => scheduler.metrics(),
    getSchemaVersion: () => getSchemaVersion(db),
    expectedSchemaVersion: MIGRATIONS[MIGRATIONS.length - 1].version,
    listBackups: () => listBackups(BACKUP_DIR),
    getOutboxStats: () => outboxInstance.stats()
  });

  // Issue #42: a single auth instance shared with the router so the periodic
  // expired-session sweep below can purge orphaned/expired session rows.
  const authInstance = createAuth({ db, sessionTtlMs: SESSION_TTL_MS });

  // Issue #52: assistant stack — providers (meta + vault), read-only tools,
  // proposal workflow and the capacity module, wired as one `assistant` dep.
  const assistantProviders = createAssistantProviders({ db, vault: vaultInstance });
  const assistantTools = createAssistantTools({
    getServices: () => store.listServices(),
    getLatestSamples: () => store.latestSamples(),
    getSchedulingMetrics: () => scheduler.metrics(),
    getRecentIncidents: () => incidentsInstance.listIncidents({}),
    getAgentStatus: () => ({ reachable: Boolean(scheduler.metrics().ready), version: VERSION }),
    validateServiceConfig: (services) => {
      try { validateServices(services); return []; } catch (error) { return [error.message]; }
    },
    runSelfTest: () => selftestInstance.run()
  });
  const assistantProposals = createAssistantProposals({
    discovery,
    validateServiceConfig: (entry) => validateServices([entry])[0],
    persistServices: (entries) => {
      const before = store.listServices();
      store.replaceServices(validateServices(entries));
      return before;
    },
    audit: auditInstance
  });
  // Issue #81: the API route now uses ONE buildCapacityReport flow (same as
  // scripts/assistant-capacity.js) instead of calling raw factory methods.
  const assistant = { providers: assistantProviders, tools: assistantTools, proposals: assistantProposals, capacity: createAssistantCapacity({ fetchImpl: globalThis.fetch }) };
  const assistantApprovals = createAssistantApprovals({ db });
  assistant.approvals = assistantApprovals;
  // Issue #52 groundwork: API-level ask rate limit and suggestion feedback.
  assistant.rateLimit = createAssistantRateLimit({});
  assistant.feedback = createAssistantFeedback({ db });

  // Issue #96: server-side per-user board layouts (user_boards, migration v11).
  const boardsInstance = require('./boardsStore').createBoardsStore({ db });

  // Issue #95: remote-agent protocol. Discovery stays controller-gated: the
  // CIDR allowlist comes from NODEDECK_AGENT_DISCOVERY_CIDRS (comma-separated)
  // and an agent without it cannot be granted the discovery capability.
  const agentRegistry = require('./agentRegistry').createAgentRegistry({
    db,
    audit: (action, target, detail) => auditInstance.record({ actor: 'controller', action, target, detail }),
    approvedCidrs: String(process.env.NODEDECK_AGENT_DISCOVERY_CIDRS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  });

  const api = createApiRouter({
    version: VERSION,
    getServices: () => services,
    getSchedulingMetrics: () => scheduler.metrics(),
    getSchemaVersion: () => getSchemaVersion(db),
    getLatestSamples: () => store.latestSamples(),
    listBackups: () => listBackups(BACKUP_DIR),
    createBackup: createBackupNow,
    importBackup,
    getBackupFile,
    restoreByName,
    selftest: selftestInstance,
    auth: authInstance,
    vault: vaultInstance,
    topology: topologyStore,
    discovery,
    actions: actionRegistry,
    rules: ruleEngine,
    incidents: incidentsInstance,
    metrics: metricsInstance,
    assistant,
    audit: auditInstance,
    outbox: outboxInstance,
    notifier, // #97: admin test-delivery action (POST /api/v1/notify/test)
    boards: boardsInstance, // #96: per-user saved board layouts (GET/POST/DELETE /api/v1/boards)
    agentRegistry, // #95: remote-agent enrol/approve/revoke/poll protocol
    diagnostics: diagnosticsInstance,
    kiosk: KIOSK_MODE,
    sessionTtlMs: SESSION_TTL_MS
  });

  const scheduledBackups = createScheduledBackups({
    destDir: BACKUP_DIR,
    intervalMs: BACKUP_INTERVAL_MS,
    keep: BACKUP_KEEP,
    openDbFactory: () => openDatabase(DATA_DIR),
    appVersion: VERSION
  });

  // Issue #98: least-privilege CSP — allowed origins are derived from the
  // configured service URLs plus the admin env allowlist; invalid entries are
  // dropped by configureCsp and never reach the header.
  configureCsp({
    extraOrigins: CSP_EXTRA_ORIGINS,
    reportOnly: CSP_REPORT_ONLY,
    originCollector: () => store.listServices().map((service) => service.url)
  });

  const server = http.createServer(createRequestHandler(api, serveStatic));

  // Issue #76: listen failures (e.g. EADDRINUSE) surface as a clear diagnostic
  // and a hard exit instead of a silently dead monitor.
  server.on('error', (error) => {
    console.error('[NodeDeck] HTTP server error' + (error.code ? ' (' + error.code + ')' : '') + ': ' + error.message);
    process.exit(1);
  });

  // Graceful-drain support: track live sockets and their in-flight request
  // counts so shutdown can sever idle keep-alive connections immediately
  // instead of waiting for each pooled connection to reach its HTTP
  // keep-alive timeout — a wait whose duration varies by environment.
  const liveSockets = new Set();
  server.on('connection', (socket) => {
    liveSockets.add(socket);
    socket.inflightRequests = 0;
    socket.once('close', () => liveSockets.delete(socket));
  });
  server.on('request', (req, res) => {
    const socket = req.socket;
    socket.inflightRequests += 1;
    // 'close' fires exactly once per response lifecycle, covering both
    // completed and aborted responses.
    res.once('close', () => {
      socket.inflightRequests = Math.max(0, socket.inflightRequests - 1);
    });
  });

  server.listen(PORT, HOST, () => {
    console.log('[NodeDeck] listening on ' + HOST + ':' + PORT);
    console.log('[NodeDeck] loaded ' + services.length + ' configured services');
    console.log('[NodeDeck] schema version ' + getSchemaVersion(db) + ', database ' + path.join(DATA_DIR, 'nodedeck.db'));
    if (KIOSK_MODE) {
      console.log('[NodeDeck] kiosk mode enabled: the API is read-only (logout allowed)');
    }
    if (!SECRET_KEY) {
      console.log('[NodeDeck] warning: NODEDECK_SECRET_KEY is not set — credential vault writes/reads will refuse until it is configured');
    }
    if (scheduledBackups.enabled) {
      scheduledBackups.start();
      console.log('[NodeDeck] scheduled backups every ' + BACKUP_INTERVAL_MS + ' ms into ' + BACKUP_DIR + ' (keep ' + BACKUP_KEEP + ')');
    }
  });
  diagnosticsInstance.start();
  scheduler.start();

  // Issue #42: bounded cleanup path for orphaned/expired sessions — purge at
  // startup and every 10 minutes (resolveSession also deletes lazily on use).
  const SESSION_PURGE_INTERVAL_MS = 600000;
  function purgeSessions() {
    try {
      authInstance.purgeExpiredSessions();
    } catch (error) {
      console.error('[NodeDeck] session purge failed:', error.message);
    }
  }
  purgeSessions();
  const sessionPurgeTimer = setInterval(purgeSessions, SESSION_PURGE_INTERVAL_MS);
  sessionPurgeTimer.unref();

  function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('[NodeDeck] received ' + signal + ', shutting down');
    // Force-exit safety net if connections refuse to drain.
    setTimeout(() => process.exit(1), 10_000).unref();
    scheduledBackups.stop();
    diagnosticsInstance.stop();
    clearInterval(sessionPurgeTimer);
    scheduler.stop().then(() => {
      // Sever idle keep-alive sockets now: server.close() would otherwise
      // block on every pooled connection until its keep-alive timeout, which
      // can outlast the graceful-shutdown budget on slow or black-holed
      // networks. Busy sockets keep serving their in-flight request.
      for (const socket of liveSockets) {
        if (!socket.inflightRequests) socket.destroy();
      }
      server.close(() => {
        db.close();
        process.exit(0);
      });
    }).catch((error) => {
      console.error('[NodeDeck] shutdown error:', error.message);
      process.exit(1);
    });
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

if (require.main === module) {
  main().catch((error) => {
    console.error('[NodeDeck] startup failed:', error);
    process.exit(1);
  });
}

module.exports = { createRequestHandler };
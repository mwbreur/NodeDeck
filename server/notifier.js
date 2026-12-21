// Issue #30: pluggable notification channels + bounded dispatcher. Channels
// are registered send-functions; arbitrary shell/host command execution stays
// out of scope by default — only registered channels can run, and webhook
// delivery is http(s)-only. Every delivery attempt is audited with a redacted
// payload; failures back off through the outbox and eventually land in
// dead-letter. Dispatch errors are contained per row, so one bad delivery
// never stops the loop or propagates into probe scheduling.

const { redactDetail } = require('./audit');
const { resolveAndCheckDestination } = require('./webhookPolicy');
const http = require('node:http');
const https = require('node:https');

const WEBHOOK_TIMEOUT_MS = 10000;

function createNotifier(deps = {}) {
  const { outbox, audit = null, logger = console, dnsLookup = null, webhookAllowlist = null } = deps;
  const channels = new Map();

  function registerChannel(name, sendFn) {
    if (typeof name !== 'string' || name.trim() === '') throw new Error('Channel name required.');
    if (typeof sendFn !== 'function') throw new Error('Channel send function required.');
    channels.set(name, sendFn);
  }

  // Built-in sink: structured log line; always succeeds.
  registerChannel('log', async (entry) => {
    const line = '[NodeDeck][rule-notify] ' + JSON.stringify(redactDetail(entry.body || {}));
    if (typeof logger.info === 'function') logger.info(line);
    else console.log(line);
    return { ok: true };
  });

  // Built-in channel: POST JSON to an http(s) URL with a hard timeout.
  // Issue #44 (SSRF guard): the destination is resolved and validated here —
  // internal addresses need an admin-managed NODEDECK_WEBHOOK_ALLOWLIST
  // entry, redirects are NOT followed (3xx fails the row), and the request
  // keeps its hard timeout. Error messages never include query strings.
  // Issue #78 (DNS-rebinding TOCTOU): delivery no longer re-resolves DNS via
  // a higher-level fetch. The address validated above is PINNED into the
  // socket through an agent lookup hook that only ever returns that checked
  // address, so a rebind between check and connect cannot redirect the
  // request. Host header and TLS SNI still come from the original hostname,
  // keeping virtual hosting and certificate validation intact. Node never
  // auto-follows redirects, preserving the manual-redirect semantics.
  registerChannel('webhook', async (entry) => {
    const url = entry.url;
    if (typeof url !== 'string' || !/^https?:\/\//.test(url)) {
      throw new Error('Webhook URL must be http(s).');
    }
    // Resolve and validate BEFORE any socket is opened; fail closed on
    // unapproved internal addresses (row fails with backoff).
    const target = await resolveAndCheckDestination(url, {
      lookup: dnsLookup,
      allowlist: webhookAllowlist
    });
    const body = JSON.stringify(entry.body || {});
    const isHttps = target.url.protocol === 'https:';
    const family = String(target.address).includes(':') ? 6 : 4;
    const agent = new (isHttps ? https.Agent : http.Agent)({
      keepAlive: false,
      // Connect-time lookup hook: never re-resolve DNS — return only the
      // pre-checked address so the socket lands exactly where policy allowed.
      // Honors the `all` option (Node's happy-eyedballs path asks for a list).
      lookup(hostname, options, callback) {
        const cb = typeof options === 'function' ? options : callback;
        if (typeof cb !== 'function') return;
        const one = { address: target.address, family };
        cb(null, options && options.all ? [one] : one);
      }
    });
    return await new Promise((resolve, reject) => {
      const client = isHttps ? https : http;
      const req = client.request(target.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(body))
        },
        agent,
        timeout: WEBHOOK_TIMEOUT_MS // hard socket timeout; redirects never followed
      }, (res) => {
        res.resume(); // drain so the socket can close cleanly; body not needed
        if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
          reject(new Error('Webhook responded ' + res.statusCode));
          return;
        }
        resolve({ ok: true });
      });
      req.on('error', reject);
      req.on('timeout', () => req.destroy(new Error('Webhook delivery timed out')));
      req.write(body);
      req.end();
    });
  });

  // Audit each delivery attempt with redacted payloads. An audit failure must
  // never stop dispatch — delivery state lives in the outbox, not the audit.
  function auditDelivery(row, outcome, extra) {
    if (!audit) return;
    try {
      audit.record({
        actor: 'system',
        action: 'rule.delivery',
        target: row.channel,
        detail: redactDetail(Object.assign({
          outboxId: row.id,
          ruleId: row.rule_id,
          serviceId: row.service_id,
          attempt: row.attempts + 1,
          outcome
        }, extra || {}))
      });
    } catch { /* best effort: dispatch continues regardless */ }
  }

  // Drain up to `limit` due rows. Per-row isolation: a failing delivery is
  // recorded and skipped; the loop itself never throws outward.
  async function dispatchOnce(limit = 10) {
    const rows = outbox.dueRows(limit);
    let delivered = 0;
    let failed = 0;
    for (const row of rows) {
      let entry;
      try {
        entry = JSON.parse(row.payload);
      } catch (error) {
        outbox.markFailure(row.id, error);
        failed += 1;
        continue;
      }
      const send = channels.get(row.channel);
      if (!send) {
        outbox.markFailure(row.id, new Error('Unknown channel: ' + row.channel));
        auditDelivery(row, 'failed', { error: 'unknown channel' });
        failed += 1;
        continue;
      }
      try {
        await send(entry);
        outbox.markDelivered(row.id);
        auditDelivery(row, 'delivered');
        delivered += 1;
      } catch (error) {
        const result = outbox.markFailure(row.id, error);
        auditDelivery(row, 'failed', {
          error: error instanceof Error ? error.message : String(error),
          status: result ? result.status : 'pending'
        });
        failed += 1;
      }
    }
    return { scanned: rows.length, delivered, failed };
  }

  return { registerChannel, dispatchOnce, channelNames: () => Array.from(channels.keys()) };
}

module.exports = { createNotifier };
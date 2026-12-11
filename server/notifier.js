// Issue #30: pluggable notification channels + bounded dispatcher. Channels
// are registered send-functions; arbitrary shell/host command execution stays
// out of scope by default — only registered channels can run, and webhook
// delivery is http(s)-only. Every delivery attempt is audited with a redacted
// payload; failures back off through the outbox and eventually land in
// dead-letter. Dispatch errors are contained per row, so one bad delivery
// never stops the loop or propagates into probe scheduling.

const { redactDetail } = require('./audit');

const WEBHOOK_TIMEOUT_MS = 10000;

function createNotifier(deps = {}) {
  const { outbox, audit = null, logger = console, fetchImpl = null } = deps;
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
  registerChannel('webhook', async (entry) => {
    const impl = fetchImpl || globalThis.fetch;
    if (typeof impl !== 'function') {
      throw new Error('No fetch implementation available for webhook delivery.');
    }
    const url = entry.url;
    if (typeof url !== 'string' || !/^https?:\/\//.test(url)) {
      throw new Error('Webhook URL must be http(s).');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), WEBHOOK_TIMEOUT_MS);
    try {
      const res = await impl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(entry.body || {}),
        signal: controller.signal
      });
      if (!res || !res.ok) {
        throw new Error('Webhook responded ' + (res ? res.status : 'with no response'));
      }
      return { ok: true };
    } finally {
      clearTimeout(timer);
    }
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
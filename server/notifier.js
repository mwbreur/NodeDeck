// Issue #30: pluggable notification channels + bounded dispatcher. Channels
// are registered send-functions; arbitrary shell/host command execution stays
// out of scope by default — only registered channels can run, and webhook
// delivery is http(s)-only. Every delivery attempt is audited with a redacted
// payload; failures back off through the outbox and eventually land in
// dead-letter. Dispatch errors are contained per row, so one bad delivery
// never stops the loop or propagates into probe scheduling.
// Issue #97: ntfy, Gotify and SMTP email adapters reuse the same pinned
// delivery path (resolve-and-pin, no redirects, hard timeout) as webhook;
// channel configuration comes from an admin-only getter (env + vault), never
// from rule params except the destination URL, which stays SSRF-checked.
'use strict';

const { redactDetail } = require('./audit');
const { resolveAndCheckDestination } = require('./webhookPolicy');
const { sendMail } = require('./mailTransport');
const http = require('node:http');
const https = require('node:https');

const WEBHOOK_TIMEOUT_MS = 10000;
const TEXT_MAX_CHARS = 4096; // payload size limit for text channels (#97)

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isInteger(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function textOf(entry) {
  const body = entry && entry.body;
  if (typeof body === 'string') return body.slice(0, TEXT_MAX_CHARS);
  if (body && typeof body === 'object') {
    const t = body.message || body.text || '';
    return String(t).slice(0, TEXT_MAX_CHARS);
  }
  return String((entry && entry.message) || '').slice(0, TEXT_MAX_CHARS);
}

function createNotifier(deps = {}) {
  const { outbox, audit = null, logger = console, dnsLookup = null, webhookAllowlist = null, channelConfig = null, deliveryTimeoutMs = WEBHOOK_TIMEOUT_MS, emailTimeoutMs = undefined } = deps;
  const channels = new Map();

  function registerChannel(name, sendFn) {
    if (typeof name !== 'string' || name.trim() === '') throw new Error('Channel name required.');
    if (typeof sendFn !== 'function') throw new Error('Channel send function required.');
    channels.set(name, sendFn);
  }

  // Admin channel configuration (#97), read lazily per delivery. A throwing
  // getter degrades to an empty config — the row then fails with backoff.
  function currentConfig(channelName) {
    if (typeof channelConfig !== 'function') return {};
    try {
      const cfg = channelConfig();
      return (cfg && typeof cfg === 'object' && cfg[channelName]) || {};
    } catch {
      return {};
    }
  }

  // Built-in sink: structured log line; always succeeds.
  registerChannel('log', async (entry) => {
    const line = '[NodeDeck][rule-notify] ' + JSON.stringify(redactDetail(entry.body || {}));
    if (typeof logger.info === 'function') logger.info(line);
    else console.log(line);
    return { ok: true };
  });

  // Issue #44/#78 pinned delivery, shared by webhook/ntfy/gotify (#97): the
  // destination is resolved and validated BEFORE any socket opens (internal
  // addresses need an allowlist entry), the checked address is PINNED into the
  // agent lookup hook so a DNS rebind between check and connect cannot move
  // the request, redirects are never followed, and a hard timeout applies.
  // Error text carries only status codes — never query strings or credentials.
  async function deliverPinned(url, { headers = {}, body = '', timeoutMs = deliveryTimeoutMs, label = 'Delivery' } = {}) {
    if (typeof url !== 'string' || !/^https?:\/\//.test(url)) {
      throw new Error(label + ' URL must be http(s).');
    }
    const target = await resolveAndCheckDestination(url, { lookup: dnsLookup, allowlist: webhookAllowlist });
    const isHttps = target.url.protocol === 'https:';
    const family = String(target.address).includes(':') ? 6 : 4;
    const agent = new (isHttps ? https.Agent : http.Agent)({
      keepAlive: false,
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
        headers: Object.assign({ 'content-length': String(Buffer.byteLength(body)) }, headers),
        agent,
        timeout: timeoutMs
      }, (res) => {
        res.resume();
        if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
          reject(new Error(label + ' responded ' + res.statusCode));
          return;
        }
        resolve({ ok: true });
      });
      req.on('error', reject);
      req.on('timeout', () => req.destroy(new Error(label + ' delivery timed out')));
      req.write(body);
      req.end();
    });
  }

  // Built-in channel: POST JSON to an http(s) URL (original webhook, #30/#44/#78).
  registerChannel('webhook', async (entry) => {
    return deliverPinned(entry.url, {
      label: 'Webhook',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(entry.body || {})
    });
  });

  // Issue #97: ntfy publish. POST text to <base>/<topic>; admin config supplies
  // base URL/topic/token/priority/tags; rule params may override url/topic.
  // Token rides the Authorization header from admin config only — never logged.
  registerChannel('ntfy', async (entry) => {
    const cfg = currentConfig('ntfy');
    const base = String(entry.url || cfg.url || '').trim();
    if (!base) throw new Error('ntfy channel requires a URL (rule params.url or admin config).');
    // Topic charset excludes dots on purpose: '..' segments cannot survive, so
    // a crafted topic can never walk the publish path outside the base URL.
    // Topic charset excludes dots on purpose: '..' segments cannot survive, so
    // a crafted topic can never walk the publish path outside the base URL.
    const topic = String(entry.topic || cfg.topic || 'nodedeck')
      .replace(/[^A-Za-z0-9_/+]/g, '')
      .replace(/^\/+|\/+$/g, '')
      .slice(0, 128);
    if (!topic) throw new Error('ntfy topic is empty after sanitisation.');
    const url = base.replace(/\/+$/, '') + '/' + topic;
    const headers = { 'content-type': 'text/plain; charset=utf-8' };
    const title = String(entry.title || cfg.title || 'NodeDeck alert').slice(0, 200);
    if (title) headers['title'] = title;
    const priority = clampInt(entry.priority != null ? entry.priority : cfg.priority, 1, 5, null);
    if (priority != null) headers['priority'] = String(priority);
    const tags = Array.isArray(entry.tags) ? entry.tags : (Array.isArray(cfg.tags) ? cfg.tags : null);
    if (tags && tags.length) headers['tags'] = tags.slice(0, 5).map((t) => String(t).replace(/[^A-Za-z0-9_-]/g, '')).filter(Boolean).join(',');
    const token = cfg.token; // admin-configured only (#97: credentials stay server-side)
    if (token) headers['authorization'] = 'Bearer ' + String(token);
    return deliverPinned(url, { headers, body: textOf(entry) });
  });

  // Issue #97: Gotify push. POST JSON to <base>/message with the app token in
  // X-Gotify-Token; a missing token fails the row (admin config required).
  registerChannel('gotify', async (entry) => {
    const cfg = currentConfig('gotify');
    const base = String(entry.url || cfg.url || '').trim();
    if (!base) throw new Error('Gotify channel requires a URL (rule params.url or admin config).');
    const token = cfg.token;
    if (!token) throw new Error('Gotify channel requires an app token in admin config.');
    const url = base.replace(/\/+$/, '') + '/message';
    const payload = {
      title: String(entry.title || cfg.title || 'NodeDeck alert').slice(0, 200),
      message: textOf(entry),
      priority: clampInt(entry.priority != null ? entry.priority : cfg.priority, -2, 10, 5)
    };
    return deliverPinned(url, {
      headers: { 'content-type': 'application/json', 'x-gotify-token': String(token) },
      body: JSON.stringify(payload)
    });
  });

  // Issue #97: SMTP email. Recipients/sender/credentials come from admin config
  // (vault-backed); the transport enforces per-step timeouts, recipient and
  // payload caps, and never puts credentials into error text.
  registerChannel('email', async (entry) => {
    const cfg = currentConfig('email');
    if (!cfg.host) throw new Error('Email channel requires SMTP host in admin config.');
    return sendMail({ // emailTimeoutMs injectable for tests; default stays 10s in the transport
      host: cfg.host,
      port: clampInt(cfg.port, 1, 65535, 587),
      startTLS: cfg.startTLS !== false,
      user: cfg.user || null,
      pass: cfg.pass || null,
      from: cfg.from,
      to: Array.isArray(cfg.to) ? cfg.to : [],
      subject: String(entry.title || 'NodeDeck alert').slice(0, 200),
      text: textOf(entry)
    }, { timeoutMs: emailTimeoutMs });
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

  // Issue #97: admin "test delivery" — exercise one channel with a sample
  // entry and report success/failure in redacted form (no credentials or
  // payload contents leak into the response).
  async function testDelivery(channel, entry = {}) {
    const send = channels.get(channel);
    if (!send) return { ok: false, error: 'Unknown channel' };
    try {
      await send(entry);
      return { ok: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Adapter errors are credential-free by construction; redact defensively.
      const redacted = redactDetail({ message: String(message).slice(0, 200) });
      return { ok: false, error: redacted.message || 'delivery failed' };
    }
  }

  return { registerChannel, dispatchOnce, channelNames: () => Array.from(channels.keys()), testDelivery };
}

module.exports = { createNotifier };

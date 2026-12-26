'use strict';

// Event rule engine for NodeDeck (issue #19). Rules live in event_rules and
// their firings in rule_firings (schema v3). Sample access is injected by the
// caller (getLatestSample / getLastTwoSamples / listServices) so the engine
// stays decoupled from the store. A dry-run evaluation computes would-fire
// results WITHOUT inserting firings and WITHOUT audit records; a real
// evaluation persists firings and audits each firing as actor 'system'.
//
// Issue #28: each firing is paired atomically with its rule-fired audit record
// (actor 'system', rule id target, ISO timestamp, redacted detail via the
// shared audit service). When the service is wired, an audit persistence
// failure fails closed: the firing insert is rolled back and evaluate() raises
// AUDIT_WRITE_FAILED (503), so a firing can never exist without its audit
// record. When no service was injected at startup, firings still persist but
// the engine reports an observable degraded state via auditStatus().
// Dedupe (issue #29): firings are unique per (rule_id, service_id, sample_id),
// enforced by a unique index (schema v4). Each service keeps an independent
// dedupe cursor, inserts are idempotent (a uniqueness conflict means the
// sample was already processed — no duplicate firing, no duplicate audit),
// and evaluation order never affects results. History-retention semantics:
// editing a rule never resets its dedupe history; deleting a rule purges its
// firings; firings of removed services are retained as-is.

const crypto = require('node:crypto');
const { validateWebhookUrl } = require('./webhookPolicy');

const METRICS = ['state', 'latency_ms', 'status_code'];
const OPERATORS = ['eq', 'ne', 'gt', 'lt', 'changed'];
const NAME_MAX_LENGTH = 128;
const DEFAULT_ACTION = 'notify';
// Issue #30: the action field is a typed, allowlisted reference — arbitrary
// shell/host command execution stays out of scope. Delivery channels are
// restricted to names the notifier registry actually implements.
const ACTION_ALLOWLIST = ['notify'];
const CHANNEL_ALLOWLIST = ['log', 'webhook', 'ntfy', 'gotify', 'email']; // #97 adapters join webhook/log
const COOLDOWN_MAX_MS = 86400000;
const RATE_LIMIT_MAX_PER_MIN = 1000;
const WEBHOOK_URL_MAX_CHARS = 2000;

class RuleError extends Error {
  constructor(code, message, status = 500) {
    super(message);
    this.name = 'RuleError';
    this.code = code;
    this.status = status;
  }
}

function toRule(row) {
  let parsed;
  try { parsed = JSON.parse(row.params); } catch { parsed = {}; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) parsed = {};
  return {
    id: row.id,
    name: row.name,
    metric: row.metric,
    serviceId: row.service_id,
    operator: row.operator,
    threshold: row.threshold,
    action: row.action,
    params: row.params,
    delivery: {
      channel: typeof parsed.channel === 'string' ? parsed.channel : 'log',
      url: typeof parsed.url === 'string' ? parsed.url : null,
      cooldownMs: Number.isInteger(parsed.cooldown_ms) ? parsed.cooldown_ms : 0,
      rateLimitPerMin: Number.isInteger(parsed.rate_limit_per_min) ? parsed.rate_limit_per_min : 0,
      quietHours: parsed.quiet_hours && typeof parsed.quiet_hours === 'object' ? parsed.quiet_hours : null
    },
    enabled: !!row.enabled,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function invalid(message) {
  throw new RuleError('INVALID_RULE', message, 400);
}

function normalizeBoundedInt(value, min, max, label) {
  if (value === undefined || value === null) return 0;
  const num = Number(value);
  if (!Number.isInteger(num) || num < min || num > max) {
    invalid(label + ' must be an integer between ' + min + ' and ' + max + '.');
  }
  return num;
}

// Quiet hours mirror the browser NodeDeckNotify window semantics: [start, end)
// on local hours, wrapping midnight when start > end; absent/disabled = null.
function normalizeQuietHours(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    invalid('params.quiet_hours must be an object or null.');
  }
  if (!value.enabled) return null;
  const startHour = Number(value.startHour);
  const endHour = Number(value.endHour);
  if (!Number.isInteger(startHour) || startHour < 0 || startHour > 23 ||
      !Number.isInteger(endHour) || endHour < 0 || endHour > 23) {
    invalid('params.quiet_hours needs startHour/endHour integers between 0 and 23.');
  }
  return { enabled: true, startHour, endHour };
}

// Metric/operator/threshold coherence:
// - 'changed' needs no threshold (it compares the last two samples);
// - every other operator requires one;
// - metric 'state' only supports eq/ne with a string threshold;
// - latency_ms / status_code require a finite numeric threshold.
function validateSpec(spec) {
  if (!spec || typeof spec !== 'object') invalid('Rule spec must be an object.');
  const name = typeof spec.name === 'string' ? spec.name.trim() : '';
  if (name.length === 0 || name.length > NAME_MAX_LENGTH) {
    invalid('Rule name must be 1-' + NAME_MAX_LENGTH + ' characters.');
  }
  const metric = spec.metric;
  if (!METRICS.includes(metric)) {
    invalid('Metric must be one of: ' + METRICS.join(', ') + '.');
  }
  const operator = spec.operator;
  if (!OPERATORS.includes(operator)) {
    invalid('Operator must be one of: ' + OPERATORS.join(', ') + '.');
  }
  let serviceId = spec.service_id !== undefined ? spec.service_id : (spec.serviceId !== undefined ? spec.serviceId : null);
  if (serviceId != null && (typeof serviceId !== 'string' || serviceId.trim() === '')) {
    invalid('service_id must be a non-empty string or null.');
  }
  if (serviceId != null) serviceId = serviceId.trim();

  let threshold = spec.threshold !== undefined ? spec.threshold : null;
  if (operator === 'changed') {
    // Issue #31: 'changed' compares the selected metric across samples and
    // takes no threshold; an explicit threshold is an invalid combination.
    if (spec.threshold !== undefined && spec.threshold !== null) {
      invalid('Operator "changed" does not accept a threshold; it compares the selected metric across samples.');
    }
    threshold = null;
  } else if (threshold == null || threshold === '') {
    invalid('Threshold is required for operator "' + operator + '".');
  } else if (metric === 'state') {
    if (operator === 'gt' || operator === 'lt') {
      invalid('Operators gt/lt are not meaningful for metric "state"; use eq or ne.');
    }
    if (typeof threshold !== 'string') invalid('Threshold for metric "state" must be a string.');
  } else {
    const numeric = Number(threshold);
    if (!Number.isFinite(numeric)) {
      invalid('Threshold for metric "' + metric + '" must be a finite number.');
    }
    threshold = numeric;
  }

  const action = typeof spec.action === 'string' && spec.action.trim() !== '' ? spec.action.trim() : DEFAULT_ACTION;
  if (!ACTION_ALLOWLIST.includes(action)) {
    invalid('Action must be one of: ' + ACTION_ALLOWLIST.join(', ') + '. Arbitrary command actions are out of scope.');
  }
  const rawParams = spec.params !== undefined ? spec.params : {};
  if (typeof rawParams !== 'object' || Array.isArray(rawParams)) invalid('params must be an object.');

  // Issue #30: typed delivery parameters, validated at save time and stored
  // inside the params JSON column (event_rules schema unchanged).
  const channel = rawParams.channel === undefined ? 'log' : rawParams.channel;
  if (!CHANNEL_ALLOWLIST.includes(channel)) {
    invalid('params.channel must be one of: ' + CHANNEL_ALLOWLIST.join(', ') + '.');
  }
  let url = null;
  if (channel === 'webhook' || channel === 'ntfy' || channel === 'gotify') { // #97: same destination validation
    url = typeof rawParams.url === 'string' ? rawParams.url.trim() : '';
    if (!/^https?:\/\//.test(url)) {
      invalid(channel + ' rules require params.url starting with http:// or https://.');
    }
    if (url.length > WEBHOOK_URL_MAX_CHARS) {
      invalid('params.url must be at most ' + WEBHOOK_URL_MAX_CHARS + ' characters.');
    }
    // Issue #44: SSRF guard — WHATWG URL parsing, no embedded credentials,
    // and literal internal addresses require an admin-managed allowlist
    // entry (NODEDECK_WEBHOOK_ALLOWLIST). Resolved addresses of hostnames
    // are re-checked at delivery time in the notifier.
    try {
      url = validateWebhookUrl(url);
    } catch (error) {
      invalid(error.message);
    }
  }
  const cooldownMs = normalizeBoundedInt(rawParams.cooldown_ms, 0, COOLDOWN_MAX_MS, 'params.cooldown_ms');
  const rateLimitPerMin = normalizeBoundedInt(rawParams.rate_limit_per_min, 0, RATE_LIMIT_MAX_PER_MIN, 'params.rate_limit_per_min');
  const quietHours = normalizeQuietHours(rawParams.quiet_hours);

  const normalizedParams = { channel, cooldown_ms: cooldownMs, rate_limit_per_min: rateLimitPerMin };
  if (url != null) normalizedParams.url = url;
  if (quietHours != null) normalizedParams.quiet_hours = quietHours;

  const enabled = spec.enabled === undefined ? true : !!spec.enabled;
  return {
    name,
    metric,
    service_id: serviceId,
    operator,
    threshold,
    action,
    params: JSON.stringify(normalizedParams),
    enabled: enabled ? 1 : 0
  };
}

function createRuleEngine(deps) {
  const {
    db,
    getLatestSample,
    getLastTwoSamples,
    listServices = null,
    audit = null,
    outbox = null,
    now = () => Date.now()
  } = deps;
  // Issue #28 bookkeeping: firings persisted while no audit service is injected.
  let degradedFirings = 0;
  // Issue #30 bookkeeping: firings persisted while no outbox is injected —
  // side effects degrade observably instead of silently vanishing.
  let sideEffectDegraded = 0;
  function auditStatus() {
    return {
      mode: audit ? 'ok' : 'unavailable',
      degradedFirings,
      sideEffectMode: outbox ? 'ok' : 'unavailable',
      sideEffectDegraded
    };
  }

  function isoTime(ms) {
    return new Date(ms).toISOString();
  }

  // Issue #30: parse a rule's params JSON tolerantly (legacy rows may hold
  // arbitrary shapes from before typed-parameter validation existed).
  function parseParams(rule) {
    try {
      const parsed = JSON.parse(rule.params);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  // Quiet-hours window on LOCAL hours, mirroring the browser NodeDeckNotify
  // policy: [start, end), wrapping midnight when start > end.
  function inQuietHours(quiet, ms) {
    const hour = new Date(ms).getHours();
    if (quiet.startHour === quiet.endHour) return false;
    if (quiet.startHour < quiet.endHour) return hour >= quiet.startHour && hour < quiet.endHour;
    return hour >= quiet.startHour || hour < quiet.endHour;
  }

  // Why a matching firing is held back: cooldown, per-minute rate limit or
  // quiet hours. null means the firing may proceed. Gates read persisted
  // state, so they survive restarts and stay per-service independent.
  function gateReason(rule, serviceId) {
    const params = parseParams(rule);
    const cooldownMs = Number.isInteger(params.cooldown_ms) ? params.cooldown_ms : 0;
    if (cooldownMs > 0) {
      const last = db.prepare(
        'SELECT MAX(fired_at) AS last FROM rule_firings WHERE rule_id = ? AND service_id = ?'
      ).get(rule.id, serviceId);
      if (last && last.last) {
        const lastMs = Date.parse(last.last);
        if (Number.isFinite(lastMs) && now() - lastMs < cooldownMs) return 'cooldown';
      }
    }
    const rateLimit = Number.isInteger(params.rate_limit_per_min) ? params.rate_limit_per_min : 0;
    if (rateLimit > 0) {
      const recent = db.prepare(
        'SELECT COUNT(*) AS count FROM rule_firings WHERE rule_id = ? AND fired_at >= ?'
      ).get(rule.id, isoTime(now() - 60000)).count;
      if (recent >= rateLimit) return 'rate_limited';
    }
    const quiet = params.quiet_hours;
    if (quiet && typeof quiet === 'object' && quiet.enabled && inQuietHours(quiet, now())) {
      return 'quiet_hours';
    }
    return null;
  }

  function getRule(id) {
    const row = db.prepare('SELECT * FROM event_rules WHERE id = ?').get(id);
    return row ? toRule(row) : null;
  }

  function listRules() {
    return db.prepare('SELECT * FROM event_rules ORDER BY created_at, id').all().map(toRule);
  }

  function createRule(spec) {
    const valid = validateSpec(spec);
    const clash = db.prepare('SELECT id FROM event_rules WHERE name = ?').get(valid.name);
    if (clash) {
      throw new RuleError('CONFLICT', 'A rule named "' + valid.name + '" already exists.', 409);
    }
    const id = crypto.randomUUID();
    const ts = isoTime(now());
    db.prepare(
      'INSERT INTO event_rules (id, name, metric, service_id, operator, threshold, action, params, enabled, created_at, updated_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(id, valid.name, valid.metric, valid.service_id, valid.operator, valid.threshold,
      valid.action, valid.params, valid.enabled, ts, ts);
    return getRule(id);
  }

  function updateRule(id, patch) {
    const current = db.prepare('SELECT * FROM event_rules WHERE id = ?').get(id);
    if (!current) {
      throw new RuleError('NOT_FOUND', 'Unknown rule: ' + id, 404);
    }
    let currentParams;
    try {
      currentParams = JSON.parse(current.params);
    } catch {
      currentParams = {};
    }
    const merged = {
      name: patch.name !== undefined ? patch.name : current.name,
      metric: patch.metric !== undefined ? patch.metric : current.metric,
      operator: patch.operator !== undefined ? patch.operator : current.operator,
      service_id: patch.service_id !== undefined ? patch.service_id : current.service_id,
      // Switching to 'changed' drops any carried-over threshold unless the
      // patch explicitly supplies one (which validateSpec then rejects).
      threshold: patch.threshold !== undefined ? patch.threshold
        : ((patch.operator !== undefined ? patch.operator : current.operator) === 'changed'
          ? null : current.threshold),
      action: patch.action !== undefined ? patch.action : current.action,
      params: patch.params !== undefined ? patch.params : currentParams,
      enabled: patch.enabled !== undefined ? patch.enabled : !!current.enabled
    };
    const valid = validateSpec(merged);
    const clash = db.prepare('SELECT id FROM event_rules WHERE name = ? AND id <> ?').get(valid.name, id);
    if (clash) {
      throw new RuleError('CONFLICT', 'A rule named "' + valid.name + '" already exists.', 409);
    }
    db.prepare(
      'UPDATE event_rules SET name = ?, metric = ?, service_id = ?, operator = ?, threshold = ?, ' +
      'action = ?, params = ?, enabled = ?, updated_at = ? WHERE id = ?'
    ).run(valid.name, valid.metric, valid.service_id, valid.operator, valid.threshold,
      valid.action, valid.params, valid.enabled, isoTime(now()), id);
    return getRule(id);
  }

  function deleteRule(id) {
    const rule = getRule(id);
    if (!rule) {
      throw new RuleError('NOT_FOUND', 'Unknown rule: ' + id, 404);
    }
    db.prepare('DELETE FROM rule_firings WHERE rule_id = ?').run(id);
    db.prepare('DELETE FROM event_rules WHERE id = ?').run(id);
    return rule;
  }

  // Issue #29 dedupe source of truth: has THIS (rule, service, sample)
  // already fired? Per-service cursors stay independent of each other.
  function alreadyFired(ruleId, serviceId, sampleId) {
    return !!db.prepare(
      'SELECT 1 FROM rule_firings WHERE rule_id = ? AND service_id = ? AND sample_id = ?'
    ).get(ruleId, serviceId, sampleId);
  }

  function resolveTargets(serviceId) {
    if (serviceId != null) return [serviceId];
    if (typeof listServices === 'function') {
      return listServices().map((service) => service.id);
    }
    return db.prepare('SELECT id FROM services ORDER BY id').all().map((row) => row.id);
  }

  function sampleValue(metric, sample) {
    if (!sample) return null;
    if (metric === 'state') return sample.state != null ? sample.state : null;
    if (metric === 'latency_ms') {
      return sample.latencyMs !== undefined && sample.latencyMs !== null ? sample.latencyMs
        : (sample.latency_ms !== undefined ? sample.latency_ms : null);
    }
    return sample.statusCode !== undefined && sample.statusCode !== null ? sample.statusCode
      : (sample.status_code !== undefined ? sample.status_code : null);
  }

  // Type-aware equality for metric change detection (issue #31): numbers
  // compare numerically, strings strictly, and a number/string mix compares
  // by numeric value when both parse as finite numbers.
  function metricValuesEqual(a, b) {
    if (typeof a === 'number' || typeof b === 'number') {
      const na = Number(a);
      const nb = Number(b);
      if (Number.isFinite(na) && Number.isFinite(nb)) return na === nb;
    }
    return a === b;
  }

  // Issue #31: 'changed' compares the SELECTED metric between the previous
  // and the current sample — never an implicit state transition. Null or
  // missing values on either side mean "unknown" and never fire.
  function ruleMatches(rule, sample, previousSample) {
    if (rule.operator === 'changed') {
      if (!previousSample) return false;
      const previous = sampleValue(rule.metric, previousSample);
      const current = sampleValue(rule.metric, sample);
      if (previous == null || current == null) return false;
      return !metricValuesEqual(previous, current);
    }
    const value = sampleValue(rule.metric, sample);
    if (value == null) return false; // missing data never fires
    if (rule.operator === 'eq') return String(value) === String(rule.threshold);
    if (rule.operator === 'ne') return String(value) !== String(rule.threshold);
    const numeric = Number(value);
    const limit = Number(rule.threshold);
    if (!Number.isFinite(numeric)) return false;
    if (rule.operator === 'gt') return numeric > limit;
    if (rule.operator === 'lt') return numeric < limit;
    return false;
  }

  // Returns one result per evaluated rule/service candidate:
  // { ruleId, ruleName, serviceId, sampleId, metric, operator, threshold, fires, suppressed }.
  // dryRun:true computes would-fire results without persisting or auditing.
  // Issue #30: serviceIds scopes evaluation to the services probed in the
  // just-completed cycle ("evaluate only affected services/samples"), so the
  // post-cycle hook never re-scans untouched services.
  function evaluate({ dryRun = false, serviceId = null, serviceIds = null } = {}) {
    const rules = db.prepare('SELECT * FROM event_rules WHERE enabled = 1 ORDER BY created_at, id').all();
    const targets = Array.isArray(serviceIds) && serviceIds.length > 0 ? serviceIds : resolveTargets(serviceId);
    const results = [];
    for (const rule of rules) {
      for (const target of targets) {
        if (rule.service_id != null && rule.service_id !== target) continue;
        const sample = getLatestSample(target);
        if (!sample) continue;
        // Issue #29: per-(rule, service, sample) dedupe cursor — independent
        // per service, so one service's samples never affect another's.
        if (alreadyFired(rule.id, target, sample.id)) continue;
        let previous = null;
        if (rule.operator === 'changed') {
          const pair = typeof getLastTwoSamples === 'function' ? getLastTwoSamples(target) : [];
          if (Array.isArray(pair) && pair.length >= 2) {
            // Order-agnostic: pick the paired sample that is NOT the current one.
            previous = pair.find((entry) => entry && entry.id !== sample.id) || null;
          }
        }
        const fires = ruleMatches(rule, sample, previous);
        // Issue #30 gates: a match may still be held back by cooldown, rate
        // limit or quiet hours; the result reports the suppression reason.
        const suppressed = fires ? gateReason(rule, target) : null;
        results.push({
          ruleId: rule.id,
          ruleName: rule.name,
          serviceId: target,
          sampleId: sample.id,
          metric: rule.metric,
          operator: rule.operator,
          threshold: rule.threshold,
          fires,
          suppressed
        });
        if (fires && suppressed == null && !dryRun) {
          // Idempotent insert (issue #29): the unique index makes a repeated
          // evaluation a no-op; a conflict means "already processed", so no
          // duplicate firing and no duplicate audit record.
          // Issue #28 pairing: the idempotent insert and its audit record live
          // inside one transaction, so an audit persistence failure rolls the
          // firing back (fail closed) instead of silently pretending the event
          // was logged. Without an injected service the firing persists but
          // degradedFirings is counted so auditStatus() shows degradation.
          db.exec('BEGIN');
          try {
            const inserted = db.prepare(
              'INSERT OR IGNORE INTO rule_firings (rule_id, fired_at, sample_id, service_id, detail) ' +
              'VALUES (?, ?, ?, ?, ?)'
            ).run(rule.id, isoTime(now()), sample.id, target, JSON.stringify({
              metric: rule.metric,
              operator: rule.operator,
              threshold: rule.threshold,
              sampleId: sample.id,
              serviceId: target
            }));
            if (inserted.changes > 0) {
              // Capture the firing id IMMEDIATELY: audit.record() performs its
              // own INSERT, and last_insert_rowid() is connection-global, so a
              // later read would return the audit row's id and violate the
              // rule_outbox.firing_id foreign key (issue #47 review find).
              const firingId = Number(inserted.lastInsertRowid);
              if (audit) {
                audit.record({
                  actor: 'system',
                  action: 'rule.fired',
                  target: rule.id,
                  detail: {
                    ruleName: rule.name,
                    metric: rule.metric,
                    operator: rule.operator,
                    threshold: rule.threshold,
                    sampleId: sample.id,
                    serviceId: target
                  }
                });
              } else {
                degradedFirings += 1;
              }
              // Issue #30: the notification side effect is enqueued into the
              // outbox inside the SAME transaction as the firing. Enqueue is
              // idempotent per (firing, channel), so replays never duplicate
              // deliveries; an enqueue failure degrades observably instead of
              // rolling back a valid firing.
              if (outbox) {
                try {
                  const params = parseParams(rule);
                  outbox.enqueue({
                    firingId,
                    ruleId: rule.id,
                    serviceId: target,
                    channel: typeof params.channel === 'string' && CHANNEL_ALLOWLIST.includes(params.channel)
                      ? params.channel : 'log',
                    payload: {
                      url: typeof params.url === 'string' ? params.url : null,
                      body: {
                        ruleName: rule.name,
                        metric: rule.metric,
                        operator: rule.operator,
                        threshold: rule.threshold,
                        serviceId: target,
                        sampleId: sample.id,
                        firedAt: isoTime(now())
                      }
                    }
                  });
                } catch {
                  sideEffectDegraded += 1;
                }
              } else {
                sideEffectDegraded += 1;
              }
            }
            db.exec('COMMIT');
          } catch (error) {
            try { db.exec('ROLLBACK'); } catch { /* best effort */ }
            const reason = error instanceof Error ? error.message : String(error);
            throw new RuleError('AUDIT_WRITE_FAILED',
              'Audit persistence failed for rule firing ' + rule.id + '; firing rolled back: ' + reason, 503);
          }
        }
      }
    }
    return results;
  }

  return { listRules, createRule, updateRule, deleteRule, evaluate, auditStatus };
}

module.exports = { createRuleEngine, RuleError, METRICS, OPERATORS };

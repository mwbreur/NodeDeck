/**
 * Pure IF/THEN rule-editing logic for NodeDeck (issue #36).
 *
 * Browser IIFE exposing `window.NodeDeckRuleEditor` (same pattern as
 * topology-map.js / boards.js); tests import it directly under Node.
 * Every validation message mirrors the server's INVALID_RULE wordings in
 * server/rules.js verbatim, so the editor rejects a draft before save with
 * exactly the reasons the API would return — including the typed action
 * allowlist (arbitrary command actions stay out of scope) and the typed
 * delivery parameters (channel/url/cooldown/rate-limit/quiet-hours).
 */
(function () {
  'use strict';

  var root = (typeof window !== 'undefined') ? window : globalThis;

  // Mirrors server/rules.js constants exactly.
  var METRICS = ['state', 'latency_ms', 'status_code'];
  var OPERATORS = ['eq', 'ne', 'gt', 'lt', 'changed'];
  var ACTION_ALLOWLIST = ['notify'];
  var CHANNEL_ALLOWLIST = ['log', 'webhook'];
  var NAME_MAX_LENGTH = 128;
  var COOLDOWN_MAX_MS = 86400000;
  var RATE_LIMIT_MAX_PER_MIN = 1000;
  var WEBHOOK_URL_MAX_CHARS = 2000;
  var DEFAULT_ACTION = 'notify';

  var OPERATOR_LABEL = { eq: '=', ne: '!=', gt: '>', lt: '<', changed: 'changes' };

  /** Human-readable one-line summary of a stored rule (server shape). */
  function summarizeRule(rule) {
    if (!rule || typeof rule !== 'object') return 'Invalid rule.';
    var metric = String(rule.metric == null ? '?' : rule.metric);
    var operator = String(rule.operator == null ? '?' : rule.operator);
    var label = OPERATOR_LABEL[operator] || operator;
    var target = rule.serviceId ? '"' + rule.serviceId + '"' : 'any service';
    var condition;
    if (operator === 'changed') {
      condition = target + ' ' + metric + ' ' + label;
    } else {
      condition = target + ' ' + metric + ' ' + label + ' ' + String(rule.threshold);
    }
    var delivery = rule.delivery && typeof rule.delivery === 'object' ? rule.delivery : {};
    var channel = typeof delivery.channel === 'string' ? delivery.channel : 'log';
    var text = 'IF ' + condition + ' THEN notify via ' + channel + '.';
    if (!rule.enabled) text += ' [disabled]';
    if (Number(delivery.cooldownMs) > 0) text += ' Cooldown ' + Number(delivery.cooldownMs) + ' ms.';
    if (Number(delivery.rateLimitPerMin) > 0) text += ' Max ' + Number(delivery.rateLimitPerMin) + '/min.';
    if (delivery.quietHours && typeof delivery.quietHours === 'object') {
      text += ' Quiet hours ' + delivery.quietHours.startHour + ':00-' + delivery.quietHours.endHour + ':00.';
    }
    return text;
  }

  /** Stored rule -> editable draft (camelCase, form-friendly). */
  function ruleToDraft(rule) {
    if (!rule || typeof rule !== 'object') {
      return {
        name: '', metric: 'state', serviceId: null, operator: 'eq', threshold: '',
        action: DEFAULT_ACTION, enabled: true,
        channel: 'log', url: '', cooldownMs: 0, rateLimitPerMin: 0, quietHours: null
      };
    }
    var delivery = rule.delivery && typeof rule.delivery === 'object' ? rule.delivery : {};
    return {
      name: typeof rule.name === 'string' ? rule.name : '',
      metric: typeof rule.metric === 'string' ? rule.metric : 'state',
      serviceId: rule.serviceId != null ? String(rule.serviceId) : null,
      operator: typeof rule.operator === 'string' ? rule.operator : 'eq',
      threshold: rule.operator === 'changed'
        ? null
        : (rule.threshold != null ? rule.threshold : ''),
      action: typeof rule.action === 'string' && rule.action !== '' ? rule.action : DEFAULT_ACTION,
      enabled: !!rule.enabled,
      channel: typeof delivery.channel === 'string' ? delivery.channel : 'log',
      url: typeof delivery.url === 'string' ? delivery.url : '',
      cooldownMs: Number.isInteger(delivery.cooldownMs) ? delivery.cooldownMs : 0,
      rateLimitPerMin: Number.isInteger(delivery.rateLimitPerMin) ? delivery.rateLimitPerMin : 0,
      quietHours: delivery.quietHours && typeof delivery.quietHours === 'object'
        ? { enabled: !!delivery.quietHours.enabled, startHour: delivery.quietHours.startHour, endHour: delivery.quietHours.endHour }
        : null
    };
  }

  /** Draft -> API payload (snake_case service_id, params object). */
  function draftToPayload(draft) {
    var params = {
      channel: draft.channel === undefined ? 'log' : draft.channel,
      cooldown_ms: draft.cooldownMs == null ? 0 : draft.cooldownMs,
      rate_limit_per_min: draft.rateLimitPerMin == null ? 0 : draft.rateLimitPerMin
    };
    if (params.channel === 'webhook') {
      params.url = typeof draft.url === 'string' ? draft.url.trim() : '';
    }
    if (draft.quietHours && typeof draft.quietHours === 'object' && draft.quietHours.enabled) {
      params.quiet_hours = {
        enabled: true,
        startHour: draft.quietHours.startHour,
        endHour: draft.quietHours.endHour
      };
    }
    var serviceId = draft.serviceId;
    return {
      name: typeof draft.name === 'string' ? draft.name.trim() : '',
      metric: draft.metric,
      service_id: serviceId != null && String(serviceId).trim() !== '' ? String(serviceId).trim() : null,
      operator: draft.operator,
      threshold: draft.operator === 'changed' ? null : draft.threshold,
      action: typeof draft.action === 'string' && draft.action.trim() !== '' ? draft.action.trim() : DEFAULT_ACTION,
      enabled: !!draft.enabled,
      params: params
    };
  }

  function boundedError(value, min, max, label) {
    if (value === undefined || value === null) return null;
    var num = Number(value);
    if (!Number.isInteger(num) || num < min || num > max) {
      return label + ' must be an integer between ' + min + ' and ' + max + '.';
    }
    return null;
  }

  /**
   * Validate an editable draft BEFORE save. Returns an array of error
   * strings (empty = valid). Messages mirror server/rules.js INVALID_RULE
   * wordings verbatim so client-side rejection matches the API's reasons.
   */
  function validateDraft(draft) {
    var errors = [];
    if (!draft || typeof draft !== 'object') {
      return ['Rule spec must be an object.'];
    }
    var name = typeof draft.name === 'string' ? draft.name.trim() : '';
    if (name.length === 0 || name.length > NAME_MAX_LENGTH) {
      errors.push('Rule name must be 1-' + NAME_MAX_LENGTH + ' characters.');
    }
    if (!METRICS.includes(draft.metric)) {
      errors.push('Metric must be one of: ' + METRICS.join(', ') + '.');
    }
    if (!OPERATORS.includes(draft.operator)) {
      errors.push('Operator must be one of: ' + OPERATORS.join(', ') + '.');
    }
    var serviceId = draft.serviceId;
    if (serviceId != null && (typeof serviceId !== 'string' || serviceId.trim() === '')) {
      errors.push('service_id must be a non-empty string or null.');
    }
    if (draft.operator === 'changed') {
      if (draft.threshold !== undefined && draft.threshold !== null && draft.threshold !== '') {
        errors.push('Operator "changed" does not accept a threshold; it compares the selected metric across samples.');
      }
    } else if (draft.threshold == null || draft.threshold === '') {
      errors.push('Threshold is required for operator "' + draft.operator + '".');
    } else if (draft.metric === 'state') {
      if (draft.operator === 'gt' || draft.operator === 'lt') {
        errors.push('Operators gt/lt are not meaningful for metric "state"; use eq or ne.');
      }
      if (typeof draft.threshold !== 'string') {
        errors.push('Threshold for metric "state" must be a string.');
      }
    } else {
      if (!Number.isFinite(Number(draft.threshold))) {
        errors.push('Threshold for metric "' + draft.metric + '" must be a finite number.');
      }
    }
    var action = typeof draft.action === 'string' && draft.action.trim() !== '' ? draft.action.trim() : DEFAULT_ACTION;
    if (!ACTION_ALLOWLIST.includes(action)) {
      errors.push('Action must be one of: ' + ACTION_ALLOWLIST.join(', ') + '. Arbitrary command actions are out of scope.');
    }
    var channel = draft.channel === undefined ? 'log' : draft.channel;
    if (!CHANNEL_ALLOWLIST.includes(channel)) {
      errors.push('params.channel must be one of: ' + CHANNEL_ALLOWLIST.join(', ') + '.');
    }
    if (channel === 'webhook') {
      var url = typeof draft.url === 'string' ? draft.url.trim() : '';
      if (!/^https?:\/\//.test(url)) {
        errors.push('Webhook rules require params.url starting with http:// or https://.');
      } else if (url.length > WEBHOOK_URL_MAX_CHARS) {
        errors.push('params.url must be at most ' + WEBHOOK_URL_MAX_CHARS + ' characters.');
      }
    }
    var cooldownErr = boundedError(draft.cooldownMs, 0, COOLDOWN_MAX_MS, 'params.cooldown_ms');
    if (cooldownErr) errors.push(cooldownErr);
    var rateErr = boundedError(draft.rateLimitPerMin, 0, RATE_LIMIT_MAX_PER_MIN, 'params.rate_limit_per_min');
    if (rateErr) errors.push(rateErr);
    var quietHours = draft.quietHours;
    if (quietHours !== undefined && quietHours !== null) {
      if (typeof quietHours !== 'object' || Array.isArray(quietHours)) {
        errors.push('params.quiet_hours must be an object or null.');
      } else if (quietHours.enabled) {
        if (!Number.isInteger(quietHours.startHour) || quietHours.startHour < 0 || quietHours.startHour > 23 ||
            !Number.isInteger(quietHours.endHour) || quietHours.endHour < 0 || quietHours.endHour > 23) {
          errors.push('params.quiet_hours needs startHour/endHour integers between 0 and 23.');
        }
      }
    }
    return errors;
  }

  function isValidDraft(draft) {
    return validateDraft(draft).length === 0;
  }

  /**
   * Describe a dry-run entry from POST /api/rules/test-fire/:id.
   * Entry shape (server/rules.js evaluate dryRun):
   * { ruleId, ruleName, serviceId, sampleId, metric, operator, threshold, fires, suppressed }
   * suppressed is a gate-reason string when firing is gated, else null.
   */
  function describeDryRun(entry) {
    if (!entry || typeof entry !== 'object') return 'No dry-run result.';
    var target = entry.serviceId ? '"' + entry.serviceId + '"' : 'any service';
    var head = 'Rule "' + (entry.ruleName || entry.ruleId || '?') + '" on ' + target + ':';
    var detail = '';
    if (entry.operator === 'changed') {
      detail = ' ' + entry.metric + ' changes';
    } else if (entry.metric != null) {
      var label = OPERATOR_LABEL[entry.operator] || entry.operator;
      detail = ' ' + entry.metric + ' ' + label + ' ' + String(entry.threshold);
    }
    if (entry.fires && entry.suppressed == null) {
      return head + ' would fire' + detail + '.';
    }
    if (entry.fires && entry.suppressed) {
      return head + ' would fire' + detail + ' but is suppressed (' + entry.suppressed + ').';
    }
    return head + ' would not fire — condition not met' + (detail ? ' (' + detail.trim() + ')' : '') + '.';
  }

  root.NodeDeckRuleEditor = {
    METRICS: METRICS,
    OPERATORS: OPERATORS,
    ACTION_ALLOWLIST: ACTION_ALLOWLIST,
    CHANNEL_ALLOWLIST: CHANNEL_ALLOWLIST,
    NAME_MAX_LENGTH: NAME_MAX_LENGTH,
    COOLDOWN_MAX_MS: COOLDOWN_MAX_MS,
    RATE_LIMIT_MAX_PER_MIN: RATE_LIMIT_MAX_PER_MIN,
    WEBHOOK_URL_MAX_CHARS: WEBHOOK_URL_MAX_CHARS,
    DEFAULT_ACTION: DEFAULT_ACTION,
    summarizeRule: summarizeRule,
    ruleToDraft: ruleToDraft,
    draftToPayload: draftToPayload,
    validateDraft: validateDraft,
    isValidDraft: isValidDraft,
    describeDryRun: describeDryRun
  };
})();
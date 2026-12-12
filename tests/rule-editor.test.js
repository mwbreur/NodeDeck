/**
 * Unit tests for rule-editor.js — the visual IF/THEN rule editor (#36).
 *
 * Acceptance criteria covered:
 *  1. summarizeRule produces readable human summaries for representative rules.
 *  2. ruleToDraft -> draftToPayload round-trips a stored rule into the
 *     snake_case API payload (service_id + params object) and the resulting
 *     draft validates with zero errors.
 *  3. validateDraft rejects invalid drafts with the EXACT server INVALID_RULE
 *     wordings (bad metric/operator, changed+threshold, state gt/lt,
 *     non-string/non-finite thresholds, arbitrary command actions, bad
 *     channel, webhook URL scheme/length, cooldown/rate bounds, quiet hours).
 *  4. describeDryRun explains would-fire / suppressed / would-not-fire outcomes.
 */
import { describe, it, expect } from 'vitest';

globalThis.window = globalThis;
import '../rule-editor.js';

const RE = globalThis.NodeDeckRuleEditor;

function baseDraft(overrides) {
  return Object.assign({
    name: 'Latency spike',
    metric: 'latency_ms',
    serviceId: 'api',
    operator: 'gt',
    threshold: 500,
    action: 'notify',
    enabled: true,
    channel: 'log',
    url: '',
    cooldownMs: 0,
    rateLimitPerMin: 0,
    quietHours: null
  }, overrides);
}

function storedRule(overrides) {
  return Object.assign({
    id: 1,
    name: 'Latency spike',
    metric: 'latency_ms',
    serviceId: 'api',
    operator: 'gt',
    threshold: 500,
    action: 'notify',
    params: '{"channel":"log","cooldown_ms":60000,"rate_limit_per_min":10}',
    delivery: { channel: 'log', url: null, cooldownMs: 60000, rateLimitPerMin: 10, quietHours: null },
    enabled: true,
    createdAt: '2026-12-11T00:00:00.000Z',
    updatedAt: '2026-12-11T00:00:00.000Z'
  }, overrides);
}

describe('summarizeRule — readable summaries', () => {
  it('summarizes a threshold rule with target, metric, operator and channel', () => {
    const text = RE.summarizeRule(storedRule());
    expect(text).toContain('IF "api" latency_ms > 500 THEN notify via log.');
    expect(text).toContain('Cooldown 60000 ms.');
    expect(text).toContain('Max 10/min.');
  });

  it('summarizes a state rule without a service as "any service"', () => {
    const text = RE.summarizeRule(storedRule({
      metric: 'state', operator: 'eq', threshold: 'up', serviceId: null,
      delivery: { channel: 'webhook', url: 'https://hooks.example/x', cooldownMs: 0, rateLimitPerMin: 0, quietHours: null }
    }));
    expect(text).toContain('IF any service state = up THEN notify via webhook.');
  });

  it('summarizes a changed rule without a threshold', () => {
    const text = RE.summarizeRule(storedRule({
      operator: 'changed', threshold: null,
      delivery: { channel: 'log', url: null, cooldownMs: 0, rateLimitPerMin: 0, quietHours: null }
    }));
    expect(text).toContain('IF "api" latency_ms changes THEN notify via log.');
    expect(text).not.toContain('null');
  });

  it('marks disabled rules and quiet hours', () => {
    const text = RE.summarizeRule(storedRule({
      enabled: false,
      delivery: { channel: 'log', url: null, cooldownMs: 0, rateLimitPerMin: 0, quietHours: { enabled: true, startHour: 22, endHour: 6 } }
    }));
    expect(text).toContain('[disabled]');
    expect(text).toContain('Quiet hours 22:00-6:00.');
  });

  it('handles a malformed rule defensively', () => {
    expect(RE.summarizeRule(null)).toBe('Invalid rule.');
  });
});

describe('ruleToDraft -> draftToPayload round-trip', () => {
  it('produces the snake_case API payload and a zero-error draft', () => {
    const draft = RE.ruleToDraft(storedRule());
    const payload = RE.draftToPayload(draft);
    expect(payload.service_id).toBe('api');
    expect(payload.threshold).toBe(500);
    expect(payload.params.channel).toBe('log');
    expect(payload.params.cooldown_ms).toBe(60000);
    expect(payload.params.rate_limit_per_min).toBe(10);
    expect(payload.params.url).toBeUndefined();
    expect(RE.validateDraft(draft)).toEqual([]);
    expect(RE.isValidDraft(draft)).toBe(true);
  });

  it('drops the threshold for changed rules in both directions', () => {
    const rule = storedRule({ operator: 'changed', threshold: null });
    const draft = RE.ruleToDraft(rule);
    expect(draft.threshold).toBeNull();
    const payload = RE.draftToPayload(draft);
    expect(payload.threshold).toBeNull();
    expect(RE.validateDraft(draft)).toEqual([]);
  });

  it('carries webhook url and quiet hours through the payload', () => {
    const rule = storedRule({
      channel: undefined,
      delivery: { channel: 'webhook', url: 'https://hooks.example/x', cooldownMs: 1000, rateLimitPerMin: 0, quietHours: { enabled: true, startHour: 1, endHour: 5 } }
    });
    const draft = RE.ruleToDraft(rule);
    const payload = RE.draftToPayload(draft);
    expect(payload.params.url).toBe('https://hooks.example/x');
    expect(payload.params.quiet_hours).toEqual({ enabled: true, startHour: 1, endHour: 5 });
    expect(RE.validateDraft(draft)).toEqual([]);
  });

  it('omits quiet_hours when disabled', () => {
    const draft = baseDraft({ quietHours: { enabled: false, startHour: 1, endHour: 5 } });
    const payload = RE.draftToPayload(draft);
    expect(payload.params.quiet_hours).toBeUndefined();
    expect(RE.validateDraft(draft)).toEqual([]);
  });

  it('normalizes a blank serviceId to null and trims the name', () => {
    const draft = baseDraft({ name: '  Padded  ', serviceId: '   ' });
    const payload = RE.draftToPayload(draft);
    expect(payload.name).toBe('Padded');
    expect(payload.service_id).toBeNull();
  });
});

describe('validateDraft — rejects with exact server wordings', () => {
  it('accepts the baseline draft', () => {
    expect(RE.validateDraft(baseDraft())).toEqual([]);
  });

  it('rejects an empty or oversized name', () => {
    expect(RE.validateDraft(baseDraft({ name: '' }))).toEqual(['Rule name must be 1-128 characters.']);
    expect(RE.validateDraft(baseDraft({ name: 'x'.repeat(129) }))).toEqual(['Rule name must be 1-128 characters.']);
  });

  it('rejects unknown metrics and operators', () => {
    expect(RE.validateDraft(baseDraft({ metric: 'cpu' }))).toEqual(['Metric must be one of: state, latency_ms, status_code.']);
    expect(RE.validateDraft(baseDraft({ operator: 'gte' }))).toEqual(['Operator must be one of: eq, ne, gt, lt, changed.']);
  });

  it('rejects a threshold on a changed rule', () => {
    expect(RE.validateDraft(baseDraft({ operator: 'changed', threshold: 5 }))).toEqual([
      'Operator "changed" does not accept a threshold; it compares the selected metric across samples.'
    ]);
  });

  it('requires a threshold for comparison operators', () => {
    expect(RE.validateDraft(baseDraft({ threshold: '' }))).toEqual(['Threshold is required for operator "gt".']);
    expect(RE.validateDraft(baseDraft({ threshold: null }))).toEqual(['Threshold is required for operator "gt".']);
  });

  it('rejects gt/lt on the state metric and non-string state thresholds', () => {
    expect(RE.validateDraft(baseDraft({ metric: 'state', operator: 'gt', threshold: 'up' }))).toEqual([
      'Operators gt/lt are not meaningful for metric "state"; use eq or ne.'
    ]);
    expect(RE.validateDraft(baseDraft({ metric: 'state', operator: 'eq', threshold: 5 }))).toEqual([
      'Threshold for metric "state" must be a string.'
    ]);
  });

  it('rejects non-finite thresholds on numeric metrics', () => {
    expect(RE.validateDraft(baseDraft({ threshold: 'abc' }))).toEqual([
      'Threshold for metric "latency_ms" must be a finite number.'
    ]);
  });

  it('rejects arbitrary command actions (typed allowlist)', () => {
    expect(RE.validateDraft(baseDraft({ action: 'exec rm -rf /' }))).toEqual([
      'Action must be one of: notify. Arbitrary command actions are out of scope.'
    ]);
    expect(RE.validateDraft(baseDraft({ action: 'shell' }))).toEqual([
      'Action must be one of: notify. Arbitrary command actions are out of scope.'
    ]);
  });

  it('rejects unknown delivery channels', () => {
    expect(RE.validateDraft(baseDraft({ channel: 'email' }))).toEqual([
      'params.channel must be one of: log, webhook.'
    ]);
  });

  it('rejects webhook URLs without an http(s) scheme or over the length cap', () => {
    expect(RE.validateDraft(baseDraft({ channel: 'webhook', url: 'ftp://example.com/hook' }))).toEqual([
      'Webhook rules require params.url starting with http:// or https://.'
    ]);
    const long = 'https://x.example/'.padEnd(2001, 'a');
    expect(RE.validateDraft(baseDraft({ channel: 'webhook', url: long }))).toEqual([
      'params.url must be at most 2000 characters.'
    ]);
  });

  it('enforces cooldown and rate-limit integer bounds', () => {
    expect(RE.validateDraft(baseDraft({ cooldownMs: 86400001 }))).toEqual([
      'params.cooldown_ms must be an integer between 0 and 86400000.'
    ]);
    expect(RE.validateDraft(baseDraft({ rateLimitPerMin: 1001 }))).toEqual([
      'params.rate_limit_per_min must be an integer between 0 and 1000.'
    ]);
    expect(RE.validateDraft(baseDraft({ cooldownMs: 1.5 }))).toEqual([
      'params.cooldown_ms must be an integer between 0 and 86400000.'
    ]);
  });

  it('validates quiet-hours shape and hour bounds', () => {
    expect(RE.validateDraft(baseDraft({ quietHours: 'yes' }))).toEqual([
      'params.quiet_hours must be an object or null.'
    ]);
    expect(RE.validateDraft(baseDraft({ quietHours: { enabled: true, startHour: 24, endHour: 5 } }))).toEqual([
      'params.quiet_hours needs startHour/endHour integers between 0 and 23.'
    ]);
  });

  it('rejects a blank-but-present serviceId', () => {
    expect(RE.validateDraft(baseDraft({ serviceId: '   ' }))).toEqual([
      'service_id must be a non-empty string or null.'
    ]);
  });

  it('collects multiple errors at once', () => {
    const errors = RE.validateDraft(baseDraft({ metric: 'cpu', operator: 'gte', action: 'exec' }));
    expect(errors).toHaveLength(3);
    expect(errors[0]).toBe('Metric must be one of: state, latency_ms, status_code.');
    expect(errors[1]).toBe('Operator must be one of: eq, ne, gt, lt, changed.');
    expect(errors[2]).toBe('Action must be one of: notify. Arbitrary command actions are out of scope.');
  });

  it('rejects a non-object draft', () => {
    expect(RE.validateDraft(null)).toEqual(['Rule spec must be an object.']);
  });
});

describe('describeDryRun — outcome explanations', () => {
  it('explains a would-fire outcome', () => {
    const text = RE.describeDryRun({
      ruleId: 1, ruleName: 'Latency spike', serviceId: 'api', sampleId: 9,
      metric: 'latency_ms', operator: 'gt', threshold: 500, fires: true, suppressed: null
    });
    expect(text).toContain('Rule "Latency spike" on "api": would fire latency_ms > 500.');
  });

  it('explains a suppressed firing with its gate reason', () => {
    const text = RE.describeDryRun({
      ruleId: 1, ruleName: 'Latency spike', serviceId: 'api', sampleId: 9,
      metric: 'latency_ms', operator: 'gt', threshold: 500, fires: true, suppressed: 'quiet hours'
    });
    expect(text).toContain('would fire latency_ms > 500 but is suppressed (quiet hours).');
  });

  it('explains a would-not-fire outcome', () => {
    const text = RE.describeDryRun({
      ruleId: 2, ruleName: 'State flip', serviceId: null, sampleId: 10,
      metric: 'state', operator: 'eq', threshold: 'up', fires: false, suppressed: null
    });
    expect(text).toContain('Rule "State flip" on any service: would not fire');
  });

  it('handles a changed-operator entry without a threshold', () => {
    const text = RE.describeDryRun({
      ruleId: 3, ruleName: 'Metric change', serviceId: 'db', sampleId: 11,
      metric: 'latency_ms', operator: 'changed', threshold: null, fires: true, suppressed: null
    });
    expect(text).toContain('would fire latency_ms changes.');
  });

  it('handles a missing entry defensively', () => {
    expect(RE.describeDryRun(null)).toBe('No dry-run result.');
  });
});
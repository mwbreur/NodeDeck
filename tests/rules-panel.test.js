/**
 * Unit tests for rules-panel.js pure helpers (#36 UI layer).
 * DOM wiring (buildSettings/open) needs a browser; these tests cover the
 * pure transforms the acceptance criteria ride on: form-values -> draft,
 * error formatting, dry-run rendering and rule summaries.
 */
import { describe, it, expect } from 'vitest';

globalThis.window = globalThis;
import '../rule-editor.js';
import '../rules-panel.js';

const RP = globalThis.NodeDeckRulePanel;
const RE = globalThis.NodeDeckRuleEditor;

describe('extractDraft — form values to editable draft', () => {
  it('maps plain form values onto a validating draft', () => {
    const draft = RP.extractDraft({
      name: 'Latency spike', metric: 'latency_ms', serviceId: ' api ',
      operator: 'gt', threshold: '500', action: 'notify', enabled: '1',
      channel: 'log', url: '', cooldownMs: '60000', rateLimitPerMin: '10',
      quietEnabled: '0', quietStart: '', quietEnd: ''
    });
    expect(draft.serviceId).toBe('api');
    expect(draft.threshold).toBe('500');
    expect(draft.enabled).toBe(true);
    expect(draft.cooldownMs).toBe(60000);
    expect(RE.validateDraft(draft)).toEqual([]);
  });

  it('drops the threshold and blanks the service for changed rules', () => {
    const draft = RP.extractDraft({
      name: 'Flip', metric: 'state', serviceId: '', operator: 'changed',
      threshold: '9', action: 'notify', enabled: '1', channel: 'log',
      url: '', cooldownMs: '0', rateLimitPerMin: '0', quietEnabled: '0'
    });
    expect(draft.threshold).toBeNull();
    expect(draft.serviceId).toBeNull();
    expect(RE.validateDraft(draft)).toEqual([]);
  });

  it('carries quiet hours only when enabled', () => {
    const on = RP.extractDraft({ quietEnabled: '1', quietStart: '22', quietEnd: '6', operator: 'eq', metric: 'state', threshold: 'up', name: 'x' });
    expect(on.quietHours).toEqual({ enabled: true, startHour: 22, endHour: 6 });
    const off = RP.extractDraft({ quietEnabled: '0', quietStart: '22', quietEnd: '6', operator: 'eq', metric: 'state', threshold: 'up', name: 'x' });
    expect(off.quietHours).toBeNull();
  });
});

describe('formatErrors — rejection listing', () => {
  it('bullets every error on its own line', () => {
    const text = RP.formatErrors(['Rule name must be 1-128 characters.', 'Threshold is required for operator "gt".']);
    expect(text).toBe('• Rule name must be 1-128 characters.\n• Threshold is required for operator "gt".');
  });

  it('returns empty string for no errors', () => {
    expect(RP.formatErrors([])).toBe('');
    expect(RP.formatErrors(null)).toBe('');
  });
});

describe('renderDryRuns — dry-run explanations', () => {
  it('describes each entry through the rule editor', () => {
    const lines = RP.renderDryRuns([
      { ruleId: 1, ruleName: 'A', serviceId: 'api', sampleId: 2, metric: 'latency_ms', operator: 'gt', threshold: 500, fires: true, suppressed: null },
      { ruleId: 1, ruleName: 'A', serviceId: 'db', sampleId: 3, metric: 'latency_ms', operator: 'gt', threshold: 500, fires: true, suppressed: 'cooldown' }
    ]);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('would fire latency_ms > 500.');
    expect(lines[1]).toContain('suppressed (cooldown)');
  });

  it('handles missing or malformed results defensively', () => {
    expect(RP.renderDryRuns(null)).toEqual([]);
    expect(RP.renderDryRuns('nope')).toEqual([]);
  });
});

describe('summarizeRows — readable rule list', () => {
  it('produces id/text/enabled rows from stored rules', () => {
    const rows = RP.summarizeRows([
      { id: 7, name: 'State down', metric: 'state', serviceId: null, operator: 'eq', threshold: 'down', action: 'notify', enabled: false,
        delivery: { channel: 'log', url: null, cooldownMs: 0, rateLimitPerMin: 0, quietHours: null } }
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(7);
    expect(rows[0].enabled).toBe(false);
    expect(rows[0].text).toContain('IF any service state = down THEN notify via log.');
    expect(rows[0].text).toContain('[disabled]');
  });

  it('handles an empty or invalid list', () => {
    expect(RP.summarizeRows([])).toEqual([]);
    expect(RP.summarizeRows(undefined)).toEqual([]);
  });
});
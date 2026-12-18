/**
 * Unit tests for assistant-panel.js pure helpers (#52 UI layer).
 * DOM wiring (buildSettings/open) needs a browser; these tests cover the
 * transforms the acceptance criteria ride on: replies render as plain text,
 * proposal summaries count preview rows, and typed errors surface cleanly.
 */
import { describe, it, expect } from 'vitest';

globalThis.window = globalThis;
import '../assistant-panel.js';

const AP = globalThis.NodeDeckAssistantPanel;

describe('statusLine', () => {
  it('summarizes mode/model/enabled/scope state', () => {
    const line = AP.statusLine({ mode: 'ollama', model: 'llama3.2', enabled: true, scope: 'local' });
    expect(line).toContain('mode=ollama');
    expect(line).toContain('model=llama3.2');
    expect(line).toContain('enabled');
    expect(line).toContain('scope=local');
    expect(line).not.toContain('provider=');
  });
  it('marks disabled assistants as disabled', () => {
    expect(AP.statusLine({ mode: 'disabled', enabled: false })).toContain('disabled');
  });
  it('handles missing status gracefully', () => {
    expect(AP.statusLine(null)).toBe('Assistant status unavailable.');
  });
  it('surfaces remote scope and disclosure acceptance (#63)', () => {
    const remote = { mode: 'openai', enabled: true, scope: 'remote', remoteDisclosureAccepted: false };
    expect(AP.statusLine(remote)).toContain('scope=remote');
    expect(AP.statusLine(remote)).toContain('remote disclosure REQUIRED');
    const accepted = { mode: 'openai', enabled: true, scope: 'remote', remoteDisclosureAccepted: true };
    expect(AP.statusLine(accepted)).toContain('remote disclosure accepted');
    const local = { mode: 'ollama', enabled: true, scope: 'local' };
    expect(AP.statusLine(local)).toContain('scope=local');
    expect(AP.statusLine(local)).not.toContain('disclosure');
  });
  it('renders integrated local mode without a disclosure demand', () => {
    const line = AP.statusLine({ mode: 'integrated', model: 'qwen3-4b', enabled: true, scope: 'local' });
    expect(line).toContain('mode=integrated');
    expect(line).toContain('model=qwen3-4b');
    expect(line).toContain('scope=local');
    expect(line).not.toContain('disclosure');
  });
});

describe('formatReply', () => {
  it('renders the reply text and flags truncation', () => {
    expect(AP.formatReply({ reply: 'All probes healthy.', truncated: true })).toContain('[answer truncated by the safety cap]');
  });
  it('surfaces typed errors instead of swallowing them', () => {
    expect(AP.formatReply({ error: 'ASSISTANT_DISABLED', message: 'Assistant is disabled' })).toBe('Error: Assistant is disabled');
  });
  it('returns empty string for nullish results', () => {
    expect(AP.formatReply(null)).toBe('');
  });
});

describe('replyMeta', () => {
  it('handles the agent\'s string confidence', () => {
    const meta = AP.replyMeta({ confidence: 'high', toolCallsUsed: 1, citations: ['services'] });
    expect(meta).toBe('confidence high · 1 tool call(s) · 1 citation(s)');
  });
  it('still formats numeric confidence defensively', () => {
    expect(AP.replyMeta({ confidence: 0.8 })).toBe('confidence 0.80');
  });
  it('is empty for error results', () => {
    expect(AP.replyMeta({ error: 'X', message: 'y' })).toBe('');
  });
});

describe('summarizeProposal', () => {
  it('counts proposed (diff) / rejected / warned rows', () => {
    const summary = AP.summarizeProposal({
      proposalHash: 'abc',
      diff: [
        { op: 'add', service: { id: 'a', url: 'http://192.168.1.10:80', intervalMs: 300000 } },
        { op: 'add', service: { id: 'b', url: 'http://192.168.1.11:443', intervalMs: 300000 } }
      ],
      rejected: [{ source: { ip: '192.168.1.12' }, reason: 'duplicate service id: disc-192.168.1.12' }],
      warnings: ['scan truncated']
    });
    expect(summary).toEqual({ proposed: 2, rejected: 1, warnings: 1 });
  });
  it('zero-counts a malformed preview', () => {
    expect(AP.summarizeProposal(null)).toEqual({ proposed: 0, rejected: 0, warnings: 0 });
  });
});

describe('errorText', () => {
  it('prefers the message of an Error', () => {
    expect(AP.errorText(new Error('boom'))).toBe('boom');
  });
  it('falls back to a string rendering', () => {
    expect(AP.errorText('plain')).toBe('plain');
    expect(AP.errorText(null)).toBe('Unknown error');
  });
});

describe('consent state helpers (#66)', () => {
  it('consentLine marks remote disclosure REQUIRED until accepted', () => {
    const line = AP.consentLine({ scope: 'remote', remoteDisclosureAccepted: false });
    expect(line).toContain('REQUIRED');
    expect(line).toContain('accepted');
  });
  it('consentLine marks an ACCEPTED remote disclosure as revocable', () => {
    const line = AP.consentLine({ scope: 'remote', remoteDisclosureAccepted: true });
    expect(line).toContain('ACCEPTED');
    expect(line).toContain('revoked');
  });
  it('consentLine reports local scope without a disclosure demand', () => {
    expect(AP.consentLine({ scope: 'local' })).toContain('Local scope');
    expect(AP.consentLine({ scope: null })).toContain('Local scope');
  });
  it('canRevokeDisclosure only when remote scope with a live acceptance', () => {
    expect(AP.canRevokeDisclosure({ scope: 'remote', remoteDisclosureAccepted: true })).toBe(true);
    expect(AP.canRevokeDisclosure({ scope: 'remote', remoteDisclosureAccepted: false })).toBe(false);
    expect(AP.canRevokeDisclosure({ scope: 'local', remoteDisclosureAccepted: true })).toBe(false);
  });
  it('handles missing status gracefully', () => {
    expect(AP.consentLine(null)).toBe('');
    expect(AP.canRevokeDisclosure(null)).toBe(false);
  });
});
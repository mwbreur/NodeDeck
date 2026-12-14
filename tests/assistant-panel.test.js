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
  it('summarizes mode/provider/model/enabled state', () => {
    const line = AP.statusLine({ mode: 'ollama', provider: 'ollama', model: 'llama3.2', enabled: true, diagnosticsEnabled: true });
    expect(line).toContain('mode=ollama');
    expect(line).toContain('enabled');
    expect(line).toContain('diagnostics allowed');
  });
  it('marks disabled assistants as disabled', () => {
    expect(AP.statusLine({ mode: 'disabled', enabled: false })).toContain('disabled');
  });
  it('handles missing status gracefully', () => {
    expect(AP.statusLine(null)).toBe('Assistant status unavailable.');
  });
  it('surfaces remote scope and disclosure state (#63)', () => {
    const remote = { mode: 'openai', enabled: true, scope: 'remote', disclosure: { remote: true, accepted: false } };
    expect(AP.statusLine(remote)).toContain('scope=remote');
    expect(AP.statusLine(remote)).toContain('remote disclosure REQUIRED');
    const accepted = { mode: 'openai', enabled: true, scope: 'remote', disclosure: { remote: true, accepted: true } };
    expect(AP.statusLine(accepted)).toContain('remote disclosure accepted');
    expect(AP.statusLine({ mode: 'ollama', enabled: true, scope: 'local', disclosure: { remote: false } })).toContain('scope=local');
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
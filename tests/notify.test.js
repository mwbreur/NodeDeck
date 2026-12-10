import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runInThisContext } from 'node:vm';

// notify.js is a browser IIFE that attaches NodeDeckNotify to globalThis.
// Its policy/payload functions are pure, so load the source into this context
// and unit-test them without a browser (no fetch/document/localStorage needed).
const src = readFileSync(fileURLToPath(new URL('../notify.js', import.meta.url)), 'utf8');
runInThisContext(src);
const N = globalThis.NodeDeckNotify;

// A timestamp whose LOCAL hour is fixed regardless of the machine timezone.
function localTime(hour) { return new Date(2026, 0, 1, hour, 30, 0, 0).getTime(); }

describe('NodeDeckNotify.isQuietHours', () => {
  it('is false when disabled', () => {
    expect(N.isQuietHours(localTime(23), { enabled: false, startHour: 22, endHour: 7 })).toBe(false);
  });
  it('is false when start === end (treated as disabled)', () => {
    expect(N.isQuietHours(localTime(23), { enabled: true, startHour: 22, endHour: 22 })).toBe(false);
  });
  it('daytime window [start, end): inside is quiet, outside is not', () => {
    const q = { enabled: true, startHour: 9, endHour: 17 };
    expect(N.isQuietHours(localTime(12), q)).toBe(true);
    expect(N.isQuietHours(localTime(9), q)).toBe(true);   // start inclusive
    expect(N.isQuietHours(localTime(17), q)).toBe(false); // end exclusive
    expect(N.isQuietHours(localTime(8), q)).toBe(false);
  });
  it('overnight wrap (start > end): quiet before start or after end', () => {
    const q = { enabled: true, startHour: 22, endHour: 7 };
    expect(N.isQuietHours(localTime(23), q)).toBe(true);
    expect(N.isQuietHours(localTime(2), q)).toBe(true);
    expect(N.isQuietHours(localTime(7), q)).toBe(false); // end exclusive
    expect(N.isQuietHours(localTime(12), q)).toBe(false);
  });
});

describe('NodeDeckNotify.decide', () => {
  const base = { transitioned: true, toBad: true, recovered: false, muted: false, quiet: false, failCount: 1, cfg: {} };
  it('does not deliver without a transition', () => {
    expect(N.decide({ ...base, transitioned: false })).toEqual({ deliver: false, reason: 'no-transition' });
  });
  it('suppresses when muted', () => {
    expect(N.decide({ ...base, muted: true })).toEqual({ deliver: false, reason: 'muted' });
  });
  it('suppresses during quiet hours', () => {
    expect(N.decide({ ...base, quiet: true })).toEqual({ deliver: false, reason: 'quiet-hours' });
  });
  it('delivers on recovery', () => {
    expect(N.decide({ ...base, toBad: false, recovered: true })).toEqual({ deliver: true, reason: 'recovered' });
  });
  it('delivers on a bad transition with no fail threshold', () => {
    expect(N.decide(base)).toEqual({ deliver: true, reason: 'status-bad' });
  });
  it('waits below the consecutive-failure threshold', () => {
    const cfg = { failThreshold: 3 };
    expect(N.decide({ ...base, failCount: 2, cfg })).toEqual({ deliver: false, reason: 'below-fail-threshold' });
  });
  it('delivers once the fail threshold is reached', () => {
    const cfg = { failThreshold: 3 };
    expect(N.decide({ ...base, failCount: 3, cfg })).toEqual({ deliver: true, reason: 'status-bad' });
  });
});

describe('NodeDeckNotify.latencyAlert', () => {
  it('is off when threshold is 0', () => {
    expect(N.latencyAlert(5000, { latencyThresholdMs: 0 })).toBe(false);
  });
  it('is false for null latency', () => {
    expect(N.latencyAlert(null, { latencyThresholdMs: 1000 })).toBe(false);
  });
  it('is false below the threshold', () => {
    expect(N.latencyAlert(999, { latencyThresholdMs: 1000 })).toBe(false);
  });
  it('is true at or above the threshold', () => {
    expect(N.latencyAlert(1000, { latencyThresholdMs: 1000 })).toBe(true);
    expect(N.latencyAlert(1500, { latencyThresholdMs: 1000 })).toBe(true);
  });
});

describe('NodeDeckNotify payload builders', () => {
  it('buildNtfy targets base/topic with Title + Priority headers', () => {
    const r = N.buildNtfy('https://ntfy.sh/', 'mytopic', 'NodeDeck: x is down', 'x went down', 4);
    expect(r.method).toBe('POST');
    expect(r.url).toBe('https://ntfy.sh/mytopic');
    expect(r.headers['Title']).toBe('NodeDeck: x is down');
    expect(r.headers['Priority']).toBe('4');
    expect(r.body).toBe('x went down');
  });
  it('buildGotify targets base/message with the token header and JSON body', () => {
    const r = N.buildGotify('https://gotify.example', 'tok', 't', 'm', 5);
    expect(r.url).toBe('https://gotify.example/message');
    expect(r.headers['X-Gotify-Token']).toBe('tok');
    const body = JSON.parse(r.body);
    expect(body.title).toBe('t');
    expect(body.message).toBe('m');
    expect(body.priority).toBe(5);
  });
  it('buildGeneric posts JSON labelled as nodedeck', () => {
    const r = N.buildGeneric('https://hook.example/x', 't', 'm');
    expect(r.url).toBe('https://hook.example/x');
    expect(r.headers['Content-Type']).toBe('application/json');
    const body = JSON.parse(r.body);
    expect(body.source).toBe('nodedeck');
    expect(body.title).toBe('t');
  });
});

describe('NodeDeckNotify.requestsFor', () => {
  it('only includes enabled targets that have the required fields', () => {
    const cfg = {
      ntfy: { enabled: true, url: 'https://ntfy.sh', topic: 't', priority: 3 },
      gotify: { enabled: false, url: '', token: '', priority: 5 },
      generic: { enabled: true, url: 'https://hook.example' }
    };
    const reqs = N.requestsFor(cfg, 'title', 'msg');
    expect(reqs).toHaveLength(2);
    expect(reqs[0].url).toContain('ntfy.sh');
    expect(reqs[1].url).toBe('https://hook.example');
  });
  it('skips an enabled target missing its URL/topic/token', () => {
    const cfg = {
      ntfy: { enabled: true, url: '', topic: 't', priority: 3 },
      gotify: { enabled: true, url: 'https://g', token: '', priority: 5 },
      generic: { enabled: true, url: '' }
    };
    expect(N.requestsFor(cfg, 't', 'm')).toHaveLength(0);
  });
});
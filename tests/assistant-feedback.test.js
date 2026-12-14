import { describe, expect, it, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { openDatabase, runMigrations, MIGRATIONS } = require('../server/db.js');
const {
  createAssistantFeedback,
  FeedbackError,
  VERDICTS,
  META_KEY_PREFIX
} = require('../server/assistantFeedback.js');

const cleanup = [];
afterEach(() => {
  while (cleanup.length > 0) {
    const entry = cleanup.pop();
    try { entry.db.close(); } catch { /* already closed */ }
    try { rmSync(entry.dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

// A controllable clock so ordering can be tested without waiting.
function withFeedback(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'nodedeck-feedback-'));
  const db = openDatabase(dir);
  runMigrations(db, MIGRATIONS);
  let clock = 1_000_000;
  const feedback = createAssistantFeedback({ db, now: () => clock, ...overrides });
  cleanup.push({ db, dir });
  return { db, feedback, advance: (ms) => { clock += ms; }, clock: () => clock };
}

describe('assistant feedback store (issue #52)', () => {
  it('record() persists an entry and it round-trips through list()', () => {
    const { db, feedback, advance, clock } = withFeedback();
    advance(5_000);
    const at = clock();
    const result = feedback.record({
      actor: 'michiel',
      verdict: 'Helpful',
      message: '  Great suggestion!  ',
      context: { board: 'home', note: 'x'.repeat(250) }
    });

    expect(typeof result.id).toBe('string');
    expect(result.id.length).toBeGreaterThan(0);
    expect(result.at).toBe(new Date(at).toISOString());

    expect(feedback.count()).toBe(1);

    // The raw meta row holds the JSON record under the tokenized key.
    const row = db.prepare('SELECT value FROM meta WHERE key = ?')
      .get(META_KEY_PREFIX + result.id);
    expect(row).toBeTruthy();
    const stored = JSON.parse(row.value);
    expect(stored.at).toBe(new Date(at).toISOString());
    expect(stored.actor).toBe('michiel');
    expect(stored.verdict).toBe('helpful');
    expect(stored.message).toBe('Great suggestion!');
    expect(stored.context.board).toBe('home');
    expect(stored.context.note.length).toBe(200);

    const entries = feedback.list();
    expect(entries).toHaveLength(1);
    expect(entries[0].id).toBe(result.id);
    expect(entries[0].at).toBe(new Date(at).toISOString());
    expect(entries[0].actor).toBe('michiel');
    expect(entries[0].verdict).toBe('helpful');
    expect(entries[0].message).toBe('Great suggestion!');
    expect(entries[0].context.board).toBe('home');
  });

  it('verdict is case-insensitive and normalized to lowercase', () => {
    const { feedback } = withFeedback();
    feedback.record({ actor: 'a', verdict: 'INCORRECT', message: 'nope' });
    feedback.record({ actor: 'b', verdict: '  MisLeading  ', message: 'careful' });
    feedback.record({ actor: 'c', verdict: 'helpful', message: 'yes' });
    expect(VERDICTS).toEqual(['incorrect', 'helpful', 'misleading']);
    const entries = feedback.list();
    expect(entries.map((e) => e.verdict)).toEqual(['helpful', 'misleading', 'incorrect']);
  });

  it('invalid verdict throws a typed FeedbackError with code INVALID_VERDICT', () => {
    const { feedback } = withFeedback();
    let thrown;
    try {
      feedback.record({ actor: 'a', verdict: 'wrong', message: 'x' });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(FeedbackError);
    expect(thrown.code).toBe('INVALID_VERDICT');
    expect(thrown.status).toBe(400);
    expect(thrown.name).toBe('FeedbackError');
    expect(feedback.count()).toBe(0);

    // Non-string verdicts are rejected too.
    expect(() => feedback.record({ actor: 'a', verdict: 42, message: 'x' }))
      .toThrow(FeedbackError);
    expect(feedback.count()).toBe(0);
  });

  it('empty, whitespace-only, or oversized messages are rejected', () => {
    const { feedback } = withFeedback();
    expect(() => feedback.record({ actor: 'a', verdict: 'helpful', message: '' }))
      .toThrow(FeedbackError);
    expect(() => feedback.record({ actor: 'a', verdict: 'helpful', message: '   ' }))
      .toThrow(FeedbackError);
    expect(() => feedback.record({ actor: 'a', verdict: 'helpful', message: 'x'.repeat(2001) }))
      .toThrow(FeedbackError);
    expect(() => feedback.record({ actor: 'a', verdict: 'helpful', message: null }))
      .toThrow(FeedbackError);
    expect(feedback.count()).toBe(0);

    // Custom maxTextLength is enforced.
    const { feedback: small } = withFeedback({ maxTextLength: 10 });
    let thrown;
    try {
      small.record({ actor: 'a', verdict: 'helpful', message: 'x'.repeat(11) });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(FeedbackError);
    expect(thrown.code).toBe('INVALID_MESSAGE');
    expect(small.count()).toBe(0);
    // Exactly at the limit is fine.
    expect(() => small.record({ actor: 'a', verdict: 'helpful', message: 'x'.repeat(10) }))
      .not.toThrow();
    expect(small.count()).toBe(1);
  });

  it('actor must be a non-empty string', () => {
    const { feedback } = withFeedback();
    let thrown;
    try {
      feedback.record({ actor: '', verdict: 'helpful', message: 'ok' });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(FeedbackError);
    expect(thrown.code).toBe('INVALID_ACTOR');
    expect(feedback.count()).toBe(0);
  });

  it('context values are coerced to strings, capped at 200 chars, max 50 keys', () => {
    const { feedback } = withFeedback();
    feedback.record({
      actor: 'a',
      verdict: 'misleading',
      message: 'm',
      context: {
        n: 42,
        flag: true,
        nested: { a: 1 },
        long: 'y'.repeat(300),
        ...Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`k${i}`, i]))
      }
    });
    const entry = feedback.list()[0];
    expect(entry.context.n).toBe('42');
    expect(entry.context.flag).toBe('true');
    expect(entry.context.nested).toBe('[object Object]');
    expect(entry.context.long.length).toBe(200);
    expect(Object.keys(entry.context).length).toBe(50);
  });

  it('non-object context is rejected', () => {
    const { feedback } = withFeedback();
    let thrown;
    try {
      feedback.record({ actor: 'a', verdict: 'helpful', message: 'ok', context: 'oops' });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(FeedbackError);
    expect(thrown.code).toBe('INVALID_CONTEXT');
    expect(feedback.count()).toBe(0);
  });

  it('list() returns newest-first and clamps limit to [1, maxEntries]', () => {
    const { feedback, advance } = withFeedback();
    advance(1_000);
    feedback.record({ actor: 'a', verdict: 'incorrect', message: 'one' });
    advance(1_000);
    feedback.record({ actor: 'b', verdict: 'helpful', message: 'two' });
    advance(1_000);
    feedback.record({ actor: 'c', verdict: 'misleading', message: 'three' });

    const all = feedback.list();
    expect(all.map((e) => e.message)).toEqual(['three', 'two', 'one']);
    expect(all.map((e) => e.verdict)).toEqual(['misleading', 'helpful', 'incorrect']);

    // Positive limit takes the newest N.
    expect(feedback.list({ limit: 2 })).toHaveLength(2);
    expect(feedback.list({ limit: 2 }).map((e) => e.message)).toEqual(['three', 'two']);

    // Limit clamped down to 1 for 0 / negative values.
    expect(feedback.list({ limit: 0 })).toHaveLength(1);
    expect(feedback.list({ limit: -5 })).toHaveLength(1);
    expect(feedback.list({ limit: 0 })[0].message).toBe('three');

    // Limit clamped up to maxEntries (200 default) — only 3 exist here.
    expect(feedback.list({ limit: 1000 })).toHaveLength(3);

    // No limit given returns everything (up to maxEntries).
    expect(feedback.list()).toHaveLength(3);
  });

  it('oldest entries are evicted once maxEntries is exceeded', () => {
    const { db, feedback, advance } = withFeedback({ maxEntries: 3 });
    advance(1_000);
    const a = feedback.record({ actor: 'a', verdict: 'incorrect', message: 'first' });
    advance(1_000);
    const b = feedback.record({ actor: 'b', verdict: 'helpful', message: 'second' });
    advance(1_000);
    const c = feedback.record({ actor: 'c', verdict: 'misleading', message: 'third' });
    advance(1_000);
    const d = feedback.record({ actor: 'd', verdict: 'helpful', message: 'fourth' });

    expect(feedback.count()).toBe(3);
    const entries = feedback.list();
    expect(entries.map((e) => e.message)).toEqual(['fourth', 'third', 'second']);
    expect(entries.map((e) => e.id)).toEqual([d.id, c.id, b.id]);
    expect(entries.some((e) => e.id === a.id)).toBe(false);

    // The evicted key is gone from meta; survivors remain.
    const goneRow = db.prepare('SELECT key FROM meta WHERE key = ?')
      .get(META_KEY_PREFIX + a.id);
    expect(goneRow).toBeUndefined();
    const keptRow = db.prepare('SELECT key FROM meta WHERE key = ?')
      .get(META_KEY_PREFIX + d.id);
    expect(keptRow).toBeTruthy();
  });

  it('eviction also holds with the default maxEntries of 200', () => {
    const { feedback } = withFeedback();
    for (let i = 0; i < 201; i += 1) {
      feedback.record({ actor: `user-${i}`, verdict: 'helpful', message: `m${i}` });
    }
    expect(feedback.count()).toBe(200);
    const entries = feedback.list();
    expect(entries).toHaveLength(200);
    expect(entries[0].message).toBe('m200');
    expect(entries[199].message).toBe('m1');
  });

  it('count() reflects the number of stored feedback entries', () => {
    const { feedback } = withFeedback();
    expect(feedback.count()).toBe(0);
    feedback.record({ actor: 'a', verdict: 'incorrect', message: 'one' });
    expect(feedback.count()).toBe(1);
    feedback.record({ actor: 'b', verdict: 'helpful', message: 'two' });
    expect(feedback.count()).toBe(2);
    expect(feedback.list()).toHaveLength(2);
  });
});
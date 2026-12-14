import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  createAssistantRateLimit,
  DEFAULT_WINDOW_MS,
  DEFAULT_MAX_REQUESTS,
  DEFAULT_MAX_KEYS
} = require('../server/assistantRateLimit.js');

describe('assistantRateLimit defaults', () => {
  it('exports the documented defaults', () => {
    expect(DEFAULT_WINDOW_MS).toBe(60000);
    expect(DEFAULT_MAX_REQUESTS).toBe(10);
    expect(DEFAULT_MAX_KEYS).toBe(500);
  });
});

describe('assistantRateLimit sliding window', () => {
  let clock = 1000000;
  const limiter = () => createAssistantRateLimit({
    now: () => clock,
    windowMs: 60000,
    maxRequests: 3,
    maxKeys: 500
  });

  it('allows up to maxRequests, then denies with retryAfterMs', () => {
    const rl = limiter();
    expect(rl.consume('ip-1')).toEqual({ allowed: true, remaining: 2, retryAfterMs: 0 });
    expect(rl.consume('ip-1')).toEqual({ allowed: true, remaining: 1, retryAfterMs: 0 });
    expect(rl.consume('ip-1')).toEqual({ allowed: true, remaining: 0, retryAfterMs: 0 });

    const denied = rl.consume('ip-1');
    expect(denied.allowed).toBe(false);
    expect(denied.remaining).toBe(0);
    // Oldest request was made at `clock`, so it expires one full window later.
    expect(denied.retryAfterMs).toBe(60000);
  });

  it('window slides: oldest entries expire and requests are allowed again', () => {
    const rl = limiter();
    clock = 1000000;
    rl.consume('ip-1');
    clock = 1000010;
    rl.consume('ip-1');
    clock = 1000020;
    rl.consume('ip-1');

    clock = 1000030;
    expect(rl.consume('ip-1').allowed).toBe(false);

    // First entry ages out at 1060000 (1000000 + windowMs).
    clock = 1060000;
    const first = rl.consume('ip-1');
    expect(first.allowed).toBe(true);
    expect(first.remaining).toBe(0); // entries 2 and 3 still count, plus the new one
  });

  it('denied retryAfterMs counts down as the window slides', () => {
    const rl = limiter();
    clock = 1000000;
    rl.consume('ip-1');
    rl.consume('ip-1');
    rl.consume('ip-1');
    clock = 1000500;
    expect(rl.consume('ip-1').retryAfterMs).toBe(59500);
  });

  it('isolates limits per key', () => {
    const rl = limiter();
    rl.consume('ip-1');
    rl.consume('ip-1');
    rl.consume('ip-1');
    expect(rl.consume('ip-1').allowed).toBe(false);
    // A different key is unaffected.
    expect(rl.consume('ip-2').allowed).toBe(true);
    expect(rl.consume('ip-2').remaining).toBe(1);
  });

  it('evicts stale keys to keep memory bounded', () => {
    clock = 1000000;

    // Scenario 1: with maxKeys=2, adding a third key evicts the
    // least-recently-active one, so its history does not survive.
    const rl = createAssistantRateLimit({
      now: () => clock,
      windowMs: 60000,
      maxRequests: 5,
      maxKeys: 2
    });
    rl.consume('a'); // last activity 1000000
    clock = 1000100;
    rl.consume('b'); // last activity 1000100
    clock = 1000200;
    rl.consume('c'); // map would hold 3 keys -> evict least-recently-active ('a')

    // 'a' was evicted, so its consumption starts a clean window.
    expect(rl.consume('a')).toEqual({ allowed: true, remaining: 4, retryAfterMs: 0 });

    // Scenario 2: a key that is NOT evicted keeps counting its old hits
    // even while other keys come and go.
    const rl2 = createAssistantRateLimit({
      now: () => clock,
      windowMs: 60000,
      maxRequests: 2,
      maxKeys: 3
    });
    clock = 1000000;
    rl2.consume('x');
    rl2.consume('x'); // x now has 2 hits: its window is full
    rl2.consume('y'); // y has one hit at 1000000, and the map stays under maxKeys
    rl2.consume('z'); // third key: no eviction needed at maxKeys=3

    expect(rl2.consume('x').allowed).toBe(false); // x's window is full
    expect(rl2.consume('y').allowed).toBe(true);  // y still had only its old hit
    expect(rl2.consume('y').allowed).toBe(false); // y is now full; its history survived
  });

  it('rejects invalid options with TypeError', () => {
    const bad = [
      { windowMs: 0 },
      { windowMs: -1 },
      { windowMs: NaN },
      { windowMs: Infinity },
      { windowMs: '60000' },
      { maxRequests: 0 },
      { maxRequests: -5 },
      { maxRequests: NaN },
      { maxRequests: Infinity },
      { maxKeys: 0 },
      { maxKeys: NaN }
    ];
    for (const options of bad) {
      expect(() => createAssistantRateLimit(options)).toThrow(TypeError);
    }
    expect(() => createAssistantRateLimit({ now: 'not-a-function' })).toThrow(TypeError);
    // Missing options fall back to defaults without throwing.
    expect(createAssistantRateLimit()).toBeTruthy();
  });

  it('rejects invalid keys with TypeError', () => {
    const rl = limiter();
    expect(() => rl.consume('')).toThrow(TypeError);
    expect(() => rl.consume(42)).toThrow(TypeError);
    expect(() => rl.consume(null)).toThrow(TypeError);
  });
});
'use strict';

// Issue #52 (Network Intelligence Assistant): API-level rate limiting for the
// assistant ask endpoint.
//
// A sliding-window limiter: each key keeps the timestamps of its recent
// requests; a request is allowed only if fewer than maxRequests timestamps
// fall inside the trailing windowMs. This gives smoother behavior than fixed
// counters (no double burst across a window boundary) while staying cheap:
// one array per key, pruned on each consume.
//
// Memory is bounded: when the key map exceeds maxKeys, the key with the
// oldest last activity is evicted, so idle clients cannot pin memory.
//
// Consumed by server/assistantAgent.js wiring; the clock is injectable for
// deterministic tests.

const DEFAULT_WINDOW_MS = 60000;   // 1 minute
const DEFAULT_MAX_REQUESTS = 10;   // requests per key per window
const DEFAULT_MAX_KEYS = 500;      // bounded key map

function assertPositiveFinite(value, name) {
  if (!Number.isFinite(value) || value <= 0) {
    throw new TypeError(`${name} must be a finite number greater than 0, got ${String(value)}.`);
  }
}

function createAssistantRateLimit(options = {}) {
  const {
    now = () => Date.now(),
    windowMs = DEFAULT_WINDOW_MS,
    maxRequests = DEFAULT_MAX_REQUESTS,
    maxKeys = DEFAULT_MAX_KEYS
  } = options;

  if (typeof now !== 'function') {
    throw new TypeError('now must be a function returning a timestamp.');
  }
  assertPositiveFinite(windowMs, 'windowMs');
  assertPositiveFinite(maxRequests, 'maxRequests');
  assertPositiveFinite(maxKeys, 'maxKeys');

  /** @type {Map<string, number[]>} key -> ascending request timestamps */
  const hits = new Map();

  // Drop timestamps that fell out of the trailing window; return the live list.
  function liveTimestamps(key, timestamp) {
    const list = hits.get(key);
    if (!list) return null;
    const cutoff = timestamp - windowMs;
    let i = 0;
    // Entries exactly windowMs old have left the window.
    while (i < list.length && list[i] <= cutoff) i += 1;
    return i === 0 ? list : list.slice(i);
  }

  // Evict least-recently-active keys until the map is back under maxKeys.
  function evictStaleKeys(timestamp) {
    if (hits.size <= maxKeys) return;
    let victimKey = null;
    let victimLast = Infinity;
    for (const [key, list] of hits) {
      const last = list.length ? list[list.length - 1] : -Infinity;
      if (last < victimLast) {
        victimLast = last;
        victimKey = key;
      }
    }
    if (victimKey !== null) {
      hits.delete(victimKey);
      evictStaleKeys(timestamp); // rare; keeps the loop simple and bounded
    }
  }

  function consume(key) {
    if (typeof key !== 'string' || key.trim() === '') {
      throw new TypeError('key must be a non-empty string.');
    }
    const timestamp = now();
    let list = liveTimestamps(key, timestamp) || [];

    if (list.length >= maxRequests) {
      hits.set(key, list);
      evictStaleKeys(timestamp);
      // Sliding window: the oldest live request leaves the window at oldest + windowMs.
      return { allowed: false, remaining: 0, retryAfterMs: list[0] + windowMs - timestamp };
    }

    list.push(timestamp);
    hits.set(key, list);
    evictStaleKeys(timestamp);
    return { allowed: true, remaining: maxRequests - list.length, retryAfterMs: 0 };
  }

  return { consume };
}

module.exports = {
  createAssistantRateLimit,
  DEFAULT_WINDOW_MS,
  DEFAULT_MAX_REQUESTS,
  DEFAULT_MAX_KEYS
};
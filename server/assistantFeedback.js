'use strict';

// Issue #52: user-reported feedback on assistant suggestions.
//
// Users can flag assistant output as incorrect / helpful / misleading. Each
// report is stored server-side in the `meta` table (key TEXT PRIMARY KEY)
// under a key of 'assistant.feedback.' + a random hex token, with the value
// being a JSON record { at (ISO), actor, verdict, message, context }.
//
// The store is bounded: after each record, the oldest entries are evicted so
// the total number of feedback entries never exceeds maxEntries.
//
// Pattern mirrors server/assistantApprovals.js: random hex token minted via
// crypto.randomBytes, controllable clock for tests, typed error class.

const crypto = require('node:crypto');

const META_KEY_PREFIX = 'assistant.feedback.';
const VERDICTS = Object.freeze(['incorrect', 'helpful', 'misleading']);
const TOKEN_BYTES = 16;
const DEFAULT_MAX_ENTRIES = 200;
const DEFAULT_MAX_TEXT_LENGTH = 2000;
const MAX_CONTEXT_KEYS = 50;
const MAX_CONTEXT_VALUE_LENGTH = 200;

class FeedbackError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.name = 'FeedbackError';
    this.code = code;
    this.status = status;
  }
}

function isoTime(ms) {
  return new Date(ms).toISOString();
}

function createAssistantFeedback(options = {}) {
  const {
    db,
    now = () => Date.now(),
    randomBytes = crypto.randomBytes,
    maxEntries = DEFAULT_MAX_ENTRIES,
    maxTextLength = DEFAULT_MAX_TEXT_LENGTH
  } = options;

  if (!db || typeof db.prepare !== 'function') {
    throw new FeedbackError('INVALID_DEPENDENCIES', 'A database handle is required.', 500);
  }
  const effectiveMaxEntries =
    Number.isFinite(maxEntries) && maxEntries > 0 ? Math.floor(maxEntries) : DEFAULT_MAX_ENTRIES;
  const effectiveMaxTextLength =
    Number.isFinite(maxTextLength) && maxTextLength > 0
      ? Math.floor(maxTextLength)
      : DEFAULT_MAX_TEXT_LENGTH;

  const prefixPattern = META_KEY_PREFIX + '%';

  function normalizeActor(actor) {
    if (typeof actor !== 'string' || actor.trim() === '') {
      throw new FeedbackError('INVALID_ACTOR', 'actor must be a non-empty string.');
    }
    return actor.trim();
  }

  // Verdicts are case-insensitive and normalized to lowercase.
  function normalizeVerdict(verdict) {
    if (typeof verdict !== 'string') {
      throw new FeedbackError('INVALID_VERDICT',
        `verdict must be one of: ${VERDICTS.join(', ')}.`);
    }
    const normalized = verdict.trim().toLowerCase();
    if (!VERDICTS.includes(normalized)) {
      throw new FeedbackError('INVALID_VERDICT',
        `verdict must be one of: ${VERDICTS.join(', ')}.`);
    }
    return normalized;
  }

  // Message must be a non-empty trimmed string; oversized messages are
  // rejected (not truncated) so callers get explicit feedback.
  function normalizeMessage(message) {
    if (typeof message !== 'string' || message.trim() === '') {
      throw new FeedbackError('INVALID_MESSAGE', 'message must be a non-empty string.');
    }
    const trimmed = message.trim();
    if (trimmed.length > effectiveMaxTextLength) {
      throw new FeedbackError('INVALID_MESSAGE',
        `message must be at most ${effectiveMaxTextLength} characters.`);
    }
    return trimmed;
  }

  // Context is a plain object kept simple: keys stored as given, values
  // coerced to strings and capped at 200 chars, at most 50 keys retained.
  function normalizeContext(context) {
    if (context === undefined || context === null) return null;
    if (typeof context !== 'object' || Array.isArray(context)) {
      throw new FeedbackError('INVALID_CONTEXT', 'context must be a plain object.');
    }
    const entries = Object.entries(context).slice(0, MAX_CONTEXT_KEYS);
    const out = {};
    for (const [key, value] of entries) {
      out[key] = String(value).slice(0, MAX_CONTEXT_VALUE_LENGTH);
    }
    return out;
  }

  function countFeedback() {
    return db.prepare('SELECT COUNT(*) AS n FROM meta WHERE key LIKE ?')
      .get(prefixPattern).n;
  }

  // Keep the store bounded: delete the oldest feedback entries (by insertion
  // order) when the count exceeds maxEntries.
  function evictOldest() {
    const excess = countFeedback() - effectiveMaxEntries;
    if (excess <= 0) return;
    const rows = db.prepare(
      'SELECT key FROM meta WHERE key LIKE ? ORDER BY rowid ASC LIMIT ?'
    ).all(prefixPattern, excess);
    const remove = db.prepare('DELETE FROM meta WHERE key = ?');
    for (const row of rows) {
      remove.run(row.key);
    }
  }

  function record({ actor, verdict, message, context } = {}) {
    const normalizedActor = normalizeActor(actor);
    const normalizedVerdict = normalizeVerdict(verdict);
    const normalizedMessage = normalizeMessage(message);
    const normalizedContext = normalizeContext(context);

    const timestamp = now();
    const id = randomBytes(TOKEN_BYTES).toString('hex');
    const entry = {
      at: isoTime(timestamp),
      actor: normalizedActor,
      verdict: normalizedVerdict,
      message: normalizedMessage,
      context: normalizedContext
    };
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)')
      .run(META_KEY_PREFIX + id, JSON.stringify(entry));
    evictOldest();
    return { id, at: entry.at };
  }

  // Newest-first listing. limit is clamped to [1, maxEntries]; when omitted
  // the effective cap (maxEntries) is used.
  function list({ limit } = {}) {
    const requested = Number.isFinite(limit) ? Math.floor(limit) : effectiveMaxEntries;
    const effective = Math.max(1, Math.min(requested, effectiveMaxEntries));
    const rows = db.prepare(
      'SELECT key, value FROM meta WHERE key LIKE ? ORDER BY rowid DESC LIMIT ?'
    ).all(prefixPattern, effective);
    return rows.map((row) => {
      let parsed;
      try {
        parsed = JSON.parse(row.value);
      } catch {
        parsed = null;
      }
      const safe = parsed && typeof parsed === 'object' ? parsed : {};
      return {
        id: row.key.slice(META_KEY_PREFIX.length),
        at: safe.at ?? null,
        actor: safe.actor ?? null,
        verdict: safe.verdict ?? null,
        message: safe.message ?? null,
        context: safe.context ?? null
      };
    });
  }

  function count() {
    return countFeedback();
  }

  return { record, list, count };
}

module.exports = {
  createAssistantFeedback,
  FeedbackError,
  VERDICTS,
  META_KEY_PREFIX,
  TOKEN_BYTES,
  MAX_CONTEXT_KEYS,
  MAX_CONTEXT_VALUE_LENGTH,
  DEFAULT_MAX_ENTRIES,
  DEFAULT_MAX_TEXT_LENGTH
};
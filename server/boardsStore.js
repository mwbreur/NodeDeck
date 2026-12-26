'use strict';

// Issue #96: per-user saved board layouts, persisted server-side so boards
// survive reloads on any screen the operator signs into. One config row per
// user; `shared` marks a layout that any authenticated session may adopt as a
// default when it has no personal config ("optional shared/default policy").
// Configs are sanitized on write AND read: malformed shapes degrade to fewer
// boards instead of breaking the dashboard, oversized payloads are refused.

const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_BOARDS = 20;
const NAME_MAX = 64;
const ID_MAX = 64;
const ITEM_MAX = 199; // boards.js validItem keeps strings with length < 200
const ITEM_CAP = 500; // boards.js caps a board's items at 500
const USER_MAX = 120;

class BoardsError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.name = 'BoardsError';
  }
}

function cleanString(value, max) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

// Mirrors boards.js migrate(): trim ids/names, drop invalid items, dedupe.
// Structural junk degrades gracefully — a board without an id is dropped,
// non-string items are filtered — so removed/invalid widgets never break the
// dashboard (issue #96 acceptance criterion).
function sanitizeConfig(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.boards)) {
    throw new BoardsError('INVALID_CONFIG', 'Board config must be an object with a boards array');
  }
  const seen = new Set();
  const boards = [];
  for (const entry of raw.boards) {
    if (boards.length >= MAX_BOARDS) break;
    if (!entry || typeof entry !== 'object') continue;
    // boards.js migrate(): id must be a non-empty string (untrimmed), capped
    // at 64; name trims to 64 with the id as fallback.
    const id = typeof entry.id === 'string' && entry.id ? entry.id.slice(0, ID_MAX) : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const nameRaw = typeof entry.name === 'string' ? entry.name.trim() : '';
    const name = nameRaw ? nameRaw.slice(0, NAME_MAX) : id;
    const items = [];
    const itemSeen = new Set();
    if (Array.isArray(entry.items)) {
      for (const it of entry.items) {
        if (items.length >= ITEM_CAP) break;
        // validItem: string, non-empty, under 200 chars — numbers/null junk
        // degrades away instead of being coerced into ids.
        if (typeof it !== 'string' || !it || it.length > ITEM_MAX) continue;
        if (!itemSeen.has(it)) {
          itemSeen.add(it);
          items.push(it);
        }
      }
    }
    boards.push({ id, name, items });
  }
  let active = cleanString(raw.active, ID_MAX);
  if (!boards.some((b) => b.id === active)) {
    active = boards.length ? boards[0].id : '';
  }
  return { version: 1, active, boards };
}

function createBoardsStore({ db }) {
  const upsert = db.prepare(
    'INSERT INTO user_boards (user, config, shared, updated_at) VALUES (?, ?, ?, ?) ' +
    'ON CONFLICT(user) DO UPDATE SET config = excluded.config, shared = excluded.shared, updated_at = excluded.updated_at'
  );
  const selectUser = db.prepare('SELECT config FROM user_boards WHERE user = ?');
  const selectShared = db.prepare(
    'SELECT config FROM user_boards WHERE shared = 1 ORDER BY updated_at DESC LIMIT 1'
  );
  const del = db.prepare('DELETE FROM user_boards WHERE user = ?');

  // A corrupted row must not break the dashboard: degrade to null (client
  // keeps its local layout) instead of throwing on read.
  function parseOrEmpty(configText) {
    try {
      return sanitizeConfig(JSON.parse(configText));
    } catch {
      return null;
    }
  }

  return {
    MAX_CONFIG_BYTES,
    MAX_BOARDS,
    get(user) {
      const key = cleanString(user, USER_MAX);
      if (!key) throw new BoardsError('INVALID_USER', 'Board owner is required');
      const own = selectUser.get(key);
      if (own) return parseOrEmpty(own.config);
      const shared = selectShared.get();
      return shared ? parseOrEmpty(shared.config) : null;
    },
    save(user, rawConfig, { shared = false } = {}) {
      const key = cleanString(user, USER_MAX);
      if (!key) throw new BoardsError('INVALID_USER', 'Board owner is required');
      const json = JSON.stringify(rawConfig == null ? {} : rawConfig);
      if (Buffer.byteLength(json, 'utf8') > MAX_CONFIG_BYTES) {
        throw new BoardsError('TOO_LARGE', `Board config exceeds ${MAX_CONFIG_BYTES} bytes`);
      }
      const config = sanitizeConfig(rawConfig);
      upsert.run(key, JSON.stringify(config), shared ? 1 : 0, new Date().toISOString());
      return config;
    },
    remove(user) {
      del.run(cleanString(user, USER_MAX));
    }
  };
}

module.exports = {
  createBoardsStore,
  BoardsError,
  sanitizeConfig,
  MAX_CONFIG_BYTES,
  MAX_BOARDS
};
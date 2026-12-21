'use strict';

// Issue #81: fail-fast env parsing helpers for server/index.js. Pure
// functions so tests can assert validation without booting the monitor.

// Parse an integer env var. Undefined/blank falls back to `fallback`;
// anything else must be a finite integer inside [min, max] (bounds optional)
// or startup fails with a message naming the variable and the rule.
function parseEnvInteger(name, raw, options = {}) {
  const { min, max, fallback } = options;
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const text = String(raw).trim();
  const value = Number(text);
  if (!Number.isInteger(value)) {
    throw new Error(name + ' must be an integer (got "' + text + '")');
  }
  if (min !== undefined && value < min) {
    throw new Error(name + ' must be at least ' + min + ' (got ' + value + ')');
  }
  if (max !== undefined && value > max) {
    throw new Error(name + ' must be at most ' + max + ' (got ' + value + ')');
  }
  return value;
}

// Parse a string env var: trimmed; undefined/blank falls back to `fallback`.
function parseEnvString(name, raw, options = {}) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return options.fallback;
  return String(raw).trim();
}

module.exports = { parseEnvInteger, parseEnvString };
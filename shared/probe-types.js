'use strict';

// Issue #81: ONE canonical probe-type normalization shared by services.js,
// probe.js and store.js. Callers keep their own error/null contract through
// the wrappers below instead of re-implementing the rules:
//   - services.validateServices -> strict (throws with the service id)
//   - probe.probe                -> lenient (null for unsupported values)
//   - store rows                 -> DEFAULT_PROBE_TYPE for legacy null rows

const PROBE_TYPES = Object.freeze(['http', 'tcp', 'dns']);
const DEFAULT_PROBE_TYPE = 'http';

// Canonical normalize: missing/blank stays backward compatible with legacy
// HTTP configs; anything else is trimmed, lowercased and validated. Throws
// on unsupported values — callers wrap this to keep their own contract.
function normalizeProbeType(raw) {
  if (raw === undefined || raw === null) return DEFAULT_PROBE_TYPE;
  const value = String(raw).trim().toLowerCase();
  if (value === '') return DEFAULT_PROBE_TYPE;
  if (!PROBE_TYPES.includes(value)) {
    throw new Error('Unsupported probe type: ' + value);
  }
  return value;
}

// Lenient wrapper: null when a value is present but unsupported.
function normalizeProbeTypeOrNull(raw) {
  try {
    return normalizeProbeType(raw);
  } catch {
    return null;
  }
}

module.exports = { PROBE_TYPES, DEFAULT_PROBE_TYPE, normalizeProbeType, normalizeProbeTypeOrNull };
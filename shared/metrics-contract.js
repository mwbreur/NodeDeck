'use strict';

// Issue #81: ONE contract for the six host metrics, shared by agent and
// server. The browser panel (metrics-panel.js) is a classic <script> and
// cannot import this module; tests/metrics-contract.test.js asserts its
// local list matches this contract exactly so drift cannot go silent.

const METRICS = Object.freeze([
  Object.freeze({ name: 'cpu_load', unit: 'ratio', elevated: false }),
  Object.freeze({ name: 'memory', unit: 'bytes', elevated: false }),
  Object.freeze({ name: 'filesystem', unit: 'bytes', elevated: false }),
  Object.freeze({ name: 'network', unit: 'bytes-per-s', elevated: false }),
  Object.freeze({ name: 'uptime', unit: 'seconds', elevated: false }),
  Object.freeze({ name: 'temperature', unit: 'celsius', elevated: true })
]);

const METRIC_NAMES = Object.freeze(METRICS.map((metric) => metric.name));
const UNIT_BY_NAME = Object.freeze(Object.fromEntries(METRICS.map((metric) => [metric.name, metric.unit])));

// Display labels used by the metrics panel; kept here so the contract test
// can compare the browser's list against the canonical one.
const METRIC_LABELS = Object.freeze({
  cpu_load: 'CPU load',
  memory: 'Memory',
  filesystem: 'Filesystem',
  network: 'Network',
  uptime: 'Uptime',
  temperature: 'Temperature'
});

module.exports = { METRICS, METRIC_NAMES, UNIT_BY_NAME, METRIC_LABELS };
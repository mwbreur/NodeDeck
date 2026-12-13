'use strict';

// Issue #52: a read-only tool registry for the assistant. Every tool is a pure
// projection over injected dependencies: nothing here mutates state, opens
// sockets, or shells out. All external strings (service names, banners, logs)
// are treated as untrusted DATA and are surfaced verbatim, never interpreted.

const ROLE_RANK = Object.freeze({ viewer: 0, operator: 1, admin: 2 });

const TOOL_OUTPUT_BYTE_CAP = 16 * 1024;
const TRUNCATION_MARKER = '[truncated]';
const MAX_LIST_SERVICES = 200;
const MAX_LIMIT = 50;
const DEFAULT_LIMIT = 20;
const MAX_ARG_STRING_LENGTH = 128;
const MAX_VALIDATE_SERVICES = 50;
const MAX_VERSION_LENGTH = 64;
const FORBIDDEN_KEYS = Object.freeze(['__proto__', 'constructor', 'prototype']);

class AssistantToolError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'AssistantToolError';
    this.code = code;
  }
}

function invalidArgument(detail) {
  return new AssistantToolError('INVALID_ARGUMENT', detail);
}

function toolNotAllowed(detail) {
  return new AssistantToolError('TOOL_NOT_ALLOWED', detail);
}

function assertPlainObject(value, label) {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw invalidArgument(`${label} must be an object`);
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw invalidArgument(`${label} must be a plain object`);
  }
  return value;
}

// Reject prototype-pollution keys anywhere in the argument tree (bounded depth).
function scanForForbiddenKeys(value, depth) {
  if (depth > 3 || value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) scanForForbiddenKeys(item, depth + 1);
    return;
  }
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.includes(key)) {
      throw invalidArgument(`argument key "${key}" is not allowed`);
    }
    const child = value[key];
    if (typeof child === 'string' && child.length > MAX_ARG_STRING_LENGTH) {
      throw invalidArgument(`string argument exceeds ${MAX_ARG_STRING_LENGTH} characters`);
    }
    if (child !== null && typeof child === 'object') scanForForbiddenKeys(child, depth + 1);
  }
}

function parseOptionalLimit(value) {
  if (value === undefined) return DEFAULT_LIMIT;
  if (!Number.isInteger(value) || value < 1 || value > MAX_LIMIT) {
    throw invalidArgument(`limit must be an integer between 1 and ${MAX_LIMIT}`);
  }
  return value;
}

function parseOptionalServiceId(value) {
  if (value === undefined) return null;
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ARG_STRING_LENGTH) {
    throw invalidArgument(`serviceId must be a string of at most ${MAX_ARG_STRING_LENGTH} characters`);
  }
  return value;
}

function finiteNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function normalizeSample(serviceId, source) {
  const src = source !== null && typeof source === 'object' ? source : {};
  return {
    serviceId: typeof serviceId === 'string' ? serviceId : null,
    checkedAt: typeof src.checkedAt === 'string' ? src.checkedAt : null,
    status: typeof src.status === 'string' ? src.status : null,
    latencyMs: finiteNumber(src.latencyMs)
  };
}

function sampleEntries(raw) {
  const out = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (item !== null && typeof item === 'object') {
        const id = typeof item.serviceId === 'string' ? item.serviceId
          : typeof item.id === 'string' ? item.id : null;
        out.push(normalizeSample(id, item));
      }
    }
  } else if (raw !== null && typeof raw === 'object') {
    for (const key of Object.keys(raw).sort()) out.push(normalizeSample(key, raw[key]));
  }
  return out;
}

function capOutput(value) {
  const json = JSON.stringify(value === undefined ? null : value);
  if (Buffer.byteLength(json, 'utf8') <= TOOL_OUTPUT_BYTE_CAP) return value;
  const budget = TOOL_OUTPUT_BYTE_CAP - TRUNCATION_MARKER.length - 1;
  return { truncated: true, marker: TRUNCATION_MARKER, preview: json.slice(0, budget) };
}

const TOOLS = [
  {
    name: 'list_services',
    description: 'List configured services (id, name, url, intervalMs, tags), capped at 200 entries.',
    role: 'viewer',
    allowedArgs: [],
    run(deps) {
      const services = deps.getServices();
      const rows = Array.isArray(services) ? services : [];
      const capped = rows.slice(0, MAX_LIST_SERVICES).map((service) => {
        const src = service !== null && typeof service === 'object' ? service : {};
        return {
          id: typeof src.id === 'string' ? src.id : null,
          name: typeof src.name === 'string' ? src.name : null,
          url: typeof src.url === 'string' ? src.url : null,
          intervalMs: finiteNumber(src.intervalMs),
          tags: Array.isArray(src.tags) ? src.tags : []
        };
      });
      return { services: capped, total: rows.length, capped: rows.length > MAX_LIST_SERVICES };
    }
  },
  {
    name: 'recent_samples',
    description: 'Most recent probe samples (checkedAt, status, latencyMs), optionally filtered by serviceId.',
    role: 'viewer',
    allowedArgs: ['serviceId', 'limit'],
    run(deps, args) {
      const serviceId = parseOptionalServiceId(args.serviceId);
      const limit = parseOptionalLimit(args.limit);
      let entries = sampleEntries(deps.getLatestSamples());
      if (serviceId !== null) entries = entries.filter((entry) => entry.serviceId === serviceId);
      return { samples: entries.slice(0, limit), limit };
    }
  },
  {
    name: 'recent_incidents',
    description: 'Recent incident records, newest first.',
    role: 'viewer',
    allowedArgs: ['limit'],
    run(deps, args) {
      const limit = parseOptionalLimit(args.limit);
      const incidents = deps.getRecentIncidents(limit);
      const rows = Array.isArray(incidents) ? incidents : [];
      return { incidents: rows.slice(0, limit), limit };
    }
  },
  {
    name: 'scheduler_status',
    description: 'Scheduler readiness counters as plain numbers.',
    role: 'viewer',
    allowedArgs: [],
    run(deps) {
      const metrics = deps.getSchedulingMetrics();
      const src = metrics !== null && typeof metrics === 'object' ? metrics : {};
      return {
        ready: Boolean(src.ready),
        cycles: finiteNumber(src.cycles),
        inFlight: finiteNumber(src.inFlight),
        failures: finiteNumber(src.failures),
        postCycleFailures: finiteNumber(src.postCycleFailures)
      };
    }
  },
  {
    name: 'agent_status',
    description: 'Reachability and version of the local probe agent, bounded fields only.',
    role: 'viewer',
    allowedArgs: [],
    run(deps) {
      const status = deps.getAgentStatus();
      const src = status !== null && typeof status === 'object' ? status : {};
      return {
        reachable: Boolean(src.reachable),
        version: typeof src.version === 'string' ? src.version.slice(0, MAX_VERSION_LENGTH) : null
      };
    }
  },
  {
    name: 'validate_config',
    description: 'Validate a candidate service list through the injected validator. Read-only; never mutates.',
    role: 'operator',
    allowedArgs: ['services'],
    run(deps, args) {
      const services = args.services;
      if (!Array.isArray(services)) {
        throw invalidArgument('services must be an array');
      }
      if (services.length > MAX_VALIDATE_SERVICES) {
        throw invalidArgument(`services must contain at most ${MAX_VALIDATE_SERVICES} entries`);
      }
      const findings = deps.validateServiceConfig(services);
      return { findings: findings === undefined ? [] : findings, count: services.length };
    }
  },
  {
    name: 'run_selftest',
    description: 'Run the deterministic read-only self-test. Requires explicit diagnostic approval.',
    role: 'admin',
    allowedArgs: [],
    run(deps) {
      const report = deps.runSelfTest();
      return report === undefined ? null : report;
    }
  }
];

function createAssistantTools(deps = {}) {
  const resolved = {
    getServices: typeof deps.getServices === 'function' ? deps.getServices : () => [],
    getLatestSamples: typeof deps.getLatestSamples === 'function' ? deps.getLatestSamples : () => ({}),
    getSchedulingMetrics: typeof deps.getSchedulingMetrics === 'function' ? deps.getSchedulingMetrics : () => ({}),
    getRecentIncidents: typeof deps.getRecentIncidents === 'function' ? deps.getRecentIncidents : () => [],
    getAgentStatus: typeof deps.getAgentStatus === 'function' ? deps.getAgentStatus : () => ({}),
    validateServiceConfig: typeof deps.validateServiceConfig === 'function' ? deps.validateServiceConfig : () => [],
    runSelfTest: typeof deps.runSelfTest === 'function' ? deps.runSelfTest : () => ({})
  };

  function registry() {
    return TOOLS.map((tool) => ({ name: tool.name, description: tool.description, role: tool.role }));
  }

  function run(name, args, ctx = {}) {
    if (typeof name !== 'string') throw toolNotAllowed('tool name must be a string');
    const tool = TOOLS.find((candidate) => candidate.name === name);
    if (!tool) throw toolNotAllowed(`unknown tool "${name}"`);

    const context = assertPlainObject(ctx, 'context');
    const roleRank = ROLE_RANK[context.role];
    const toolRank = ROLE_RANK[tool.role];
    if (roleRank === undefined || roleRank < toolRank) {
      throw toolNotAllowed(`role "${String(context.role)}" may not run "${tool.name}"`);
    }

    if (tool.name === 'run_selftest' && context.approvedDiagnostics !== true) {
      throw new AssistantToolError('CONFIRMATION_REQUIRED',
        'run_selftest requires ctx.approvedDiagnostics === true');
    }

    const validated = assertPlainObject(args, 'args');
    scanForForbiddenKeys(validated, 0);
    const supplied = Object.keys(validated);
    for (const key of supplied) {
      if (!tool.allowedArgs.includes(key)) {
        throw invalidArgument(`unexpected argument "${key}" for tool "${tool.name}"`);
      }
    }

    return capOutput(tool.run(resolved, validated));
  }

  return { registry, run };
}

module.exports = { createAssistantTools, AssistantToolError };
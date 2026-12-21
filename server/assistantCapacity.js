'use strict';

// Issue #52: deterministic capacity profiling, model assignment and model
// probing for the Network Intelligence Assistant.
//
// Profiling, sizing and assignment are pure application code — no LLM involved,
// so the capacity report works with the assistant disabled, matching the issue
// requirement that NodeDeck operates normally without any model runtime. Only
// the optional probe step contacts a configured Ollama endpoint; every outbound
// request is bounded (timeout, response-size cap) and every failure becomes a
// typed verdict instead of an exception.
//
// All I/O goes through injectable implementations (exec, file reads, directory
// listing, OS stats, fetch), so tests never touch real hardware and the CLI
// (scripts/assistant-capacity.js) can run the same logic live.

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const nodeOs = require('node:os');
const { parseToolRequests } = require('./assistantAgent');

const GB = 1000 * 1000 * 1000; // decimal GB, like Ollama model sizes
const MIB = 1024 * 1024; // binary MiB, like nvidia-smi output
const RUNTIME_OVERHEAD_BYTES = Math.round(0.5 * GB);
const CONTEXT_STEPS = [8192, 4096, 2048];
const CONTEXT_PENALTY = { 8192: 0, 4096: 25, 2048: 50 };
const DISCIPLINE_WEIGHT = { high: 3, medium: 2, low: 1 };
const GPU_BONUS = 5;
const MAX_PROBE_MODELS = 4;
const PROBE_TIMEOUT_MS = 30000;
const EXEC_TIMEOUT_MS = 5000;
const MAX_TAGS_BYTES = 256 * 1024;
const MAX_PROBE_BYTES = 1024 * 1024;
// cgroup v1 writes "no limit" as this sentinel value.
const UNLIMITED_CGROUP = 9223372036854771712;

// Q4_K_M weight sizes and fp16 KV-cache estimates per 1K context tokens
// (GQA models). Deliberate approximations: the report treats them as sizing
// guidance, not exact measurements. "discipline" grades how reliably a model
// emits the agent's JSON tool protocol — the deciding factor for this feature.
const MODEL_CATALOG = Object.freeze([
  { name: 'llama3.2:3b', paramsB: 3, weightBytes: Math.round(2.0 * GB), kvBytesPerK: 0.05 * GB, discipline: 'medium' },
  { name: 'qwen3:4b', paramsB: 4, weightBytes: Math.round(2.6 * GB), kvBytesPerK: 0.06 * GB, discipline: 'high' },
  { name: 'gemma3:4b', paramsB: 4, weightBytes: Math.round(2.5 * GB), kvBytesPerK: 0.06 * GB, discipline: 'medium' },
  { name: 'phi4-mini:3.8b', paramsB: 3.8, weightBytes: Math.round(2.5 * GB), kvBytesPerK: 0.05 * GB, discipline: 'medium' },
  { name: 'mistral:7b', paramsB: 7, weightBytes: Math.round(4.4 * GB), kvBytesPerK: 0.12 * GB, discipline: 'high' },
  { name: 'qwen2.5-coder:7b', paramsB: 7, weightBytes: Math.round(4.7 * GB), kvBytesPerK: 0.12 * GB, discipline: 'high' },
  { name: 'llama3.1:8b', paramsB: 8, weightBytes: Math.round(4.9 * GB), kvBytesPerK: 0.13 * GB, discipline: 'high' },
  { name: 'qwen3:8b', paramsB: 8, weightBytes: Math.round(5.2 * GB), kvBytesPerK: 0.15 * GB, discipline: 'high' },
  { name: 'gemma3:12b', paramsB: 12, weightBytes: Math.round(8.1 * GB), kvBytesPerK: 0.17 * GB, discipline: 'medium' },
  { name: 'qwen3:14b', paramsB: 14, weightBytes: Math.round(9.0 * GB), kvBytesPerK: 0.19 * GB, discipline: 'high' },
  { name: 'phi4:14b', paramsB: 14, weightBytes: Math.round(9.1 * GB), kvBytesPerK: 0.18 * GB, discipline: 'medium' },
  // MoE entry: sized by ACTIVE params (2.5B drive speed and score); the 15B total
  // params give the quality. weightBytes/kvBytesPerK measured live on .15
  // (llama-server CPU, 4K ctx): 7806 MiB resident tensors + 112 MiB KV buffer.
  // discipline 'low' from the 2026-12-14 bench: thinking-mode output broke the
  // tool protocol and probe latency (42-47 s) exceeds the 30 s provider timeout.
  { name: 'minicpm5-15b-a2.5b', paramsB: 2.5, weightBytes: Math.round(7.6 * GB), kvBytesPerK: 0.03 * GB, discipline: 'low', moe: true }
]);

function modelTotalBytes(entry, contextTokens) {
  return entry.weightBytes + Math.round(entry.kvBytesPerK * (contextTokens / 1000)) + RUNTIME_OVERHEAD_BYTES;
}

function fmtGiB(bytes) {
  return (bytes / GB).toFixed(1) + ' GB';
}

// --- injectable defaults ----------------------------------------------------

function defaultExec(file, args, opts) {
  return new Promise((resolve, reject) => {
    execFile(file, args, {
      timeout: (opts && opts.timeout) || EXEC_TIMEOUT_MS,
      maxBuffer: MAX_TAGS_BYTES
    }, (error, stdout) => {
      if (error) reject(error);
      else resolve({ stdout: String(stdout) });
    });
  });
}

function defaultReadText(path) {
  try {
    return fs.readFileSync(path, 'utf8');
  } catch {
    return null; // ENOENT and friends: the probe just did not find the file
  }
}

function defaultListDir(path) {
  try {
    return fs.readdirSync(path);
  } catch {
    return [];
  }
}

function parseNvidiaCsv(stdout) {
  const gpus = [];
  for (const line of String(stdout).split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(',');
    if (parts.length < 3) continue;
    const name = parts[0].trim();
    const totalMiB = Number(parts[1]);
    const usedMiB = Number(parts[2]);
    if (!name || !Number.isFinite(totalMiB) || !Number.isFinite(usedMiB)) continue;
    gpus.push({
      vendor: 'nvidia',
      name,
      source: 'nvidia-smi',
      totalBytes: totalMiB * MIB,
      usedBytes: usedMiB * MIB,
      freeBytes: Math.max(0, totalMiB - usedMiB) * MIB
    });
  }
  gpus.sort((a, b) => b.totalBytes - a.totalBytes);
  return gpus[0] || null;
}

function parseSysfsVram(readTextImpl, listDirImpl) {
  // AMD / generic GPUs expose VRAM totals under /sys/class/drm/card*/device/.
  const cards = listDirImpl('/sys/class/drm').filter((entry) => /^card\d+$/.test(entry));
  let best = null;
  for (const card of cards) {
    const base = '/sys/class/drm/' + card + '/device/';
    const totalText = readTextImpl(base + 'mem_info_vram_total');
    const usedText = readTextImpl(base + 'mem_info_vram_used');
    if (totalText === null || usedText === null) continue;
    const total = Number(totalText.trim());
    const used = Number(usedText.trim());
    if (!Number.isFinite(total) || !Number.isFinite(used) || total <= 0) continue;
    const candidate = {
      vendor: 'generic',
      name: 'drm ' + card,
      source: 'sysfs',
      totalBytes: total,
      usedBytes: used,
      freeBytes: Math.max(0, total - used)
    };
    if (!best || candidate.totalBytes > best.totalBytes) best = candidate;
  }
  return best;
}

function detectGpu(execImpl, readTextImpl, listDirImpl) {
  // NVIDIA first (nvidia-smi CSV), then sysfs fallback for AMD/other cards.
  // Anything that fails simply yields no GPU — never an exception.
  return execImpl('nvidia-smi', ['--query-gpu=name,memory.total,memory.used', '--format=csv,noheader,nounits'], { timeout: EXEC_TIMEOUT_MS })
    .then((result) => parseNvidiaCsv(result.stdout))
    .catch(() => parseSysfsVram(readTextImpl, listDirImpl));
}

function containerMemoryLimit(readTextImpl) {
  const v2 = readTextImpl('/sys/fs/cgroup/memory.max');
  if (v2 !== null) {
    const value = v2.trim();
    if (value === 'max') return null;
    const bytes = Number(value);
    return Number.isFinite(bytes) && bytes > 0 && bytes < UNLIMITED_CGROUP ? bytes : null;
  }
  const v1 = readTextImpl('/sys/fs/cgroup/memory/memory.limit_in_bytes');
  if (v1 !== null) {
    const bytes = Number(v1.trim());
    return Number.isFinite(bytes) && bytes > 0 && bytes < UNLIMITED_CGROUP ? bytes : null;
  }
  return null;
}

function detectContainer(readTextImpl) {
  const evidence = [];
  if (readTextImpl('/.dockerenv') !== null) evidence.push('/.dockerenv');
  const cgroup = readTextImpl('/proc/1/cgroup');
  if (cgroup !== null && /docker|kubepods|containerd/.test(cgroup)) evidence.push('/proc/1/cgroup');
  return { inDocker: evidence.length > 0, evidence };
}

// --- bounded HTTP helpers (probe path only) ----------------------------------

async function readBoundedText(res, capBytes) {
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > capBytes) {
    throw new Error('Provider response exceeds ' + capBytes + ' bytes.');
  }
  return text;
}

const PROBE_SYSTEM_PROMPT = 'You are a terse tool caller. Reply with exactly one fenced block tagged '
  + '"nodedeck-tool" containing a single JSON object {"tool": "...", "args": {...}}. No prose.';
const PROBE_USER_PROMPT = 'List the configured services.';

// --- factory -----------------------------------------------------------------

function createAssistantCapacity(options = {}) {
  const execImpl = options.execImpl || defaultExec;
  const readTextImpl = options.readTextImpl || defaultReadText;
  const listDirImpl = options.listDirImpl || defaultListDir;
  const osImpl = options.osImpl || {
    cpus: () => nodeOs.cpus(),
    totalmem: () => nodeOs.totalmem(),
    freemem: () => nodeOs.freemem()
  };
  const fetchImpl = options.fetchImpl || globalThis.fetch;

  function profileSystem() {
    const cpus = osImpl.cpus();
    const cpu = {
      cores: Array.isArray(cpus) ? cpus.length : 0,
      model: cpus && cpus.length > 0 ? String(cpus[0].model || '').trim() : 'unknown'
    };
    const totalBytes = osImpl.totalmem();
    const availableBytes = osImpl.freemem();
    const limitBytes = containerMemoryLimit(readTextImpl);
    const ram = { totalBytes, availableBytes, limitBytes };
    const container = detectContainer(readTextImpl);
    const memoryBudgetBytes = Math.min(totalBytes, limitBytes === null ? Infinity : limitBytes, Math.max(availableBytes, 0));
    return { cpu, ram, gpu: null, container, memoryBudgetBytes };
  }

  // GPU detection is async (exec); resolve it and merge into the profile.
  async function profileSystemAsync() {
    const profile = profileSystem();
    profile.gpu = await detectGpu(execImpl, readTextImpl, listDirImpl).catch(() => null);
    return profile;
  }

  async function checkOllama(baseUrl) {
    if (!baseUrl || typeof baseUrl !== 'string') {
      return { configured: false, reachable: false, models: [], error: null };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
    try {
      const res = await fetchImpl(baseUrl.replace(/\/+$/, '') + '/api/tags', {
        method: 'GET',
        signal: controller.signal
      });
      const text = await readBoundedText(res, MAX_TAGS_BYTES);
      const payload = JSON.parse(text);
      const models = Array.isArray(payload.models)
        ? payload.models
            .map((entry) => ({ name: typeof entry.name === 'string' ? entry.name : '', sizeBytes: Number(entry.size) || 0 }))
            .filter((entry) => entry.name.length > 0)
        : [];
      return { configured: true, reachable: true, models, error: null };
    } catch (error) {
      return {
        configured: true,
        reachable: false,
        models: [],
        error: error instanceof Error ? error.message : String(error)
      };
    } finally {
      clearTimeout(timer);
    }
  }

  // Probe an OpenAI-compatible endpoint: GET {baseUrl}/models with the bearer
  // key when present. A 401/403 is a typed auth_required verdict — the endpoint
  // IS reachable, it just needs the key. Hosted models report sizeBytes 0: remote
  // weights are not local, so sizing stays informational.
  async function checkOpenAi(baseUrl, apiKey = null) {
    if (!baseUrl || typeof baseUrl !== 'string') {
      return { configured: false, reachable: false, models: [], error: null, status: null };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
    const headers = {};
    if (typeof apiKey === 'string' && apiKey.length > 0) {
      headers.Authorization = 'Bearer ' + apiKey;
    }
    try {
      const res = await fetchImpl(baseUrl.replace(/\/+$/, '') + '/models', {
        method: 'GET',
        headers,
        signal: controller.signal
      });
      if (res.status === 401 || res.status === 403) {
        return {
          configured: true,
          reachable: true,
          models: [],
          error: 'endpoint requires an API key (HTTP ' + res.status + ')',
          status: 'auth_required'
        };
      }
      if (!res.ok) {
        return { configured: true, reachable: true, models: [], error: 'HTTP ' + res.status, status: 'provider_error' };
      }
      const text = await readBoundedText(res, MAX_TAGS_BYTES);
      const payload = JSON.parse(text);
      const models = Array.isArray(payload.data)
        ? payload.data
            .map((entry) => ({ name: typeof entry.id === 'string' ? entry.id : '', sizeBytes: 0 }))
            .filter((entry) => entry.name.length > 0)
        : [];
      return { configured: true, reachable: true, models, error: null, status: 'ok' };
    } catch (error) {
      return {
        configured: true,
        reachable: false,
        models: [],
        error: error instanceof Error ? error.message : String(error),
        status: 'unreachable'
      };
    } finally {
      clearTimeout(timer);
    }
  }

  // Budgets the assignment can run against: free VRAM when a GPU is present,
  // plus the memory budget (RAM, capped by any container limit).
  function budgetsFor(profile) {
    const budgets = [];
    if (profile.gpu && profile.gpu.freeBytes > 0) {
      budgets.push({ device: 'gpu', bytes: profile.gpu.freeBytes });
    }
    budgets.push({ device: 'cpu', bytes: profile.memoryBudgetBytes });
    return budgets;
  }

  function evaluateEntry(entry, budgets, steps) {
    let best = null;
    for (const budget of budgets) {
      for (const context of steps) {
        const total = modelTotalBytes(entry, context);
        if (total > budget.bytes) continue;
        const score = DISCIPLINE_WEIGHT[entry.discipline] * 100
          + entry.paramsB * 10
          - CONTEXT_PENALTY[context]
          + (budget.device === 'gpu' ? GPU_BONUS : 0);
        if (!best || score > best.score || (score === best.score && total < best.totalBytes)) {
          best = {
            name: entry.name,
            paramsB: entry.paramsB,
            discipline: entry.discipline,
            weightBytes: entry.weightBytes,
            context,
            device: budget.device,
            totalBytes: total,
            score
          };
        }
        break; // largest fitting context for this budget; smaller ones are worse
      }
      // A model that fits on CPU can still be preferred over a cut-down GPU fit.
    }
    return best;
  }

  function classifyTier(profile) {
    if (profile.gpu) {
      const gib = profile.gpu.totalBytes / GB;
      if (gib >= 11) return 'gpu-12gb-class';
      if (gib >= 7) return 'gpu-8gb-class';
      if (gib >= 5.5) return 'gpu-6gb-class';
      return 'gpu-small';
    }
    if (profile.memoryBudgetBytes >= 8 * GB) return 'cpu-comfortable';
    if (profile.memoryBudgetBytes >= 4 * GB) return 'cpu-minimal';
    return 'cpu-tight';
  }

  function assignModel(profile, options = {}) {
    const catalog = options.catalog || MODEL_CATALOG;
    const ceiling = Number.isFinite(options.contextCeiling) && options.contextCeiling > 0
      ? options.contextCeiling : 8192;
    const steps = CONTEXT_STEPS.filter((step) => step <= ceiling);
    const budgets = budgetsFor(profile);
    const candidates = [];
    for (let index = 0; index < catalog.length; index += 1) {
      const best = evaluateEntry(catalog[index], budgets, steps);
      const scored = best
        ? { ...best, catalogIndex: index }
        : null;
      if (scored) candidates.push(scored);
    }
    candidates.sort((a, b) => (b.score - a.score) || (a.totalBytes - b.totalBytes) || (a.catalogIndex - b.catalogIndex));
    const recommended = candidates[0] || null;
    const alternatives = candidates.slice(1, 4).map((candidate) => ({
      name: candidate.name, context: candidate.context, device: candidate.device, totalBytes: candidate.totalBytes
    }));

    let maxToolCalls = 8;
    if (recommended) {
      if (recommended.device === 'cpu' && recommended.paramsB >= 7) maxToolCalls = 4;
      if (profile.memoryBudgetBytes < 3.5 * GB) maxToolCalls = Math.min(maxToolCalls, 3);
    }

    const notes = [];
    if (profile.gpu && profile.gpu.usedBytes > MIB && recommended && recommended.device === 'cpu') {
      notes.push('GPU present but ' + fmtGiB(profile.gpu.usedBytes)
        + ' of VRAM is occupied by other workloads; the assistant would run on CPU.');
    }
    if (!recommended) {
      notes.push('No catalog model fits the available memory at any supported context size.');
    }
    if (steps.length === 0) {
      notes.push('OLLAMA_CONTEXT_LENGTH (' + ceiling + ') is below the smallest supported '
        + 'context (2048); raise it to run any catalog model.');
    }
    if (recommended && recommended.context < 8192) {
      if (recommended.context < ceiling) {
        notes.push('Context reduced to ' + recommended.context
          + '; free memory or raise OLLAMA_CONTEXT_LENGTH above ' + ceiling + '.');
      } else if (ceiling < 8192) {
        notes.push('Context capped at ' + recommended.context + ' by OLLAMA_CONTEXT_LENGTH.');
      } else {
        notes.push('Context reduced to ' + recommended.context
          + '; free memory or raise OLLAMA_CONTEXT_LENGTH for 8192.');
      }
    }
    if (recommended && recommended.device === 'cpu') {
      notes.push('CPU-only run: keep maxToolCalls low and consider raising the provider timeout above 30 s.');
    }
    return { recommended, alternatives, tier: classifyTier(profile), maxToolCalls, notes, contextCeiling: ceiling };
  }

  async function probeModel(name, baseUrl) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
    const started = Date.now();
    try {
      const res = await fetchImpl(baseUrl.replace(/\/+$/, '') + '/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          model: name,
          messages: [
            { role: 'system', content: PROBE_SYSTEM_PROMPT },
            { role: 'user', content: PROBE_USER_PROMPT }
          ],
          stream: false,
          options: { num_ctx: 2048 }
        })
      });
      clearTimeout(timer);
      if (!res.ok) {
        return { verdict: 'provider-error', latencyMs: Date.now() - started, detail: 'HTTP status ' + res.status };
      }
      const text = await readBoundedText(res, MAX_PROBE_BYTES);
      const payload = JSON.parse(text);
      const content = payload && payload.message && typeof payload.message.content === 'string'
        ? payload.message.content : null;
      const latencyMs = Date.now() - started;
      if (content === null) {
        return { verdict: 'provider-error', latencyMs, detail: 'response missing message.content' };
      }
      const parsed = parseToolRequests(content);
      if (parsed.malformed || parsed.calls.length === 0) {
        return { verdict: 'malformed', latencyMs, detail: 'no valid nodedeck-tool call in response' };
      }
      const evalCount = Number(payload.eval_count) || 0;
      const evalDurationNs = Number(payload.eval_duration) || 0;
      const tokPerSec = evalCount > 0 && evalDurationNs > 0 ? evalCount / (evalDurationNs / 1e9) : null;
      return { verdict: 'ok', latencyMs, tokPerSec, tool: parsed.calls[0].tool };
    } catch (error) {
      clearTimeout(timer);
      const message = error instanceof Error ? error.message : String(error);
      const verdict = error && error.name === 'AbortError' || /abort|timeout|ETIMEDOUT/i.test(message)
        ? 'timeout' : 'error';
      return { verdict, latencyMs: Date.now() - started, detail: message };
    }
  }

  async function probeInstalledModels(options = {}) {
    const ollama = options.ollama;
    if (!ollama || !ollama.reachable) return [];
    const catalog = options.catalog || MODEL_CATALOG;
    const budgetBytes = Number(options.budgetBytes) || 0;
    const maxModels = Number.isInteger(options.maxModels) && options.maxModels > 0
      ? options.maxModels : MAX_PROBE_MODELS;
    const baseUrl = options.baseUrl;
    const installed = ollama.models;
    const known = installed.filter((entry) => catalog.some((item) => item.name === entry.name));
    const unknown = installed.filter((entry) => !catalog.some((item) => item.name === entry.name));
    const ordered = known.concat(unknown).slice(0, maxModels);
    const results = [];
    for (const entry of ordered) {
      const cat = catalog.find((item) => item.name === entry.name);
      if (cat && modelTotalBytes(cat, 2048) > budgetBytes) {
        results.push({ model: entry.name, verdict: 'not-fit', latencyMs: 0, detail: 'model needs more memory than available' });
        continue;
      }
      const probe = await probeModel(entry.name, baseUrl);
      results.push({ model: entry.name, ...probe });
    }
    return results;
  }

  function fitFor(entry, budgets, steps = CONTEXT_STEPS) {
    const best = evaluateEntry(entry, budgets, steps);
    return best ? { context: best.context, device: best.device } : null;
  }

  // Issue #81: the ONE capacity flow used by scripts/assistant-capacity.js and
  // the API capacity route, so every entry point produces the same report.
  // Options: { mode ('ollama'|'openai'), baseUrl, apiKey, contextCeiling }.
  async function buildCapacityReport(options = {}) {
    const mode = options.mode === 'openai' ? 'openai' : 'ollama';
    const contextCeiling = Number.isFinite(options.contextCeiling) && options.contextCeiling > 0
      ? options.contextCeiling : 8192;
    const profile = await profileSystemAsync();
    const assignment = assignModel(profile, { contextCeiling });
    let ollama = null;
    let openai = null;
    let probes = [];
    if (mode === 'openai') {
      openai = await checkOpenAi(options.baseUrl, options.apiKey);
    } else {
      ollama = await checkOllama(options.baseUrl);
      if (ollama && ollama.reachable) {
        const budgetBytes = profile.gpu && profile.gpu.freeBytes > 0
          ? profile.gpu.freeBytes
          : profile.memoryBudgetBytes;
        probes = await probeInstalledModels({ ollama, baseUrl: options.baseUrl, budgetBytes });
      }
    }
    const report = buildReport({ profile, assignment, mode, ollama, openai, probes });
    return { report, profile, assignment, ollama, openai, probes };
  }

  function buildReport(options = {}) {
    const profile = options.profile;
    const assignment = options.assignment;
    const ollama = options.ollama || { configured: false, reachable: false, models: [], error: null };
    const mode = options.mode === 'openai' ? 'openai' : 'ollama';
    const openai = options.openai || { configured: false, reachable: false, models: [], error: null, status: null };
    const probes = Array.isArray(options.probes) ? options.probes : [];
    const catalog = options.catalog || MODEL_CATALOG;
    if (!profile || !assignment) {
      throw new Error('buildReport requires profile and assignment');
    }
    const budgets = budgetsFor(profile);
    const notes = Array.isArray(assignment.notes) ? assignment.notes.slice() : [];
    const ceilingSteps = CONTEXT_STEPS.filter((step) => step <= (assignment.contextCeiling || 8192));
    const installedNames = new Set(ollama.reachable ? ollama.models.map((entry) => entry.name) : []);

    const findings = [];
    const add = (id, component, status, severity, summary, evidence) => {
      findings.push({ id, component, status, severity, summary, evidence: evidence || {} });
    };

    add('system.profile', 'system', 'pass', 'info',
      profile.cpu.cores + ' cores (' + profile.cpu.model + '), ' + fmtGiB(profile.ram.totalBytes) + ' RAM, '
      + fmtGiB(profile.ram.availableBytes) + ' available',
      { cores: profile.cpu.cores, ramTotalBytes: profile.ram.totalBytes, ramAvailableBytes: profile.ram.availableBytes });

    if (profile.gpu) {
      add('gpu.availability', 'gpu', 'pass', 'info',
        profile.gpu.name + ' — ' + fmtGiB(profile.gpu.totalBytes) + ' VRAM, '
        + fmtGiB(profile.gpu.freeBytes) + ' free (' + profile.gpu.vendor + ')',
        { vendor: profile.gpu.vendor, totalBytes: profile.gpu.totalBytes, usedBytes: profile.gpu.usedBytes });
    } else if (profile.container.inDocker) {
      add('gpu.availability', 'gpu', 'warning', 'high',
        'No GPU detected inside the container — the assistant would run CPU-only.',
        { containerEvidence: profile.container.evidence });
    } else {
      add('gpu.availability', 'gpu', 'warning', 'info',
        'No GPU detected — the assistant would run CPU-only.', {});
    }

    if (assignment.recommended) {
      const fullContext = Math.min(8192, assignment.contextCeiling || 8192);
      const headroomStatus = assignment.recommended.context >= fullContext ? 'pass' : 'warning';
      add('memory.headroom', 'memory', headroomStatus, headroomStatus === 'pass' ? 'info' : 'high',
        assignment.recommended.name + ' fits at ' + assignment.recommended.context
        + ' context on ' + assignment.recommended.device + ' (~' + fmtGiB(assignment.recommended.totalBytes) + ')',
        { recommendedBytes: assignment.recommended.totalBytes, context: assignment.recommended.context });
    } else {
      add('memory.headroom', 'memory', 'failure', 'high',
        'No catalog model fits the available memory.',
        { memoryBudgetBytes: profile.memoryBudgetBytes });
    }

    if (profile.container.inDocker) {
      add('container.runtime', 'container', profile.gpu ? 'pass' : 'warning', profile.gpu ? 'info' : 'high',
        'Running inside a container (' + profile.container.evidence.join(', ') + ')',
        { evidence: profile.container.evidence });
    }

    if (mode === 'openai') {
      if (!openai.configured) {
        add('provider.endpoint', 'assistant', 'info', 'info',
          'No OpenAI-compatible endpoint configured; hosted assistant mode is unavailable.', {});
      } else if (openai.reachable && openai.status === 'auth_required') {
        add('provider.auth', 'assistant', 'warning', 'high',
          'Provider endpoint reachable but requires an API key — store it in the credential vault.',
          { status: openai.status, error: openai.error });
      } else if (openai.reachable) {
        add('provider.reachability', 'assistant', 'pass', 'info',
          'Provider endpoint reachable, ' + openai.models.length + ' models listed',
          { models: openai.models.map((entry) => entry.name) });
      } else {
        add('provider.reachability', 'assistant', 'warning', 'high',
          'Provider endpoint configured but not reachable: ' + (openai.error || 'unknown error'),
          { error: openai.error });
      }
      notes.push('Hosted provider mode: inference runs on the provider hardware. The local tier and model sizing describe this NodeDeck host only and matter when you later switch to a local (Ollama) provider.');
    } else if (ollama.configured) {
      if (ollama.reachable) {
        add('ollama.reachability', 'ollama', 'pass', 'info',
          'Ollama reachable at the configured endpoint, ' + ollama.models.length + ' models installed',
          { models: ollama.models.map((entry) => entry.name) });
      } else {
        add('ollama.reachability', 'ollama', 'warning', 'high',
          'Ollama endpoint configured but not reachable: ' + (ollama.error || 'unknown error'),
          { error: ollama.error });
      }
    } else {
      add('ollama.reachability', 'ollama', 'info', 'info',
        'No Ollama endpoint configured; local assistant mode is unavailable.', {});
    }

    for (const probe of probes) {
      const status = probe.verdict === 'ok' ? 'pass' : (probe.verdict === 'not-fit' ? 'info' : 'warning');
      const severity = status === 'pass' ? 'info' : (probe.verdict === 'malformed' ? 'high' : 'info');
      add('probe.' + probe.model, 'assistant', status, severity,
        'Probe ' + probe.model + ': ' + probe.verdict
        + (probe.latencyMs ? ' in ' + probe.latencyMs + ' ms' : '')
        + (probe.tokPerSec ? ' at ' + probe.tokPerSec.toFixed(1) + ' tok/s' : ''),
        { verdict: probe.verdict, detail: probe.detail || null });
    }

    const modelOptions = catalog.map((entry) => ({
      name: entry.name,
      paramsB: entry.paramsB,
      installed: installedNames.has(entry.name),
      fits: fitFor(entry, budgets, ceilingSteps),
      recommended: assignment.recommended ? assignment.recommended.name === entry.name : false
    }));

    const missing = [];
    const improvements = [];
    if (mode === 'openai') {
      if (!openai.configured) {
        missing.push('No OpenAI-compatible endpoint configured — hosted mode needs a baseUrl.');
        improvements.push('Configure mode=openai with a versioned baseUrl (e.g. https://api.openai.com/v1) and an API key in the credential vault.');
      } else if (openai.status === 'auth_required') {
        improvements.push('Store the provider API key in the credential vault (assistant-api-key).');
      } else if (!openai.reachable) {
        missing.push('The provider endpoint is not reachable — hosted mode cannot run.');
        improvements.push('Check the provider baseUrl and network reachability.');
      }
    } else {
      missing.push('No Ollama endpoint configured — the built-in local mode needs a baseUrl.');
      improvements.push('Install Ollama (or configure a custom OpenAI-compatible endpoint) to enable local mode.');
    }
    if (ollama.configured && !ollama.reachable) {
      missing.push('Ollama is not reachable — local assistant mode cannot run.');
      improvements.push('Start Ollama, or check the baseUrl in the assistant settings.');
    }
    if (!profile.gpu) {
      missing.push('No GPU detected — inference will be CPU-only.');
    }
    if (profile.container.inDocker && !profile.gpu) {
      missing.push('The container has no GPU passthrough.');
      improvements.push('Run the container with GPU access (--gpus all plus the NVIDIA Container Toolkit), or accept CPU-only inference.');
    }
    if (!assignment.recommended) {
      missing.push('No catalog model fits the available memory.');
      improvements.push('Add RAM/GPU, or free memory used by other workloads.');
    } else if (!installedNames.has(assignment.recommended.name)) {
      improvements.push('Pull the recommended model: ollama pull ' + assignment.recommended.name
        + ' (~' + fmtGiB(assignment.recommended.weightBytes) + ' at Q4_K_M).');
    }
    if (assignment.recommended && assignment.recommended.context < 8192) {
      improvements.push('Free memory or set OLLAMA_CONTEXT_LENGTH=8192 for full 8K context.');
    }
    if (profile.gpu && profile.gpu.usedBytes > MIB && assignment.recommended && assignment.recommended.device === 'cpu') {
      improvements.push('Free GPU memory (' + fmtGiB(profile.gpu.usedBytes) + ' occupied) to run '
        + assignment.recommended.name + ' on the GPU.');
    }
    if (assignment.recommended && assignment.recommended.device === 'cpu' && assignment.recommended.paramsB >= 7) {
      improvements.push('CPU inference of a 7B+ model may exceed the 30 s provider timeout — raise timeoutMs or use a smaller model.');
    }

    return {
      mode,
      recommendation: assignment.recommended,
      tier: assignment.tier,
      maxToolCalls: assignment.maxToolCalls,
      notes,
      findings,
      options: modelOptions,
      missing,
      improvements
    };
  }

  return {
    profileSystem,
    profileSystemAsync,
    checkOllama,
    checkOpenAi,
    assignModel,
    probeModel,
    probeInstalledModels,
    buildReport,
    buildCapacityReport,
    MODEL_CATALOG,
    modelTotalBytes,
    fmtGiB
  };
}

module.exports = { createAssistantCapacity, MODEL_CATALOG, modelTotalBytes };
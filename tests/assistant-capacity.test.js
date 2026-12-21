import { describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createAssistantCapacity, MODEL_CATALOG, modelTotalBytes } = require('../server/assistantCapacity.js');

const GB = 1e9;
const MIB = 1024 * 1024;

function makeCapacity(overrides = {}) {
  return createAssistantCapacity({
    execImpl: overrides.execImpl || (async () => { throw new Error('nvidia-smi not found'); }),
    readTextImpl: overrides.readTextImpl || (() => null),
    listDirImpl: overrides.listDirImpl || (() => []),
    osImpl: overrides.osImpl || {
      cpus: () => [{ model: 'Test CPU' }],
      totalmem: () => 16 * GB,
      freemem: () => 8 * GB
    },
    fetchImpl: overrides.fetchImpl
  });
}

function makeProfile(overrides = {}) {
  return {
    cpu: { cores: 8, model: 'Xeon Test' },
    ram: { totalBytes: 16 * GB, availableBytes: 8 * GB, limitBytes: null },
    gpu: null,
    container: { inDocker: false, evidence: [] },
    memoryBudgetBytes: 8 * GB,
    ...overrides
  };
}

function okProbeFetch(content, extra = {}) {
  return vi.fn(async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({
      message: { content },
      ...extra
    })
  }));
}

const GOOD_TOOL_REPLY = '```nodedeck-tool\n{"tool":"list_services","args":{}}\n```';

describe('gpu detection', () => {
  it('parses nvidia-smi csv into a gpu profile', async () => {
    const capacity = makeCapacity({
      execImpl: vi.fn(async () => ({ stdout: 'GeForce RTX 3060, 12288, 1024\n' }))
    });
    const profile = await capacity.profileSystemAsync();
    expect(profile.gpu.vendor).toBe('nvidia');
    expect(profile.gpu.name).toBe('GeForce RTX 3060');
    expect(profile.gpu.totalBytes).toBe(12288 * MIB);
    expect(profile.gpu.usedBytes).toBe(1024 * MIB);
    expect(profile.gpu.freeBytes).toBe((12288 - 1024) * MIB);
  });

  it('falls back to sysfs vram when nvidia-smi is absent', async () => {
    const capacity = makeCapacity({
      readTextImpl: (path) => {
        if (path === '/sys/class/drm/card0/device/mem_info_vram_total') return String(8 * GB);
        if (path === '/sys/class/drm/card0/device/mem_info_vram_used') return String(GB);
        return null;
      },
      listDirImpl: () => ['card0', 'renderD128']
    });
    const profile = await capacity.profileSystemAsync();
    expect(profile.gpu.vendor).toBe('generic');
    expect(profile.gpu.source).toBe('sysfs');
    expect(profile.gpu.totalBytes).toBe(8 * GB);
    expect(profile.gpu.freeBytes).toBe(7 * GB);
  });

  it('reports no gpu when neither source works', async () => {
    const capacity = makeCapacity();
    const profile = await capacity.profileSystemAsync();
    expect(profile.gpu).toBeNull();
  });
});

describe('container detection', () => {
  it('detects docker via /.dockerenv', () => {
    const capacity = makeCapacity({
      readTextImpl: (path) => (path === '/.dockerenv' ? '' : null)
    });
    const profile = capacity.profileSystem();
    expect(profile.container.inDocker).toBe(true);
    expect(profile.container.evidence).toContain('/.dockerenv');
  });

  it('detects containers via /proc/1/cgroup', () => {
    const capacity = makeCapacity({
      readTextImpl: (path) => (path === '/proc/1/cgroup' ? '0::/docker/abc123\n' : null)
    });
    const profile = capacity.profileSystem();
    expect(profile.container.inDocker).toBe(true);
    expect(profile.container.evidence).toContain('/proc/1/cgroup');
  });

  it('reports bare host when neither marker exists', () => {
    const capacity = makeCapacity();
    const profile = capacity.profileSystem();
    expect(profile.container.inDocker).toBe(false);
  });

  it('caps the memory budget at a cgroup v2 limit', () => {
    const capacity = makeCapacity({
      readTextImpl: (path) => (path === '/sys/fs/cgroup/memory.max' ? String(4 * GB) : null)
    });
    const profile = capacity.profileSystem();
    expect(profile.ram.limitBytes).toBe(4 * GB);
    expect(profile.memoryBudgetBytes).toBe(4 * GB);
  });

  it('treats cgroup "max" as no limit', () => {
    const capacity = makeCapacity({
      readTextImpl: (path) => (path === '/sys/fs/cgroup/memory.max' ? 'max\n' : null)
    });
    const profile = capacity.profileSystem();
    expect(profile.ram.limitBytes).toBeNull();
    expect(profile.memoryBudgetBytes).toBe(8 * GB); // min(total 16, inf, free 8)
  });

  it('treats the cgroup v1 unlimited sentinel as no limit', () => {
    const capacity = makeCapacity({
      readTextImpl: (path) => (path === '/sys/fs/cgroup/memory/memory.limit_in_bytes'
        ? '9223372036854771712\n' : null)
    });
    const profile = capacity.profileSystem();
    expect(profile.ram.limitBytes).toBeNull();
  });
});

describe('model assignment', () => {
  it('sizes catalog totals from weight + kv + overhead', () => {
    const entry = MODEL_CATALOG.find((item) => item.name === 'llama3.2:3b');
    expect(modelTotalBytes(entry, 8192)).toBe(2.0 * GB + Math.round(0.05 * GB * 8.192) + 0.5 * GB);
  });

  it('recommends the best 8B model on a free 8GB card at 8K context', () => {
    const capacity = makeCapacity();
    const profile = makeProfile({
      gpu: {
        vendor: 'nvidia', name: 'GTX 1080', source: 'nvidia-smi',
        totalBytes: 8192 * MIB, usedBytes: 512 * MIB, freeBytes: (8192 - 512) * MIB
      },
      memoryBudgetBytes: 6 * GB
    });
    const assignment = capacity.assignModel(profile);
    expect(assignment.recommended.name).toBe('llama3.1:8b');
    expect(assignment.recommended.context).toBe(8192);
    expect(assignment.recommended.device).toBe('gpu');
    expect(assignment.alternatives.some((alt) => alt.name === 'qwen3:8b')).toBe(true);
    expect(assignment.tier).toBe('gpu-8gb-class');
  });

  it('cuts context to 4K on a 6GB card with 5.5GB free', () => {
    const capacity = makeCapacity();
    const profile = makeProfile({
      gpu: { vendor: 'nvidia', name: 'RTX 3060 6GB', source: 'nvidia-smi', totalBytes: 6 * GB, usedBytes: 0.5 * GB, freeBytes: 5.5 * GB },
      memoryBudgetBytes: 4 * GB
    });
    const assignment = capacity.assignModel(profile);
    expect(assignment.recommended.name).toBe('mistral:7b');
    expect(assignment.recommended.context).toBe(4096);
    expect(assignment.tier).toBe('gpu-6gb-class');
    expect(assignment.notes.some((note) => /Context reduced/.test(note))).toBe(true);
  });

  it('falls back to the smallest model on tight CPU-only memory', () => {
    const capacity = makeCapacity();
    const profile = makeProfile({ memoryBudgetBytes: 2.8 * GB });
    const assignment = capacity.assignModel(profile);
    expect(assignment.recommended.name).toBe('llama3.2:3b');
    expect(assignment.recommended.context).toBe(4096);
    expect(assignment.recommended.device).toBe('cpu');
    expect(assignment.maxToolCalls).toBe(3);
    expect(assignment.tier).toBe('cpu-tight');
    expect(assignment.notes.some((note) => /CPU-only/.test(note))).toBe(true);
  });

  it('caps recommendations at the OLLAMA_CONTEXT_LENGTH ceiling', () => {
    const capacity = makeCapacity();
    const profile = makeProfile({ memoryBudgetBytes: 16 * GB });
    const assignment = capacity.assignModel(profile, { contextCeiling: 4096 });
    expect(assignment.contextCeiling).toBe(4096);
    expect(assignment.recommended.context).toBe(4096);
    expect(assignment.notes.some((note) => /capped at 4096 by OLLAMA_CONTEXT_LENGTH/.test(note))).toBe(true);
  });

  it('rejects every model when the ceiling is below 2048', () => {
    const capacity = makeCapacity();
    const profile = makeProfile({ memoryBudgetBytes: 16 * GB });
    const assignment = capacity.assignModel(profile, { contextCeiling: 1024 });
    expect(assignment.recommended).toBeNull();
    expect(assignment.notes.some((note) => /below the smallest supported/.test(note))).toBe(true);
  });
  it('returns no recommendation when nothing fits', () => {
    const capacity = makeCapacity();
    const profile = makeProfile({ memoryBudgetBytes: 1.5 * GB });
    const assignment = capacity.assignModel(profile);
    expect(assignment.recommended).toBeNull();
    expect(assignment.notes.some((note) => /No catalog model fits/.test(note))).toBe(true);
  });

  it('notes occupied VRAM when the GPU is busy and the run lands on CPU', () => {
    const capacity = makeCapacity();
    const profile = makeProfile({
      gpu: { vendor: 'nvidia', name: 'GTX 1080', source: 'nvidia-smi', totalBytes: 8 * GB, usedBytes: 7.5 * GB, freeBytes: 0.5 * GB },
      memoryBudgetBytes: 6 * GB
    });
    const assignment = capacity.assignModel(profile);
    expect(assignment.recommended.device).toBe('cpu');
    expect(assignment.notes.some((note) => /occupied by other workloads/.test(note))).toBe(true);
  });

  it('classifies tiers from gpu size and ram budget', () => {
    const capacity = makeCapacity();
    expect(capacity.assignModel(makeProfile({
      gpu: { vendor: 'nvidia', name: 'RTX 4080', source: 'nvidia-smi', totalBytes: 12 * GB, usedBytes: 0, freeBytes: 12 * GB }
    })).tier).toBe('gpu-12gb-class');
   expect(capacity.assignModel(makeProfile({ memoryBudgetBytes: 16 * GB })).tier).toBe('cpu-comfortable');
 });
  it('catalogs the MiniCPM5 MoE entry sized by active params', () => {
    const entry = MODEL_CATALOG.find((item) => item.name === 'minicpm5-15b-a2.5b');
    expect(entry).toBeDefined();
    expect(entry.moe).toBe(true);
    expect(entry.paramsB).toBe(2.5);
    expect(entry.discipline).toBe('low');
    expect(modelTotalBytes(entry, 4096)).toBe(
      Math.round(7.6 * GB) + Math.round(0.03 * GB * (4096 / 1000)) + 0.5 * GB
    );
  });
});

describe('ollama endpoint check', () => {
  it('reports not configured without a baseUrl', async () => {
    const capacity = makeCapacity();
    const result = await capacity.checkOllama('');
    expect(result.configured).toBe(false);
    expect(result.reachable).toBe(false);
  });

  it('lists installed models from /api/tags', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      text: async () => JSON.stringify({ models: [{ name: 'qwen3:4b', size: 2600000000 }, { size: 0 }] })
    }));
    const capacity = makeCapacity({ fetchImpl });
    const result = await capacity.checkOllama('http://127.0.0.1:11434');
    expect(fetchImpl.mock.calls[0][0]).toBe('http://127.0.0.1:11434/api/tags');
    expect(result.reachable).toBe(true);
    expect(result.models).toEqual([{ name: 'qwen3:4b', sizeBytes: 2600000000 }]);
  });

  it('surfaces connection errors instead of throwing', async () => {
    const capacity = makeCapacity({
      fetchImpl: vi.fn(async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:11434'); })
    });
    const result = await capacity.checkOllama('http://127.0.0.1:11434');
    expect(result.reachable).toBe(false);
    expect(result.error).toMatch(/ECONNREFUSED/);
  });
});

describe('model probing', () => {
  it('verdict ok when the model emits a valid nodedeck-tool call', async () => {
    const capacity = makeCapacity({ fetchImpl: okProbeFetch(GOOD_TOOL_REPLY, { eval_count: 40, eval_duration: 2e9 }) });
    const probe = await capacity.probeModel('qwen3:4b', 'http://127.0.0.1:11434');
    expect(probe.verdict).toBe('ok');
    expect(probe.tool).toBe('list_services');
    expect(probe.tokPerSec).toBeCloseTo(20, 5);
  });

  it('verdict malformed when the model answers with prose', async () => {
    const capacity = makeCapacity({ fetchImpl: okProbeFetch('I cannot list services right now.') });
    const probe = await capacity.probeModel('qwen3:4b', 'http://127.0.0.1:11434');
    expect(probe.verdict).toBe('malformed');
  });

  it('verdict timeout when the request is aborted', async () => {
    const abortError = Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
    const capacity = makeCapacity({ fetchImpl: vi.fn(async () => { throw abortError; }) });
    const probe = await capacity.probeModel('qwen3:4b', 'http://127.0.0.1:11434');
    expect(probe.verdict).toBe('timeout');
  });

  it('verdict provider-error on a non-2xx status', async () => {
    const capacity = makeCapacity({
      fetchImpl: vi.fn(async () => ({ ok: false, status: 500, text: async () => 'boom' }))
    });
    const probe = await capacity.probeModel('qwen3:4b', 'http://127.0.0.1:11434');
    expect(probe.verdict).toBe('provider-error');
    expect(probe.detail).toMatch(/500/);
  });

  it('skips probing entirely when ollama is unreachable', async () => {
    const capacity = makeCapacity({ fetchImpl: vi.fn() });
    const probes = await capacity.probeInstalledModels({
      ollama: { configured: true, reachable: false, models: [], error: 'down' },
      baseUrl: 'http://127.0.0.1:11434',
      budgetBytes: 8 * GB
    });
    expect(probes).toEqual([]);
  });

  it('marks catalog models that do not fit as not-fit without probing', async () => {
    const fetchImpl = vi.fn();
    const capacity = makeCapacity({ fetchImpl });
    const probes = await capacity.probeInstalledModels({
      ollama: { configured: true, reachable: true, models: [{ name: 'qwen3:14b', sizeBytes: 9 * GB }], error: null },
      baseUrl: 'http://127.0.0.1:11434',
      budgetBytes: 3 * GB
    });
    expect(probes).toHaveLength(1);
    expect(probes[0].verdict).toBe('not-fit');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('probes catalog-known models before unknown ones, capped at four', async () => {
    const capacity = makeCapacity({ fetchImpl: okProbeFetch(GOOD_TOOL_REPLY) });
    const probes = await capacity.probeInstalledModels({
      ollama: {
        configured: true, reachable: true,
        models: [
          { name: 'qwen3:4b', sizeBytes: 2.6 * GB },
          { name: 'llama3.2:3b', sizeBytes: 2.0 * GB },
          { name: 'mystery-model', sizeBytes: 3 * GB },
          { name: 'another-mystery', sizeBytes: 3 * GB }
        ],
        error: null
      },
      baseUrl: 'http://127.0.0.1:11434',
      budgetBytes: 8 * GB
    });
    expect(probes).toHaveLength(4);
    expect(probes[0].model).toBe('qwen3:4b');
    expect(probes[1].model).toBe('llama3.2:3b');
    expect(probes[2].model).toBe('mystery-model');
  });
});

describe('report building', () => {
  it('flags missing GPU passthrough and suggests --gpus for docker installs', () => {
    const capacity = makeCapacity();
    const profile = makeProfile({
      container: { inDocker: true, evidence: ['/.dockerenv'] },
      memoryBudgetBytes: 6 * GB
    });
    const assignment = capacity.assignModel(profile);
    const report = capacity.buildReport({
      profile,
      assignment,
      ollama: { configured: false, reachable: false, models: [], error: null },
      probes: []
    });
    expect(report.missing.some((line) => /container has no GPU passthrough/.test(line))).toBe(true);
    expect(report.improvements.some((line) => /--gpus all/.test(line))).toBe(true);
    expect(report.findings.some((finding) => finding.id === 'container.runtime' && finding.status === 'warning')).toBe(true);
  });

  it('flags a missing ollama endpoint with an install improvement', () => {
    const capacity = makeCapacity();
    const profile = makeProfile({ memoryBudgetBytes: 3 * GB });
    const assignment = capacity.assignModel(profile);
    const report = capacity.buildReport({
      profile,
      assignment,
      ollama: { configured: false, reachable: false, models: [], error: null },
      probes: []
    });
    expect(report.missing.some((line) => /No Ollama endpoint configured/.test(line))).toBe(true);
    expect(report.improvements.some((line) => /Install Ollama/.test(line))).toBe(true);
  });

  it('suggests pulling the recommended model when it is not installed', () => {
    const capacity = makeCapacity();
    const profile = makeProfile({ memoryBudgetBytes: 3 * GB });
    const assignment = capacity.assignModel(profile);
    const report = capacity.buildReport({
      profile,
      assignment,
      ollama: { configured: true, reachable: true, models: [{ name: 'some-other-model', sizeBytes: 1e9 }], error: null },
      probes: []
    });
    expect(report.improvements.some((line) => line.includes('ollama pull llama3.2:3b'))).toBe(true);
    const recommendedOption = report.options.find((option) => option.recommended);
    expect(recommendedOption.installed).toBe(false);
  });

  it('marks installed models and their fit in the options list', () => {
    const capacity = makeCapacity();
    const profile = makeProfile({
      gpu: { vendor: 'nvidia', name: 'RTX 3060', source: 'nvidia-smi', totalBytes: 8 * GB, usedBytes: 0, freeBytes: 8 * GB }
    });
    const assignment = capacity.assignModel(profile);
    const report = capacity.buildReport({
      profile,
      assignment,
      ollama: { configured: true, reachable: true, models: [{ name: 'qwen3:8b', sizeBytes: 5.2 * GB }], error: null },
      probes: []
    });
    const qwen = report.options.find((option) => option.name === 'qwen3:8b');
    expect(qwen.installed).toBe(true);
    expect(qwen.fits).toEqual({ context: 8192, device: 'gpu' });
    expect(report.options.every((option) => option.fits === null || option.fits.context > 0)).toBe(true);
  });

  it('turns probe results into findings with the selftest shape', () => {
    const capacity = makeCapacity();
    const profile = makeProfile({ memoryBudgetBytes: 3 * GB });
    const assignment = capacity.assignModel(profile);
    const report = capacity.buildReport({
      profile,
      assignment,
      ollama: { configured: true, reachable: true, models: [{ name: 'llama3.2:3b', sizeBytes: 2 * GB }], error: null },
      probes: [{ model: 'llama3.2:3b', verdict: 'ok', latencyMs: 1200, tokPerSec: 8 }]
    });
    const finding = report.findings.find((item) => item.id === 'probe.llama3.2:3b');
    expect(finding.status).toBe('pass');
    for (const item of report.findings) {
      expect(item).toHaveProperty('id');
      expect(item).toHaveProperty('component');
      expect(item).toHaveProperty('status');
      expect(item).toHaveProperty('severity');
      expect(item).toHaveProperty('summary');
    }
  });

  it('fails the memory finding when no model fits', () => {
    const capacity = makeCapacity();
    const profile = makeProfile({ memoryBudgetBytes: 1.5 * GB });
    const assignment = capacity.assignModel(profile);
    const report = capacity.buildReport({
      profile,
      assignment,
      ollama: { configured: false, reachable: false, models: [], error: null },
      probes: []
    });
    expect(report.findings.some((item) => item.id === 'memory.headroom' && item.status === 'failure')).toBe(true);
    expect(report.recommendation).toBeNull();
  });
});

describe('buildCapacityReport (issue #81)', () => {
  it('one flow: profile, assignment, provider check and installed-model probes agree', async () => {
    const fetchImpl = vi.fn(async (url) => {
      if (String(url).endsWith('/api/tags')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ models: [{ name: 'llama3.2:3b', size: 2 * GB }] })
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ message: { content: GOOD_TOOL_REPLY }, eval_count: 40, eval_duration: 2e9 })
      };
    });
    const capacity = makeCapacity({ fetchImpl });
    const result = await capacity.buildCapacityReport({ mode: 'ollama', baseUrl: 'http://127.0.0.1:11434' });
    expect(result.ollama.reachable).toBe(true);
    expect(result.probes.length).toBeGreaterThanOrEqual(1);
    expect(result.probes[0].verdict).toBe('ok');
    const llama = result.report.options.find((option) => option.name === 'llama3.2:3b');
    expect(llama.installed).toBe(true);
    expect(result.report.findings.some((item) => item.id.startsWith('probe.'))).toBe(true);
  });

  it('openai mode checks the provider instead of probing ollama models', async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ data: [] })
    }));
    const capacity = makeCapacity({ fetchImpl });
    const result = await capacity.buildCapacityReport({ mode: 'openai', baseUrl: 'http://provider.example' });
    expect(result.ollama).toBeNull();
    expect(result.openai.status).toBe('ok');
    expect(result.probes).toEqual([]);
    expect(result.report.mode).toBe('openai');
  });
});
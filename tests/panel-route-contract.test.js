import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Issue #74 regression: the rules and metrics admin panels must fetch through
// the '/api/v1/<namespace>/...' shape. server/api.js gates namespaces on
// MODULE_NAMESPACES.has(pathname.split('/')[3]) — a bare '/api/rules' or
// '/api/metrics/...' leaves segments[3] unset/out-of-namespace and dead-ends
// at the static 404 (GET) / 405 (mutations). This test reads both panel
// sources and asserts EVERY quoted '/api/...' path literal starts with
// '/api/v1/' so a future refactor cannot silently drop the prefix again.

const ROOT = join(join(fileURLToPath(import.meta.url), '..', '..'));

function apiLiterals(file) {
  const src = readFileSync(join(ROOT, file), 'utf8');
  const found = [];
  const re = /(['"])\/api\/[^'"]*\1/g;
  let m;
  while ((m = re.exec(src)) !== null) found.push(m[0].slice(1, -1));
  return found;
}

describe('panel route contract (issue #74)', () => {
  it('rules-panel.js only calls /api/v1/rules paths', () => {
    const paths = apiLiterals('rules-panel.js');
    // 5 quoted call-site literals: list GET, create/PATCH ternary arms
    // (2), DELETE by id, test-fire POST.
    expect(paths.length).toBeGreaterThanOrEqual(5);
    for (const p of paths) {
      expect(p.startsWith('/api/v1/'), `rules-panel.js path lacks /v1: ${p}`).toBe(true);
      expect(p.startsWith('/api/v1/rules')).toBe(true);
    }
  });

  it('metrics-panel.js only calls /api/v1/metrics paths', () => {
    const paths = apiLiterals('metrics-panel.js');
    // 5 call-site literals: latest, history, capabilities, collect, downsample.
    expect(paths.length).toBeGreaterThanOrEqual(5);
    for (const p of paths) {
      expect(p.startsWith('/api/v1/'), `metrics-panel.js path lacks /v1: ${p}`).toBe(true);
      expect(p.startsWith('/api/v1/metrics')).toBe(true);
    }
  });

  it('no bare /api/<ns> literal survives in either panel', () => {
    for (const file of ['rules-panel.js', 'metrics-panel.js']) {
      const bad = apiLiterals(file).filter((p) => !p.startsWith('/api/v1/'));
      expect(bad, `${file} contains unprefixed API paths: ${bad.join(', ')}`).toHaveLength(0);
    }
  });
});
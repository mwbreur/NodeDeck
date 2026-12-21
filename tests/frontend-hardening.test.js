/**
 * Issue #80 source contracts: the frontend hardening edits must stay in place.
 * app.js/topology-map.js/theme.js are browser IIFE glue — these grep-level
 * contracts pin the acceptance criteria (protocol-filtered hrefs, 401 timer
 * stop, visible failures) without needing a DOM. Behavioural coverage lives
 * in static-assets.test.js and notify.test.js.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const app = readFileSync(root + 'app.js', 'utf8');
const topo = readFileSync(root + 'topology-map.js', 'utf8');
const theme = readFileSync(root + 'theme.js', 'utf8');

describe('repo-card hrefs are protocol-filtered (#80)', () => {
  it('renderRepos routes html_url through safeUrl', () => {
    expect(app).toContain("esc(safeUrl(r.html_url))");
    expect(app).not.toContain(`href="' + esc(r.html_url)`);
  });
});

describe('topology auto-refresh stops on session expiry (#80)', () => {
  it('refreshIncremental has a 401 branch that calls stop()', () => {
    const fn = topo.slice(topo.indexOf('function refreshIncremental'));
    expect(fn).toContain('status === 401');
    expect(fn).toMatch(/stop\(\)/);
  });
  it('app.js wires NodeDeckTopologyMap.stop() into closeAdmin', () => {
    const fn = app.slice(app.indexOf('function closeAdmin'));
    expect(fn.slice(0, 600)).toContain('NodeDeckTopologyMap.stop');
  });
});

describe('silent failures are surfaced (#80)', () => {
  it('add-service checks saveAdminConfig and reports storage failure', () => {
    expect(app).toContain('if (!saveAdminConfig({ cards: cards');
    expect(app).toContain('Could not add — storage unavailable');
  });
  it('GitHub rate-limit 403 is visible in both repo fetch paths', () => {
    expect(app.match(/res\.status === 403/g).length).toBe(2);
    expect(app).toContain('rate limit reached');
  });
  it('theme import reports errors instead of ignoring them', () => {
    expect(theme).toContain('Import failed: ');
    expect(theme).toMatch(/reader\.onerror/);
  });
});

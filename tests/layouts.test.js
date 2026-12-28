/**
 * Unit tests for the layout-preset dimension in theme-picker.js — registry
 * integrity, stored-layout validation, storage round-trips, and drift guards
 * against the inline FOUC script in index.html. Pure helpers only; the picker
 * row UI is covered by the Playwright smoke (tests/smoke.py).
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

/* Minimal localStorage stub so load/save round-trips run under plain Node. */
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};
globalThis.window = globalThis;
import '../theme-picker.js';

const TP = globalThis.NodeDeckThemePicker;

describe('layout registry', () => {
  it('ships the default plus five presets in picker order', () => {
    expect(TP.LAYOUT_ORDER).toEqual(['default', 'bento', 'columns', 'multipane', 'minimal', 'terminal']);
    TP.LAYOUT_ORDER.forEach((id) => expect(TP.LAYOUTS[id], `layout ${id}`).toBeTruthy());
  });

  it('every entry carries glyph, name and blurb for the picker row', () => {
    TP.LAYOUT_ORDER.forEach((id) => {
      const lp = TP.LAYOUTS[id];
      expect(typeof lp.glyph, `${id} glyph`).toBe('string');
      expect(lp.glyph.length, `${id} glyph`).toBeGreaterThan(0);
      expect(typeof lp.name, `${id} name`).toBe('string');
      expect(lp.blurb.length, `${id} blurb`).toBeGreaterThan(0);
    });
  });
});

describe('normalizeLayout', () => {
  it('accepts registered ids only', () => {
    expect(TP.normalizeLayout('bento')).toBe('bento');
    expect(TP.normalizeLayout('default')).toBe('default');
    expect(TP.normalizeLayout('nope')).toBe(null);
    expect(TP.normalizeLayout(null)).toBe(null);
    expect(TP.normalizeLayout(42)).toBe(null);
  });

  it('prototype-pollution keys are not layouts', () => {
    expect(TP.normalizeLayout('__proto__')).toBe(null);
    expect(TP.normalizeLayout('toString')).toBe(null);
  });
});

describe('storage round-trip under nodedeck.layout', () => {
  it('persists and re-reads the stored layout', () => {
    TP.saveLayout('terminal');
    expect(TP.loadLayout()).toBe('terminal');
    expect(localStorage.getItem(TP.LAYOUT_STORE_KEY)).toBe('terminal');
  });

  it('garbage in storage reads as null so the UI falls back to default', () => {
    localStorage.setItem(TP.LAYOUT_STORE_KEY, 'garbage-value');
    expect(TP.loadLayout()).toBe(null);
  });
});

describe('theme state stays untouched by the layout dimension', () => {
  it('normalizeState still returns exactly {theme, effects}', () => {
    expect(TP.normalizeState({ theme: 'aurora' })).toEqual({ theme: 'aurora', effects: true });
    expect(TP.normalizeState({ theme: 'nope' })).toBe(null);
  });
});

describe('FOUC guard drift check', () => {
  it('layout-guard.js VALID list mirrors LAYOUT_ORDER and index.html loads it', () => {
    const root = path.resolve(new URL('.', import.meta.url).pathname, '..');
    const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
    expect(html).toContain('layout-guard.js?v=1');
    const guard = fs.readFileSync(path.join(root, 'layout-guard.js'), 'utf8');
    const m = guard.match(/var VALID = \[([^\]]+)\]/);
    expect(m, 'FOUC guard script not found in index.html').not.toBeNull();
    const valid = [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
    expect(valid).toEqual(TP.LAYOUT_ORDER);
  });
});

/* ---- Bento telemetry preset (P1) — file-level regression guards. The bento
   refinement lives entirely in scoped layouts.css rules plus the layout-guarded
   render hook in app.js; these assertions would have caught a dropped hero
   merge, lost primary-host spans, unscoped tile styles or stripped hooks. */
const ROOT = path.resolve(new URL('.', import.meta.url).pathname, '..');
const cssSrc = fs.readFileSync(path.join(ROOT, 'layouts.css'), 'utf8');
const styleSrc = fs.readFileSync(path.join(ROOT, 'style.css'), 'utf8');
const appSrc = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
const htmlSrc = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

describe('bento hero + KPI merge', () => {
  it('hero is an asymmetric 12-column grid: scene span 7, stats cell span 5', () => {
    expect(cssSrc).toContain('[data-layout="bento"] .hero');
    expect(cssSrc).toMatch(/\[data-layout="bento"\] \.hero\s*\{[^}]*grid-template-columns: repeat\(12, 1fr\)/);
    expect(cssSrc).toMatch(/\[data-layout="bento"\] \.hero-scene\s*\{[^}]*grid-column: span 7/);
    expect(cssSrc).toMatch(/\[data-layout="bento"\] \.hero-stats\s*\{[^}]*grid-column: span 5/);
    expect(cssSrc).toContain('[data-layout="bento"] .hero-kicker { grid-column: 1 / -1; justify-self: center; }');
  });
  it('each KPI counter renders as a bordered glass tile', () => {
    expect(cssSrc).toMatch(/\[data-layout="bento"\] \.hero-stats \.stat\s*\{[^}]*backdrop-filter: blur/);
    expect(cssSrc).toMatch(/\[data-layout="bento"\] \.hero-scene\s*\{[^}]*backdrop-filter: blur/);
  });
});

describe('bento telemetry tiles', () => {
  it('cards are span-4 glass tiles; primary hosts 192.0.2.1/.5 span 6', () => {
    expect(cssSrc).toMatch(/\[data-layout="bento"\] \.card\s*\{[^}]*grid-column: span 4/);
    expect(cssSrc).toMatch(/\[data-layout="bento"\] \.card\s*\{[^}]*backdrop-filter: blur/);
    expect(cssSrc).toContain('[data-layout="bento"] .card[data-primary="true"] { grid-column: span 6; }');
  });
  it('host-tag and metric styles stay scoped under the bento selector', () => {
    const tileLines = cssSrc.split('\n').filter((l) => l.includes('.tile-host') || l.includes('.tile-metric'));
    expect(tileLines.length, 'no bento tile rules found in layouts.css').toBeGreaterThan(0);
    tileLines.forEach((l) => {
      expect(l, `unscoped tile rule: ${l}`).toMatch(/\[data-layout="bento"\]/);
    });
  });
  it('narrow screens stack tiles instead of overflowing the 12-column plane', () => {
    expect(cssSrc).toMatch(/@media \(max-width: 900px\)[^]*\[data-layout="bento"\] \.card \{ grid-column: span 6; \}/);
    expect(cssSrc).toMatch(/@media \(max-width: 620px\)[^]*\[data-layout="bento"\] \.card \{ grid-column: 1 \/ -1; \}/);
  });
});

describe('app.js bento render hook is layout-guarded', () => {
  it('ships syncBentoTiles with primary-IP tagging and host-tag map', () => {
    expect(appSrc).toContain('function syncBentoTiles');
    expect(appSrc).toContain('function isBentoLayout');
    expect(appSrc).toMatch(/BENTO_PRIMARY_IPS = \['192\.0\.2\.1', '192\.0\.2\.5'\]/);
    expect(appSrc).toMatch(/ubuntu: 'Ubuntu \.2'/);
    expect(appSrc).toMatch(/truenas: 'TrueNAS \.5'/);
    expect(appSrc).toMatch(/lan: 'LAN \.1\/\.8\/\.9'/);
  });
  it('strips tile additions on every non-bento layout so the default DOM stays pristine', () => {
    expect(appSrc).toMatch(/if \(!bento\) \{[\s\S]*?removeAttribute\('data-primary'\)[\s\S]*?hostChip\.remove\(\)[\s\S]*?metricChip\.remove\(\)/);
  });
  it('runs the hook on every card-DOM recompute and surfaces probe metrics into .tile-metric', () => {
    /* P2 inserted syncColumnsGroups(), P3 syncMultipanePanes() and P4
       syncMinimalZen()/syncMinimalTiles(); P5 inserted syncTerminal() before
       the count recompute — assert the full chain instead of adjacency (state
       changes are legitimate; ordering inside refreshCards is still pinned,
       nothing weakened). */
    expect(appSrc).toMatch(/syncBentoTiles\(\);\s*\n\s*syncColumnsGroups\(\);\s*\n\s*syncMultipanePanes\(\);\s*\n\s*syncMinimalZen\(\);\s*\n\s*syncMinimalTiles\(\);\s*\n\s*syncTerminal\(\);\s*\n\s*updateServiceCount\(\);/);
    expect(appSrc).toMatch(/card\.querySelector\('\.tile-metric'\)/);
    expect(appSrc).toMatch(/data-metric-state/);
    expect(appSrc).toMatch(/data-metric-latency/);
  });
});

describe('interactive hooks survive the bento grid', () => {
  it('filter pills, quick actions, palette, board bar and topology keep their ids in index.html', () => {
    ['filter-pills', 'refresh-all', 'copy-digest', 'pal', 'board-bar', 'topology-svg', 'hero-service-count', 'card-grid']
      .forEach((id) => expect(htmlSrc, `#${id} missing`).toContain(`id="${id}"`));
  });
  it('no inline script or on* handler was introduced (server CSP is script-src self)', () => {
    expect(htmlSrc).not.toMatch(/<script[^>]*>\s*[^<\s]/); /* inline JS body */
    expect(htmlSrc).not.toMatch(/\son(click|change|input|load|keydown|error)\s*=/i);
  });
});

/* ---- Columns preset (P2) — file-level regression guards. The grouped-column
   flow lives in scoped layouts.css rules plus the layout-guarded hook in app.js
   delegating to the pure columns-groups.js module; these assertions would have
   caught lost column scaffolding, unscoped styles, an unwired re-slot path, a
   strip path that fails to restore the default DOM, or cache-drifted assets. */
const swSrc = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
const staticSrc = fs.readFileSync(path.join(ROOT, 'server/static.js'), 'utf8');

describe('columns grouped-flow scaffolding', () => {
  it('#card-grid becomes a horizontal flex row of host/role column groups', () => {
    expect(cssSrc).toMatch(/\[data-layout="columns"\] #card-grid\s*\{[^}]*display: flex/);
    expect(cssSrc).toMatch(/\[data-layout="columns"\] \.column-group\s*\{[^}]*flex-direction: column/);
  });
  it('every column-group/column-head rule stays scoped under the columns selector', () => {
    /* Strip CSS comment blocks first so explanatory prose mentioning the
       class names is not mistaken for an unscoped rule. */
    const codeLines = [];
    let inBlock = false;
    cssSrc.split('\n').forEach((l) => {
      if (inBlock) { if (l.includes('*/')) inBlock = false; return; }
      if (l.includes('/*')) { if (!l.includes('*/')) inBlock = true; return; }
      codeLines.push(l);
    });
    const lines = codeLines.filter((l) => l.includes('.column-group') || l.includes('.column-head'));
    expect(lines.length, 'no columns scaffolding rules found in layouts.css').toBeGreaterThan(0);
    lines.forEach((l) => {
      expect(l, `unscoped columns rule: ${l}`).toMatch(/\[data-layout="columns"\]/);
    });
  });
  it('row cards hide desc/spark but keep the IP chip and a high-visibility status dot', () => {
    expect(cssSrc).toMatch(/\[data-layout="columns"\] \.card-desc,\s*\n\[data-layout="columns"\] \.card-spark \{ display: none; \}/);
    expect(cssSrc).toMatch(/\[data-layout="columns"\] \.ip-chip\s*\{[^}]*font-family: var\(--font-mono\)/);
    expect(cssSrc).toMatch(/\[data-layout="columns"\] \.card-status\s*\{[^}]*width: 12px/);
  });
  it('narrow viewports stack the columns vertically instead of squeezing them', () => {
    expect(cssSrc).toMatch(/@media \(max-width: 900px\)[^]*\[data-layout="columns"\] #card-grid \{ flex-direction: column; \}/);
  });
});

describe('app.js columns render hook is layout-guarded', () => {
  it('ships isColumnsLayout + syncColumnsGroups delegating grouping to NodeDeckColumns', () => {
    expect(appSrc).toContain('function isColumnsLayout');
    expect(appSrc).toContain('function syncColumnsGroups');
    expect(appSrc).toMatch(/ND\.columnsGroupFor\(nameEl \? \(nameEl\.textContent \|\| ''\) : '', card\.getAttribute\('data-host'\) \|\| ''\)/);
  });
  it('runs on every card-DOM recompute next to the bento hook (admin save → refreshCards path)', () => {
    expect(appSrc).toMatch(/syncBentoTiles\(\);\s*\n\s*syncColumnsGroups\(\);/);
    /* applyAdminOverrides (⚙ Save / layout swap) ends in refreshCards(), so a
       saved re-host re-slots the card into its new column on the next render. */
    expect(appSrc).toMatch(/function applyAdminOverrides[\s\S]*?refreshCards\(\);\s*\}/);
  });
  it('MOVES existing card elements into wrappers instead of rebuilding or duplicating them', () => {
    expect(appSrc).toMatch(/list\.forEach\(function \(card\) \{ col\.appendChild\(card\); \}/);
    expect(appSrc).not.toContain('cloneNode'); /* poller attrs (href/data-svc/data-host) survive by construction */
  });
  it('strips wrappers and restores the pristine order on every non-columns layout', () => {
    expect(appSrc).toMatch(/if \(!isColumnsLayout\(\)\) \{[\s\S]*?g\.remove\(\);[\s\S]*?columnsBaseOrder\.forEach[\s\S]*?removeAttribute\('data-column-group'\)[\s\S]*?columnsBaseOrder = null/);
  });
  it('degrades gracefully when columns-groups.js is unavailable (flat compact flow)', () => {
    expect(appSrc).toMatch(/if \(!ND \|\| typeof ND\.columnsGroupFor !== 'function' \|\| !Array\.isArray\(ND\.GROUPS\)\) return/);
  });
});

describe('columns compatibility', () => {
  it('cards are re-queried as descendants so filtering keeps working inside the groups', () => {
    expect(appSrc).toContain("gridCards = Array.prototype.slice.call(grid.querySelectorAll('.card'));");
    expect(appSrc).toMatch(/classList\.toggle\('is-hidden', !\(hostOk && queryOk\)\)/);
  });
  it('index.html loads the grouping module externally before app.js (CSP script-src self)', () => {
    expect(htmlSrc).toContain('<script src="columns-groups.js?v=1"></script>');
    const colsAt = htmlSrc.indexOf('columns-groups.js');
    const appAt = htmlSrc.indexOf('app.js?v=39'); /* TUI full-skin pass bumped app.js v=38->39 */
    expect(colsAt, 'columns-groups script missing').toBeGreaterThan(-1);
    expect(appAt, 'app.js bump missing').toBeGreaterThan(-1);
    expect(colsAt).toBeLessThan(appAt);
  });
  it('cache discipline: sw CORE carries changed assets verbatim and VERSION purges old caches', () => {
    /* Full-check pass bumped style.css ?v=19→20 and layouts.css ?v=9→10,
       purged via nd-v14 (SKILL §5); the bento hero-kicker overflow fix then
       bumped layouts.css ?v=10→11, purged via nd-v15; app.js/sparkline/
       columns verbatim. */
    /* ASCII topology pass bumped layouts.css ?v=11→12 and added
       topology-ascii.js verbatim, purged via nd-v16 (SKILL §5). */
    /* Banner-fix pass bumped layouts.css ?v=12→13 and app.js ?v=37→38, purged via nd-v17. */
    /* Mobile-header + admin-tab wrap fix bumped style.css ?v=20→21, purged via nd-v18. */
    /* ASCII-topo purity pass bumped topology-ascii.js ?v=1→2, purged via nd-v19. */
    /* Figlet-Slant banner pass bumped topology-ascii.js ?v=2→3, purged via nd-v20. */
    /* TUI full-skin pass re-skinned stats/console/headings/cards/downloads and
       fixed the hero-ascii scrollbar + CLI bottom overlap; bumped layouts.css
       ?v=14→15 and app.js ?v=38→39, purged via nd-v22 (SKILL §5).
       Scrollbar-fix pass bumped style.css ?v=21→22 and layouts.css ?v=15→16,
       purged via nd-v23. Font-metric-proof hardening bumped layouts.css
       ?v=16→17, purged via nd-v24. HUD-vs-CLI collision fix bumped
       layouts.css ?v=17→18, purged via nd-v25. */
    expect(swSrc).toContain("var VERSION = 'nd-v25';");
    expect(swSrc).toContain("'./layouts.css?v=18'");
    /* hud-vs-CLI collision contract: the UPTIME/LINK strip must not paint
       under the fixed terminal CLI bar (regression pin for the measured
       #hud-lat-inside-cli-rect defect) */
    expect(cssSrc).toContain('[data-layout="terminal"] .hud { display: none; }');
    /* hero wordmark contract: pre present, hidden by default, shown under terminal only */
    expect(htmlSrc).toContain('<pre class="hero-ascii" aria-hidden="true">');
    expect(cssSrc).toContain('.hero-ascii { display: none; }');
    expect(cssSrc).toMatch(/\[data-layout="terminal"\] \.hero-ascii\s*\{\s*display: block/);
    /* purity gate: every row exactly 78 canonical-ASCII chars (alignment lesson #77035) */
    const m = htmlSrc.match(/<pre class="hero-ascii"[^>]*>\n([\s\S]*?)<\/pre>/);
    expect(m).toBeTruthy();
    /* closing tag rides the last art row: the text node is exactly the 12 padded rows,
       the single newline after the opening tag is spec-stripped by browsers at paint */
    const rows = m[1].split('\n');
    expect(rows.length).toBe(12);
    rows.forEach((r) => expect(r.length).toBe(78));
    expect(rows.every((r) => [...r].every((c) => c.codePointAt(0) <= 126))).toBe(true);
    expect(swSrc).toContain("'./topology-ascii.js?v=3'");
    expect(swSrc).toContain("'./style.css?v=22'");
    expect(swSrc).toContain("'./columns-groups.js?v=1'");
    expect(swSrc).toContain("'./sparkline.js?v=2'");
    expect(swSrc).toContain("'./app.js?v=39'");
 });
  it('server allowlist carries the new asset so static mode serves it', () => {
    expect(staticSrc).toContain("'columns-groups.js'");
  });
});

/* ---- Multipane info hub (P3) — file-level regression guards. The 3-pane
   newspaper split lives in scoped layouts.css rules plus the layout-guarded
   pane-scaffold hook in app.js (real sections MOVED into .pane wrappers); these
   assertions would have caught lost pane scaffolding, an unassigned section
   map, a strip path that fails to restore the default DOM, dropped ids after
   the move, or cache-drifted assets. */
describe('multipane 3-pane newspaper scaffolding', () => {
  it('page grid is the dense 280px / 1fr / 320px split with scoped vars and tight gaps', () => {
    expect(cssSrc).toMatch(/\[data-layout="multipane"\]\s*\{[^}]*--pane-gap/);
    expect(cssSrc).toMatch(/\[data-layout="multipane"\] \.page\s*\{[^}]*grid-template-columns: 280px 1fr 320px/);
  });
  it('panes scroll independently and their headers are pinned (sticky)', () => {
    expect(cssSrc).toMatch(/\[data-layout="multipane"\] \.pane\s*\{[^}]*overflow-y: auto/);
    expect(cssSrc).toMatch(/\[data-layout="multipane"\] \.pane-head\s*\{[^}]*position: sticky/);
  });
  it('every pane scaffolding rule stays scoped under the multipane selector', () => {
    const codeLines = [];
    let inBlock = false;
    cssSrc.split('\n').forEach((l) => {
      if (inBlock) { if (l.includes('*/')) inBlock = false; return; }
      if (l.includes('/*')) { if (!l.includes('*/')) inBlock = true; return; }
      codeLines.push(l);
    });
    const lines = codeLines.filter((l) =>
      l.includes('.pane ') || l.includes('.pane-head') || l.includes('.launch-list') ||
      l.includes('.launch-head') || l.includes('.launch-item') || l.includes('.launch-lat') ||
      l.includes('.pane-digest') || l.includes('.digest-row'));
    expect(lines.length, 'no multipane scaffolding rules found in layouts.css').toBeGreaterThan(0);
    lines.forEach((l) => {
      expect(l, `unscoped multipane rule: ${l}`).toMatch(/\[data-layout="multipane"\]/);
    });
  });
  it('mobile stacking ≤1100px collapses to one column (DOM order L→C→R)', () => {
    expect(cssSrc).toMatch(/@media \(max-width: 1100px\)[^]*\[data-layout="multipane"\] \.page \{ grid-template-columns: 1fr; \}/);
  });
  it('scroll cue hidden and reveal sections forced visible so pane content never vanishes (no-JS safety)', () => {
    expect(cssSrc).toMatch(/\[data-layout="multipane"\] \.scroll-cue \{ display: none; \}/);
    expect(cssSrc).toMatch(/\[data-layout="multipane"\] \.reveal \{ opacity: 1; transform: none; \}/);
  });
});

describe('app.js multipane pane hook is layout-guarded', () => {
  it('ships isMultipaneLayout + syncMultipanePanes with the section→pane assignment map', () => {
    expect(appSrc).toContain('function isMultipaneLayout');
    expect(appSrc).toContain('function syncMultipanePanes');
    expect(appSrc).toMatch(/\{ sel: '\.hero', pane: 'left' \}/);
    expect(appSrc).toMatch(/\{ sel: '#filter-pills', pane: 'left' \}/);
    expect(appSrc).toMatch(/\{ sel: '#topology', pane: 'center' \}/);
    expect(appSrc).toMatch(/\{ sel: '#services', pane: 'center' \}/);
    expect(appSrc).toMatch(/\{ sel: '#projects', pane: 'right' \}/);
    expect(appSrc).toMatch(/\{ sel: '#downloads', pane: 'right' \}/);
  });
  it('MOVES real section elements into panes (appendChild) instead of rebuilding them', () => {
    expect(appSrc).toMatch(/if \(el && pane\) pane\.appendChild\(el\)/);
    /* poller attrs (href/data-host/data-svc/data-timeout/.card-status) survive by construction */
  });
  it('runs on every card-DOM recompute next to the bento/columns hooks (admin save → refreshCards path)', () => {
    expect(appSrc).toMatch(/syncColumnsGroups\(\);\s*\n\s*syncMultipanePanes\(\);/);
    expect(appSrc).toMatch(/function applyAdminOverrides[\s\S]*?refreshCards\(\);\s*\}/);
  });
  it('strips wrappers, restores the pristine .page order and the pill home on every non-multipane layout', () => {
    expect(appSrc).toMatch(/if \(!isMultipaneLayout\(\)\) \{[\s\S]*?pane\.remove\(\);[\s\S]*?multipaneBaseOrder\.forEach[\s\S]*?pillHome\.parent\.insertBefore\(pillsEl[\s\S]*?multipaneProbeMap = Object\.create\(null\)/);
  });
  it('launch list sorts services by live latency fed from the probe poller (guarded by layout)', () => {
    expect(appSrc).toMatch(/return a\.latency - b\.latency/);
    expect(appSrc).toMatch(/if \(isMultipaneLayout\(\)\) \{\s*\n\s*multipaneProbeMap\[id\] = \{ state: res\.state, latencyMs: res\.latencyMs \};/);
  });
  it('alerts digest reads the existing alerts module — no duplicated alert logic', () => {
    expect(appSrc).toMatch(/window\.NodeDeckAlerts && typeof window\.NodeDeckAlerts\.isEnabled === 'function'/);
  });
});

describe('multipane move integrity — query paths and ids', () => {
  it('pills are re-queried by their global #filter-pills id so filtering keeps working after the move into the left pane', () => {
    expect(appSrc).toContain("document.querySelectorAll('#filter-pills .pill')");
  });
  it('index.html keeps every mapped section element and major id intact for the pane move', () => {
    ['hero-service-count', 'topology-svg', 'filter-pills', 'services', 'projects', 'downloads', 'board-bar', 'pal-open', 'alerts-open']
      .forEach((id) => expect(htmlSrc, `#${id} missing`).toContain(`id="${id}"`));
    expect(htmlSrc).toContain('class="hero"');
  });
  it('no inline script or on* handler was introduced for the panes (server CSP is script-src self)', () => {
    expect(htmlSrc).not.toMatch(/<script[^>]*>\s*[^<\s]/); /* inline JS body */
    expect(htmlSrc).not.toMatch(/\son(click|change|input|load|keydown|error)\s*=/i);
  });
});

/* ---- Minimal zen startpage (P4) — file-level regression guards. The zen
   above-the-fold lives in scoped layouts.css rules plus the layout-guarded
   syncMinimalZen()/syncMinimalTiles() hooks in app.js (real elements MOVED,
   never rebuilt; search rides the existing applyFilters pipeline); these
   assertions would have caught lost zen hiding, an unscoped tile rule, a leaked
   clock interval across swaps, a parallel search implementation, drawers that
   fail to unwrap, or cache-drifted assets. */
describe('minimal zen above-the-fold hiding', () => {
  it('hides the subnet banner, prose paragraphs and heavy dividers (scoped)', () => {
    expect(cssSrc).toContain('[data-layout="minimal"] .hero-kicker'); /* "// INTERNAL NETWORK · 192.0.2.0/24" */
    expect(cssSrc).toMatch(/\[data-layout="minimal"\] \.hero-sub/);
    expect(cssSrc).toMatch(/\[data-layout="minimal"\] \.section-sub/);
    expect(cssSrc).toMatch(/\[data-layout="minimal"\] \.topology-caption/);
    expect(cssSrc).toContain('[data-layout="minimal"] .section-line { display: none; }');
  });
  it('every zen-bar/clock/drawer/tile rule stays scoped under the minimal selector', () => {
    const codeLines = [];
    let inBlock = false;
    cssSrc.split('\n').forEach((l) => {
      if (inBlock) { if (l.includes('*/')) inBlock = false; return; }
      if (l.includes('/*')) { if (!l.includes('*/')) inBlock = true; return; }
      codeLines.push(l);
    });
    const lines = codeLines.filter((l) =>
      /* Selector-bearing tokens only — property lines inside a scoped block are
         covered by the tile/zen assertions above, not re-checked per line. */
      l.includes('.zenbar') || l.includes('.minimal-clock') || l.includes('.zen-drawer'));
    expect(lines.length, 'no minimal zen rules found in layouts.css').toBeGreaterThan(0);
    lines.forEach((l) => {
      expect(l, `unscoped minimal rule: ${l}`).toMatch(/\[data-layout="minimal"\]/);
    });
  });
});

describe('minimal 64px icon tiles + tooltips', () => {
  it('cards are 64px squares in an auto-fill tile grid; glyph centered, dot pinned', () => {
    expect(cssSrc).toContain('--zen-tile: 64px');
    expect(cssSrc).toMatch(/\[data-layout="minimal"\] \.card\s*\{[^}]*width: var\(--zen-tile\)[^}]*height: var\(--zen-tile\)/);
    expect(cssSrc).toMatch(/\[data-layout="minimal"\] #card-grid\s*\{[^}]*minmax\(var\(--zen-tile\), 1fr\)/);
    expect(cssSrc).toMatch(/\[data-layout="minimal"\] \.card-status\s*\{[^}]*position: absolute/);
  });
  it('hover tooltip content is sourced from the data-min-tip attribute (CSS-driven)', () => {
    expect(cssSrc).toMatch(/content: attr\(data-min-tip\)/);
    expect(cssSrc).toMatch(/\[data-layout="minimal"\] \.card:hover::after/);
  });
});

describe('app.js minimal hooks are layout-guarded with full teardown', () => {
  it('ships isMinimalLayout + syncMinimalZen + syncMinimalTiles in the refreshCards chain after multipane', () => {
    expect(appSrc).toContain('function isMinimalLayout');
    expect(appSrc).toContain('function syncMinimalZen');
    expect(appSrc).toContain('function syncMinimalTiles');
    /* P5 appends syncTerminal() after the minimal hooks — the minimal chain
       stays pinned up to syncMinimalTiles, then hands off to the terminal hook. */
    expect(appSrc).toMatch(/syncMultipanePanes\(\);\s*\n\s*syncMinimalZen\(\);\s*\n\s*syncMinimalTiles\(\);\s*\n\s*syncTerminal\(\);\s*\n\s*updateServiceCount\(\);/);
  });
  it('clock interval is created once and cleared on every non-minimal pass (no leak across swaps)', () => {
    expect(appSrc).toMatch(/if \(minimalClockTimer === null\) \{\s*\n\s*var liveClock = clock;\s*\n\s*minimalClockTimer = setInterval\(/);
    expect(appSrc).toMatch(/if \(minimalClockTimer !== null\) \{ clearInterval\(minimalClockTimer\); minimalClockTimer = null; \}/);
    /* the generated bar (with its clock element) is removed on teardown */
    expect(appSrc).toMatch(/querySelectorAll\('\.zenbar'\)\)\.forEach\(function \(bar\) \{ bar\.remove\(\); \}/);
  });
  it('search reuses the existing filter machinery — real .search + pills MOVED into the zen bar, never rebuilt', () => {
    expect(appSrc).toMatch(/bar\.appendChild\(searchEl\)/);
    expect(appSrc).toMatch(/if \(pillsEl && pillsEl\.parentNode !== bar\) bar\.appendChild\(pillsEl\)/);
    expect(appSrc).not.toContain("createElement('input')"); /* no parallel search field */
    /* the single existing pipeline stays intact: input → currentQuery → applyFilters() */
    expect(appSrc).toMatch(/searchInput\.addEventListener\('input'[\s\S]*?currentQuery = searchInput\.value\.trim\(\);\s*\n\s*applyFilters\(\);/);
  });
  it('secondary sections collapse into native <details> drawers with generated summaries (no-JS safe)', () => {
    expect(appSrc).toMatch(/\{ sel: '#topology', label: 'Network topology' \}/);
    expect(appSrc).toMatch(/\{ sel: '#projects', label: 'GitHub feed' \}/);
    expect(appSrc).toMatch(/\{ sel: '#downloads', label: 'Tools & downloads' \}/);
    expect(appSrc).toMatch(/drawer = document\.createElement\('details'\)/);
    expect(appSrc).toMatch(/Array\.prototype\.slice\.call\(sec\.children\)\.forEach\(function \(child\) \{ drawer\.appendChild\(child\); \}/);
  });
  it('strip path unwraps drawers, restores control home slots and the pristine page order', () => {
    expect(appSrc).toMatch(/if \(!isMinimalLayout\(\)\) \{[\s\S]*?teardownMinimalZen\(\)/);
    expect(appSrc).toMatch(/minimalSearchHome\.parent\.insertBefore\(searchEl/);
    expect(appSrc).toMatch(/minimalPillHome\.parent\.insertBefore\(pillsEl/);
    expect(appSrc).toMatch(/minimalBaseOrder = null;\s*\n\s*minimalSearchHome = null;\s*\n\s*minimalPillHome = null;/);
  });
  it('tile tooltips stamp data-min-tip from the card\'s own desc + IP DOM and strip on every other layout', () => {
    expect(appSrc).toMatch(/card\.setAttribute\('data-min-tip', parts\.join\(' · '\)\)/);
    expect(appSrc).toMatch(/if \(!minimal\) \{[\s\S]*?removeAttribute\('data-min-tip'\)/);
    /* status dot machinery untouched: the existing .card-status + poller keep driving it */
    expect(appSrc).toContain("dot.className = 'card-status is-unknown';");
  });
});

describe('minimal integrity — pills, palette and CSP', () => {
  it('host pill click path and ⌘K/board/refresh/digest/topology ids stay intact for every layout', () => {
    expect(appSrc).toContain("document.querySelectorAll('#filter-pills .pill')");
    ['pal-open', 'board-bar', 'refresh-all', 'copy-digest', 'topology-svg'].forEach((id) =>
      expect(htmlSrc, `#${id} missing`).toContain(`id="${id}"`));
  });
  it('no inline script or on* handler anywhere (server CSP is script-src self)', () => {
    expect(htmlSrc).not.toMatch(/<script[^>]*>\s*[^<\s]/); /* inline JS body */
    expect(htmlSrc).not.toMatch(/\son(click|change|input|load|keydown|error)\s*=/i);
    expect(appSrc).not.toMatch(/\son(click|change|input|load|keydown|error)\s*=/i);
  });
});

/* ---- Terminal TUI preset (P5) — file-level regression guards. The phosphor
   console lives in scoped layouts.css rules plus the layout-guarded hook in
   app.js: ASCII banner + CONSOLE status bar + ls-style column captions + sticky
   CLI bar, all ADDITIVE — real cards, pills, search, ⌘K palette, probe poller
   and admin modal keep their ids and listeners. These assertions would have
   caught lost TUI scaffolding, unscoped phosphor styles, a CLI that reimplements
   filtering instead of dispatching through the existing pill listener, timer or
   DOM leaks across layout swaps, or cache-drifted assets. */
describe('terminal phosphor styling stays scoped', () => {
  it('bg/fg phosphor tokens live under the terminal selector only', () => {
    expect(cssSrc).toMatch(/\[data-layout="terminal"] \{\s*\n\s*--bg: #0a0e0a;/);
    expect(cssSrc).toMatch(/--text: #33ff66;/);
    expect(cssSrc).toMatch(/--violet: #ffb000; \/\* amber secondary \*\//);
  });
  it('cards become ls-style rows: icon and desc prose dropped, name left, IP·state right', () => {
    expect(cssSrc).toMatch(/\[data-layout="terminal"] \.card \{\s*\n\s*display: grid;\s*\n\s*grid-template-columns: 1fr auto;/);
    expect(cssSrc).toContain('[data-layout="terminal"] .card-icon { display: none; }');
    expect(cssSrc).toContain('[data-layout="terminal"] .card-desc { display: none; }');
    /* the full description survives in each card's aria-label — nothing is lost */
    expect(htmlSrc).toMatch(/aria-label="[^"]*—[^"]*"/);
  });
  it('column captions align to the same two-column grid as the rows', () => {
    expect(cssSrc).toMatch(/\[data-layout="terminal"] \.term-thead \{\s*\n\s*display: grid;\s*\n\s*grid-template-columns: 1fr auto;/);
  });
  it('CLI bar is sticky to the viewport bottom with an amber prompt and self-hiding log', () => {
    expect(cssSrc).toMatch(/\[data-layout="terminal"] \.term-cli \{\s*\n\s*position: fixed;/);
    expect(cssSrc).toContain('[data-layout="terminal"] .term-prompt { color: var(--amber); white-space: nowrap; }');
    expect(cssSrc).toContain('[data-layout="terminal"] .term-log:empty { display: none; }');
  });
  it('↑↓ roving focus gets a phosphor ring; hero prose stays hidden per the P4 precedent', () => {
    expect(cssSrc).toMatch(/\[data-layout="terminal"] \.card:focus-visible \{/);
    expect(cssSrc).toMatch(/\[data-layout="terminal"] \.hero-sub,\s*\n\s*\[data-layout="terminal"] \.hero-floor \{ display: none; \}/);
  });
});

describe('app.js terminal hooks are layout-guarded with full teardown', () => {
  it('ships isTerminalLayout + syncTerminal pinned in the chain after syncMinimalTiles', () => {
    expect(appSrc).toContain('function isTerminalLayout');
    expect(appSrc).toContain('function syncTerminal');
    expect(appSrc).toContain('function teardownTerminal');
    expect(appSrc).toMatch(/syncMinimalTiles\(\);\s*\n\s*syncTerminal\(\);\s*\n\s*updateServiceCount\(\);/);
  });
  it('CLI command set is pinned and the prompt is the real hostname shell line', () => {
    expect(appSrc).toContain("var TERM_CLI_COMMANDS = ['open', 'filter', 'ping', 'topology', 'admin', 'help'];");
    expect(appSrc).toContain("function termPrompt() { return 'nodedeck@192.0.2.0:~$ '; }");
  });
  it('console interval is created once and cleared on every non-terminal pass (no leak across swaps)', () => {
    expect(appSrc).toMatch(/if \(terminalTimer === null\) \{\s*\n\s*var liveBar = bar;\s*\n\s*terminalTimer = setInterval\(function \(\) \{ tickTermConsole\(liveBar\); \}, 1000\);\s*\n\s*\}/);
    expect(appSrc).toMatch(/if \(terminalTimer !== null\) \{ clearInterval\(terminalTimer\); terminalTimer = null; \}/);
    /* the generated furniture (banner, console bar, captions, CLI) is removed on teardown */
    expect(appSrc).toContain("['.term-header', '.console-bar', '.term-thead', '.term-cli'].forEach(function (sel) {");
  });
  it('ASCII banner is decorative only — aria-hidden, pure-ASCII frame, real h1 untouched', () => {
    /* Banner geometry computed from the title with ASCII borders: no
       hand-padded rows (no drift, no whitespace void) and canonical glyph
       advances on every mono face (box-drawing glyphs can measure wider). */
    expect(appSrc).toContain("var TERM_TITLE = 'NODEDECK · HOME LAB CONSOLE';");
    expect(appSrc).toMatch(/TERM_BANNER = \(function[\s\S]*?inner = TERM_TITLE\.length \+ 4;[\s\S]*?'='.repeat\(inner\)/);
    expect(appSrc).not.toContain('HOME LAB CONSOLE                     ║');
    expect(appSrc).toMatch(/header\.setAttribute\('aria-hidden', 'true'\)/);
  });
  it('CONSOLE bar reads the existing statusState vocabulary — no parallel probe bookkeeping', () => {
    expect(appSrc).toMatch(/var s = statusState\[k\];\s*\n\s*if \(s === 'up'\) up\+\+; else if \(s === 'down'\) down\+\+; else other\+\+;/);
    expect(appSrc).toContain("bar.className = 'console-bar';");
  });
  it('filter dispatches through the REAL pill listener — sanitized selector, no parallel filter state', () => {
    expect(appSrc).toMatch(/if \(!\/\^\[a-z0-9-\]\+\$\/\.test\(host\)\)/); /* only simple slugs reach querySelector */
    expect(appSrc).toContain('#filter-pills .pill[data-filter=');
    expect(appSrc).toMatch(/pill\.click\(\); \/\* the real pill listener sets currentFilter → applyFilters\(\) \*\//);
  });
  it('open reuses the palette/hash goToSvc path; ping reuses probeAll; admin clicks #admin-open', () => {
    expect(appSrc).toMatch(/goToSvc\('#svc-' \+ slug\)/);
    expect(appSrc).toMatch(/probeAll\(\);\s*\n\s*termLog\(logEl, 'ping: re-probing '/);
    expect(appSrc).toContain("document.getElementById('admin-open')");
    expect(appSrc).toMatch(/btn\.click\(\); \/\* opens the admin modal through its own listener \*\//);
  });
  it('topology scroll honors reduced motion like every other navigation path', () => {
    expect(appSrc).toContain("sec.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' });");
  });
  it('CLI output is textContent-only and the scaffold never carries user data as HTML', () => {
    expect(appSrc).toMatch(/line\.textContent = text; \/\* textContent only — user input never becomes HTML \*\//);
    expect(appSrc).toContain('class="term-input"');
    expect(appSrc).not.toContain("createElement('input')"); /* no parallel search field anywhere (P4 guard still true) */
  });
  it('↑↓/⏎/esc navigation is one gated listener; the search box keeps its own Esc', () => {
    expect(appSrc).toMatch(/if \(e\.key === 'ArrowDown' \|\| e\.key === 'ArrowUp'\) \{/);
    expect(appSrc).toMatch(/gridCards\.filter\(function \(card\) \{ return !card\.classList\.contains\('is-hidden'\); \}\)/);
    expect(appSrc).toContain('act === searchInput'); /* search Esc behaviour untouched */
   expect(appSrc).toMatch(/if \(!isTerminalLayout\(\)\) return;/);
 });
});

describe('chrome pass — every preset looks like what it is described as', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'layouts.css'), 'utf8');
  const presets = ['bento', 'columns', 'multipane', 'minimal', 'terminal'];
  it('every preset styles header · hero title · admin tabs · palette · footer and shapes its cards', () => {
    const chromeSelectors = ['.site-header', '.hero-title', '.admin-tab', '.pal', '.site-footer'];
    presets.forEach((p) => {
      chromeSelectors.forEach((sel) => {
        expect(css, `layout ${p} must style ${sel}`).toContain(`[data-layout="${p}"] ${sel}`);
      });
      /* services/cards keep their per-preset form (bento/columns/minimal/terminal .card, multipane launch-item) */
      expect(css, `layout ${p} must shape its cards`).toMatch(new RegExp(`\\[data-layout="${p}"\\] (\\.card|\\.launch-item)`));
    });
  });
  it('every preset re-skins its objects and the animated topology map', () => {
    const objectSelectors = ['.topology-frame', '.search input', '.ip-chip', '.admin-modal'];
    presets.forEach((p) => {
      objectSelectors.forEach((sel) => {
        expect(css, `layout ${p} must style ${sel}`).toContain(`[data-layout="${p}"] ${sel}`);
      });
      expect(css, `layout ${p} must re-skin the topology`).toContain(`[data-layout="${p}"] .topo-`);
    });
  });
  it('terminal cards carry bracket/tag TUI details', () => {
    expect(css).toContain('[data-layout="terminal"] .card-name::before');
    expect(css).toContain('[data-layout="terminal"] .ip-chip::before');
    expect(css).toContain('[data-layout="minimal"] .topo-svc'); /* zen map hides service lists */
  });
});

/* ---- Theme audit fixes (2026-12-26) — three defects found by the headless
   pass over all six layouts: zen tiles overflowed their 64px box (icon half
   above the card + stray meta flat line), terminal topo sub-labels used the
   near-invisible --faint phosphor, and multipane crushed every map label to
   ~4-5px via viewBox downscale. File-level guards so a refactor cannot
   silently re-break any of the three. */
describe('theme audit fixes', () => {
  it('zen tiles hide meta/arrow and kill the column gap so the icon fits the tile', () => {
    expect(cssSrc).toMatch(/\[data-layout="minimal"\] \.card\s*\{[^}]*gap: 0/);
    expect(cssSrc).toMatch(/\[data-layout="minimal"\] \.card-meta[^}]*display: none/);
    expect(cssSrc).toMatch(/\[data-layout="minimal"\] \.ext-arrow[^}]*display: none/);
  });
  it('terminal topo sub-labels use bright phosphor green, not the ~3.7:1 faint', () => {
    expect(cssSrc).toMatch(/\[data-layout="terminal"\] \.topo-ip[^}]*fill: var\(--green\); opacity: 0\.6/);
    expect(cssSrc).toMatch(/\[data-layout="terminal"\] \.topo-svc[^}]*opacity: 0\.85/);
  });
  it('multipane bumps topo label sizes so the half-scale viewBox stays legible', () => {
    expect(cssSrc).toMatch(/@media \(min-width: 1101px\)\s*\{[^}]*\[data-layout="multipane"\] \.topo-name\s*\{\s*font-size: 20px/);
    expect(cssSrc).toMatch(/\[data-layout="multipane"\] \.topo-edge-label\s*\{\s*font-size: 16px/);
  });
  it('zen repo cards centre a language chip and hide the meta row (no tile overflow)', () => {
    expect(cssSrc).toMatch(/\[data-layout="minimal"\] \.repo-meta[^}]*display: none/);
    expect(cssSrc).toMatch(/\[data-layout="minimal"\] \.repo-lang\s*\{[^}]*text-overflow: ellipsis/);
  });
  it('admin tab row wraps unconditionally instead of clipping tail tabs; header controls wrap too', () => {
    expect(styleSrc).toMatch(/\.admin-tabs\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(styleSrc).toMatch(/\.header-right\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(styleSrc).toMatch(/@media \(max-width: 520px\)[^]*\.hdr-label\s*\{\s*display: none/);
  });
});

describe('terminal ascii topology', () => {
  const asciiSrc = fs.readFileSync(path.join(ROOT, 'topology-ascii.js'), 'utf8');
  it('module listens for layout events and honours reduced motion', () => {
    expect(asciiSrc).toContain("'nodedeck:layout'");
    expect(asciiSrc).toContain('prefers-reduced-motion');
    /* Grid purity: box-drawing/block glyphs carry non-canonical advances in
       browser mono fonts and skew the grid columns; rendered glyphs must be
       pure ASCII (+ - | # > <), like the banner fix (commit 6d87c01). */
    const boxGlyphs = /[─│┌┐└┘├┤┬┴┼╌━║╔╗╚╝█▒░▓═]/;
    expect(boxGlyphs.test(asciiSrc.replace(/\/\*[\s\S]*?\*\//g, '')), 'map module must render pure-ASCII glyphs').toBe(false);
    expect(asciiSrc).toContain("'> outbound   < inbound");
    expect(asciiSrc).toContain('TERM_TOPO_ART');
  });
  it('terminal CSS hides the SVG map and styles the text grid + slab banner', () => {
    expect(cssSrc).toMatch(/\[data-layout="terminal"\] #topology-svg\s*\{\s*display: none/);
    expect(cssSrc).toMatch(/\.term-topo-map\s*\{[^}]*white-space: pre/);
    expect(cssSrc).toMatch(/\.term-topo-banner[\s\S]*?text-shadow/);
    expect(cssSrc).toMatch(/\[data-layout="terminal"\] #topology-heading[\s\S]*?clip: rect\(0 0 0 0\)/);
    expect(cssSrc).toMatch(/\[data-layout="terminal"\] \.section-eyebrow::before\s*\{\s*content: "\[ "/);
  });
  it('index.html ships the module before app.js and the allowlist carries it', () => {
    const at = htmlSrc.indexOf('topology-ascii.js?v=3');
    const appAt = htmlSrc.indexOf('app.js?v=39');
    expect(at, 'topology-ascii script missing').toBeGreaterThan(-1);
    expect(appAt).toBeGreaterThan(-1);
    expect(at).toBeLessThan(appAt);
    expect(staticSrc).toContain("'topology-ascii.js'");
  });
});

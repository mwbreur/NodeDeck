# NodeDeck — Project Skill & Working Rules

Guidelines for contributors (and agents) working on this repo. Everything below is
enforced by code, tests or CI gates — read it before changing anything user-visible.

## 1. What this project is

NodeDeck is a self-hosted homelab control plane: a static, dependency-free vanilla-ES6
front end (`index.html` + ~25 module scripts) served either browser-only (static mode)
or through `server/index.js` (probe config in `config/services.json`, SQLite history in
`data/nodedeck.db`). There is **no build step**: every front-end module is an IIFE that
attaches exactly one namespace to `globalThis` (`NodeDeckThemePicker`, `NodeDeckBoards`, …).
Runtime deps: none. Dev deps: eslint + vitest only.

Rules:
- Keep modules dependency-free vanilla ES6; one namespace per file; no bundlers, no frameworks.
- Nothing may leave the browser in client code (privacy invariant); effects are gated by
  `prefers-reduced-motion` **in CSS**, never in JS.
- Server mode adds probe/history/rules/alerts — client features must degrade gracefully
  when the server is absent (static mode is a supported legacy path).

## 2. Persistence keys (localStorage) — do not collide, validate on read

| Key | Writer | Shape | Notes |
|---|---|---|---|
| `nodedeck.preset` | theme-picker.js | `{theme: <5-theme id>, effects: bool}` | Full-theme selection; `normalizeState` validates with `hasOwnProperty` (prototype-pollution safe) |
| `nodedeck.theme` | theme.js | raw token overrides | Studio colour tweaks; layers *underneath* the picker |
| `nodedeck.admin-v1` | app.js | `{cards: [...], repos?: [names]}` | Admin card edits; card schema `{id, name, host, desc, url, ip, icon}` |
| `nodedeck.layout` | theme-picker.js (layout dimension) | layout id string | Deck arrangement preset; see §4 |

Topology coordinates export/import separately (`nodedeck-topology.json`). Server-side
history samples carry `state, status_code, latency_ms` — **client probes only produce
`state` + `latencyMs`; `status_code` is server-only** via `/api/v1/metrics/latest`.

## 3. Theme pipeline (theme-picker.js)

- `FULL_TOKENS` are applied as inline custom properties on `<html>`; `body[data-theme]`
  and `body[data-fx]` drive CSS personalities/effect layers in style.css.
- Layering rule: `clearOverrides()` removes **only** tokens the picker previously set, so
  theme.js studio overrides underneath survive when no preset is active. Never blanket-
  clear inline styles.
- Admin → Theme tab mounts `NodeDeckTheme.buildStudio(#theme-studio-host)` first, then
  `NodeDeckThemePicker.buildPicker(#theme-picker-host)` (app.js mount block). Picker UI is
  browser-only; vitest covers pure helpers only (see §6).

## 4. Layout presets (data-layout dimension) — the contract

Five arrangement presets ride beside themes, persisted under their own key and applied as
`data-layout` on `<html>`: `default`, `bento`, `columns`, `multipane`, `minimal`, `terminal`.

Hard rules for every preset:
1. **FOUC guard**: a CSP-safe external script (`layout-guard.js`, synchronous, loaded in
   `<head>` before any stylesheet link) sets `document.documentElement.dataset.layout`
   from `nodedeck.layout` before first paint. Inline JS is forbidden — the server CSP is
   `script-src 'self'` and csp.test verifies markup against it. Its VALID list must mirror
   `LAYOUT_ORDER` (drift-checked by tests/layouts.test.js).
2. **Registry + validation**: presets live in `LAYOUTS`/`LAYOUT_ORDER` in theme-picker.js;
   reads validate via `normalizeLayout` (hasOwnProperty — no prototype keys). `'default'`
   and unknown values clear the attribute.
3. **CSS isolation**: all preset styling lives in `layouts.css`, scoped strictly under
   `[data-layout="…"]` selectors (plus shared vars `--pane-gap`, `--card-padding`,
   `--font-size-dense`). The default flow must be byte-identical when no attribute is set.
4. **DOM adaptation via events, not duplicated markup**: `applyLayout` dispatches
   `nodedeck:layout`; app.js listens and re-renders through `applyAdminOverrides()` so card
   ids (`assignCardIds`), status dots, probe wiring and admin overrides survive the swap.
5. **Interactive hooks must keep working in every layout**: host filter pills, ⟳ Refresh
   (`#refresh-all`), ⧉ Digest (`#copy-digest`), ⌘K palette (`renderPal`/`runPal`), ▦ Board
   (kiosk), 🔔 Alerts, topology canvas (`#topology-svg`), admin modal tabs.
6. **Filtering is DOM-based**: `applyFilters()` toggles `.is-hidden` using `currentFilter`
   and `currentQuery` against `data-host` + name/desc/ip text. New search inputs must wire
   into this pipeline — do not duplicate filter logic, and note the ⌘K palette never host-
   filters (it fuzzy-filters commands only).
7. **Re-render caveats**: cards are static markup in `#card-grid` (index.html) until admin
   overrides replace them; `refreshCards()` resets `statusState` and re-probes every card
   (concurrency 6, jittered schedule), so any layout re-render triggers a probe cycle.
   Preserve `href`, `data-timeout`, `.card-status`, `data-host` attributes in any rendered card.
8. **No-JS safety**: anything hidden by a layout must have a toggle fallback (drawers/details)
   so content never vanishes without JavaScript; respect reduced-motion in new animations.
9. **Backup discipline**: ⚙ Admin Export/Import JSON carries `cards` (+ optional `repos`)
   **plus** `preset` and `layout` keys so visual setup travels with backups; "Reset to
   defaults" clears both theme state and the layout attribute/key.

## 5. Asset & cache discipline (gates that will fail you)

- Every same-origin asset `index.html` references must be in `server/static.js`
  `PUBLIC_ROOT_FILES`, or `tests/static-assets.test.js` fails.
- Every asset must appear **verbatim with its `?v=` query** in the `CORE` array of `sw.js`,
  or `tests/sw-cache.test.js` fails (cache keys are full request URLs). Bump the file's
  `?v=` whenever it changes, and bump `VERSION` (e.g. `nd-v4`) so old caches purge.
- New stylesheet/script counts asserted in tests must be updated deliberately.

## 6. Test conventions

- vitest runs plain Node — **no jsdom**. Module tests follow the established pattern:
  `globalThis.window = globalThis;` then `import '../module.js';` and read the exported
  global; test **pure helpers only** (registries, validators, storage round-trips with a
  localStorage stub).
- UI/browser paths are covered by the Playwright smoke (`tests/smoke.py`, deterministic,
  stubbed probes/API); screenshots upload on CI failure.
- Regressions are always seeded: each fixed issue gains a test that would have caught it
  (e.g. sw-cache issue #75). Update existing assertions only when the feature legitimately
  changes the asserted state (and say why in the commit).

## 7. Gates & release chain

Local order before shipping: `node scripts/check-docs.js` → `npm run lint` → `npm test`
→ (for releases) `node scripts/release-gate.js`. CI runs check-docs **before** `npm ci`;
check-docs enforces docs↔code consistency (env vars, endpoints, schema versions, Docker
posture) — update `docs/DOCKER_SETUP.md`, README, CHANGELOG in the same commit as behaviour.

Releases: bump `package.json` version, Keep-a-Changelog CHANGELOG entry
(`## [x.y.z] — date` with `### Added` bullets, bold **feature (#PR) — description**),
tag `vMAJOR.MINOR.PATCH` from green `main`; tag push runs gate → trivy/SBOM scan → multi-arch
GHCR publish (CRITICAL vulns block). Commit style: `type(scope): summary — detail`,
`(Fixes #NN)` for issues.

## 8. The five layout presets (queued specs, one line each)

- **bento** — hero + KPI strip merged into an asymmetrical 12-column grid; service cards as
  variable-span glassmorphic telemetry tiles (span 4/6 for primaries 192.0.2.1/.5) showing
  status badge, IP↗, host tag, live metrics.
- **columns** — services auto-grouped into Kanban columns by host metadata (Gateway &
  Network / Ubuntu .2 & Compute / TrueNAS .5 & Storage / Monitoring & Tooling); compact row
  cards with icon + status dot; admin saves re-slot dynamically; mobile stacking.
- **multipane** — 3-column newspaper split `280px 1fr 320px`: health+pills+launch list left,
  pinned topology + categorized cards centre, GitHub/alerts/tools feed right; scoped vars so
  default restores cleanly.
- **minimal** — zen above-the-fold (prose/banner/dividers hidden behind drawer toggles),
  centered clock + instant search wired into `applyFilters`, 64px icon-first tiles with
  hover tooltips.
- **terminal** — phosphor monospace tokens (#0a0e0a/#33ff66, box-drawing borders), ASCII
  header + CONSOLE status bar, `ls -la`-style table with ↑↓/⏎/esc navigation, sticky
  `nodedeck@192.0.2.0:~$` CLI bar (open/filter/ping/topology/admin/help) integrated with
  ⌘K and the Assistant tab.

When adding a *sixth* preset: registry entry → scoped CSS block → DOM adapter via the
layout event → pure-helper tests → smoke coverage → CHANGELOG/README `## Layout` update.
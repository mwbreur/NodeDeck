# Changelog

All notable changes to NodeDeck are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions are semver.
Releases are cut from `main` after `scripts/release-gate.js` passes (lint +
vitest + Playwright smoke + static assertions); pushing a `v*` tag publishes
multi-arch images to GHCR — see [docs/RELEASE.md](docs/RELEASE.md) and the
  release procedure in [RELEASE.md](RELEASE.md). Dates are tag-cut dates.

## [Unreleased]

### Added
- **Version-drift guard + declared Node engine** — `scripts/check-docs.js`
  now fails when `package-lock.json` root versions or the README's pinned
  GHCR example tag disagree with `package.json`, and when `engines` /
  `.nvmrc` / the Dockerfile base drift apart on Node major. `package.json`
  declares `"engines": { "node": ">=22" }` and a `.nvmrc` (`22`) is added
  for contributors. README reordered so the quick start comes before the
  feature list, and the legacy static demo is labelled as a UI preview of
  the old portal, not the Docker product.
- **MIT license and community basics** — `LICENSE` (MIT, matching the
  `license` field now in `package.json`), a License section in the README
  (third-party brand icons/names stay with their owners), `CONTRIBUTING.md`,
  `SECURITY.md` with a private reporting route, and issue/PR templates.
  README quick start now states requirements up front and tells Option A
  (GHCR) users where to go and what first-run setup does.
- **Terminal/TUI pure-ASCII network topology** — under `data-layout="terminal"`
  the animated SVG map is replaced by a monospace box-drawing grid rendered by
  the new `topology-ascii.js` (`?v=1`): bracket node boxes for WAN/pfSense/
  Juniper EX4200 and the four LAN hosts with animated block pulses (█ outbound,
  ▒ inbound) along the pfSense → switch → bus tree at an ~8 fps CRT cadence;
  `prefers-reduced-motion` gets one static frame. The section head gains slab-
  font ASCII lettering ("NETWORK / TOPOLOGY", aria-hidden; the real h2 stays
  screen-reader accessible) plus bracketed `[ 02 — NETWORK ]` eyebrow chrome.
  SVG + legend hidden in this preset only; every other layout untouched.
- **Terminal/TUI equalizer uptime trend + ASCII backdrop** — the Terminal
  preset renders each card's uptime/latency history as a 1980s LED-segment
  meter (stacked bars, green→amber→red, `sparkline.js` `renderLed`) instead
  of the polyline sparkline, and swaps the neon-droplet backdrop for an
  animated phosphor-green ASCII equalizer/flame field on the same canvas —
  reduced motion gets one static frame. Other layouts are unchanged. Cache:
  app.js ?v=37, sparkline.js ?v=2, sw VERSION nd-v12.

### Fixed
- **Terminal topology banner upgraded to gallery-grade lettering** — the
  "NETWORK / TOPOLOGY" heading above the ASCII netmap swaps the crude # slab
  glyphs for a verbatim figlet **Slant**-font wordmark (generated offline with
  the npm `figlet` package — the same generator family asciiart.eu / artascii.com
  offer). All 11 rows are pure ASCII (/ \ _ | . , <), so every column keeps a
  canonical monospace advance and the lettering stays crisp. Exposed as
  `NodeDeckAsciiTopo.topoBanner()`; `topology-ascii.js ?v=2→3`, purged via nd-v20.
- **Terminal ASCII network map now renders clean lines** — the pure-ASCII
  topology grid (`topology-ascii.js`) was built from box-drawing glyphs
  (─│┌┐└┘┬┴) and block pulses (█▒), whose advances are non-canonical in
  browser monospace fonts (~+0.34% wider than letters/spaces in DejaVu Sans
  Mono), skewing grid columns so connector lines drifted row-over-row and
  corners never met. The whole map — frame, node boxes, bus, spine, slab
  lettering and traffic pulses (> outbound, < inbound) — is now plain ASCII
  with programmatically computed border lengths, so every glyph lands on an
  exact monospace column. `topology-ascii.js ?v=1→2`, cache purged via nd-v19.
- **Mobile header overflow + admin tab clipping** — audit-driven: at ≤520px
  the `.header-right` control row (status pill, ⌘K, Board, alerts, Admin) ran
  ~195px past the viewport in every layout preset, causing horizontal page
  scroll; it now wraps (`flex-wrap: wrap`, right-aligned) and below 520px the
  Board/Admin text labels drop to icon-only via new `.hdr-label` spans
  (aria-labels preserved). Separately, the eleven-tab admin row (~1130px)
  clipped its tail tabs off-screen behind the modal's `overflow:hidden` for
  viewports between ~900 and ~1200px (the wrap guard only fired below 900px);
  `.admin-tabs` now wraps unconditionally. The modal footer (note + Export /
  Import / Reset / Save, ~500px) likewise wrapped instead of clipping the Save
  button off-screen at phone width, and `.card-meta` wraps so bento tile metric
  chips no longer hard-clip mid-text inside narrow cards. Cache: style.css
  ?v=20→21, sw VERSION nd-v17→nd-v18; drift guards updated in tests/layouts.test.js.
  Also removed two dead bindings flagged by eslint (`cycleRunning` in
  server/scheduler.js, unused `AuthError` import in tests/atomic-auth.test.js).
- **TUI banner box geometry** — the `NODEDECK · HOME LAB CONSOLE` frame no
  longer carries a ~20-space whitespace void: rows are built programmatically
  from the title (two spaces either side), so all three lines are always the
  same length and the box hugs its label. Borders switched to pure ASCII
  (`+`/`=`/`|`): box-drawing glyphs measure wider than letters under some mono
  faces (DejaVu Sans Mono: 9.031 vs 9.0px advance at 15px) which tilts the
  right edge; ASCII advances are canonical in every monospace font, so the
  frame stays square everywhere. `.term-header` also names fallback mono faces
  before generic monospace. app.js ?v=38, layouts.css ?v=13, nd-v17.
- **Theme audit — three cross-layout defects** (headless pass over all six
  presets): Minimal/zen tiles now hide `.card-meta` + `.ext-arrow` and zero
  the column gap, so the icon centres fully inside the 64px tile (previously
  it overflowed half above the card with a stray flat line beneath); Terminal
  topology sub-labels (IP/service/edge) switch from the ~3.7:1 `--faint`
  phosphor to `--green` at 0.6/0.85 opacity so they read on the animated dark
  map; Multipane bumps topology label sizes above 1100px viewports so the
  half-scale viewBox no longer crushes IP/service/edge text to ~4-5px.
  Cache: layouts.css ?v=9, sw VERSION nd-v13. Three regression guards added
  in `tests/layouts.test.js`.

- **Narrow-viewport admin tabs + zen repo tiles** (full cross-layout check at
  1440px and 820px): the ~840px nowrap tab row wrapped onto extra rows below
  900px instead of clipping tail tabs off-screen (chrome-level, all layouts);
  minimal repo cards centre a language chip as the tile glyph and hide the
  meta row so nothing overflows the 64px zen box. Cache: style.css ?v=20,
  layouts.css ?v=10, sw VERSION nd-v14. Two more regression guards added.

- **Bento hero-kicker phantom overflow** — in Bento Telemetry the subnet
  kicker stretched across all 12 hero columns, so its ±50px decorative side
  threads anchored to the full-bleed box instead of flanking the text; the
  right thread poked ~17px past an 820px viewport (page scrollWidth 837).
  `justify-self: center` lets the grid item hug its text again — threads sit
  beside the kicker, horizontal scroll is gone. Cache: layouts.css ?v=11,
  sw VERSION nd-v15; the bento kicker guard in `tests/layouts.test.js` now
  asserts justify-self.

## [1.1.6] — 2026-12-26

### Added
- **Layout preset dimension (Admin ▸ Theme)** — five full-page arrangements
  beside the theme picker, persisted in `localStorage['nodedeck.preset']` and
  applied pre-paint via `data-layout`: *Bento Telemetry* (asymmetric widget
  grid), *Columns* (kanban flow grouped by host), *Multipane* (3-pane
  newspaper hub), *Minimal* (zen startpage with live clock) and *Terminal/TUI*
  (phosphor console: ASCII banner, CONSOLE bar, sticky CLI, `ls`-style service
  rows). Guarded JS hooks move real DOM — no rebuilds — and Reset restores
  the pristine layout.
- **Total chrome pass** — every preset styles header/brand, hero title, stat
  chips, pills & board bar, admin tabs, command palette and footer in its own
  voice (glass · workbench · newsprint · zen · phosphor).
- **Surface identity pass** — every object carries the preset's border/line
  language (search & topology inputs, IP chips, status tags, topology frame,
  admin modal), and the animated network topology is re-skinned per layout via
  scoped CSS over its SVG classes: terminal gets square phosphor nodes with
  dashed amber inferred links; minimal hides service lists for a pure
  names-and-edges map. Terminal cards are fully TUI (`[name]` brackets,
  `[ip]` chips, mono uppercase status tags).
- Per-preset chrome/object/topology coverage assertions in
  `tests/layouts.test.js`.

### Changed
- Service-worker cache purged via `nd-v11`; `layouts.css` served at `?v=8`.

## [1.1.5] — 2026-12-26

### Changed
- GitHub Actions refreshed via Dependabot (first automatic PRs of the new
  dependabot config): `docker/setup-buildx-action` 3.12.0 → 4.4.1 (#101),
  `actions/setup-python` 5.6.0 → 7.1.0 (#102), `docker/build-push-action`
  6.19.2 → 7.4.0 (#103) — all squash-merged with CI green.
- README pinned-image example refreshed from the stale v1.1.1 to the current
  release (salvaged from superseded PR #99; its other content shipped via
  9c726df / 29e1cce).

## [1.1.4] — 2026-12-26

### Added
- **OIDC/LDAP-ready authentication with TOTP MFA** (#94) — `server/oidc.js`
  client core for OIDC/LDAP flows plus `/api/v1/account/mfa` enrolment:
  fail-closed login gate, recovery codes, schema migration v13.
- **Remote agent registry** (#95) — `server/agentRegistry.js` with the
  `/api/v1/agents` admin router; agents on segmented networks poll and report
  via token auth ahead of the session gate (migration v12).
- **Saved dashboard boards** (#96) — visual layout editor with multiple named
  boards; `boardsStore` + `/api/v1/boards` keep layouts in sync across
  browsers and devices (migration v11).
- **Notification delivery adapters** (#97) — ntfy, Gotify and email (SMTP)
  channels beside log/webhook; `rule_outbox` channel set widened (migration
  v10) with a test-delivery API in the notifier.
- **Hardened Content-Security-Policy** (#98) — least-privilege external origin
  allowlist (`NODEDECK_CSP_EXTRA_ORIGINS`), optional report-only mode
  (`NODEDECK_CSP_REPORT_ONLY`) and a `/api/v1/csp-report` violation collector.
- **Theme picker (Admin ▸ Theme)** — five complete dashboard looks that swap
  the full token map (surfaces, accents, corner radius, fonts), not just
  colors:
  - *Aurora Glass* — frosted dark navy with backdrop-blurred cards and drifting
    aurora blob layers.
  - *Neo-Brutalist Press* — cream paper + grain noise, thick ink borders, hard
    offset shadows, uppercase hero typography.
  - *Phosphor Terminal* — CRT console: all-monospace type, green glow, scanline
    overlay with subtle flicker.
  - *Editorial Paper* — ivory reading room, serif (Georgia) display headlines,
    paper-grain texture, hairline rules.
  - *Synthwave Neon* — indigo night gradient, magenta/cyan neon glows,
    recolored grid + glowing horizon band.
- **Effects toggle** — arms/disarms the animated layers per theme; choice and
  effects persist across reloads in `localStorage['nodedeck.preset']`; all
  animations freeze automatically under `prefers-reduced-motion`. The existing
  fine-grained colour studio remains beneath the picker for token-level tweaks;
  Reset restores NodeDeck defaults. Works identically in static mode.
  New file `theme-picker.js` + `tests/theme-picker.test.js` (commit `01b343a`).

### Changed
- Playwright pinned to 1.66.1 for CI and release smoke tests via
  `requirements-smoke.txt`; dependabot configuration added for supply-chain
  hygiene (#100).
- Schema version moved 9 → 13 (migrations v10–v13); `docs/DOCKER_SETUP.md`
  documents the new environment variables and migration range.

## [1.1.3] — 2026-12-21

### Changed
- API routes split into per-namespace routers under `server/routers/` (#93).
- Unified metrics/probe/env/capacity constant contracts (#81, #90).

### Security
- Webhook connections pinned to checked IPs; admin-only proposal apply;
  endpoint-derived redaction scope; rate limiting for proposals and capacity
  reporting (#78, #92).

## [1.1.2] — 2026-12-18

### Fixed
- Probes settle immediately on an already-aborted signal with an unreachable
  timeout sample instead of burning the full probe window (#71).
- TCP/DNS probe dispatch for discovery proposals (#68).

### Security
- Pinned llama.cpp image digest + Hugging Face revision integrity verified by
  `scripts/llm-model.sha256` before use (#67, #70).
- Revocable remote-disclosure consent for the assistant (#66, #69).

## [1.1.1] — 2026-12-15

### Fixed
- Release pipeline: trivy-action bumped to v0.36.0 (broken setup-trivy ref).
- Base image bumped to `node:22.24.0-alpine`, resolving CRITICAL CVEs; unused
  package managers (npm/corepack/yarn) stripped from the runtime image.

## [1.1.0] — 2026-12-14

### Added
- AI assistant panel (**Admin → Assistant**) with read-only tools, hardware
  capacity reporting (`scripts/assistant-capacity.js`) and suggestion feedback.
- Server-verified approval flow for privileged/self-test tools (#64).
- Central redaction layer, provider scoping and remote-disclosure gate for
  external endpoints (#63); ask rate limiting.
- Integrated local-LLM path: Docker llama.cpp profile (loopback-only) +
  one-click `scripts/setup-integrated-llm.sh` downloading a checksum-pinned
  GGUF; no cloud, no API key.

## [1.0.0] — 2026-12-06

### Added
- First tagged release: the NodeDeck rebrand (custom logo + hero banner) on the
  rebased Docker control-plane foundation — authenticated API, server-side
  probing, SQLite persistence, encrypted credential vault, audit log and
  backups/restore shipped in a hardened multi-arch container published to GHCR.

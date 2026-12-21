# NodeDeck Review Report — 2026-12-09

> **Historical snapshot (2026-12-09).** This document records a one-time code
> review and is no longer a current status page — the repository has moved on
> since. For the present platform view see README.md and docs/.

Full code review, issues/PR run-through, and what was changed. Repo: github.com/mwbreur/NodeDeck (main).

## Project state

Vanilla static homelab dashboard, no build step. Toolchain: node v22, ESLint (flat config), vitest, Playwright smoke.

Validation all green (re-run 2026-12-09):
- `node --check` on all 9 JS files: OK
- ESLint: 0 problems
- vitest: 1/1 tests passed
- Playwright smoke (`tests/smoke.py`): PASS — 24 cards render, alerts button present, palette stays open after re-open, service worker registered, **zero page errors**

## Code review — what was found

1. **Palette hide-race (real bug, FIXED).** `closePal()` schedules a 240 ms `setTimeout` to hide the palette; re-opening within that window let the pending timer hide the freshly-opened palette. Fix: `openPal()` cancels the pending hide timer. Verified deterministically by the smoke test (`pal_open=True` after re-open).
2. **Drops are NOT a leak** — they are a fixed recycled pool. (An earlier suspicion of a leak was wrong.)
3. **kiosk.js and all modules are solid.**
4. **`.gitignore` typo (FIXED).** The file read `node_modules/.pr-watch/` on one line (missing newline), so `.pr-watch/` was never ignored. Split into `node_modules/` and `.pr-watch/`.
5. **PR #5** already drafts a fix for the sparkline race + per-service history — reviewed rather than duplicated.

## What was changed (commit `39df1ec`, 11 files, +275/−3)

- **Palette race fix** in `app.js`.
- **`alerts.js` (new)** — browser notifications on service status change (down/unreachable → alert, recovery → notice). Opt-in via a header 🔔 bell, permission requested on first enable, no-op if the Notification API is unavailable. Mirrors Uptime Kuma-style alerting, for free.
- **PWA (new)** — `manifest.webmanifest` + `sw.js` (network-first, offline fallback; cross-origin and `no-store` requests pass through so live status is never stale) + generated 192/512/maskable PNG icons. SW registers on https/localhost only.
- **`index.html`** — manifest link, `#alerts-open` bell button, `alerts.js` include, `app.js?v=21`.
- **`style.css`** — `.alerts-open` header button + `.is-on` (green) enabled state.
- **`tests/smoke.py` (new)** — Playwright smoke test.
- **`.gitignore`** — ignore `.pr-watch/` and `node_modules/`.

## Issues and PRs (as of 2026-12-09)

### Open issues (16)

| # | Type | Summary |
|---|------|---------|
| 4 | Fix | Sparkline redraw timing after asynchronous service probes |
| 6 | Feature | Live theme studio with presets and custom color controls |
| 7 | Feature | Widget and integration system for homelab services |
| 8 | Feature | Visual layout editor, multiple boards, saved dashboard profiles |
| 9 | Feature | Local alerts, uptime reports, and incident history |
| 11 | Chore | GitHub Actions checks for lint, unit tests, browser smoke |
| 12 | Bug | Keep probe history attached to stable service IDs when cards change |
| 14 | Epic | Docker-first NodeDeck platform foundation |
| 15 | Feature | Docker-first backend, persistent storage, background workers |
| 16 | Feature | Accounts, roles, secrets, audit log |
| 17 | Feature | Reliable backup, restore, upgrade-safe config migrations |
| 18 | Feature | Safe integration adapter SDK + optional remote agent |
| 19 | Feature | Safe topology discovery, action framework, automation rules |
| 20 | Chore | Harden container releases, publish multi-architecture images |

### Open PRs (4 — all drafts, all mergeable)

| PR | Title | Files | Assessment |
|----|-------|-------|------------|
| #21 | Docker-first runtime bootstrap | Dockerfile, compose.yaml, server/index.js, CI workflow, example config, docs | Pairs with epic #14 / #15; **CONFLICTING** with main (touches `.gitignore`, `package.json`, `eslint.config.mjs` which main changed since) — rebase needed; keep draft until the runtime is tested |
| #13 | Self-hosted platform roadmap | docs/SELF_HOSTED_PLATFORM_ROADMAP.md | Docs-only, zero risk — **MERGEABLE**, safe to merge |
| #10 | tokens.css as single theme source | style.css, tokens.css | Touches `style.css` (also changed by `39df1ec`) but hunks don't overlap — **MERGEABLE** per GitHub |
| #5 | Sparkline history retention | app.js | Touches `app.js` (also changed by `39df1ec`) but hunks don't overlap — **MERGEABLE** per GitHub |

## What should be added to make it stand out

Paid-software parallels now available here for free:
- **Uptime Kuma-style alerting** → shipped as `alerts.js` (browser notifications on status change).
- **Installable native-app feel** → shipped as PWA (manifest + service worker + icons).

Next steps, drawn from the open issues/roadmap:
1. Merge #13, #10 and #5 — GitHub reports all three MERGEABLE against current main.
2. Rebase #21 (CONFLICTING: `.gitignore`, `package.json`, `eslint.config.mjs`) and promote it out of draft once the Docker runtime is tested locally.
4. Roadmap order: CI checks (#11) → stable service IDs (#12) → uptime reports (#9) → theme studio (#6) → widget system (#7) → layout editor (#8) → Docker-first backend (#14/#15) → accounts/secrets (#16) → backup/restore (#17) → adapter SDK (#18) → topology/automation (#19) → multi-arch images (#20).
## Roadmap progress (2026-12-09)
- PR #13 (`docs/SELF_HOSTED_PLATFORM_ROADMAP.md`) reviewed and MERGED into main.
- Phase 0 first concrete item — issue #11 "CI checks" — implemented and shipped:
  `.github/workflows/ci.yml` + deterministic `tests/smoke.py`.
- Validated green locally: YAML parse, `node --check` all JS, eslint, vitest, Playwright smoke PASS.
- Committed `6a92535`, pushed to main; issue #11 auto-closed.
- GitHub Actions CI run `48272903550`: completed / **success** (verified on GitHub, not just locally).
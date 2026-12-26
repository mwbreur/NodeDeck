# Changelog

All notable changes to NodeDeck are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions are semver.
Releases are cut from `main` after `scripts/release-gate.js` passes (lint +
vitest + Playwright smoke + static assertions); pushing a `v*` tag publishes
multi-arch images to GHCR — see [docs/RELEASE.md](docs/RELEASE.md) and the
release procedure in [RELEASE.md](RELEASE.md). Dates are tag-cut dates.

## [Unreleased]

### Added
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

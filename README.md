![NodeDeck — Self-Hosted Homelab Control Plane](icons/nodedeck-banner.jpg)

# NodeDeck — Self-Hosted Homelab Control Plane

NodeDeck is a self-hosted control plane for your home lab: one Docker container
serves the dashboard plus an authenticated JSON API, probes your services
server-side (monitoring continues while the browser is closed), persists state
in SQLite, and keeps integration secrets encrypted at rest. Accounts, roles,
an audit log, backups/restore and kiosk mode ship in the box.

**Try the UI in your browser (legacy static demo):** <https://mwbreur.github.io/NodeDeck/> — this is the old browser-only portal
(no server, no accounts, no monitoring), kept as a UI preview. The product
below is the Docker platform; run it with the quick start to see the real
dashboard.

## Quick start

**Requirements:** Docker Engine (Compose v2 for Option B) on `linux/amd64` or
`linux/arm64`. The Compose stack caps NodeDeck at 0.5 CPU / 256 MB RAM, so a
Raspberry Pi-class box is enough. NodeDeck publishes on localhost only by
default — put it behind a trusted reverse proxy with TLS for remote access,
and never expose an unauthenticated instance to an untrusted network.

### Option A: Pre-built Docker image (GHCR)

Multi-arch images (`linux/amd64` and `linux/arm64`) are published to GitHub
Container Registry on each release:

```bash
docker run -d \
  --name nodedeck \
  --restart unless-stopped \
  -p 127.0.0.1:8097:8097 \
  -v nodedeck-data:/data \
  --read-only \
  --tmpfs /tmp:size=16m,noexec,nosuid \
  --cap-drop ALL \
  --security-opt no-new-privileges:true \
  ghcr.io/mwbreur/nodedeck:latest
```

Pin a specific release tag (e.g. `ghcr.io/mwbreur/nodedeck:v1.1.6`) for
reproducible deployments.

Then open <http://127.0.0.1:8097>. On first run the setup screen creates the
admin account; sign in and configure your services. Your data (accounts,
history, vault) lives in the `nodedeck-data` volume — back that volume up
before upgrading or moving hosts (see
[docs/DOCKER_SETUP.md](docs/DOCKER_SETUP.md)).

### Option B: Docker Compose (from source / with local LLM)

```bash
git clone https://github.com/mwbreur/NodeDeck.git
cd NodeDeck
cp config/services.example.json config/services.json   # edit with your endpoints
docker compose up -d --build
docker compose ps
docker compose logs -f nodedeck
```

Open <http://127.0.0.1:8097>. On first run the setup screen creates the admin
account (`POST /api/v1/setup`); sign in and configure services. Both setups
publish on localhost only — put NodeDeck behind a trusted reverse proxy with
TLS for remote access. `GET /api/v1/health` reports runtime and probe-worker
readiness; Docker's health check polls it.

Full configuration reference, role matrix, secret-key handling, backup/restore
walkthrough, upgrade and recovery procedures:
[docs/DOCKER_SETUP.md](docs/DOCKER_SETUP.md).

## What you get (Docker platform)

![NodeDeck admin editor — service configuration UI](icons/admin-editor.png)

*The built-in admin editor. A screenshot of the live dashboard itself is
tracked in issue #119.*

- **Server-side monitoring** — a background scheduler probes every configured
  service over HTTP(S) and records bounded history, independent of open tabs.
- **Accounts, roles and sessions** — first-run setup creates the admin account;
  roles are `admin`, `operator` and `viewer`, enforced server-side.
- **Credential vault** — admin-only, AES-256-GCM at rest, masked listings,
  rotate/revoke/test; plaintext never leaves the server.
- **Audit log** — admin-only page of authentication, vault, backup and restore
  events with redacted details.
- **Backups and restore** — consistent SQLite snapshots with checksum
  manifests, scheduled or on demand, CLI tools, atomic restore with explicit
  confirmation.
- **Topology, discovery, actions and rules** — API namespaces for the network
  map, opt-in allowlisted discovery, prepared/confirmed actions and event rules,
  with a visual IF/THEN rule editor and automatic rule evaluation/notifications
  (with allowlisted webhook destinations to prevent SSRF).
- **Incidents and uptime reporting** — sustained-failure detection, acknowledgement,
  assignment, annotations, resolution, uptime reports and CSV/JSON export.
- **Diagnostics and self-test** — built-in self-test verifying backup integrity,
  service config and schema health, with redacted export.
- **Kiosk mode** — `NODEDECK_KIOSK=1` turns the whole API read-only for wall
  displays.
- **Dashboard UI** — service cards with live status, network topology diagram,
  command palette, GitHub project cards and download links.
- **Theme picker** — five complete dashboard looks plus an effects toggle in
  **Admin → Theme**, sitting above the fine-grained colour studio. See
  "Theme picker & effects" below.
- **AI assistant** — streamlined assistant panel (**Admin → Assistant**) with
  read-only tools, deterministic proposal preview and server-verified approval
  for changes/privileged tools, central redaction with a remote-disclosure gate,
  hardware capacity reporting, rate limiting and redacted feedback. Runs against
  an external OpenAI-compatible endpoint or a fully local model. See "AI
  assistant & local LLM" below.
- **Hardened container & supply chain** — multi-arch (`linux/amd64`,
  `linux/arm64`) non-root, read-only container published to GHCR on every
  release, built on a digest-pinned Alpine base with unused package managers
  stripped, Trivy-scanned and accompanied by a CycloneDX SBOM
  ([docs/RELEASE.md](docs/RELEASE.md)).

## Theme picker & effects (Admin → Theme)

The Theme tab opens with a picker of five complete looks — each swaps the whole
token map (surfaces, accents, corner radius, fonts), not just colours:

- **Aurora Glass** — frosted dark navy, softly drifting aurora blobs behind
  translucent cards.
- **Neo-Brutalist Press** — cream paper with grain noise, thick ink borders and
  hard offset shadows; typography goes loud and uppercase.
- **Phosphor Terminal** — CRT console: everything monospace, green glow,
  scanline overlay.
- **Editorial Paper** — ivory reading room with serif display headlines and
  subtle paper grain.
- **Synthwave Neon** — indigo night with magenta/cyan neon glows over a glowing
  grid horizon.

An **effects toggle** arms/disarms the animated layers (drift, grain, scanlines,
glow). The chosen look and the effects flag persist across reloads
(`localStorage['nodedeck.preset']`), and every animation freezes automatically
under `prefers-reduced-motion`. The fine-grained colour studio remains beneath
the picker for token-level tweaks; Reset restores the NodeDeck defaults. The
picker works identically in static mode (state lives in browser localStorage).

## AI assistant & local LLM (optional)

The dashboard ships a streamlined AI assistant panel (**Admin → Assistant**). It
offers read-only tools, a deterministic proposal/approval workflow for any
change or privileged diagnostic, hardware capacity reporting
(`scripts/assistant-capacity.js`), central redaction with a remote-disclosure
gate for external endpoints, rate limiting and redacted feedback. A provider can
be an external OpenAI-compatible endpoint (any base URL + API key) or a fully
local model.

**One-click local LLM — no cloud, no API key:**

```bash
scripts/setup-integrated-llm.sh
```

The script downloads a local GGUF (Qwen3-4B, Q4_K_M) pinned to an exact
Hugging Face commit revision and verifies its SHA-256 against
`scripts/llm-model.sha256` before moving it into `models/`; the llama.cpp image
is likewise pinned to an immutable `@sha256:` digest in `compose.yaml`
(supply-chain hardening, issue #67). It then starts a llama.cpp server inside
the NodeDeck Docker network (`docker compose --profile llm up -d`,
loopback-only), waits for it to become healthy, and prints the assistant panel
values. NodeDeck then reaches the model at `http://127.0.0.1:8081/v1` with no
API key — nothing leaves the machine. Verification fails closed: a missing or
mismatched checksum aborts the setup and the offending file is removed.

Controls: `--no-start` (download only) and `--down` (stop the llm profile).
Env overrides: `LLM_REPO`, `LLM_FILE`, `LLM_PORT`, `LLM_CTX`, `LLM_IMAGE`,
`NODEDECK_LLM_MANIFEST` (integrity manifest path; default
`scripts/llm-model.sha256`). To re-pin after an intentional upstream change,
bump the revision/sha256 in the manifest and the image digest in
`compose.yaml` together, then re-run the test gates.

## Static mode (legacy, browser-only)

The original static portal still ships in the repo and works without any
server: serve `index.html` with any static host (e.g.
`python3 -m http.server 8097`) or open it from disk. In this mode there are no
accounts — the admin panel edits cards in browser `localStorage` only, and
probes stop when the browser closes. It remains supported as a lightweight
mode; the Docker platform above is the recommended deployment.

## Layout

```
index.html, app.js, assistant-panel.js, style.css, theme-picker.js, theme.js, tokens.css
                                                   dashboard UI (served by the container; also usable statically)
server/                         Node API server: auth, roles, probes, vault, audit, backups, discovery, rules
scripts/                        backup/restore CLIs, local-LLM setup, capacity check, release gate & doc checks
config/                         services.example.json template
agent/                          local agent config (gitignored) for browser-mode integrations
docs/                           Docker setup, release/supply-chain policy, integrations contract, SDK & roadmap
compose.yaml, Dockerfile        hardened single-container deployment (plus optional llama.cpp LLM profile)
```

There is no build system. After changing `app.js`, bump the cache-buster in
`index.html` (`<script src="app.js?v=N">`) so clients pick up the new version.

## History

- Release history: [CHANGELOG.md](CHANGELOG.md) — `v*` tags cut from `main`
  publish multi-arch images to GHCR after the release gate passes.
- `main` — current NodeDeck: authenticated Docker control plane plus the static UI.
- `legacy` — the pre-redesign portal, kept for reference.

## Contributing

Bug reports, feature ideas and pull requests are welcome — see
[CONTRIBUTING.md](CONTRIBUTING.md) for the dev setup and the checks CI runs.
Found a security problem? Please report it privately as described in
[SECURITY.md](SECURITY.md), not in a public issue.

## Support

NodeDeck is a hobby project and free to use. If it's useful in your homelab and you'd like to help cover the time and hosting behind it, you can [donate via PayPal](https://paypal.me/MichielBreur) — thank you.

## License

NodeDeck is released under the [MIT License](LICENSE) — you may use, copy,
modify and redistribute it, including commercially, as long as the copyright
and permission notice stay in place. Third-party names, logos and brand
icons shown in the dashboard (for example in `icons/`) remain the property
of their respective owners and are not covered by the MIT grant.

![NodeDeck — Self-Hosted Homelab Control Plane](icons/nodedeck-banner.jpg)

# NodeDeck — Self-Hosted Homelab Control Plane

NodeDeck is a self-hosted control plane for your home lab: one Docker container
serves the dashboard plus an authenticated JSON API, probes your services
server-side (monitoring continues while the browser is closed), persists state
in SQLite, and keeps integration secrets encrypted at rest. Accounts, roles,
an audit log, backups/restore and kiosk mode ship in the box.

**Live static demo:** <https://mwbreur.github.io/NodeDeck/> — the legacy
browser-only portal (no server, no accounts). See "Static mode" below.

![Portal admin editor](icons/admin-editor.png)

## What you get (Docker platform)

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
  with a visual IF/THEN rule editor and automatic rule evaluation/notifications.
- **Incidents and uptime reporting** — sustained-failure detection, acknowledgement,
  assignment, annotations, resolution, uptime reports and CSV/JSON export.
- **Kiosk mode** — `NODEDECK_KIOSK=1` turns the whole API read-only for wall
  displays.
- **Dashboard UI** — service cards with live status, network topology diagram,
  command palette, GitHub project cards and download links.
- **AI assistant** — an assistant panel (Admin → Assistant) with read-only
  tools, a proposal/approval workflow for changes, rate limiting and redacted
  feedback; it runs against an external OpenAI-compatible endpoint or a fully
  local model. See "AI assistant & local LLM" below.

## Quick start

```bash
git clone https://github.com/mwbreur/NodeDeck.git
cd NodeDeck
cp config/services.example.json config/services.json   # edit with your endpoints
docker compose up -d --build
docker compose ps
docker compose logs -f nodedeck
```

Open <http://127.0.0.1:8097>. On first run the setup screen creates the admin
account (`POST /api/v1/setup`); sign in and configure services. The Compose
file publishes on localhost only — put it behind a trusted reverse proxy with
TLS for remote access. `GET /api/v1/health` reports runtime and probe-worker
readiness; Docker's health check polls it.

Full configuration reference, role matrix, secret-key handling, backup/restore
walkthrough, upgrade and recovery procedures:
[docs/DOCKER_SETUP.md](docs/DOCKER_SETUP.md).

## AI assistant & local LLM (optional)

The dashboard ships an AI assistant panel (**Admin → Assistant**). It offers
read-only tools, a proposal/approval workflow for any change, rate limiting and
redacted feedback. A provider can be an external OpenAI-compatible endpoint (any
base URL + API key) or a fully local model.

**One-click local LLM — no cloud, no API key:**

```bash
scripts/setup-integrated-llm.sh
```

The script downloads a local GGUF (Qwen3-4B, Q4_K_M), starts a llama.cpp server
inside the NodeDeck Docker network (`docker compose --profile llm up -d`,
loopback-only), waits for it to become healthy, and prints the assistant panel
values. NodeDeck then reaches the model at `http://127.0.0.1:8081/v1` with no
API key — nothing leaves the machine.

Controls: `--no-start` (download only) and `--down` (stop the llm profile).
Env overrides: `LLM_REPO`, `LLM_FILE`, `LLM_PORT`, `LLM_CTX`, `LLM_IMAGE`.

## Static mode (legacy, browser-only)

The original static portal still ships in the repo and works without any
server: serve `index.html` with any static host (e.g.
`python3 -m http.server 8097`) or open it from disk. In this mode there are no
accounts — the admin panel edits cards in browser `localStorage` only, and
probes stop when the browser closes. It remains supported as a lightweight
mode; the Docker platform above is the recommended deployment.

## Layout

```
index.html, app.js, assistant-panel.js, style.css   dashboard UI (served by the container; also usable statically)
server/                         Node API server: auth, roles, probes, vault, audit, backups, discovery, rules
scripts/                        backup/restore CLI tools and static doc checks
config/                         services.example.json template
agent/                          local agent config (gitignored) for browser-mode integrations
docs/                           Docker setup, integrations contract, roadmap
compose.yaml, Dockerfile        hardened single-container deployment
```

There is no build system. After changing `app.js`, bump the cache-buster in
`index.html` (`<script src="app.js?v=N">`) so clients pick up the new version.

## History

- `main` — current NodeDeck: authenticated Docker control plane plus the static UI.
- `legacy` — the pre-redesign portal, kept for reference.
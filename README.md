![NodeDeck — Self-Hosted Homelab Control Plane](icons/nodedeck-banner.jpg)

# NodeDeck — Self-Hosted Homelab Control Plane

A single-page, dark sci-fi styled dashboard for my home lab: live service status,
network topology, GitHub projects and downloads — all in one static page with
no build step and no dependencies.

**Live site:** <https://mwbreur.github.io/NodeDeck/> (served from `main` via GitHub Pages)

![Portal admin editor](icons/admin-editor.png)

## Features

- **Services & Hosts** — a card grid of every lab service (AdGuard Home, Docker,
  Portainer, pfSense, UniFi, Synology, TrueNAS, OpenCloud, Home Assistant,
  Mattermost, Nginx Proxy Manager, Uptime Kuma, …) with per-card live status
  checks, host filter pills and a running "N services · M up" counter.
- **Network Topology** — an SVG diagram of the lab network (WAN → pfSense →
  switch → hosts) that renders from data in the page.
- **What He's Building** — pulls my public GitHub repositories through the
  GitHub API, with a curated fallback list when the API is unreachable.
- **Downloads** — quick links section.
- **Command palette** — press the palette button to jump to any section or
  service.
- **⚙ Admin panel** — add, edit and remove service cards and choose which
  GitHub repos are shown. Everything is stored per-browser in
  `localStorage` (`nodedeck-admin-v1`); the 14 built-in cards can be edited or
  removed directly (the panel works on a copy of them), and destructive
  actions ask for confirmation. No password — changes live in your browser
  only.

## Running it

It's a static site — any web server works:

```bash
git clone https://github.com/mwbreur/NodeDeck.git
cd NodeDeck
python3 -m http.server 8097
# open http://127.0.0.1:8097/
```

Opening `index.html` directly from disk also works for most features
(GitHub API cards may fall back to the curated list depending on browser
CORS/offline state).

## Layout

```
index.html   page structure + built-in card data
app.js       all logic (status polling, admin panel, GitHub fetch, topology)
style.css    theme
icons/       service icons + screenshot
```

There is no build system. After changing `app.js`, bump the cache-buster in
`index.html` (`<script src="app.js?v=N">`) so clients pick up the new version.

## History

- `main` — the current NodeDeck redesign with the admin panel.
- `legacy` — the pre-redesign portal, kept for reference.

## Docker deployment (bootstrap)

NodeDeck also has an initial self-hosted runtime: a Docker container serves the dashboard and runs server-side HTTP(S) probes while the browser is closed.

```sh
cp config/services.example.json config/services.json
docker compose up -d --build
docker compose ps
docker compose logs -f nodedeck
```

Open <http://127.0.0.1:8097>. The Compose file publishes only on localhost by default; place it behind a trusted reverse proxy for remote access.

See [Docker setup](docs/DOCKER_SETUP.md) for configuration, the read-only API, persistence and security limitations. This is a bootstrap foundation, not yet the complete authenticated control plane.

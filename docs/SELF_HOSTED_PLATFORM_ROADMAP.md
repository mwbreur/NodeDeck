# NodeDeck: self-hosted homelab control centre roadmap

## Product direction
NodeDeck should become a complete, self-hosted control centre for homelab enthusiasts: one polished place to see, arrange, understand, operate and monitor a home lab. The default installation should be a single Docker Compose deployment with a guided first-run setup. Core functionality should be free, local-first and usable without a cloud account or subscription.

This is a product and architecture roadmap, not a promise that every integration ships in the first release. Build a dependable core, then add capabilities through versioned modules/adapters.

## Status snapshot (reconciled with the shipped platform, issue #32)

Shipped on `main`:
- Docker-first core: hardened Dockerfile, compose.yaml (localhost-only publish,
  read-only root filesystem, dropped capabilities, health check), persistent
  `/data` volume, non-root runtime.
- API backend with versioned SQLite migrations (schema versions v1–v9),
  background probe scheduler and durable probe history.
- Authentication: first-run setup, sessions, roles `admin`/`operator`/`viewer`,
  rate-limited logins, CSRF Origin guard, secure headers.
- Encrypted credential vault (AES-256-GCM, masked listings, rotate/revoke/test)
  and audit log with redaction.
- Backup/restore: snapshot + checksum manifests, scheduled backups, CLI tools,
  atomic restore with confirmation, upgrade-safe migrations.
- Incident lifecycle (acknowledge/assign/annotate/resolve/reopen), uptime
  reports and JSON/CSV exports; built-in webhook notifications behind the
  admin-managed destination allowlist (issue #44).
- Host metrics collection (issue #33) with retention rollups, and the Network
  Intelligence Assistant provider adapters with approval flow (issue #52).
- Multi-architecture release pipeline (amd64/arm64), SBOM and vulnerability
  gates in CI/release.
- Opt-in discovery with CIDR allowlists, rate limits and preview; topology CRUD;
  event rules; prepared/confirmed actions; kiosk read-only mode.

Planned / experimental (phases 2, and parts of 3–5): Theme Studio, drag-and-drop
layout editor and multiple boards, notification adapters beyond the built-in
webhook (ntfy/Gotify/email), OIDC/LDAP, remote agent and community extension
SDK. The static browser portal
remains supported as a lightweight mode with clear disclosure that it cannot
monitor while the browser is closed.

## Product principles
- **One-stop experience:** dashboard, editor, monitoring, integrations, alerts, history, topology, administration and backups belong to one coherent product.
- **Self-hosted by default:** configuration and operational data stay on the user's own machine unless they explicitly configure an external integration.
- **Free core:** no feature gating for essential dashboard, themes, layout editing, history, alerts or local integrations; no mandatory hosted service.
- **Safe by default:** least privilege, explicit permissions, no secrets in browser storage, no unrestricted Docker socket or network scanning by default.
- **Useful at every scale:** work on a Raspberry Pi / mini PC and scale to a larger homelab.
- **Modular, not fragmented:** integrations and optional capabilities can be enabled independently without requiring separate products.
- **Preserve the current static mode:** existing browser-only usage remains supported as a lightweight mode, with clear disclosure that it cannot monitor while the browser is closed.

## Target installation and architecture

### Default Docker experience
Provide a maintained compose.yaml and a published versioned image. The normal install should be one application container with all essential runtime services included:
- Web UI and static assets
- HTTP API and authentication/session handling
- Background scheduler and probe workers
- Integration/adapter host
- Event/alert processing
- Persistent data layer (SQLite initially)
- Health/readiness endpoints and structured logs

Mount one persistent /data volume for the database, user configuration, encrypted secrets, history, uploaded assets and backups. Configuration is via documented environment variables and an in-app setup wizard. Publish a health check, sensible resource limits, non-root runtime, read-only root filesystem where practical, dropped Linux capabilities and graceful shutdown.

A single container is the simplest reliable first release. Do not add Redis, Kubernetes, microservices or a mandatory external database until measurements demonstrate a real need. Keep internal boundaries clean so a separate worker or PostgreSQL deployment can be added later without a rewrite.

### Optional companion services
- **Docker socket proxy:** optional, read-only and narrowly scoped for container discovery/status. Never mount the raw Docker socket into the app by default.
- **NodeDeck Remote Agent:** later optional lightweight agent for remote hosts or isolated VLANs. It initiates an outbound authenticated connection to the main NodeDeck instance; it does not expose an unauthenticated control port.
- **PostgreSQL:** optional scale-out profile after SQLite limits are measured.
- **Reverse proxy / TLS:** document Caddy, Traefik and Nginx examples; do not bundle a public tunnel or require a vendor cloud.

### Logical components
1. **Frontend:** dashboard, theme studio, visual layout editor, topology, detail pages and admin console.
2. **API:** versioned REST endpoints (and server-sent events or WebSocket updates only where justified).
3. **Scheduler/probe engine:** background checks independent of browser tabs.
4. **Integration adapters:** typed, versioned connectors with capability and permission declarations.
5. **Event engine:** state transitions, alert rules, notifications and incident timeline.
6. **Storage:** SQLite, migrations, retention policies, encrypted credential store and export/import.
7. **Operations:** health checks, diagnostics, logs, backup/restore and upgrade support.

## Feature catalogue

### 1. Dashboard and visual builder
- Drag-and-drop card placement, resizing, grid snapping, sections and collapsible groups.
- Add/remove/reorder widgets without editing JSON or YAML.
- Multiple boards: Overview, Network, Servers, Storage, Virtualization, Media, Smart Home, Security and custom boards.
- Per-board layouts and profiles for desktop, tablet, mobile and wall/kiosk displays.
- Widget library with search, categories, favourites and previews.
- Card settings: title, icon, accent, size, refresh interval, visibility, links and display density.
- Undo/redo, duplicate, copy/paste, preview mode and reset.
- Responsive layout editor with a live device preview.
- Share/export a board as a portable, sanitised template; never include secrets.

### 2. Theme Studio and visual identity
> **Status (2026-12-26):** a preset theme picker has shipped — five complete
> looks (Aurora Glass, Neo-Brutalist Press, Phosphor Terminal, Editorial Paper,
> Synthwave Neon) with an effects toggle in Admin ▸ Theme (`theme-picker.js`),
> plus the live colour studio and reset. The items below remain planned.
- Built-in presets: Midnight, Graphite, Arctic, Solarized, Amber Terminal, high-contrast dark and light.
- Live color pickers for background, surfaces, borders, text, muted text, primary/secondary accents and semantic status colors.
- Advanced controls for typography, spacing, density, corner radius, shadows, icon style and optional background.
- Live preview, apply/cancel, reset, per-board theme choice and global theme.
- Accessibility checks for contrast, focus visibility, reduced motion and color-blind-safe status indicators.
- Import/export theme packages (CSS variables plus validated metadata); community theme gallery can be added later.
- Use design tokens as the only source of truth; support custom CSS only as an advanced, explicitly unsafe/unsupported escape hatch.

### 3. Service catalogue and integrations
Ship integrations as independent adapters with consistent card/detail conventions, connection tests, health status, permission scopes, documentation and version compatibility.

Suggested integration order:
- **Core infrastructure:** Docker Engine/Compose, generic HTTP/TCP/ICMP checks, DNS, HTTP certificates/expiry and custom endpoints.
- **Virtualization and hosts:** Proxmox VE, Linux hosts via a constrained agent, TrueNAS and Synology.
- **Network:** UniFi, Omada, router/switch status, WAN reachability, DNS and device inventory.
- **Home automation:** Home Assistant and MQTT.
- **Media:** Jellyfin, Plex and related service status.
- **DNS/ad blocking:** AdGuard Home and Pi-hole.
- **Monitoring:** Uptime Kuma, Prometheus-compatible endpoints and Grafana links.
- **Storage/backup:** NAS capacity, SMART summary where safely available, backup job status.
- **Custom services:** generic JSON/API adapter, webhook source, manual service card and user-defined health checks.

Each adapter should expose only the capabilities it needs (read status, read metrics, perform action). Destructive actions must be separately permissioned and require confirmation. Do not promise full device management for an integration that only supports read-only status.

### 4. Monitoring, history and incidents
- Background monitoring continues when the browser is closed.
- Configurable probe intervals, timeout, retries and maintenance windows.
- Availability and response-time history for 24 hours, 7 days, 30 days and configurable longer retention.
- Per-service incident timeline with detected, acknowledged, resolved and maintenance states.
- Uptime calculations clearly distinguish NodeDeck-observed availability from external SLA guarantees.
- Thresholds for latency, resource usage, capacity, certificate expiry and custom adapter metrics.
- Alert deduplication, grouping, cooldowns and escalation.
- Notifications: in-app, browser push where supported, ntfy, Gotify, generic webhooks and email as a later optional adapter.
- CSV/JSON exports and status summaries.
- Per-service retention and stable immutable service IDs; changing card order must never change identity or history.

### 5. Topology and discovery
- Interactive map of hosts, containers, services, networks and dependencies.
- Manual connections and automatic relationships only when supported by trustworthy integration data.
- Search, filters, grouping by host/VLAN/site and status overlays.
- Optional discovery with explicit CIDR allowlists, rate limits, preview and opt-in confirmation.
- No silent broad network scans; no credential guessing.
- Clearly label inferred relationships versus verified integration data.

### 6. Actions and automation
- Safe quick actions: open service, copy URL, restart/redeploy only when explicitly supported and authorised.
- Action audit log, confirmation for disruptive actions and role-based permissions.
- Simple event rules: when status changes, notify; when capacity crosses threshold, alert; when maintenance starts, suppress alerts.
- Later: reusable automation recipes and scheduled actions with dry-run/preview.
- Never execute arbitrary shell commands from dashboard configuration. Any future command runner must be isolated, allowlisted and opt-in.

### 7. Administration and back office
- First-run setup wizard, admin account creation and initial board selection.
- User accounts, sessions, password reset/recovery workflow and optional OIDC/LDAP integration later.
- Roles: administrator, operator and read-only viewer (the implemented role set
  is `admin`, `operator`, `viewer`); permissions scoped to boards/integrations/actions where practical.
- Integration credential management with masked values, test connection, rotate/revoke and encrypted-at-rest storage.
- Audit log for logins, configuration changes, integration changes and actions.
- Service, widget, board, theme and user management.
- System status page: version, storage use, worker health, last successful probes, queue depth and integration errors.
- Diagnostics bundle with secrets and personal data redacted.
- Import/export, backup/restore, retention controls and migration status.
- Kiosk mode with a restricted read-only session and optional access code.

### 8. Community and extensibility
- Versioned widget and integration API with documented schemas and capability declarations.
- Community templates for boards, themes and widgets.
- Import validation, compatibility checks, provenance and explicit permissions before enabling third-party extensions.
- Start with built-in adapters and declarative widget definitions; do not execute arbitrary community JavaScript inside the server.
- Publish example integrations and a contribution guide.

### 9. Quality-of-life features
- Global search across services, hosts, boards and integrations.
- Tags, favourites, notes, maintenance annotations and custom groups.
- Keyboard shortcuts and command palette.
- Mobile-friendly interface and installable PWA where useful.
- Localization and time-zone-aware timestamps.
- Accessible navigation, keyboard operation and screen-reader labels.
- Optional read-only public status board with explicit data selection and no credential exposure.

## Security and privacy requirements
- No API keys, passwords or tokens in localStorage, URLs, exported templates or client-side source.
- Encrypt integration credentials at rest using a key supplied at deployment; document backup implications and key rotation.
- Bind the app to a private interface by default in examples; recommend TLS and trusted reverse proxy for remote access.
- Secure sessions, CSRF protection where applicable, rate limiting, secure headers and brute-force protection.
- Non-root container, minimal packages, pinned/reproducible image builds, vulnerability scanning and signed releases where feasible.
- Docker access disabled by default; if enabled, use a constrained socket proxy and read-only scopes.
- Explicit allowlists and rate limits for network discovery.
- Validate and sanitize imported themes, templates and widget definitions.
- Audit privileged actions; least privilege for every integration.
- Document threat model, exposed ports, required mounts and backup/restore process.

## Delivery plan and acceptance gates

### Phase 0 — Foundations and product contract
- Write architecture decision records and threat model.
- Define stable service IDs, data schemas, migrations and adapter contract.
- Define configuration, permissions, API versioning and compatibility policy.
- Establish CI: lint, unit tests, integration tests, container build, dependency scan and Playwright smoke tests.
- **Acceptance:** existing static dashboard still works; architecture and security decisions are documented.

### Phase 1 — Docker-first core **[largely shipped]**
- Add Dockerfile, Compose file, persistent /data, non-root runtime and health checks.
- Add API, SQLite migrations, background scheduler and durable probe history.
- Add setup wizard, authentication, sessions and initial admin console.
- Add backup/restore and upgrade-safe migrations.
- **Acceptance:** fresh install, restart, upgrade and restore work from documented commands; probes continue while browser is closed.

### Phase 2 — Customization experience
- Complete token-based Theme Studio and preset import/export.
- Build drag/drop layout editor, widget catalogue, multiple boards and responsive/kiosk profiles.
- Add undo/redo, preview and versioned configuration migration.
- **Acceptance:** a user can build and export a useful dashboard without editing files.

### Phase 3 — Integrations and topology **[partial: topology and opt-in discovery shipped server-side; adapter framework planned]**
- Add adapter framework, connection testing, permissions and error handling.
- Deliver Docker, generic checks, Proxmox, NAS, Home Assistant, Jellyfin, AdGuard/Pi-hole and selected network integrations in priority order.
- Add topology view and opt-in safe discovery.
- **Acceptance:** adapters are independently testable and cannot access capabilities outside declared scopes.

### Phase 4 — Monitoring and notifications
- Incident engine, uptime views, retention controls, maintenance windows and alert rules.
- ntfy, Gotify and webhook notifications first; email later.
- **Acceptance:** outage detection, deduplication, acknowledgement and recovery are covered by deterministic tests.

### Phase 5 — Automation and community ecosystem
- Safe action framework, audit trail and role controls.
- Template/theme/widget sharing and documented extension SDK.
- Remote agent for segmented or remote hosts.
- **Acceptance:** imported extensions are validated and permissions are visible before activation.

### Phase 6 — Hardening and release
- Multi-architecture images (amd64/arm64), reproducible builds, SBOM, vulnerability scanning and release notes.
- Performance/resource benchmarks on low-power hardware.
- Accessibility, mobile, backup/restore and upgrade test matrix.
- Documentation: quick start, configuration reference, integration guides, troubleshooting, security model and contribution guide.
- **Acceptance:** clean install and upgrade are tested on supported architectures; no critical security findings remain open.

## Initial repository work breakdown
Existing feature issues should become implementation slices under this roadmap:
- Theme Studio: #6
- Integrations and widget system: #7
- Visual layout editor and multiple boards: #8
- Alerts, uptime and incident history: #9
- CI and browser smoke coverage: #11
- Stable service identity/history migration: #12

Add dedicated issues for:
- Docker-first packaging, API/backend, persistent storage and background workers.
- Authentication, roles, encrypted secrets and audit log.
- Backup/restore, upgrades and configuration migrations.
- Adapter SDK, integration permission model and remote agent.
- Topology/discovery safety and automation/action framework.
- Release engineering, multi-architecture images and security hardening.

## Scope guardrails
- Do not rewrite the current app all at once. Preserve working features and migrate incrementally.
- Do not make PostgreSQL, Redis, Kubernetes, cloud accounts or external monitoring services mandatory.
- Do not turn the default install into a sprawling multi-container stack without a demonstrated operational benefit.
- Do not claim that a browser-open probe is continuous monitoring; background monitoring requires the server/worker.
- Do not expose raw Docker control or arbitrary shell execution as a convenience feature.
- Prioritise a stable, attractive core over a long list of shallow integrations.

## Definition of complete
A first generally useful self-hosted release is complete when a user can deploy NodeDeck with Docker Compose, create an admin account, configure services without editing code, build multiple dashboards with the visual editor, customise the look in Theme Studio, monitor services continuously, receive alerts, inspect incidents/history/topology, manage integrations securely, and back up/restore the whole configuration — all without a paid hosted dependency.

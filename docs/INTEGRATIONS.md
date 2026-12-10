# NodeDeck widget & integration contract (issue #7)

This document is the stable contract the widget system is built on. Adding an
integration means adding one manifest entry + one pure parser + one fixture;
nothing else changes.

## Widget state taxonomy

The dashboard must never confuse "can't see it" with "it is broken":

| state | meaning | typical cause |
|-------|---------|---------------|
| `up` | reachable and healthy | — |
| `degraded` | reachable, something off | some containers/nodes down, unhealthy healthcheck |
| `down` | reachable, service failing | HTTP 5xx, timeout, all-monitors-down |
| `unsupported` | endpoint/shape not usable | 401/403 (needs agent), 404 (wrong URL/version), unrecognised JSON |
| `blocked` | unreachable **from the browser** | CORS or network — use the local agent |
| `disabled` | not enabled by the user | toggle off |

`blocked` and `unsupported` are distinct from `down`: a blocked integration is
an infrastructure problem (fixable by the agent), unsupported is a config
problem (fixable by the URL/auth), down is a service problem.

## Widget interface

Every integration in the manifest implements:

```js
{
  id: string,            // stable, kebab-case
  name: string,          // display name
  docsUrl: string,       // vendor API docs ('' if none)
  statusPath: string,    // appended to base URL (direct mode)
  parse: fn(json) -> { state, summary, details } | null,
  requiresAgent: boolean // session-auth vendors: route through the agent
}
```

`parse` is **pure and defensive**: unknown fields ignored, missing fields
degrade the summary, unrecognised shapes return `null` (→ `unsupported`).
It never throws.

## Failure isolation

`probeAll()` runs every enabled integration independently; each probe resolves
to a result object and never rejects. One failing integration can never break
the others or the dashboard.

## Credential-safe design

- Credentials **never** appear in page source, URLs, or localStorage.
- Tokens live only in `agent/config.json` (gitignored).
- The browser talks to the local agent (`agent/agent.js`), which injects
  tokens server-side. Base URLs are not secrets and may be stored in
  localStorage under `nodedeck.integrations.v1`.

## Initial integrations (manifest)

| id | vendor | status endpoint | mode |
|----|--------|-----------------|------|
| `docker` | Docker / Compose | `/containers/json` | direct or agent |
| `proxmox` | Proxmox VE | `/api2/json/cluster/status` | direct or agent |
| `truenas` | TrueNAS | `/api/v2.0/system/general` | direct or agent |
| `homeassistant` | Home Assistant | `/api/` | direct or agent |
| `adguard` | AdGuard Home | `/control/stats` | direct or agent |
| `pihole` | Pi-hole | `/api.php?summaryRaw` (v5) | direct or agent |
| `jellyfin` | Jellyfin | `/System/Info` | direct or agent |
| `synology` | Synology | — | **agent only** (session auth) |
| `uptimekuma` | Uptime Kuma | — | **agent only** (websocket/session) |
| `generic` | any JSON endpoint | user-set | direct or agent |

Synology and Uptime Kuma need session auth the browser cannot hold; they are
routed through the agent and parsed with the **generic contract** below.
Agent-side vendor adapters for them are the next increment.

## Generic widget contract

Any JSON endpoint can be surfaced by returning:

```json
{ "status": "up|degraded|down", "summary": "text", "details": [{ "label": "k", "value": "v" }] }
```

The agent normalises session-auth vendors into this shape, so one parser
(`parseGeneric`) covers them.

## Adapter capabilities & permissions (issue #18)

Every manifest entry declares what it can do, and the SDK enforces it:

- `capabilities: { status, metrics, actions: [] }` — what the adapter supports.
- `permissions: [...]` — the data/hosts it touches.

`canDo(id, cap)` / `requireCapability(id, cap)` gate calls: an adapter cannot
invoke a capability it did not declare (it throws). All built-in adapters are
read-only (`actions: []`), so `action` is always rejected. This is the SDK
boundary that keeps adapters from over-reaching.

## Security (issue #18)

- **Credentials never reach the browser.** Settings carry only base URLs,
  toggles and the agent URL; `migrateSettings` drops any secret fields. Vendor
  tokens live only in the gitignored `agent/config.json`.
- **Probe isolation.** `probeAll` resolves even when one adapter fails or times
  out — a single bad adapter is marked `blocked` and never blocks the others.
- **Agent pairing.** Set `pairingToken` in `agent/config.json`; callers must
  present it as `Authorization: Bearer <token>`. Empty = open (backward compat).
  Revocation = remove/rotate the token and restart.

## Adding an integration

1. Add a manifest entry in `integrations.js` (`INTEGRATIONS`).
2. Write a pure `parse*` function returning `{ state, summary, details }` or `null`.
3. Add a fixture + tests in `tests/integrations.test.js`.
4. If the vendor needs session auth, set `requiresAgent: true` and document the
   agent config in `agent/config.example.json`.

## Tests

`tests/integrations.test.js` covers every parser with mock fixtures, the
classifier mapping, probe isolation, and settings migration/sanitisation.
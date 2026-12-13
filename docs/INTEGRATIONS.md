# NodeDeck widget & integration contract (issue #7)

This document is the stable contract the widget system is built on. Adding an
integration means adding one manifest entry + one pure parser + one fixture;
nothing else changes.

## Where this contract applies

This document describes the **browser-side widget system** and its local agent
(issues #7/#18/#24/#25): the static page probes integrations directly or routes
session-auth vendors through `agent/agent.js`, and settings live in browser
localStorage. On the authenticated Docker platform (issue #32) the picture is
different: probes run server-side, vendor credentials belong in the server's
encrypted credential vault (admin-only, keyed by `NODEDECK_SECRET_KEY`), and
there is no localStorage settings store. Server-side integration adapters are
**planned/experimental**, not shipped; until they land, Docker-platform service
monitoring is driven by `config/services.json` and the probe scheduler.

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

In browser mode `blocked` means unreachable **from the browser**; under
server-side probing the same state means unreachable from the NodeDeck server
(and the fix is network configuration, not the local agent).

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
- In browser mode, tokens live only in `agent/config.json` (gitignored); base
  URLs are not secrets and may be stored in localStorage under
  `nodedeck.integrations.v1`.
- On the Docker platform, tokens instead live in the encrypted credential
  vault; `agent/config.json` (path overridable via `NODEDECK_AGENT_CONFIG_FILE`)
  is bundled into backups as an encrypted sidecar when present, never in
  plaintext.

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

### Agent origin allowlist & response bounds (issues #24/#25)

These apply to the local agent used by the browser-mode widget system; the
Docker API has its own session/CSRF posture (see DOCKER_SETUP.md).

- **`allowedOrigins`** (array, optional). Empty or absent keeps the interim
  wildcard (`Access-Control-Allow-Origin: *`) for backward compatibility.
  When set, only **exact** matches pass; every response carries `Vary: Origin`
  and a rejected Origin gets 403 **without being reflected back**. Preflights
  answer 204 advertising only `GET` and `Authorization`. An opaque `null`
  origin (pages served from `file://`) passes **only** if `"null"` is listed
  explicitly. Non-browser callers without an Origin header are unaffected.
- **Remote access:** serve the dashboard page and the agent from the same
  origin (reverse proxy), or list the page's exact origin(s) in
  `allowedOrigins`. Do not expose the agent publicly while the wildcard is
  still in effect.
- **`maxResponseBytes`** (number, optional; default 1 MiB; per-integration
  override `integrations.<id>.maxResponseBytes`). The bound is enforced
  **while streaming**: chunked responses are cancelled as soon as they exceed
  the limit, and an oversized `Content-Length` is rejected before the body is
  read — a faulty or compromised upstream cannot make the agent buffer
  unbounded memory. Oversized or failed upstreams surface as 502.
- **Browser pairing:** the integrations panel accepts a pairing token typed
  into the page. It lives only in that page's memory — never in localStorage,
  never in settings — and is sent as `Authorization: Bearer <token>` on agent
  probes. It is discarded on reload; retype it, or serve the page from the
  same origin as the agent.

## Adding an integration

1. Add a manifest entry in `integrations.js` (`INTEGRATIONS`).
2. Write a pure `parse*` function returning `{ state, summary, details }` or `null`.
3. Add a fixture + tests in `tests/integrations.test.js`.
4. If the vendor needs session auth, set `requiresAgent: true` and document the
   agent config in `agent/config.example.json`.

## Tests
## Host metrics endpoints (issue #33)

Opt-in host telemetry over the same pairing-token-gated HTTP surface as
`/status/*`. Enabled with `config.metrics.enabled = true` in the agent config;
when disabled the paths 404 like any unknown route.

- `GET /metrics/capabilities` — `{ protocolVersion: 1, enabled: true, capabilities: [{ name, unit, elevated }] }`
- `GET /metrics/sample` — `{ protocolVersion: 1, collectedAt: <ISO>, metrics: { <name>: { value, unit, unavailable } } }`

Metric names: `cpu_load` (ratio), `memory` (bytes), `filesystem` (bytes),
`network` (bytes-per-s), `uptime` (seconds), `temperature` (celsius, elevated).
`config.metrics.names` restricts the set (empty array = all six);
`config.metrics.paths` overrides per-metric source files. Hard rule:
`value === null` exactly when `unavailable === true` — sensors are never
coerced to 0. Network rates need two polls for a baseline; counter resets
report null rather than a bogus delta.

Least privilege: readers only open whitelisted sysfs/procfs paths and run
read-only commands; no credentials appear in payloads or logs. Temperature may
require readable hwmon/sysfs thermal files — grant read access only where
needed, or omit `temperature` from `names`. The server stores raw rows with
NULL for unavailable sensors and rolls them up hourly/daily with retention
pruning (24 h raw / 7 d hour / 90 d day).


`tests/integrations.test.js` covers every parser with mock fixtures, the
classifier mapping, probe isolation, and settings migration/sanitisation.

## Community integration SDK (issue #37)

Server-side integrations no longer have to be hand-written into core files:
the community SDK (`sdk/sdk.js`) runs locally installed, explicitly approved
packages behind a capability-gated adapter contract with checksum verification.
The developer guide, manifest/widget schemas and the sample integration live in
`docs/SDK.md` and `examples/sample-integration/`; the contract harness is
`tests/sdk-contract.test.js`. The built-in browser widgets described above
remain the shipped path; the SDK is the approved-package path for new services.
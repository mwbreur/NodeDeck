# NodeDeck integration agent

The local agent holds credentials **locally** and proxies vendor APIs, so the
browser never sees tokens and never hits CORS walls.

## Run

```bash
cp agent/config.example.json agent/config.json   # then fill in real values
node agent/agent.js                              # listens on 127.0.0.1:8792
```

Then in the NodeDeck admin → Integrations panel, set the **Local agent URL**
to `http://127.0.0.1:8792`. Probes are routed through the agent instead of
directly from the browser.

## Endpoints

| Endpoint | Result |
|----------|--------|
| `GET /health` | `{ ok: true, integrations: [ids] }` |
| `GET /status/:id` | vendor JSON passthrough for the configured integration |

## Config shape (`agent/config.json`, gitignored)

```json
{
  "port": 8792,
  "host": "127.0.0.1",
  "pairingToken": "",
  "integrations": {
    "docker": { "baseUrl": "http://127.0.0.1:2375", "statusPath": "/containers/json" },
    "proxmox": {
      "baseUrl": "https://pve.example:8006",
      "statusPath": "/api2/json/cluster/status",
      "authHeader": { "name": "Authorization", "value": "Bearer …" }
    }
  }
}
```

- `token` → sent as `Authorization: Bearer <token>`.
- `authHeader` → arbitrary header (e.g. TrueNAS `X-Auth-Api-Key`, Pi-hole `X-Auth-Password`).
- `timeoutMs` → upstream timeout (default 8000).

## Security

- `agent/config.json` is **gitignored** — never commit tokens.
- Tokens are injected server-side and never logged, never sent to the browser.
- The agent binds to `127.0.0.1` by default; only expose it deliberately (e.g. behind a reverse proxy with auth).
- **Pairing (issue #18):** set `pairingToken` in `config.json`; every caller must
  send `Authorization: Bearer <token>`. Empty = open (backward compatibility).
- **Revocation:** remove or rotate `pairingToken` and restart the agent. The
  check is constant-time-ish, so it does not leak the token via timing.
- Upstream HTTP status is passed through, so the browser's classifier still maps
  401/403 → `unsupported`, 404 → `unsupported`, 5xx → `down`.
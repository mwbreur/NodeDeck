# NodeDeck Docker setup (bootstrap)

This is the first Docker runtime foundation. It serves the existing NodeDeck UI and adds a small read-only API plus server-side HTTP(S) probes that continue while the browser is closed. It is not yet the complete authenticated control plane described in the platform roadmap.

## Requirements

- Docker Engine with Compose v2
- A machine on the network that can reach the services you want to monitor

## Start

From the repository root:

```sh
cp config/services.example.json config/services.json\ndocker compose up -d --build
docker compose ps
docker compose logs -f nodedeck
```

Open <http://127.0.0.1:8097>.

Copy the example configuration, then edit your local copy with your own endpoints. The configuration is mounted read-only inside the container; probe history is stored in the persistent data volume.

Example service configuration:

```json
[
  {
    "id": "router",
    "name": "Router",
    "url": "http://192.168.1.1/",
    "intervalMs": 60000
  }
]
```

Service IDs are stable identifiers. Keep them unchanged when renaming or rearranging cards. URLs must be HTTP(S), and credentials must not be embedded in URLs. Intervals are clamped to 15–300 seconds.

## Bootstrap API

- `GET /api/v1/health` — runtime and worker status
- `GET /api/v1/services` — configured service definitions
- `GET /api/v1/status` — latest probe results

The API is deliberately read-only in this first slice. Configuration is file-based until authentication, role enforcement and encrypted secret storage are implemented. Do not expose an unauthenticated write API.

## Network exposure and security

Compose binds to localhost only (`127.0.0.1:8097`). For remote access, put it behind a trusted reverse proxy with TLS and appropriate access controls. Do not change the binding to all interfaces on an untrusted network.

The container runs as the unprivileged `node` user, drops Linux capabilities, uses a read-only root filesystem and stores mutable state under the persistent `/data` volume. It does not mount the Docker socket and does not execute host commands.

The probe worker requests the URLs explicitly entered by the administrator. Only configure endpoints on networks you own or are authorised to monitor.

## Current limitations

- The existing browser dashboard still uses its original browser-side display/probe path; API-driven dashboard rendering is a later migration.
- The backend stores bounded probe history as JSON files per service, not SQLite yet. SQLite and schema migrations are an early follow-up once the persistence contract and tests are established.
- No user authentication, roles, encrypted credentials, notifications, integration adapters or visual editor are included in this bootstrap.
- The Compose file mounts `config/services.json` read-only. Keep this file private if it contains internal hostnames or addresses; do not commit your personal configuration.

For the full target architecture and delivery gates, see [SELF_HOSTED_PLATFORM_ROADMAP.md](SELF_HOSTED_PLATFORM_ROADMAP.md).

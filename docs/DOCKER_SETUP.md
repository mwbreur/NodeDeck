# NodeDeck Docker setup (bootstrap)

This is the first Docker runtime foundation. It serves the existing NodeDeck UI and adds a small API — status reads plus backup/restore operations — and server-side HTTP(S) probes that continue while the browser is closed. It is not yet the complete authenticated control plane described in the platform roadmap.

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

- `GET /api/v1/health` — runtime and worker status, including probe-worker readiness (`workerReady`), cycle counters (`cycles`, `lastCycleAt`) and the applied `schemaVersion`
- `GET /api/v1/services` — configured service definitions
- `GET /api/v1/status` — latest probe results

Service configuration remains file-based until authentication, role enforcement and encrypted secret storage are implemented. Beyond the read endpoints above, the API exposes backup/restore operations (see "Backups and restore" below); there is still no write API for configuration. Do not expose the stack unauthenticated on an untrusted network.

`workerReady` reports whether the server-side probe scheduler has completed its first cycle and is ticking. It flips from `false` to `true` within a few seconds of startup; Docker's health check and any orchestrator readiness gate can treat a non-ready worker as "not yet usable". Probe history is bounded per service (300 samples) and pruned automatically.

## Network exposure and security

Compose binds to localhost only (`127.0.0.1:8097`). For remote access, put it behind a trusted reverse proxy with TLS and appropriate access controls. Do not change the binding to all interfaces on an untrusted network.

The container runs as the unprivileged `node` user, drops Linux capabilities, uses a read-only root filesystem and stores mutable state under the persistent `/data` volume. It does not mount the Docker socket and does not execute host commands.

The probe worker requests the URLs explicitly entered by the administrator. Only configure endpoints on networks you own or are authorised to monitor.

The Compose file also caps resources (`cpus: '0.50'`, `memory: 256M`). The bootstrap runtime is one Node process doing small HTTP probes and SQLite writes, so half a CPU and 256 MB are ample while keeping the stack polite on shared, low-power homelab hardware.

## Runtime configuration

| Environment variable | Default | Purpose |
|---|---|---|
| `NODEDECK_DATA_DIR` | `./data` | Directory holding the SQLite database (`nodedeck.db`, WAL mode) |
| `NODEDECK_SERVICES_FILE` | `<NODEDECK_DATA_DIR>/services.json` | Optional mounted service configuration file |
| `PORT` | `8097` | Listen port |
| `HOST` | `127.0.0.1` | Bind address (Compose overrides to `0.0.0.0` inside the container; the port publish stays localhost-only) |
| `NODEDECK_BACKUP_DIR` | `<NODEDECK_DATA_DIR>/backups` | Backup directory (snapshots + manifests); inside the persistent volume under Docker |
| `NODEDECK_BACKUP_KEEP` | `7` | Number of backups kept; older sets are pruned automatically |
| `NODEDECK_BACKUP_INTERVAL_MS` | `0` (off) | When positive, scheduled snapshots run every this many milliseconds |

Persistence is SQLite via Node's built-in `node:sqlite` module — no external dependencies. The schema is versioned: a `schema_migrations` table records applied versions, each migration runs inside its own transaction, and a failing migration rolls back completely so the database stays at the previous version. Current schema version: 1 (services, bounded history_samples, meta).

Configuration semantics: when `config/services.json` is mounted, it is validated and seeded into the database; editing the file (mtime change) re-seeds it on the next start. When no file is mounted, the database is authoritative and keeps whatever was last persisted.

## Backups and restore

A backup is a consistent single-file SQLite snapshot (`VACUUM INTO`) paired with a JSON manifest carrying a SHA-256 checksum, byte size, schema version, app version and creation time. When `agent/config.json` exists it is bundled beside the snapshot as an encrypted sidecar; the encryption key lives outside NodeDeck. Under Docker, backups land inside the persistent `/data` volume, so they survive container rebuilds — copy them off-host too for real durability.

### API operations

- `GET /api/v1/backups` — list valid backups, newest first
- `POST /api/v1/backups` with an empty body — take a snapshot now, then prune to `NODEDECK_BACKUP_KEEP`
- `POST /api/v1/backups` with a raw `.db` body — import an external snapshot into the backup directory (capped at 64 MiB); it is validated before adoption
- `GET /api/v1/backups/<file>` — download a snapshot (exact name match against the listing; path traversal cannot resolve)
- `POST /api/v1/restore` with `{"name": "<dbFile>"}` — atomic restore into the data directory; the probe scheduler pauses for the swap. Restart the instance afterwards to load the restored file.

Validation refuses checksum or size mismatches, failed integrity checks, foreign manifests, snapshots without a schema version, and schemas newer than the running app (`SCHEMA_TOO_NEW` — upgrade NodeDeck before restoring such a backup). Restoring a backup that bundles encrypted integration secrets is refused unless `NODEDECK_SECRET_KEY` is set, so secrets are never silently lost.

### Command-line tools

```sh
node scripts/backup.js [--out DIR] [--keep N]   # snapshot + manifest, pruned to keep
node scripts/backup.js list                     # table of existing backups
node scripts/restore.js <backup.db> [--data-dir DIR] [--allow-no-secrets]
```

Stop the running instance before a CLI restore. `--allow-no-secrets` explicitly acknowledges restoring without access to encrypted integration secrets. Both tools honour `NODEDECK_DATA_DIR` / `NODEDECK_BACKUP_DIR` with the same defaults as the server.

### Scheduled backups

Set `NODEDECK_BACKUP_INTERVAL_MS` to a positive number of milliseconds and the server takes snapshots on a timer: each tick opens a fresh connection, snapshots and prunes to `NODEDECK_BACKUP_KEEP`. Tick errors are logged and never crash the process. Off by default.

## Current limitations

- The existing browser dashboard still uses its original browser-side display/probe path; API-driven dashboard rendering is a later migration.
- No user authentication, roles, encrypted credentials, notifications, integration adapters or visual editor are included in this bootstrap.
- The Compose file mounts `config/services.json` read-only. Keep this file private if it contains internal hostnames or addresses; do not commit your personal configuration.

For the full target architecture and delivery gates, see [SELF_HOSTED_PLATFORM_ROADMAP.md](SELF_HOSTED_PLATFORM_ROADMAP.md).

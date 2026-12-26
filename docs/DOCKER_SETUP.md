# NodeDeck Docker setup

NodeDeck's Docker runtime is the authenticated self-hosted control plane: one
container serves the dashboard UI plus a versioned JSON API (`/api/v1/...`)
with account sessions and server-side roles, background HTTP(S) probes that
keep running while the browser is closed, SQLite persistence, an encrypted
credential vault, an audit log, and backup/restore operations. This guide
covers install, first run, configuration, upgrades and recovery.

## Requirements

- Docker Engine with Compose v2
- A machine on the network that can reach the services you want to monitor

## Start

From the repository root:

```sh
cp config/services.example.json config/services.json
docker compose up -d --build
docker compose ps
docker compose logs -f nodedeck
```

Open <http://127.0.0.1:8097>. The authenticated, read-only `GET /api/v1/selftest` endpoint runs
NodeDeck's deterministic self-test checks for SQLite integrity/schema,
data-directory access, service configuration, scheduler health, probe-result
freshness, notification queue state and backup freshness. It requires an
operator or admin session. The report deliberately omits service names and
target URLs; checks that cannot be performed are marked `not_tested`, not
reported as successful. This first self-test milestone has no AI dependency
and does not run additional network probes or change configuration.

A copyable variant, `GET /api/v1/selftest/export` (operator/admin), returns the
same report through the central redaction layer with 'remote' scope, so it is
safe to share outside the deployment.

`GET /api/v1/health` reports runtime and
probe-worker readiness (`workerReady`), cycle counters (`cycles`,
`lastCycleAt`) and the applied `schemaVersion`; Docker's health check polls it
and treats a non-ready worker as "not yet usable". `workerReady` flips from
`false` to `true` within a few seconds of startup.

Copy the example configuration, then edit your local copy with your own
endpoints. The configuration is mounted read-only inside the container; probe
history is stored in the persistent data volume.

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

Service IDs are stable identifiers. Keep them unchanged when renaming or
rearranging cards. URLs must be HTTP(S), and credentials must not be embedded
in URLs. Intervals are clamped to 15–300 seconds. Probe history is bounded per
service (300 samples) and pruned automatically.

Entries may also carry an optional `probeType` (`http`, `tcp` or `dns`; default
`http`) so non-HTTP targets such as SSH ports or DNS servers are probed with
the matching checker. Invalid values are rejected at configuration validation.

## First-run walkthrough (tested path)

1. **Install** — as above; wait until `workerReady: true` shows up in
   `/api/v1/health`.
2. **Create the admin account** — first run only, via the UI setup screen or:

   ```sh
   curl -s -X POST http://127.0.0.1:8097/api/v1/setup \
     -H 'Content-Type: application/json' \
     -d '{"username":"admin","password":"pick-a-long-password"}'
   ```

   Username `[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}`, password 10–200 characters.
   Once any account exists, setup closes (`SETUP_CLOSED`).
3. **Configure services** — edit `config/services.json`, then
   `docker compose restart nodedeck` so the file re-seeds into the database.
   Verify with `curl -s http://127.0.0.1:8097/api/v1/status`.
4. **Take the first backup** — sign in and snapshot (a cookie jar keeps the
   session for curl):

   ```sh
   curl -s -c /tmp/nd.jar -X POST http://127.0.0.1:8097/api/v1/login \
     -H 'Content-Type: application/json' \
     -d '{"username":"admin","password":"..."}'
   curl -s -b /tmp/nd.jar -X POST http://127.0.0.1:8097/api/v1/backups
   curl -s -b /tmp/nd.jar http://127.0.0.1:8097/api/v1/backups
   ```

   Or run `node scripts/backup.js` against the same data directory. The curl
   examples work because non-browser requests without an `Origin` header pass
   the CSRF guard; browser requests must come from the deployment's own origin
   (or an origin listed in `NODEDECK_TRUSTED_ORIGINS`).

## API namespaces

Public and read-only (the Docker health check and CI depend on them):

- `GET /api/v1/health` — runtime and worker status
- `GET /api/v1/services` — configured service definitions
- `GET /api/v1/status` — latest probe results

Everything else requires an authenticated session; mutations additionally
require a server-side role check:

- `POST /api/v1/setup`, `POST /api/v1/login`, `POST /api/v1/logout`, `GET /api/v1/session`
- `GET`/`POST /api/v1/backups`, `GET /api/v1/backups/<file>`, `POST /api/v1/restore`
- `GET`/`PUT`/`DELETE /api/v1/vault`, `POST /api/v1/vault/<name>/test`, `GET /api/v1/audit`
- Namespaces: `topology`, `discovery`, `actions`, `rules` and `incidents` — reads
  need any authenticated session; mutations need operator/admin, except discovery
  runs and incident retention pruning, which are admin-only.
- Incidents: `GET /api/v1/incidents`, `GET /api/v1/incidents/<id>`,
  `POST /api/v1/incidents/<id>/acknowledge|assign|annotate|resolve|reopen`,
  `GET /api/v1/incidents/report/uptime?from=<ISO>&to=<ISO>`,
  `GET /api/v1/incidents/export?format=json|csv`, and admin-only
  `POST /api/v1/incidents/prune`.
- Issue #33 namespace: `metrics` — `GET /api/v1/metrics/latest`,
  `GET /api/v1/metrics/history` (tiers `raw`/`hour`/`day`) and
  `GET /api/v1/metrics/capabilities` need any authenticated session;
  `POST /api/v1/metrics/collect` and `POST /api/v1/metrics/downsample` need
  operator/admin. Unavailable sensors are stored as null, never 0; retention
  prunes raw rows after 24 h, hourly rollups after 7 days, daily rollups
  after 90 days. Collection is driven by the probe-cycle hook when
  `NODEDECK_METRICS_ENABLED=true`.
- Issue #52 namespace: `assistant` — `GET /api/v1/assistant/status` and
  `GET /api/v1/assistant/settings` need any authenticated session; changing
  provider settings requires admin. `POST /api/v1/assistant/ask` (operator/admin,
  rate-limited per account), `GET /api/v1/assistant/capacity` (operator/admin)
  and `POST /api/v1/assistant/proposals/preview|approve|apply` (operator/admin);
  server-verified approvals at `/api/v1/assistant/selftest/approve|revoke`
  (admin) and `/api/v1/assistant/selftest/status` (operator/admin); feedback
  `POST` (operator/admin) and `GET` (admin). Provider modes: disabled (default),
  ollama, integrated (local llama-server) and openai-compatible.

Service configuration remains file-based; there is still no write API for
configuration. Do not expose the stack unauthenticated on an untrusted network.

## Accounts, roles and secrets

- `POST /api/v1/setup` with `{"username", "password"}` — first-run admin
  creation; closed once any account exists (`SETUP_CLOSED`).
- `POST /api/v1/login` with `{"username", "password"}` — returns `{account}`
  and sets an HttpOnly, SameSite=Strict session cookie (Secure when served over
  HTTPS or `NODEDECK_SECURE_COOKIES=1`). Failed logins are audited and
  rate-limited per IP+username (10 attempts per 15-minute window →
  `RATE_LIMITED`).
- `POST /api/v1/logout` — invalidates the session server-side.
- `GET /api/v1/session` — who you are (`{authenticated, account}`) or null.

Roles are enforced server-side, never only hidden in the UI. The database
constrains accounts to exactly three roles: `admin`, `operator`, `viewer`.

| Capability | viewer | operator | admin |
|---|---|---|---|
| Public reads (`/api/v1/health`, `/api/v1/services`, `/api/v1/status`) | public | public | public |
| Session identity (`/api/v1/session`) | ✓ | ✓ | ✓ |
| Topology / actions / rules reads; discovery allowlist read | ✓ | ✓ | ✓ |
| Backup list / create / import / download | ✗ | ✓ | ✓ |
| Discovery preview | ✗ | ✓ | ✓ |
| Topology / actions / rules mutations | ✗ | ✓ | ✓ |
| Incident reads, uptime reports and exports | ✓ | ✓ | ✓ |
| Incident lifecycle operations | ✗ | ✓ | ✓ |
| Incident retention pruning | ✗ | ✗ | ✓ |
| Discovery run | ✗ | ✗ | ✓ |
| Restore | ✗ | ✗ | ✓ |
| Credential vault | ✗ | ✗ | ✓ |
| Audit log | ✗ | ✗ | ✓ |

Notes: the action registry enforces its own per-action roles during
prepare/execute, so individual actions may demand more than the namespace
gate. Restore additionally demands `confirm` equal to the backup name —
privileged destructive actions always require explicit confirmation. With
`NODEDECK_KIOSK=1` every mutating endpoint except logout answers 403 regardless
of role.

Credential vault (admin-only):

- `GET /api/v1/vault` — masked entries only (`name`, `kind`, `updatedAt`,
  `revoked`); plaintext and ciphertext never leave the server.
- `PUT /api/v1/vault/<name>` with `{"kind", "value"}` — store or rotate a
  secret (AES-256-GCM at rest, key derived from `NODEDECK_SECRET_KEY` via
  scrypt). Rotation overwrites the ciphertext and clears revocation.
- `DELETE /api/v1/vault/<name>` — revoke; revoked entries refuse decryption.
- `POST /api/v1/vault/<name>/test` — decrypt round-trip check returning
  `{ok, checkedAt}`; the value itself is never returned.

Audit log (admin-only): `GET /api/v1/audit?limit=&before=` — newest-first page
of authentication, vault, backup and restore events. Details are redacted
before storage: any key matching pass/secret/token/key/credential/auth is
replaced with `[redacted]` at any depth, and serialized details are capped.

The assistant stores its non-secret settings in `meta` (`assistant_mode`,
`assistant_base_url`, `assistant_model`); an OpenAI-compatible API key lives in
the encrypted vault as entry `assistant-api-key` and is decrypted only inside
adapter calls — it never appears in settings, logs or HTTP responses.

Hardening: state-changing requests are rejected when their `Origin` header does
not belong to this deployment (plus `NODEDECK_TRUSTED_ORIGINS` allowlist;
requests without an Origin header come from non-browser clients and pass); JSON
bodies are bounded at 4 KiB; responses carry `nosniff`, `no-store` and
`X-Frame-Options: DENY`. Without `NODEDECK_SECRET_KEY` the vault refuses
reads/writes loudly rather than storing anything unprotected. OIDC is a planned
later extension, not a setup requirement.

## Runtime configuration

| Environment variable | Default | Purpose |
|---|---|---|
| `NODEDECK_DATA_DIR` | `./data` | Directory holding the SQLite database (`nodedeck.db`, WAL mode) |
| `NODEDECK_SERVICES_FILE` | `<NODEDECK_DATA_DIR>/services.json` | Optional mounted service configuration file |
| `NODEDECK_AGENT_CONFIG_FILE` | `<repo>/agent/config.json` | Agent config bundled into backups as an encrypted sidecar when present |
| `NODEDECK_SESSION_TTL_MS` | `43200000` (12 h) | Session lifetime |
| `NODEDECK_TRUSTED_ORIGINS` | empty | Comma-separated extra Origin values accepted by the CSRF guard |
| `NODEDECK_TRUSTED_PROXIES` | empty | Comma-separated peer socket addresses (exact match) whose `X-Forwarded-For` header is trusted for login throttling and audit IPs; on direct connections the header is ignored |
| `NODEDECK_WEBHOOK_ALLOWLIST` | empty | Comma-separated hosts/IPs administrators approve for webhook delivery; internal addresses (loopback, RFC1918, link-local/metadata, CGNAT, IPv6 ULA) are blocked unless listed |
| `NODEDECK_SECURE_COOKIES` | auto | `1` forces Secure session cookies even behind a TLS-terminating proxy |
| `NODEDECK_KIOSK` | off | `1`/`true` makes the whole API read-only (logout allowed) |
| `NODEDECK_BACKUP_DIR` | `<NODEDECK_DATA_DIR>/backups` | Backup directory (snapshots + manifests); inside the persistent volume under Docker |
| `NODEDECK_BACKUP_KEEP` | `7` | Number of backups kept; older sets are pruned automatically |
| `NODEDECK_BACKUP_INTERVAL_MS` | `0` (off) | When positive, scheduled snapshots run every this many milliseconds |
| `NODEDECK_MONITOR_PORT` | `8097` (falls back to `PORT`) | Port of the live NodeDeck instance; `scripts/restore.js` TCP-probes it and refuses to restore while an instance is listening (issue #79) |
| `NODEDECK_DISCOVERY_ENABLED` | off | Discovery runs only when exactly `1` |
| `NODEDECK_DISCOVERY_ALLOWLIST` | empty | Comma-separated IPv4 CIDR/IP entries discovery may touch; bare IPs mean /32 |
| `NODEDECK_DISCOVERY_MIN_INTERVAL_MS` | `60000` | Minimum spacing between completed discovery runs |
| `NODEDECK_SECRET_KEY` | unset | Encryption key for the credential vault and backup secret sidecars; required for vault reads/writes |
| `HOST` | `127.0.0.1` | Bind address (Compose overrides to `0.0.0.0` inside the container; the port publish stays localhost-only) |
| `PORT` | `8097` | Listen port |
| `NODEDECK_METRICS_ENABLED` | `false` | Opt-in host metrics collection from the integration agent's `/metrics` endpoints (issue #33) |
| `NODEDECK_METRICS_AGENT_URL` | `http://127.0.0.1:8792` | Base URL of the agent whose host metrics are polled |
| `OLLAMA_BASE_URL` | `http://127.0.0.1:11434` | Ollama endpoint for the Network Intelligence Assistant and `scripts/assistant-capacity.js` |
| `OLLAMA_CONTEXT_LENGTH` | `8192` | Ollama server context window; the capacity report caps model recommendations at this value |
| `NODEDECK_METRICS_SERVICE_ID` | `host-agent` | Service id stored for collected metric rows |
| `NODEDECK_BENCH_TIERS` | `small,medium,large` | Comma-separated tiers run by `npm run bench` scale benchmark (issue #39) |
| `NODEDECK_BENCH_OUT` | `reports/baseline.json` | JSON baseline report path written by the benchmark |
| `NODEDECK_CSP_EXTRA_ORIGINS` | empty | Comma-separated extra origins appended to the Content-Security-Policy allowlist (issue #98) |
| `NODEDECK_CSP_REPORT_ONLY` | off | `1`/`true` ships the tightened CSP report-only and POSTs violations to `/api/v1/csp-report` instead of enforcing (issue #98) |
| `NODEDECK_NTFY_URL` | empty | Base URL of the ntfy delivery adapter; notifications are sent only when set (issue #97) |
| `NODEDECK_NTFY_TOPIC` | `nodedeck` | Default ntfy topic per channel entry |
| `NODEDECK_NTFY_PRIORITY` | unset | Numeric ntfy priority override (Urgent/High/… as integer) |
| `NODEDECK_NTFY_TOKEN` | null | Bearer token for ntfy; the vault secret `notify-ntfy-token` takes precedence |
| `NODEDECK_GOTIFY_URL` | empty | Base URL of the Gotify delivery adapter (issue #97) |
| `NODEDECK_GOTIFY_PRIORITY` | unset | Numeric Gotify priority override |
| `NODEDECK_GOTIFY_TOKEN` | null | App token for Gotify; the vault secret `notify-gotify-token` takes precedence |
| `NODEDECK_SMTP_HOST` | empty | SMTP relay host; the email adapter activates only when set (issue #97) |
| `NODEDECK_SMTP_PORT` | `587` | SMTP port |
| `NODEDECK_SMTP_STARTTLS` | on | Set `false` to disable STARTTLS negotiation |
| `NODEDECK_SMTP_USER` | null | SMTP username for AUTH |
| `NODEDECK_SMTP_PASS` | null | SMTP password; the vault secret `notify-smtp-password` takes precedence |
| `NODEDECK_SMTP_FROM` | empty | Envelope sender address |
| `NODEDECK_SMTP_TO` | empty | Comma-separated recipient addresses |
| `NODEDECK_AGENT_DISCOVERY_CIDRS` | empty | Comma-separated CIDR/IP allowlist bounding remote-agent auto-discovery probes (issue #95) |

Persistence is SQLite via Node's built-in `node:sqlite` module — no external
dependencies. The schema is versioned: a `schema_migrations` table records
applied versions, each migration runs inside its own transaction, and a failing
migration rolls back completely so the database stays at the previous version.
Current schema version: 13.

- v1: `services`, bounded `history_samples`, `meta`
- v2: `accounts`, `sessions`, `vault_entries`, `audit_log`
- v3: `topology_nodes`, `topology_edges`, `event_rules`, `rule_firings`, `discovery_runs`
- v4: adds `service_id` to `rule_firings` (backfilled from history samples) plus
  a unique index deduplicating rule firings per rule/service/sample
- v5: adds `rule_outbox` — the durable notification delivery queue for auto-run
  rules, with foreign keys to `event_rules`/`rule_firings`, a unique index on
  (firing_id, channel) for idempotent enqueue, and a due-index for dispatch
- v6: adds `incidents`, `incident_events` and `incident_links` — the incident
  lifecycle store: derived outage rows, an append-only event log auditing every
  acknowledge/assign/annotate/resolve/reopen, and evidence links back to rule
  firings and probe samples so uptime reports stay reproducible
- v7: adds `host_metrics` and `metric_aggregates` — issue #33 host telemetry:
  raw per-sample rows (value stays NULL when a sensor is unavailable, never 0),
  hourly and daily rollups, and service+metric+time indexes for dashboard lookups
- v8: adds scale indexes for large graphs (issue #39): single-column endpoint
  indexes on `topology_edges` (source/target) so filtered edge queries resolve
  as MULTI-INDEX OR instead of full table scans, and a composite `(mode, status,
  started_at)` covering index on `discovery_runs` for last-run lookups. Topology
  list endpoints are bounded — default and hard cap of 500 rows with `limit`/
  `offset` paging; the tag filter runs inside SQL so pages stay correct.
- v9: adds `probe_type` to `services` (issue #65 typed probes): TEXT NOT NULL
  DEFAULT 'http', so legacy rows keep reading as HTTP and entries may set
  `probeType` to `http`, `tcp` or `dns`.
- v10: rebuilds `rule_outbox` (issue #97) — the channel CHECK widens to
  `log`, `webhook`, `ntfy`, `gotify`, `email`; rows are copied into the new
  table and the old one dropped, keeping the unique (firing_id, channel)
  index for idempotent enqueue plus a (status, next_attempt_at) due-index.
- v11: adds `user_boards` (issue #96) — one row per user holding the saved
  board-layout config JSON with a `shared` flag so any authenticated session
  may adopt a shared layout as its default.
- v12: adds `remote_agents` and `agent_jobs` (issue #95) — agent enrolment
  stores only the SHA-256 hash of the enrol token; jobs form a bounded,
  deadline-bearing queue claimed exactly once per agent.
- v13: adds `accounts.totp_secret` and `account_recovery_codes` (issue #94) —
  optional TOTP MFA for local accounts with single-use, hashed recovery codes.

Configuration semantics: when `config/services.json` is mounted, it is
validated and seeded into the database; editing the file (mtime change)
re-seeds it on the next start. When no file is mounted, the database is
authoritative and keeps whatever was last persisted.

## Backups and restore

A backup is a consistent single-file SQLite snapshot (`VACUUM INTO`) paired
with a JSON manifest carrying a SHA-256 checksum, byte size, schema version,
app version and creation time. When the agent config file exists (default
`agent/config.json`, overridable with `NODEDECK_AGENT_CONFIG_FILE`) it is
bundled beside the snapshot as an encrypted sidecar; the encryption key lives
outside NodeDeck. Under Docker, backups land inside the persistent `/data`
volume, so they survive container rebuilds — copy them off-host too for real
durability.

### API operations

- `GET /api/v1/backups` — list valid backups, newest first (operator or admin)
- `POST /api/v1/backups` with an empty body — take a snapshot now, then prune
  to `NODEDECK_BACKUP_KEEP`
- `POST /api/v1/backups` with a raw `.db` body — import an external snapshot
  into the backup directory (capped at 64 MiB); it is validated before adoption
- `GET /api/v1/backups/<file>` — download a snapshot (exact name match against
  the listing; path traversal cannot resolve)
- `POST /api/v1/restore` with `{"name": "<dbFile>", "confirm": "<dbFile>"}` —
  atomic restore into the data directory (admin only; `confirm` must echo the
  name or the request is refused). The probe scheduler pauses for the swap.
  Restart the instance afterwards to load the restored file.

All backup endpoints require an authenticated session with the operator or
admin role, and every create/import/download/restore is written to the audit
log.

Validation refuses checksum or size mismatches, failed integrity checks,
foreign manifests, snapshots without a schema version, and schemas newer than
the running app (`SCHEMA_TOO_NEW` — upgrade NodeDeck before restoring such a
backup). Restoring a backup that bundles encrypted integration secrets is
refused unless `NODEDECK_SECRET_KEY` is set, so secrets are never silently lost.

### Command-line tools

```sh
node scripts/backup.js [--out DIR] [--keep N]   # snapshot + manifest, pruned to keep
node scripts/backup.js list                     # table of existing backups
node scripts/restore.js <backup.db> [--data-dir DIR] [--allow-no-secrets]
```

Stop the running instance before a CLI restore. `--allow-no-secrets` explicitly
acknowledges restoring without access to encrypted integration secrets. Both
tools honour `NODEDECK_DATA_DIR` / `NODEDECK_BACKUP_DIR` with the same defaults
as the server.

### Scheduled backups

Set `NODEDECK_BACKUP_INTERVAL_MS` to a positive number of milliseconds and the
server takes snapshots on a timer: each tick opens a fresh connection,
snapshots and prunes to `NODEDECK_BACKUP_KEEP`. Tick errors are logged and
never crash the process. Off by default.

## Secret-key handling

- Generate a strong key outside NodeDeck: `openssl rand -hex 32`.
- Provide it through the container environment (compose `environment:` or a
  `.env` file); never commit it to the repository.
- It is required for vault reads/writes — without `NODEDECK_SECRET_KEY` the
  vault refuses loudly (`SECRET_KEY_REQUIRED`) rather than storing anything
  unprotected — and it encrypts the agent-config sidecar bundled into backups.
- Restoring a backup that bundles encrypted integration secrets is refused
  unless the key is set; `scripts/restore.js --allow-no-secrets` acknowledges
  that explicitly instead of losing secrets silently.
- Vault encryption material is derived from the key via scrypt (AES-256-GCM at
  rest). Changing `NODEDECK_SECRET_KEY` changes the derivation: entries
  encrypted under the previous key fail to decrypt (`DECRYPT_FAILED`) until
  they are re-stored. Rotate deliberately and re-enter affected vault values.

## Reverse proxy and TLS

- Compose binds localhost only (`127.0.0.1:8097`). For remote access, put it
  behind a trusted reverse proxy (Caddy, Traefik, Nginx) that terminates TLS.
  Do not change the binding to all interfaces on an untrusted network.
- Set `NODEDECK_SECURE_COOKIES=1` so session cookies carry `Secure` even though
  the proxy terminates TLS.
- Set `NODEDECK_TRUSTED_ORIGINS` to a comma-separated list of extra origins
  accepted by the CSRF guard when the UI is served from another origin.
- Sessions use an HttpOnly, SameSite=Strict cookie; every state-changing
  request is checked against its `Origin` header.

## Kiosk mode

Set `NODEDECK_KIOSK=1` (or `true`) for read-only wall displays: every mutating
endpoint except logout answers 403. Pair it with a `viewer` account for a
locked-down shared display.

## Discovery (opt-in)

- Off unless `NODEDECK_DISCOVERY_ENABLED=1`.
- Scans are confined to `NODEDECK_DISCOVERY_ALLOWLIST` — comma-separated IPv4
  CIDR/IP entries; bare IPs mean /32. Invalid entries are rejected
  (`INVALID_ALLOWLIST`). There are no silent broad scans and no credential
  guessing.
- `NODEDECK_DISCOVERY_MIN_INTERVAL_MS` (default 60000) sets the minimum spacing
  between completed runs; refusals and previews do not reset the cooldown.
- API: `GET /api/v1/discovery/allowlist`, `POST /api/v1/discovery/preview`
  (operator or admin), `POST /api/v1/discovery/run` (admin only). Runs are
  recorded in `discovery_runs`.

## Network exposure and security

Compose binds to localhost only (`127.0.0.1:8097`). For remote access, put it
behind a trusted reverse proxy with TLS and appropriate access controls. Do not
change the binding to all interfaces on an untrusted network.

The container runs as the unprivileged `node` user, drops Linux capabilities,
uses a read-only root filesystem and stores mutable state under the persistent
`/data` volume. It does not mount the Docker socket and does not execute host
commands.

The probe worker requests the URLs explicitly entered by the administrator.
Only configure endpoints on networks you own or are authorised to monitor.
Webhook delivery ships with an enforced destination policy (issue #44):
`server/webhookPolicy.js` accepts only http(s) URLs without embedded credentials;
literal private/loopback/link-local/metadata hosts are rejected at rule-save time,
resolved addresses are re-checked at delivery time (fail closed), and 3xx
redirects are never followed. Set `NODEDECK_WEBHOOK_ALLOWLIST` to approve specific
internal endpoints explicitly — when it is set, webhook URLs must match an
allowlist entry (exact host/IP match).

The Compose file also caps resources (`cpus: '0.50'`, `memory: 256M`). The
runtime is one Node process doing small HTTP probes and SQLite writes, so half
a CPU and 256 MB are ample while keeping the stack polite on shared, low-power
homelab hardware.

## Upgrade walkthrough

1. Take a backup first (`POST /api/v1/backups` or `node scripts/backup.js`)
   and copy it off-host.
2. Update the code and rebuild: `git pull` then `docker compose up -d --build`.
3. Migrations apply automatically at startup — `schema_migrations` tracks
   applied versions and each migration is transactional, so a failure leaves
   the database at the previous version. Watch `docker compose logs -f nodedeck`
   for migration errors.
4. Verify: `GET /api/v1/health` reports the applied `schemaVersion` matching
   the running app, and probes resume once `workerReady` flips true.
5. Backups created by a newer NodeDeck may carry a higher schema version;
   restoring such a snapshot into an older app is refused (`SCHEMA_TOO_NEW`) —
   upgrade before restoring.

## Recovery procedure

From a local snapshot (CLI path — stop the instance first):

```sh
docker compose down
export NODEDECK_SECRET_KEY=<the deployment key>   # required if the backup bundles encrypted secrets
node scripts/restore.js data/backups/<backup-file>.db --data-dir data
docker compose up -d
curl -s http://127.0.0.1:8097/api/v1/health       # expect workerReady: true
```

Or via the API (admin only): `POST /api/v1/restore` with
`{"name": "<dbFile>", "confirm": "<dbFile>"}` — atomic swap with the scheduler
paused; restart the instance afterwards. Validation refuses checksum or size
mismatches, failed integrity checks, foreign manifests, snapshots without a
schema version, and schemas newer than the running app.

## Current limitations

- The existing browser dashboard still uses its original browser-side
  display/probe path for some widgets; API-driven dashboard rendering is a
  later migration.
- Server-side integration adapters, OIDC login and a write API for service
configuration are not included yet. Built-in log and HTTP(S) webhook delivery,
automatic event-rule evaluation, a visual IF/THEN rule editor, incident
lifecycle management and uptime exports are implemented. Webhook destination
allowlisting remains a security follow-up (see issue #44).
lifecycle management and uptime exports are implemented, with webhook
destination allowlisting enforced at save and delivery time. Notification
channels beyond the built-in webhook (email, ntfy, Gotify) remain planned
adapters.
- The Compose file mounts `config/services.json` read-only. Keep this file
  private if it contains internal hostnames or addresses; do not commit your
  personal configuration.

For the full target architecture and delivery gates, see
[SELF_HOSTED_PLATFORM_ROADMAP.md](SELF_HOSTED_PLATFORM_ROADMAP.md).

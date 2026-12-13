# Performance and scale budgets (issue #39)

This document publishes NodeDeck's performance contract: what is measured,
how to reproduce the measurement, and the budgets every release must keep.
The benchmark is reproducible — it seeds ephemeral temp SQLite volumes, uses
the real storage modules, boots the actual HTTP server, and asserts every
number against the budgets below. Exit code 1 means a regression.

## Running the benchmark

```sh
npm run bench                    # all tiers: small, medium, large
npm run bench -- --tiers=small   # a single tier (quick sanity check)
```

Each tier writes its results into `reports/baseline.json` together with the
git HEAD the run was taken at. The report records per-tier metrics, the
budgets they were checked against, and an overall pass flag.

## Tiers

| Tier | Services | Samples/service | Topology nodes | Edges/node |
|------|----------|-----------------|----------------|------------|
| small | 100 | 50 | 100 | 1 |
| medium | 500 | 100 | 500 | 1 |
| large | 1000 | 200 | 1000 | 2 |

## Measured metrics

- **ingestMs** — bulk history-sample insert (one transaction), the shape of
  the scheduler write path at scale.
- **latestMs** — reading latest samples for every seeded service.
- **edgeQueryMs** — worst of 20 filtered topology-edge queries through the
  indexed endpoint lookup path.
- **p95ServicesMs / p95HealthMs** — 95th-percentile latency of `/api/v1/services`
  and `/api/v1/health` over 30 requests against the spawned server with the
  tier's services file loaded.
- **eventLoopLagMs / peakRssMB** — sampled globally across all tiers; the RSS
  budget is evaluated against the largest tier run.

## Budgets

| Metric | small | medium | large |
|--------|-------|--------|-------|
| ingestMs | 3000 | 12000 | 25000 |
| latestMs | 500 | 1500 | 3000 |
| edgeQueryMs | 200 | 400 | 800 |
| p95ServicesMs | 25 | 40 | 60 |
| p95HealthMs | 15 | 25 | 40 |
| peakRssMB | 200 | 350 | 500 |

Budgets live in `scripts/bench.js` (`BUDGETS`) and are asserted by
`tests/perf.test.js`; changing them changes the contract, so update both the
table here and the code together.

## Docker resource budgets

For containerised deployments, size the container to the tier you operate:

| Deployment tier | Memory limit | CPU share | Notes |
|-----------------|--------------|-----------|-------|
| small | 256 MB | 0.5 | Comfortably under the 200 MB RSS budget |
| medium | 512 MB | 1.0 | Headroom above the 350 MB budget for bursts |
| large | 1 GB | 2.0 | Headroom above the 500 MB budget; keep retention caps low |

The admin-only `/api/v1/diagnostics` endpoint exposes the live snapshot
(schema version, row counts, event-loop lag, memory) so operators can watch
these budgets in production without rerunning the benchmark.

## Scale behaviour baked into the schema (v8)

- Filtered topology-edge queries resolve over two single-column endpoint
  indexes (`MULTI-INDEX OR`) instead of scanning the whole edge table.
- Discovery last-run lookups use a covering composite index — no scan, no
  temporary sort. Both plans are asserted by `tests/pagination.test.js`.
- Topology list endpoints are bounded: default and hard cap of 500 rows per
  page with `limit`/`offset` paging; the tag filter runs inside SQL so a
  bounded page stays correct.

## Tuning notes

- History retention is capped per service; large tiers should keep probe
  intervals high to bound sample growth between backups.
- Backups (`VACUUM INTO`) on a large tier briefly double disk usage — size
  the backup volume accordingly.
- If a budget regresses, rerun with `--tiers=<tier>` to isolate it, then check
  whether the regression is ingest-side (write path) or read-side (query plan)
  before changing budgets.
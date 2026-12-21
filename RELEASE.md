# NodeDeck Release Process (issue #20)

This document defines how NodeDeck container releases are cut, verified, and
rolled back. It complements `.github/workflows/release.yml` and
`scripts/release-gate.js`.
rolled back. It complements `.github/workflows/release.yml` and
`scripts/release-gate.js`; the supply-chain policy of record is docs/RELEASE.md.

## Supported architectures

| Architecture | Status | How it is produced / tested |
|---|---|---|
| `linux/amd64` | **Supported** | Native build in GitHub Actions (`docker/build-push-action`, `platforms: linux/amd64,linux/arm64`) |
| `linux/arm64` | **Supported** | Cross-built via `docker/setup-qemu-action` + `docker/setup-buildx-action`; every release tag builds both platforms, so an arm64 build failure blocks the release |

The image runs as the non-root `node` user with a built-in `HEALTHCHECK`
(`GET /api/v1/health`), both asserted statically by `scripts/release-gate.js`
and exercised at runtime by the compose quick-start in `ci.yml`.

Base image policy (policy of record: docs/RELEASE.md §2): the Dockerfile
`FROM` line pins `node:22.24.0-alpine` **and** its manifest-list digest. The
gates accept an exact pinned tag or a digest and reject floating tags
(`latest`, bare majors). Bump the pin deliberately in a PR; the bump itself
goes through full CI.

## Versioning & reproducible tags

- App version lives in `package.json` (`version`). Release tags are semver:
  `vMAJOR.MINOR.PATCH` (e.g. `v1.0.0`), created from `main` after the gate passes.
- Pushing a `v*` tag triggers `.github/workflows/release.yml`:
  `gate` (lint + vitest + playwright smoke + static assertions) →
  `scan` (trivy fs/image scans + CycloneDX SBOM) →
  `publish` (multi-arch build pushed to GHCR).
- Published images: `ghcr.io/<owner>/nodedeck:<tag>` plus `:latest` for `v*`
  tags. Manual dispatch (no tag) produces a pre-release tag `sha-<short-sha>`.
- Reproducibility inputs: pinned base image, `npm ci` lockfile installs, GHA
  build cache, GitHub Actions pinned to commit SHAs (docs/RELEASE.md §1), and the
  SBOM artifact attached to every run so the exact dependency set is auditable.

## Cutting a release (procedure)

1. Ensure `main` is green in CI.
2. Bump `version` in `package.json` (PR, reviewed).
3. Write release notes from the template below (migrations, breaking changes,
   rollback guidance).
4. Tag and push: `git tag v<X.Y.Z> && git push origin v<X.Y.Z>`.
5. Watch the Release workflow: gate → scan → publish. A CRITICAL image
   vulnerability fails the `scan` job and blocks publication.
6. Verify the published manifest covers both architectures:
   `docker manifest inspect ghcr.io/<owner>/nodedeck:v<X.Y.Z>` should list
   `linux/amd64` and `linux/arm64` entries.
7. Attach/link the `security-reports` artifact (trivy reports + SBOM) to the
   GitHub release alongside the notes.

## Release gate script

```
node scripts/release-gate.js          # full: eslint + vitest + smoke (if present) + static assertions
node scripts/release-gate.js --dry    # static assertions only (Dockerfile pin/USER/HEALTHCHECK, workflow amd64+arm64)
node scripts/release-gate.js --help
```

Exits nonzero on any failure; used locally before tagging and in CI (`--dry`,
since the toolchain steps already ran there). No external npm dependencies.

## Release-notes template

```markdown
# NodeDeck vX.Y.Z — YYYY-MM-DD

## Summary
One paragraph: what this release is for.

## Migrations
- Schema migrations run automatically on startup (server/db.js runMigrations).
  List any new migration numbers introduced and whether they are safe to re-run.
- Config: note any config/services.json key additions/removals.

## Breaking changes
- None / list each with the exact workaround or migration step.

## Rollback guidance
- Image rollback: redeploy the previous tag (ghcr.io/<owner>/nodedeck:v<A.B.C>).
- Data rollback: schema migrations are forward-only — if this release added a
  migration you cannot roll back safely without restoring a backup taken
  *before* the upgrade (see Backup/restore checklist below).

## Known issues
- …

## Artifacts
- Image digest(s): amd64 `sha256:…`, arm64 `sha256:…`
- SBOM: security-reports artifact / sbom.cyclonedx.json
```

## Upgrade path

1. **Back up first** (mandatory — see checklist below).
2. Point compose at the new tag (`image: ghcr.io/<owner>/nodedeck:v<X.Y.Z>` or
   rebuild from the tagged source) and `docker compose up -d --wait`.
3. Migrations apply automatically at startup; confirm
   `GET /api/v1/health` returns `"status":"ok"` and `"workerReady":true`.
4. Upgrade one minor/major version at a time; do not skip versions across a
   release that declares breaking changes.
5. Keep the previous image tag pullable so rollback is a one-line change.

## Rollback

- **No data migration involved:** switch the compose image back to the previous
  tag and restart. State (SQLite in `/data`) is untouched.
- **Migration involved:** restore the pre-upgrade backup with
  `node scripts/restore.js` (or the documented restore procedure), then run the
  old image tag. Test this path on a staging copy before shipping a release
  whose notes claim safe rollback.

## Low-power hardware benchmark procedure

NodeDeck targets Pi-class homelab boxes; `compose.yaml` already caps the
service at `0.50` CPU / `256M` memory. Before each release:

1. Deploy on the reference low-power box (or emulate limits with the compose
   resource caps) and start fresh.
2. Record cold-start time: from `docker compose up -d` until
   `/api/v1/health` reports `status: ok` + `workerReady: true`.
3. Steady-state footprint: `docker stats nodedeck --no-stream` — require
   MEM usage < 200M and CPU < 0.3 cores idle.
4. Probe-loop latency: sample `/api/v1/health` response time over 10 minutes;
   p95 should stay under ~200 ms on the reference box.
5. Restart resilience: `docker restart nodedeck`, confirm health recovers within
   the HEALTHCHECK start-period (10 s) and history persists across restarts.
6. Record results in the release notes; regressions beyond ~20% vs the previous
   release block the release.

## Security release checklist

- [ ] Trivy filesystem scan report reviewed (HIGH/CRITICAL triaged or justified).
- [ ] Trivy image scan clean of CRITICAL findings (CI enforces `exit-code: 1`).
- [ ] SBOM (`sbom.cyclonedx.json`) generated and attached to the release.
- [ ] Dockerfile: base image pinned exactly; `USER node` non-root; HEALTHCHECK present (gate-enforced).
- [ ] Compose hardening intact: read-only rootfs, `cap_drop: ALL`, no-new-privileges, localhost-only port bind.
- [ ] No secrets baked into the image or committed to the repo.
- [ ] `npm audit` run; critical dependency advisories resolved or waived in notes.

## Backup / restore release checklist

- [ ] `node scripts/backup.js --keep 7` run against the pre-upgrade instance; snapshot + manifest recorded.
- [ ] `node scripts/backup.js list` shows the expected retention count.
- [ ] Restore rehearsed on a staging copy: `node scripts/restore.js` followed by health check OK.
- [ ] Backup dir excluded from the image; `/data` volume ownership (`node:node`) preserved across upgrades.

## Accessibility release checklist

- [ ] Keyboard-only pass through the dashboard (focus visible, logical tab order).
- [ ] Color-contrast check on theme/palette output (WCAG AA for text).
- [ ] ARIA labels / semantic elements on interactive controls; status messages announced.
- [ ] Reduced-motion / no-JS degradation checked where applicable.

## Mobile release checklist

- [ ] Responsive layout verified at phone widths (dashboard + kiosk views).
- [ ] Touch target sizes comfortable (≥ 44 px) on primary actions.
- [ ] PWA manifest/service worker still valid; app installable and offline shell loads.
- [ ] Health/status readable on small screens without horizontal scroll.
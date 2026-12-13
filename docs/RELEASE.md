# NodeDeck release & supply-chain policy

Issue #38 turned the release pipeline into a verifiable supply chain: every
third-party GitHub Action is pinned to an immutable commit SHA, the container
base image is pinned by tag **and** digest, dependency vulnerabilities are
gated in CI with a written severity policy, and upgrade/recovery paths are
covered by tests on ephemeral volumes. This document is the policy of record;
`scripts/check-docs.js` and `scripts/release-gate.js` enforce the static parts.

## 1. GitHub Actions pinned to commit SHAs

Tag references (`uses: action@v4`) are mutable — the tag can be moved to point
at different code. Every workflow therefore references the commit SHA behind
the tag, with the tag kept as a trailing comment for humans:

| Action | Tag | Pinned commit | Used in |
|---|---|---|---|
| `actions/checkout` | v4 | `11d5960a326750d5838078e36cf38b85af677262` | ci.yml, release.yml |
| `actions/setup-node` | v4 | `49933ea5288caeca8642d1e84afbd3f7d6820020` | ci.yml, release.yml |
| `actions/setup-python` | v5 | `a26af69be951a213d495a4c3e4e4022e16d87065` | ci.yml, release.yml |
| `actions/upload-artifact` | v4 | `ea165f8d65b6e75b540449e92b4886f43607fa02` | ci.yml, release.yml |
| `aquasecurity/trivy-action` | v0.28.0 | `915b19bbe73b92a6cf82a1bc12b087c9a19a5fe2` | release.yml |
| `docker/setup-qemu-action` | v3 | `c7c53464625b32c7a7e944ae62b3e17d2b600130` | release.yml |
| `docker/setup-buildx-action` | v3 | `8d2750c68a42422c14e847fe6c8ac0403b4cbd6f` | release.yml |
| `docker/login-action` | v3 | `c94ce9fb468520275223c153574b00df6fe4bcc9` | release.yml |
| `docker/build-push-action` | v6 | `10e90e3645eae34f1e60eeb005ba3a3d33f178e8` | release.yml |

Note: upstream's trivy tag is `v0.28.0`; the bare ref `0.28.0` never existed,
so the previous tag-form reference was unresolvable at runtime. The SHA pin
above is the commit behind `v0.28.0` and repairs that latent breakage.

**Bump procedure.** Resolve the new tag to its commit authoritatively (annotated
tags dereference through the tags API):

```bash
curl -sf "https://api.github.com/repos/<owner>/<repo>/git/ref/tags/<tag>"   # object.sha
# if type == "Tag": curl -sf ".../git/tags/<object.sha>"                    # object.sha = commit
```

Then update the SHA in both workflows, keep the `# vX` comment, and note the
bump in the release notes. Never re-introduce a bare tag reference.

## 2. Base image pinned by tag and digest

The Dockerfile pins `node:22.14.0-alpine` **and** its manifest-list digest:

```
FROM node:22.14.0-alpine@sha256:9bef0ef1e268f60627da9ba7d7605e8831d5b56ad07487d24d1aa386336d1944
```

The digest is the manifest-*list* hash, so `linux/amd64` and `linux/arm64`
pulls each resolve their own platform image while the reference stays
byte-exact against upstream retags. Verify before bumping:

```bash
TOKEN=$(curl -sf "https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/node:pull" | sed 's/.*"token":"\([^"]*\)".*/\1/')
curl -sI -H "Authorization: Bearer $TOKEN" -H 'Accept: application/vnd.oci.image.index.v1+json' \
  https://registry-1.docker.io/v2/library/node/manifests/22.14.0-alpine \
  | grep -i docker-content-digest
```

Both `scripts/check-docs.js` and `scripts/release-gate.js` accept a digest as
an exact pin (and still reject `:latest` / bare-major tags when no digest is
present).

## 3. Vulnerability severity policy

| Surface | Tool | Threshold | Enforcement |
|---|---|---|---|
| npm dependencies | `npm audit --audit-level=high` (CI + release gate) | HIGH, CRITICAL | **blocks** the pipeline |
| Filesystem scan | trivy fs (release scan job) | HIGH, CRITICAL | reported as artifact, exit 0 |
| Built image | trivy image scan (release scan job) | CRITICAL | **blocks** publish (exit-code 1) |

**Exception process.** Exceptions are listed below and must be granted by a PR
that adds a row with: advisory/CVE id, why it cannot be fixed now, the
compensating control, and a review-by date. An expired exception fails the
gate until renewed. Current exceptions: **none**.

## 4. Upgrade & recovery test matrix (issue #38 acceptance)

| Path | Test | What it proves |
|---|---|---|
| Schema upgrade | `tests/upgrade.test.js` | A volume at **every** prior schema version (v1–v7) upgrades to current (v8) with all seeded rows preserved; migrations idempotent; a mid-migration failure rolls back leaving the previous version intact and usable. |
| Interrupted restore | `tests/recovery.test.js` | Failure at the atomic-swap point leaves the previous database byte-identical, staging file cleaned up, integrity ok. |
| Restart recovery | `tests/recovery.test.js` | A restored volume boots a fresh instance that serves the restored data and exits cleanly (0) on SIGTERM. |
| Backup integrity | `tests/backup.test.js` | Checksum tamper, corruption, and newer-schema backups are refused. |
| Container path | CI compose quick-start | `docker compose up --wait` reaches `"status":"ok"` + `"workerReady":true` on `/api/v1/health`. |

All upgrade/recovery runs happen on ephemeral temp volumes; nothing touches a
developer-local or production database.

## 5. Graceful shutdown

On SIGTERM/SIGINT the server stops accepting connections, drains the scheduler
probe cycle and the notifier dispatch queue (dispatch runs inside the
scheduler cycle — there is no independent timer to orphan), closes the SQLite
handle, and exits 0. A 10-second safety net force-exits if draining stalls.

## 6. Release artifacts

Each tagged release publishes: multi-arch image (`linux/amd64`, `linux/arm64`)
to GHCR tagged `<version>` plus `:latest`, a CycloneDX SBOM, and the trivy
filesystem/image reports as workflow artifacts.
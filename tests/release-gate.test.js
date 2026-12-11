import { describe, expect, it } from 'vitest';
import gate from '../scripts/release-gate.js';

const {
  parseArgs,
  checkBaseImagePinning,
  checkNonRootUser,
  checkHealthcheck,
  checkDockerfile,
  checkReleaseWorkflow,
  checkReleaseNotes,
} = gate;

// --- Fixtures -------------------------------------------------------------

const GOOD_DOCKERFILE = `FROM node:22.14.0-alpine

ENV NODE_ENV=production \\
    PORT=8097

WORKDIR /app
COPY --chown=node:node . .
RUN mkdir -p /data && chown node:node /data

USER node
EXPOSE 8097

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \\
  CMD node -e "fetch('http://127.0.0.1:8097/api/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server/index.js"]
`;

const UNPINNED_DOCKERFILE = GOOD_DOCKERFILE.replace(
  'FROM node:22.14.0-alpine',
  'FROM node:22-alpine',
);

const LATEST_DOCKERFILE = GOOD_DOCKERFILE.replace(
  'FROM node:22.14.0-alpine',
  'FROM node:latest',
);

const UNTAGGED_DOCKERFILE = GOOD_DOCKERFILE.replace(
  'FROM node:22.14.0-alpine',
  'FROM node',
);

const DIGEST_DOCKERFILE = GOOD_DOCKERFILE.replace(
  'FROM node:22.14.0-alpine',
  'FROM node:22.14.0@sha256:01393fe5a51489b63da0abfcbc3d46f5e36c0e48abcdef0123456789abcdef0123',
);

const NO_USER_DOCKERFILE = GOOD_DOCKERFILE.replace('USER node\n', '');

const ROOT_USER_DOCKERFILE = GOOD_DOCKERFILE.replace('USER node', 'USER root');

const UID_USER_DOCKERFILE = GOOD_DOCKERFILE.replace('USER node', 'USER 1000:1000');

const NO_HEALTHCHECK_DOCKERFILE = GOOD_DOCKERFILE.replace(
  /HEALTHCHECK[^\n]*\n\s*CMD[^\n]*\n/,
  '',
);

const GOOD_WORKFLOW = `name: Release

on:
  push:
    tags: ['v*']
  workflow_dispatch:

jobs:
  publish:
    runs-on: ubuntu-latest
    steps:
      - uses: docker/setup-qemu-action@v3
      - uses: docker/setup-buildx-action@v3
      - name: Trivy scan
        uses: aquasecurity/trivy-action@0.28.0
        with:
          scan-type: fs
          format: cyclonedx
      - uses: docker/build-push-action@v6
        with:
          platforms: linux/amd64,linux/arm64
          push: true
`;

const WORKFLOW_NO_ARM64 = GOOD_WORKFLOW.replace(
  'platforms: linux/amd64,linux/arm64',
  'platforms: linux/amd64',
);

const WORKFLOW_NO_QEMU = GOOD_WORKFLOW.replace('      - uses: docker/setup-qemu-action@v3\n', '');

const WORKFLOW_NO_SBOM = GOOD_WORKFLOW.replace(
  'format: cyclonedx',
  'format: table',
);

const GOOD_RELEASE_NOTES = `# Release Process

## Migrations
- runMigrations on startup.

## Breaking changes
- None.

## Rollback guidance
- Redeploy previous tag.
`;

const NOTES_NO_ROLLBACK = GOOD_RELEASE_NOTES.replace(/##\s*Rollback guidance[\s\S]*$/, '');
// --- Tests -----------------------------------------------------------------

describe('parseArgs', () => {
  it('defaults to a full gate run', () => {
    expect(parseArgs([])).toEqual({ dry: false, help: false });
  });

  it('recognizes --dry and --static-only', () => {
    expect(parseArgs(['--dry']).dry).toBe(true);
    expect(parseArgs(['--static-only']).dry).toBe(true);
  });

  it('recognizes --help and -h', () => {
    expect(parseArgs(['--help']).help).toBe(true);
    expect(parseArgs(['-h']).help).toBe(true);
  });

  it('rejects unknown options', () => {
    expect(() => parseArgs(['--nope'])).toThrow(/unknown option/);
  });
});

describe('checkBaseImagePinning', () => {
  it('accepts an exactly pinned tag', () => {
    expect(checkBaseImagePinning(GOOD_DOCKERFILE)).toEqual([]);
  });

  it('flags a floating major-only tag (node:22-alpine)', () => {
    const failures = checkBaseImagePinning(UNPINNED_DOCKERFILE);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/not an exact version/);
  });

  it('flags :latest', () => {
    const failures = checkBaseImagePinning(LATEST_DOCKERFILE);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/:latest/);
  });

  it('flags an untagged image', () => {
    const failures = checkBaseImagePinning(UNTAGGED_DOCKERFILE);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/unpinned/);
  });

  it('accepts a digest pin', () => {
    expect(checkBaseImagePinning(DIGEST_DOCKERFILE)).toEqual([]);
  });

  it('handles multi-stage FROM with flags and aliases', () => {
    const staged = `FROM --platform=$BUILDPLATFORM node:22.14.0-alpine AS builder\nFROM node:22.14.0-alpine\n`;
    expect(checkBaseImagePinning(staged)).toEqual([]);
  });

  it('flags a Dockerfile with no FROM at all', () => {
    expect(checkBaseImagePinning('USER node\n')).toHaveLength(1);
  });
});

describe('checkNonRootUser', () => {
  it('accepts a named non-root user', () => {
    expect(checkNonRootUser(GOOD_DOCKERFILE)).toEqual([]);
  });

  it('accepts a numeric non-zero UID', () => {
    expect(checkNonRootUser(UID_USER_DOCKERFILE)).toEqual([]);
  });

  it('flags a missing USER instruction', () => {
    const failures = checkNonRootUser(NO_USER_DOCKERFILE);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/missing USER/);
  });

  it('flags USER root', () => {
    const failures = checkNonRootUser(ROOT_USER_DOCKERFILE);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/root/);
  });

  it('flags numeric UID 0', () => {
    expect(checkNonRootUser(GOOD_DOCKERFILE.replace('USER node', 'USER 0'))).toHaveLength(1);
  });
});

describe('checkHealthcheck', () => {
  it('accepts a present HEALTHCHECK', () => {
    expect(checkHealthcheck(GOOD_DOCKERFILE)).toEqual([]);
  });

  it('flags a missing HEALTHCHECK', () => {
    const failures = checkHealthcheck(NO_HEALTHCHECK_DOCKERFILE);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/HEALTHCHECK/);
  });
});

describe('checkDockerfile', () => {
  it('passes a good Dockerfile with zero failures', () => {
    expect(checkDockerfile(GOOD_DOCKERFILE)).toEqual([]);
  });

  it('aggregates multiple categories of failure', () => {
    const broken = NO_HEALTHCHECK_DOCKERFILE.replace('USER node\n', '');
    expect(checkDockerfile(broken)).toHaveLength(2); // unpinned-free fixture keeps only USER + HEALTHCHECK issues
  });
});

describe('checkReleaseWorkflow', () => {
  it('passes a workflow with amd64+arm64, qemu, buildx and trivy', () => {
    expect(checkReleaseWorkflow(GOOD_WORKFLOW)).toEqual([]);
  });

  it('flags a workflow missing linux/arm64', () => {
    const failures = checkReleaseWorkflow(WORKFLOW_NO_ARM64);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/arm64/);
  });

  it('flags a workflow missing qemu setup', () => {
    const failures = checkReleaseWorkflow(WORKFLOW_NO_QEMU);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/setup-qemu-action/);
  });

  it('flags a workflow without SBOM generation', () => {
    const failures = checkReleaseWorkflow(WORKFLOW_NO_SBOM);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/SBOM/);
  });

  it('flags an empty workflow', () => {
    expect(checkReleaseWorkflow('')).toHaveLength(6);
  });
});

describe('checkReleaseNotes', () => {
  it('accepts notes covering migrations, breaking changes and rollback', () => {
    expect(checkReleaseNotes(GOOD_RELEASE_NOTES)).toEqual([]);
  });

  it('flags missing rollback guidance', () => {
    const failures = checkReleaseNotes(NOTES_NO_ROLLBACK);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/Rollback/);
  });

  it('flags notes with no sections at all', () => {
    expect(checkReleaseNotes('# Release Process\n')).toHaveLength(3);
  });
});
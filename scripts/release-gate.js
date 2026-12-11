#!/usr/bin/env node
'use strict';

// NodeDeck release gate (issue #20). Runs the pre-release checks and exits
// nonzero when anything fails. No external npm dependencies: plain node
// (fs / child_process) plus string & regex assertions only.
//
// Usage:
//   node scripts/release-gate.js          full gate: static assertions + eslint + vitest + smoke
//   node scripts/release-gate.js --dry    static assertions only (fast; CI already ran lint/tests)
//   node scripts/release-gate.js --help   show usage
//
// Static assertions:
//   - Dockerfile: FROM pinned to an exact tag (or digest), non-root USER, HEALTHCHECK present
//   - .github/workflows/release.yml: multi-arch linux/amd64 + linux/arm64 via qemu/buildx, trivy scan, SBOM generation
//   - RELEASE.md: release-notes guidance covering migrations, breaking changes and rollback

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');

const USAGE = [
  'usage: node scripts/release-gate.js [--dry] [--help]',
  '',
  'Runs NodeDeck pre-release checks and exits nonzero on any failure.',
  '',
  '  --dry, --static-only   skip eslint/vitest/smoke toolchain runs; assert repo files only',
  '  --help, -h             show this help',
].join('\n');

function parseArgs(argv) {
  const options = { dry: false, help: false };
  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--dry' || arg === '--static-only') {
      options.dry = true;
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }
  return options;
}

// Collect image references from FROM lines, stripping build flags (--platform=...)
// and stage aliases (AS base).
function fromInstructions(dockerfileText) {
  return dockerfileText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^FROM\s/i.test(line))
    .map((line) => line.replace(/^FROM\s+(?:--[^\s]+\s+)*\s*/i, '').split(/\s+AS\s/i)[0].trim());
}

// Every FROM must be pinned: a digest (@sha256:...) or an exact version tag
// containing at least MAJOR.MINOR. Floating tags like :latest, :alpine or
// bare major-only tags (node:22-alpine) fail.
function checkBaseImagePinning(dockerfileText) {
  const failures = [];
  const images = fromInstructions(dockerfileText);
  if (images.length === 0) {
    failures.push('Dockerfile: no FROM instruction found');
    return failures;
  }
  for (const image of images) {
    if (image.includes('@sha256:')) continue; // digest-pinned: exact by construction
    const colon = image.lastIndexOf(':');
    if (colon === -1) {
      failures.push(`Dockerfile: base image "${image}" is unpinned (no tag or digest)`);
      continue;
    }
    const tag = image.slice(colon + 1);
    if (tag === 'latest') {
      failures.push(`Dockerfile: base image "${image}" uses :latest — pin an exact tag`);
    } else if (!/^\d+\.\d+/.test(tag)) {
      failures.push(
        `Dockerfile: base image "${image}" tag "${tag}" is not an exact version (need e.g. 22.14.0-alpine)`,
      );
    }
  }
  return failures;
}

// Last USER wins; it must not be root (name "root" or numeric UID 0).
function checkNonRootUser(dockerfileText) {
  let user = null;
  for (const raw of dockerfileText.split(/\r?\n/)) {
    const match = /^\s*USER\s+(.+?)\s*$/i.exec(raw);
    if (match) user = match[1];
  }
  if (user === null) {
    return ['Dockerfile: missing USER instruction (container must run as non-root)'];
  }
  const normalized = user.toLowerCase();
  if (normalized === 'root' || /^(root|0)\b/.test(normalized)) {
    return [`Dockerfile: USER "${user}" runs as root — must be non-root`];
  }
  return [];
}

function checkHealthcheck(dockerfileText) {
  return /^\s*HEALTHCHECK\b/im.test(dockerfileText)
    ? []
    : ['Dockerfile: missing HEALTHCHECK instruction'];
}

function checkDockerfile(dockerfileText) {
  return [
    ...checkBaseImagePinning(dockerfileText),
    ...checkNonRootUser(dockerfileText),
    ...checkHealthcheck(dockerfileText),
  ];
}

// The release workflow must build both architectures through qemu+buildx and
// carry the trivy scan job plus CycloneDX SBOM generation.
function checkReleaseWorkflow(workflowText) {
  const failures = [];
  if (!/linux\/amd64/.test(workflowText)) {
    failures.push('release.yml: missing linux/amd64 platform');
  }
  if (!/linux\/arm64/.test(workflowText)) {
    failures.push('release.yml: missing linux/arm64 platform');
  }
  if (!/docker\/setup-qemu-action/.test(workflowText)) {
    failures.push('release.yml: missing docker/setup-qemu-action (needed for arm64 cross-build)');
  }
  if (!/docker\/setup-buildx-action/.test(workflowText)) {
    failures.push('release.yml: missing docker/setup-buildx-action');
  }
  if (!/aquasecurity\/trivy-action/.test(workflowText)) {
    failures.push('release.yml: missing aquasecurity/trivy-action scan job');
  }
  if (!/cyclonedx|sbom/i.test(workflowText)) {
    failures.push('release.yml: missing SBOM generation step (CycloneDX)');
  }
  return failures;
}

// Release notes guidance must cover the acceptance-criteria sections:
// migrations, breaking changes and rollback.
function checkReleaseNotes(releaseText) {
  const failures = [];
  if (!/##\s*Migrations/i.test(releaseText)) {
    failures.push('RELEASE.md: missing Migrations section in release-notes guidance');
  }
  if (!/##\s*Breaking changes/i.test(releaseText)) {
    failures.push('RELEASE.md: missing Breaking changes section in release-notes guidance');
  }
  if (!/##\s*Rollback/i.test(releaseText)) {
    failures.push('RELEASE.md: missing Rollback section (rollback guidance required)');
  }
  return failures;
}

function checkRepoFiles(rootDir) {
  const failures = [];
  const dockerfilePath = path.join(rootDir, 'Dockerfile');
  const workflowPath = path.join(rootDir, '.github', 'workflows', 'release.yml');
  const releasePath = path.join(rootDir, 'RELEASE.md');
  if (!fs.existsSync(dockerfilePath)) {
    failures.push(`missing Dockerfile at ${dockerfilePath}`);
  } else {
    failures.push(...checkDockerfile(fs.readFileSync(dockerfilePath, 'utf8')));
  }
  if (!fs.existsSync(workflowPath)) {
    failures.push(`missing release workflow at ${workflowPath}`);
  } else {
    failures.push(...checkReleaseWorkflow(fs.readFileSync(workflowPath, 'utf8')));
  }
  if (!fs.existsSync(releasePath)) {
    failures.push(`missing RELEASE.md at ${releasePath}`);
  } else {
    failures.push(...checkReleaseNotes(fs.readFileSync(releasePath, 'utf8')));
  }
  return failures;
}

function runStep(name, command, args) {
  process.stdout.write(`>> ${name}: ${command} ${args.join(' ')}\n`);
  const result = spawnSync(command, args, { cwd: REPO_ROOT, stdio: 'inherit' });
  if (result.error) {
    return { name, ok: false, detail: `could not start ${command}: ${result.error.message}` };
  }
  if (result.status !== 0) {
    return { name, ok: false, detail: `${command} exited with code ${result.status}` };
  }
  return { name, ok: true, detail: '' };
}

// eslint + vitest + optional playwright smoke (tests/smoke.py, skipped when
// the file or python3 is absent).
function runToolchainChecks() {
  const results = [
    runStep('lint (eslint)', 'npm', ['run', 'lint']),
    runStep('unit tests (vitest)', 'npm', ['test']),
  ];
  const smokePath = path.join(REPO_ROOT, 'tests', 'smoke.py');
  if (!fs.existsSync(smokePath)) {
    results.push({ name: 'browser smoke', ok: true, detail: 'tests/smoke.py not present — skipped' });
  } else {
    const probe = spawnSync('python3', ['--version'], { stdio: 'ignore' });
    if (probe.error || probe.status !== 0) {
      results.push({ name: 'browser smoke', ok: true, detail: 'python3 unavailable — skipped' });
    } else {
      results.push(runStep('browser smoke (playwright)', 'python3', ['tests/smoke.py']));
    }
  }
  return results;
}

function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (err) {
    console.error(err.message);
    console.error(USAGE);
    return 2;
  }
  if (options.help) {
    console.log(USAGE);
    return 0;
  }

  const failures = [];

  console.log('== static assertions ==');
  const staticFailures = checkRepoFiles(REPO_ROOT);
  for (const failure of staticFailures) console.error(`FAIL ${failure}`);
  failures.push(...staticFailures);
  if (staticFailures.length === 0) console.log('OK Dockerfile pinning/non-root/healthcheck + release.yml multi-arch/trivy/SBOM + RELEASE.md notes');

  if (options.dry) {
    console.log('(dry mode: skipping eslint / vitest / smoke toolchain runs)');
  } else {
    console.log('== toolchain checks ==');
    for (const result of runToolchainChecks()) {
      if (!result.ok) {
        console.error(`FAIL ${result.name}: ${result.detail}`);
        failures.push(`${result.name}: ${result.detail}`);
      } else if (result.detail) {
        console.log(`SKIP ${result.name}: ${result.detail}`);
      }
    }
  }

  if (failures.length > 0) {
    console.error(`\nrelease gate FAILED (${failures.length} problem(s))`);
    return 1;
  }
  console.log('\nrelease gate PASSED');
  return 0;
}

module.exports = {
  REPO_ROOT,
  parseArgs,
  fromInstructions,
  checkBaseImagePinning,
  checkNonRootUser,
  checkHealthcheck,
  checkDockerfile,
  checkReleaseWorkflow,
  checkReleaseNotes,
  checkRepoFiles,
  main,
};

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
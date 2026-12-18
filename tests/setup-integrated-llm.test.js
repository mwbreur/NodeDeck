// Issue #67 — supply-chain pinning for the integrated LLM path.
//
// Two layers of coverage:
//  1. Structural: the compose.yaml default image must carry an @sha256 digest
//     that matches the digest baked into scripts/setup-integrated-llm.sh, the
//     script must resolve the model by pinned HF revision (not main), and the
//     integrity manifest scripts/llm-model.sha256 must hold valid pins.
//  2. Runtime: the script is executed against fake docker/curl stubs (no
//     network) covering successful verification, checksum mismatch, missing
//     checksum metadata, partial download, and cached-model re-verification.
import { describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import { execSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SCRIPT_PATH = path.join(REPO, 'scripts', 'setup-integrated-llm.sh');
const MANIFEST_PATH = path.join(REPO, 'scripts', 'llm-model.sha256');
const COMPOSE_PATH = path.join(REPO, 'compose.yaml');

const scriptText = fs.readFileSync(SCRIPT_PATH, 'utf8');
const composeText = fs.readFileSync(COMPOSE_PATH, 'utf8');
const manifestText = fs.readFileSync(MANIFEST_PATH, 'utf8');

const DIGEST_RE = /ghcr\.io\/ggml-org\/llama\.cpp:server@sha256:([0-9a-f]{64})/;
const DEFAULT_FILE = 'Qwen3-4B-Q4_K_M.gguf';

// --- Structural: compose/script/manifest agreement -------------------------

describe('compose.yaml image pinning (issue #67)', () => {
  it('pins the llm image default to an @sha256 digest, not a bare mutable tag', () => {
    const m = DIGEST_RE.exec(composeText);
    expect(m, 'compose.yaml llm image must be ghcr.io/ggml-org/llama.cpp:server@sha256:<64-hex>').not.toBeNull();
    expect(composeText).toContain('${LLM_IMAGE:-ghcr.io/ggml-org/llama.cpp:server@sha256:');
    expect(composeText).not.toContain('${LLM_IMAGE:-ghcr.io/ggml-org/llama.cpp:server}');
  });

  it('script default LLM_IMAGE carries the exact same digest as compose.yaml', () => {
    const composeDigest = DIGEST_RE.exec(composeText)[1];
    const scriptMatch = /LLM_IMAGE="\$\{LLM_IMAGE:-ghcr\.io\/ggml-org\/llama\.cpp:server@sha256:([0-9a-f]{64})\}"/.exec(scriptText);
    expect(scriptMatch, 'script LLM_IMAGE default must be digest-pinned').not.toBeNull();
    expect(scriptMatch[1]).toBe(composeDigest);
  });

  it('documents the re-pin procedure next to the pinned image', () => {
    expect(composeText).toMatch(/Re-pin procedure/i);
    expect(scriptText).toMatch(/fail closed/i);
  });
});

describe('HF revision pinning + integrity manifest (issue #67)', () => {
  it('script resolves the model by pinned revision, never resolve/main', () => {
    expect(scriptText).toContain('/resolve/${LLM_MODEL_REVISION}/${LLM_FILE}');
    expect(scriptText).not.toContain('resolve/main');
  });

  it('manifest pins file, 40-hex revision and 64-hex sha256', () => {
    const file = /^LLM_MODEL_FILE=(\S+)$/m.exec(manifestText);
    const revision = /^LLM_MODEL_REVISION=([0-9a-f]{40})$/m.exec(manifestText);
    const sha = /^LLM_MODEL_SHA256=([0-9a-f]{64})$/m.exec(manifestText);
    expect(file, 'manifest must set LLM_MODEL_FILE').not.toBeNull();
    expect(revision, 'manifest revision must be a 40-hex commit sha').not.toBeNull();
    expect(sha, 'manifest sha256 must be 64 lowercase hex chars').not.toBeNull();
    expect(file[1]).toBe(DEFAULT_FILE);
    // Script default filename must agree with the manifest pin.
    expect(scriptText).toContain(`LLM_FILE="\${LLM_FILE:-${DEFAULT_FILE}}"`);
  });

  it('verifies the checksum BEFORE moving the download into models/', () => {
    const verifyAt = scriptText.indexOf('verify_model "$MODEL_PATH.part"');
    const moveAt = scriptText.indexOf('mv "$MODEL_PATH.part" "$MODEL_PATH"');
    expect(verifyAt).toBeGreaterThan(-1);
    expect(moveAt).toBeGreaterThan(-1);
    expect(verifyAt).toBeLessThan(moveAt);
    expect(scriptText).toContain('SHA-256 mismatch');
    // Cached models are re-verified too (no accept-on-size heuristic).
    expect(scriptText).toContain('re-verifying against the pinned checksum');
    expect(scriptText).not.toContain('"$(file_size "$MODEL_PATH")" -gt 104857600 ]; then\n  log "model already present');
  });
});

// --- Runtime: execute the script against stubbed docker/curl ---------------

// 101 MiB payload (> the script's 100 MiB floor), built once per suite.
let payloadCache;
function payload() {
  if (!payloadCache) {
    const p = path.join(os.tmpdir(), 'nd67-payload.gguf');
    execSync(`dd if=/dev/zero of=${p} bs=1M count=101 status=none`);
    payloadCache = { path: p, sha256: crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex') };
  }
  return payloadCache;
}

// Sandbox repo copy so runtime runs never touch the real worktree models/.
function sandbox(tmpDir) {
  fs.mkdirSync(path.join(tmpDir, 'scripts'), { recursive: true });
  fs.copyFileSync(SCRIPT_PATH, path.join(tmpDir, 'scripts', 'setup-integrated-llm.sh'));
  fs.writeFileSync(path.join(tmpDir, '.gitignore'), '');
  const bin = path.join(tmpDir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'docker'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(
    path.join(bin, 'curl'),
    [
      '#!/usr/bin/env bash',
      'out=""',
      'prev=""',
      'for a in "$@"; do',
      '  if [ "$prev" = "-o" ]; then out="$a"; fi',
      '  prev="$a"',
      'done',
      '[ -n "${FAKE_CURL_SRC:-}" ] && [ -n "$out" ] || exit 2',
      'cp "$FAKE_CURL_SRC" "$out"',
      'if [ "${FAKE_CURL_FAIL:-0}" = "1" ]; then',
      '  head -c $(( $(stat -c%s "$out") / 2 )) "$out" > "$out.trunc" && mv "$out.trunc" "$out"',
      '  exit 22',
      'fi',
      'exit 0',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  return tmpDir;
}

function writeManifest(dir, { sha, revision = 'bc640142c66e1fdd12af0bd68f40445458f3869b' }) {
  const p = path.join(dir, 'manifest.sha256');
  fs.writeFileSync(p, `# test manifest\nLLM_MODEL_FILE=${DEFAULT_FILE}\nLLM_MODEL_REVISION=${revision}\nLLM_MODEL_SHA256=${sha}\n`);
  return p;
}

function runSetup(dir, { manifest, fail = false }) {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith('LLM_') && k !== 'NODEDECK_LLM_MANIFEST'),
  );
  const res = spawnSync('bash', [path.join(dir, 'scripts', 'setup-integrated-llm.sh'), '--no-start'], {
    encoding: 'utf8',
    env: {
      ...base,
      PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`,
      FAKE_CURL_SRC: payload().path,
      FAKE_CURL_FAIL: fail ? '1' : '0',
      NODEDECK_LLM_MANIFEST: manifest,
    },
    timeout: 120_000,
  });
  return { status: res.status, out: `${res.stdout ?? ''}${res.stderr ?? ''}` };
}

describe('setup-integrated-llm.sh integrity behaviour (runtime, stubbed)', () => {
  it('successful verification: verified sha256 printed, model moved into models/', () => {
    const dir = sandbox(fs.mkdtempSync(path.join(os.tmpdir(), 'nd67-ok-')));
    const { status, out } = runSetup(dir, { manifest: writeManifest(dir, { sha: payload().sha256 }) });
    expect(status, out).toBe(0);
    expect(out).toContain(`verified sha256 ${payload().sha256}`);
    expect(out).toContain('bc640142c66e1fdd12af0bd68f40445458f3869b');
    expect(fs.existsSync(path.join(dir, 'models', DEFAULT_FILE))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'models', `${DEFAULT_FILE}.part`))).toBe(false);
  });

  it('checksum mismatch fails closed and removes the downloaded file', () => {
    const dir = sandbox(fs.mkdtempSync(path.join(os.tmpdir(), 'nd67-mis-')));
    const wrongSha = crypto.createHash('sha256').update('not-the-pinned-weight').digest('hex');
    const { status, out } = runSetup(dir, { manifest: writeManifest(dir, { sha: wrongSha }) });
    expect(status).not.toBe(0);
    expect(out).toContain('SHA-256 mismatch');
    expect(fs.existsSync(path.join(dir, 'models', DEFAULT_FILE))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'models', `${DEFAULT_FILE}.part`))).toBe(false);
  });

  it('missing manifest (no integrity metadata) aborts before any download', () => {
    const dir = sandbox(fs.mkdtempSync(path.join(os.tmpdir(), 'nd67-noman-')));
    const { status, out } = runSetup(dir, { manifest: path.join(dir, 'does-not-exist.sha256') });
    expect(status).not.toBe(0);
    expect(out).toContain('integrity manifest missing');
    expect(fs.existsSync(path.join(dir, 'models', DEFAULT_FILE))).toBe(false);
  });

  it('manifest without a sha256 field aborts (fail closed on missing checksum)', () => {
    const dir = sandbox(fs.mkdtempSync(path.join(os.tmpdir(), 'nd67-nosha-')));
    const p = path.join(dir, 'partial-manifest.sha256');
    fs.writeFileSync(p, `LLM_MODEL_FILE=${DEFAULT_FILE}\nLLM_MODEL_REVISION=bc640142c66e1fdd12af0bd68f40445458f3869b\n`);
    const { status, out } = runSetup(dir, { manifest: p });
    expect(status).not.toBe(0);
    expect(out).toContain('does not set LLM_MODEL_SHA256');
  });

  it('partial download (curl failure) is cleaned up and reported', () => {
    const dir = sandbox(fs.mkdtempSync(path.join(os.tmpdir(), 'nd67-part-')));
    const { status, out } = runSetup(dir, { manifest: writeManifest(dir, { sha: payload().sha256 }), fail: true });
    expect(status).not.toBe(0);
    expect(out).toContain('download failed');
    expect(fs.existsSync(path.join(dir, 'models', DEFAULT_FILE))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'models', `${DEFAULT_FILE}.part`))).toBe(false);
  });

  it('cached model is re-verified; tampered cache is rejected and removed', () => {
    const dir = sandbox(fs.mkdtempSync(path.join(os.tmpdir(), 'nd67-cache-')));
    fs.mkdirSync(path.join(dir, 'models'), { recursive: true });
    const cached = path.join(dir, 'models', DEFAULT_FILE);
    fs.writeFileSync(cached, 'tampered weights');
    const { status, out } = runSetup(dir, { manifest: writeManifest(dir, { sha: payload().sha256 }) });
    expect(status).not.toBe(0);
    expect(out).toContain('re-verifying against the pinned checksum');
    expect(out).toContain('SHA-256 mismatch');
    expect(fs.existsSync(cached)).toBe(false);
  });
});
#!/usr/bin/env bash
# NodeDeck integrated LLM setup — the beginner "one-click" path.
#
# Downloads a local GGUF (official Qwen3-4B, Q4_K_M), boots the llama.cpp
# server inside the NodeDeck Docker network (loopback-only), waits for it to
# become healthy, and prints the assistant panel values. NodeDeck then reaches
# the model at http://127.0.0.1:8081/v1 with no API key — nothing leaves the
# machine (the integrated provider's loopback invariant).
#
# Usage:
#   scripts/setup-integrated-llm.sh              # download + start + report
#   scripts/setup-integrated-llm.sh --no-start   # download only
#   scripts/setup-integrated-llm.sh --down       # stop the llm profile
#
# Env overrides:
#   LLM_REPO   HF repo            (default Qwen/Qwen3-4B-GGUF)
#   LLM_FILE   GGUF filename      (default Qwen3-4B-Q4_K_M.gguf)
#   LLM_PORT   server port        (default 8081)
#   LLM_CTX    context tokens     (default 4096)
#   LLM_IMAGE  llama.cpp image    (default ghcr.io/ggml-org/llama.cpp:server)
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_DIR"

LLM_REPO="${LLM_REPO:-Qwen/Qwen3-4B-GGUF}"
LLM_FILE="${LLM_FILE:-Qwen3-4B-Q4_K_M.gguf}"
LLM_PORT="${LLM_PORT:-8081}"
LLM_CTX="${LLM_CTX:-4096}"
LLM_IMAGE="${LLM_IMAGE:-ghcr.io/ggml-org/llama.cpp:server}"
MODELS_DIR="$REPO_DIR/models"
MODEL_PATH="$MODELS_DIR/$LLM_FILE"
HF_URL="https://huggingface.co/${LLM_REPO}/resolve/main/${LLM_FILE}"

# Panel values the assistant uses for integrated mode (mirror assistant-panel.js).
INTEGRATED_BASE_URL="http://127.0.0.1:${LLM_PORT}/v1"
INTEGRATED_MODEL="qwen3-4b"

log() { printf '[setup-integrated-llm] %s\n' "$*"; }
die() { printf '[setup-integrated-llm] ERROR: %s\n' "$*" >&2; exit 1; }
file_size() { stat -c%s "$1" 2>/dev/null || stat -f%z "$1" 2>/dev/null || echo 0; }

NO_START=0
DOWN=0
for arg in "$@"; do
  case "$arg" in
    --no-start) NO_START=1 ;;
    --down)     DOWN=1 ;;
    -h|--help)  sed -n '2,18p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) die "unknown option: $arg (try --help)" ;;
  esac
done

# --- docker present? -------------------------------------------------------
command -v docker >/dev/null 2>&1 || die "docker is not installed / not on PATH."
docker info >/dev/null 2>&1 || die "docker daemon is not running (start it, or add your user to the docker group)."
docker compose version >/dev/null 2>&1 || die "'docker compose' plugin is missing."

if [ "$DOWN" = 1 ]; then
  log "stopping the llm profile…"
  docker compose --profile llm stop llm >/dev/null 2>&1 || true
  log "llm profile stopped. NodeDeck itself is untouched."
  exit 0
fi

# --- models dir + gitignore ------------------------------------------------
mkdir -p "$MODELS_DIR"
if ! grep -qx 'models/' "$REPO_DIR/.gitignore" 2>/dev/null; then
  printf '\n# downloaded LLM weights (not committed)\nmodels/\n' >> "$REPO_DIR/.gitignore"
  log "added 'models/' to .gitignore"
fi

# --- download the model ----------------------------------------------------
if [ -f "$MODEL_PATH" ] && [ "$(file_size "$MODEL_PATH")" -gt 104857600 ]; then
  log "model already present: $MODEL_PATH"
else
  command -v curl >/dev/null 2>&1 || die "curl is needed to download the model."
  log "downloading ${LLM_REPO} -> ${LLM_FILE} (~2.5 GiB) into ./models …"
  if ! curl -L --fail --retry 3 --max-time 1800 -o "$MODEL_PATH.part" "$HF_URL"; then
    rm -f "$MODEL_PATH.part"
    die "download failed ($HF_URL). Check LLM_REPO/LLM_FILE, or pick a different quant at https://huggingface.co/${LLM_REPO}."
  fi
  mv "$MODEL_PATH.part" "$MODEL_PATH"
  size="$(file_size "$MODEL_PATH")"
  [ "$size" -gt 104857600 ] || die "downloaded file is too small (${size} bytes) — likely an error page, not a GGUF."
  log "downloaded ${size} bytes -> $MODEL_PATH"
fi

if [ "$NO_START" = 1 ]; then
  log "--no-start: model downloaded but server not started."
  log "start later with: docker compose --profile llm up -d llm"
  exit 0
fi

# --- pull + start ----------------------------------------------------------
export LLM_IMAGE LLM_FILE LLM_PORT LLM_CTX
log "pulling ${LLM_IMAGE} …"
docker pull "$LLM_IMAGE" >/dev/null || die "could not pull ${LLM_IMAGE}."
log "starting the llm profile (shares the nodedeck network namespace)…"
docker compose --profile llm up -d llm >/dev/null || die "'docker compose --profile llm up -d llm' failed."

# --- wait for health -------------------------------------------------------
# The sidecar shares nodedeck's network namespace and publishes no port, so we
# probe from inside the nodedeck container (node + fetch are present there).
log "waiting for llama-server to load the model (this can take a minute)…"
deadline=$(( "$(date +%s)" + 180 ))
healthy=0
while [ "$(date +%s)" -lt "$deadline" ]; do
  if docker compose exec -T nodedeck node -e \
      "fetch('http://127.0.0.1:${LLM_PORT}/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" \
      >/dev/null 2>&1; then
    healthy=1
    break
  fi
  sleep 3
done
if [ "$healthy" != 1 ]; then
  docker compose --profile llm logs llm 2>/dev/null | tail -20 || true
  die "llama-server did not become healthy on 127.0.0.1:${LLM_PORT} within 180 s (see logs above)."
fi

# --- report ----------------------------------------------------------------
cat <<EOF

============================================================
 NodeDeck integrated LLM is running.
============================================================
 Server   : llama.cpp (Qwen3-4B, Q4_K_M) on 127.0.0.1:${LLM_PORT} (loopback-only)
 Reachable: from NodeDeck at ${INTEGRATED_BASE_URL} — no API key.

 Assistant panel — Admin -> Assistant -> Mode "Integrated LLM":
   Base URL : ${INTEGRATED_BASE_URL}
   Model    : ${INTEGRATED_MODEL}
   API key  : (leave empty)
 The panel auto-fills these when you pick Integrated LLM.

 WARNING - CPU inference is slow. Expect roughly 10-60 s per answer on this
 hardware class (the benchmarked Qwen3-4B with /no_think runs ~2.6-6.6 s when
 warm). Keep the number of tool calls per question low.

 GPU users: edit the compose 'llm' command to add --n-gpu-layers (or point the
 panel at your own GPU endpoint) — this script targets CPU only.

 To stop:  scripts/setup-integrated-llm.sh --down
============================================================
EOF
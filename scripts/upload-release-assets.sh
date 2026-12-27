#!/usr/bin/env bash
set -euo pipefail

required_env() {
  local name="$1"
  local value="${!name:-}"
  value="${value//$'\r'/}"
  value="$(printf '%s' "$value")"
  if [[ -z "$value" ]]; then
    echo "Missing required environment variable: $name" >&2
    exit 1
  fi
  printf '%s' "$value"
}

ALI_SSH_HOST="$(required_env ALI_SSH_HOST)"
ALI_SSH_USER="$(required_env ALI_SSH_USER)"
ALI_DEPLOY_PATH="$(required_env ALI_DEPLOY_PATH)"
RELEASE_ASSETS_DIR="$(required_env RELEASE_ASSETS_DIR)"

PORT="$(printf '%s' "${ALI_SSH_PORT:-}" | tr -d '\r\n')"
PORT="${PORT:-22}"
META_SSH_HOST="$(printf '%s' "${META_SSH_HOST:-}" | tr -d '\r\n')"
META_SSH_PORT="$(printf '%s' "${META_SSH_PORT:-}" | tr -d '\r\n')"
META_SSH_PORT="${META_SSH_PORT:-$PORT}"
META_SSH_USER="$(printf '%s' "${META_SSH_USER:-}" | tr -d '\r\n')"
META_SSH_USER="${META_SSH_USER:-$ALI_SSH_USER}"
META_DEPLOY_PATH="$(printf '%s' "${META_DEPLOY_PATH:-}" | tr -d '\r\n')"
META_DEPLOY_PATH="${META_DEPLOY_PATH:-$ALI_DEPLOY_PATH}"
SOURCE_DIR="${RELEASE_ASSETS_DIR%/}"
PARALLEL_JOBS="$(printf '%s' "${UPLOAD_PARALLEL_JOBS:-4}" | tr -d '\r\n')"
KEEP_RELEASES="$(printf '%s' "${KEEP_RELEASES:-2}" | tr -d '\r\n')"
RELEASE_VERSION="$(printf '%s' "${RELEASE_TAG:-}" | tr -d '\r\n' | sed 's/^v//')"

if [[ ! -d "$SOURCE_DIR" ]]; then
  echo "Assets directory does not exist: $SOURCE_DIR" >&2
  exit 1
fi

SSH_TARGET="${ALI_SSH_USER}@${ALI_SSH_HOST}"
SSH_OPTS=(
  -i "$HOME/.ssh/id_rsa"
  -p "$PORT"
  -o StrictHostKeyChecking=accept-new
  -o BatchMode=yes
  -o Compression=no
  -o ServerAliveInterval=15
  -o ServerAliveCountMax=4
  -o ConnectTimeout=20
)
SSH_CMD="ssh -i ${HOME}/.ssh/id_rsa -p ${PORT} -o StrictHostKeyChecking=accept-new -o BatchMode=yes -o Compression=no -o ServerAliveInterval=15 -o ServerAliveCountMax=4 -o ConnectTimeout=20"

# Validate before connecting. Manifest references take priority over optional exclusions.
checksums="$(node "$(dirname "$0")/verify-release-metadata.js" "$SOURCE_DIR")"
declare -A referenced=()
while read -r digest filename; do
  referenced["$filename"]=1
done <<< "$checksums"

script_dir="$(dirname "$0")"
node "$script_dir/verify-release-downloads.js" --check-config
# Remote paths are passed to both SSH shells and rsync. Keep their grammar explicit.
for value in "$ALI_DEPLOY_PATH" "$META_DEPLOY_PATH"; do
  [[ "$value" =~ ^/[A-Za-z0-9._/-]+$ ]] && [[ "/$value/" != */../* && "/$value/" != */./* ]] || {
    echo "Invalid deployment directory" >&2
    exit 1
  }
done
for value in "$SSH_TARGET" "$META_SSH_USER${META_SSH_HOST:+@$META_SSH_HOST}"; do
  [[ "$value" =~ ^[a-zA-Z0-9_][a-zA-Z0-9_.@-]*$ ]] || exit 1
done
[[ "$PORT" =~ ^[0-9]+$ && "$META_SSH_PORT" =~ ^[0-9]+$ && "$PARALLEL_JOBS" =~ ^[1-9][0-9]*$ ]] || exit 1
TRANSACTION=".zen-release-$(date +%s)-$$-$RANDOM"
META_TARGET="${META_SSH_USER}@${META_SSH_HOST}"
META_KEY="$HOME/.ssh/id_rsa"
if [[ -f "$HOME/.ssh/id_meta" ]]; then META_KEY="$HOME/.ssh/id_meta"; fi
META_SSH_OPTS=("-i" "$META_KEY" "-p" "$META_SSH_PORT" "${SSH_OPTS[@]:4}")
META_SSH_CMD="ssh -i $META_KEY -p $META_SSH_PORT -o StrictHostKeyChecking=accept-new -o BatchMode=yes -o ConnectTimeout=20"
has_meta=false
if [[ -n "$META_SSH_HOST" && ( "$META_SSH_HOST" != "$ALI_SSH_HOST" || "$META_DEPLOY_PATH" != "$ALI_DEPLOY_PATH" || "$META_SSH_PORT" != "$PORT" ) ]]; then
  has_meta=true
fi
primary_staged=false
meta_staged=false
committed=false
remote_transaction() {
  local server="$1" directory="$2" mode="$3"
  shift 3
  local command="bash -s -- '$mode' '$directory' '$TRANSACTION'" name
  for name in "$@"; do command+=" '$name'"; done
  if [[ "$server" == primary ]]; then
    ssh "${SSH_OPTS[@]}" "$SSH_TARGET" "$command" < "$script_dir/release-remote-transaction.sh"
  else
    ssh "${META_SSH_OPTS[@]}" "$META_TARGET" "$command" < "$script_dir/release-remote-transaction.sh"
  fi
}
finish_transaction() {
  local code=$?
  trap - EXIT
  set +e
  for server in feed primary; do
    local directory="$ALI_DEPLOY_PATH"
    if [[ "$server" == feed ]]; then
      "$meta_staged" || continue
      directory="$META_DEPLOY_PATH"
    else
      "$primary_staged" || continue
    fi
    if ! "$committed"; then
      local restored=false
      for attempt in 1 2 3; do
        if remote_transaction "$server" "$directory" rollback; then restored=true; break; fi
        sleep "$attempt"
      done
      if ! "$restored"; then
        echo "Rollback connection failed for $server; recovery retained at $directory/$TRANSACTION" >&2
        code=1
        continue
      fi
    fi
    remote_transaction "$server" "$directory" discard || echo "Retained staging directory $directory/$TRANSACTION" >&2
  done
  exit "$code"
}
trap finish_transaction EXIT
trap 'exit 1' HUP INT TERM
primary_staged=true
ssh "${SSH_OPTS[@]}" "$SSH_TARGET" "mkdir -p '$ALI_DEPLOY_PATH/$TRANSACTION/payload' '$ALI_DEPLOY_PATH/$TRANSACTION/feed'"

# Categorize files:
# 1. Keep only needed cloud installers:
#    - Windows: x64 setup installer only (skip arm64 and portable builds)
#    - macOS: canonical arm64/x64 DMG only (skip .zip/.blockmap; legacy DMG names are hardlinked on server)
#    - Shared Python runtime archives + checksums
#    - Mutable metadata files (latest*.yml, release-history.json), published last via checksum.
payload_files=()
metadata_files=()
canonical_dmgs=()

shopt -s nullglob
for file_path in "${SOURCE_DIR}"/*; do
  [[ -f "$file_path" ]] || continue
  base_name="$(basename "$file_path")"
  if [[ ! "$base_name" =~ ^[a-zA-Z0-9][a-zA-Z0-9._\ +\(\)-]*$ ]]; then
    echo "Invalid asset filename: $base_name" >&2
    exit 1
  fi

  if [[ "$base_name" == Zen-AI-*-macos-arm64.dmg || "$base_name" == Zen-AI-*-macos-x64.dmg ]]; then
    canonical_dmgs+=("$base_name")
    payload_files+=("$file_path")
    continue
  fi

  if [[ "$base_name" == "Zen AI-"*-macos-*.dmg || "$base_name" == "Zen.AI-"*-macos-*.dmg ]]; then
    echo "[skip-duplicate] ${base_name} (hardlinked from canonical DMG on server)"
    continue
  fi

  if [[ -n "${referenced[$base_name]:-}" ]]; then
    payload_files+=("$file_path")
    continue
  fi

  if [[ "$base_name" == Zen-AI-*-macos-*.zip || "$base_name" == *.blockmap ]]; then
    echo "[skip-unused] ${base_name} (not required by cloud updater)"
    continue
  fi

  if [[ "$base_name" == Zen-AI-*-windows-*-portable.exe || "$base_name" == Zen-AI-*-windows-arm64-*.exe ]]; then
    echo "[skip-unused] ${base_name} (cloud hosts Windows x64 setup only)"
    continue
  fi

  case "$base_name" in
    latest*.yml|release-history.json|*.sha256)
      metadata_files+=("$file_path")
      ;;
    *)
      payload_files+=("$file_path")
      ;;
  esac
done

upload_payload_file() {
  local file_path="$1"
  local base_name
  base_name="$(basename "$file_path")"
  local attempt=1
  local max_attempts=3

  while (( attempt <= max_attempts )); do
    echo "[upload ${attempt}/${max_attempts}] ${base_name}"
    if rsync -av \
      --partial \
      --partial-dir=.rsync-partial \
      --checksum \
      --chmod=F644 \
      --stats \
      -e "$SSH_CMD" \
      "$file_path" \
      "${SSH_TARGET}:${ALI_DEPLOY_PATH}/${TRANSACTION}/payload/"; then
      echo "[done] ${base_name}"
      return 0
    fi
    echo "[retry] ${base_name} failed on attempt ${attempt}/${max_attempts}" >&2
    attempt=$((attempt + 1))
    sleep 3
  done

  echo "[error] Failed to upload ${base_name} after ${max_attempts} attempts" >&2
  return 1
}

echo "Uploading ${#payload_files[@]} payload files with concurrency=${PARALLEL_JOBS}..."

# Sort payload files largest-first so large installers start immediately across parallel workers.
if (( ${#payload_files[@]} > 0 )); then
  mapfile -t sorted_payload_files < <(
    for f in "${payload_files[@]}"; do
      printf '%s\t%s\n' "$(stat -c '%s' "$f")" "$f"
    done | sort -rn -k1,1 | cut -f2-
  )

  pids=()
  pid_files=()
  failed=0

  wait_one_slot() {
    local new_pids=()
    local new_files=()
    local finished=0
    while (( finished == 0 )); do
      new_pids=()
      new_files=()
      for i in "${!pids[@]}"; do
        if kill -0 "${pids[$i]}" 2>/dev/null; then
          new_pids+=("${pids[$i]}")
          new_files+=("${pid_files[$i]}")
        else
          if ! wait "${pids[$i]}"; then
            echo "[failed] ${pid_files[$i]}" >&2
            failed=1
          fi
          finished=1
        fi
      done
      if (( finished == 0 )); then
        sleep 1
      fi
    done
    pids=("${new_pids[@]}")
    pid_files=("${new_files[@]}")
  }

  for f in "${sorted_payload_files[@]}"; do
    while (( ${#pids[@]} >= PARALLEL_JOBS )); do
      wait_one_slot
    done
    upload_payload_file "$f" &
    pids+=("$!")
    pid_files+=("$(basename "$f")")
  done

  for i in "${!pids[@]}"; do
    if ! wait "${pids[$i]}"; then
      echo "[failed] ${pid_files[$i]}" >&2
      failed=1
    fi
  done

  if (( failed != 0 )); then
    echo "One or more payload uploads failed." >&2
    exit 1
  fi
fi

# Stage aliases and verify all bytes before changing a public path.
payload_names=()
for file in "${payload_files[@]}"; do payload_names+=("$(basename "$file")"); done
alias_script="set -e; cd '$ALI_DEPLOY_PATH/$TRANSACTION/payload'"
for dmg in "${canonical_dmgs[@]}"; do
  alias_space="Zen AI-${dmg#Zen-AI-}"
  alias_dot="Zen.AI-${dmg#Zen-AI-}"
  alias_script+="; ln -- '$dmg' '$alias_space'; ln -- '$dmg' '$alias_dot'"
  payload_names+=("$alias_space" "$alias_dot")
done
ssh "${SSH_OPTS[@]}" "$SSH_TARGET" "$alias_script; sha512sum --check --strict -" <<< "$checksums"

feed_names=()
if (( ${#metadata_files[@]} > 0 )); then
  for file in "${metadata_files[@]}"; do feed_names+=("$(basename "$file")"); done
  rsync -av --checksum --chmod=F644 -e "$SSH_CMD" "${metadata_files[@]}" "$SSH_TARGET:$ALI_DEPLOY_PATH/$TRANSACTION/feed/"
  if "$has_meta"; then
    meta_staged=true
    ssh "${META_SSH_OPTS[@]}" "$META_TARGET" "mkdir -p '$META_DEPLOY_PATH/$TRANSACTION/feed'"
    rsync -av --checksum --chmod=F644 -e "$META_SSH_CMD" "${metadata_files[@]}" "$META_TARGET:$META_DEPLOY_PATH/$TRANSACTION/feed/"
  fi
fi

# Public URLs must resolve to candidate payloads before either feed is advanced.
remote_transaction primary "$ALI_DEPLOY_PATH" payload "${payload_names[@]}"
ssh "${SSH_OPTS[@]}" "$SSH_TARGET" "cd '$ALI_DEPLOY_PATH' && sha512sum --check --strict -" <<< "$checksums"
node "$script_dir/verify-release-downloads.js" "$SOURCE_DIR" <<< "$checksums"
if (( ${#feed_names[@]} > 0 )); then
  remote_transaction primary "$ALI_DEPLOY_PATH" feed "${feed_names[@]}"
  if "$has_meta"; then remote_transaction feed "$META_DEPLOY_PATH" feed "${feed_names[@]}"; fi
fi
committed=true

# Clean up partial transfer directory and prune old versioned installers to prevent disk exhaustion.
ssh "${SSH_OPTS[@]}" "$SSH_TARGET" bash -s -- "$ALI_DEPLOY_PATH" "$RELEASE_VERSION" "$KEEP_RELEASES" <<'REMOTE_CLEANUP' || echo "Release published; old-file pruning failed" >&2
set -euo pipefail
DEPLOY_DIR="$1"
CURRENT_VERSION="$2"
KEEP_COUNT="${3:-2}"

cd "$DEPLOY_DIR"
rmdir .rsync-partial 2>/dev/null || true

if ! [[ "$CURRENT_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || ! [[ "$KEEP_COUNT" =~ ^[0-9]+$ ]] || (( KEEP_COUNT < 2 )); then
  exit 0
fi

# Collect unique installer versions present on disk (excluding Python runtime zips & metadata).
mapfile -t versions < <(
  find . -maxdepth 1 -type f -printf '%f\n' \
    | sed -nE 's/^Zen[- .]AI-([0-9]+\.[0-9]+\.[0-9]+)-(macos|windows)-.*$/\1/p' \
    | sort -uV
)

older_release() {
  [[ "$1" != "$CURRENT_VERSION" && "$(printf '%s\n' "$1" "$CURRENT_VERSION" | sort -V | head -n 1)" == "$1" ]]
}
keep_set=("$CURRENT_VERSION")
if (( KEEP_COUNT > 1 )); then
  # Keep the newest (KEEP_COUNT - 1) additional versions besides CURRENT_VERSION.
  needed=$((KEEP_COUNT - 1))
  for (( idx=${#versions[@]}-1; idx>=0 && needed>0; idx-- )); do
    v="${versions[$idx]}"
    if older_release "$v"; then
      keep_set+=("$v")
      needed=$((needed - 1))
    fi
  done
fi

for v in "${versions[@]}"; do
  older_release "$v" || continue
  should_keep=0
  for kv in "${keep_set[@]}"; do
    if [[ "$v" == "$kv" ]]; then
      should_keep=1
      break
    fi
  done
  if (( should_keep == 0 )); then
    echo "[prune] removing old installer version ${v}"
    rm -f -- "Zen-AI-${v}-"{macos,windows}-* "Zen AI-${v}-"{macos,windows}-* "Zen.AI-${v}-"{macos,windows}-*
  fi
done

echo "[disk] remaining space after sync:"
df -h "$DEPLOY_DIR"
REMOTE_CLEANUP

echo "Uploaded release assets to ${SSH_TARGET}:${ALI_DEPLOY_PATH}"

#!/bin/bash
# ============================================
# PUMPSHOT update script (Docker Compose)
#
#   ./autoswitch.sh          asks for the new version number
#   ./autoswitch.sh 1.4      non-interactive version number (still asks to confirm)
#   ./autoswitch.sh --rollback   switch back to the previously running version
#
# Steps: git pull → build pumpshot:v<version> → health-check it on a test port →
# switch with docker compose → automatic rollback if the new version isn't healthy →
# remove old images (keeps the last KEEP_VERSIONS).
# ============================================

set -euo pipefail

IMAGE="pumpshot"
CHECK_CONTAINER="pumpshot-check"
CHECK_PORT="3001"
DATA_VOLUME="pumpshot-data"
KEEP_VERSIONS=3
HEALTH_TIMEOUT=180

info() { echo ""; echo ">>> $*"; }
fail() { echo ""; echo "❌ $*" >&2; exit 1; }

image_exists() { docker image inspect "$1" >/dev/null 2>&1; }

# Waits until a container reports "healthy" (HEALTHCHECK in the Dockerfile).
wait_for_healthy() {
  local name="$1" waited=0 status
  while (( waited < HEALTH_TIMEOUT )); do
    status="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$name" 2>/dev/null || echo missing)"
    case "$status" in
      healthy) return 0 ;;
      unhealthy|exited|dead|missing) return 1 ;;
    esac
    sleep 5
    waited=$((waited + 5))
  done
  return 1
}

compose_up() {
  # --wait returns once the container is healthy (or fails if it becomes unhealthy).
  local args=(up -d --force-recreate --wait) help
  help="$(docker compose up --help 2>/dev/null || true)"
  if [[ "$help" == *"--wait-timeout"* ]]; then
    args+=(--wait-timeout "$HEALTH_TIMEOUT")
  fi
  docker compose "${args[@]}"
}

# One-time migration: the old setup started "pumpshot" with plain `docker run`.
# Compose can't take over a container it didn't create, so remove it right before switching.
remove_legacy_container() {
  if docker container inspect pumpshot >/dev/null 2>&1; then
    local project
    project="$(docker container inspect --format '{{ index .Config.Labels "com.docker.compose.project" }}' pumpshot 2>/dev/null || true)"
    if [[ "$project" != "pumpshot" ]]; then
      info "Removing the old container (started without Docker Compose)..."
      docker rm -f pumpshot >/dev/null
    fi
  fi
}

current_version() {
  docker image inspect --format '{{ index .Config.Labels "pumpshot.version" }}' "$IMAGE:current" 2>/dev/null || true
}

rollback() {
  image_exists "$IMAGE:previous" || fail "No previous version available to roll back to."
  info "Rolling back to the previous version..."
  docker tag "$IMAGE:previous" "$IMAGE:current"
  compose_up || fail "Rollback failed as well. Check 'docker compose logs'."
  echo "↩️  Running the previous version again ($(current_version))."
}

cleanup_images() {
  info "Removing old images (keeping the last $KEEP_VERSIONS versions)..."
  local keep_ids
  keep_ids="$(docker image inspect --format '{{.Id}}' "$IMAGE:current" "$IMAGE:previous" 2>/dev/null || true)"
  # Newest first; skip the newest KEEP_VERSIONS and anything current/previous still uses.
  local old_tags
  old_tags="$(docker image ls "$IMAGE" --format '{{.Tag}} {{.ID}}' | { grep '^v' || true; } | tail -n +$((KEEP_VERSIONS + 1)))"
  while read -r tag id; do
    [[ -n "${tag:-}" ]] || continue
    if [[ "$keep_ids" != *"$id"* ]]; then
      if docker image rm "$IMAGE:$tag" >/dev/null 2>&1; then
        echo "   removed $IMAGE:$tag"
      fi
    fi
  done <<<"$old_tags"
  docker image prune -f >/dev/null || true
  docker builder prune -f >/dev/null || true
}

main() {
  # Run from the project folder (works both inside it and from its parent folder).
  local script_dir
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  if [[ -f "$script_dir/docker-compose.yml" ]]; then
    cd "$script_dir"
  elif [[ -f "$script_dir/PUMPSHOT/docker-compose.yml" ]]; then
    cd "$script_dir/PUMPSHOT"
  elif [[ -f "./PUMPSHOT/docker-compose.yml" ]]; then
    cd ./PUMPSHOT
  else
    fail "docker-compose.yml not found. Run this script inside the PUMPSHOT folder."
  fi

  docker compose version >/dev/null 2>&1 || fail "Docker Compose v2 ('docker compose') is required."
  [[ -f .env ]] || fail "No .env file found in $(pwd). Create it before deploying."
  # docker-compose.yml declares the volume as external; this is a no-op if it already exists.
  docker volume create "$DATA_VOLUME" >/dev/null

  if [[ "${1:-}" == "--rollback" ]]; then
    remove_legacy_container
    rollback
    docker compose ps
    exit 0
  fi

  local running version
  running="$(current_version)"
  echo "Currently running: ${running:-unknown}"

  version="${1:-}"
  if [[ -z "$version" ]]; then
    read -rp "Enter the NEW version number to build (e.g. 1.1): " version
  fi
  version="${version#v}"
  [[ "$version" =~ ^[0-9A-Za-z._-]+$ ]] || fail "Invalid version number: '$version'"

  echo ""
  echo "=== Summary ==="
  echo "Running version: ${running:-unknown}"
  echo "New version:     v$version (image $IMAGE:v$version)"
  echo "==============="
  read -rp "Proceed? (y/n): " confirm
  [[ "$confirm" == "y" || "$confirm" == "Y" ]] || { echo "Aborted."; exit 0; }

  info "Pulling latest changes..."
  git fetch
  git pull --ff-only

  info "Building $IMAGE:v$version..."
  docker build -t "$IMAGE:v$version" --label "pumpshot.version=v$version" .

  info "Health-checking the new version on port $CHECK_PORT (live version keeps running)..."
  docker rm -f "$CHECK_CONTAINER" >/dev/null 2>&1 || true
  docker run -d --name "$CHECK_CONTAINER" \
    --env-file .env \
    -v "$DATA_VOLUME:/app/data" \
    -p "$CHECK_PORT:3000" \
    --health-interval=5s \
    "$IMAGE:v$version" >/dev/null
  if ! wait_for_healthy "$CHECK_CONTAINER"; then
    echo ">>> Logs of the failed check container:"
    docker logs --tail 80 "$CHECK_CONTAINER" || true
    docker rm -f "$CHECK_CONTAINER" >/dev/null 2>&1 || true
    fail "v$version did not become healthy. Nothing was switched; ${running:-the old version} is still running."
  fi
  docker rm -f "$CHECK_CONTAINER" >/dev/null
  echo "✅ v$version is healthy."

  info "Switching to v$version..."
  if image_exists "$IMAGE:current"; then
    docker tag "$IMAGE:current" "$IMAGE:previous"
  fi
  docker tag "$IMAGE:v$version" "$IMAGE:current"
  remove_legacy_container
  if ! compose_up; then
    docker compose logs --tail 80 || true
    rollback
    fail "v$version failed after the switch and was rolled back."
  fi
  echo "✅ Now running v$version."

  cleanup_images

  echo ""
  echo "============================================"
  echo "✅ Update complete: v$version is live."
  echo "   Roll back with: ./autoswitch.sh --rollback"
  echo "============================================"
  docker compose ps
}

# Everything runs inside main(), so `git pull` updating this file mid-run can't break it.
main "$@"
exit $?

#!/bin/bash
# GPU-machine half of fluidctl.mjs, uploaded with the lab. Not meant to be run by hand:
# fluidctl.mjs reserves the GPU first and releases it afterwards.
#
#   host.sh build
#   host.sh image                     exit 0 if the image exists
#   host.sh deadline <unix-seconds>
#   host.sh run <session> <card> <fg|bg> <runner arguments...>
#                                     (bg reads FLUID_TOKEN from stdin)
#   host.sh running                   exit 0 running, 1 confirmed not running, 2 unknown
#   host.sh stop [session]            exit 0 only when confirmed gone
#   host.sh logs
#   host.sh uninstall
#
# Every session has an id. Stopping one also cancels it, so a "run" that was still on its
# way when the user pressed Ctrl+C can never start a container afterwards.
set -euo pipefail

APP=$(cd "$(dirname "$0")/.." && pwd)
BASE=$(dirname "$APP")
NAME=${FLUID_NAME:-fluid-lab}
IMAGE=${FLUID_IMAGE:-fluid-lab:1}
PORT=${FLUID_PORT:-18765}
DRI=${FLUID_DRI:-/dev/dri}
read -ra DOCKER <<<"${FLUID_DOCKER:-docker}"

die() { echo "host: $*" >&2; exit 1; }

# "exists", "running", or "none". A failed docker call is an error, never "none": the caller
# then keeps its reservation.
state() {
  local out
  out=$("${DOCKER[@]}" ps -a --filter "name=^${NAME}\$" --format '{{.State}}') || return 1
  case "$out" in
    "") echo none ;;
    running | restarting | paused) echo running ;;
    *) echo exists ;;
  esac
}

session_of() { "${DOCKER[@]}" inspect "$NAME" --format '{{index .Config.Labels "fluid.session"}}' 2>/dev/null || true; }

# Held while a container is created or removed, so "run" and "stop" cannot interleave.
lock() {
  mkdir -p "$BASE/state"
  exec 9>"$BASE/state/lock"
  flock -w 120 9 || die "another command is still busy"
}

case "${1:-}" in
  build)
    "${DOCKER[@]}" build -t "$IMAGE" "$APP/remote"
    ;;
  image)
    "${DOCKER[@]}" image inspect "$IMAGE" >/dev/null 2>&1
    ;;
  deadline)
    [[ "${2:-}" =~ ^[0-9]{10}$ ]] || die "deadline must be Unix seconds"
    mkdir -p "$BASE/state"
    echo "$2" >"$BASE/state/deadline.new"
    mv -f "$BASE/state/deadline.new" "$BASE/state/deadline"
    ;;
  run)
    session=${2:-}; card=${3:-}; mode=${4:-}; shift 4
    [[ "$session" =~ ^[A-Za-z0-9_-]{8,64}$ ]] || die "bad session id"
    [[ "$card" =~ ^card[0-9]+$ ]] || die "name one GPU, for example card0"
    lock
    ! grep -qxF "$session" "$BASE/state/cancelled" 2>/dev/null || die "this session was cancelled"
    now=$(state) || die "docker does not answer"
    [ "$now" != running ] || die "a $NAME container is already running; use 'fluidctl.mjs stop'"
    [ "$now" = none ] || "${DOCKER[@]}" rm -f "$NAME" >/dev/null
    link=$(find "$DRI/by-path" -lname "../$card" -name '*-card' | head -1)
    [ -n "$link" ] || die "there is no $card on this machine"
    render=$(readlink -f "${link%-card}-render")
    mkdir -p "$BASE/out"
    # Kept after it exits, so its log can say why; "stop" and the next "run" remove it.
    args=(-d --name "$NAME" --label "fluid.session=$session" --init
      # Only the reserved GPU exists inside the container.
      --device "$DRI/$card" --device "$render"
      --group-add "$(stat -c %g "$DRI/$card")" --group-add "$(stat -c %g "$render")"
      --user "$(id -u):$(id -g)" --cap-drop ALL --security-opt no-new-privileges
      --read-only --tmpfs /tmp:size=4g,mode=1777 --shm-size 1g
      --memory 10g --cpus 6 --pids-limit 1500
      -v "$APP:/lab:ro" -v "$BASE/state:/state:ro" -v "$BASE/out:/out"
      --log-opt max-size=5m --log-opt max-file=2)
    [ -n "${FLUID_GPU_FLAGS:-}" ] && args+=(-e "FLUID_GPU_FLAGS=$FLUID_GPU_FLAGS")
    [ -n "${FLUID_BROWSER_LOG:-}" ] && args+=(-e FLUID_BROWSER_LOG=1)
    if [ "$mode" = bg ]; then
      # The token goes through a private file, not a command line others can list.
      secret=$(umask 077; mktemp "$BASE/state/.env.XXXXXX")
      trap 'rm -f "$secret"' EXIT
      IFS= read -r token
      echo "FLUID_TOKEN=$token" >"$secret"
      # Loopback only: the viewer arrives through an SSH tunnel.
      "${DOCKER[@]}" run "${args[@]}" --env-file "$secret" -p "127.0.0.1:$PORT:8765" "$IMAGE" "$@" >/dev/null 9>&-
    else
      rm -rf "${BASE:?}/out/"*
      "${DOCKER[@]}" run "${args[@]}" "$IMAGE" "$@" >/dev/null 9>&-
      flock -u 9
      "${DOCKER[@]}" logs -f "$NAME" 9>&- || true
      exit "$("${DOCKER[@]}" wait "$NAME" 2>/dev/null || echo 1)"
    fi
    ;;
  running)
    now=$(state) || exit 2
    [ "$now" = running ] || exit 1
    ;;
  stop)
    lock
    if [ -n "${2:-}" ]; then
      { tail -n 50 "$BASE/state/cancelled" 2>/dev/null || true; echo "$2"; } >"$BASE/state/cancelled.new"
      mv -f "$BASE/state/cancelled.new" "$BASE/state/cancelled"
      now=$(state) || die "docker does not answer"
      if [ "$now" != none ] && [ "$(session_of)" != "$2" ]; then
        echo "not this session's container; left alone"
        exit 0
      fi
    fi
    "${DOCKER[@]}" stop -t 15 "$NAME" >/dev/null 2>&1 || true
    "${DOCKER[@]}" rm -f "$NAME" >/dev/null 2>&1 || true
    for _ in 1 2 3 4 5; do
      now=$(state) && [ "$now" = none ] && { echo "stopped"; exit 0; }
      sleep 1
    done
    die "cannot confirm that $NAME stopped"
    ;;
  logs)
    "${DOCKER[@]}" logs --tail 40 "$NAME" 2>&1 || true
    ;;
  uninstall)
    now=$(state) || die "docker does not answer"
    [ "$now" = none ] || die "there is still a session; stop it first"
    "${DOCKER[@]}" image rm "$IMAGE" || true
    echo "image removed; delete $BASE to remove the uploaded files"
    ;;
  *)
    sed -n '2,20p' "$0"; exit 2
    ;;
esac
